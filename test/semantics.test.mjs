import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDdl, findSoftDeleteColumns } from '../src/ddl.mjs';
import {
  baseType, classifyType, isTextType, columnByName, uniqueCoversColumn,
  softDeleteValues, livePredicateVerdict, analyzeUnique, analyzeCheck, primaryKeyNullability,
} from '../src/semantics.mjs';

function tableOf(sql, name) {
  const r = parseDdl(sql);
  return r.tables.find((t) => t.name === name) || r.tables[0];
}

// ---------------------------------------------------------------- 类型

test('baseType 去掉括号里的长度精度', () => {
  assert.equal(baseType('VARCHAR(255)'), 'varchar');
  assert.equal(baseType('NUMERIC ( 10 , 2 )'), 'numeric');
  assert.equal(baseType('TIMESTAMP'), 'timestamp');
});

test('classifyType 分七类', () => {
  assert.equal(classifyType('TEXT'), 'text');
  assert.equal(classifyType('varchar(10)'), 'text');
  assert.equal(classifyType('citext'), 'text');
  assert.equal(classifyType('BIGINT'), 'number');
  assert.equal(classifyType('NUMERIC(10,2)'), 'number');
  assert.equal(classifyType('BOOLEAN'), 'bool');
  assert.equal(classifyType('TIMESTAMPTZ'), 'temporal');
  assert.equal(classifyType('JSONB'), 'json');
  assert.equal(classifyType('UUID'), 'uuid');
  assert.equal(classifyType('geometry'), 'other');
  assert.equal(isTextType('varchar(1)'), true);
  assert.equal(isTextType('int'), false);
});

// ---------------------------------------------------------------- 唯一性 2x2

test('CP001 场景：软删除 + 朴素唯一 → liveUniqueness=holds / deadRebuild=blocked', () => {
  const t = tableOf(`CREATE TABLE u (id INTEGER PRIMARY KEY, email TEXT NOT NULL, deleted_at TIMESTAMP);
    CREATE UNIQUE INDEX ux ON u (email);`);
  const sd = findSoftDeleteColumns(t);
  const info = analyzeUnique(t, t.uniques[0], sd);
  assert.equal(info.liveUniqueness, 'holds');
  assert.equal(info.deadRebuild, 'blocked');
  assert.equal(info.coversSoftDelete, false);
});

test('CP002 场景：软删除列进唯一索引 → liveUniqueness=void / deadRebuild=allowed', () => {
  const t = tableOf(`CREATE TABLE p (id INTEGER PRIMARY KEY, slug TEXT NOT NULL, deleted_at TIMESTAMP,
    UNIQUE (slug, deleted_at));`);
  const sd = findSoftDeleteColumns(t);
  const info = analyzeUnique(t, t.uniques[0], sd);
  assert.equal(info.liveUniqueness, 'void');
  assert.equal(info.deadRebuild, 'allowed');
  assert.ok(info.reasons.some((r) => /NULL 不等于 NULL/.test(r)));
});

test('正确写法：部分唯一索引 → liveUniqueness=holds / deadRebuild=allowed', () => {
  const t = tableOf(`CREATE TABLE o (id INTEGER PRIMARY KEY, slug TEXT NOT NULL, deleted_at TIMESTAMP);
    CREATE UNIQUE INDEX ux ON o (slug) WHERE deleted_at IS NULL;`);
  const sd = findSoftDeleteColumns(t);
  const info = analyzeUnique(t, t.uniques[0], sd);
  assert.equal(info.liveUniqueness, 'holds');
  assert.equal(info.deadRebuild, 'allowed');
  assert.equal(info.partialVerdict, 'matches-live');
});

test('谓词写反（IS NOT NULL）→ partialVerdict=excludes-live', () => {
  const t = tableOf(`CREATE TABLE o (id INTEGER PRIMARY KEY, slug TEXT NOT NULL, deleted_at TIMESTAMP);
    CREATE UNIQUE INDEX ux ON o (slug) WHERE deleted_at IS NOT NULL;`);
  const info = analyzeUnique(t, t.uniques[0], findSoftDeleteColumns(t));
  assert.equal(info.partialVerdict, 'excludes-live');
  assert.equal(info.deadRebuild, 'blocked');
});

test('谓词引用无关列 → partialVerdict=unrelated', () => {
  const t = tableOf(`CREATE TABLE o (id INTEGER PRIMARY KEY, slug TEXT NOT NULL, deleted_at TIMESTAMP, status TEXT);
    CREATE UNIQUE INDEX ux ON o (slug) WHERE status = 'live';`);
  const info = analyzeUnique(t, t.uniques[0], findSoftDeleteColumns(t));
  assert.equal(info.partialVerdict, 'unrelated');
  assert.equal(info.deadRebuild, 'blocked');
});

test('可空列 + 非部分索引 → liveUniqueness=partial', () => {
  const t = tableOf(`CREATE TABLE t (id INTEGER PRIMARY KEY, email TEXT); CREATE UNIQUE INDEX ux ON t (email);`);
  const info = analyzeUnique(t, t.uniques[0], []);
  assert.equal(info.liveUniqueness, 'partial');
  assert.deepEqual(info.nullableInIndex, ['email']);
});

test('全列可空时 nullableInIndex 覆盖所有列', () => {
  const t = tableOf(`CREATE TABLE t (a TEXT, b TEXT, UNIQUE (a, b));`);
  const info = analyzeUnique(t, t.uniques[0], []);
  assert.equal(info.nullableInIndex.length, 2);
});

