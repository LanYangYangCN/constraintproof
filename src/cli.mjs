// cli.mjs — 命令行入口。退出码语义：0 通过 / 1 发现问题 / 2 用法错误 / 3 证据不可信。
//
// 不用 process.exit()：管道场景下 Node 可能丢掉还没 flush 的 stdout。
// 统一 process.exitCode + 自然退出；EPIPE 必须接住（下游 `| head` 会关管道）。

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { audit, verifyOnly, VERDICTS } from './analyze.mjs';
import { parseDdl } from './ddl.mjs';
import { RULES, RULE_BY_CODE } from './rules.mjs';
import {
  renderText, renderSummary, renderRules, renderExplain, renderParse, renderRepro, toJson, toSarif,
} from './report.mjs';

const VERSION = '0.1.0';

const USAGE = `constraintproof ${VERSION} — 数据库约束的可违反性审计

用法：
  constraintproof <command> [options]

命令：
  analyze <file>      完整审计：解析 → 规则候选 → 反例 → 真库裁决
  parse <file>        只打印解析出的 schema 模型（描述型，成功即退出 0）
  verify <file>       只做真库裁决，不输出静态规则
  repro <file>        输出可执行的反例 SQL 脚本
  rules               规则表
  explain <code>      单条规则的判据与修法
  version             版本号

选项：
  --json              JSON 输出（analyze / verify）
  --sarif             SARIF 2.1.0 输出（analyze）
  --fail-on <level>   critical|error|warning|info|none（默认 error）
  --no-verify         跳过真库裁决，只输出静态结论（会标 unverified）
  --quiet             只输出一行结论
  --tables            JSON 里附带表模型
  --rule <code>       repro 只输出指定规则

退出码：
  0  通过
  1  发现问题（达到 --fail-on 阈值）
  2  用法错误（命令 / 参数 / 文件不可读）
  3  证据不可信（输入无法解析，或本机缺少 node:sqlite 无法裁决）

示例：
  constraintproof analyze schema.sql
  constraintproof analyze schema.sql --json --fail-on warning
  constraintproof repro schema.sql --rule CP002
  constraintproof explain CP002`;

const COMMANDS = new Set(['analyze', 'parse', 'verify', 'repro', 'rules', 'explain', 'version', 'help']);

function parseArgs(argv) {
  const opts = {
    command: null,
    file: null,
    json: false,
    sarif: false,
    failOn: 'error',
    verify: true,
    quiet: false,
    tables: false,
    rule: null,
    help: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--sarif') opts.sarif = true;
    else if (a === '--no-verify') opts.verify = false;
    else if (a === '--quiet') opts.quiet = true;
    else if (a === '--tables') opts.tables = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--version' || a === '-v') {
      opts.command = 'version';
    } else if (a === '--fail-on') {
      const v = argv[++i];
      if (!['critical', 'error', 'warning', 'info', 'none'].includes(v)) {
        throw new UsageError(`--fail-on 的取值必须是 critical|error|warning|info|none，收到 ${v}`);
      }
      opts.failOn = v;
    } else if (a.startsWith('--fail-on=')) {
      const v = a.slice('--fail-on='.length);
      if (!['critical', 'error', 'warning', 'info', 'none'].includes(v)) {
        throw new UsageError(`--fail-on 的取值必须是 critical|error|warning|info|none，收到 ${v}`);
      }
      opts.failOn = v;
    } else if (a === '--rule') {
      const v = argv[++i];
      if (v === undefined || v === '') throw new UsageError('--rule 后面必须跟一个规则码，例如 --rule CP002');
      opts.rule = v;
    } else if (a.startsWith('--rule=')) {
      const v = a.slice('--rule='.length);
      if (v === '') throw new UsageError('--rule 后面必须跟一个规则码，例如 --rule CP002');
      opts.rule = v;
    } else if (a === '-') {
      // 单独的 `-` 是「从标准输入读」的约定位置参数，不是选项。
      // 不先拦住它，下面 startsWith('-') 会把它当未知选项拒掉，
      // 于是 help 里写的 `analyze -` 永远跑不通。
      positional.push(a);
    } else if (a.startsWith('-')) {
      throw new UsageError(`未知选项：${a}`);
    } else {
      positional.push(a);
    }
  }

  if (!opts.command && positional.length) opts.command = positional.shift();
  if (!opts.command) opts.command = 'help';
  if (!COMMANDS.has(opts.command)) {
    throw new UsageError(`未知命令：${opts.command}`);
  }
  if (positional.length) opts.file = positional.shift();
  if (positional.length) throw new UsageError(`多余的参数：${positional.join(' ')}`);
  return opts;
}

