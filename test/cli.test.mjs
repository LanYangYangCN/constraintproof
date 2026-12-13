// CLI 端到端测试：真的起子进程跑 bin/constraintproof.mjs。
//
// 为什么必须端到端而不是直接调 main()：
// 本项目已经因为「只测库、不测入口」漏掉过四个真 bug ——
//   ① verify 子命令把 sqlite: undefined 显式传下去，于是恒报「本机缺少 node:sqlite」；
//   ② `analyze -` 被当成未知选项，help 里写的从标准输入读永远跑不通；
//   ③ `--rule` 后面漏值时不报错，静默变成 null；
//   ④ `--no-verify` 在屏幕上谎称「本机缺少 node:sqlite」。
// 这四个都是参数解析层的问题，库函数测试再多也照不到。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const BIN = fileURLToPath(new URL('../bin/constraintproof.mjs', import.meta.url));
const FIXTURE = fileURLToPath(new URL('../examples/fixtures/schema-basic.sql', import.meta.url));
const FIXTURE_SQL = readFileSync(FIXTURE, 'utf8');

// 故意不吞 stderr：某些用例要断言 stderr 上的错误文案。
function run(args, opts = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    input: opts.input,
    timeout: 60000,
  });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

// ── 基础命令 ────────────────────────────────────────────────

test('analyze 在样例库上发现缺陷，退出码 1', () => {
  const r = run(['analyze', FIXTURE]);
  assert.equal(r.code, 1);
  assert.match(r.out, /结论：发现缺陷/);
  assert.match(r.out, /坐实 5 条/);
  assert.match(r.out, /CP002 \[CRIT\]/);
});

test('verify 子命令真的做真库裁决，不是「证据不可用」', () => {
  // 回归：曾经因为显式传 sqlite: undefined 而恒报缺少 node:sqlite。
  const r = run(['verify', FIXTURE]);
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.out, /缺少 node:sqlite/);
  assert.doesNotMatch(r.out, /证据不可用/);
  assert.match(r.out, /坐实 5 \/ 撤销 0 \/ 证据无效 0/);
});

test('parse 是描述型命令：解析成功即退出 0，不继承缺陷退出码', () => {
  const r = run(['parse', FIXTURE]);
  assert.equal(r.code, 0);
  assert.match(r.out, /users/);
  assert.match(r.out, /projects/);
});

test('parse 遇到无法解析的输入退出 3，且原因在屏幕上可见', () => {
  const r = run(['parse', '-'], { input: 'CREATE TABLE (;;;' });
  assert.equal(r.code, 3);
  // 退出码 3 必须在屏幕上找得到对应的那一行，不能只有一个数字。
  assert.match(r.out, /没有解析出任何表/);
  assert.match(r.out, /括号未闭合/);
});

test('rules 列出全部 16 条规则', () => {
  const r = run(['rules']);
  assert.equal(r.code, 0);
  assert.match(r.out, /共 16 条规则/);
  for (const code of ['CP001', 'CP002', 'CP011', 'CP021', 'CP051']) {
    assert.match(r.out, new RegExp(code));
  }
});

test('explain 输出判据与修法', () => {
  const r = run(['explain', 'CP002']);
  assert.equal(r.code, 0);
  assert.match(r.out, /三值逻辑/);
  assert.match(r.out, /部分唯一索引/);
});

test('explain 大小写不敏感', () => {
  assert.equal(run(['explain', 'cp002']).code, 0);
});

test('explain 未知规则码退出 2，并在 stderr 说明', () => {
  const r = run(['explain', 'CP999']);
  assert.equal(r.code, 2);
  assert.match(r.err, /没有规则 CP999/);
});

test('version 打印版本号并退出 0', () => {
  const r = run(['version']);
  assert.equal(r.code, 0);
  assert.match(r.out, /^constraintproof \d+\.\d+\.\d+$/m);
});

test('无参数时打印用法并退出 0', () => {
  const r = run([]);
  assert.equal(r.code, 0);
  assert.match(r.out, /用法：/);
});

// ── 标准输入 ────────────────────────────────────────────────

test('analyze - 从标准输入读，而不是被当成未知选项', () => {
  // 回归：`-` 曾落进 startsWith('-') 分支被拒。
  const r = run(['analyze', '-'], { input: FIXTURE_SQL });
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.err, /未知选项/);
  assert.match(r.out, /结论：发现缺陷/);
});

test('从标准输入读与从文件读结论一致', () => {
  const a = run(['analyze', FIXTURE, '--quiet']);
  const b = run(['analyze', '-', '--quiet'], { input: FIXTURE_SQL });
  assert.equal(a.code, b.code);
  assert.equal(a.out.trim(), b.out.trim());
});

// ── 退出码策略 ──────────────────────────────────────────────

test('--fail-on none 即使有缺陷也退出 0', () => {
  const r = run(['analyze', FIXTURE, '--fail-on', 'none', '--quiet']);
  assert.equal(r.code, 0);
  assert.match(r.out, /发现缺陷/);
});

test('--fail-on warning 在只有 warning 时退出 1', () => {
  const sql = 'CREATE TABLE t (a INT UNIQUE, b INT, CHECK (b > 0));';
  const r = run(['analyze', '-', '--fail-on', 'warning', '--quiet'], { input: sql });
  assert.equal(r.code, 1);
});

