import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDdl, findSoftDeleteColumns } from '../src/ddl.mjs';

test('解析基本表：列、类型、主键', () => {
  const r = parseDdl('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
  assert.equal(r.errors.length, 0);
  assert.equal(r.tables.length, 1);
  const t = r.tables[0];
  assert.equal(t.name, 't');
  assert.deepEqual(t.primaryKey.columns, ['id']);
  assert.equal(t.columns[0].nullable, false);
  assert.equal(t.columns[1].nullable, false);
});

test('类型带长度与精度时保留原文', () => {
  const r = parseDdl('CREATE TABLE t (a VARCHAR(255), b NUMERIC(10,2))');
  const t = r.tables[0];
  assert.match(t.columns[0].type, /VARCHAR\s*\(\s*255\s*\)/);
  assert.match(t.columns[1].type, /NUMERIC\s*\(\s*10\s*,\s*2\s*\)/);
});

test('列默认可空，NOT NULL 才置 false', () => {
  const r = parseDdl('CREATE TABLE t (a TEXT, b TEXT NOT NULL)');
  assert.equal(r.tables[0].columns[0].nullable, true);
  assert.equal(r.tables[0].columns[1].nullable, false);
});

test('列级 UNIQUE 变成一条唯一约束', () => {
  const r = parseDdl('CREATE TABLE t (email TEXT UNIQUE)');
  const t = r.tables[0];
  assert.equal(t.uniques.length, 1);
  assert.deepEqual(t.uniques[0].columns, ['email']);
  assert.equal(t.uniques[0].kind, 'column');
});

test('列级 CHECK 进表级 checks 且带 AST', () => {
  const r = parseDdl('CREATE TABLE t (amount INT CHECK (amount > 0))');
  const t = r.tables[0];
  assert.equal(t.checks.length, 1);
  assert.ok(t.checks[0].ast);
  assert.equal(t.checks[0].sql.replace(/\s+/g, ' '), 'amount > 0');
});

test('表级复合主键', () => {
  const r = parseDdl('CREATE TABLE t (a INT, b INT, PRIMARY KEY (a, b))');
  assert.deepEqual(r.tables[0].primaryKey.columns, ['a', 'b']);
  // 主键列被强制 NOT NULL
  assert.equal(r.tables[0].columns[0].nullable, false);
  assert.equal(r.tables[0].columns[1].nullable, false);
});

test('表级 UNIQUE 带约束名', () => {
  const r = parseDdl('CREATE TABLE t (a INT, b INT, CONSTRAINT uq_ab UNIQUE (a, b))');
  const u = r.tables[0].uniques[0];
  assert.equal(u.name, 'uq_ab');
  assert.deepEqual(u.columns, ['a', 'b']);
});

test('CREATE UNIQUE INDEX 并入 uniques，kind=index', () => {
  const r = parseDdl('CREATE TABLE t (a INT); CREATE UNIQUE INDEX ux ON t (a)');
  const u = r.tables[0].uniques[0];
  assert.equal(u.kind, 'index');
  assert.equal(u.name, 'ux');
  assert.deepEqual(u.columns, ['a']);
});

test('部分唯一索引的谓词被解析出 AST', () => {
  const sql = `CREATE TABLE t (a TEXT, deleted_at TIMESTAMP);
    CREATE UNIQUE INDEX ux ON t (a) WHERE deleted_at IS NULL;`;
  const u = parseDdl(sql).tables[0].uniques[0];
  assert.ok(u.where);
  assert.ok(u.where.ast);
  assert.equal(u.where.sql.replace(/\s+/g, ' '), 'deleted_at IS NULL');
});

test('表达式索引被识别为 expr 项并带 lower 标记', () => {
  const sql = `CREATE TABLE t (email TEXT);
    CREATE UNIQUE INDEX ux ON t (lower(email));`;
  const u = parseDdl(sql).tables[0].uniques[0];
  assert.equal(u.items[0].kind, 'expr');
  assert.equal(u.items[0].lower, true);
  assert.ok(u.items[0].ast);
});

test('非唯一索引进 indexes，不进 uniques', () => {
  const sql = `CREATE TABLE t (a INT); CREATE INDEX ix ON t (a);`;
  const t = parseDdl(sql).tables[0];
  assert.equal(t.uniques.length, 0);
  assert.equal(t.indexes.length, 1);
});

test('列级外键的 ON DELETE 必须被读到（否则 CP040 会被降级成 CP041）', () => {
  const sql = `CREATE TABLE p (id INTEGER PRIMARY KEY);
    CREATE TABLE c (id INTEGER PRIMARY KEY, pid INT REFERENCES p(id) ON DELETE CASCADE);`;
  const r = parseDdl(sql);
  const fk = r.tables[1].foreignKeys[0];
  assert.equal(fk.refTable, 'p');
  assert.equal(fk.onDelete, 'CASCADE');
});

test('表级外键 + ON DELETE', () => {
  const sql = `CREATE TABLE p (id INTEGER PRIMARY KEY);
    CREATE TABLE c (id INTEGER PRIMARY KEY, pid INT, FOREIGN KEY (pid) REFERENCES p(id) ON DELETE SET NULL);`;
  const fk = parseDdl(sql).tables[1].foreignKeys[0];
  assert.equal(fk.onDelete, 'SET');
});

test('ALTER TABLE ADD COLUMN', () => {
  const sql = `CREATE TABLE t (id INTEGER PRIMARY KEY);
    ALTER TABLE t ADD COLUMN email TEXT NOT NULL;`;
  const t = parseDdl(sql).tables[0];
  assert.equal(t.columns.length, 2);
  assert.equal(t.columns[1].name, 'email');
  assert.equal(t.columns[1].nullable, false);
});

test('ALTER TABLE ADD CONSTRAINT UNIQUE', () => {
  const sql = `CREATE TABLE t (a INT, b INT);
    ALTER TABLE t ADD CONSTRAINT uq UNIQUE (a, b);`;
  const t = parseDdl(sql).tables[0];
  assert.equal(t.uniques.length, 1);
  assert.equal(t.uniques[0].name, 'uq');
});

test('ALTER TABLE 引用未定义的表进 errors（不静默忽略）', () => {
  const r = parseDdl('ALTER TABLE nope ADD COLUMN x INT');
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0].message, /未定义/);
});

