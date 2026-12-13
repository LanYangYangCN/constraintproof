// 一次性填充脚本：把 README 里 `<!-- cmd: X -->` 后面的 ```console 块替换成 X 的真实输出。
// 输出绝不手写 —— 手写的示例迟早会和实现对不上，而对不上的那天没人知道是文档错了还是代码错了。

import { readFileSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';

const README = new URL('../README.md', import.meta.url).pathname;
const src = readFileSync(README, 'utf8');
const lines = src.split('\n');
const out = [];
let filled = 0;

for (let i = 0; i < lines.length; i++) {
  const m = /^<!-- cmd: (.+) -->$/.exec(lines[i]);
  out.push(lines[i]);
  if (!m) continue;

  const cmd = m[1];
  // 下一行必须是 ```console
  if (lines[i + 1] !== '```console') continue;
  out.push(lines[i + 1]);
  i += 1;

  // 跳到闭合的 ```
  const start = i + 1;
  let end = start;
  while (end < lines.length && lines[end] !== '```') end++;

  let stdout = '';
  try {
    stdout = execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], shell: '/bin/sh' });
  } catch (e) {
    stdout = (e.stdout || '') + (e.stderr || '');
  }
  const body = stdout.replace(/\s+$/, '');
  for (const l of body.split('\n')) out.push(l);
  out.push('```');
  filled++;
  i = end;
}

writeFileSync(README, out.join('\n'));
console.log(`填充了 ${filled} 个代码块`);
