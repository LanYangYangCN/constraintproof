import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCounterexample, classifySqliteError, sqliteAvailable, loadSqlite, runAll } from '../src/verify.mjs';

test('本机 Node 提供 node:sqlite（否则整个真库裁决层不可用）', () => {
  assert.equal(sqliteAvailable(), true);
  assert.ok(loadSqlite());
});

test('classifySqliteError 区分四类约束错误', () => {
  assert.equal(classifySqliteError('UNIQUE constraint failed: t.a'), 'unique');
  assert.equal(classifySqliteError('CHECK constraint failed: t'), 'check');
  assert.equal(classifySqliteError('NOT NULL constraint failed: t.a'), 'notnull');
  assert.equal(classifySqliteError('FOREIGN KEY constraint failed'), 'foreign-key');
  assert.equal(classifySqliteError('no such table: t'), 'no-such-table');
  assert.equal(classifySqliteError('near "FROM": syntax error'), 'syntax');
  assert.equal(classifySqliteError('something else'), 'other');
});

test('expect=reject 且真的被拒 → refuted（静态误报，撤销）', () => {
  const ce = {
    ruleCode: 'CP010',
    ddl: ['CREATE TABLE t (a TEXT UNIQUE)'],
    statements: ["INSERT INTO t (a) VALUES ('x')", "INSERT INTO t (a) VALUES ('x')"],
    expect: 'reject',
    note: '',
  };
  const r = runCounterexample(ce);
  assert.equal(r.status, 'refuted');
  assert.equal(r.observed, 'rejected');
  assert.equal(r.errorClass, 'unique');
});

test('expect=reject 但全部写入成功 → confirmed（约束没生效）', () => {
  const ce = {
    ruleCode: 'CP010',
    ddl: ['CREATE TABLE t (a TEXT)'],
    statements: ['INSERT INTO t (a) VALUES (NULL)', 'INSERT INTO t (a) VALUES (NULL)'],
    expect: 'reject',
    note: '',
  };
  const r = runCounterexample(ce);
  assert.equal(r.status, 'confirmed');
  assert.equal(r.observed, 'accepted');
  assert.equal(r.errorClass, null);
});

test('expect=accept 且被约束拒绝 → confirmed（约束过紧）', () => {
  const ce = {
    ruleCode: 'CP001',
    ddl: ['CREATE TABLE t (a TEXT UNIQUE, deleted_at TEXT)'],
    statements: [
      "INSERT INTO t (a, deleted_at) VALUES ('x', '2026-01-01')",
      "INSERT INTO t (a, deleted_at) VALUES ('x', NULL)",
    ],
    expect: 'accept',
    note: '',
  };
  const r = runCounterexample(ce);
  assert.equal(r.status, 'confirmed');
  assert.equal(r.observed, 'rejected');
  assert.equal(r.errorClass, 'unique');
});

test('expect=accept 且写入成功 → refuted（约束没有过紧，撤销候选）', () => {
  // accept 语义：反例主张「业务上应当允许这样写」。
  // 真库放行了 = 没有「约束过紧」这回事 = 候选不成立，必须撤销。
  // 若这里返回 confirmed，accept 类候选就永远无法被撤销，等于误报永不回收。
  const ce = {
    ruleCode: 'CP001',
    ddl: ['CREATE TABLE t (a TEXT, deleted_at TEXT)'],
    statements: [
      "INSERT INTO t (a, deleted_at) VALUES ('x', '2026-01-01')",
      "INSERT INTO t (a, deleted_at) VALUES ('x', NULL)",
    ],
    expect: 'accept',
    note: '',
  };
  const r = runCounterexample(ce);
  assert.equal(r.status, 'refuted');
  assert.equal(r.observed, 'accepted');
});

