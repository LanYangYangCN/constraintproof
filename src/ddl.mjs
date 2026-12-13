// ddl.mjs — DDL 解析：把 CREATE TABLE / CREATE INDEX / ALTER TABLE 解析成 schema 模型。
// 只依赖 lexer 与 expr（都是纯叶子），自身不 import 任何分析/报告模块。
//
// 解析失败一律进 errors 数组。上层必须把「有 errors 的表」当成不可判定（弃权），
// 不能当成「没有发现问题」—— 后者会让一份写错的 SQL 静默变成绿灯。

import { tokenize, TOK } from './lexer.mjs';
import { parseExpr } from './expr.mjs';

const TABLE_CONSTRAINT_HEADS = new Set(['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'CHECK', 'FOREIGN', 'KEY', 'INDEX', 'EXCLUDE']);
const COLUMN_CONSTRAINT_STOP = new Set([
  'NOT', 'NULL', 'PRIMARY', 'UNIQUE', 'CHECK', 'DEFAULT', 'REFERENCES',
  'GENERATED', 'AS', 'COLLATE', 'CONSTRAINT', 'AUTOINCREMENT', 'AUTO_INCREMENT',
  'IDENTITY', 'STORED', 'VIRTUAL', 'COMMENT', 'ON',
]);

/** 表级/列级约束的解析上下文。 */
function makeTable(name) {
  return {
    name,
    columns: [],
    primaryKey: null, // { columns: [], name, line }
    uniques: [], // { name, kind:'constraint'|'index', items:[], columns:[], where, line }
    checks: [], // { name, sql, ast, columns, line }
    foreignKeys: [], // { name, columns, refTable, refColumns, onDelete, line }
    indexes: [], // 非唯一索引也记，用于「重复索引」与「覆盖」判定
    line: 0,
  };
}

function tokText(t) {
  if (!t) return '';
  if (t.type === TOK.STRING) return `'${t.value}'`;
  return t.value;
}

function sliceTokens(tokens, from, to) {
  return tokens.slice(from, to).map(tokText).join(' ');
}

/** 在 tokens[from, to) 里找深度 0 的逗号位置。 */
function splitTopLevel(tokens, from, to) {
  const parts = [];
  let depth = 0;
  let start = from;
  for (let i = from; i < to; i++) {
    const t = tokens[i];
    if (t.type === TOK.PUNCT && t.value === '(') depth++;
    else if (t.type === TOK.PUNCT && t.value === ')') depth--;
    else if (t.type === TOK.PUNCT && t.value === ',' && depth === 0) {
      parts.push([start, i]);
      start = i + 1;
    }
  }
  if (start < to) parts.push([start, to]);
  return parts;
}

/** 找与 tokens[openIdx] 的 '(' 配对的 ')' 下标；找不到返回 -1。 */
function matchParen(tokens, openIdx, to) {
  let depth = 0;
  for (let i = openIdx; i < to; i++) {
    const t = tokens[i];
    if (t.type === TOK.PUNCT && t.value === '(') depth++;
    else if (t.type === TOK.PUNCT && t.value === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 解析括号内的列名列表 `(a, b, c)`。 */
function parseColumnList(tokens, openIdx, to) {
  const close = matchParen(tokens, openIdx, to);
  if (close === -1) return { columns: [], close: -1 };
  const cols = [];
  for (const [s, e] of splitTopLevel(tokens, openIdx + 1, close)) {
    // 只取第一个标识符，忽略 ASC/DESC/长度等
    for (let i = s; i < e; i++) {
      if (tokens[i].type === TOK.IDENT) {
        cols.push(tokens[i].value);
        break;
      }
    }
  }
  return { columns: cols, close };
}

/** 解析索引项：可能是列名，也可能是表达式 `lower(email)`。 */
function parseIndexItems(tokens, openIdx, to) {
  const close = matchParen(tokens, openIdx, to);
  if (close === -1) return { items: [], close: -1 };
  const items = [];
  for (const [s, e] of splitTopLevel(tokens, openIdx + 1, close)) {
    const seg = tokens.slice(s, e);
    if (seg.length === 0) continue;
    const first = seg[0];
    const isCall = seg.some((t) => t.type === TOK.PUNCT && t.value === '(');
    if (isCall) {
      const sql = sliceTokens(tokens, s, e);
      let ast = null;
      try {
        ast = parseExpr(sql);
      } catch {
        ast = null;
      }
      items.push({ kind: 'expr', sql, ast, lower: /\blower\s*\(/i.test(sql), upper: /\bupper\s*\(/i.test(sql) });
    } else if (first.type === TOK.IDENT) {
      // 列名后面可能跟 ASC/DESC/COLLATE，只取名字
      items.push({ kind: 'column', name: first.value, lower: false, upper: false });
    }
  }
  return { items, close };
}

function findKeyword(tokens, from, to, word) {
  for (let i = from; i < to; i++) {
    if (tokens[i].type === TOK.IDENT && !tokens[i].quoted && tokens[i].upper === word) return i;
  }
  return -1;
}

/** 读一个可能带 schema 前缀的表名，返回 { name, next }。 */
function readTableName(tokens, i, to) {
  let name = '';
  let j = i;
  if (j < to && tokens[j].type === TOK.IDENT) {
    name = tokens[j].value;
    j++;
    while (j + 1 < to && tokens[j].type === TOK.PUNCT && tokens[j].value === '.' && tokens[j + 1].type === TOK.IDENT) {
      name = tokens[j + 1].value; // 取最后一段作为表名
      j += 2;
    }
  }
  return { name, next: j };
}

// ---------------------------------------------------------------- 列定义

function parseColumnDef(tokens, from, to, table) {
  const first = tokens[from];
  if (!first || first.type !== TOK.IDENT) return null;

  const col = {
    name: first.value,
    type: '',
    nullable: true, // SQL 默认允许 NULL
    default: null,
    primaryKey: false,
    unique: false,
    checks: [],
    references: null,
    generated: false,
    line: 0,
  };

  let i = from + 1;
  // 类型：连续 token 直到遇到约束关键字（括号内是长度/精度）
  const typeParts = [];
  let depth = 0;
  while (i < to) {
    const t = tokens[i];
    if (t.type === TOK.PUNCT && t.value === '(') depth++;
    if (t.type === TOK.PUNCT && t.value === ')') depth--;
    if (depth === 0 && t.type === TOK.IDENT && !t.quoted && COLUMN_CONSTRAINT_STOP.has(t.upper) && typeParts.length > 0) break;
    typeParts.push(tokText(t));
    i++;
  }
  col.type = typeParts.join(' ').replace(/\s+/g, ' ').trim();

  while (i < to) {
    const t = tokens[i];
    if (t.type !== TOK.IDENT || t.quoted) {
      i++;
      continue;
    }
    const u = t.upper;

    if (u === 'NOT' && tokens[i + 1] && tokens[i + 1].upper === 'NULL') {
      col.nullable = false;
      i += 2;
      continue;
    }
    if (u === 'NULL') {
      col.nullable = true;
      i++;
      continue;
    }
    if (u === 'PRIMARY' && tokens[i + 1] && tokens[i + 1].upper === 'KEY') {
      col.primaryKey = true;
      col.nullable = false; // 主键列隐含 NOT NULL（SQLite 的 rowid 别名除外，见文档）
      i += 2;
      continue;
    }
    if (u === 'UNIQUE') {
      col.unique = true;
      i++;
      continue;
    }
    if (u === 'DEFAULT') {
      i++;
      const start = i;
      let d = 0;
      while (i < to) {
        const tk = tokens[i];
        if (tk.type === TOK.PUNCT && tk.value === '(') d++;
        if (tk.type === TOK.PUNCT && tk.value === ')') d--;
        if (d === 0 && tk.type === TOK.IDENT && !tk.quoted && COLUMN_CONSTRAINT_STOP.has(tk.upper)) break;
        i++;
      }
      col.default = sliceTokens(tokens, start, i);
      continue;
    }
    if (u === 'CHECK') {
      if (tokens[i + 1] && tokens[i + 1].value === '(') {
        const close = matchParen(tokens, i + 1, to);
        if (close === -1) {
          col.checks.push({ name: null, sql: '', ast: null, parseError: '括号未闭合' });
          i = to;
          continue;
        }
        const sql = sliceTokens(tokens, i + 2, close);
        let ast = null;
        let parseError = null;
        try {
          ast = parseExpr(sql);
        } catch (e) {
          parseError = e.message;
        }
        col.checks.push({ name: null, sql, ast, parseError });
        i = close + 1;
        continue;
      }
      i++;
      continue;
    }
    if (u === 'REFERENCES') {
      const { name, next } = readTableName(tokens, i + 1, to);
      const ref = { table: name, columns: [], onDelete: null };
      let j = next;
      if (j < to && tokens[j].value === '(') {
        const { columns, close } = parseColumnList(tokens, j, to);
        ref.columns = columns;
        j = close === -1 ? to : close + 1;
      }
      // 列级外键的 ON DELETE 也要读 —— 丢掉它会把 CP040（级联永不触发）降级成 CP041
      while (j < to) {
        const tk = tokens[j];
        if (tk.type === TOK.IDENT && !tk.quoted && tk.upper === 'ON' && tokens[j + 1] && tokens[j + 1].upper === 'DELETE') {
          ref.onDelete = tokens[j + 2] ? tokens[j + 2].upper : null;
          j += 3;
          continue;
        }
        if (tk.type === TOK.IDENT && !tk.quoted && ['NOT', 'NULL', 'UNIQUE', 'CHECK', 'DEFAULT', 'PRIMARY', 'COLLATE', 'GENERATED', 'REFERENCES', 'CONSTRAINT'].includes(tk.upper)) break;
        j++;
      }
      col.references = ref;
      i = j;
      continue;
    }
    if (u === 'GENERATED') {
      col.generated = true;
      i++;
      continue;
    }
    if (u === 'AS' && tokens[i + 1] && tokens[i + 1].value === '(') {
      // SQLite: col AS (expr) —— 生成列
      col.generated = true;
      const close = matchParen(tokens, i + 1, to);
      i = close === -1 ? to : close + 1;
      continue;
    }
    if (u === 'COLLATE') {
      col.collate = tokens[i + 1] ? tokens[i + 1].value : null;
      i += 2;
      continue;
    }
    i++;
  }

  return col;
}

// ---------------------------------------------------------------- 表体

function parseTableBody(tokens, openIdx, closeIdx, table, errors) {
  for (const [s, e] of splitTopLevel(tokens, openIdx + 1, closeIdx)) {
    if (s >= e) continue;
    let head = s;
    let constraintName = null;

    if (tokens[head] && tokens[head].type === TOK.IDENT && !tokens[head].quoted && tokens[head].upper === 'CONSTRAINT') {
      constraintName = tokens[head + 1] ? tokens[head + 1].value : null;
      head += 2;
    }

    const kw = tokens[head];
    const kwUpper = kw && kw.type === TOK.IDENT && !kw.quoted ? kw.upper : null;

    if (kwUpper === 'PRIMARY' && tokens[head + 1] && tokens[head + 1].upper === 'KEY') {
      const open = head + 2;
      if (tokens[open] && tokens[open].value === '(') {
        const { columns } = parseColumnList(tokens, open, e);
        table.primaryKey = { columns, name: constraintName, line: kw.start };
      }
      continue;
    }

    if (kwUpper === 'UNIQUE') {
      let open = head + 1;
      // UNIQUE KEY name (cols) / UNIQUE INDEX name (cols)
      if (tokens[open] && tokens[open].type === TOK.IDENT && !tokens[open].quoted
        && (tokens[open].upper === 'KEY' || tokens[open].upper === 'INDEX')) open++;
      if (tokens[open] && tokens[open].type === TOK.IDENT && tokens[open].value !== '(') {
        if (!constraintName) constraintName = tokens[open].value;
        open++;
      }
      if (tokens[open] && tokens[open].value === '(') {
        const { items } = parseIndexItems(tokens, open, e);
        table.uniques.push({
          name: constraintName,
          kind: 'constraint',
          items,
          columns: items.filter((it) => it.kind === 'column').map((it) => it.name),
          where: null,
          line: kw.start,
        });
      }
      continue;
    }

    if (kwUpper === 'CHECK') {
      const open = head + 1;
      if (tokens[open] && tokens[open].value === '(') {
        const close = matchParen(tokens, open, e);
        const sql = close === -1 ? '' : sliceTokens(tokens, open + 1, close);
        let ast = null;
        let parseError = null;
        try {
          ast = parseExpr(sql);
        } catch (err) {
          parseError = err.message;
        }
        table.checks.push({ name: constraintName, sql, ast, parseError, line: kw.start });
      }
      continue;
    }

    if (kwUpper === 'FOREIGN' && tokens[head + 1] && tokens[head + 1].upper === 'KEY') {
      const open = head + 2;
      const { columns } = parseColumnList(tokens, open, e);
      const refIdx = findKeyword(tokens, open, e, 'REFERENCES');
      let refTable = '';
      let refColumns = [];
      let onDelete = null;
      if (refIdx !== -1) {
        const r = readTableName(tokens, refIdx + 1, e);
        refTable = r.name;
        if (tokens[r.next] && tokens[r.next].value === '(') {
          refColumns = parseColumnList(tokens, r.next, e).columns;
        }
        const delIdx = findKeyword(tokens, r.next, e, 'ON');
        if (delIdx !== -1 && tokens[delIdx + 1] && tokens[delIdx + 1].upper === 'DELETE') {
          onDelete = tokens[delIdx + 2] ? tokens[delIdx + 2].upper : null;
        }
      }
      table.foreignKeys.push({ name: constraintName, columns, refTable, refColumns, onDelete, line: kw.start });
      continue;
    }

    if (kwUpper === 'KEY' || kwUpper === 'INDEX') {
      let open = head + 1;
      if (tokens[open] && tokens[open].type === TOK.IDENT && tokens[open].value !== '(') {
        constraintName = tokens[open].value;
        open++;
      }
      if (tokens[open] && tokens[open].value === '(') {
        const { items } = parseIndexItems(tokens, open, e);
        table.indexes.push({ name: constraintName, items, unique: false, where: null, line: kw.start });
      }
      continue;
    }

    // 列定义
    const col = parseColumnDef(tokens, s, e, table);
    if (!col) {
      errors.push({ message: `无法解析表 ${table.name} 的列定义：${sliceTokens(tokens, s, e).slice(0, 80)}`, line: kw ? kw.start : 0 });
      continue;
    }
    table.columns.push(col);

    if (col.primaryKey) {
      if (!table.primaryKey) table.primaryKey = { columns: [col.name], name: null, line: col.line };
      else table.primaryKey.columns.push(col.name);
    }
    if (col.unique) {
      table.uniques.push({
        name: null,
        kind: 'column',
        items: [{ kind: 'column', name: col.name, lower: false, upper: false }],
        columns: [col.name],
        where: null,
        line: col.line,
      });
    }
    if (col.references) {
      table.foreignKeys.push({
        name: null,
        columns: [col.name],
        refTable: col.references.table,
        refColumns: col.references.columns,
        onDelete: col.references.onDelete || null,
        line: col.line,
      });
    }
    for (const c of col.checks) {
      table.checks.push({ name: c.name, sql: c.sql, ast: c.ast, parseError: c.parseError, line: col.line });
    }
  }
}

// ---------------------------------------------------------------- 语句分派

function parseStatements(tokens, errors) {
  const tables = new Map();
  const indexes = [];

  // 按深度 0 的分号切分语句
  const stmts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === TOK.PUNCT && t.value === '(') depth++;
    else if (t.type === TOK.PUNCT && t.value === ')') depth--;
    else if ((t.type === TOK.PUNCT && t.value === ';') || t.type === TOK.EOF) {
      if (i > start) stmts.push([start, i]);
      start = i + 1;
    }
  }

  for (const [s, e] of stmts) {
    const head = tokens[s];
    if (!head || head.type !== TOK.IDENT) continue;
    const hu = head.upper;

    if (hu === 'CREATE') {
      let i = s + 1;
      let unique = false;
      if (tokens[i] && tokens[i].upper === 'UNIQUE') {
        unique = true;
        i++;
      }
      // 跳过 OR REPLACE / TEMP / TEMPORARY / IF NOT EXISTS
      while (i < e && tokens[i].type === TOK.IDENT && !tokens[i].quoted
        && ['OR', 'REPLACE', 'TEMP', 'TEMPORARY'].includes(tokens[i].upper)) i++;
      if (tokens[i] && tokens[i].upper === 'TABLE') {
        i++;
        while (i < e && tokens[i].type === TOK.IDENT && tokens[i].upper === 'IF') i += 3; // IF NOT EXISTS
        const { name, next } = readTableName(tokens, i, e);
        i = next;
        const open = i;
        if (tokens[open] && tokens[open].value === '(') {
          const close = matchParen(tokens, open, e);
          if (close === -1) {
            errors.push({ message: `表 ${name} 的括号未闭合`, line: head.start });
            continue;
          }
          const table = makeTable(name);
          table.line = head.start;
          parseTableBody(tokens, open, close, table, errors);
          if (tables.has(name)) {
            errors.push({ message: `表 ${name} 被重复定义（同名 CREATE TABLE）`, line: head.start });
          }
          tables.set(name, table);
        } else {
          // CREATE TABLE ... AS SELECT / LIKE：无法静态建模
          errors.push({ message: `表 ${name} 使用了 CREATE TABLE AS/LIKE，无法静态建模`, line: head.start });
        }
        continue;
      }
      if (tokens[i] && tokens[i].upper === 'INDEX') {
        i++;
        // 跳过 IF NOT EXISTS
        while (i < e && tokens[i].type === TOK.IDENT && ['IF', 'NOT', 'EXISTS'].includes(tokens[i].upper)) i++;
        const idxName = tokens[i] ? tokens[i].value : null;
        i++;
        const onIdx = findKeyword(tokens, i, e, 'ON');
        if (onIdx === -1) {
          errors.push({ message: `索引 ${idxName} 缺少 ON 子句`, line: head.start });
          continue;
        }
        const { name: tableName, next } = readTableName(tokens, onIdx + 1, e);
        let j = next;
        if (!tokens[j] || tokens[j].value !== '(') {
          errors.push({ message: `索引 ${idxName} 缺少列列表`, line: head.start });
          continue;
        }
        const { items, close } = parseIndexItems(tokens, j, e);
        let where = null;
        const whereIdx = findKeyword(tokens, close === -1 ? e : close, e, 'WHERE');
        if (whereIdx !== -1) {
          const sql = sliceTokens(tokens, whereIdx + 1, e);
          let ast = null;
          let parseError = null;
          try {
            ast = parseExpr(sql);
          } catch (err) {
            parseError = err.message;
          }
          where = { sql, ast, parseError };
        }
        indexes.push({
          name: idxName,
          table: tableName,
          unique,
          items,
          columns: items.filter((it) => it.kind === 'column').map((it) => it.name),
          where,
          line: head.start,
        });
        continue;
      }
      continue;
    }

    if (hu === 'ALTER' && tokens[s + 1] && tokens[s + 1].upper === 'TABLE') {
      const { name, next } = readTableName(tokens, s + 2, e);
      const table = tables.get(name);
      if (!table) {
        errors.push({ message: `ALTER TABLE 引用了未定义的表 ${name}`, line: head.start });
        continue;
      }
      let i = next;
      while (i < e) {
        const t = tokens[i];
        if (t.type !== TOK.IDENT) {
          i++;
          continue;
        }
        if (t.upper === 'ADD') {
          let j = i + 1;
          if (tokens[j] && tokens[j].upper === 'COLUMN') j++;
          const isConstraint = tokens[j] && tokens[j].type === TOK.IDENT && !tokens[j].quoted
            && TABLE_CONSTRAINT_HEADS.has(tokens[j].upper);
          // 找到这条 ADD 的结束（下一个深度 0 的 ADD/DROP/ALTER/RENAME 或语句尾）
          let end = e;
          let d = 0;
          for (let k = j; k < e; k++) {
            const tk = tokens[k];
            if (tk.type === TOK.PUNCT && tk.value === '(') d++;
            else if (tk.type === TOK.PUNCT && tk.value === ')') d--;
            else if (d === 0 && tk.type === TOK.IDENT && !tk.quoted
              && ['ADD', 'DROP', 'ALTER', 'RENAME'].includes(tk.upper) && k > j) {
              end = k;
              break;
            }
          }
          if (isConstraint) {
            applySingleConstraint(tokens, j, end, table, errors);
          } else {
            const col = parseColumnDef(tokens, j, end, table);
            if (col) {
              table.columns.push(col);
              if (col.unique) {
                table.uniques.push({
                  name: null,
                  kind: 'column',
                  items: [{ kind: 'column', name: col.name, lower: false, upper: false }],
                  columns: [col.name],
                  where: null,
                  line: col.line,
                });
              }
              if (col.primaryKey) {
                if (!table.primaryKey) table.primaryKey = { columns: [col.name], name: null, line: col.line };
                else table.primaryKey.columns.push(col.name);
              }
              if (col.references) {
                table.foreignKeys.push({
                  name: null, columns: [col.name], refTable: col.references.table,
                  refColumns: col.references.columns, onDelete: col.references.onDelete || null, line: col.line,
                });
              }
              for (const c of col.checks) {
                table.checks.push({ name: c.name, sql: c.sql, ast: c.ast, parseError: c.parseError, line: col.line });
              }
            }
          }
          i = end;
          continue;
        }
        if (t.upper === 'DROP') {
          i += 2;
          if (tokens[i] && tokens[i].upper === 'COLUMN') i++;
          continue;
        }
        i++;
      }
      continue;
    }
  }

  // 唯一索引并入表的 uniques（部分唯一索引只能以这种形态出现）
  for (const idx of indexes) {
    const table = tables.get(idx.table);
    if (!table) {
      errors.push({ message: `索引 ${idx.name} 引用了未定义的表 ${idx.table}`, line: idx.line });
      continue;
    }
    if (idx.unique) {
      table.uniques.push({
        name: idx.name,
        kind: 'index',
        items: idx.items,
        columns: idx.columns,
        where: idx.where,
        line: idx.line,
      });
    } else {
      table.indexes.push({ name: idx.name, items: idx.items, unique: false, where: idx.where, line: idx.line });
    }
  }

  return { tables: [...tables.values()], errors };
}

/** ALTER TABLE ... ADD CONSTRAINT 的单条路径。 */
function applySingleConstraint(tokens, from, to, table, errors) {
  let head = from;
  let constraintName = null;
  if (tokens[head] && tokens[head].upper === 'CONSTRAINT') {
    constraintName = tokens[head + 1] ? tokens[head + 1].value : null;
    head += 2;
  }
  const kw = tokens[head];
  const kwUpper = kw && kw.type === TOK.IDENT && !kw.quoted ? kw.upper : null;

  if (kwUpper === 'UNIQUE') {
    let open = head + 1;
    if (tokens[open] && tokens[open].type === TOK.IDENT && !tokens[open].quoted
      && (tokens[open].upper === 'KEY' || tokens[open].upper === 'INDEX')) open++;
    if (tokens[open] && tokens[open].type === TOK.IDENT && tokens[open].value !== '(') {
      if (!constraintName) constraintName = tokens[open].value;
      open++;
    }
    if (tokens[open] && tokens[open].value === '(') {
      const { items } = parseIndexItems(tokens, open, to);
      table.uniques.push({
        name: constraintName,
        kind: 'constraint',
        items,
        columns: items.filter((it) => it.kind === 'column').map((it) => it.name),
        where: null,
        line: kw.start,
      });
    }
    return;
  }
  if (kwUpper === 'CHECK') {
    const open = head + 1;
    if (tokens[open] && tokens[open].value === '(') {
      const close = matchParen(tokens, open, to);
      const sql = close === -1 ? '' : sliceTokens(tokens, open + 1, close);
      let ast = null;
      let parseError = null;
      try {
        ast = parseExpr(sql);
      } catch (err) {
        parseError = err.message;
      }
      table.checks.push({ name: constraintName, sql, ast, parseError, line: kw.start });
    }
    return;
  }
  if (kwUpper === 'PRIMARY' && tokens[head + 1] && tokens[head + 1].upper === 'KEY') {
    const open = head + 2;
    if (tokens[open] && tokens[open].value === '(') {
      table.primaryKey = { columns: parseColumnList(tokens, open, to).columns, name: constraintName, line: kw.start };
    }
    return;
  }
  if (kwUpper === 'FOREIGN') {
    const open = head + 2;
    const { columns } = parseColumnList(tokens, open, to);
    const refIdx = findKeyword(tokens, open, to, 'REFERENCES');
    if (refIdx !== -1) {
      const r = readTableName(tokens, refIdx + 1, to);
      let refColumns = [];
      if (tokens[r.next] && tokens[r.next].value === '(') {
        refColumns = parseColumnList(tokens, r.next, to).columns;
      }
      const delIdx = findKeyword(tokens, r.next, to, 'ON');
      let onDelete = null;
      if (delIdx !== -1 && tokens[delIdx + 1] && tokens[delIdx + 1].upper === 'DELETE') {
        onDelete = tokens[delIdx + 2] ? tokens[delIdx + 2].upper : null;
      }
      table.foreignKeys.push({ name: constraintName, columns, refTable: r.name, refColumns, onDelete, line: kw.start });
    }
    return;
  }
  errors.push({ message: `ALTER TABLE ${table.name} 的约束类型 ${kwUpper} 暂不支持`, line: kw ? kw.start : 0 });
}

/**
 * 解析一段 DDL 文本。
 * 返回 { tables, errors, statements } —— errors 非空即「不可判定」，上层不得当成通过。
 */
export function parseDdl(sql) {
  const tokens = tokenize(sql);
  const { tables, errors } = parseStatements(tokens, []);

  // 列名解析：把每列的 nullable 补齐（主键列强制 NOT NULL，但 SQLite 允许 INTEGER PRIMARY KEY 为 rowid）
  for (const table of tables) {
    for (const col of table.columns) {
      if (col.primaryKey) col.nullable = false;
    }
    // 表级主键也要把对应列标成 NOT NULL
    if (table.primaryKey && table.primaryKey.columns.length) {
      for (const name of table.primaryKey.columns) {
        const col = table.columns.find((c) => c.name.toLowerCase() === String(name).toLowerCase());
        if (col) col.nullable = false;
      }
    }
  }

  return { tables, errors, statements: tokens.filter((t) => t.type !== TOK.EOF).length };
}

/** 找表里的软删除列：deleted_at / deleted_on / is_deleted / deleted / removed_at。 */
export function findSoftDeleteColumns(table) {
  const out = [];
  for (const col of table.columns) {
    const n = col.name.toLowerCase();
    if (/^(deleted_at|deleted_on|deleted_time|removed_at|removed_on|archived_at)$/.test(n)) {
      out.push({ column: col, kind: 'timestamp' });
    } else if (/^(is_deleted|is_removed|is_archived|deleted|removed|archived)$/.test(n)) {
      out.push({ column: col, kind: 'flag' });
    }
  }
  return out;
}