test('--fail-on critical 在只有 error 时退出 0', () => {
  // users 表只有 CP001(error) / CP020(warning)，没有 critical。
  const sql = 'CREATE TABLE u (email TEXT UNIQUE, deleted_at TEXT);';
  const r = run(['analyze', '-', '--fail-on', 'critical', '--quiet'], { input: sql });
  assert.equal(r.code, 0, r.out);
});

test('--fail-on 取值非法时退出 2 并说明合法取值', () => {
  const r = run(['analyze', FIXTURE, '--fail-on', 'nope']);
  assert.equal(r.code, 2);
  assert.match(r.err, /critical\|error\|warning\|info\|none/);
});

test('--no-verify 退出 3，且原因是「跳过」不是「缺少 node:sqlite」', () => {
  // 回归：文案曾经谎称本机缺少 node:sqlite。
  const r = run(['analyze', FIXTURE, '--no-verify', '--quiet']);
  assert.equal(r.code, 3);
  assert.match(r.out, /--no-verify/);
  assert.doesNotMatch(r.out, /缺少 node:sqlite/);
});

test('输入无法解析时退出 3，不落进「通过」', () => {
  const r = run(['analyze', '-', '--quiet'], { input: 'NOT SQL AT ALL' });
  assert.equal(r.code, 3);
});

// ── 参数错误 ────────────────────────────────────────────────

test('未知命令退出 2', () => {
  const r = run(['bogus']);
  assert.equal(r.code, 2);
  assert.match(r.err, /未知命令：bogus/);
});

test('未知选项退出 2', () => {
  const r = run(['analyze', FIXTURE, '--nope']);
  assert.equal(r.code, 2);
  assert.match(r.err, /未知选项：--nope/);
});

test('--rule 漏值时退出 2，不静默变成 null', () => {
  // 回归：曾经 `argv[++i]` 拿到 undefined 直接塞进 opts.rule。
  const r = run(['repro', FIXTURE, '--rule']);
  assert.equal(r.code, 2);
  assert.match(r.err, /--rule 后面必须跟一个规则码/);
});

test('文件不存在退出 2，且错误里带上路径', () => {
  const r = run(['analyze', '/definitely/not/here.sql']);
  assert.equal(r.code, 2);
  assert.match(r.err, /\/definitely\/not\/here\.sql/);
});

test('多余的位置参数退出 2', () => {
  const r = run(['analyze', FIXTURE, FIXTURE]);
  assert.equal(r.code, 2);
  assert.match(r.err, /多余的参数/);
});

// ── 输出格式 ────────────────────────────────────────────────

test('--json 输出可被解析，且 verdict/exitCode 与实际一致', () => {
  const r = run(['analyze', FIXTURE, '--json']);
  const j = JSON.parse(r.out);
  assert.equal(j.verdict, 'defects');
  assert.equal(j.exitCode, 1);
  assert.equal(r.code, 1);
  assert.equal(j.findings.length, 5);
  // JSON 里不得出现绝对路径（会被贴进 issue）。
  assert.doesNotMatch(r.out, /\/Users\//);
});

test('--json --tables 附带表模型', () => {
  const j = JSON.parse(run(['analyze', FIXTURE, '--json', '--tables']).out);
  assert.ok(Array.isArray(j.tables));
  assert.ok(j.tables.length >= 4);
  assert.ok(j.tables.some((t) => t.name === 'users'));
});

test('--sarif 输出 2.1.0 且 ruleId 与 findings 对应', () => {
  const j = JSON.parse(run(['analyze', FIXTURE, '--sarif']).out);
  assert.equal(j.version, '2.1.0');
  const ids = j.runs[0].results.map((x) => x.ruleId);
  assert.ok(ids.includes('CP002'));
  // SARIF 的 rule 定义要覆盖所有被引用的 ruleId，否则 GitHub 代码扫描会报错。
  const defined = new Set(j.runs[0].tool.driver.rules.map((x) => x.id));
  for (const id of ids) assert.ok(defined.has(id), `${id} 未在 driver.rules 中定义`);
});

test('--quiet 只输出一行结论', () => {
  const r = run(['analyze', FIXTURE, '--quiet']);
  assert.equal(r.out.trim().split('\n').length, 1);
  assert.match(r.out, /^结论：/);
});

test('repro 输出可直接执行的事务脚本', () => {
  const r = run(['repro', FIXTURE, '--rule', 'CP002']);
  assert.equal(r.code, 0);
  assert.match(r.out, /BEGIN;/);
  assert.match(r.out, /ROLLBACK;/);
  assert.match(r.out, /INSERT INTO "projects"/);
  // 只输出被点名的那条规则。
  assert.doesNotMatch(r.out, /CP001/);
});

test('repro 指定不存在的规则时不报错，只说明无反例', () => {
  const r = run(['repro', FIXTURE, '--rule', 'CP011']);
  assert.equal(r.code, 0);
  assert.match(r.err, /没有 CP011 的发现/);
});

// ── 管道与流 ────────────────────────────────────────────────

test('输出被管道截断时不因 EPIPE 崩掉', () => {
  // 用 shell 复现 `... | head -1` 的真实场景。
  const r = spawnSync('/bin/sh', ['-c', `"${process.execPath}" "${BIN}" analyze "${FIXTURE}" | head -1`], {
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /结论：发现缺陷/);
  assert.doesNotMatch(r.stderr, /EPIPE/);
  assert.doesNotMatch(r.stderr, /ERR_STREAM/);
});
