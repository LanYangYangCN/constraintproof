// analyze.mjs — 编排：解析 → 规则候选 → 反例 → 真库裁决 → 结论。
//
// 一条纪律贯穿全文件：**没有通过真库裁决的发现不进 findings**。
// 静态判定只产生"候选"，候选被真库撤销就进 refuted（报告里单独一节），
// 反例自己构造错了就进 inconclusive（证据无效，不是结论）。

import { parseDdl, findSoftDeleteColumns } from './ddl.mjs';
import {
  analyzeUnique, analyzeCheck, livePredicateVerdict, primaryKeyNullability,
  classifyType, baseType, columnByName,
} from './semantics.mjs';
import { RULE_BY_CODE, SEVERITIES, SEVERITY_ORDER } from './rules.mjs';
import { buildCounterexample } from './counterexample.mjs';
import { runCounterexample, sqliteAvailable } from './verify.mjs';

export const VERDICTS = Object.freeze({
  CLEAN: 'clean',
  NOTES: 'notes',
  WARNINGS: 'warnings',
  DEFECTS: 'defects',
  UNVERIFIED: 'unverified',
  UNPARSEABLE: 'unparseable',
});

const FAIL_ON_ORDER = { critical: 0, error: 1, warning: 2, info: 3, none: 99 };

function isTextCol(table, name) {
  const col = columnByName(table, name);
  if (!col) return false;
  return classifyType(col.type) === 'text' && baseType(col.type) !== 'citext';
}

function isCaseSensitiveText(table, name) {
  const col = columnByName(table, name);
  if (!col) return false;
  if (classifyType(col.type) !== 'text') return false;
  if (baseType(col.type) === 'citext') return false;
  if (col.collate && /nocase|_ci$|ci$/i.test(col.collate)) return false;
  return true;
}

function uniqueLabel(unique, table) {
  const items = unique.items.map((it) => (it.kind === 'column' ? it.name : it.sql)).join(', ');
  const where = unique.where && unique.where.sql ? ` WHERE ${unique.where.sql}` : '';
  return `${unique.name ? `索引 ${unique.name}` : '匿名唯一约束'} (${items})${where} @ ${table.name}`;
}

/**
 * 对一张表产出「候选缺陷」列表。每个候选最多一条规则（按优先级去重），
 * 避免一个索引同时报 CP002 + CP010 + CP030 三条把用户淹没。
 */
