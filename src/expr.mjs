// expr.mjs — SQL 表达式的三值逻辑求值器。纯叶子模块：零内部 import。
//
// 为什么需要它：`CHECK (amount > 0)` 在 amount 为 NULL 时求值为 UNKNOWN，
// 而 SQL 只在 CHECK 为 **FALSE** 时拒绝写入 —— 于是这条约束一条 NULL 也挡不住。
// 要判定「这条 CHECK 是不是装饰品」，必须真的按三值逻辑算一遍。
//
// 判定手段是**有限值域穷举**而不是符号推理：对表达式引用的每一列，取
// {NULL} ∪ 一组代表性非 NULL 值，跑笛卡尔积。若没有任何组合得到 FALSE，
// 就报 neverFalse（并披露采样规模）。这是可复现的证据，不是启发式打分。

export const TRI = Object.freeze({ TRUE: 'true', FALSE: 'false', UNKNOWN: 'unknown' });

// 值域：NULL 单独一类；非 NULL 用能触发比较边界的代表值。
export const DEFAULT_DOMAIN = Object.freeze([null, 0, 1, -1, 2, 100, '', 'a', 'A', 'abc', ' a ', '0']);

const CMP_OPS = new Set(['=', '==', '<>', '!=', '<', '<=', '>', '>=']);
const ARITH_OPS = new Set(['+', '-', '*', '/', '%']);

class ExprError extends Error {
  constructor(msg, pos) {
    super(msg);
    this.name = 'ExprError';
    this.pos = pos;
  }
}

// ---------------------------------------------------------------- 解析

/**
 * Pratt 解析器。只覆盖 CHECK 里会出现的形态，不追求完整 SQL 语法。
 * 遇到不认识的构造抛 ExprError —— 上层必须把它当成「无法判定」而不是「通过」。
 */
