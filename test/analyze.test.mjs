import { test } from 'node:test';
import assert from 'node:assert/strict';
import { audit, verifyOnly, sortFindings, computeExitCode, VERDICTS } from '../src/analyze.mjs';

const FOUR_DEFECTS = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY, email TEXT NOT NULL, deleted_at TIMESTAMP,
  balance NUMERIC(10,2) CHECK (balance >= 0)
);
CREATE UNIQUE INDEX ux_users_email ON users (email);

CREATE TABLE projects (
  id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL, slug TEXT NOT NULL, deleted_at TIMESTAMP,
  UNIQUE (account_id, slug, deleted_at)
);

CREATE TABLE orgs (
  id INTEGER PRIMARY KEY, slug TEXT NOT NULL, deleted_at TIMESTAMP
);
CREATE UNIQUE INDEX ux_orgs_slug_live ON orgs (slug) WHERE deleted_at IS NULL;

CREATE TABLE flags (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0,
  CHECK (enabled = 0 OR enabled = 1 OR 1 = 1)
);
`;

test('四类缺陷各自被坐实，规则码精确匹配', () => {
  const r = audit(FOUR_DEFECTS);
  const codes = r.findings.map((f) => f.ruleCode).sort();
  assert.deepEqual(codes, ['CP001', 'CP002', 'CP020', 'CP021', 'CP030']);
  assert.equal(r.verdict, VERDICTS.DEFECTS);
  assert.equal(r.exitCode, 1);
});

test('每条 finding 都带 confirmed 证据与可执行反例', () => {
  const r = audit(FOUR_DEFECTS);
  for (const f of r.findings) {
    assert.equal(f.verification.status, 'confirmed', f.ruleCode);
    assert.ok(Array.isArray(f.counterexample.sql));
    assert.ok(f.counterexample.sql.length > 0);
    assert.ok(['reject', 'accept'].includes(f.counterexample.expect));
  }
});

test('正确写法的部分唯一索引不会被报成 CP001/CP002/CP003', () => {
  const r = audit(FOUR_DEFECTS);
  const onOrgs = r.findings.filter((f) => f.table === 'orgs' && ['CP001', 'CP002', 'CP003'].includes(f.ruleCode));
  assert.equal(onOrgs.length, 0);
});

test('两列都 NOT NULL 的复合唯一索引不会被报成 NULL 逃逸', () => {
  const r = audit(`CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT NOT NULL, b TEXT NOT NULL, UNIQUE (a, b));`);
  // CP030（大小写）是 info 提示，允许存在；关键是不能报 CP010/CP011
  const nullRules = r.findings.filter((f) => ['CP010', 'CP011', 'CP012'].includes(f.ruleCode));
  assert.equal(nullRules.length, 0);
  assert.equal(r.verdict, VERDICTS.NOTES);
});

test('failOn=warning 让 warning 也阻断', () => {
  const sql = `CREATE TABLE t (id INTEGER PRIMARY KEY, email TEXT NOT NULL, deleted_at TIMESTAMP);
    CREATE UNIQUE INDEX ux ON t (email);`;
  const err = audit(sql, { failOn: 'error' });
  const warn = audit(sql, { failOn: 'warning' });
  assert.equal(err.exitCode, 1);
  assert.equal(warn.exitCode, 1);
});

test('failOn=none 时永不阻断（但 findings 照常输出）', () => {
  const r = audit(FOUR_DEFECTS, { failOn: 'none' });
  assert.ok(r.findings.length > 0);
  assert.equal(r.exitCode, 0);
});

test('failOn=critical 时只有 critical 阻断', () => {
  const sql = `CREATE TABLE u (id INTEGER PRIMARY KEY, email TEXT NOT NULL, deleted_at TIMESTAMP);
    CREATE UNIQUE INDEX ux ON u (email);`;
  // 只有 CP001（error）没有 critical
  const r = audit(sql, { failOn: 'critical' });
  assert.ok(r.findings.some((f) => f.ruleCode === 'CP001'));
  assert.equal(r.exitCode, 0);
});

test('--no-verify 时结论降级为 unverified，退出码 3', () => {
  const r = audit(FOUR_DEFECTS, { verify: false });
  assert.equal(r.verdict, VERDICTS.UNVERIFIED);
  assert.equal(r.exitCode, 3);
  assert.equal(r.findings.length, 0);
  assert.ok(r.staticFindings.length > 0);
});

test('sqlite 不可用时结论降级为 unverified，退出码 3', () => {
  const r = audit(FOUR_DEFECTS, { sqlite: null });
  assert.equal(r.verdict, VERDICTS.UNVERIFIED);
  assert.equal(r.exitCode, 3);
  assert.equal(r.coverage.sqliteAvailable, false);
});

test('空输入 → unparseable，退出码 3（不能说"没问题"）', () => {
  const r = audit('');
  assert.equal(r.verdict, VERDICTS.UNPARSEABLE);
  assert.equal(r.exitCode, 3);
});

test('只有注释的输入同样 unparseable', () => {
  const r = audit('-- 什么都没有\n');
  assert.equal(r.verdict, VERDICTS.UNPARSEABLE);
  assert.equal(r.exitCode, 3);
});

test('部分语句解析失败时披露 unparsedStatements，且不影响已解析部分的结论', () => {
  const sql = `${FOUR_DEFECTS}\nALTER TABLE nope ADD COLUMN x INT;`;
  const r = audit(sql);
  assert.ok(r.coverage.unparsedStatements > 0);
  assert.ok(r.findings.length > 0);
  assert.equal(r.verdict, VERDICTS.DEFECTS);
});

test('重复唯一索引只报一条 CP051，组内索引不再各报 CP030', () => {
  const sql = `CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE UNIQUE INDEX a ON t (name);
    CREATE UNIQUE INDEX b ON t (name);`;
  const r = audit(sql);
  const codes = [...r.findings, ...r.staticFindings].map((f) => f.ruleCode);
  assert.deepEqual(codes, ['CP051']);
});

test('CP050 只在没有唯一索引时出现，且是静态项', () => {
  const r = audit(`CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT);`);
  assert.ok(r.staticFindings.some((f) => f.ruleCode === 'CP050'));
  assert.equal(r.findings.length, 0);
});

test('软删除表无唯一索引报 CP005 而不是 CP050', () => {
  const r = audit(`CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, deleted_at TIMESTAMP);`);
  assert.ok(r.staticFindings.some((f) => f.ruleCode === 'CP005'));
  assert.equal(r.staticFindings.some((f) => f.ruleCode === 'CP050'), false);
});

test('外键指向软删除父表报 CP040/CP041（静态）', () => {
  const cascade = audit(`CREATE TABLE p (id INTEGER PRIMARY KEY, deleted_at TIMESTAMP);
    CREATE TABLE c (id INTEGER PRIMARY KEY, pid INT REFERENCES p(id) ON DELETE CASCADE);`);
  assert.ok(cascade.staticFindings.some((f) => f.ruleCode === 'CP040'));

  const plain = audit(`CREATE TABLE p (id INTEGER PRIMARY KEY, deleted_at TIMESTAMP);
    CREATE TABLE c (id INTEGER PRIMARY KEY, pid INT REFERENCES p(id));`);
  assert.ok(plain.staticFindings.some((f) => f.ruleCode === 'CP041'));
});

test('sortFindings 按严重度 → 规则码 → 表名 排序', () => {
  const list = [
    { severity: 'info', ruleCode: 'CP030', table: 'b', object: '' },
    { severity: 'critical', ruleCode: 'CP002', table: 'z', object: '' },
    { severity: 'error', ruleCode: 'CP001', table: 'a', object: '' },
    { severity: 'error', ruleCode: 'CP001', table: 'b', object: '' },
  ];
  const out = sortFindings(list);
  assert.deepEqual(out.map((f) => f.ruleCode + ':' + f.table), ['CP002:z', 'CP001:a', 'CP001:b', 'CP030:b']);
});

test('computeExitCode 四档语义', () => {
  assert.equal(computeExitCode(VERDICTS.CLEAN, 0, 0, 'error'), 0);
  assert.equal(computeExitCode(VERDICTS.DEFECTS, 1, 1, 'error'), 1);
  assert.equal(computeExitCode(VERDICTS.UNPARSEABLE, 0, 0, 'error'), 3);
  assert.equal(computeExitCode(VERDICTS.UNVERIFIED, 0, 0, 'error'), 3);
  assert.equal(computeExitCode(VERDICTS.DEFECTS, 5, 5, 'none'), 0);
});

test('verifyOnly 只保留 confirmed（丢掉 static 项）', () => {
  const r = verifyOnly(FOUR_DEFECTS);
  assert.ok(r.findings.length > 0);
  for (const f of r.findings) assert.equal(f.verification.status, 'confirmed');
});

test('coverage 计数与实际表结构一致', () => {
  const r = audit(FOUR_DEFECTS);
  assert.equal(r.coverage.tables, 4);
  assert.equal(r.coverage.uniques, 3);
  assert.equal(r.coverage.checks, 2);
  assert.equal(r.coverage.foreignKeys, 0);
});

test('审计是确定性的：同一输入两次结果完全一致', () => {
  const a = audit(FOUR_DEFECTS);
  const b = audit(FOUR_DEFECTS);
  assert.deepEqual(a.findings.map((f) => f.ruleCode), b.findings.map((f) => f.ruleCode));
  assert.deepEqual(a.coverage, b.coverage);
});
