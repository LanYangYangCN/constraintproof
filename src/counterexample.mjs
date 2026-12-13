// counterexample.mjs — 反例构造：把「静态判定为可疑」翻译成一段能在真库执行的 SQL。
//
// 两个方向的反例，语义完全对称：
//   expect:'accept' —— 业务上这条写入**应该成功**（例如软删除后重建同键）。若被拒 → 约束过紧。
//   expect:'reject' —— 业务上这条写入**应该被拒**（例如两个活行同键）。若成功 → 约束失效。
//
// 反例必须是**最小**的：只插必要的行，只写必要的列。最小化让报告可以直接贴给用户看，
// 也让"真库裁决"的结论没有歧义（不依赖任何业务数据）。

import { classifyType, baseType, analyzeUnique, livePredicateVerdict, columnByName } from './semantics.mjs';
import { collectColumns } from './expr.mjs';
import { findSoftDeleteColumns } from './ddl.mjs';

const SAMPLE = {
  text: 'x',
  number: 1,
  bool: 0,
  temporal: '2026-01-01 00:00:00',
  json: '{}',
  uuid: '00000000-0000-0000-0000-000000000000',
  other: 'x',
};

function sampleFor(col) {
  return SAMPLE[classifyType(col.type)] ?? 'x';
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function quoteLiteral(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return String(v);
  return `'${String(v).replace(/'/g, "''")}'`;
}

/** 把解析出的表模型序列化回 SQLite 可执行的 DDL。 */
export function serializeTable(table, opts = {}) {
  const cols = [];
  for (const col of table.columns) {
    if (col.generated) continue; // 生成列不写入，交给数据库算
    let def = `${quoteIdent(col.name)} ${col.type || 'TEXT'}`;
    if (col.primaryKey) def += ' PRIMARY KEY';
    if (!col.nullable && !col.primaryKey) def += ' NOT NULL';
    if (col.default !== null && col.default !== undefined) def += ` DEFAULT ${col.default}`;
    if (col.collate) def += ` COLLATE ${col.collate}`;
    cols.push(def);
  }

  const tableConstraints = [];
  if (table.primaryKey && table.primaryKey.columns.length > 0 && !table.columns.some((c) => c.primaryKey)) {
    tableConstraints.push(`PRIMARY KEY (${table.primaryKey.columns.map(quoteIdent).join(', ')})`);
  }
  for (const u of table.uniques) {
    // kind 有三种：column（列级 UNIQUE）、constraint（表级 UNIQUE(...)）、index（CREATE UNIQUE INDEX）。
    // 曾经这里写成 `if (u.kind !== 'constraint') continue`，把列级 UNIQUE 整条丢掉 ——
    // 反例于是跑在一张「没有该约束」的表上，裁决结论全部失效（而且 DDL 建表成功，不会报错）。
    if (u.kind === 'index') continue; // 索引形态单独 CREATE INDEX
    const items = u.items.map((it) => (it.kind === 'column' ? quoteIdent(it.name) : it.sql));
    tableConstraints.push(`UNIQUE (${items.join(', ')})`);
  }
  for (const c of table.checks) {
    if (!c.sql) continue;
    tableConstraints.push(`CHECK (${c.sql})`);
  }
  for (const fk of table.foreignKeys) {
    if (!fk.refTable || !fk.columns.length) continue;
    let s = `FOREIGN KEY (${fk.columns.map(quoteIdent).join(', ')}) REFERENCES ${quoteIdent(fk.refTable)}`;
    if (fk.refColumns && fk.refColumns.length) s += ` (${fk.refColumns.map(quoteIdent).join(', ')})`;
    if (fk.onDelete) s += ` ON DELETE ${fk.onDelete}`;
    tableConstraints.push(s);
  }

  const body = [...cols, ...tableConstraints].join(',\n  ');
  const ddl = [`CREATE TABLE ${quoteIdent(table.name)} (\n  ${body}\n)`];

  for (const u of table.uniques) {
    if (u.kind !== 'index') continue;
    const items = u.items.map((it) => (it.kind === 'column' ? quoteIdent(it.name) : it.sql));
    let s = `CREATE UNIQUE INDEX ${quoteIdent(u.name || `ux_${table.name}_auto`)} ON ${quoteIdent(table.name)} (${items.join(', ')})`;
    if (u.where && u.where.sql) s += ` WHERE ${u.where.sql}`;
    ddl.push(s);
  }

  return { ddl, errors: [] };
}

/** 给一行补齐所有 NOT NULL 且无默认值的列，避免反例被 NOT NULL 挡住（那是另一个问题）。 */
export function fillRequired(table, overrides = {}, seq = 1) {
  const row = {};
  for (const col of table.columns) {
    if (col.generated) continue;
    const key = col.name;
    if (Object.prototype.hasOwnProperty.call(overrides, key)) {
      row[key] = overrides[key];
      continue;
    }
    const lower = key.toLowerCase();
    const isOverrideKey = Object.keys(overrides).some((k) => k.toLowerCase() === lower);
    if (isOverrideKey) {
      const realKey = Object.keys(overrides).find((k) => k.toLowerCase() === lower);
      row[key] = overrides[realKey];
      continue;
    }
    if (col.primaryKey && classifyType(col.type) === 'number') {
      row[key] = seq;
      continue;
    }
    if (!col.nullable) {
      row[key] = sampleFor(col);
    } else {
      row[key] = null;
    }
  }
  return row;
}

export function insertSql(table, row) {
  const cols = Object.keys(row);
  const vals = cols.map((c) => quoteLiteral(row[c]));
  return `INSERT INTO ${quoteIdent(table.name)} (${cols.map(quoteIdent).join(', ')}) VALUES (${vals.join(', ')})`;
}

/**
 * 构造一条反例。
 * 返回 { ruleCode, table, ddl, statements, expect, note, feasible }
 * feasible=false 表示这条规则在这张表上构造不出反例（不是缺陷不存在，是形态不匹配）。
 */
export function buildCounterexample(table, target, ruleCode) {
  const sdCols = findSoftDeleteColumns(table);
  const ddl = serializeTable(table).ddl;

  // uniqueCount 供真库裁决时做 schema 一致性自检：
  // 建表后真库里的唯一索引条数必须等于这个数，否则说明序列化器漏了约束。
  const uniqueCount = table.uniques.length;
  const mk = (statements, expect, note) => ({
    ruleCode, table: table.name, ddl, statements, expect, note, feasible: true, uniqueCount,
  });

  switch (ruleCode) {
    case 'CP001': {
      // 期望：死行存在时，同键活行仍能插入（业务要重建）→ 被拒即缺陷
      const sd = sdCols[0];
      const unique = target;
      const keyCols = unique.items.filter((it) => it.kind === 'column').map((it) => it.name);
      if (!sd || !keyCols.length) return { feasible: false };
      const deadVal = sd.kind === 'flag' ? 1 : '2026-01-01 00:00:00';
      const liveVal = sd.kind === 'flag' ? 0 : null;
      const keyVals = {};
      for (const k of keyCols) keyVals[k] = sampleFor(columnByName(table, k) || { type: 'TEXT' });
      const dead = fillRequired(table, { ...keyVals, [sd.column.name]: deadVal }, 1);
      const live = fillRequired(table, { ...keyVals, [sd.column.name]: liveVal }, 2);
      return mk(
        [`-- 先软删除一行`, insertSql(table, dead), `-- 再用同一个业务键创建活行（业务上应当允许）`, insertSql(table, live)],
        'accept',
        `死行占着 (${keyCols.join(', ')}) 的键，同键活行插不进来`
      );
    }

    case 'CP002': {
      // 期望：两个活行同键应被拒 → 成功即缺陷
      const unique = target;
      const keyCols = unique.items.filter((it) => it.kind === 'column').map((it) => it.name);
      if (!keyCols.length) return { feasible: false };
      const keyVals = {};
      for (const k of keyCols) keyVals[k] = sampleFor(columnByName(table, k) || { type: 'TEXT' });
      const sd = sdCols[0];
      const liveVal = sd ? (sd.kind === 'flag' ? 0 : null) : undefined;
      const overrides = { ...keyVals };
      if (sd) overrides[sd.column.name] = liveVal;
      const a = fillRequired(table, overrides, 1);
      const b = fillRequired(table, overrides, 2);
      return mk(
        [`-- 两个活行，业务键完全相同（应当被唯一约束拒绝）`, insertSql(table, a), insertSql(table, b)],
        'reject',
        `活行的软删除列同为 ${liveVal === null ? 'NULL' : liveVal}，索引无法区分两行`
      );
    }

    case 'CP003': {
      const unique = target;
      const sd = sdCols[0];
      if (!sd) return { feasible: false };
      const keyCols = unique.items.filter((it) => it.kind === 'column').map((it) => it.name);
      if (!keyCols.length) return { feasible: false };
      const keyVals = {};
      for (const k of keyCols) keyVals[k] = sampleFor(columnByName(table, k) || { type: 'TEXT' });
      const verdict = livePredicateVerdict(unique.where, sd);
      if (verdict === 'excludes-live') {
        const liveVal = sd.kind === 'flag' ? 0 : null;
        const a = fillRequired(table, { ...keyVals, [sd.column.name]: liveVal }, 1);
        const b = fillRequired(table, { ...keyVals, [sd.column.name]: liveVal }, 2);
        return mk(
          [`-- 谓词把活行也排除了：两个同键活行（应当被拒）`, insertSql(table, a), insertSql(table, b)],
          'reject',
          '部分索引的谓词对活行为假，索引里没有任何活行'
        );
      }
      const deadVal = sd.kind === 'flag' ? 1 : '2026-01-01 00:00:00';
      const liveVal = sd.kind === 'flag' ? 0 : null;
      const dead = fillRequired(table, { ...keyVals, [sd.column.name]: deadVal }, 1);
      const live = fillRequired(table, { ...keyVals, [sd.column.name]: liveVal }, 2);
      return mk(
        [`-- 谓词把死行也收进来了：死行占键后同键活行（应当允许）`, insertSql(table, dead), insertSql(table, live)],
        'accept',
        '部分索引的谓词对死行为真，死行仍在索引里'
      );
    }

    case 'CP004': {
      const unique = target;
      const sd = sdCols[0];
      if (!sd || sd.kind !== 'flag') return { feasible: false };
      const keyCols = unique.items.filter((it) => it.kind === 'column').map((it) => it.name);
      if (!keyCols.length) return { feasible: false };
      const keyVals = {};
      for (const k of keyCols) keyVals[k] = sampleFor(columnByName(table, k) || { type: 'TEXT' });
      const a = fillRequired(table, { ...keyVals, [sd.column.name]: 1 }, 1);
      const b = fillRequired(table, { ...keyVals, [sd.column.name]: 1 }, 2);
      return mk(
        [`-- 同一个业务键被软删除两次（第二次删除应当允许）`, insertSql(table, a), insertSql(table, b)],
        'accept',
        '标志位为 1 的两行在唯一索引上完全相同'
      );
    }

    case 'CP010':
    case 'CP011': {
      const unique = target;
      const cols = unique.items.filter((it) => it.kind === 'column').map((it) => it.name);
      if (!cols.length) return { feasible: false };
      const overrides = {};
      for (const c of cols) overrides[c] = null;
      const a = fillRequired(table, overrides, 1);
      const b = fillRequired(table, overrides, 2);
      return mk(
        [`-- 唯一索引列全部取 NULL 的两行（第二行应当被拒）`, insertSql(table, a), insertSql(table, b)],
        'reject',
        'NULL 不等于 NULL，两行在索引上互不冲突'
      );
    }

    case 'CP012': {
      // 表达式索引：把表达式引用的列留空，索引项就是 NULL
      const unique = target;
      const exprItem = unique.items.find((it) => it.kind === 'expr' && it.ast);
      if (!exprItem) return { feasible: false };
      const cols = collectColumns(exprItem.ast);
      if (!cols.length) return { feasible: false };
      const overrides = {};
      for (const c of cols) overrides[c] = null;
      const a = fillRequired(table, overrides, 1);
      const b = fillRequired(table, overrides, 2);
      return mk(
        [
          `-- 表达式 ${exprItem.sql} 的引用列取 NULL，索引项即为 NULL（第二行应当被拒）`,
          insertSql(table, a),
          insertSql(table, b),
        ],
        'reject',
        `表达式 ${exprItem.sql} 在引用列为 NULL 时求值为 NULL，两行在索引上互不冲突`
      );
    }

    case 'CP020': {
      // CHECK 只在 FALSE 时拒绝，NULL 行整行通过
      const check = target;
      const cols = [...(check.columns || [])];
      const overrides = {};
      for (const c of cols) overrides[c] = null;
      const row = fillRequired(table, overrides, 1);
      return mk(
        [`-- 所有被 CHECK 引用的列都取 NULL（应当被拒）`, insertSql(table, row)],
        'reject',
        'CHECK 只在求值为 FALSE 时拒绝，NULL 让表达式变成 UNKNOWN'
      );
    }

    case 'CP021': {
      // 恒真 CHECK：用明显越界的值证明它一条也挡不住。
      // 不用 NULL —— 那样会被 NOT NULL 抢先拦住，测到的就不是 CHECK 了。
      const check = target;
      const cols = [...(check.columns || [])];
      const probe = (kind) => {
        if (kind === 'number') return -1;
        if (kind === 'text') return '';
        if (kind === 'bool') return 2;
        return -1;
      };
      const mkRow = (variant, seq) => {
        const o = {};
        for (const c of cols) {
          const col = columnByName(table, c);
          const kind = col ? classifyType(col.type) : 'number';
          o[c] = variant === 1 ? probe(kind) : kind === 'number' ? 999999 : kind === 'text' ? 'zzzzzzzz' : 3;
        }
        return insertSql(table, fillRequired(table, o, seq));
      };
      return mk(
        [
          `-- 恒真 CHECK：插一行明显越界的值（应当被拒）`,
          mkRow(1, 1),
          `-- 再插一行另一个方向的越界值（同样应当被拒）`,
          mkRow(2, 2),
        ],
        'reject',
        '在整个采样值域内 CHECK 都得不到 FALSE，任何值都能通过'
      );
    }

    case 'CP030': {
      const unique = target;
      const col = unique.items.find((it) => it.kind === 'column');
      if (!col) return { feasible: false };
      const a = fillRequired(table, { [col.name]: 'Mixed@Example.com' }, 1);
      const b = fillRequired(table, { [col.name]: 'mixed@example.com' }, 2);
      return mk(
        [`-- 大小写不同的同一业务键（第二行应当被拒）`, insertSql(table, a), insertSql(table, b)],
        'reject',
        '区分大小写的排序规则把两者视为不同键'
      );
    }

    default:
      return { feasible: false };
  }
}
