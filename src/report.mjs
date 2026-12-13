// report.mjs — 渲染。文本给人看，JSON 给机器看，SARIF 给 code scanning 看。
// 依赖 rules（取规则元数据），不依赖 analyze（只吃普通对象）。

import { RULE_BY_CODE, SEVERITY_ORDER } from './rules.mjs';

const SEV_LABEL = {
  critical: 'CRIT',
  error: 'ERR ',
  warning: 'WARN',
  info: 'INFO',
};

/** 补齐到 n 列，**至少留 1 个空格**（超宽内容不能和下一列粘在一起）。 */
function pad(s, n) {
  const str = String(s);
  return str + ' '.repeat(Math.max(1, n - str.length));
}

function line(prefix, text, width) {
  return `${pad(prefix, width)}${text}`;
}

export function renderSummary(result) {
  const c = result.coverage;
  const out = [];
  // 未验证有两种成因，屏幕上必须说出真正的那一种：
  // 用户主动 --no-verify（跳过了），还是本机真的没有 node:sqlite（做不到）。
  const unverifiedText = c.verifySkipped
    ? '证据不可用：本次按 --no-verify 跳过了真库裁决，静态候选未被证实'
    : '证据不可用：本机缺少 node:sqlite，无法做真库裁决';
  const verdictText = {
    clean: '未发现缺陷',
    notes: '仅有提示项（info），无阻断性缺陷',
    warnings: '发现警告级问题',
    defects: '发现缺陷',
    unverified: unverifiedText,
    unparseable: '输入无法解析，本次审计不成立',
  }[result.verdict] || result.verdict;

  out.push(`结论：${verdictText}`);
  if (result.findings.length) {
    const bySev = { critical: 0, error: 0, warning: 0, info: 0 };
    for (const f of result.findings) bySev[f.severity] = (bySev[f.severity] || 0) + 1;
    out.push(
      `  坐实 ${result.findings.length} 条：` +
      `critical ${bySev.critical} / error ${bySev.error} / warning ${bySev.warning} / info ${bySev.info}`
    );
  }
  out.push(`  审计覆盖：${c.tables} 张表 / ${c.uniques} 个唯一约束 / ${c.checks} 个 CHECK / ${c.foreignKeys} 个外键`);
  out.push(
    `  真库裁决：${c.verified} 个候选 → 坐实 ${c.confirmed} / 撤销 ${c.refuted} / 证据无效 ${c.inconclusive}` +
    (c.sqliteAvailable ? '' : '（node:sqlite 不可用）')
  );
  if (c.staticOnly) out.push(`  静态规则：${c.staticOnly} 条（无可执行反例，单独列出）`);
  if (c.unparsedStatements) out.push(`  解析失败：${c.unparsedStatements} 处（这些语句没有被审计）`);
  return out.join('\n');
}

export function renderFinding(f, opts = {}) {
  const out = [];
  const tag = SEV_LABEL[f.severity] || 'INFO';
  out.push(`${f.ruleCode} [${tag}] ${f.title}`);
  out.push(`  对象：${f.object}`);
  if (f.detail) out.push(`  为什么：${f.detail}`);
  if (f.verification) {
    out.push(`  证据：${f.verification.message}`);
    if (f.verification.status === 'static-only') out.push('  证据强度：静态语义（没有真库反例）');
  }
  if (f.counterexample && f.counterexample.sql && opts.showCounterexample !== false) {
    out.push('  反例（可直接在真库执行）：');
    for (const s of f.counterexample.sql) out.push(`    ${s}`);
    const inserts = f.counterexample.sql.filter((s) => !s.trim().startsWith('--')).length;
    const subject = inserts > 1 ? '最后一次写入' : '这一行';
    const predicate = f.counterexample.expect === 'reject' ? '应当被拒绝' : '应当成功';
    out.push(`  期望：${subject}${predicate} —— ${f.counterexample.note}`);
  }
  out.push(`  修法：${f.fix}`);
  return out.join('\n');
}