function candidatesForTable(table, tablesByName) {
  const sdCols = findSoftDeleteColumns(table);
  const out = [];

  // 重复唯一索引：先算出重复组，组内索引不再单独报别的规则（否则一个索引报三条）
  const sigGroups = new Map();
  for (const u of table.uniques) {
    const key = u.items
      .map((it) => (it.kind === 'column' ? `c:${it.name.toLowerCase()}` : `e:${String(it.sql).replace(/\s+/g, '').toLowerCase()}`))
      .sort()
      .join('|');
    if (!sigGroups.has(key)) sigGroups.set(key, []);
    sigGroups.get(key).push(u);
  }
  const duplicated = new Set();
  for (const list of sigGroups.values()) {
    if (list.length > 1) for (const u of list) duplicated.add(u);
  }

  for (const unique of table.uniques) {
    if (duplicated.has(unique)) continue; // 交给 CP051 统一报一次
    const info = analyzeUnique(table, unique, sdCols);
    const hasExpr = unique.items.some((it) => it.kind === 'expr');
    const flagInKey = info.coversSoftDelete && sdCols.some(
      (s) => s.kind === 'flag' && unique.items.some((it) => it.kind === 'column' && it.name.toLowerCase() === s.column.name.toLowerCase())
    );

    let code = null;
    let detailOverride = null;
    if (info.liveUniqueness === 'void') code = 'CP002';
    else if (info.partialVerdict === 'excludes-live' || info.partialVerdict === 'includes-dead') code = 'CP003';
    else if (flagInKey) code = 'CP004';
    else if (sdCols.length && !info.coversSoftDelete && info.deadRebuild === 'blocked') code = 'CP001';
    else if (info.liveUniqueness === 'partial' && unique.items.every((it) => it.kind === 'column' && (columnByName(table, it.name) || {}).nullable)) code = 'CP011';
    else if (info.liveUniqueness === 'partial' && hasExpr) code = 'CP012';
    else if (info.liveUniqueness === 'partial') code = 'CP010';
    else if (unique.items.some((it) => it.kind === 'column' && isTextCol(table, it.name))) {
      // 文本归一化只在没有更高层问题时才报，避免噪音。
      // 这里必须用自己的 detail —— 复用 analyzeUnique 的 reasons 会讲成软删除的事。
      const col = unique.items.find((it) => it.kind === 'column' && isTextCol(table, it.name));
      if (isCaseSensitiveText(table, col.name)) {
        code = 'CP030';
        detailOverride = `列 ${col.name} 是文本类型，索引按区分大小写的排序规则比较：'Foo' 与 'foo' 是两个不同的键`;
      }
    }

    if (code) {
      out.push({
        ruleCode: code, kind: 'unique', target: unique, info,
        label: uniqueLabel(unique, table), detailOverride,
      });
    }
  }

  // CHECK
  for (const check of table.checks) {
    const info = analyzeCheck(check, table);
    let code = null;
    if (info.parseError) code = 'CP022';
    else if (info.neverFalse && info.strength === 'exhaustive') code = 'CP021';
    else if (info.nullEscapes) code = 'CP020';
    if (code) {
      out.push({
        ruleCode: code,
        kind: 'check',
        target: { ...check, columns: info.columns },
        info,
        label: `CHECK (${check.sql || '<无法解析>'}) @ ${table.name}`,
      });
    }
  }

  // 主键可空（声明层面的错误，静态即可判定）
  const pk = primaryKeyNullability(table);
  if (pk.nullable.length > 0) {
    out.push({
      ruleCode: 'CP011',
      kind: 'primary-key',
      target: { columns: pk.columns },
      info: { reasons: [`主键列 ${pk.nullable.join(', ')} 被声明为可空`] },
      label: `主键 (${pk.columns.join(', ')}) @ ${table.name}`,
    });
  }

  // 表级：无唯一键
  if (table.uniques.length === 0) {
    out.push({
      ruleCode: sdCols.length ? 'CP005' : 'CP050',
      kind: 'table',
      target: null,
      info: { reasons: [sdCols.length ? '表有软删除列但没有任何唯一索引' : '表除主键外没有唯一约束'] },
      label: `表 ${table.name}`,
    });
  }

  // 重复唯一索引（每个重复组只报一次）
  for (const list of sigGroups.values()) {
    if (list.length < 2) continue;
    const names = list.map((u) => u.name || '(匿名)');
    out.push({
      ruleCode: 'CP051',
      kind: 'table',
      target: null,
      info: { reasons: [`${names.join(' 与 ')} 的列集完全相同，写入时要维护多棵索引`] },
      label: `表 ${table.name}`,
    });
  }

  // 外键
  for (const fk of table.foreignKeys) {
    const parent = tablesByName.get(fk.refTable);
    if (!parent) continue;
    const parentSd = findSoftDeleteColumns(parent);
    if (!parentSd.length) continue;
    const code = fk.onDelete === 'CASCADE' ? 'CP040' : 'CP041';
    out.push({
      ruleCode: code,
      kind: 'foreign-key',
      target: fk,
      info: { reasons: [`父表 ${parent.name} 有软删除列 ${parentSd.map((s) => s.column.name).join(', ')}`] },
      label: `外键 (${fk.columns.join(', ')}) → ${fk.refTable} @ ${table.name}`,
    });
  }

  return out;
}

/**
 * 主入口。
 * opts.failOn: 'critical' | 'error' | 'warning' | 'info' | 'none'（默认 error）
 * opts.verify: 是否做真库裁决（默认 true）
 * opts.includeStatic: 是否把「无真库裁决」的规则也计入输出（默认 true，但单独分组）
 */