test('括号未闭合进 errors', () => {
  const r = parseDdl('CREATE TABLE t (a INT');
  assert.ok(r.errors.length > 0);
  assert.match(r.errors[0].message, /未闭合/);
});

test('同名表重复定义进 errors', () => {
  const r = parseDdl('CREATE TABLE t (a INT); CREATE TABLE t (b INT);');
  assert.ok(r.errors.some((e) => /重复定义/.test(e.message)));
});

test('CREATE TABLE AS SELECT 进 errors（无法静态建模）', () => {
  const r = parseDdl('CREATE TABLE t AS SELECT 1 AS a');
  assert.ok(r.errors.some((e) => /AS\/LIKE/.test(e.message)));
});

test('引号标识符与 schema 前缀', () => {
  const r = parseDdl('CREATE TABLE "my schema"."weird table" ("col one" TEXT)');
  const t = r.tables[0];
  assert.equal(t.name, 'weird table');
  assert.equal(t.columns[0].name, 'col one');
});

test('注释不影响解析', () => {
  const sql = `-- 前导注释
  CREATE TABLE t ( -- 行内注释
    a INT /* 块注释 */ NOT NULL
  );`;
  const r = parseDdl(sql);
  assert.equal(r.errors.length, 0);
  assert.equal(r.tables[0].columns[0].nullable, false);
});

test('findSoftDeleteColumns 识别时间戳型与标志型', () => {
  const r = parseDdl(`CREATE TABLE t (
    deleted_at TIMESTAMP, removed_on DATE, is_deleted INT, archived INT, note TEXT)`);
  const sd = findSoftDeleteColumns(r.tables[0]);
  const names = sd.map((s) => s.column.name).sort();
  assert.deepEqual(names, ['archived', 'deleted_at', 'is_deleted', 'removed_on']);
  assert.equal(sd.find((s) => s.column.name === 'deleted_at').kind, 'timestamp');
  assert.equal(sd.find((s) => s.column.name === 'is_deleted').kind, 'flag');
});

test('findSoftDeleteColumns 不会把 deleted_by 误判成软删除列', () => {
  const r = parseDdl('CREATE TABLE t (deleted_by TEXT, deleted_reason TEXT)');
  assert.equal(findSoftDeleteColumns(r.tables[0]).length, 0);
});

test('GENERATED 列被标记（不参与反例写入）', () => {
  const sql = `CREATE TABLE t (a TEXT, live TEXT GENERATED ALWAYS AS (a) STORED)`;
  const t = parseDdl(sql).tables[0];
  assert.equal(t.columns[1].generated, true);
});

test('COLLATE 被记录', () => {
  const sql = `CREATE TABLE t (a TEXT COLLATE NOCASE)`;
  assert.equal(parseDdl(sql).tables[0].columns[0].collate, 'NOCASE');
});
