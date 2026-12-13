// check-rules-sync.mjs — 文档 ↔ 代码对账。
//
// 对账的意义不是「格式好看」，而是：任何一处改动只改了一边，这里必须红。
// 三类问题分开报，因为修法完全不同：
//   代码错  —— README 说了、代码没做到（改代码）
//   文档错  —— 代码做到了、README 说的是别的（改文档）
//   文档缺  —— 该有的段落整段不见了（补文档）
//
// 「读不到数字」本身也当问题报：数不出来 ≠ 没有差异。

import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RULES, SEVERITIES, LAYERS } from '../src/rules.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const cexSrc = readFileSync(new URL('../src/counterexample.mjs', import.meta.url), 'utf8');
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const codeErrors = [];
const docErrors = [];
const docMissing = [];

function codeErr(m) { codeErrors.push(m); }
function docErr(m) { docErrors.push(m); }
function docMiss(m) { docMissing.push(m); }

// ── 1. README 里必须有规则表段落，且内容与实跑一致 ──────────────

const RULES_MARK = '<!-- cmd: node bin/constraintproof.mjs rules -->';
const markIdx = readme.indexOf(RULES_MARK);
if (markIdx === -1) {
  docMiss('README 缺少规则表段落（`<!-- cmd: node bin/constraintproof.mjs rules -->` + console 块）');
}

let rulesBlock = null;
if (markIdx !== -1) {
  const after = readme.slice(markIdx).split('\n');
  if (after[1] !== '```console') {
    docMiss('规则表标记后面没有紧跟 ```console 代码块');
  } else {
    let end = 2;
    while (end < after.length && after[end] !== '```') end++;
    rulesBlock = after.slice(2, end).join('\n');
  }
}

