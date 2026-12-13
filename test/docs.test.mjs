// README 对账：文档里的每段示例输出，必须与「现在实跑一遍」的结果逐字节一致。
//
// 为什么值得为这个写测试：README 里的输出是手抄的就会腐烂，而腐烂的文档比没有文档更坏 ——
// 用户照着跑对不上，会先怀疑工具，然后放弃。反过来，这条测试也能救实现：
// 输出对不上往往不是文档过时，而是实现刚被改坏了。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const README = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

/** 抽出所有 `<!-- cmd: X -->` + 紧跟的 ```console 块。 */
function extractBlocks(md) {
  const lines = md.split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^<!-- cmd: (.+) -->$/.exec(lines[i]);
    if (!m) continue;
    if (lines[i + 1] !== '```console') continue;
    const start = i + 2;
    let end = start;
    while (end < lines.length && lines[end] !== '```') end++;
    blocks.push({ cmd: m[1], body: lines.slice(start, end).join('\n'), line: i + 1 });
  }
  return blocks;
}

function runCmd(cmd) {
  try {
    return execSync(cmd, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], shell: '/bin/sh' });
  } catch (e) {
    // 非零退出码是正常的（analyze 发现问题时退出 1），stdout 仍然有效。
    return e.stdout || '';
  }
}

const blocks = extractBlocks(README);

test('README 至少包含 5 段可对账的示例输出', () => {
  assert.ok(blocks.length >= 5, `只找到 ${blocks.length} 段`);
});

test('README 里没有残留的待填充占位符', () => {
  assert.equal(/@@FILL@@/.test(README), false);
});

for (const b of blocks) {
  test(`README 示例与实跑一致（第 ${b.line} 行）：${b.cmd.slice(0, 60)}`, () => {
    const actual = runCmd(b.cmd).replace(/\s+$/, '');
    assert.equal(actual, b.body);
  });
}

test('README 里提到的规则码都在规则表里', () => {
  // 防止文档写了 CP0xx 而代码里根本没这条规则（或已改名）。
  return import('../src/rules.mjs').then(({ ruleCodes }) => {
    const codes = new Set(ruleCodes());
    const mentioned = new Set(README.match(/CP\d{3}/g) || []);
    const unknown = [...mentioned].filter((c) => !codes.has(c));
    assert.deepEqual(unknown, [], `README 提到但代码里不存在的规则码：${unknown.join(', ')}`);
  });
});

test('README 里提到的源文件都存在', () => {
  const mentioned = [...README.matchAll(/src\/([a-z]+)\.mjs/g)].map((m) => m[1]);
  assert.ok(mentioned.length > 0);
  for (const name of new Set(mentioned)) {
    const p = fileURLToPath(new URL(`../src/${name}.mjs`, import.meta.url));
    assert.doesNotThrow(() => readFileSync(p), `README 提到 src/${name}.mjs 但文件不存在`);
  }
});

// 注：「README 写的用例数 == 真实用例数」这条检查**不在**这里做。
// 它需要跑一次 `node --test`，而在测试进程里再跑 `node --test` 会递归包含本文件自己。
// 那条检查放在 scripts/check-rules-sync.mjs 里（npm run sync）。
