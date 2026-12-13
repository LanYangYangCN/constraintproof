import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokenize, stripComments, lineCol, TOK } from '../src/lexer.mjs';

test('stripComments 保留偏移：注释被替换成等长空格', () => {
  const sql = 'SELECT 1 -- 注释\nFROM t';
  const out = stripComments(sql);
  assert.equal(out.length, sql.length);
  assert.equal(out.indexOf('注释'), -1);
  assert.equal(out.indexOf('\n'), sql.indexOf('\n'));
});

test('stripComments 不把字符串里的 -- 当注释', () => {
  const sql = `SELECT '-- not a comment' AS x`;
  const out = stripComments(sql);
  assert.equal(out, sql);
});

test('stripComments 不把字符串里的 /* 当块注释', () => {
  const sql = `SELECT '/* nope */' AS x`;
  assert.equal(stripComments(sql), sql);
});

test('stripComments 处理未闭合的块注释（吃到结尾）', () => {
  const sql = 'SELECT 1 /* unterminated';
  const out = stripComments(sql);
  assert.equal(out.length, sql.length);
  assert.equal(out.trim(), 'SELECT 1');
});

test('tokenize 基本 token 与偏移', () => {
  const toks = tokenize('CREATE TABLE t (a INT)');
  assert.equal(toks[0].type, TOK.IDENT);
  assert.equal(toks[0].upper, 'CREATE');
  assert.equal(toks[0].start, 0);
  assert.equal(toks[1].upper, 'TABLE');
  assert.equal(toks[2].value, 't');
  assert.equal(toks.at(-1).type, TOK.EOF);
});

test('tokenize 字符串转义：两个单引号是一个', () => {
  const toks = tokenize(`SELECT 'it''s'`);
  const s = toks.find((t) => t.type === TOK.STRING);
  assert.equal(s.value, "it's");
});

test('tokenize 引号标识符三种形态', () => {
  const a = tokenize('"weird name"').find((t) => t.type === TOK.IDENT);
  assert.equal(a.value, 'weird name');
  assert.equal(a.quoted, true);
  const b = tokenize('`back tick`').find((t) => t.type === TOK.IDENT);
  assert.equal(b.value, 'back tick');
  const c = tokenize('[bracket]').find((t) => t.type === TOK.IDENT);
  assert.equal(c.value, 'bracket');
});

test('tokenize 双引号转义', () => {
  const t = tokenize('"a""b"').find((x) => x.type === TOK.IDENT);
  assert.equal(t.value, 'a"b');
});

test('tokenize 数字（整数 / 小数 / 科学计数）', () => {
  const toks = tokenize('1 2.5 1e3 1.5E-2');
  const nums = toks.filter((t) => t.type === TOK.NUMBER).map((t) => t.value);
  assert.deepEqual(nums, ['1', '2.5', '1e3', '1.5E-2']);
});

test('tokenize 多字符运算符优先于单字符', () => {
  const toks = tokenize('a <= b <> c != d :: e');
  const ops = toks.filter((t) => t.type === TOK.PUNCT).map((t) => t.value);
  assert.ok(ops.includes('<='));
  assert.ok(ops.includes('<>'));
  assert.ok(ops.includes('!='));
  assert.ok(ops.includes('::'));
});

test('tokenize 不认识的字符被标记 unknown 而不是静默丢弃', () => {
  const toks = tokenize('SELECT \u0001 FROM t');
  const bad = toks.filter((t) => t.unknown);
  assert.equal(bad.length, 1);
});

test('lineCol 1 基行列', () => {
  const sql = 'a\nbc';
  assert.deepEqual(lineCol(sql, 0), { line: 1, col: 1 });
  assert.deepEqual(lineCol(sql, 2), { line: 2, col: 1 });
  assert.deepEqual(lineCol(sql, 3), { line: 2, col: 2 });
});
