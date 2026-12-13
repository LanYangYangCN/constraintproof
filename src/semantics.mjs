// semantics.mjs — 约束语义判定。依赖 expr（三值逻辑），不依赖 ddl（只吃普通对象）。
//
// 核心洞察：唯一索引在「软删除表」上有两个**正交**的属性，大多数实现只检查其中一个：
//   liveUniqueness —— 两个活行能不能在索引列上相等？（唯一性是否真的生效）
//   deadRebuild    —— 死行占着键时，能不能再插入同键的活行？（业务能否重建）
// 只有部分唯一索引（WHERE <活行谓词>）同时满足两者。
// 把软删除列放进唯一索引会得到 liveUniqueness=✗ / deadRebuild=✓ —— 看起来"修好了重建"，
// 实际把唯一性彻底废掉（活行的该列同为 NULL，而 NULL 不等于 NULL）。

import { evalTri, collectColumns, analyzeTruth, rawValue, TRI } from './expr.mjs';

const TEXT_TYPES = new Set([
  'text', 'varchar', 'char', 'character', 'nvarchar', 'nchar', 'clob', 'string',
  'citext', 'tinytext', 'mediumtext', 'longtext', 'varchar2', 'nvarchar2', 'bpchar',
]);
const NUMERIC_TYPES = new Set([
  'int', 'integer', 'bigint', 'smallint', 'tinyint', 'numeric', 'decimal', 'real',
  'double', 'float', 'serial', 'bigserial', 'smallserial', 'money', 'number', 'int2', 'int4', 'int8', 'float4', 'float8',
]);
const BOOL_TYPES = new Set(['boolean', 'bool', 'bit']);
const TEMPORAL_TYPES = new Set([
  'timestamp', 'timestamptz', 'datetime', 'date', 'time', 'timetz', 'year', 'interval',
]);
const JSON_TYPES = new Set(['json', 'jsonb']);
const UUID_TYPES = new Set(['uuid', 'uniqueidentifier']);

/** 取类型的基名（去掉括号里的长度/精度，转小写）。 */
export function baseType(type) {
  if (!type) return '';
  const t = String(type).trim().toLowerCase();
  const cut = t.indexOf('(');
  const head = cut === -1 ? t : t.slice(0, cut);
  return head.replace(/\s+/g, ' ').trim();
}

export function classifyType(type) {
  const b = baseType(type);
  if (TEXT_TYPES.has(b)) return 'text';
  if (NUMERIC_TYPES.has(b)) return 'number';
  if (BOOL_TYPES.has(b)) return 'bool';
  if (TEMPORAL_TYPES.has(b)) return 'temporal';
  if (JSON_TYPES.has(b)) return 'json';
  if (UUID_TYPES.has(b)) return 'uuid';
  return 'other';
}

export function isTextType(type) {
  return classifyType(type) === 'text';
}

export function columnByName(table, name) {
  const key = String(name).toLowerCase();
  return table.columns.find((c) => c.name.toLowerCase() === key) || null;
}

/** 唯一索引/约束覆盖的列名（小写）。表达式项用其 sql 文本占位。 */
export function uniqueColumnNames(unique) {
  return unique.items.map((it) => (it.kind === 'column' ? it.name.toLowerCase() : `expr:${it.sql}`));
}

/** 索引是否包含某个软删除列（按列名）。 */
export function uniqueCoversColumn(unique, columnName) {
  const key = String(columnName).toLowerCase();
  return unique.items.some((it) => it.kind === 'column' && String(it.name).toLowerCase() === key);
}

/** 活行/死行在软删除列上的代表值。 */
export function softDeleteValues(sd) {
  if (sd.kind === 'flag') return { live: 0, dead: 1 };
  return { live: null, dead: '2026-01-01 00:00:00' };
}

/**
 * 判定部分索引的谓词是否「恰好圈住活行」。
 * 返回 'matches-live' | 'excludes-live' | 'includes-dead' | 'unrelated' | 'unparseable'
 */
export function livePredicateVerdict(where, sd) {
  if (!where) return 'unrelated';
  if (!where.ast) return 'unparseable';
  const cols = collectColumns(where.ast);
  const sdName = sd.column.name.toLowerCase();
  if (!cols.includes(sdName)) return 'unrelated';

  const vals = softDeleteValues(sd);
  const liveEnv = { [sdName]: vals.live };
  const deadEnv = { [sdName]: vals.dead };
  const liveTri = evalTri(where.ast, liveEnv);
  const deadTri = evalTri(where.ast, deadEnv);

  if (liveTri !== TRI.TRUE) return 'excludes-live';
  if (deadTri === TRI.TRUE) return 'includes-dead';
  return 'matches-live';
}

/**
 * 唯一约束的两个正交属性。
 * 返回 { liveUniqueness, deadRebuild, escapingColumns, reasons }
 */
