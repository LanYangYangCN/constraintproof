import { test } from 'node:test';
import assert from 'node:assert/strict';
import { audit, VERDICTS } from '../src/analyze.mjs';
import {
  renderText, renderSummary, renderFinding, renderRules, renderExplain, renderParse, renderRepro,
  toJson, toSarif,
} from '../src/report.mjs';
import { RULES, RULE_BY_CODE } from '../src/rules.mjs';
import { parseDdl } from '../src/ddl.mjs';

const SQL = `CREATE TABLE u (id INTEGER PRIMARY KEY, email TEXT NOT NULL, deleted_at TIMESTAMP,
  balance NUMERIC(10,2) CHECK (balance >= 0));
CREATE UNIQUE INDEX ux ON u (email);`;

test('renderSummary 四档文案都能命中（不出现未翻译的英文枚举）', () => {
  const r = audit(SQL);
  const text = renderSummary(r);
  assert.match(text, /结论：/);
  assert.equal(/defects|clean|unverified/.test(text.split('\n')[0]), false);
});

test('renderSummary 的 verdict=clean 文案不含"缺陷"', () => {
  const clean = { verdict: VERDICTS.CLEAN, findings: [], coverage: { tables: 1, uniques: 1, checks: 0, foreignKeys: 0, verified: 0, confirmed: 0, refuted: 0, inconclusive: 0, staticOnly: 0, unparsedStatements: 0, sqliteAvailable: true } };
  const text = renderSummary(clean);
  assert.match(text, /未发现缺陷/);
});

test('renderFinding 单条反例时说"这一行"，多条时说"最后一次写入"', () => {
  const r = audit(SQL);
  const single = r.findings.find((f) => f.counterexample.sql.filter((s) => !s.startsWith('--')).length === 1);
  const multi = r.findings.find((f) => f.counterexample.sql.filter((s) => !s.startsWith('--')).length > 1);
  assert.ok(single, '需要一个单行反例');
  assert.ok(multi, '需要多一个多行反例');
  assert.match(renderFinding(single), /这一行应当/);
  assert.match(renderFinding(multi), /最后一次写入应当/);
});

test('renderFinding 不出现"写入写入"这类重复词', () => {
  const r = audit(SQL);
  for (const f of r.findings) {
    const text = renderFinding(f);
    assert.equal(/写入写入|成功成功/.test(text), false, text);
  }
});

test('renderText 在只有 confirmed 时也带"已坐实的缺陷"标题', () => {
  const r = audit(SQL);
  const text = renderText(r);
  assert.match(text, /已坐实的缺陷/);
});

test('renderText 在 refuted 非空时打印撤销分区', () => {
  const fake = {
    verdict: 'clean',
    findings: [],
    staticFindings: [],
    refuted: [{ ruleCode: 'CP010', object: 'x', verification: { message: '被拦住' } }],
    inconclusive: [],
    parseErrors: [],
    coverage: { tables: 1, uniques: 1, checks: 0, foreignKeys: 0, verified: 1, confirmed: 0, refuted: 1, inconclusive: 0, staticOnly: 0, unparsedStatements: 0, sqliteAvailable: true },
  };
  assert.match(renderText(fake), /被真库撤销的静态判定/);
});

test('renderRules 列出全部规则码', () => {
  const text = renderRules(RULES);
  for (const r of RULES) assert.ok(text.includes(r.code), r.code);
  assert.match(text, new RegExp(`共 ${RULES.length} 条规则`));
});

test('renderExplain 对已知规则给出判据与修法', () => {
  const text = renderExplain(RULE_BY_CODE.CP002);
  assert.match(text, /CP002/);
  assert.match(text, /为什么这是必然缺陷/);
  assert.match(text, /修法/);
});

test('renderExplain 对未知规则返回 null（不抛错）', () => {
  assert.equal(renderExplain(null), null);
});

