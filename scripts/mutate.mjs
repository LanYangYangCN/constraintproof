// mutate.mjs — 变异测试：往源码里注入一个「看起来对、其实是错的」改动，看测试能不能抓住。
//
// 铁律：**先断言基线全绿**。基线本身就是红的，每个变异都会「失败」，
// 于是每一条都被算成「抓住了」—— 那是一台只产绿灯的机器，比不做变异测试更坏。
//
// 变异存活（测试仍然全绿）时，正确做法是**补断言**，不是删掉这个变异。
// 存活说明测试的形状没覆盖到公式的形状。

import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, cpSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WORK = join(ROOT, '.mutate-work');

function runTests(cwd) {
  try {
    const out = execSync('node --test', {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 300000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: (e.stdout || '') + (e.stderr || '') };
  }
}

function countTests(out) {
  return {
    tests: Number(/^# tests (\d+)$/m.exec(out)?.[1]),
    pass: Number(/^# pass (\d+)$/m.exec(out)?.[1]),
    fail: Number(/^# fail (\d+)$/m.exec(out)?.[1]),
  };
}

// ── 0. 基线 ────────────────────────────────────────────────

console.log('基线检查…');
const base = runTests(ROOT);
const b = countTests(base.out);
if (!base.ok || b.fail !== 0) {
  console.error(`基线不是全绿（tests ${b.tests} / pass ${b.pass} / fail ${b.fail}），变异测试无意义，终止。`);
  process.exit(1);
}
console.log(`基线全绿：${b.tests} 个用例通过。\n`);

// ── 变异清单 ───────────────────────────────────────────────
//
// 每条都必须精确命中一次（命中 0 次说明代码改过了、变异已失效；
// 命中多次说明 find 串太短，会误伤别处）。

const MUTATIONS = [
  {
    id: 'M01-verify-accept-branch',
    file: 'src/verify.mjs',
    find: `        status: 'refuted',
        observed: 'accepted',
        errorClass: null,
        message: \`期望通过，实际也通过了`,
    replace: `        status: 'confirmed',
        observed: 'accepted',
        errorClass: null,
        message: \`期望通过，实际也通过了`,
    why: 'expect=accept 且写入成功改判 confirmed → accept 类候选永远无法撤销（假绿灯）',
  },
  {
    id: 'M02-serialize-column-unique',
    file: 'src/counterexample.mjs',
    find: `    if (u.kind === 'index') continue; // 索引形态单独 CREATE INDEX`,
    replace: `    if (u.kind !== 'constraint') continue; // 索引形态单独 CREATE INDEX`,
    why: '序列化器丢掉列级 UNIQUE → 反例跑在没有该约束的表上',
  },
  {
    id: 'M03-parity-guard',
    file: 'src/verify.mjs',
    find: `  if (actual !== expected) {`,
    replace: `  if (false && actual !== expected) {`,
    why: '关掉 schema 一致性自检 → 序列化器漏约束时不再报证据无效',
  },
  {
    id: 'M04-tri-and-false',
    file: 'src/expr.mjs',
    find: `  if (a === TRI.FALSE || b === TRI.FALSE) return TRI.FALSE;`,
    replace: `  if (a === TRI.FALSE && b === TRI.FALSE) return TRI.FALSE;`,
    why: 'AND 的 FALSE 吸收律改成「两边都 FALSE 才 FALSE」',
  },
  {
    id: 'M05-tri-or-true',
    file: 'src/expr.mjs',
    find: `  if (a === TRI.TRUE || b === TRI.TRUE) return TRI.TRUE;`,
    replace: `  if (a === TRI.TRUE && b === TRI.TRUE) return TRI.TRUE;`,
    why: 'OR 的 TRUE 支配律改错 → 恒真 CHECK 检测失效',
  },
  {
    id: 'M06-null-escape',
    file: 'src/semantics.mjs',
    find: `    nullEscapes: nullTri !== TRI.FALSE && known.some((c) => c.nullable),`,
    replace: `    nullEscapes: false,`,
    why: '关掉 NULL 逃逸判定 → CP020 永远不报',
  },
  {
    id: 'M07-unverified-verdict',
    file: 'src/analyze.mjs',
    find: `  const candidatesUnverified = candidates.length > 0 && (!doVerify || !sqliteOk);`,
    replace: `  const candidatesUnverified = false;`,
    why: '「有候选但一条没验证」不再降级成 unverified → 没看被当成没问题',
  },
  {
    id: 'M08-unverified-exit',
    file: 'src/analyze.mjs',
    find: `  if (verdict === VERDICTS.UNVERIFIED) return 3;`,
    replace: `  if (verdict === VERDICTS.UNVERIFIED) return 0;`,
    why: '证据不可信返回 0 → CI 把「没检查」当成「检查通过」',
  },
  {
    id: 'M09-cp002-severity',
    file: 'src/rules.mjs',
    find: `    code: 'CP002',\n    layer: LAYERS.SOFT_DELETE,\n    severity: SEVERITIES.CRITICAL,`,
    replace: `    code: 'CP002',\n    layer: LAYERS.SOFT_DELETE,\n    severity: SEVERITIES.ERROR,`,
    why: 'CP002 从 critical 降成 error → 最隐蔽的那类缺陷不再阻断',
  },
  {
    id: 'M10-pad-min',
    file: 'src/report.mjs',
    find: `  return str + ' '.repeat(Math.max(1, n - str.length));`,
    replace: `  return str + ' '.repeat(Math.max(0, n - str.length));`,
    why: '补齐下限从 1 改成 0 → 超长字段后没有分隔空格，列会粘在一起',
  },
  {
    id: 'M11-domain-null',
    file: 'src/expr.mjs',
    find: `export const DEFAULT_DOMAIN = Object.freeze([null, 0, 1, -1, 2, 100, '', 'a', 'A', 'abc', ' a ', '0']);`,
    replace: `export const DEFAULT_DOMAIN = Object.freeze([0, 1, -1, 2, 100, '', 'a', 'A', 'abc', ' a ', '0']);`,
    why: '值域穷举里去掉 NULL → 所有 NULL 逃逸类缺陷都检测不到',
  },
  {
    id: 'M12-strip-comments-length',
    file: 'src/lexer.mjs',
    find: `      while (i < n && sql[i] !== '\\n') {\n        out[i] = ' ';\n        i++;`,
    replace: `      while (i < n && sql[i] !== '\\n') {\n        out[i] = '';\n        i++;`,
    why: '注释字符替换成空串而不是空格 → 偏移量与原文错位，行列号全偏',
  },
  {
    id: 'M13-confirmed-into-findings',
    file: 'src/analyze.mjs',
    find: `    if (v.status === 'confirmed') findings.push(base);`,
    replace: `    if (v.status !== 'refuted') findings.push(base);`,
    why: '把 inconclusive 也当成缺陷报出去 → 证据无效的东西被当成结论',
  },
  {
    id: 'M14-fail-on-order',
    file: 'src/rules.mjs',
    find: `export const SEVERITY_ORDER = Object.freeze({ critical: 0, error: 1, warning: 2, info: 3 });`,
    replace: `export const SEVERITY_ORDER = Object.freeze({ critical: 3, error: 2, warning: 1, info: 0 });`,
    why: '严重度排序反过来 → --fail-on 阈值判定全错',
  },
];

// ── 执行 ──────────────────────────────────────────────────

let survived = 0;
let killed = 0;
let invalid = 0;

for (const m of MUTATIONS) {
  const path = join(ROOT, m.file);
  const original = readFileSync(path, 'utf8');

  const hits = original.split(m.find).length - 1;
  if (hits !== 1) {
    console.log(`✗ ${m.id} —— 变异已失效：在 ${m.file} 里命中 ${hits} 次（必须恰好 1 次）`);
    invalid++;
    continue;
  }

  // 在副本里注入，绝不改工作区源码。
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  for (const d of ['src', 'test', 'examples', 'bin']) cpSync(join(ROOT, d), join(WORK, d), { recursive: true });
  cpSync(join(ROOT, 'package.json'), join(WORK, 'package.json'));

  const target = join(WORK, m.file);
  writeFileSync(target, original.replace(m.find, m.replace));

  const r = runTests(WORK);
  const c = countTests(r.out);

  if (!r.ok && c.fail > 0) {
    console.log(`✓ ${m.id} 被抓住（${c.fail} 个用例失败）—— ${m.why}`);
    killed++;
  } else if (!r.ok) {
    // 语法错 / 崩溃也算抓住，但要说清楚，不能悄悄算成有效变异。
    console.log(`✓ ${m.id} 被抓住（进程失败，无 TAP 计数）—— ${m.why}`);
    killed++;
  } else {
    console.log(`✗ ${m.id} 存活 —— ${m.why}`);
    console.log(`   修法：补断言，不要删这个变异。`);
    survived++;
  }
}

rmSync(WORK, { recursive: true, force: true });

console.log(`\n变异测试：${killed} 抓住 / ${survived} 存活 / ${invalid} 失效（共 ${MUTATIONS.length} 条）`);
if (survived > 0) {
  console.log('有变异存活：测试的形状没有覆盖到公式的形状。');
  process.exitCode = 1;
}
if (invalid > 0) {
  console.log('有变异已失效：find 串与源码对不上，变异清单需要更新。');
  process.exitCode = 1;
}
