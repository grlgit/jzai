/**
 * 组织架构重构 T1：061 迁移的静态验证（写法参照 055-migration.spec.ts）。在真实库上的执行、重复执行与存量迁移见 org-migration.pg.spec.ts。
 */
import * as fs from 'fs';
import * as path from 'path';

const SQL = fs.readFileSync(path.join(__dirname, '../../db/migrations/061_org_positions.sql'), 'utf-8');
const code = SQL.replace(/--.*$/gm, '');

describe('迁移 061_org_positions（组织架构 T1）', () => {
  it('建表、建索引与加列都可重复执行', () => {
    expect(code).not.toMatch(/CREATE (UNIQUE )?(TABLE|INDEX) (?!IF NOT EXISTS)/);
    expect(code).not.toMatch(/ADD COLUMN (?!IF NOT EXISTS)/);
    expect(code).not.toMatch(/DROP CONSTRAINT (?!IF EXISTS)/);
    for (const t of ['jz_position_categories', 'jz_positions', 'jz_position_members']) expect(code).toContain(`CREATE TABLE IF NOT EXISTS ${t}`);
  });

  it('改动前备份部门、成员与资料的组织字段', () => {
    const backup = code.indexOf('jz_departments_bak_061');
    expect(backup).toBeGreaterThan(-1);
    expect(backup).toBeLessThan(code.indexOf('ALTER TABLE jz_departments'));
    expect(code).toContain('CREATE TABLE IF NOT EXISTS jz_department_members_bak_061 AS SELECT * FROM jz_department_members');
    expect(code).toContain('CREATE TABLE IF NOT EXISTS jz_user_profiles_bak_061 AS SELECT user_id, department, position, manager_id FROM jz_user_profiles');
  });

  it('节点类型、成员来源与主岗唯一', () => {
    expect(code).toContain("CHECK (kind IN ('org', 'dept'))");
    expect(code).toContain("CHECK (source IN ('manual', 'position'))");
    expect(code).toContain('CREATE UNIQUE INDEX IF NOT EXISTS uq_position_members_primary ON jz_position_members (user_id) WHERE is_primary');
    expect(code).toContain('CONSTRAINT uq_position_members UNIQUE (position_id, user_id)');
  });

  it('slug 唯一范围改为同一上级下', () => {
    expect(code).toContain('DROP CONSTRAINT IF EXISTS jz_departments_slug_key');
    expect(code).toContain("ON jz_departments (COALESCE(parent_id, ''), slug) WHERE slug IS NOT NULL");
  });

  it('资料中的部门文本不转为成员（本人可改，会越权）', () => {
    const block = code.slice(code.indexOf('DO $$'));
    expect(block).not.toMatch(/p\.department\b/);
  });
});