export function parseExpr(input) {
  const tokens = tokenizeExpr(input);
  let i = 0;

  const peek = () => tokens[i];
  const next = () => tokens[i++];
  const at = (v) => peek() && peek().upper === v;
  const eat = (v) => {
    if (at(v)) {
      i++;
      return true;
    }
    return false;
  };
  const expect = (v) => {
    if (!eat(v)) throw new ExprError(`期望 ${v}，实际 ${peek() ? peek().value : 'EOF'}`, peek() ? peek().start : -1);
  };

  function parsePrimary() {
    const t = peek();
    if (!t) throw new ExprError('表达式意外结束', -1);
    if (t.type === 'number') {
      i++;
      return { k: 'lit', v: Number(t.value) };
    }
    if (t.type === 'string') {
      i++;
      return { k: 'lit', v: t.value };
    }
    if (t.value === '(') {
      i++;
      const e = parseOr();
      expect(')');
      return e;
    }
    if (t.upper === 'NULL') {
      i++;
      return { k: 'lit', v: null };
    }
    if (t.upper === 'TRUE') {
      i++;
      return { k: 'lit', v: 1 };
    }
    if (t.upper === 'FALSE') {
      i++;
      return { k: 'lit', v: 0 };
    }
    if (t.type === 'ident') {
      i++;
      // 函数调用
      if (peek() && peek().value === '(') {
        i++;
        const args = [];
        if (!at(')')) {
          args.push(parseOr());
          while (eat(',')) args.push(parseOr());
        }
        expect(')');
        return { k: 'call', fn: t.upper, args };
      }
      // 限定列名 a.b
      if (peek() && peek().value === '.') {
        i++;
        const col = next();
        return { k: 'col', name: col.value, upper: col.upper };
      }
      return { k: 'col', name: t.value, upper: t.upper };
    }
    throw new ExprError(`无法解析的 token: ${t.value}`, t.start);
  }

  function parseUnary() {
    if (at('-')) {
      i++;
      return { k: 'un', op: '-', a: parseUnary() };
    }
    if (at('+')) {
      i++;
      return parseUnary();
    }
    return parsePostfix();
  }

  // NOT 的优先级**低于**比较运算符：`NOT a = 1` 必须解析成 `NOT (a = 1)`。
  // 放进 parseUnary 会得到 `(NOT a) = 1` —— 语义完全不同，而且测试很难发现。
  function parseNot() {
    if (at('NOT')) {
      i++;
      return { k: 'un', op: 'NOT', a: parseNot() };
    }
    return parseComparison();
  }

  // IS [NOT] NULL / [NOT] IN / [NOT] BETWEEN / [NOT] LIKE 都是后缀式
  function parsePostfix() {
    let left = parsePrimary();
    for (;;) {
      if (at('IS')) {
        i++;
        const neg = eat('NOT');
        if (eat('NULL')) {
          left = { k: 'isnull', a: left, neg };
          continue;
        }
        if (eat('TRUE')) {
          left = { k: 'istruth', a: left, want: 1, neg };
          continue;
        }
        if (eat('FALSE')) {
          left = { k: 'istruth', a: left, want: 0, neg };
          continue;
        }
        throw new ExprError('IS 后只支持 NULL / TRUE / FALSE', peek() ? peek().start : -1);
      }
      const negated = at('NOT') && tokens[i + 1] && ['IN', 'BETWEEN', 'LIKE', 'GLOB'].includes(tokens[i + 1].upper);
      if (negated) i++;
      if (at('IN')) {
        i++;
        expect('(');
        const list = [];
        if (!at(')')) {
          list.push(parseOr());
          while (eat(',')) list.push(parseOr());
        }
        expect(')');
        left = { k: 'in', a: left, list, neg: negated };
        continue;
      }
      if (at('BETWEEN')) {
        i++;
        const lo = parseAdditive();
        expect('AND');
        const hi = parseAdditive();
        left = { k: 'between', a: left, lo, hi, neg: negated };
        continue;
      }
      if (at('LIKE') || at('GLOB')) {
        const op = peek().upper;
        i++;
        const pat = parseAdditive();
        left = { k: 'like', a: left, pat, neg: negated, ci: op === 'LIKE' };
        continue;
      }
      if (negated) i--; // 回退：NOT 属于外层逻辑运算
      break;
    }
    return left;
  }

  function parseComparison() {
    let left = parseAdditive();
    for (;;) {
      const t = peek();
      if (!t) break;
      if (CMP_OPS.has(t.value)) {
        i++;
        const right = parseAdditive();
        left = { k: 'bin', op: t.value === '==' ? '=' : t.value, a: left, b: right };
        continue;
      }
      break;
    }
    return left;
  }

  function parseAdditive() {
    let left = parseMultiplicative();
    for (;;) {
      const t = peek();
      if (t && (t.value === '+' || t.value === '-')) {
        i++;
        const right = parseMultiplicative();
        left = { k: 'bin', op: t.value, a: left, b: right };
        continue;
      }
      break;
    }
    return left;
  }

  function parseMultiplicative() {
    let left = parseUnary();
    for (;;) {
      const t = peek();
      if (t && (t.value === '*' || t.value === '/' || t.value === '%')) {
        i++;
        const right = parseUnary();
        left = { k: 'bin', op: t.value, a: left, b: right };
        continue;
      }
      break;
    }
    return left;
  }

  function parseAnd() {
    let left = parseNot();
    while (at('AND')) {
      i++;
      left = { k: 'bin', op: 'AND', a: left, b: parseNot() };
    }
    return left;
  }

  function parseOr() {
    let left = parseAnd();
    while (at('OR')) {
      i++;
      left = { k: 'bin', op: 'OR', a: left, b: parseAnd() };
    }
    return left;
  }

  const ast = parseOr();
  if (i < tokens.length) {
    throw new ExprError(`表达式末尾有多余内容: ${tokens[i].value}`, tokens[i].start);
  }
  return ast;
}