export function analyzeUnique(table, unique, sdCols = []) {
  const reasons = [];

  // 索引列是否可空（含软删除列时，活行的该列必为 NULL/0）
  const nullableInIndex = [];
  for (const item of unique.items) {
    if (item.kind === 'column') {
      const col = columnByName(table, item.name);
      if (col && col.nullable) nullableInIndex.push(col.name);
      continue;
    }
    // 表达式索引：若表达式引用了可空列、且该列取 NULL 时表达式求值为 NULL，
    // 索引项就是 NULL —— CP010 的逃逸问题被原样继承（lower(email) 是典型）。
    if (item.kind === 'expr' && item.ast) {
      const cols = collectColumns(item.ast);
      const anyNullable = cols.some((c) => {
        const col = columnByName(table, c);
        return !col || col.nullable;
      });
      if (anyNullable) {
        const allNull = {};
        for (const c of cols) allNull[c] = null;
        if (rawValue(item.ast, allNull) === null) {
          nullableInIndex.push(`expr:${item.sql}`);
        }
      }
    }
  }

  const coversSoftDelete = sdCols.some((sd) => uniqueCoversColumn(unique, sd.column.name));
  const partialVerdict = sdCols.length
    ? livePredicateVerdict(unique.where, sdCols[0])
    : 'unrelated';

  // liveUniqueness：活行之间能否相等
  let liveUniqueness = 'holds';
  if (coversSoftDelete) {
    // 软删除列在活行上恒为 NULL（timestamp）或 0（flag）。
    // timestamp 型：NULL != NULL → 唯一性完全失效。
    // flag 型：0 == 0 → 仍然有效（但两次删除会撞键）。
    const sd = sdCols.find((s) => uniqueCoversColumn(unique, s.column.name));
    if (sd && sd.kind === 'timestamp') {
      liveUniqueness = 'void';
      reasons.push(
        `唯一索引包含时间戳型软删除列 ${sd.column.name}：活行的该列同为 NULL，` +
        `而 SQL 里 NULL 不等于 NULL，因此任意多个活行都能通过该索引`
      );
    } else if (sd) {
      liveUniqueness = 'holds';
      reasons.push(
        `唯一索引包含标志型软删除列 ${sd.column.name}：活行该列恒为 0，唯一性仍然生效；` +
        `但同一键的第二次软删除会与第一次撞键`
      );
    }
  } else if (nullableInIndex.length > 0) {
    // 部分索引把死行排除在外时，活行的 NULL 仍然逃逸
    liveUniqueness = 'partial';
    const colPart = nullableInIndex.filter((n) => !n.startsWith('expr:'));
    const exprPart = nullableInIndex.filter((n) => n.startsWith('expr:')).map((n) => n.slice(5));
    const bits = [];
    if (colPart.length) bits.push(`列 ${colPart.join(', ')} 可空`);
    if (exprPart.length) bits.push(`表达式 ${exprPart.join(', ')} 在引用列为 NULL 时求值为 NULL`);
    reasons.push(
      `${bits.join('；')}：这些行在索引里是 NULL，而 SQL 标准规定 NULL 不等于 NULL，` +
      `因此任意多行都能通过该唯一索引`
    );
  }

  // deadRebuild：死行存在时能否插入同键活行
  let deadRebuild = 'blocked';
  if (partialVerdict === 'matches-live') {
    deadRebuild = 'allowed';
    reasons.push('部分唯一索引的谓词恰好只圈住活行，死行不占键');
  } else if (partialVerdict === 'excludes-live') {
    deadRebuild = 'blocked';
    reasons.push('部分唯一索引的谓词把活行也排除了 —— 索引为空，约束等于不存在');
  } else if (partialVerdict === 'includes-dead') {
    deadRebuild = 'blocked';
    reasons.push('部分唯一索引的谓词把死行也包含进来，死行仍然占着键');
  } else if (coversSoftDelete) {
    const sd = sdCols.find((s) => uniqueCoversColumn(unique, s.column.name));
    if (sd && sd.kind === 'timestamp') {
      deadRebuild = 'allowed';
      reasons.push('死行的软删除列非 NULL，与活行的 NULL 不冲突，因此同键可以重建（代价是唯一性失效）');
    } else {
      deadRebuild = 'blocked';
      reasons.push('死行的标志位为 1，与活行的 0 不同 —— 同键可以重建，但同键二次删除会撞键');
    }
  } else {
    reasons.push('唯一索引不含软删除列且不是部分索引：死行与活行在索引列上完全相同，死行永久占键');
  }

  return { liveUniqueness, deadRebuild, nullableInIndex, coversSoftDelete, partialVerdict, reasons };
}

/**
 * CHECK 约束判定：CHECK 只在求值为 FALSE 时拒绝写入。
 * 返回 { neverFalse, alwaysUnknown, alwaysTrue, columns, strength, samples, witness }
 */
export function analyzeCheck(check, table) {
  if (!check.ast) {
    return { parseError: check.parseError || '表达式无法解析', columns: [], strength: 'none' };
  }
  const columns = collectColumns(check.ast);
  const known = [];
  const unknownCols = [];
  for (const name of columns) {
    const col = columnByName(table, name);
    if (col) known.push(col);
    else unknownCols.push(name);
  }
  const r = analyzeTruth(check.ast, columns);

  // 反例：让所有引用列取 NULL，看是否被拒
  const nullEnv = {};
  for (const name of columns) nullEnv[name] = null;
  const nullTri = evalTri(check.ast, nullEnv);

  return {
    ...r,
    columns,
    unknownColumns: unknownCols,
    allNullTri: nullTri,
    // 「可空列 + 全 NULL 不被拒」= 这条 CHECK 挡不住整行为空
    nullEscapes: nullTri !== TRI.FALSE && known.some((c) => c.nullable),
    witness: r.falseWitnesses && r.falseWitnesses[0] ? r.falseWitnesses[0] : null,
  };
}

/** 主键列里有没有可空列（主键隐含 NOT NULL，但声明里可能写了 NULL）。 */
export function primaryKeyNullability(table) {
  if (!table.primaryKey) return { columns: [], nullable: [] };
  const nullable = [];
  for (const name of table.primaryKey.columns) {
    const col = columnByName(table, name);
    if (col && col.nullable) nullable.push(col.name);
  }
  return { columns: table.primaryKey.columns, nullable };
}