test('renderParse 输出列 / 主键 / 唯一 / CHECK', () => {
  const text = renderParse(parseDdl(SQL));
  assert.match(text, /表 u/);
  assert.match(text, /主键：\(id\)/);
  assert.match(text, /唯一\[index\] ux/);
});

test('toJson 结构完整且不含绝对路径', () => {
  const r = audit(SQL);
  const j = toJson(r, { version: '0.1.0' });
  assert.equal(j.tool, 'constraintproof');
  assert.equal(j.version, '0.1.0');
  assert.ok(Array.isArray(j.findings));
  const text = JSON.stringify(j);
  assert.equal(/\/Users\/|\/home\/|[A-Z]:\\/.test(text), false);
});

test('toJson includeTables 时才附带表模型', () => {
  const r = audit(SQL);
  assert.equal(toJson(r).tables, undefined);
  assert.ok(Array.isArray(toJson(r, { includeTables: true }).tables));
});

test('toSarif 的每个 result.ruleId 都在 driver.rules 里', () => {
  const r = audit(SQL);
  const sarif = toSarif(r, { uri: 'schema.sql' });
  assert.equal(sarif.version, '2.1.0');
  const ruleIds = new Set(sarif.runs[0].tool.driver.rules.map((x) => x.id));
  for (const res of sarif.runs[0].results) {
    assert.ok(ruleIds.has(res.ruleId), res.ruleId);
  }
});

test('toSarif 的 level 映射：critical/error → error，warning → warning，info → note', () => {
  const sql = `CREATE TABLE u (id INTEGER PRIMARY KEY, email TEXT NOT NULL, deleted_at TIMESTAMP,
      balance INT CHECK (balance >= 0));
    CREATE UNIQUE INDEX ux ON u (email);
    CREATE TABLE p (id INTEGER PRIMARY KEY, slug TEXT NOT NULL, deleted_at TIMESTAMP, UNIQUE (slug, deleted_at));
    CREATE TABLE o (id INTEGER PRIMARY KEY, slug TEXT NOT NULL, deleted_at TIMESTAMP);
    CREATE UNIQUE INDEX uo ON o (slug) WHERE deleted_at IS NULL;`;
  const r = audit(sql);
  const sarif = toSarif(r);
  const byRule = new Map(sarif.runs[0].tool.driver.rules.map((x) => [x.id, x.defaultConfiguration.level]));
  assert.equal(byRule.get('CP002'), 'error');   // critical → error
  assert.equal(byRule.get('CP001'), 'error');   // error → error
  assert.equal(byRule.get('CP020'), 'warning'); // warning → warning
  assert.equal(byRule.get('CP030'), 'note');    // info → note
});

test('toSarif 不泄漏绝对路径', () => {
  const r = audit(SQL);
  const text = JSON.stringify(toSarif(r, { uri: 'schema.sql' }));
  assert.equal(/\/Users\//.test(text), false);
});

test('renderRepro 每段都包在 BEGIN/ROLLBACK 里', () => {
  const r = audit(SQL);
  const text = renderRepro([...r.findings, ...r.staticFindings]);
  const begins = (text.match(/^BEGIN;$/gm) || []).length;
  const rollbacks = (text.match(/^ROLLBACK;$/gm) || []).length;
  assert.equal(begins, rollbacks);
  assert.ok(begins > 0);
});

test('renderRepro 带规则过滤提示', () => {
  const r = audit(SQL);
  const text = renderRepro(r.findings, { rule: 'CP001' });
  assert.match(text, /规则 CP001/);
});

test('renderSummary 在 sqlite 不可用时明确写出原因', () => {
  const r = audit(SQL, { sqlite: null });
  assert.match(renderSummary(r), /node:sqlite/);
});

test('renderSummary 在解析失败条数 > 0 时披露', () => {
  const r = audit(`${SQL}\nALTER TABLE nope ADD COLUMN x INT;`);
  assert.match(renderSummary(r), /解析失败：1 处/);
});
