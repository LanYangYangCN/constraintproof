# constraintproof

**找出那些「看起来有约束、其实什么都没约束住」的数据库约束。**

软删除把唯一索引变成装饰品、`CHECK` 在 `NULL` 面前形同虚设、唯一索引因为
`NULL != NULL` 而漏成筛子 —— 这些 bug 不会让服务崩，只会让脏数据慢慢长出来，
等你发现时已经过去了半年。

`constraintproof` 做两件事：

1. **静态分析**提出候选：这条约束可能挡不住任何东西。
2. **把反例丢进真数据库跑一遍**，让数据库自己否决这个判断。

只有被真库坐实的候选才会被报出来。被否决的、反例自己没构造对的，单独列出，
让审计过程可复核 —— 而不是给你一个结论让你相信。

零运行时依赖 · 离线可跑 · 不连接你的数据库（反例在内存库里执行）。

---

## 它抓的是什么

四种真实世界里反复出现的「约束幻觉」：

**① 软删除 + 朴素唯一索引 → 删了就再也建不回来**

```sql
CREATE TABLE users (email TEXT UNIQUE, deleted_at TIMESTAMP);
```

用户注销后 `deleted_at` 被填上，但 `email` 那行还在索引里。同一个邮箱再注册，
`UNIQUE constraint failed` —— 用户被永久锁在门外。

**② 软删除 + 「把 deleted_at 也加进索引」→ 活行唯一性归零**

```sql
CREATE TABLE projects (slug TEXT, deleted_at TIMESTAMP, UNIQUE (slug, deleted_at));
```

看起来考虑了软删除，实际更糟：两个**活行**的 `deleted_at` 都是 `NULL`，
而 SQL 里 `NULL != NULL`，所以任意多个活行都能通过这个索引。
唯一约束彻底失效，而且比 ① 隐蔽得多 —— ① 会当场报错，② 静默污染数据。

**③ `CHECK` 遇上 `NULL`**

```sql
CREATE TABLE users (balance NUMERIC CHECK (balance >= 0));
```

`balance` 可以为 `NULL`。`NULL >= 0` 求值是 `UNKNOWN`，而 `CHECK` **只在求值为
`FALSE` 时拒绝写入**。所以余额为空的行畅通无阻。

**④ 恒真 `CHECK`**

```sql
CREATE TABLE flags (enabled BOOL CHECK (enabled = 0 OR enabled = 1 OR 1 = 1));
```

`OR 1 = 1` 让整个表达式永远为真。这条 `CHECK` 一个字节都没约束。

---

## 安装

```bash
git clone https://github.com/LanYangYangCN/constraintproof.git
cd constraintproof
npm install        # 没有任何依赖，这条只是为了生成 lockfile
```

要求 **Node.js >= 22.13**（需要内置的 `node:sqlite` 做真库裁决）。

不需要数据库服务、不需要网络、不需要 Docker。

---

## 30 秒上手

```bash
node bin/constraintproof.mjs analyze examples/fixtures/schema-basic.sql
```

