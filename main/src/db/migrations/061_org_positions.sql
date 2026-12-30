-- 061：组织架构与岗位（设计：docs/组织架构与岗位账户重构-设计方案.md §3.6、§3.7；任务 T1）
-- 组织与部门同树（jz_departments.kind），每个组织下有岗位序列与岗位，账户与岗位多对多（任职，至多一个主岗）。
-- 部门成员由任职派生（jz_department_members.source = 'position'），手工成员（manual）保留。
-- 全部语句可重复执行。

-- ── 0. 备份（只在第一次执行时建，之后 IF NOT EXISTS 跳过） ────────────────────────────
CREATE TABLE IF NOT EXISTS jz_departments_bak_061 AS SELECT * FROM jz_departments;
CREATE TABLE IF NOT EXISTS jz_department_members_bak_061 AS SELECT * FROM jz_department_members;
CREATE TABLE IF NOT EXISTS jz_user_profiles_bak_061 AS SELECT user_id, department, position, manager_id FROM jz_user_profiles;

-- ── 1. 组织与部门同树 ────────────────────────────────────────────────────────────────
ALTER TABLE jz_departments ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'dept' CHECK (kind IN ('org', 'dept'));
-- 组织节点为自身，部门为最近的组织祖先（服务在新建、移动时写入）
ALTER TABLE jz_departments ADD COLUMN IF NOT EXISTS org_id TEXT REFERENCES jz_departments(id) ON DELETE CASCADE;
ALTER TABLE jz_departments ADD COLUMN IF NOT EXISTS code TEXT;
-- 组织：法人全称、统一社会信用代码
ALTER TABLE jz_departments ADD COLUMN IF NOT EXISTS legal_name TEXT;
ALTER TABLE jz_departments ADD COLUMN IF NOT EXISTS credit_code TEXT;
ALTER TABLE jz_departments ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled'));
ALTER TABLE jz_departments ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
-- slug 不再必填；唯一范围从全局改为同一上级下（不同组织可以有同名部门）
ALTER TABLE jz_departments ALTER COLUMN slug DROP NOT NULL;
ALTER TABLE jz_departments DROP CONSTRAINT IF EXISTS jz_departments_slug_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_departments_parent_slug ON jz_departments (COALESCE(parent_id, ''), slug) WHERE slug IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_departments_org ON jz_departments (org_id);

ALTER TABLE jz_department_members ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'position'));