export function renderText(result, opts = {}) {
  const out = [];
  out.push(renderSummary(result));
  out.push('');

  if (result.findings.length) {
    out.push('── 已坐实的缺陷 ' + '─'.repeat(46));
    for (const f of result.findings) {
      out.push('');
      out.push(renderFinding(f, opts));
    }
  }

  if (result.staticFindings.length) {
    out.push('');
    out.push('── 静态规则（无真库反例） ' + '─'.repeat(38));
    for (const f of result.staticFindings) {
      out.push('');
      out.push(renderFinding(f, opts));
    }
  }

  if (result.refuted.length) {
    out.push('');
    out.push('── 被真库撤销的静态判定 ' + '─'.repeat(38));
    out.push('  这些位置静态上可疑，但真库证明约束确实生效。列出来是为了让审计过程可复核。');
    for (const f of result.refuted) {
      out.push(`  ${f.ruleCode} ${f.object} —— ${f.verification.message}`);
    }
  }

  if (result.inconclusive.length) {
    out.push('');
    out.push('── 证据无效 ' + '─'.repeat(50));
    for (const f of result.inconclusive) {
      out.push(`  ${f.ruleCode} ${f.object} —— ${f.message}`);
    }
  }

  if (result.parseErrors.length) {
    out.push('');
    out.push('── 解析失败 ' + '─'.repeat(50));
    for (const e of result.parseErrors) {
      out.push(`  ${e.message}`);
    }
  }

  return out.join('\n');
}

export function toJson(result, opts = {}) {
  const payload = {
    tool: 'constraintproof',
    version: opts.version || '0.1.0',
    verdict: result.verdict,
    exitCode: result.exitCode,
    failOn: result.failOn,
    coverage: result.coverage,
    findings: result.findings.map(stripForJson),
    staticFindings: result.staticFindings.map(stripForJson),
    refuted: result.refuted.map(stripForJson),
    inconclusive: result.inconclusive.map((f) => ({
      ruleCode: f.ruleCode,
      table: f.table,
      object: f.object,
      message: f.message,
    })),
    parseErrors: result.parseErrors,
  };
  if (opts.includeTables) {
    payload.tables = result.tables.map((t) => ({
      name: t.name,
      columns: t.columns.map((c) => ({ name: c.name, type: c.type, nullable: c.nullable })),
      uniques: t.uniques.map((u) => ({ name: u.name, kind: u.kind, columns: u.columns })),
      checks: t.checks.map((c) => ({ name: c.name, sql: c.sql })),
    }));
  }
  return payload;
}

function stripForJson(f) {
  return {
    ruleCode: f.ruleCode,
    severity: f.severity,
    layer: f.layer,
    title: f.title,
    table: f.table,
    object: f.object,
    detail: f.detail,
    fix: f.fix,
    confidence: f.confidence || 'verified',
    verification: f.verification
      ? {
        status: f.verification.status,
        observed: f.verification.observed,
        errorClass: f.verification.errorClass,
        message: f.verification.message,
      }
      : null,
    counterexample: f.counterexample || null,
  };
}

/** SARIF 2.1.0：每条规则一个 rule，每个发现一个 result。 */
export function toSarif(result, opts = {}) {
  const rules = [];
  const seen = new Set();
  for (const f of [...result.findings, ...result.staticFindings]) {
    if (seen.has(f.ruleCode)) continue;
    seen.add(f.ruleCode);
    const meta = RULE_BY_CODE[f.ruleCode];
    rules.push({
      id: f.ruleCode,
      name: f.ruleCode,
      shortDescription: { text: meta ? meta.title : f.title },
      fullDescription: { text: meta ? meta.why : f.detail || '' },
      help: { text: meta ? meta.fix : f.fix },
      defaultConfiguration: { level: sarifLevel(f.severity) },
      properties: { layer: f.layer, severity: f.severity },
    });
  }

  const results = [];
  for (const f of [...result.findings, ...result.staticFindings]) {
    results.push({
      ruleId: f.ruleCode,
      level: sarifLevel(f.severity),
      message: { text: `${f.title}｜${f.object}｜${f.detail || ''}` },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: opts.uri || 'schema.sql' },
            region: { startLine: 1 },
          },
        },
      ],
      properties: {
        table: f.table,
        object: f.object,
        confidence: f.confidence || 'verified',
        verificationStatus: f.verification ? f.verification.status : null,
      },
    });
  }

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'constraintproof',
            informationUri: 'https://github.com/LanYangYangCN/constraintproof',
            version: opts.version || '0.1.0',
            rules,
          },
        },
        results,
        properties: { verdict: result.verdict, coverage: result.coverage },
      },
    ],
  };
}