export function audit(sql, opts = {}) {
  const failOn = opts.failOn || 'error';
  const doVerify = opts.verify !== false;
  const parsed = parseDdl(sql);

  const tablesByName = new Map(parsed.tables.map((t) => [t.name, t]));
  const candidates = [];
  for (const table of parsed.tables) {
    for (const c of candidatesForTable(table, tablesByName)) {
      candidates.push({ table, ...c });
    }
  }

  const findings = [];
  const refuted = [];
  const inconclusive = [];
  const staticOnly = [];
  let verified = 0;

  for (const cand of candidates) {
    const rule = RULE_BY_CODE[cand.ruleCode];
    if (!rule) continue;

    if (!rule.verifiable || !doVerify) {
      staticOnly.push({
        ruleCode: rule.code,
        severity: rule.severity,
        layer: rule.layer,
        title: rule.title,
        table: cand.table.name,
        object: cand.label,
        detail: cand.detailOverride || (cand.info.reasons || []).join('；'),
        fix: rule.fix,
        confidence: 'static',
        verification: { status: 'static-only', observed: 'none', errorClass: null, message: '该规则没有可执行反例，结论来自静态语义' },
      });
      continue;
    }

    const ce = buildCounterexample(cand.table, cand.target, rule.code);
    if (!ce.feasible) {
      inconclusive.push({
        ruleCode: rule.code,
        table: cand.table.name,
        object: cand.label,
        message: '反例不可构造（该规则在此形态下不适用）',
      });
      continue;
    }

    const v = runCounterexample(
      ce,
      Object.prototype.hasOwnProperty.call(opts, 'sqlite') ? { sqlite: opts.sqlite } : {}
    );
    verified++;

    const base = {
      ruleCode: rule.code,
      severity: rule.severity,
      layer: rule.layer,
      title: rule.title,
      table: cand.table.name,
      object: cand.label,
      detail: cand.detailOverride || (cand.info.reasons || []).join('；'),
      fix: rule.fix,
      counterexample: {
        expect: ce.expect,
        note: ce.note,
        sql: ce.statements,
      },
      verification: v,
    };

    if (v.status === 'confirmed') findings.push(base);
    else if (v.status === 'refuted') refuted.push(base);
    else inconclusive.push({ ...base, message: v.message });
  }

  // 结论
  const confirmedDefects = findings.filter((f) => FAIL_ON_ORDER[f.severity] <= FAIL_ON_ORDER[failOn]);
  const sqliteOk = doVerify
    ? (Object.prototype.hasOwnProperty.call(opts, 'sqlite') ? !!opts.sqlite : sqliteAvailable())
    : false;

  let verdict;
  const hasSevere = findings.some((f) => FAIL_ON_ORDER[f.severity] <= FAIL_ON_ORDER.error);
  const hasWarning = findings.some((f) => f.severity === 'warning');
  // 「有候选但一个都没验证」必须是 unverified，不能落到 clean ——
  // 没看 ≠ 没问题（跳过真库裁决时结论强度必须显式降级）。
  const candidatesUnverified = candidates.length > 0 && (!doVerify || !sqliteOk);
  if (parsed.tables.length === 0) verdict = VERDICTS.UNPARSEABLE;
  else if (candidatesUnverified) verdict = VERDICTS.UNVERIFIED;
  else if (hasSevere) verdict = VERDICTS.DEFECTS;
  else if (hasWarning) verdict = VERDICTS.WARNINGS;
  else if (findings.length > 0) verdict = VERDICTS.NOTES;
  else if (parsed.errors.length > 0) verdict = VERDICTS.UNPARSEABLE;
  else verdict = VERDICTS.CLEAN;

  // 有东西没看：解析失败的语句 + 无法裁决的候选
  const coverage = {
    tables: parsed.tables.length,
    uniques: parsed.tables.reduce((n, t) => n + t.uniques.length, 0),
    checks: parsed.tables.reduce((n, t) => n + t.checks.length, 0),
    foreignKeys: parsed.tables.reduce((n, t) => n + t.foreignKeys.length, 0),
    candidates: candidates.length,
    verified,
    confirmed: findings.length,
    refuted: refuted.length,
    inconclusive: inconclusive.length,
    staticOnly: staticOnly.length,
    unparsedStatements: parsed.errors.length,
    sqliteAvailable: sqliteOk,
    // 「跳过裁决」和「本机没有 sqlite」是两种完全不同的原因，
    // 必须分开记录，否则 --no-verify 会在屏幕上说假话（谎称缺少 node:sqlite）。
    verifySkipped: !doVerify,
  };

  const exitCode = computeExitCode(verdict, confirmedDefects.length, findings.length, failOn);

  return {
    verdict,
    exitCode,
    failOn,
    findings: sortFindings(findings),
    staticFindings: sortFindings(staticOnly),
    refuted: sortFindings(refuted),
    inconclusive: sortFindings(inconclusive),
    coverage,
    parseErrors: parsed.errors,
    tables: parsed.tables,
  };
}

export function sortFindings(list) {
  return [...list].sort((a, b) => {
    const s = (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9);
    if (s !== 0) return s;
    const c = String(a.ruleCode).localeCompare(String(b.ruleCode));
    if (c !== 0) return c;
    const t = String(a.table).localeCompare(String(b.table));
    if (t !== 0) return t;
    return String(a.object).localeCompare(String(b.object));
  });
}

export function computeExitCode(verdict, confirmedDefects, totalFindings, failOn) {
  if (verdict === VERDICTS.UNPARSEABLE) return 3;
  if (verdict === VERDICTS.UNVERIFIED) return 3;
  if (failOn === 'none') return 0;
  if (confirmedDefects > 0) return 1;
  return 0;
}

/** 只跑反例，不跑静态规则（给「我不信你的静态分析」的人用）。 */
export function verifyOnly(sql, opts = {}) {
  const full = audit(sql, opts);
  return {
    ...full,
    findings: full.findings.filter((f) => f.verification && f.verification.status === 'confirmed'),
  };
}
