import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDdl, findSoftDeleteColumns } from '../src/ddl.mjs';
import { buildCounterexample, serializeTable, fillRequired, insertSql } from '../src/counterexample.mjs';
import { loadSqlite } from '../src/verify.mjs';

function first(sql) {
  return parseDdl(sql).tables[0];
}

test('serializeTable → 再 parseDdl，表结构保持一致（往返一致性）', () => {
  const src = `CREATE TABLE t (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL,
    note TEXT,
    deleted_at TIMESTAMP,
    UNIQUE (email)
  );
  CREATE UNIQUE INDEX ux ON t (note) WHERE deleted_at IS NULL;`;
  const t1 = first(src);
  const ddl = serializeTable(t1).ddl;
  const t2 = first(ddl.join(';\n'));
  assert.equal(t2.columns.length, t1.columns.length);
  assert.deepEqual(
    t2.columns.map((c) => [c.name, c.nullable]),
    t1.columns.map((c) => [c.name, c.nullable])
  );
  assert.equal(t2.uniques.length, t1.uniques.length);
});

test('serializeTable 保留部分索引的 WHERE 子句', () => {
  const t = first(`CREATE TABLE t (a TEXT, deleted_at TIMESTAMP);
    CREATE UNIQUE INDEX ux ON t (a) WHERE deleted_at IS NULL;`);
  const ddl = serializeTable(t).ddl;
  assert.ok(ddl.some((s) => /WHERE deleted_at IS NULL/.test(s)));
});

test('serializeTable 保留 CHECK 与 COLLATE', () => {
  const t = first(`CREATE TABLE t (a TEXT COLLATE NOCASE, n INT CHECK (n > 0));`);
  const ddl = serializeTable(t).ddl.join('\n');
  assert.match(ddl, /CHECK \(n > 0\)/);
  assert.match(ddl, /COLLATE NOCASE/);
});

test('serializeTable 输出匿名列级 UNIQUE（三种 UNIQUE 形态一条都不能丢）', () => {
  // 曾经的 bug：`if (u.kind !== 'constraint') continue` 把列级 UNIQUE 整条丢掉。
  // DDL 依然建表成功，于是反例跑在一张没有该约束的表上，裁决结论全部失效。
  const t = first(`CREATE TABLE t (a TEXT UNIQUE);`);
  assert.match(serializeTable(t).ddl.join('\n'), /UNIQUE \("a"\)/);
});

test('serializeTable 三种 UNIQUE 形态都进 DDL，且数量与模型一致', () => {
  const t = first(`CREATE TABLE t (
    a TEXT UNIQUE,
    b TEXT,
    c TEXT,
    UNIQUE (b)
  );
  CREATE UNIQUE INDEX ux_c ON t (c);`);
  const ddl = serializeTable(t).ddl;
  const joined = ddl.join('\n');
  assert.equal(t.uniques.length, 3);
  assert.match(joined, /UNIQUE \("a"\)/);
  assert.match(joined, /UNIQUE \("b"\)/);
  assert.match(joined, /CREATE UNIQUE INDEX "ux_c" ON "t" \("c"\)/);
});

test('序列化出的 DDL 在真库里建出的唯一索引条数 == 模型条数', () => {
  // 这是「裁决者与被裁决对象必须是同一个东西」的最小检查。
  const sqlite = loadSqlite();
  if (!sqlite) return; // 老 Node 跳过
  const t = first(`CREATE TABLE t (a TEXT UNIQUE, b TEXT, UNIQUE (b));
    CREATE UNIQUE INDEX ux_a_b ON t (a, b);`);
  const db = new sqlite.DatabaseSync(':memory:');
  try {
    for (const s of serializeTable(t).ddl) db.exec(s);
    const rows = db.prepare(`PRAGMA index_list("t")`).all();
    const uniq = rows.filter((r) => r.unique && r.origin !== 'pk');
    assert.equal(uniq.length, t.uniques.length);
  } finally {
    db.close();
  }
});

test('serializeTable 跳过生成列（交给数据库算）', () => {
  const t = first(`CREATE TABLE t (a TEXT, live TEXT GENERATED ALWAYS AS (a) STORED);`);
  const ddl = serializeTable(t).ddl.join('\n');
  assert.equal(/live TEXT/.test(ddl), false);
});

test('insertSql 转义单引号', () => {
  const t = first(`CREATE TABLE t (a TEXT);`);
  const sql = insertSql(t, { a: "it's" });
  assert.match(sql, /'it''s'/);
});

test('insertSql 对 NULL 输出 NULL 而不是空字符串', () => {
  const t = first(`CREATE TABLE t (a TEXT);`);
  assert.match(insertSql(t, { a: null }), /VALUES \(NULL\)/);
});

test('fillRequired 给 NOT NULL 且无默认值的列填占位值', () => {
  const t = first(`CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT NOT NULL, b INT NOT NULL);`);
  const row = fillRequired(t, {});
  assert.equal(typeof row.a, 'string');
  assert.equal(typeof row.b, 'number');
  assert.equal(row.id, 1);
});