<!-- cmd: node bin/constraintproof.mjs analyze examples/fixtures/schema-basic.sql -->
```console
结论：发现缺陷
  坐实 5 条：critical 1 / error 2 / warning 1 / info 1
  审计覆盖：4 张表 / 3 个唯一约束 / 2 个 CHECK / 0 个外键
  真库裁决：5 个候选 → 坐实 5 / 撤销 0 / 证据无效 0
  静态规则：1 条（无可执行反例，单独列出）

── 已坐实的缺陷 ──────────────────────────────────────────────

CP002 [CRIT] 把时间戳型软删除列放进唯一索引，反而让活行唯一性彻底失效
  对象：索引 uq_projects_key (account_id, slug, deleted_at) @ projects
  为什么：唯一索引包含时间戳型软删除列 deleted_at：活行的该列同为 NULL，而 SQL 里 NULL 不等于 NULL，因此任意多个活行都能通过该索引；死行的软删除列非 NULL，与活行的 NULL 不冲突，因此同键可以重建（代价是唯一性失效）
  证据：期望被拒，实际全部写入成功 —— 约束没有生效
  反例（可直接在真库执行）：
    -- 两个活行，业务键完全相同（应当被唯一约束拒绝）
    INSERT INTO "projects" ("id", "account_id", "slug", "deleted_at") VALUES (1, 1, 'x', NULL)
    INSERT INTO "projects" ("id", "account_id", "slug", "deleted_at") VALUES (2, 1, 'x', NULL)
  期望：最后一次写入应当被拒绝 —— 活行的软删除列同为 NULL，索引无法区分两行
  修法：不要用「键 + 软删除列」的复合唯一索引。用部分唯一索引 WHERE deleted_at IS NULL，或 MySQL 下用生成列把死行投影成 NULL 再建唯一索引。

CP001 [ERR ] 软删除表的唯一索引被死行永久占键
  对象：索引 ux_users_email (email) @ users
  为什么：唯一索引不含软删除列且不是部分索引：死行与活行在索引列上完全相同，死行永久占键
  证据：期望通过，却被 unique 约束拒绝 —— 约束过紧
  反例（可直接在真库执行）：
    -- 先软删除一行
    INSERT INTO "users" ("id", "email", "display_name", "deleted_at", "balance") VALUES (1, 'x', NULL, '2026-01-01 00:00:00', NULL)
    -- 再用同一个业务键创建活行（业务上应当允许）
    INSERT INTO "users" ("id", "email", "display_name", "deleted_at", "balance") VALUES (2, 'x', NULL, NULL, NULL)
  期望：最后一次写入应当成功 —— 死行占着 (email) 的键，同键活行插不进来
  修法：改成部分唯一索引：CREATE UNIQUE INDEX ... ON t (cols) WHERE deleted_at IS NULL。布尔标志表用 WHERE is_deleted = 0。

CP021 [ERR ] CHECK 在值域穷举下从不为 FALSE，等于没有约束
  对象：CHECK (enabled = 0 OR enabled = 1 OR 1 = 1) @ feature_flags
  证据：期望被拒，实际全部写入成功 —— 约束没有生效
  反例（可直接在真库执行）：
    -- 恒真 CHECK：插一行明显越界的值（应当被拒）
    INSERT INTO "feature_flags" ("id", "name", "enabled") VALUES (1, 'x', -1)
    -- 再插一行另一个方向的越界值（同样应当被拒）
    INSERT INTO "feature_flags" ("id", "name", "enabled") VALUES (2, 'x', 999999)
  期望：最后一次写入应当被拒绝 —— 在整个采样值域内 CHECK 都得不到 FALSE，任何值都能通过
  修法：删掉装饰性 CHECK，或补上真正想约束的条件（含 NULL 处理）。

CP020 [WARN] CHECK 引用的列可空，整行为空时约束不生效
  对象：CHECK (balance >= 0) @ users
  证据：期望被拒，实际全部写入成功 —— 约束没有生效
  反例（可直接在真库执行）：
    -- 所有被 CHECK 引用的列都取 NULL（应当被拒）
    INSERT INTO "users" ("id", "email", "display_name", "deleted_at", "balance") VALUES (1, 'x', NULL, NULL, NULL)
  期望：这一行应当被拒绝 —— CHECK 只在求值为 FALSE 时拒绝，NULL 让表达式变成 UNKNOWN
  修法：给列加 NOT NULL，或在 CHECK 里显式写 col IS NOT NULL AND col > 0。

CP030 [INFO] 文本列唯一索引区分大小写
  对象：索引 ux_orgs_slug_live (slug) WHERE deleted_at IS NULL @ orgs
  为什么：列 slug 是文本类型，索引按区分大小写的排序规则比较：'Foo' 与 'foo' 是两个不同的键
  证据：期望被拒，实际全部写入成功 —— 约束没有生效
  反例（可直接在真库执行）：
    -- 大小写不同的同一业务键（第二行应当被拒）
    INSERT INTO "orgs" ("id", "slug", "deleted_at") VALUES (1, 'Mixed@Example.com', NULL)
    INSERT INTO "orgs" ("id", "slug", "deleted_at") VALUES (2, 'mixed@example.com', NULL)
  期望：最后一次写入应当被拒绝 —— 区分大小写的排序规则把两者视为不同键
  修法：邮箱/域名类用 lower() 表达式索引或 citext 类型；写入路径统一 trim；确需区分大小写则在文档里写明这个决定。

── 静态规则（无真库反例） ──────────────────────────────────────

CP050 [INFO] 表除主键外没有唯一约束
  对象：表 feature_flags
  为什么：表除主键外没有唯一约束
  证据：该规则没有可执行反例，结论来自静态语义
  证据强度：静态语义（没有真库反例）
  修法：若业务上存在天然唯一键则补索引；否则在文档里显式声明"本表允许重复"。
```

