// verify.mjs — 真库裁决：在内存 SQLite 里跑反例，看约束到底挡没挡住。
//
// 这一层的存在理由：静态分析给的是「候选缺陷」，而候选可能是错的。
// 让真数据库来证伪自己 —— 反例被拦住，就撤销这条发现（refuted），
// 而不是硬着头皮报出去。误报比漏报更致命（家族铁律 19）。
//
// 错误必须分类：`UNIQUE constraint failed` 才算"约束生效"；
// `NOT NULL constraint failed` 或 `no such table` 说明反例自己没构造对，
// 那是 inconclusive（证据无效），不能算 confirmed，也不能算 refuted。

/**
 * 能力探针：不静态 import node:sqlite，避免老版本 Node 直接崩在 import 阶段。
 * 缺失时返回 null，由上层把结论降级成「证据不可用」（退出码 3）。
 */
export function loadSqlite() {
  try {
    const mod = process.getBuiltinModule && process.getBuiltinModule('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') return mod;
  } catch {
    /* 落到下面 */
  }
  return null;
}

export function sqliteAvailable() {
  return loadSqlite() !== null;
}

export function classifySqliteError(message) {
  const m = String(message || '');
  if (/UNIQUE constraint failed/i.test(m)) return 'unique';
  if (/CHECK constraint failed/i.test(m)) return 'check';
  if (/NOT NULL constraint failed/i.test(m)) return 'notnull';
  if (/FOREIGN KEY constraint failed/i.test(m)) return 'foreign-key';
  if (/no such table/i.test(m)) return 'no-such-table';
  if (/no such column/i.test(m)) return 'no-such-column';
  if (/syntax error|near "/i.test(m)) return 'syntax';
  if (/already exists/i.test(m)) return 'already-exists';
  return 'other';
}

const CONSTRAINT_ERRORS = new Set(['unique', 'check', 'foreign-key']);

/**
 * 建表后的自检：真库里「唯一索引」的条数必须与模型里的唯一约束条数一致。
 *
 * 为什么必须有这一层：序列化器漏掉一条约束时，DDL 依然建表成功 ——
 * 没有报错、没有异常，只是反例从此跑在一张**比用户真实 schema 更宽松**的表上，
 * 于是「约束没挡住」的结论全部成立，而实际那条约束在真库里好好的。
 * 这是本工具唯一能自我毁灭的失效模式：裁决者与被裁决对象不是同一个东西。
 * 对不上就判证据无效（inconclusive），绝不给出 confirmed。
 */
function checkConstraintParity(db, tableName, expected) {
  let actual;
  try {
    const rows = db.prepare(`PRAGMA index_list(${quoteIdent(tableName)})`).all();
    // origin='pk' 是主键自动索引，不属于 table.uniques；'u' 是 UNIQUE 约束，'c' 是 CREATE INDEX。
    actual = rows.filter((r) => r.unique && r.origin !== 'pk').length;
  } catch (e) {
    return { ok: false, expected, actual: null, message: `无法读取真实 schema：${e.message}` };
  }
  if (actual !== expected) {
    return {
      ok: false,
      expected,
      actual,
      message:
        `序列化器与解析器不一致：模型里有 ${expected} 个唯一约束，` +
        `真库建出来只有 ${actual} 个 —— 反例跑在错误的 schema 上，结论不可用`,
    };
  }
  return { ok: true, expected, actual, message: '' };
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/**
 * 执行一条反例。
 * 返回 { status, observed, errorClass, message, failedAt }
 *   status: 'confirmed'（缺陷坐实）/ 'refuted'（静态误报）/ 'inconclusive'（反例自身有问题）/ 'unavailable'
 */
export function runCounterexample(ce, opts = {}) {
  // 用 hasOwnProperty 区分「没传」与「显式传 null」：
  // 显式传 null 是「模拟本机没有 node:sqlite」，不能被 || 回退掉。
  const sqlite = Object.prototype.hasOwnProperty.call(opts, 'sqlite') ? opts.sqlite : loadSqlite();
  if (!sqlite) {
    return {
      status: 'unavailable',
      observed: 'none',
      errorClass: null,
      message: '当前 Node 运行时没有 node:sqlite（需要 >= 22.13），无法做真库裁决',
      failedAt: null,
    };
  }
  if (!ce) {
    return { status: 'inconclusive', observed: 'none', errorClass: null, message: '反例不可构造', failedAt: null };
  }
  // 只有**显式** feasible:false 才算不可构造。缺省视为可执行 ——
  // 手写的反例对象（测试、外部调用）不会带这个字段。
  if (ce.feasible === false) {
    return { status: 'inconclusive', observed: 'none', errorClass: null, message: '反例不可构造', failedAt: null };
  }

  let db;
  try {
    db = new sqlite.DatabaseSync(':memory:');
  } catch (e) {
    return { status: 'unavailable', observed: 'none', errorClass: null, message: `无法打开内存库：${e.message}`, failedAt: null };
  }

  try {
    // 1) 建表 + 建索引
    for (const stmt of ce.ddl) {
      try {
        db.exec(stmt);
      } catch (e) {
        return {
          status: 'inconclusive',
          observed: 'error',
          errorClass: classifySqliteError(e.message),
          message: `建表失败（序列化器与解析器不一致）：${e.message}`,
          failedAt: 'ddl',
        };
      }
    }

    // 1.5) schema 自检：真库建出来的约束必须和模型一致，否则后面的裁决毫无意义。
    // 手写反例对象没有 uniqueCount，跳过（那些是测试用的最小对象）。
    if (typeof ce.uniqueCount === 'number' && ce.table) {
      const parity = checkConstraintParity(db, ce.table, ce.uniqueCount);
      if (!parity.ok) {
        return {
          status: 'inconclusive',
          observed: 'error',
          errorClass: null,
          message: parity.message,
          failedAt: 'parity',
        };
      }
    }

    // 2) 依次执行反例语句
    let rejectedAt = null;
    let rejectedError = null;
    for (let i = 0; i < ce.statements.length; i++) {
      const stmt = ce.statements[i];
      if (/^\s*--/.test(stmt)) continue; // 注释行
      try {
        db.exec(stmt);
      } catch (e) {
        rejectedAt = i;
        rejectedError = e.message;
        break;
      }
    }

    const errorClass = rejectedAt === null ? null : classifySqliteError(rejectedError);

    // 3) 判定
    if (ce.expect === 'reject') {
      if (rejectedAt === null) {
        return {
          status: 'confirmed',
          observed: 'accepted',
          errorClass: null,
          message: `期望被拒，实际全部写入成功 —— 约束没有生效`,
          failedAt: null,
        };
      }
      if (CONSTRAINT_ERRORS.has(errorClass)) {
        return {
          status: 'refuted',
          observed: 'rejected',
          errorClass,
          message: `期望被拒，确实被 ${errorClass} 约束拦住 —— 静态判定误报，已撤销`,
          failedAt: rejectedAt,
        };
      }
      return {
        status: 'inconclusive',
        observed: 'error',
        errorClass,
        message: `被非目标约束拦住（${errorClass}）：${rejectedError}`,
        failedAt: rejectedAt,
      };
    }

    // expect === 'accept'：反例表达的是「业务上应当允许这样写」。
    // 全成功 = 数据库没挡 = 这条候选不成立，必须**撤销**（refuted）。
    // 曾经这里返回 confirmed，导致 accept 类候选永远无法被撤销 ——
    // 一台只产 confirmed 的机器，等于误报永不回收，比漏报更致命。
    if (rejectedAt === null) {
      return {
        status: 'refuted',
        observed: 'accepted',
        errorClass: null,
        message: `期望通过，实际也通过了 —— 约束没有过紧，静态判定误报，已撤销`,
        failedAt: null,
      };
    }
    if (CONSTRAINT_ERRORS.has(errorClass)) {
      return {
        status: 'confirmed',
        observed: 'rejected',
        errorClass,
        message: `期望通过，却被 ${errorClass} 约束拒绝 —— 约束过紧`,
        failedAt: rejectedAt,
      };
    }
    return {
      status: 'inconclusive',
      observed: 'error',
      errorClass,
      message: `被非目标约束拦住（${errorClass}）：${rejectedError}`,
      failedAt: rejectedAt,
    };
  } finally {
    try {
      db.close();
    } catch {
      /* 内存库关闭失败不影响结论 */
    }
  }
}

/** 批量执行。返回与输入同序的结果数组。 */
export function runAll(counterexamples, opts = {}) {
  const sqlite = Object.prototype.hasOwnProperty.call(opts, 'sqlite') ? opts.sqlite : loadSqlite();
  return counterexamples.map((ce) => runCounterexample(ce, { sqlite }));
}