test('fillRequired 尊重显式覆盖（大小写不敏感）', () => {
  const t = first(`CREATE TABLE t (id INTEGER PRIMARY KEY, Email TEXT NOT NULL);`);
  const row = fillRequired(t, { email: 'k@x' });
  assert.equal(row.Email, 'k@x');
});

test('CP001 反例：期望 accept（软删除后重建同键）', () => {
  const t = first(`CREATE TABLE u (id INTEGER PRIMARY KEY, email TEXT NOT NULL, deleted_at TIMESTAMP);
    CREATE UNIQUE INDEX ux ON u (email);`);
  const ce = buildCounterexample(t, t.uniques[0], 'CP001');
  assert.equal(ce.feasible, true);
  assert.equal(ce.expect, 'accept');
  const inserts = ce.statements.filter((s) => !s.startsWith('--'));
  assert.equal(inserts.length, 2);
});

test('CP002 反例：期望 reject（两个活行同键）', () => {
  const t = first(`CREATE TABLE p (id INTEGER PRIMARY KEY, slug TEXT NOT NULL, deleted_at TIMESTAMP,
    UNIQUE (slug, deleted_at));`);
  const ce = buildCounterexample(t, t.uniques[0], 'CP002');
  assert.equal(ce.feasible, true);
  assert.equal(ce.expect, 'reject');
  // 两行都必须是活行（deleted_at 为 NULL）
  const inserts = ce.statements.filter((s) => !s.startsWith('--'));
  assert.equal(inserts.filter((s) => /NULL\)$/.test(s)).length, 2);
});

test('CP010 反例：唯一列取 NULL 的两行', () => {
  const t = first(`CREATE TABLE t (id INTEGER PRIMARY KEY, email TEXT);
    CREATE UNIQUE INDEX ux ON t (email);`);
  const ce = buildCounterexample(t, t.uniques[0], 'CP010');
  assert.equal(ce.expect, 'reject');
  assert.equal(ce.statements.filter((s) => !s.startsWith('--')).length, 2);
});

test('CP012 反例：表达式引用列取 NULL', () => {
  const t = first(`CREATE TABLE t (id INTEGER PRIMARY KEY, email TEXT);
    CREATE UNIQUE INDEX ux ON t (lower(email));`);
  const ce = buildCounterexample(t, t.uniques[0], 'CP012');
  assert.equal(ce.feasible, true);
  assert.equal(ce.expect, 'reject');
});

test('CP020 反例只有一行，且期望 reject', () => {
  const t = first(`CREATE TABLE t (id INTEGER PRIMARY KEY, amount INT CHECK (amount > 0));`);
  const ce = buildCounterexample(t, { ...t.checks[0], columns: ['amount'] }, 'CP020');
  assert.equal(ce.feasible, true);
  assert.equal(ce.expect, 'reject');
  assert.equal(ce.statements.filter((s) => !s.startsWith('--')).length, 1);
});

test('CP021 反例用越界值而不是 NULL（否则会被 NOT NULL 抢先拦住）', () => {
  const t = first(`CREATE TABLE t (id INTEGER PRIMARY KEY, n INT NOT NULL CHECK (1 = 1));`);
  const ce = buildCounterexample(t, { ...t.checks[0], columns: ['n'] }, 'CP021');
  const inserts = ce.statements.filter((s) => !s.startsWith('--'));
  assert.equal(inserts.length, 2);
  for (const s of inserts) assert.equal(/NULL/.test(s), false, s);
});

test('CP030 反例：大小写变体', () => {
  const t = first(`CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE UNIQUE INDEX ux ON t (name);`);
  const ce = buildCounterexample(t, t.uniques[0], 'CP030');
  assert.equal(ce.feasible, true);
  assert.ok(ce.statements.some((s) => /Mixed@Example\.com/.test(s)));
  assert.ok(ce.statements.some((s) => /mixed@example\.com/.test(s)));
});

test('不可构造的规则返回 feasible=false（不是抛错）', () => {
  const t = first(`CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT);`);
  const ce = buildCounterexample(t, null, 'CP040');
  assert.equal(ce.feasible, false);
});

test('CP004 反例只对 flag 型软删除可行', () => {
  const flag = first(`CREATE TABLE t (id INTEGER PRIMARY KEY, email TEXT NOT NULL, is_deleted INT NOT NULL DEFAULT 0,
    UNIQUE (email, is_deleted));`);
  assert.equal(buildCounterexample(flag, flag.uniques[0], 'CP004').feasible, true);
  const ts = first(`CREATE TABLE t (id INTEGER PRIMARY KEY, email TEXT NOT NULL, deleted_at TIMESTAMP,
    UNIQUE (email, deleted_at));`);
  assert.equal(buildCounterexample(ts, ts.uniques[0], 'CP004').feasible, false);
});