四张表里，`orgs` 是**正确写法**（部分唯一索引），所以它只出了一条大小写提示，
没有被误报成软删除缺陷 —— 这一点由 `examples/demo.mjs` 断言。

---

## 只看一行结论

适合塞进 CI：

```bash
node bin/constraintproof.mjs analyze examples/fixtures/schema-basic.sql --quiet
```

<!-- cmd: node bin/constraintproof.mjs analyze examples/fixtures/schema-basic.sql --quiet -->
```console
结论：发现缺陷
```

---

## 最小可复现例子

一张只有一行的表就够触发 CP002。从标准输入喂进去：

```bash
echo 'CREATE TABLE projects (account_id INT, slug TEXT, deleted_at TIMESTAMP, UNIQUE (account_id, slug, deleted_at));' \
  | node bin/constraintproof.mjs analyze -
```

<!-- cmd: printf 'CREATE TABLE projects (account_id INT, slug TEXT, deleted_at TIMESTAMP, UNIQUE (account_id, slug, deleted_at));\n' | node bin/constraintproof.mjs analyze - -->
```console
结论：发现缺陷
  坐实 1 条：critical 1 / error 0 / warning 0 / info 0
  审计覆盖：1 张表 / 1 个唯一约束 / 0 个 CHECK / 0 个外键
  真库裁决：1 个候选 → 坐实 1 / 撤销 0 / 证据无效 0

── 已坐实的缺陷 ──────────────────────────────────────────────

CP002 [CRIT] 把时间戳型软删除列放进唯一索引，反而让活行唯一性彻底失效
  对象：匿名唯一约束 (account_id, slug, deleted_at) @ projects
  为什么：唯一索引包含时间戳型软删除列 deleted_at：活行的该列同为 NULL，而 SQL 里 NULL 不等于 NULL，因此任意多个活行都能通过该索引；死行的软删除列非 NULL，与活行的 NULL 不冲突，因此同键可以重建（代价是唯一性失效）
  证据：期望被拒，实际全部写入成功 —— 约束没有生效
  反例（可直接在真库执行）：
    -- 两个活行，业务键完全相同（应当被唯一约束拒绝）
    INSERT INTO "projects" ("account_id", "slug", "deleted_at") VALUES (1, 'x', NULL)
    INSERT INTO "projects" ("account_id", "slug", "deleted_at") VALUES (1, 'x', NULL)
  期望：最后一次写入应当被拒绝 —— 活行的软删除列同为 NULL，索引无法区分两行
  修法：不要用「键 + 软删除列」的复合唯一索引。用部分唯一索引 WHERE deleted_at IS NULL，或 MySQL 下用生成列把死行投影成 NULL 再建唯一索引。
```

注意「反例」那几行 —— 它是**可以直接复制到你自己的数据库里跑的 SQL**。
反例本身就是产物，不只是给人看的证据。

---

## 命令

| 命令 | 作用 | 退出码语义 |
|---|---|---|
| `analyze <file>` | 完整审计：解析 → 候选 → 反例 → 真库裁决 | 按 `--fail-on` 判定 |
| `parse <file>` | 只打印解析出的表模型（描述型） | 解析成功即 0 |
| `verify <file>` | 只做真库裁决，不输出静态规则 | 按 `--fail-on` 判定 |
| `repro <file>` | 输出可执行的反例 SQL 脚本 | 0 |
| `rules` | 规则表 | 0 |
| `explain <code>` | 单条规则的判据与修法 | 0 / 未知规则 2 |
| `version` | 版本号 | 0 |

`<file>` 传 `-` 表示从标准输入读。

### 选项

