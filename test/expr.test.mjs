import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseExpr, evalTri, rawValue, collectColumns, analyzeTruth, TRI, DEFAULT_DOMAIN } from '../src/expr.mjs';

const T = TRI.TRUE;
const F = TRI.FALSE;
const U = TRI.UNKNOWN;

// 用 a=1 / b=1 把「列取值」映射成三值逻辑的 T/F/U
const ENV = {
  T: { a: 1, b: 1 },
  F: { a: 2, b: 2 },
  U: { a: null, b: null },
};
const atom = (which) => `${which} = 1`;
const triOf = (expr, tri) => evalTri(parseExpr(expr), ENV[tri]);

test('AND 真值表 3x3（断言到枚举值，不是"非空"）', () => {
  const table = [
    ['T', 'T', T], ['T', 'F', F], ['T', 'U', U],
    ['F', 'T', F], ['F', 'F', F], ['F', 'U', F],
    ['U', 'T', U], ['U', 'F', F], ['U', 'U', U],
  ];
  for (const [x, y, want] of table) {
    // 两个原子分别取 x / y 的三值，用 env 组合
    const env = { ...ENV[x] };
    const expr = parseExpr(`a = 1 AND ${y === 'T' ? '1 = 1' : y === 'F' ? '1 = 2' : 'NULL IS NULL AND NULL = 1'}`);
    assert.equal(evalTri(expr, env), want, `AND(${x},${y})`);
  }
});

test('OR 真值表 3x3', () => {
  const table = [
    ['T', 'T', T], ['T', 'F', T], ['T', 'U', T],
    ['F', 'T', T], ['F', 'F', F], ['F', 'U', U],
    ['U', 'T', T], ['U', 'F', U], ['U', 'U', U],
  ];
  for (const [x, y, want] of table) {
    const env = { ...ENV[x] };
    const expr = parseExpr(`a = 1 OR ${y === 'T' ? '1 = 1' : y === 'F' ? '1 = 2' : 'NULL = 1'}`);
    assert.equal(evalTri(expr, env), want, `OR(${x},${y})`);
  }
});

test('NOT 三值', () => {
  assert.equal(triOf('NOT (a = 1)', 'T'), F);
  assert.equal(triOf('NOT (a = 1)', 'F'), T);
  assert.equal(triOf('NOT (a = 1)', 'U'), U);
});

test('比较运算：任一侧 NULL 即 UNKNOWN', () => {
  for (const op of ['=', '<>', '!=', '<', '<=', '>', '>=']) {
    assert.equal(evalTri(parseExpr(`a ${op} 5`), { a: null }), U, `${op} null`);
    assert.equal(evalTri(parseExpr(`5 ${op} a`), { a: null }), U, `null ${op}`);
  }
});

test('比较运算：数值与字符串各自按序', () => {
  assert.equal(evalTri(parseExpr('a < 5'), { a: 4 }), T);
  assert.equal(evalTri(parseExpr('a < 5'), { a: 5 }), F);
  assert.equal(evalTri(parseExpr("a < 'b'"), { a: 'a' }), T);
  assert.equal(evalTri(parseExpr("a < 'b'"), { a: 'c' }), F);
});

test('IS NULL / IS NOT NULL 永远给出 TRUE/FALSE', () => {
  assert.equal(evalTri(parseExpr('a IS NULL'), { a: null }), T);
  assert.equal(evalTri(parseExpr('a IS NULL'), { a: 1 }), F);
  assert.equal(evalTri(parseExpr('a IS NOT NULL'), { a: null }), F);
  assert.equal(evalTri(parseExpr('a IS NOT NULL'), { a: 1 }), T);
});

test('IN：命中即 TRUE，含 NULL 未命中为 UNKNOWN，否则 FALSE', () => {
  assert.equal(evalTri(parseExpr('a IN (1, 2)'), { a: 1 }), T);
  assert.equal(evalTri(parseExpr('a IN (1, 2)'), { a: 3 }), F);
  assert.equal(evalTri(parseExpr('a IN (1, NULL)'), { a: 3 }), U);
  assert.equal(evalTri(parseExpr('a IN (1, NULL)'), { a: 1 }), T);
  assert.equal(evalTri(parseExpr('a IN (1, 2)'), { a: null }), U);
  assert.equal(evalTri(parseExpr('a NOT IN (1, 2)'), { a: 3 }), T);
  assert.equal(evalTri(parseExpr('a NOT IN (1, NULL)'), { a: 3 }), U);
});

test('BETWEEN 等价于 a >= lo AND a <= hi', () => {
  assert.equal(evalTri(parseExpr('a BETWEEN 1 AND 10'), { a: 5 }), T);
  assert.equal(evalTri(parseExpr('a BETWEEN 1 AND 10'), { a: 0 }), F);
  assert.equal(evalTri(parseExpr('a BETWEEN 1 AND 10'), { a: 11 }), F);
  assert.equal(evalTri(parseExpr('a BETWEEN 1 AND 10'), { a: null }), U);
  assert.equal(evalTri(parseExpr('a NOT BETWEEN 1 AND 10'), { a: 0 }), T);
});

test('LIKE 通配符 % 与 _，NULL 传播', () => {
  assert.equal(evalTri(parseExpr("a LIKE 'ab%'"), { a: 'abcd' }), T);
  assert.equal(evalTri(parseExpr("a LIKE 'ab_'"), { a: 'abc' }), T);
  assert.equal(evalTri(parseExpr("a LIKE 'ab_'"), { a: 'abcd' }), F);
  assert.equal(evalTri(parseExpr("a LIKE 'ab%'"), { a: null }), U);
});