test('表达式索引引用可空列 → nullableInIndex 带 expr: 前缀', () => {
  const t = tableOf(`CREATE TABLE t (id INTEGER PRIMARY KEY, email TEXT);
    CREATE UNIQUE INDEX ux ON t (lower(email));`);
  const info = analyzeUnique(t, t.uniques[0], []);
  assert.equal(info.liveUniqueness, 'partial');
  assert.ok(info.nullableInIndex.some((n) => n.startsWith('expr:')));
});

test('表达式索引引用 NOT NULL 列 → 不逃逸', () => {
  const t = tableOf(`CREATE TABLE t (id INTEGER PRIMARY KEY, email TEXT NOT NULL);
    CREATE UNIQUE INDEX ux ON t (lower(email));`);
  const info = analyzeUnique(t, t.uniques[0], []);
  assert.equal(info.liveUniqueness, 'holds');
});

test('标志型软删除列进唯一索引 → liveUniqueness 仍是 holds（0 等于 0）', () => {
  const t = tableOf(`CREATE TABLE t (id INTEGER PRIMARY KEY, email TEXT NOT NULL, is_deleted INT NOT NULL DEFAULT 0,
    UNIQUE (email, is_deleted));`);
  const info = analyzeUnique(t, t.uniques[0], findSoftDeleteColumns(t));
  assert.equal(info.liveUniqueness, 'holds');
  assert.equal(info.coversSoftDelete, true);
  assert.ok(info.reasons.some((r) => /第二次软删除/.test(r)));
});

test('uniqueCoversColumn 大小写不敏感', () => {
  const t = tableOf(`CREATE TABLE t (email TEXT, UNIQUE (EMAIL));`);
  assert.equal(uniqueCoversColumn(t.uniques[0], 'email'), true);
});

test('softDeleteValues 按类型给出活/死代表值', () => {
  assert.deepEqual(softDeleteValues({ kind: 'timestamp' }), { live: null, dead: '2026-01-01 00:00:00' });
  assert.deepEqual(softDeleteValues({ kind: 'flag' }), { live: 0, dead: 1 });
});

test('livePredicateVerdict 对无谓词返回 unrelated', () => {
  assert.equal(livePredicateVerdict(null, { kind: 'timestamp', column: { name: 'deleted_at' } }), 'unrelated');
});

test('livePredicateVerdict 对无法解析的谓词返回 unparseable', () => {
  const sd = { kind: 'timestamp', column: { name: 'deleted_at' } };
  assert.equal(livePredicateVerdict({ sql: 'x', ast: null }, sd), 'unparseable');
});

test('livePredicateVerdict 识别 flag 型活行谓词 is_deleted = 0', () => {
  const t = tableOf(`CREATE TABLE t (id INTEGER PRIMARY KEY, email TEXT NOT NULL, is_deleted INT NOT NULL DEFAULT 0);
    CREATE UNIQUE INDEX ux ON t (email) WHERE is_deleted = 0;`);
  const info = analyzeUnique(t, t.uniques[0], findSoftDeleteColumns(t));
  assert.equal(info.partialVerdict, 'matches-live');
  assert.equal(info.deadRebuild, 'allowed');
});

// ---------------------------------------------------------------- CHECK

test('CHECK amount > 0 在可空列上 nullEscapes=true', () => {
  const t = tableOf(`CREATE TABLE t (id INTEGER PRIMARY KEY, amount INT CHECK (amount > 0));`);
  const info = analyzeCheck(t.checks[0], t);
  assert.equal(info.nullEscapes, true);
  assert.equal(info.neverFalse, false);
  assert.equal(info.allNullTri, 'unknown');
});

test('CHECK 在 NOT NULL 列上 nullEscapes=false', () => {
  const t = tableOf(`CREATE TABLE t (id INTEGER PRIMARY KEY, amount INT NOT NULL CHECK (amount > 0));`);
  const info = analyzeCheck(t.checks[0], t);
  assert.equal(info.nullEscapes, false);
});

test('CHECK (1 = 1) → neverFalse=true / alwaysTrue=true', () => {
  const t = tableOf(`CREATE TABLE t (id INTEGER PRIMARY KEY, x INT CHECK (1 = 1));`);
  const info = analyzeCheck(t.checks[0], t);
  assert.equal(info.neverFalse, true);
  assert.equal(info.alwaysTrue, true);
});

test('CHECK 无法解析时返回 parseError 而不是静默通过', () => {
  const t = tableOf(`CREATE TABLE t (id INTEGER PRIMARY KEY, x INT);`);
  const info = analyzeCheck({ sql: 'a @ b', ast: null, parseError: '无法识别' }, t);
  assert.equal(info.parseError, '无法识别');
  assert.equal(info.strength, 'none');
});

test('CHECK 引用未知列时记入 unknownColumns（保守当可空）', () => {
  const t = tableOf(`CREATE TABLE t (id INTEGER PRIMARY KEY, amount INT CHECK (ghost > 0));`);
  const info = analyzeCheck(t.checks[0], t);
  assert.deepEqual(info.unknownColumns, ['ghost']);
});

// ---------------------------------------------------------------- 主键

test('primaryKeyNullability 在声明了 NULL 的主键上报出来', () => {
  const t = tableOf(`CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT NULL, b TEXT NULL, PRIMARY KEY (a, b));`);
  // 表级主键会把列强制 NOT NULL，所以这里应该没有可空列
  const pk = primaryKeyNullability(t);
  assert.deepEqual(pk.nullable, []);
});

test('columnByName 大小写不敏感', () => {
  const t = tableOf(`CREATE TABLE t (Email TEXT);`);
  assert.ok(columnByName(t, 'EMAIL'));
  assert.equal(columnByName(t, 'nope'), null);
});