| 选项 | 说明 |
|---|---|
| `--json` | JSON 输出（`analyze` / `verify`） |
| `--sarif` | SARIF 2.1.0（`analyze`），可直接喂给 GitHub 代码扫描 |
| `--fail-on <level>` | `critical\|error\|warning\|info\|none`，默认 `error` |
| `--no-verify` | 跳过真库裁决，只出静态候选（结论会降级成「证据不可用」） |
| `--quiet` | 只输出一行结论 |
| `--tables` | JSON 里附带表模型 |
| `--rule <code>` | `repro` 只输出指定规则的反例 |

### 退出码

| 码 | 含义 |
|---|---|
| `0` | 通过（含「被真库撤销了所有候选」） |
| `1` | 发现问题，达到 `--fail-on` 阈值 |
| `2` | 用法错误（命令 / 参数 / 文件不可读） |
| `3` | **证据不可信**：输入无法解析，或本机缺少 `node:sqlite`，或用了 `--no-verify` |

`3` 是关键设计。它把「我没法判断」和「我判断没问题」分开 ——
否则 CI 会把「没检查」当成「检查通过」。

`parse` 是描述型命令，不继承推断型命令的退出码：只要解析出了表就返回 `0`，
即使那张表有一堆缺陷。这是刻意的 —— `parse` 回答的是「读到了什么」，不是「有没有问题」。

---

## 规则表

<!-- cmd: node bin/constraintproof.mjs rules -->
```console
规则表（按严重度排序，同严重度按层）

CP002  [CRIT]  soft-delete     把时间戳型软删除列放进唯一索引，反而让活行唯一性彻底失效
CP021  [ERR ]  check           CHECK 在值域穷举下从不为 FALSE，等于没有约束
CP011  [ERR ]  nullability     唯一索引的所有列都可空，约束近乎不存在
CP001  [ERR ]  soft-delete     软删除表的唯一索引被死行永久占键
CP003  [ERR ]  soft-delete     部分唯一索引的谓词没有圈住活行
CP020  [WARN]  check           CHECK 引用的列可空，整行为空时约束不生效
CP041  [WARN]  foreign-key     外键指向可软删除的父表，子行可指向已删除的父行
CP010  [WARN]  nullability     唯一索引包含可空列，NULL 行逃逸
CP012  [WARN]  nullability     唯一表达式索引对 NULL 不安全
CP004  [WARN]  soft-delete     标志型软删除列进入唯一索引：同键二次删除会撞键
CP022  [INFO]  check           CHECK 表达式无法解析，未审计
CP050  [INFO]  coverage        表除主键外没有唯一约束
CP051  [INFO]  coverage        两个唯一索引的列集完全相同
CP040  [INFO]  foreign-key     父表软删除 + 子表 ON DELETE CASCADE，级联永不触发
CP030  [INFO]  normalization   文本列唯一索引区分大小写
CP005  [INFO]  soft-delete     软删除表没有任何唯一索引

共 16 条规则。用 explain <code> 看单条的判据与修法。
```

`CP002` 之所以是唯一的 `critical`：它比 `CP001` 更隐蔽。`CP001` 会在用户删完重建时
当场报错，问题立刻暴露；`CP002` 静默地让活行唯一性归零，可能几个月后才发现脏数据。
而且它是「照着一个看似正确的直觉改出来的」—— 有人发现 `CP001` 报错，就往索引里
加一列 `deleted_at`，看起来合理，实际上把约束变成了装饰品。

### 单条规则的判据

```bash
node bin/constraintproof.mjs explain CP002
```

<!-- cmd: node bin/constraintproof.mjs explain CP002 -->
```console
CP002  把时间戳型软删除列放进唯一索引，反而让活行唯一性彻底失效
严重度：critical    层：soft-delete    有可执行反例

为什么这是必然缺陷：
  活行的 deleted_at 恒为 NULL，而 SQL 三值逻辑里 NULL 不等于 NULL。于是 (email, deleted_at) 这个索引对「两个活行同 email」完全不设防 —— 看起来"考虑了软删除"，实际把唯一约束换成了装饰品。

修法：
  不要用「键 + 软删除列」的复合唯一索引。用部分唯一索引 WHERE deleted_at IS NULL，或 MySQL 下用生成列把死行投影成 NULL 再建唯一索引。

参考：SQL:1999 三值逻辑；唯一约束对 NULL 的语义（多行 NULL 互不冲突）
```