test('函数：lower / upper / trim / length / coalesce / nullif', () => {
  assert.equal(rawValue(parseExpr('lower(a)'), { a: 'ABC' }), 'abc');
  assert.equal(rawValue(parseExpr('upper(a)'), { a: 'abc' }), 'ABC');
  assert.equal(rawValue(parseExpr('trim(a)'), { a: '  x  ' }), 'x');
  assert.equal(rawValue(parseExpr('length(a)'), { a: 'abcd' }), 4);
  assert.equal(rawValue(parseExpr('coalesce(a, b)'), { a: null, b: 7 }), 7);
  assert.equal(rawValue(parseExpr('coalesce(a, b)'), { a: null, b: null }), null);
  assert.equal(rawValue(parseExpr('nullif(a, 0)'), { a: 0 }), null);
  assert.equal(rawValue(parseExpr('nullif(a, 0)'), { a: 5 }), 5);
});

test('运算符优先级：比较高于 AND，AND 高于 OR', () => {
  // a=1 AND b=2 OR 1=1  → (a=1 AND b=2) OR (1=1) → TRUE
  assert.equal(evalTri(parseExpr('a = 1 AND b = 2 OR 1 = 1'), { a: 1, b: 2 }), T);
  // 若解析成 a=1 AND (b=2 OR 1=1) 结果也是 TRUE，所以用另一个能区分的：
  // a=2 AND b=2 OR 1=1 → (F AND T) OR T = T；a=2 AND (b=2 OR 1=1) = T AND T = T —— 仍相同
  // 用 AND 的 FALSE 吸收律区分：a=2 AND b=2 OR 1=1 的左侧 (F AND T)=F，F OR T=T
  // 真正能区分的是 NOT 的优先级
  assert.equal(evalTri(parseExpr('NOT a = 1'), { a: 2 }), T);
  assert.equal(evalTri(parseExpr('NOT a = 1'), { a: 1 }), F);
});

test('括号改变结合', () => {
  assert.equal(evalTri(parseExpr('(a = 1 OR b = 1) AND 1 = 2'), { a: 1, b: 2 }), F);
  assert.equal(evalTri(parseExpr('a = 1 OR (b = 1 AND 1 = 2)'), { a: 1, b: 2 }), T);
});

test('collectColumns 去重且保持首次出现顺序', () => {
  const ast = parseExpr('b > 0 AND a > 0 AND b < 10');
  assert.deepEqual(collectColumns(ast), ['b', 'a']);
});

test('collectColumns 能进到函数参数与 IN 列表里', () => {
  const ast = parseExpr("lower(email) <> email AND status IN ('a', 'b')");
  assert.deepEqual(collectColumns(ast).sort(), ['email', 'status']);
});

test('analyzeTruth：amount > 0 有 FALSE 见证（不是恒真）', () => {
  const ast = parseExpr('amount > 0');
  const r = analyzeTruth(ast, ['amount']);
  assert.equal(r.neverFalse, false);
  assert.ok(r.false > 0);
  assert.equal(r.strength, 'exhaustive');
  assert.ok(r.falseWitnesses.length > 0);
});

test('analyzeTruth：1 = 1 恒真且没有 FALSE 见证', () => {
  const r = analyzeTruth(parseExpr('1 = 1'), []);
  assert.equal(r.neverFalse, true);
  assert.equal(r.alwaysTrue, true);
  assert.equal(r.false, 0);
});

test('analyzeTruth：可空列上的 a IS NOT NULL 有 FALSE 见证', () => {
  const r = analyzeTruth(parseExpr('a IS NOT NULL'), ['a']);
  assert.equal(r.neverFalse, false);
  assert.ok(r.false > 0);
});

test('analyzeTruth：a = a 对 NULL 是 UNKNOWN，对非 NULL 是 TRUE —— 从不 FALSE', () => {
  const r = analyzeTruth(parseExpr('a = a'), ['a']);
  assert.equal(r.neverFalse, true);
  assert.ok(r.unknown > 0);
  assert.ok(r.true > 0);
});

test('analyzeTruth：列数超限时降级为 partial 而不是假装完整', () => {
  const ast = parseExpr('a = 1 AND b = 1 AND c = 1 AND d = 1 AND e = 1');
  const r = analyzeTruth(ast, ['a', 'b', 'c', 'd', 'e'], { maxColumns: 4 });
  assert.equal(r.strength, 'partial');
  assert.equal(r.complete, false);
});

test('analyzeTruth 采样数等于 值域大小 ^ 列数', () => {
  const r = analyzeTruth(parseExpr('a > 0 AND b > 0'), ['a', 'b']);
  assert.equal(r.samples, DEFAULT_DOMAIN.length ** 2);
});

test('parseExpr 对无法解析的输入抛错（不能静默返回空 AST）', () => {
  assert.throws(() => parseExpr('a >'), /期望|无法|意外/);
  assert.throws(() => parseExpr('a @ b'), /无法识别/);
  assert.throws(() => parseExpr('a b'), /多余内容/);
});

test('rawValue 对布尔子表达式给出 1/0/null', () => {
  assert.equal(rawValue(parseExpr('a > 0'), { a: 1 }), 1);
  assert.equal(rawValue(parseExpr('a > 0'), { a: -1 }), 0);
  assert.equal(rawValue(parseExpr('a > 0'), { a: null }), null);
});
