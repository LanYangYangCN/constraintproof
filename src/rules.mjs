// rules.mjs — 规则表。纯叶子模块：零内部 import（对账脚本靠解析本文件取规则码）。
//
// 每条规则都必须能回答三个问题：
//   1. 为什么这是**必然**缺陷，而不是"可能不太好"？
//   2. 能不能构造一条最小反例 SQL，在真库里跑出「约束没挡住」？
//   3. 修法是什么？
// 答不上第 2 条的规则一律降级成 info，并在报告里标 unverified。

export const LAYERS = Object.freeze({
  SOFT_DELETE: 'soft-delete',
  NULLABILITY: 'nullability',
  CHECK: 'check',
  NORMALIZATION: 'normalization',
  FOREIGN_KEY: 'foreign-key',
  COVERAGE: 'coverage',
});

export const SEVERITIES = Object.freeze({
  CRITICAL: 'critical',
  ERROR: 'error',
  WARNING: 'warning',
  INFO: 'info',
});

export const SEVERITY_ORDER = Object.freeze({ critical: 0, error: 1, warning: 2, info: 3 });

export const RULES = Object.freeze([
  {
    code: 'CP001',
    layer: LAYERS.SOFT_DELETE,
    severity: SEVERITIES.ERROR,
    title: '软删除表的唯一索引被死行永久占键',
    why:
      '表有软删除列，唯一索引既不含该列也不是部分索引。软删除只写 deleted_at，行仍在表里，' +
      '因此死行与活行在索引列上完全相同 —— 同一个业务键再也插不进来。',
    fix:
      '改成部分唯一索引：CREATE UNIQUE INDEX ... ON t (cols) WHERE deleted_at IS NULL。' +
      '布尔标志表用 WHERE is_deleted = 0。',
    reference: 'PostgreSQL 部分索引 / SQLite partial index；MySQL 8 无部分索引，需用生成列投影',
    verifiable: true,
  },
  {
    code: 'CP002',
    layer: LAYERS.SOFT_DELETE,
    severity: SEVERITIES.CRITICAL,
    title: '把时间戳型软删除列放进唯一索引，反而让活行唯一性彻底失效',
    why:
      '活行的 deleted_at 恒为 NULL，而 SQL 三值逻辑里 NULL 不等于 NULL。' +
      '于是 (email, deleted_at) 这个索引对「两个活行同 email」完全不设防 —— ' +
      '看起来"考虑了软删除"，实际把唯一约束换成了装饰品。',
    fix:
      '不要用「键 + 软删除列」的复合唯一索引。用部分唯一索引 WHERE deleted_at IS NULL，' +
      '或 MySQL 下用生成列把死行投影成 NULL 再建唯一索引。',
    reference: 'SQL:1999 三值逻辑；唯一约束对 NULL 的语义（多行 NULL 互不冲突）',
    verifiable: true,
  },
  {
    code: 'CP003',
    layer: LAYERS.SOFT_DELETE,
    severity: SEVERITIES.ERROR,
    title: '部分唯一索引的谓词没有圈住活行',
    why:
      '部分索引只有在谓词为 TRUE 的行才进索引。谓词写成 deleted_at IS NOT NULL、' +
      '或者引用了错误的列（status <> \'deleted\' 而实际软删除列是 deleted_at），' +
      '索引要么为空（约束不存在），要么把死行也收进来（死键仍占位）。',
    fix: '谓词必须与软删除列的真实语义一致：时间戳列用 IS NULL，标志列用 = 0。',
    reference: 'SQLite / PostgreSQL partial index predicate semantics',
    verifiable: true,
  },
  {
    code: 'CP004',
    layer: LAYERS.SOFT_DELETE,
    severity: SEVERITIES.WARNING,
    title: '标志型软删除列进入唯一索引：同键二次删除会撞键',
    why:
      'is_deleted 为 0/1 时活行之间仍然唯一（0 等于 0），但两次软删除同一键会得到两行 ' +
      '(key, 1) —— 第二次删除直接报唯一冲突。删除接口因此变成"只能删一次"。',
    fix: '改用部分唯一索引 WHERE is_deleted = 0；或把软删除列换成时间戳并用 NULL 表示存活。',
    reference: '唯一约束在布尔列上的取值只有 0/1 两档',
    verifiable: true,
  },
  {
    code: 'CP005',
    layer: LAYERS.SOFT_DELETE,
    severity: SEVERITIES.INFO,
    title: '软删除表没有任何唯一索引',
    why:
      '除主键外没有唯一约束，应用层若依赖"先查后插"去重，在并发下必然出现重复行。' +
      '这条是提示而非缺陷：有些表（日志、事件）本来就不该有业务唯一键。',
    fix: '确认业务上是否存在天然唯一键；有则加部分唯一索引，无则显式在文档里记下这个决定。',
    reference: '—',
    verifiable: false,
  },
  {
    code: 'CP010',
    layer: LAYERS.NULLABILITY,
    severity: SEVERITIES.WARNING,
    title: '唯一索引包含可空列，NULL 行逃逸',
    why:
      'SQL 标准规定 NULL 不等于 NULL，因此唯一索引里出现 NULL 的行彼此不冲突。' +
      '单列可空时，任意多行 NULL 都能插入；复合索引里任一列为 NULL 时同样逃逸。',
    fix: '要么把该列改成 NOT NULL（配合默认值），要么用部分索引 WHERE col IS NOT NULL 显式限定范围。',
    reference: 'SQL:1999 UNIQUE 约束与 NULL 的交互（实现一致：PG / MySQL / SQLite / SQL Server 均允许多 NULL）',
    verifiable: true,
  },
  {
    code: 'CP011',
    layer: LAYERS.NULLABILITY,
    severity: SEVERITIES.ERROR,
    title: '唯一索引的所有列都可空，约束近乎不存在',
    why:
      '每一列都可能为 NULL，只要插入时全部留空，任意多行都能通过。' +
      '这类索引在统计上"存在"，在数据上"不约束"。',
    fix: '至少给一个业务键列加 NOT NULL；否则这个唯一索引应当删除（它只带来写放大）。',
    reference: '同上',
    verifiable: true,
  },
  {
    code: 'CP012',
    layer: LAYERS.NULLABILITY,
    severity: SEVERITIES.WARNING,
    title: '唯一表达式索引对 NULL 不安全',
    why:
      'lower(email) 这类表达式在 email 为 NULL 时求值为 NULL，索引项也是 NULL，' +
      '于是多行 NULL 互不冲突 —— 表达式索引把 CP010 的问题原样继承了下来。',
    fix: '表达式索引配合 NOT NULL 列，或写成 WHERE email IS NOT NULL 的部分索引。',
    reference: '表达式索引的索引项即表达式求值结果',
    verifiable: true,
  },
  {
    code: 'CP020',
    layer: LAYERS.CHECK,
    severity: SEVERITIES.WARNING,
    title: 'CHECK 引用的列可空，整行为空时约束不生效',
    why:
      'CHECK 只在求值为 FALSE 时拒绝写入；任一操作数为 NULL 时比较结果是 UNKNOWN，' +
      '而 UNKNOWN 不是 FALSE，所以 NULL 行照样插入。',
    fix: '给列加 NOT NULL，或在 CHECK 里显式写 col IS NOT NULL AND col > 0。',
    reference: 'SQL:1999 CHECK 约束语义（仅 FALSE 拒绝）',
    verifiable: true,
  },
  {
    code: 'CP021',
    layer: LAYERS.CHECK,
    severity: SEVERITIES.ERROR,
    title: 'CHECK 在值域穷举下从不为 FALSE，等于没有约束',
    why:
      '恒真表达式（1=1）、只引用可空列且无 IS NOT NULL 保护的表达式，' +
      '在整个采样值域内都得不到 FALSE，因此一条记录也挡不住。',
    fix: '删掉装饰性 CHECK，或补上真正想约束的条件（含 NULL 处理）。',
    reference: '本项目对每列取 {NULL} ∪ 代表性非 NULL 值做笛卡尔积穷举，见 ARCHITECTURE §4',
    verifiable: true,
  },
  {
    code: 'CP022',
    layer: LAYERS.CHECK,
    severity: SEVERITIES.INFO,
    title: 'CHECK 表达式无法解析，未审计',
    why:
      '解析失败的约束既不能证明有效也不能证明失效。把它报成"通过"是最危险的静默失败，' +
      '所以单列一条 info，并在报告的覆盖率里扣掉。',
    fix: '把该 CHECK 简化为本项目支持的三值逻辑子集，或人工复核。',
    reference: '—',
    verifiable: false,
  },
  {
    code: 'CP030',
    layer: LAYERS.NORMALIZATION,
    severity: SEVERITIES.INFO,
    title: '文本列唯一索引区分大小写',
    why:
      'Foo@x.com 与 foo@x.com 在区分大小写的排序规则下是两个不同的键。' +
      '是否需要归一化取决于业务（用户名可能确实区分大小写，邮箱不区分）。' +
      '同理，VARCHAR 上 \'abc\' 与 \'abc \' 也是两个键 —— 用户从表格粘贴时最容易带上尾随空格。' +
      '这一条无法从 DDL 判断应用层有没有 trim，所以只报 info，不阻断。',
    fix:
      '邮箱/域名类用 lower() 表达式索引或 citext 类型；写入路径统一 trim；' +
      '确需区分大小写则在文档里写明这个决定。',
    reference: '排序规则（collation）决定比较语义；CHAR 与 VARCHAR 的尾空格处理不同',
    verifiable: true,
  },
  {
    code: 'CP040',
    layer: LAYERS.FOREIGN_KEY,
    severity: SEVERITIES.INFO,
    title: '父表软删除 + 子表 ON DELETE CASCADE，级联永不触发',
    why:
      '软删除只 UPDATE 父行，不 DELETE，因此数据库的 ON DELETE CASCADE 永远不会执行。' +
      '子行不会跟着"删除"，需要应用层自己处理。',
    fix: '在应用层做级联软删除，或改用触发器；把这条写进数据模型文档，别指望外键。',
    reference: 'ON DELETE CASCADE 只响应 DELETE 语句',
    verifiable: false,
  },
  {
    code: 'CP041',
    layer: LAYERS.FOREIGN_KEY,
    severity: SEVERITIES.WARNING,
    title: '外键指向可软删除的父表，子行可指向已删除的父行',
    why:
      '外键只保证父行存在，不保证父行"活着"。父行软删除后，子行仍然合法地指向它，' +
      '查询时若只过滤子表就会读到孤儿语义。',
    fix: '查询统一 JOIN 父表并过滤父表的软删除谓词；或用视图把"活行"封装起来。',
    reference: '外键约束与行级可见性无关',
    verifiable: false,
  },
  {
    code: 'CP050',
    layer: LAYERS.COVERAGE,
    severity: SEVERITIES.INFO,
    title: '表除主键外没有唯一约束',
    why: '提示项。没有业务唯一键的表无法在数据库层防重，去重只能靠应用层，并发下会漏。',
    fix: '若业务上存在天然唯一键则补索引；否则在文档里显式声明"本表允许重复"。',
    reference: '—',
    verifiable: false,
  },
  {
    code: 'CP051',
    layer: LAYERS.COVERAGE,
    severity: SEVERITIES.INFO,
    title: '两个唯一索引的列集完全相同',
    why: '重复索引不改变正确性，但让每次写入多维护一棵 B 树，并让迁移时的锁时间翻倍。',
    fix: '删掉冗余的那个（注意保留被外键引用的那个）。',
    reference: '—',
    verifiable: false,
  },
]);

export const RULE_BY_CODE = Object.freeze(
  RULES.reduce((acc, r) => {
    acc[r.code] = r;
    return acc;
  }, {})
);

export function ruleCodes() {
  return RULES.map((r) => r.code);
}

export function rulesByLayer(layer) {
  return RULES.filter((r) => r.layer === layer);
}
