// check-readme-commands.mjs — README 里出现的每条命令，都真跑一遍。
//
// 判据是「有没有未捕获异常」，**不是退出码**。
// `analyze` 发现问题时按设计返回 1，`--no-verify` 返回 3 —— 那些都是正常行为，
// 用退出码当判据会把设计正确的命令判成失败，然后为了让它变绿去改退出码，
// 最后把产品的语义改坏。
//
// 网络相关命令（clone / install）跳过：这条流水线必须离线可跑。

import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

// 这些命令需要网络、会改工作区，或者会**递归调回本脚本**，一律跳过（跳过不是「通过」）。
// `npm run check:readme` 就在 README 的开发段落里 —— 不排除它，本脚本会无限套娃。
const SKIP = [/git clone/, /npm install/, /npm ci/, /npm run mutate/, /npm run check:readme/];

// 未捕获异常的判据。注意不能匹配普通日志里的 "error" 字样，
// 本项目自己的输出里就有 "no such table" 之类的正常文案。
const CRASH = /(^|\n)\s*at .*\(?\/|^(TypeError|ReferenceError|SyntaxError|RangeError|AssertionError):|ERR_[A-Z]+|Uncaught /m;

function extractBashBlocks(md) {
  const lines = md.split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== '```bash') continue;
    const start = i + 1;
    let end = start;
    while (end < lines.length && lines[end] !== '```') end++;
    blocks.push({ body: lines.slice(start, end).join('\n'), line: i + 1 });
    i = end;
  }
  return blocks;
}

const blocks = extractBashBlocks(readme);
let ran = 0;
let skipped = 0;
const failures = [];

for (const b of blocks) {
  // 逐行执行（去掉注释与空行），这样某一行失败能精确定位。
  const cmds = b.body
    .split('\n')
    .map((l) => l.replace(/\s+#.*$/, '').trim())
    .filter((l) => l && !l.startsWith('#'));

  for (const cmd of cmds) {
    // 续行片段（反斜杠结尾，或以 `|` 开头的管道后半截）不是独立命令，
    // 单独跑会得到一个假结果。整条管道在下面显式补跑。
    if (cmd.endsWith('\\') || cmd.startsWith('|')) continue;

    // `cd xxx` 只影响后续命令的目录，本脚本固定以仓库根为 cwd，跑它只会失败。
    if (/^cd\s/.test(cmd)) {
      console.log(`- 跳过（目录切换，本脚本固定以仓库根为 cwd）：${cmd}`);
      skipped++;
      continue;
    }

    if (SKIP.some((re) => re.test(cmd))) {
      console.log(`- 跳过（需要网络或改工作区）：${cmd}`);
      skipped++;
      continue;
    }

    let stdout = '';
    let stderr = '';
    let status = 0;
    try {
      stdout = execSync(cmd, {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 300000,
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch (e) {
      stdout = e.stdout || '';
      stderr = e.stderr || '';
      status = e.status ?? 1;
      // 退出码 1/2/3 是本项目文档化的语义，不算崩溃。
      if (![1, 2, 3].includes(status)) {
        failures.push({ cmd, why: `退出码 ${status}（文档只声明 0/1/2/3）`, stderr });
        continue;
      }
    }

    if (CRASH.test(stderr) || CRASH.test(stdout)) {
      failures.push({ cmd, why: '输出里有未捕获异常', stderr: stderr || stdout });
      continue;
    }

    console.log(`✓ ${cmd}  (退出码 ${status})`);
    ran++;
  }
}

// 跨行命令单独补一条：README 里那条 `echo '...' | node ... analyze -` 是续行写法，
// 上面的逐行循环会跳过它，所以这里显式跑一次。
const PIPE_CMD = `echo 'CREATE TABLE projects (account_id INT, slug TEXT, deleted_at TIMESTAMP, UNIQUE (account_id, slug, deleted_at));' | node bin/constraintproof.mjs analyze - --quiet`;
try {
  const out = execSync(PIPE_CMD, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
  if (!/结论：发现缺陷/.test(out)) {
    failures.push({ cmd: PIPE_CMD, why: '从标准输入读没有产出预期结论', stderr: out });
  } else {
    console.log(`✓ ${PIPE_CMD.slice(0, 50)}…  (管道形态)`);
    ran++;
  }
} catch (e) {
  if (e.status === 1 && /结论：发现缺陷/.test(e.stdout || '')) {
    console.log(`✓ 管道形态的 analyze -（退出码 1，符合设计）`);
    ran++;
  } else {
    failures.push({ cmd: PIPE_CMD, why: `退出码 ${e.status}`, stderr: (e.stderr || '') + (e.stdout || '') });
  }
}

console.log(`\nREADME 命令检查：${ran} 条实跑通过 / ${skipped} 条跳过 / ${failures.length} 条失败`);
if (failures.length) {
  for (const f of failures) {
    console.log(`\n✗ ${f.cmd}\n  原因：${f.why}`);
    if (f.stderr) console.log(`  输出：${f.stderr.split('\n').slice(0, 5).join('\n        ')}`);
  }
  process.exitCode = 1;
}
