// lexer.mjs — SQL 词法器。纯叶子模块：零内部 import。
//
// 只做「把文本切成语义无损的 token」这一件事。解析、语义判定都在上层。
// 注释用等长空格替换而不是删除：偏移量保持不变，报错行号才能对得上原文。

export const TOK = Object.freeze({
  IDENT: 'ident',
  STRING: 'string',
  NUMBER: 'number',
  PUNCT: 'punct',
  EOF: 'eof',
});

const PUNCT3 = ['<>='];
const PUNCT2 = ['<=', '>=', '<>', '!=', '||', '::', '->', '=>'];
const PUNCT1 = '(),;.=<>+-*/%[]{}:&|^~!?';

function isDigit(c) {
  return c >= '0' && c <= '9';
}
function isIdentStart(c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '$';
}
function isIdentPart(c) {
  return isIdentStart(c) || isDigit(c);
}

/**
 * 把注释替换成等长空格（换行保留），使后续 token 的 start/end 与原文一一对应。
 * 字符串字面量里的 `--` 不是注释，所以必须先扫一遍字符串。
 */
export function stripComments(sql) {
  const out = sql.split('');
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      i++;
      while (i < n) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (c === '-' && sql[i + 1] === '-') {
      while (i < n && sql[i] !== '\n') {
        out[i] = ' ';
        i++;
      }
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2);
      const end = close === -1 ? n : close + 2;
      for (let k = i; k < end; k++) {
        if (sql[k] !== '\n') out[k] = ' ';
      }
      i = end;
      continue;
    }
    i++;
  }
  return out.join('');
}

/**
 * 切 token。quoted 标识符的 value 已去掉引号并还原转义（`""` → `"`）。
 */
export function tokenize(sql) {
  const src = stripComments(sql);
  const n = src.length;
  const tokens = [];
  let i = 0;

  while (i < n) {
    const c = src[i];

    if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f' || c === '\v') {
      i++;
      continue;
    }

    // 字符串字面量
    if (c === "'") {
      const start = i;
      i++;
      let value = '';
      while (i < n) {
        if (src[i] === "'") {
          if (src[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        value += src[i];
        i++;
      }
      tokens.push({ type: TOK.STRING, value, upper: value.toUpperCase(), start, end: i, quoted: false });
      continue;
    }

    // 引号标识符：双引号 / 反引号 / 方括号
    if (c === '"' || c === '`' || c === '[') {
      const close = c === '[' ? ']' : c;
      const start = i;
      i++;
      let value = '';
      while (i < n) {
        if (src[i] === close) {
          if (c !== '[' && src[i + 1] === close) {
            value += close;
            i += 2;
            continue;
          }
          i++;
          break;
        }
        value += src[i];
        i++;
      }
      tokens.push({ type: TOK.IDENT, value, upper: value.toUpperCase(), start, end: i, quoted: true });
      continue;
    }

    // 数字
    if (isDigit(c) || (c === '.' && isDigit(src[i + 1]))) {
      const start = i;
      while (i < n && isDigit(src[i])) i++;
      if (src[i] === '.') {
        i++;
        while (i < n && isDigit(src[i])) i++;
      }
      if (src[i] === 'e' || src[i] === 'E') {
        const save = i;
        i++;
        if (src[i] === '+' || src[i] === '-') i++;
        if (isDigit(src[i])) {
          while (i < n && isDigit(src[i])) i++;
        } else {
          i = save;
        }
      }
      const raw = src.slice(start, i);
      tokens.push({ type: TOK.NUMBER, value: raw, upper: raw, start, end: i, quoted: false });
      continue;
    }

    // 标识符 / 关键字
    if (isIdentStart(c)) {
      const start = i;
      while (i < n && isIdentPart(src[i])) i++;
      const value = src.slice(start, i);
      tokens.push({ type: TOK.IDENT, value, upper: value.toUpperCase(), start, end: i, quoted: false });
      continue;
    }

    // 标点 / 运算符
    const three = src.slice(i, i + 3);
    if (PUNCT3.includes(three)) {
      tokens.push({ type: TOK.PUNCT, value: three, upper: three, start: i, end: i + 3, quoted: false });
      i += 3;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (PUNCT2.includes(two)) {
      tokens.push({ type: TOK.PUNCT, value: two, upper: two, start: i, end: i + 2, quoted: false });
      i += 2;
      continue;
    }
    if (PUNCT1.includes(c)) {
      tokens.push({ type: TOK.PUNCT, value: c, upper: c, start: i, end: i + 1, quoted: false });
      i++;
      continue;
    }

    // 不认识的字符：跳过但记录，让上层能报「无法识别的输入」而不是静默通过
    tokens.push({ type: TOK.PUNCT, value: c, upper: c, start: i, end: i + 1, quoted: false, unknown: true });
    i++;
  }

  tokens.push({ type: TOK.EOF, value: '', upper: '', start: n, end: n, quoted: false });
  return tokens;
}

/** 行号（1 基）与列号（1 基）——报错要能指回原文。 */
export function lineCol(sql, offset) {
  let line = 1;
  let col = 1;
  for (let i = 0; i < offset && i < sql.length; i++) {
    if (sql[i] === '\n') {
      line++;
      col = 1;
    } else {
      col++;
    }
  }
  return { line, col };
}
