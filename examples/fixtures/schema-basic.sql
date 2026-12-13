-- 一个典型的多租户 SaaS schema，故意包含四类「约束幻觉」。
-- 这份文件是 demo 与测试的共同输入，改动会同时影响两边。

-- 1) 软删除 + 朴素唯一索引：死行永久占键，用户注销后无法用同一邮箱注册
CREATE TABLE users (
  id            INTEGER PRIMARY KEY,
  email         TEXT NOT NULL,
  display_name  TEXT,
  deleted_at    TIMESTAMP NULL,
  balance       NUMERIC(10,2) CHECK (balance >= 0)
);

CREATE UNIQUE INDEX ux_users_email ON users (email);

-- 2) 把软删除列放进唯一索引：活行的 deleted_at 同为 NULL，
--    而 NULL 不等于 NULL —— 活行之间的唯一性彻底失效
CREATE TABLE projects (
  id          INTEGER PRIMARY KEY,
  account_id  INTEGER NOT NULL,
  slug        TEXT NOT NULL,
  deleted_at  TIMESTAMP NULL,
  CONSTRAINT uq_projects_key UNIQUE (account_id, slug, deleted_at)
);

-- 3) 正确写法：部分唯一索引只圈活行
CREATE TABLE orgs (
  id          INTEGER PRIMARY KEY,
  slug        TEXT NOT NULL,
  deleted_at  TIMESTAMP NULL
);

CREATE UNIQUE INDEX ux_orgs_slug_live ON orgs (slug) WHERE deleted_at IS NULL;

-- 4) 恒真 CHECK：一条记录也挡不住
CREATE TABLE feature_flags (
  id      INTEGER PRIMARY KEY,
  name    TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  CHECK (enabled = 0 OR enabled = 1 OR 1 = 1)
);