if (rulesBlock !== null) {
  let live = '';
  try {
    live = execSync('node bin/constraintproof.mjs rules', { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\s+$/, '');
  } catch (e) {
    codeErr(`无法运行 \`constraintproof rules\`：${e.message}`);
  }
  if (live && live !== rulesBlock) {
    docErr('README 里的规则表与 `constraintproof rules` 的实际输出不一致（可能被手改过；用 `node scripts/fill-readme.mjs` 重新填充）');
  }
}

// ── 2. 规则数量声明 ──────────────────────────────────────────

if (rulesBlock !== null) {
  const m = /共 (\d+) 条规则/.exec(rulesBlock);
  if (!m) {
    docMiss('规则表里没有「共 N 条规则」的声明，无法核对总数');
  } else if (Number(m[1]) !== RULES.length) {
    docErr(`README 声明共 ${m[1]} 条规则，代码里实际 ${RULES.length} 条`);
  }
}

// ── 3. 每条规则都必须出现在规则表里，且顺序与排序一致 ────────────

const SEV_ORDER = { critical: 0, error: 1, warning: 2, info: 3 };
const sorted = [...RULES].sort((a, b) => {
  const d = SEV_ORDER[a.severity] - SEV_ORDER[b.severity];
  if (d !== 0) return d;
  const l = String(a.layer).localeCompare(String(b.layer));
  if (l !== 0) return l;
  return a.code.localeCompare(b.code);
});

if (rulesBlock !== null) {
  // 严重度标签是定宽补白的：`[ERR ]` 里带空格，`\w+` 会漏掉这一类。
  const listed = [...rulesBlock.matchAll(/^(CP\d{3})\s+\[([A-Z ]+)\]/gm)].map((m) => ({ code: m[1], sev: m[2].trim() }));
  const listedCodes = listed.map((x) => x.code);
  const codeSet = new Set(RULES.map((r) => r.code));

  for (const r of RULES) {
    if (!listedCodes.includes(r.code)) docErr(`README 规则表里没有 ${r.code}（代码里有这条规则）`);
  }
  for (const c of listedCodes) {
    if (!codeSet.has(c)) codeErr(`README 规则表里有 ${c}，但代码里没有这条规则`);
  }
  const dup = listedCodes.filter((c, i) => listedCodes.indexOf(c) !== i);
  if (dup.length) codeErr(`README 规则表里重复出现：${[...new Set(dup)].join(', ')}`);

  const expectedOrder = sorted.map((r) => r.code);
  const common = listedCodes.filter((c) => codeSet.has(c));
  if (common.join(',') !== expectedOrder.filter((c) => common.includes(c)).join(',')) {
    docErr(`README 规则表的排序与「严重度 → 层」不一致\n    文档：${common.join(' ')}\n    应为：${expectedOrder.filter((c) => common.includes(c)).join(' ')}`);
  }
}

// ── 4. README 全文提到的规则码都必须在代码里存在 ────────────────

{
  const codeSet = new Set(RULES.map((r) => r.code));
  const mentioned = new Set(readme.match(/CP\d{3}/g) || []);
  for (const c of mentioned) {
    if (!codeSet.has(c)) codeErr(`README 提到了 ${c}，但代码里没有这条规则`);
  }
}

// ── 5. 规则元数据完整性 ──────────────────────────────────────

{
  const seen = new Set();
  const sevVals = new Set(Object.values(SEVERITIES));
  const layerVals = new Set(Object.values(LAYERS));
  for (const r of RULES) {
    if (seen.has(r.code)) codeErr(`规则码重复：${r.code}`);
    seen.add(r.code);
    if (!/^CP\d{3}$/.test(r.code)) codeErr(`规则码格式不对：${r.code}（应为 CP + 三位数字）`);
    if (!sevVals.has(r.severity)) codeErr(`${r.code} 的 severity 非法：${r.severity}`);
    if (!layerVals.has(r.layer)) codeErr(`${r.code} 的 layer 非法：${r.layer}`);
    for (const field of ['title', 'why', 'fix', 'reference']) {
      if (!r[field] || String(r[field]).trim() === '') {
        codeErr(`${r.code} 缺少 ${field}（用户拿到这条发现会不知道该怎么办）`);
      }
    }
    if (typeof r.verifiable !== 'boolean') codeErr(`${r.code} 的 verifiable 必须是布尔值`);
  }
}

// ── 6. verifiable ⇔ 反例构造器里有对应分支 ────────────────────
//
// 这是最能抓 bug 的一条：声明了 verifiable 但没有构造器，运行时会静默降级成
// 「反例不可构造」，用户看到的是 inconclusive，而不是一条明确的缺陷。
// 反过来，有构造器但声明 verifiable:false，那段代码永远跑不到。

{
  const branches = new Set([...cexSrc.matchAll(/case '(CP\d{3})'/g)].map((m) => m[1]));
  const declared = new Set(RULES.filter((r) => r.verifiable).map((r) => r.code));

  for (const c of declared) {
    if (!branches.has(c)) codeErr(`${c} 声明了 verifiable:true，但 counterexample.mjs 里没有对应的 case 分支（运行时会静默降级）`);
  }
  for (const c of branches) {
    if (!declared.has(c)) codeErr(`counterexample.mjs 里有 ${c} 的分支，但规则声明 verifiable:false（这段代码永远跑不到）`);
  }
  const ruleCodes = new Set(RULES.map((r) => r.code));
  for (const c of branches) {
    if (!ruleCodes.has(c)) codeErr(`counterexample.mjs 里有 ${c} 的分支，但规则表里没有这条规则`);
  }
}

// ── 7. 用例数：问测试运行器，不要用正则数 test( ────────────────
//
// 正则数不到 `for (const x of xs) test(...)` 生成的用例，会给出一个偏小的数字，
// 而偏小的数字看起来总是「文档写多了」，很容易被当成文档笔误糊过去。

let claimedTests = null;
{
  const m = /(\d+)\s*个用例/.exec(readme);
  if (!m) docMiss('README 里没有「N 个用例」的声明，无法核对用例总数');
  else claimedTests = Number(m[1]);
}

if (claimedTests !== null) {
  let real = null;
  try {
    const out = execSync('node --test', {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 300000,
      maxBuffer: 64 * 1024 * 1024,
    });
    const mm = /^# tests (\d+)$/m.exec(out);
    if (mm) real = Number(mm[1]);
  } catch (e) {
    codeErr(`无法运行测试套件来核对用例数：${e.message.split('\n')[0]}`);
  }
  if (real === null) {
    codeErr('读不到测试运行器的用例数（`# tests N`）—— 数不出来不等于没有差异');
  } else if (claimedTests !== real) {
    docErr(`README 写 ${claimedTests} 个用例，实际 ${real} 个`);
  }
}

// ── 8. README 提到的 npm script 必须存在 ──────────────────────

{
  const mentioned = new Set([...readme.matchAll(/npm run ([\w:-]+)/g)].map((m) => m[1]));
  for (const s of mentioned) {
    if (!pkg.scripts || !pkg.scripts[s]) docErr(`README 提到 \`npm run ${s}\`，但 package.json 里没有这个 script`);
  }
}

// ── 报告 ────────────────────────────────────────────────────

function section(title, items) {
  if (items.length === 0) return;
  console.log(`\n${title}`);
  for (const i of items) console.log(`  · ${i}`);
}

const total = codeErrors.length + docErrors.length + docMissing.length;
console.log(`规则对账：${RULES.length} 条规则 / ${claimedTests === null ? '?' : claimedTests} 个用例`);

if (total === 0) {
  console.log('全部一致。');
} else {
  section('代码错（README 说了，代码没做到）', codeErrors);
  section('文档错（代码做到了，README 说的是别的）', docErrors);
  section('文档缺（该有的段落不见了）', docMissing);
  console.log(`\n共 ${total} 处不一致。`);
  process.exitCode = 1;
}