---

## 反例脚本

`repro` 把反例输出成可以直接 `sqlite3 your.db < repro.sql` 执行的脚本，
每段包在 `BEGIN; ... ROLLBACK;` 里，不会留下痕迹：

```bash
node bin/constraintproof.mjs repro examples/fixtures/schema-basic.sql --rule CP002
```

<!-- cmd: node bin/constraintproof.mjs repro examples/fixtures/schema-basic.sql --rule CP002 -->
```console
-- constraintproof 反例脚本（规则 CP002）
-- 每段先建表，再执行反例。期望的失败/成功写在注释里。
-- 注意：本脚本会 CREATE TABLE，请在空库或事务里执行。

-- ===== CP002 把时间戳型软删除列放进唯一索引，反而让活行唯一性彻底失效
-- 对象：索引 uq_projects_key (account_id, slug, deleted_at) @ projects
-- 期望：第二行应被拒绝
BEGIN;
-- 两个活行，业务键完全相同（应当被唯一约束拒绝）
INSERT INTO "projects" ("id", "account_id", "slug", "deleted_at") VALUES (1, 1, 'x', NULL)
INSERT INTO "projects" ("id", "account_id", "slug", "deleted_at") VALUES (2, 1, 'x', NULL)
ROLLBACK;
```

---

## 它是怎么判断的

短版：**静态分析只产出「候选」，真数据库负责否决它。**

```
DDL ──> 表模型 ──> 规则候选 ──> 反例 SQL ──> 内存 SQLite ──> 结论
                                        │
                          ┌─────────────┼─────────────┐
                     confirmed       refuted     inconclusive
                    （坐实，报出）  （误报，撤销） （证据无效，不表态）
```

几个不那么显然的点：

**`CHECK` 的判定是有限值域穷举。** 问题是「是否存在一组值让表达式为 `FALSE`」。
对每列取 `{NULL} ∪ {0, 1, -1, 2, 100, '', 'a', 'A', 'abc', ' a ', '0'}` 做笛卡尔积，
逐个求值。列数超过 4 时降级为不完整穷举，并**在输出里显式披露**——
宁可说「我没看全」，也不说「没问题」。

**唯一性的判定是两个正交维度。** 软删除表的唯一索引其实有两个独立属性：
`liveUniqueness`（两个活行能不能撞键）和 `deadRebuild`（删完能不能重建）。
只有部分唯一索引 `WHERE deleted_at IS NULL` 同时满足两者。判定方式不是查表，
而是在活/死代表值上**实算索引谓词**。

**裁决者必须和被裁决对象是同一个东西。** 序列化器漏掉一条约束时，`CREATE TABLE`
依然成功，反例就会跑在一张比真实 schema 更宽松的表上，于是「约束没挡住」恒成立。
所以建表后会核对 `PRAGMA index_list` 里的唯一索引条数是否等于模型里的条数，
不相等直接判证据无效 —— 这是本项目唯一能自我毁灭的失效模式。

**`expect` 的语义必须严格对称。** `expect:'reject'` 的写入全成功 = 缺陷坐实、
被约束拦住 = 误报撤销；`expect:'accept'` 正好相反。任何一侧「两种情况都算坐实」的
实现都是一台假绿灯机器 —— 它只能坐实，永远不能撤销，误报永不回收。

细节见 [ARCHITECTURE.md](ARCHITECTURE.md)。

---

## 输出格式

### JSON

```json
{
  "tool": "constraintproof",
  "version": "0.1.0",
  "verdict": "defects",
  "exitCode": 1,
  "failOn": "error",
  "coverage": { "tables": 4, "uniques": 3, "checks": 2, "candidates": 5, "verified": 5, "confirmed": 5, "refuted": 0, "inconclusive": 0, "sqliteAvailable": true },
  "findings": [ ... ],
  "staticFindings": [ ... ],
  "refuted": [],
  "inconclusive": [],
  "parseErrors": []
}
```

`refuted` 非空是好事：说明静态规则提出了候选，但真库否决了它。
把它打印出来是为了让审计过程可复核，而不是藏起来。

