import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as api from '../src/index.mjs';

// 门面契约：这些名字必须全部存在，且不多不少。
// 导出一个不存在的符号会让整个包 import 即崩，而所有单元测试仍然全绿
// （它们直接 import 子模块）—— 所以这里要单独钉住。
const EXPECTED = [
  // lexer (4)
  'tokenize', 'stripComments', 'lineCol', 'TOK',
  // ddl (2)
  'parseDdl', 'findSoftDeleteColumns',
  // expr (7)
  'parseExpr', 'evalTri', 'rawValue', 'collectColumns', 'analyzeTruth', 'TRI', 'DEFAULT_DOMAIN',
  // semantics (11)
  'baseType', 'classifyType', 'isTextType', 'columnByName', 'uniqueColumnNames', 'uniqueCoversColumn',
  'softDeleteValues', 'livePredicateVerdict', 'analyzeUnique', 'analyzeCheck', 'primaryKeyNullability',
  // rules (7)
  'RULES', 'RULE_BY_CODE', 'LAYERS', 'SEVERITIES', 'SEVERITY_ORDER', 'ruleCodes', 'rulesByLayer',
  // counterexample (4)
  'buildCounterexample', 'serializeTable', 'fillRequired', 'insertSql',
  // verify (5)
  'runCounterexample', 'runAll', 'sqliteAvailable', 'loadSqlite', 'classifySqliteError',
  // analyze (5)
  'audit', 'verifyOnly', 'sortFindings', 'computeExitCode', 'VERDICTS',
  // report (9)
  'renderText', 'renderSummary', 'renderFinding', 'renderRules', 'renderExplain', 'renderParse',
  'renderRepro', 'toJson', 'toSarif',
  // cli (2)
  'main', 'run',
];

test('导出名集合与约定完全一致（多一个少一个都算破坏契约）', () => {
  assert.deepEqual(Object.keys(api).sort(), [...EXPECTED].sort());
});

test('导出数是 56', () => {
  assert.equal(Object.keys(api).length, 56);
  assert.equal(EXPECTED.length, 56);
});

test('每个导出都不是 undefined', () => {
  for (const name of EXPECTED) {
    assert.notEqual(api[name], undefined, `${name} 是 undefined`);
  }
});

test('常量对象是冻结的（防止外部改规则表）', () => {
  assert.equal(Object.isFrozen(api.RULES), true);
  assert.equal(Object.isFrozen(api.RULE_BY_CODE), true);
  assert.equal(Object.isFrozen(api.TRI), true);
  assert.equal(Object.isFrozen(api.VERDICTS), true);
});

test('走入口跑一次完整流程：解析 → 审计 → 渲染 → SARIF', () => {
  const sql = `CREATE TABLE p (id INTEGER PRIMARY KEY, slug TEXT NOT NULL, deleted_at TIMESTAMP,
    UNIQUE (slug, deleted_at));`;
  const result = api.audit(sql);
  assert.equal(result.verdict, 'defects');
  assert.equal(result.exitCode, 1);
  assert.equal(result.findings[0].ruleCode, 'CP002');
  assert.match(api.renderText(result), /CP002/);
  const sarif = api.toSarif(result);
  assert.equal(sarif.runs[0].results[0].ruleId, 'CP002');
  assert.equal(JSON.parse(JSON.stringify(api.toJson(result))).verdict, 'defects');
});

test('ruleCodes 与 RULES 一一对应', () => {
  assert.deepEqual(api.ruleCodes(), api.RULES.map((r) => r.code));
});

test('rulesByLayer 覆盖全部规则（不重不漏）', () => {
  const layers = Object.values(api.LAYERS);
  const collected = layers.flatMap((l) => api.rulesByLayer(l).map((r) => r.code));
  assert.deepEqual(collected.sort(), api.ruleCodes().sort());
});
