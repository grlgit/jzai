/**
 * 组织架构重构 T4：授权判定在真实 PostgreSQL 上（授权给组织对其下全部部门的成员生效；授权给部门只含直属成员，与升级前一致）。
 * 覆盖 ResourceGrantService（智能体、技能、连接、面板的资源授权）、AppGrantService（应用权限）、KbAccessService（知识库）、
 * 面板侧栏的授权子查询（panel.service 中 SQL 片段与此处同形，见 panel.dual-grant.spec.ts 的形态断言）。
 * 只在设置 ORG_TEST_DATABASE_URL 时运行。
 */
import { Pool } from 'pg';
import { KbAccessService } from '../../knowledge/kb-access.service';
import { AppGrantService } from '../app-store/services/app-grant.service';
import { createUserPrincipal } from '../app-store/runtime/invocation-principal';
import { ResourceGrantService } from '../authz/resource-grant.service';
import { OrgService } from './org.service';
import { BASE_SCHEMA, ORG_TEST_DB_URL, dbOf, migrate, tempSchema } from './org-test-db';

const suite = ORG_TEST_DB_URL ? describe : describe.skip;

suite('授权判定与组织（组织架构 T4）', () => {
  jest.setTimeout(30_000);
  let pool: Pool;
  let drop: () => Promise<void>;
  let grants: ResourceGrantService;
  let appGrants: AppGrantService;
  let kb: KbAccessService;
  let org: string;
  let other: string;
  let parent: string;
  let child: string;

  const p = (id: string) => createUserPrincipal({ id, roleId: 'user', departmentIds: [], permissions: [] }, 'test');

  beforeAll(async () => {
    ({ pool, drop } = await tempSchema('org_authz'));
    await pool.query(BASE_SCHEMA);
    await pool.query(`INSERT INTO jz_roles (id, name, permissions) VALUES ('user', '用户', '{}')`);
    await pool.query(`INSERT INTO jz_users (id, name, email) VALUES ('inParent','父','a@x'), ('inChild','子','b@x'), ('orgLevel','组织级','c@x'), ('outsider','外','d@x'), ('none','无','e@x')`);
    await migrate(pool);
    await pool.query(`
      CREATE TABLE jz_resource_grants (resource_type TEXT NOT NULL, resource_id TEXT NOT NULL, sub_id TEXT NOT NULL DEFAULT '',
        target_type TEXT NOT NULL, target_id TEXT NOT NULL, level TEXT NOT NULL DEFAULT 'user', PRIMARY KEY (resource_type, resource_id, sub_id, target_type, target_id));
      CREATE TABLE jz_app_grants (app_id TEXT NOT NULL, permission_id TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL, level TEXT NOT NULL,
        UNIQUE (app_id, permission_id, target_type, target_id));
      CREATE TABLE jz_kb_categories (id TEXT PRIMARY KEY, parent_id TEXT);
      CREATE TABLE jz_kb_category_access (category_id TEXT NOT NULL, grantee_type TEXT NOT NULL, grantee_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'viewer');
      CREATE TABLE jz_workgroup_members (workgroup_id TEXT NOT NULL, user_id TEXT NOT NULL);
    `);
    const db = dbOf(pool) as any;
    const svc = new OrgService(db);
    org = (await svc.getDefaultOrgId())!;
    other = (await svc.createUnit({ kind: 'org', name: '另一家' })).id;
    parent = (await svc.createUnit({ parentId: org, name: '父部门' })).id;
    child = (await svc.createUnit({ parentId: parent, name: '子部门' })).id;
    const ceo = await svc.createPosition({ orgId: org, name: 'CEO' });
    await svc.addMember(parent, 'inParent');
    await svc.addMember(child, 'inChild');
    await svc.setUserPositions('orgLevel', [{ positionId: ceo.id }]);
    await svc.addMember((await svc.createUnit({ parentId: other, name: '外部' })).id, 'outsider');

    await pool.query(`INSERT INTO jz_resource_grants (resource_type, resource_id, target_type, target_id) VALUES
      ('agent', 'byOrg', 'department', $1), ('agent', 'byParent', 'department', $2)`, [org, parent]);
    await pool.query(`INSERT INTO jz_app_grants VALUES ('app', 'byOrg', 'department', $1, 'user'), ('app', 'byParent', 'department', $2, 'user')`, [org, parent]);
    await pool.query(`INSERT INTO jz_kb_categories VALUES ('k-org', NULL), ('k-parent', NULL)`);
    await pool.query(`INSERT INTO jz_kb_category_access VALUES ('k-org', 'department', $1, 'viewer'), ('k-parent', 'department', $2, 'viewer')`, [org, parent]);

    grants = new ResourceGrantService(db);
    // 没有安装记录：不看 default，只按授权记录判定
    appGrants = new AppGrantService(db, { findOne: async () => null } as any);
    kb = new KbAccessService(db);
  });
  afterAll(async () => drop?.());

  const users = ['inParent', 'inChild', 'orgLevel', 'outsider', 'none'];

  it('资源授权：授权给组织含子孙部门与组织直属成员；授权给父部门不含子部门', async () => {
    const byOrg = await Promise.all(users.map(u => grants.hasGrant('agent', 'byOrg', p(u))));
    const byParent = await Promise.all(users.map(u => grants.hasGrant('agent', 'byParent', p(u))));
    expect(byOrg).toEqual([true, true, true, false, false]);
    expect(byParent).toEqual([true, false, false, false, false]);
    expect([...(await grants.visibleIds('agent', p('inChild')))]).toEqual(['byOrg']);
    expect([...(await grants.visibleIds('agent', p('inParent')))].sort()).toEqual(['byOrg', 'byParent']);
    expect(await grants.visibleSubIds('agent', 'byOrg', p('orgLevel'))).toBeNull();
  });

  it('应用权限：同上', async () => {
    const byOrg = await Promise.all(users.map(u => appGrants.hasPermissionForPrincipal('app', 'byOrg', p(u))));
    const byParent = await Promise.all(users.map(u => appGrants.hasPermissionForPrincipal('app', 'byParent', p(u))));
    expect(byOrg).toEqual([true, true, true, false, false]);
    expect(byParent).toEqual([true, false, false, false, false]);
    expect(await appGrants.hasAppAccess('app', 'inChild')).toBe(true);
    expect(await appGrants.hasAppAccess('app', 'outsider')).toBe(false);
  });

  it('知识库：同上', async () => {
    const scopes = async (u: string) => {
      const r = await kb.getAccessibleScopesForUser(u);
      return r === 'ADMIN_ALL' ? r : [...r].sort();
    };
    expect(await scopes('inParent')).toEqual(['k-org', 'k-parent']);
    expect(await scopes('inChild')).toEqual(['k-org']);
    expect(await scopes('orgLevel')).toEqual(['k-org']);
    expect(await scopes('outsider')).toEqual([]);
    const withRole = await kb.getAccessibleScopesWithRole('inChild');
    expect(withRole).toEqual([{ categoryId: 'k-org', role: 'viewer' }]);
  });
});