function tokenizeExpr(s) {
  const out = [];
  const n = s.length;
  let i = 0;
  while (i < n) {
    const c = s[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "'") {
      const start = i;
      i++;
      let v = '';
      while (i < n) {
        if (s[i] === "'") {
          if (s[i + 1] === "'") {
            v += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        v += s[i++];
      }
      out.push({ type: 'string', value: v, upper: v.toUpperCase(), start });
      continue;
    }
    if (/[0-9]/.test(c)) {
      const start = i;
      while (i < n && /[0-9.]/.test(s[i])) i++;
      out.push({ type: 'number', value: s.slice(start, i), upper: '', start });
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(s[i])) i++;
      const v = s.slice(start, i);
      out.push({ type: 'ident', value: v, upper: v.toUpperCase(), start });
      continue;
    }
    const two = s.slice(i, i + 2);
    if (['<=', '>=', '<>', '!=', '||', '=='].includes(two)) {
      out.push({ type: 'punct', value: two, upper: two, start: i });
      i += 2;
      continue;
    }
    if ('(),;.=<>+-*/%'.includes(c)) {
      out.push({ type: 'punct', value: c, upper: c, start: i });
      i++;
      continue;
    }
    throw new ExprError(`无法识别的字符: ${c}`, i);
  }
  return out;
}

// ---------------------------------------------------------------- 求值

const toTri = (b) => (b ? TRI.TRUE : TRI.FALSE);

function isNum(v) {
  return typeof v === 'number';
}

/** SQL 比较：任一侧 NULL → UNKNOWN。数字按数值比，字符串按字典序。 */
function cmpValues(op, a, b) {
  if (a === null || b === null || a === undefined || b === undefined) return TRI.UNKNOWN;
  let c;
  if (isNum(a) && isNum(b)) c = a === b ? 0 : a < b ? -1 : 1;
  else if (typeof a === 'string' && typeof b === 'string') c = a === b ? 0 : a < b ? -1 : 1;
  else if (isNum(a) && typeof b === 'string') {
    // SQL 会做隐式转换；这里按「数值优先」解释，并在文档里声明这条简化
    const nb = Number(b);
    if (Number.isNaN(nb)) return TRI.UNKNOWN;
    c = a === nb ? 0 : a < nb ? -1 : 1;
  } else if (typeof a === 'string' && isNum(b)) {
    const na = Number(a);
    if (Number.isNaN(na)) return TRI.UNKNOWN;
    c = na === b ? 0 : na < b ? -1 : 1;
  } else return TRI.UNKNOWN;

  switch (op) {
    case '=':
      return toTri(c === 0);
    case '<>':
    case '!=':
      return toTri(c !== 0);
    case '<':
      return toTri(c < 0);
    case '<=':
      return toTri(c <= 0);
    case '>':
      return toTri(c > 0);
    case '>=':
      return toTri(c >= 0);
    default:
      return TRI.UNKNOWN;
  }
}

function triNot(v) {
  if (v === TRI.UNKNOWN) return TRI.UNKNOWN;
  return v === TRI.TRUE ? TRI.FALSE : TRI.TRUE;
}

function triAnd(a, b) {
  if (a === TRI.FALSE || b === TRI.FALSE) return TRI.FALSE;
  if (a === TRI.UNKNOWN || b === TRI.UNKNOWN) return TRI.UNKNOWN;
  return TRI.TRUE;
}

function triOr(a, b) {
  if (a === TRI.TRUE || b === TRI.TRUE) return TRI.TRUE;
  if (a === TRI.UNKNOWN || b === TRI.UNKNOWN) return TRI.UNKNOWN;
  return TRI.FALSE;
}

function likeToRegExp(pattern, caseInsensitive) {
  let re = '^';
  for (const ch of pattern) {
    if (ch === '%') re += '[\\s\\S]*';
    else if (ch === '_') re += '[\\s\\S]';
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  re += '$';
  return new RegExp(re, caseInsensitive ? 'i' : '');
}

/**
 * 求值。env: { 列名(小写) → 值 }。返回 TRI.*。
 * 未提供的列按 NULL 处理 —— 这正是反例构造想要的语义（"把这一列留空会怎样"）。
 */
export function evalTri(node, env) {
  switch (node.k) {
    case 'lit':
      if (node.v === null) return TRI.UNKNOWN;
      if (typeof node.v === 'number') return node.v === 0 ? TRI.FALSE : TRI.TRUE;
      return TRI.TRUE; // 非空字符串在布尔上下文里按真处理（SQL 不这么做，但 CHECK 里少见）

    case 'col': {
      const v = env[String(node.name).toLowerCase()];
      if (v === undefined || v === null) return TRI.UNKNOWN;
      if (typeof v === 'number') return v === 0 ? TRI.FALSE : TRI.TRUE;
      return TRI.TRUE;
    }

    case 'un': {
      if (node.op === 'NOT') return triNot(evalTri(node.a, env));
      const a = evalTri(node.a, env);
      if (a === TRI.UNKNOWN) return TRI.UNKNOWN;
      return a === TRI.TRUE ? TRI.FALSE : TRI.TRUE;
    }

    case 'bin': {
      const op = node.op;
      if (op === 'AND') return triAnd(evalTri(node.a, env), evalTri(node.b, env));
      if (op === 'OR') return triOr(evalTri(node.a, env), evalTri(node.b, env));
      if (CMP_OPS.has(op)) {
        const av = rawValue(node.a, env);
        const bv = rawValue(node.b, env);
        return cmpValues(op, av, bv);
      }
      if (ARITH_OPS.has(op)) {
        const av = rawValue(node.a, env);
        const bv = rawValue(node.b, env);
        if (av === null || bv === null) return TRI.UNKNOWN;
        const na = Number(av);
        const nb = Number(bv);
        if (Number.isNaN(na) || Number.isNaN(nb)) return TRI.UNKNOWN;
        let r;
        if (op === '+') r = na + nb;
        else if (op === '-') r = na - nb;
        else if (op === '*') r = na * nb;
        else if (op === '/') r = nb === 0 ? null : na / nb;
        else r = nb === 0 ? null : na % nb;
        if (r === null) return TRI.UNKNOWN;
        return r === 0 ? TRI.FALSE : TRI.TRUE;
      }
      return TRI.UNKNOWN;
    }

    case 'isnull': {
      const v = rawValue(node.a, env);
      const isNull = v === null || v === undefined;
      return toTri(node.neg ? !isNull : isNull);
    }

    case 'istruth': {
      const t = evalTri(node.a, env);
      const want = node.want === 1 ? TRI.TRUE : TRI.FALSE;
      const hit = t === want;
      return toTri(node.neg ? !hit : hit);
    }

    case 'in': {
      const v = rawValue(node.a, env);
      if (v === null || v === undefined) return TRI.UNKNOWN;
      let sawUnknown = false;
      for (const item of node.list) {
        const iv = rawValue(item, env);
        if (iv === null || iv === undefined) {
          sawUnknown = true;
          continue;
        }
        if (cmpValues('=', v, iv) === TRI.TRUE) return toTri(!node.neg);
      }
      if (sawUnknown) return TRI.UNKNOWN;
      return toTri(node.neg);
    }

    case 'between': {
      const v = rawValue(node.a, env);
      const lo = rawValue(node.lo, env);
      const hi = rawValue(node.hi, env);
      const geLo = cmpValues('>=', v, lo);
      const leHi = cmpValues('<=', v, hi);
      const both = triAnd(geLo, leHi);
      return node.neg ? triNot(both) : both;
    }

    case 'like': {
      const v = rawValue(node.a, env);
      const p = rawValue(node.pat, env);
      if (v === null || v === undefined || p === null || p === undefined) return TRI.UNKNOWN;
      const hit = likeToRegExp(String(p), node.ci).test(String(v));
      return toTri(node.neg ? !hit : hit);
    }

    case 'call':
      return evalCall(node, env);

    default:
      return TRI.UNKNOWN;
  }
}

function evalCall(node, env) {
  const fn = node.fn;
  const args = node.args.map((a) => rawValue(a, env));

  if (fn === 'COALESCE') {
    for (const a of args) if (a !== null && a !== undefined) return truthyTri(a);
    return TRI.UNKNOWN;
  }
  if (fn === 'NULLIF') {
    if (args.length < 2) return TRI.UNKNOWN;
    if (args[0] === null || args[1] === null) return args[0] === null ? TRI.UNKNOWN : truthyTri(args[0]);
    const eq = cmpValues('=', args[0], args[1]);
    if (eq === TRI.TRUE) return TRI.UNKNOWN;
    return truthyTri(args[0]);
  }

  // 其余函数：任一参数为 NULL → UNKNOWN（SQL 标量函数的一般行为）
  if (args.some((a) => a === null || a === undefined)) return TRI.UNKNOWN;

  switch (fn) {
    case 'LOWER':
      return truthyTri(String(args[0]).toLowerCase());
    case 'UPPER':
      return truthyTri(String(args[0]).toUpperCase());
    case 'TRIM':
      return truthyTri(String(args[0]).trim());
    case 'LENGTH':
    case 'CHAR_LENGTH':
    case 'LEN':
      return truthyTri(String(args[0]).length);
    case 'ABS':
      return truthyTri(Math.abs(Number(args[0])));
    default:
      return TRI.UNKNOWN;
  }
}

function truthyTri(v) {
  if (v === null || v === undefined) return TRI.UNKNOWN;
  if (typeof v === 'number') return v === 0 ? TRI.FALSE : TRI.TRUE;
  return TRI.TRUE;
}

/** 取原始值（不是真值）。比较运算需要原始值而不是 TRUE/FALSE。 */
export function rawValue(node, env) {
  if (node.k === 'lit') return node.v;
  if (node.k === 'col') {
    const v = env[String(node.name).toLowerCase()];
    return v === undefined ? null : v;
  }
  if (node.k === 'call') {
    const fn = node.fn;
    const args = node.args.map((a) => rawValue(a, env));
    if (fn === 'COALESCE') {
      for (const a of args) if (a !== null && a !== undefined) return a;
      return null;
    }
    if (fn === 'NULLIF') {
      if (args.length < 2) return args[0] ?? null;
      if (args[0] === null || args[0] === undefined) return null;
      if (args[1] === null || args[1] === undefined) return args[0];
      return cmpValues('=', args[0], args[1]) === TRI.TRUE ? null : args[0];
    }
    if (args.some((a) => a === null || a === undefined)) return null;
    if (fn === 'LOWER') return String(args[0]).toLowerCase();
    if (fn === 'UPPER') return String(args[0]).toUpperCase();
    if (fn === 'TRIM') return String(args[0]).trim();
    if (fn === 'LENGTH' || fn === 'CHAR_LENGTH' || fn === 'LEN') return String(args[0]).length;
    if (fn === 'ABS') return Math.abs(Number(args[0]));
    return null;
  }
  if (node.k === 'un' && node.op === '-') {
    const v = rawValue(node.a, env);
    return v === null ? null : -Number(v);
  }
  if (node.k === 'bin' && ARITH_OPS.has(node.op)) {
    const a = rawValue(node.a, env);
    const b = rawValue(node.b, env);
    if (a === null || b === null) return null;
    const na = Number(a);
    const nb = Number(b);
    if (node.op === '+') return na + nb;
    if (node.op === '-') return na - nb;
    if (node.op === '*') return na * nb;
    if (node.op === '/') return nb === 0 ? null : na / nb;
    return nb === 0 ? null : na % nb;
  }
  // 布尔子表达式当原始值用：TRUE → 1, FALSE → 0, UNKNOWN → null
  const t = evalTri(node, env);
  if (t === TRI.UNKNOWN) return null;
  return t === TRI.TRUE ? 1 : 0;
}

// ---------------------------------------------------------------- 列收集

/** 表达式引用的列名（小写去重、保持首次出现顺序）。 */
export function collectColumns(node, out = [], seen = new Set()) {
  if (!node || typeof node !== 'object') return out;
  if (node.k === 'col') {
    const key = String(node.name).toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
    return out;
  }
  for (const key of ['a', 'b', 'lo', 'hi', 'pat']) {
    if (node[key]) collectColumns(node[key], out, seen);
  }
  if (Array.isArray(node.list)) for (const n of node.list) collectColumns(n, out, seen);
  if (Array.isArray(node.args)) for (const n of node.args) collectColumns(n, out, seen);
  return out;
}

// ---------------------------------------------------------------- 穷举判定

/**
 * 在有限值域上穷举，判定表达式是否「永远不为 FALSE」。
 *
 * 这是本项目最重要的判据：CHECK 只在 FALSE 时拒绝写入，
 * 所以 neverFalse === true 等价于「这条 CHECK 一条记录也挡不住」。
 *
 * 列数 > maxColumns 时退化为单列 + 全 NULL 两种组合，并置 complete=false，
 * 让调用方能把「不完整的穷举」报成证据不足，而不是报成结论。
 */
export function analyzeTruth(node, columns, opts = {}) {
  const domain = opts.domain || DEFAULT_DOMAIN;
  const maxColumns = opts.maxColumns || 4;
  const complete = columns.length <= maxColumns;

  const cols = complete ? columns : columns.slice(0, maxColumns);
  const results = { true: 0, false: 0, unknown: 0, samples: 0, complete, evaluated: cols.length };
  const falseWitnesses = [];

  const walk = (idx, env) => {
    if (idx === cols.length) {
      const t = evalTri(node, env);
      results[t]++;
      results.samples++;
      if (t === TRI.FALSE && falseWitnesses.length < 3) {
        falseWitnesses.push({ ...env });
      }
      return;
    }
    for (const v of domain) {
      env[cols[idx]] = v;
      walk(idx + 1, env);
    }
  };
  walk(0, {});

  return {
    ...results,
    neverFalse: results.false === 0,
    alwaysUnknown: results.unknown === results.samples,
    alwaysTrue: results.true === results.samples,
    falseWitnesses,
    // 不完整穷举时，结论强度降级由上层处理
    strength: complete ? 'exhaustive' : 'partial',
  };
}
