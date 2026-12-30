/**
 * 组织架构重构的真实库测试共用：临时 schema、最小基础表、按 DbService.runMigrations 的方式执行 061。
 * 只被 *.pg.spec.ts 使用（ORG_TEST_DATABASE_URL）。
 */
import * as fs from 'fs';
import * as path from 'path';
import { Pool, PoolClient } from 'pg';

export const ORG_TEST_DB_URL = process.env.ORG_TEST_DATABASE_URL;
const MIGRATION = fs.readFileSync(path.join(__dirname, '../../db/migrations/061_org_positions.sql'), 'utf-8');

/** 001/006/013/026 中与组织有关的表（列与约束与原迁移一致） */
export const BASE_SCHEMA = `
CREATE TABLE jz_users (id TEXT PRIMARY KEY, name TEXT NOT NULL, username TEXT, email TEXT UNIQUE NOT NULL, password TEXT NOT NULL DEFAULT '',
  role_id TEXT NOT NULL DEFAULT 'user', status TEXT NOT NULL DEFAULT 'active', is_oem_shadow BOOLEAN DEFAULT FALSE, created_at TIMESTAMPTZ DEFAULT NOW());
CREATE TABLE jz_roles (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT DEFAULT '', permissions TEXT[] DEFAULT '{}', is_system BOOLEAN DEFAULT FALSE);
CREATE TABLE jz_installation (id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text, company_name TEXT NOT NULL, registered_at TIMESTAMPTZ DEFAULT NOW());
CREATE TABLE jz_departments (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text, parent_id TEXT REFERENCES jz_departments(id) ON DELETE CASCADE,
  name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, head_user_id TEXT REFERENCES jz_users(id) ON DELETE SET NULL,
  sort_order INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT NOW());
CREATE TABLE jz_department_members (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text, department_id TEXT NOT NULL REFERENCES jz_departments(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES jz_users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'editor', 'head')), created_at TIMESTAMPTZ DEFAULT NOW(), UNIQUE(department_id, user_id));
CREATE TABLE jz_user_profiles (
  id VARCHAR(36) PRIMARY KEY DEFAULT gen_random_uuid(), user_id VARCHAR(36) NOT NULL UNIQUE REFERENCES jz_users(id) ON DELETE CASCADE,
  phone VARCHAR(50), department VARCHAR(100), position VARCHAR(100), manager_id VARCHAR(36) REFERENCES jz_users(id),
  preferences JSONB DEFAULT '{}', version INTEGER NOT NULL DEFAULT 1, first_filled_at TIMESTAMPTZ, is_first_fill BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE TABLE jz_user_profile_changes (
  id VARCHAR(36) PRIMARY KEY DEFAULT gen_random_uuid(), user_id VARCHAR(36) NOT NULL REFERENCES jz_users(id) ON DELETE CASCADE,
  profile_id VARCHAR(36) REFERENCES jz_user_profiles(id) ON DELETE CASCADE, field_name VARCHAR(50) NOT NULL, old_value TEXT, new_value TEXT,
  change_reason VARCHAR(255), changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), change_source VARCHAR(50));
-- 026 原样（含部门分支的列名错误 NEW.user_user_id，由 061 修正）
CREATE OR REPLACE FUNCTION log_profile_change() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.is_first_fill = false THEN
    IF OLD.department IS DISTINCT FROM NEW.department THEN
      INSERT INTO jz_user_profile_changes (user_id, profile_id, field_name, old_value, new_value, change_source)
      VALUES (NEW.user_user_id, NEW.id, 'department', OLD.department, NEW.department, 'user');
    END IF;
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER log_user_profile_change BEFORE UPDATE ON jz_user_profiles FOR EACH ROW EXECUTE FUNCTION log_profile_change();
`;

/**
 * 给只建了最小 jz_departments（id、parent_id 等）的旧测试补上 061 之后组织查询用到的列、表与函数（列名与 061 一致，约束从简）。
 * 在已有 jz_departments、jz_department_members 之后执行。
 */
export const POST_061_MIN_SCHEMA = `
ALTER TABLE jz_departments ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'dept';
ALTER TABLE jz_departments ADD COLUMN IF NOT EXISTS org_id text;
ALTER TABLE jz_departments ADD COLUMN IF NOT EXISTS code text;
ALTER TABLE jz_departments ADD COLUMN IF NOT EXISTS legal_name text;
ALTER TABLE jz_departments ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active';
ALTER TABLE jz_departments ADD COLUMN IF NOT EXISTS sort_order int DEFAULT 0;
CREATE TABLE IF NOT EXISTS jz_positions (id text PRIMARY KEY, org_id text, department_id text, name text NOT NULL, code text,
  reports_to_id text, is_head boolean NOT NULL DEFAULT false, status text NOT NULL DEFAULT 'active', sort_order int DEFAULT 0);
CREATE TABLE IF NOT EXISTS jz_position_members (position_id text NOT NULL, user_id text NOT NULL, is_primary boolean NOT NULL DEFAULT false,
  PRIMARY KEY (position_id, user_id));
CREATE OR REPLACE FUNCTION jz_user_unit_ids(p_user TEXT) RETURNS SETOF TEXT LANGUAGE sql STABLE AS $$
  WITH RECURSIVE up(unit_id, direct) AS (
    SELECT department_id, TRUE FROM jz_department_members WHERE user_id = p_user
    UNION
    SELECT d.parent_id, FALSE FROM up JOIN jz_departments d ON d.id = up.unit_id WHERE d.parent_id IS NOT NULL
  )
  SELECT DISTINCT up.unit_id FROM up JOIN jz_departments d ON d.id = up.unit_id WHERE up.direct OR d.kind = 'org'
$$;
`;

/** 建临时 schema 并返回连到该 schema 的连接池 */
export async function tempSchema(prefix: string): Promise<{ pool: Pool; drop: () => Promise<void> }> {
  const schema = `${prefix}_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6)}`;
  const admin = new Pool({ connectionString: ORG_TEST_DB_URL, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  const pool = new Pool({ connectionString: ORG_TEST_DB_URL, max: 4, options: `-c search_path=${schema}` });
  return {
    pool,
    drop: async () => {
      await pool.end();
      const a = new Pool({ connectionString: ORG_TEST_DB_URL, max: 1 });
      await a.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await a.end();
    },
  };
}

/** 与 DbService.runMigrations 相同：整个文件在一个事务中执行 */
export async function migrate(pool: Pool, sql = MIGRATION): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(sql);
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK');
    throw err;
  } finally {
    c.release();
  }
}

/** DbService 中服务用到的部分（query 与 transaction），连到临时 schema */
export function dbOf(pool: Pool) {
  return {
    query: (text: string, params?: unknown[]) => pool.query(text, params as any[]),
    transaction: async <T>(fn: (c: PoolClient) => Promise<T>): Promise<T> => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  };
}