test('schema 自检：真库约束条数少于模型 → inconclusive，绝不 confirmed', () => {
  // 模拟「序列化器漏掉一条约束」：模型说 2 条，DDL 只建出 1 条。
  // 若不拦住，反例会跑在一张更宽松的表上，于是「约束没挡住」恒成立 —— 假绿灯。
  const ce = {
    ruleCode: 'CP002',
    table: 't',
    uniqueCount: 2,
    ddl: ['CREATE TABLE "t" ("a" TEXT, "b" TEXT, UNIQUE ("a"))'],
    statements: ["INSERT INTO t (a, b) VALUES ('x', 'y')"],
    expect: 'reject',
    note: '',
  };
  const r = runCounterexample(ce);
  assert.equal(r.status, 'inconclusive');
  assert.equal(r.failedAt, 'parity');
  assert.match(r.message, /序列化器与解析器不一致/);
  assert.match(r.message, /2 个唯一约束/);
  assert.match(r.message, /只有 1 个/);
});

test('schema 自检：条数一致时照常裁决', () => {
  const ce = {
    ruleCode: 'CP002',
    table: 't',
    uniqueCount: 1,
    ddl: ['CREATE TABLE "t" ("a" TEXT, UNIQUE ("a"))'],
    statements: ["INSERT INTO t (a) VALUES ('x')", "INSERT INTO t (a) VALUES ('x')"],
    expect: 'reject',
    note: '',
  };
  const r = runCounterexample(ce);
  assert.equal(r.status, 'refuted');
  assert.equal(r.errorClass, 'unique');
});

test('被非目标约束拦住 → inconclusive（证据无效，不算 confirmed 也不算 refuted）', () => {
  const ce = {
    ruleCode: 'CP020',
    ddl: ['CREATE TABLE t (a TEXT NOT NULL)'],
    statements: ['INSERT INTO t (a) VALUES (NULL)'],
    expect: 'reject',
    note: '',
  };
  const r = runCounterexample(ce);
  assert.equal(r.status, 'inconclusive');
  assert.equal(r.errorClass, 'notnull');
});

test('建表失败 → inconclusive 且 failedAt=ddl（暴露序列化器 bug）', () => {
  const ce = {
    ruleCode: 'CP001',
    ddl: ['CREATE TABLE (bad syntax'],
    statements: [],
    expect: 'accept',
    note: '',
  };
  const r = runCounterexample(ce);
  assert.equal(r.status, 'inconclusive');
  assert.equal(r.failedAt, 'ddl');
  assert.equal(r.errorClass, 'syntax');
});

test('feasible=false 的反例返回 inconclusive', () => {
  assert.equal(runCounterexample({ feasible: false }).status, 'inconclusive');
});

test('sqlite 不可用时返回 unavailable（而不是抛错）', () => {
  const ce = {
    ruleCode: 'CP001',
    ddl: ['CREATE TABLE t (a TEXT)'],
    statements: [],
    expect: 'accept',
    note: '',
  };
  const r = runCounterexample(ce, { sqlite: null });
  assert.equal(r.status, 'unavailable');
  assert.match(r.message, /node:sqlite/);
});

test('每条反例用独立的内存库（互不污染）', () => {
  // 用 expect:'reject' 让「写入成功」= confirmed，两次都能独立跑通。
  const mk = (val) => ({
    ruleCode: 'X',
    ddl: ['CREATE TABLE t (a TEXT UNIQUE)'],
    statements: [`INSERT INTO t (a) VALUES ('${val}')`],
    expect: 'reject',
    note: '',
  });
  const out = runAll([mk('a'), mk('a')]);
  assert.equal(out.length, 2);
  for (const r of out) assert.equal(r.status, 'confirmed');
});

test('注释行被跳过，不当作语句执行', () => {
  const ce = {
    ruleCode: 'X',
    ddl: ['CREATE TABLE t (a TEXT)'],
    statements: ['-- 这是注释', "INSERT INTO t (a) VALUES ('x')"],
    expect: 'reject',
    note: '',
  };
  assert.equal(runCounterexample(ce).status, 'confirmed');
});