function sarifLevel(severity) {
  if (severity === 'critical' || severity === 'error') return 'error';
  if (severity === 'warning') return 'warning';
  return 'note';
}

export function renderRules(rules) {
  const out = [];
  out.push('规则表（按严重度排序，同严重度按层）');
  out.push('');
  const sorted = [...rules].sort((a, b) => {
    const s = (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9);
    if (s !== 0) return s;
    const l = a.layer.localeCompare(b.layer);
    if (l !== 0) return l;
    return a.code.localeCompare(b.code);
  });
  for (const r of sorted) {
    out.push(`${pad(r.code, 7)}${pad(`[${SEV_LABEL[r.severity] || r.severity}]`, 8)}${pad(r.layer, 16)}${r.title}`);
  }
  out.push('');
  out.push(`共 ${rules.length} 条规则。用 explain <code> 看单条的判据与修法。`);
  return out.join('\n');
}

export function renderExplain(rule) {
  if (!rule) return null;
  const out = [];
  out.push(`${rule.code}  ${rule.title}`);
  out.push(`严重度：${rule.severity}    层：${rule.layer}    ${rule.verifiable ? '有可执行反例' : '仅静态判定'}`);
  out.push('');
  out.push('为什么这是必然缺陷：');
  out.push(`  ${rule.why}`);
  out.push('');
  out.push('修法：');
  out.push(`  ${rule.fix}`);
  out.push('');
  out.push(`参考：${rule.reference}`);
  return out.join('\n');
}

export function renderParse(parsed) {
  const out = [];
  if (parsed.tables.length === 0) {
    out.push('没有解析出任何表。');
    if (parsed.errors.length) {
      out.push('解析错误：');
      for (const e of parsed.errors) out.push(`  ${e.message}`);
    }
    return out.join('\n');
  }
  for (const t of parsed.tables) {
    out.push(`表 ${t.name}`);
    out.push(`  列：${t.columns.map((c) => `${c.name}:${c.type || '?'}${c.nullable ? '' : ' NOT NULL'}`).join(', ')}`);
    if (t.primaryKey) out.push(`  主键：(${t.primaryKey.columns.join(', ')})`);
    for (const u of t.uniques) {
      const items = u.items.map((it) => (it.kind === 'column' ? it.name : it.sql)).join(', ');
      out.push(`  唯一[${u.kind}]${u.name ? ' ' + u.name : ''}：(${items})${u.where ? ' WHERE ' + u.where.sql : ''}`);
    }
    for (const c of t.checks) out.push(`  CHECK：${c.sql || '<无法解析>'}`);
    for (const fk of t.foreignKeys) {
      out.push(`  外键：(${fk.columns.join(', ')}) → ${fk.refTable}${fk.onDelete ? ' ON DELETE ' + fk.onDelete : ''}`);
    }
    out.push('');
  }
  if (parsed.errors.length) {
    out.push('解析错误：');
    for (const e of parsed.errors) out.push(`  ${e.message}`);
  }
  return out.join('\n').trimEnd();
}

/** 只输出反例 SQL（可直接喂给 psql / mysql / sqlite3）。 */
export function renderRepro(findings, opts = {}) {
  const out = [];
  out.push(`-- constraintproof 反例脚本${opts.rule ? `（规则 ${opts.rule}）` : ''}`);
  out.push('-- 每段先建表，再执行反例。期望的失败/成功写在注释里。');
  out.push('-- 注意：本脚本会 CREATE TABLE，请在空库或事务里执行。');
  out.push('');
  for (const f of findings) {
    if (!f.counterexample) continue;
    out.push(`-- ===== ${f.ruleCode} ${f.title}`);
    out.push(`-- 对象：${f.object}`);
    out.push(`-- 期望：${f.counterexample.expect === 'reject' ? '第二行应被拒绝' : '第二行应写入成功'}`);
    out.push('BEGIN;');
    for (const s of f.counterexample.sql) out.push(s);
    out.push('ROLLBACK;');
    out.push('');
  }
  return out.join('\n');
}