### SARIF

`--sarif` 输出 SARIF 2.1.0，`ruleId` 就是规则码，可直接上传给 GitHub 代码扫描。
严重度映射：`critical`/`error` → `error`，`warning` → `warning`，`info` → `note`。

---

## 在 CI 里用

```yaml
- run: node bin/constraintproof.mjs analyze schema.sql --fail-on error
```

`--fail-on error` 时，只有 `critical` / `error` 级问题会让流水线红。
`info` 级（比如「这张表除了主键没有任何唯一约束」）不会阻断 ——
否则没人会长期留着它。

注意：CI 镜像的 Node 必须 >= 22.13，否则拿不到 `node:sqlite`，
结论会降级成「证据不可用」并返回退出码 `3`。这是有意的 ——
**不允许在无法验证的环境里静默返回通过**。

---

## 竞品与差异化（诚实披露）

写这个工具前检索过相邻项目，把撞车点摆在这里：

| 项目 | 它做什么 | 和本项目的区别 |
|---|---|---|
| `sqlty`（~97★） | 行类型检查 + 80 多条规则 | 不做软删除 / 唯一约束的语义审计，README 里 `soft delete`、`unique`、`constraint` 命中 0 |
| `sqlens-for-laravel`（~11★） | Laravel migration 安全性 | 关注迁移破坏性操作，不审计约束可违反性 |
| `soft-delete-aware-unique-constraint`（0★） | **最接近**：一个 MySQL 生成列 DDL 方案 + 复现 | 只是「一种修法」的说明文档，没有工具化审计、没有 `CHECK` 三值逻辑、没有真库裁决 |
| `toolcontract-guard`（0★） | OpenAPI 散文约束 lint | 领域不同（API 契约），机制上无重叠 |

结论：**「约束可违反性审计 + 可执行反例 + 真库证伪」这个组合目前是空的。**
单项能力（静态 lint、生成列修法）都有人做过，但没人把「让真数据库否决静态分析」
做成产品的主干。

如果上面某一行的判断有误，欢迎开 issue 纠正 —— 我不希望差异化建立在错误的信息上。

---

## 为什么不做 X

- **不做 SQL 方言全支持。** 只保证 SQLite / PostgreSQL / MySQL 的公共子集。
  方言特有语法解析不了时进 `errors`，结论降级成「无法解析」（退出码 3），
  而不是猜一个结果。
- **不生成迁移。** 修法只给方向（改成部分唯一索引 / 加 `NOT NULL` / 用生成列），
  不生成具体 DDL —— 迁移要配合数据现状，工具不该假装知道。
- **不连接你的数据库。** 反例在内存库里跑，你的库一行都不碰。
  这也意味着**不检测现有数据**是否已经违反约束（那是数据质量问题，不是 schema 问题）。
- **不默认报 info。** 见上文 `--fail-on`。
- **零运行时依赖是硬约束。** `npm i` 不需要网络，CI 不会因为某个包被撤而红。

---

## 开发

```bash
npm test              # 204 个用例
npm run sync          # README 规则表 / 用例数 ↔ 代码 对账
npm run check:readme  # README 里每条命令实跑一遍
npm run mutate        # 变异测试（先断言基线全绿）
npm run demo          # 讲解式 demo，断言结论正确
```

`npm test` 不需要任何外部服务。`node:sqlite` 缺失时，相关用例会自动跳过，
但 `analyze` 的结论会降级成「证据不可用」—— 这条路径本身也有测试覆盖。

项目结构：

```
src/lexer.mjs           词法（注释保留偏移、引号标识符）
src/expr.mjs            三值逻辑求值 + 值域穷举
src/ddl.mjs             DDL → 表模型
src/semantics.mjs       唯一性 / CHECK / 软删除语义
src/rules.mjs           16 条规则的元数据（纯数据）
src/counterexample.mjs  表模型 + 规则 → 可执行反例
src/verify.mjs          反例 → 真库裁决（含 schema 一致性自检）
src/analyze.mjs         编排
src/report.mjs          文本 / JSON / SARIF 渲染
src/cli.mjs             参数解析 + 退出码
src/index.mjs           门面（56 个导出）
```

---

## 许可

MIT