-- ── 2. 岗位体系与任职 ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS jz_position_categories (
  id         TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  org_id     TEXT NOT NULL REFERENCES jz_departments(id) ON DELETE CASCADE,
  parent_id  TEXT REFERENCES jz_position_categories(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  sort_order INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_position_categories_org ON jz_position_categories (org_id);

CREATE TABLE IF NOT EXISTS jz_positions (
  id            TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  org_id        TEXT NOT NULL REFERENCES jz_departments(id) ON DELETE CASCADE,
  -- 为空表示组织级岗位（任职人是组织节点的直属成员）
  department_id TEXT REFERENCES jz_departments(id) ON DELETE SET NULL,
  category_id   TEXT REFERENCES jz_position_categories(id) ON DELETE SET NULL,
  name          TEXT NOT NULL,
  code          TEXT,
  -- 职级
  grade         TEXT,
  -- 汇报岗位（上下级）
  reports_to_id TEXT REFERENCES jz_positions(id) ON DELETE SET NULL,
  -- 部门负责人岗位
  is_head       BOOLEAN NOT NULL DEFAULT FALSE,
  headcount     INTEGER CHECK (headcount IS NULL OR headcount >= 0),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  description   TEXT,
  sort_order    INTEGER DEFAULT 0,
  created_at    TIMESTAMPTZ DEFAULT NOW(),
  updated_at    TIMESTAMPTZ DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_positions_code ON jz_positions (org_id, code) WHERE code IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_positions_name ON jz_positions (org_id, COALESCE(department_id, ''), name);
CREATE INDEX IF NOT EXISTS idx_positions_dept ON jz_positions (department_id);
CREATE INDEX IF NOT EXISTS idx_positions_reports_to ON jz_positions (reports_to_id);

CREATE TABLE IF NOT EXISTS jz_position_members (
  id          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  position_id TEXT NOT NULL REFERENCES jz_positions(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES jz_users(id) ON DELETE CASCADE,
  is_primary  BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT uq_position_members UNIQUE (position_id, user_id)
);
-- 每个账户至多一个主岗（D3：全局一个）
CREATE UNIQUE INDEX IF NOT EXISTS uq_position_members_primary ON jz_position_members (user_id) WHERE is_primary;
CREATE INDEX IF NOT EXISTS idx_position_members_user ON jz_position_members (user_id);

-- ── 3. 用户所在的组织单元：直属成员所在的节点 + 这些节点的组织祖先（授权判定用，§3.4） ──
CREATE OR REPLACE FUNCTION jz_user_unit_ids(p_user TEXT) RETURNS SETOF TEXT LANGUAGE sql STABLE AS $$
  WITH RECURSIVE up(unit_id, direct) AS (
    SELECT department_id, TRUE FROM jz_department_members WHERE user_id = p_user
    UNION
    SELECT d.parent_id, FALSE FROM up JOIN jz_departments d ON d.id = up.unit_id WHERE d.parent_id IS NOT NULL
  )
  SELECT DISTINCT up.unit_id FROM up JOIN jz_departments d ON d.id = up.unit_id WHERE up.direct OR d.kind = 'org'
$$;

-- ── 3a. 资料变更记录的触发器（026）：修正部门变更分支的列名（NEW.user_user_id 不存在，部门一变更即报错）；
--        来源取会话设置 jz.profile_change_source（任职回写展示值时为 'org'），没有时仍为 'user' ──
CREATE OR REPLACE FUNCTION log_profile_change()
RETURNS TRIGGER AS $$
DECLARE
  v_source TEXT := COALESCE(NULLIF(current_setting('jz.profile_change_source', true), ''), 'user');
BEGIN
  IF NEW.is_first_fill = false THEN
    IF OLD.phone IS DISTINCT FROM NEW.phone THEN
      INSERT INTO jz_user_profile_changes (user_id, profile_id, field_name, old_value, new_value, change_source)
      VALUES (NEW.user_id, NEW.id, 'phone', OLD.phone, NEW.phone, v_source);
    END IF;
    IF OLD.department IS DISTINCT FROM NEW.department THEN
      INSERT INTO jz_user_profile_changes (user_id, profile_id, field_name, old_value, new_value, change_source)
      VALUES (NEW.user_id, NEW.id, 'department', OLD.department, NEW.department, v_source);
    END IF;
    IF OLD.position IS DISTINCT FROM NEW.position THEN
      INSERT INTO jz_user_profile_changes (user_id, profile_id, field_name, old_value, new_value, change_source)
      VALUES (NEW.user_id, NEW.id, 'position', OLD.position, NEW.position, v_source);
    END IF;
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ── 4. 存量数据（§3.7） ──────────────────────────────────────────────────────────────
DO $$
DECLARE
  v_org  TEXT;
  v_name TEXT;
BEGIN
  -- 4.1 默认组织：没有任何组织时新建，名称取安装登记的公司名
  IF NOT EXISTS (SELECT 1 FROM jz_departments WHERE kind = 'org') THEN
    SELECT NULLIF(btrim(company_name), '') INTO v_name FROM jz_installation ORDER BY registered_at NULLS LAST, id LIMIT 1;
    v_org := gen_random_uuid()::text;
    INSERT INTO jz_departments (id, name, kind, org_id, sort_order) VALUES (v_org, COALESCE(v_name, '本公司'), 'org', v_org, 0);
    UPDATE jz_departments SET parent_id = v_org WHERE parent_id IS NULL AND id <> v_org;
  END IF;
  SELECT id INTO v_org FROM jz_departments WHERE kind = 'org' AND parent_id IS NULL ORDER BY created_at, id LIMIT 1;

  -- 4.2 回填 org_id：组织为自身，部门为最近的组织祖先
  WITH RECURSIVE t(id, org_id) AS (
    SELECT id, id FROM jz_departments WHERE kind = 'org'
    UNION ALL
    SELECT d.id, t.org_id FROM jz_departments d JOIN t ON d.parent_id = t.id WHERE d.kind = 'dept'
  )
  UPDATE jz_departments d SET org_id = t.org_id FROM t WHERE d.id = t.id AND d.org_id IS DISTINCT FROM t.org_id;

  -- 4.3 上级成环、走不到组织的部门挂到默认组织下，再回填一次
  IF EXISTS (SELECT 1 FROM jz_departments WHERE org_id IS NULL) THEN
    UPDATE jz_departments SET parent_id = v_org WHERE org_id IS NULL;
    WITH RECURSIVE t(id, org_id) AS (
      SELECT id, id FROM jz_departments WHERE kind = 'org'
      UNION ALL
      SELECT d.id, t.org_id FROM jz_departments d JOIN t ON d.parent_id = t.id WHERE d.kind = 'dept'
    )
    UPDATE jz_departments d SET org_id = t.org_id FROM t WHERE d.id = t.id AND d.org_id IS DISTINCT FROM t.org_id;
  END IF;

  -- 4.4 资料中的岗位文本 → 岗位与主岗。账户在默认组织下恰好属于一个部门时岗位建在该部门下，否则为组织级岗位
  CREATE TEMP TABLE _org061_src ON COMMIT DROP AS
  SELECT p.user_id::text AS user_id, left(btrim(p.position), 100) AS name,
         (SELECT CASE WHEN count(*) = 1 THEN min(m.department_id) END
            FROM jz_department_members m JOIN jz_departments d ON d.id = m.department_id
           WHERE m.user_id = p.user_id AND d.kind = 'dept' AND d.org_id = v_org) AS dept_id
  FROM jz_user_profiles p
  WHERE NULLIF(btrim(p.position), '') IS NOT NULL;

  INSERT INTO jz_positions (org_id, department_id, name)
  SELECT DISTINCT v_org, s.dept_id, s.name FROM _org061_src s
  ON CONFLICT DO NOTHING;

  INSERT INTO jz_position_members (position_id, user_id, is_primary)
  SELECT pos.id, s.user_id, NOT EXISTS (SELECT 1 FROM jz_position_members m WHERE m.user_id = s.user_id AND m.is_primary)
  FROM _org061_src s
  JOIN jz_positions pos ON pos.org_id = v_org AND pos.name = s.name AND pos.department_id IS NOT DISTINCT FROM s.dept_id
  ON CONFLICT DO NOTHING;

  DROP TABLE _org061_src;

  -- 4.5 派生成员：任职所在的部门（组织级岗位为组织节点）；已有手工成员时不动
  INSERT INTO jz_department_members (department_id, user_id, role, source)
  SELECT DISTINCT COALESCE(pos.department_id, pos.org_id), pm.user_id, 'member', 'position'
  FROM jz_position_members pm JOIN jz_positions pos ON pos.id = pm.position_id
  ON CONFLICT (department_id, user_id) DO NOTHING;
END $$;