class UsageError extends Error {}

function readInput(file) {
  if (!file) throw new UsageError('缺少输入文件（用 - 从标准输入读）');
  if (file === '-') {
    try {
      return { text: readFileSync(0, 'utf8'), name: '<stdin>' };
    } catch (e) {
      throw new UsageError(`无法读取标准输入：${e.message}`);
    }
  }
  try {
    return { text: readFileSync(file, 'utf8'), name: basename(file) };
  } catch (e) {
    throw new UsageError(`无法读取文件 ${file}：${e.message}`);
  }
}

export function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`错误：${e.message}\n\n`);
    process.stderr.write(USAGE + '\n');
    return 2;
  }

  if (opts.help || opts.command === 'help') {
    process.stdout.write(USAGE + '\n');
    return 0;
  }

  if (opts.command === 'version') {
    process.stdout.write(`constraintproof ${VERSION}\n`);
    return 0;
  }

  if (opts.command === 'rules') {
    process.stdout.write(renderRules(RULES) + '\n');
    return 0;
  }

  if (opts.command === 'explain') {
    const code = (opts.file || '').toUpperCase();
    const rule = RULE_BY_CODE[code];
    if (!rule) {
      process.stderr.write(`错误：没有规则 ${code}。用 rules 查看全部规则码。\n`);
      return 2;
    }
    process.stdout.write(renderExplain(rule) + '\n');
    return 0;
  }

  // 以下命令都要读文件
  let input;
  try {
    input = readInput(opts.file);
  } catch (e) {
    process.stderr.write(`错误：${e.message}\n`);
    return 2;
  }

  if (opts.command === 'parse') {
    const parsed = parseDdl(input.text);
    process.stdout.write(renderParse(parsed) + '\n');
    // 描述型命令：解析出东西就算成功。解析失败也要在屏幕上能看到。
    if (parsed.tables.length === 0) return 3;
    return 0;
  }

  // 注意：绝不能写成 `sqlite: undefined` —— verifyOnly 用 hasOwnProperty 区分
  // 「没传」与「显式传 null」，显式传 undefined 会被判成「本机没有 node:sqlite」，
  // 于是 verify 命令恒报证据不可用（而 analyze 正常），一个字段写错就让整条命令失去意义。
  const result = opts.command === 'verify'
    ? verifyOnly(input.text, { failOn: opts.failOn, verify: opts.verify })
    : audit(input.text, { failOn: opts.failOn, verify: opts.verify });

  if (opts.command === 'repro') {
    let list = [...result.findings, ...result.staticFindings];
    if (opts.rule) {
      const code = opts.rule.toUpperCase();
      list = list.filter((f) => f.ruleCode === code);
      if (list.length === 0) {
        process.stderr.write(`没有 ${code} 的发现，无反例可输出。\n`);
        return 0;
      }
    }
    process.stdout.write(renderRepro(list, { rule: opts.rule }) + '\n');
    return 0;
  }

  // analyze / verify 输出
  if (opts.sarif) {
    process.stdout.write(JSON.stringify(toSarif(result, { uri: input.name, version: VERSION }), null, 2) + '\n');
  } else if (opts.json) {
    process.stdout.write(JSON.stringify(toJson(result, { version: VERSION, includeTables: opts.tables }), null, 2) + '\n');
  } else if (opts.quiet) {
    process.stdout.write(renderSummary(result).split('\n')[0] + '\n');
  } else {
    process.stdout.write(renderText(result) + '\n');
  }

  return result.exitCode;
}

/** bin 入口调用它。EPIPE 在下游关闭管道时不该表现为崩溃。 */
export function run(argv) {
  process.stdout.on('error', (e) => {
    if (e && e.code === 'EPIPE') {
      process.exit(process.exitCode === undefined ? 0 : process.exitCode);
    }
    throw e;
  });
  const code = main(argv);
  process.exitCode = code;
  return code;
}
