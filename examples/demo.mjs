// demo：一次完整审计的讲解式输出。
//
// 这个脚本不是「跑一遍看看崩不崩」，它**断言结论本身正确**：
// 哪张表该被判成缺陷、该被哪条规则抓到、反例该被真库证实、正确写法该被判成没问题。
// 只要有一条期望落空就退出 1 —— demo 挂了说明产品错了，不是脚本错了。

import { audit } from '../src/analyze.mjs';
import { renderText } from '../src/report.mjs';
import { RULE_BY_CODE } from '../src/rules.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const FIXTURE = fileURLToPath(new URL('./fixtures/schema-basic.sql', import.meta.url));
const sql = readFileSync(FIXTURE, 'utf8');

const failures = [];
function expect(label, actual, wanted) {
  const ok = actual === wanted;
  console.log(`  ${ok ? '✓' : '✗'} ${label}：${actual}${ok ? '' : `（期望 ${wanted}）`}`);
  if (!ok) failures.push(label);
}

console.log('constraintproof demo —— 四种「看起来有约束、其实没有」的幻觉\n');
console.log('输入 schema（节选）：');
console.log('  users        软删除 + 朴素唯一索引 + 可空列的 CHECK');
console.log('  projects     软删除列被塞进复合唯一索引');
console.log('  orgs         正确写法：部分唯一索引 WHERE deleted_at IS NULL');
console.log('  feature_flags 恒真 CHECK\n');

console.log('── 静态规则候选 → 真库裁决 ─────────────────────────────\n');

const result = audit(sql);

console.log(renderText(result));
console.log('\n── 逐条核对结论 ────────────────────────────────────────\n');

// 结论必须落到具体规则码，不能只断言「有发现」。
const byCode = new Map();
for (const f of result.findings) {
  if (!byCode.has(f.ruleCode)) byCode.set(f.ruleCode, []);
  byCode.get(f.ruleCode).push(f);
}
const codes = [...byCode.keys()].sort();

expect('整体结论', result.verdict, 'defects');
expect('退出码', result.exitCode, 1);
expect('被真库坐实的规则', codes.join(','), 'CP001,CP002,CP020,CP021,CP030');

// 1. 软删除列进复合唯一索引 —— 活行唯一性彻底失效（critical）
const cp002 = byCode.get('CP002')?.[0];
expect('CP002 命中的表', cp002?.table, 'projects');
expect('CP002 的严重度', cp002?.severity, 'critical');
expect('CP002 反例期望', cp002?.counterexample.expect, 'reject');
expect('CP002 被真库证实', cp002?.verification.status, 'confirmed');

// 2. 朴素唯一索引 —— 死行永久占键，同键活行插不进来（error）
const cp001 = byCode.get('CP001')?.[0];
expect('CP001 命中的表', cp001?.table, 'users');
expect('CP001 反例期望', cp001?.counterexample.expect, 'accept');

// 3. 恒真 CHECK —— 任何值都能过（error）
const cp021 = byCode.get('CP021')?.[0];
expect('CP021 命中的表', cp021?.table, 'feature_flags');

// 4. 可空列上的 CHECK —— NULL 让约束变 UNKNOWN（warning）
const cp020 = byCode.get('CP020')?.[0];
expect('CP020 命中的表', cp020?.table, 'users');

// 5. 大小写 —— 'Foo' 与 'foo' 是两个键（info）
const cp030 = byCode.get('CP030')?.[0];
expect('CP030 命中的表', cp030?.table, 'orgs');

// 正确写法不能被误报：orgs 用的是部分唯一索引，除了大小写提示之外
// 不该出现软删除类缺陷 —— 误报比漏报更致命。
const orgsDefects = result.findings.filter(
  (f) => f.table === 'orgs' && ['CP001', 'CP002', 'CP003', 'CP004'].includes(f.ruleCode)
);
expect('正确写法（部分唯一索引）的软删除误报数', orgsDefects.length, 0);

// 被真库撤销的候选要单独列出来，让审计过程可复核。
expect('被真库撤销的候选数', result.refuted.length, 0);
expect('证据无效的候选数', result.inconclusive.length, 0);

// 每条规则都必须能解释自己（判据 + 修法 + 参考），否则用户拿到 finding 也不知道怎么办。
const missing = result.findings.filter((f) => {
  const r = RULE_BY_CODE[f.ruleCode];
  return !r || !r.why || !r.fix;
});
expect('缺少判据或修法的发现数', missing.length, 0);

console.log('\n── 小结 ────────────────────────────────────────────────\n');
if (failures.length === 0) {
  console.log('全部期望成立：5 条缺陷全部由真库反例坐实，正确写法零误报。');
  console.log('这个 demo 的价值不在输出，在于它把「结论对不对」也变成了断言。');
} else {
  console.log(`有 ${failures.length} 条期望落空：${failures.join('、')}`);
  process.exitCode = 1;
}
