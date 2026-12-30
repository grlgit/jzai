/**
 * 组织架构重构 T3：旧接口 /api/departments*（UserController）经 OrgService 后的兼容行为，在真实 PostgreSQL 上。
 * 只在设置 ORG_TEST_DATABASE_URL 时运行。
 */
import { ForbiddenException } from '@nestjs/common';
import { Pool } from 'pg';
import { UserController } from '../../user/user.controller';
import { OrgService } from './org.service';
import { BASE_SCHEMA, ORG_TEST_DB_URL, dbOf, migrate, tempSchema } from './org-test-db';

const suite = ORG_TEST_DB_URL ? describe : describe.skip;

suite('旧部门接口的兼容（组织架构 T3）', () => {
  jest.setTimeout(30_000);
  let pool: Pool;
  let drop: () => Promise<void>;
  let ctrl: UserController;
  let denied: UserController;
  let org: string;
  const req = { headers: { authorization: 'Bearer t' } };

  beforeAll(async () => {
    ({ pool, drop } = await tempSchema('org_legacy'));
    await pool.query(BASE_SCHEMA);
    await pool.query(`INSERT INTO jz_users (id, name, email) VALUES ('u1','甲','u1@x')`);
    await migrate(pool);
    const db = dbOf(pool) as any;
    const svc = new OrgService(db);
    org = (await svc.getDefaultOrgId())!;
    ctrl = new UserController({ hasPermission: () => true } as any, db, svc);
    denied = new UserController({ hasPermission: () => false } as any, db, svc);
  });
  afterAll(async () => drop?.());

  it('没有 cfg:users 时 403', async () => {
    await expect(denied.listDepartments(req)).rejects.toThrow(ForbiddenException);
    await expect(denied.createDepartment(req, { name: 'x' })).rejects.toThrow(ForbiddenException);
  });

  it('C2: 不带上级新建时挂到默认组织；同一上级下 slug 重复 409；返回原来的列名', async () => {
    const d = await ctrl.createDepartment(req, { name: '财务部', slug: 'fin' });
    expect(d).toMatchObject({ name: '财务部', slug: 'fin', parent_id: org, org_id: org, kind: 'dept' });
    await expect(ctrl.createDepartment(req, { name: '财务二部', slug: 'fin' })).rejects.toMatchObject({ status: 409 });
    const sub = await ctrl.createDepartment(req, { name: '会计组', slug: 'fin', parent_id: d.id });
    expect(sub.parent_id).toBe(d.id);
  });

  it('改为没有上级时挂到所在组织的根下；移到自己的下级 400', async () => {
    const a = await ctrl.createDepartment(req, { name: 'A' });
    const b = await ctrl.createDepartment(req, { name: 'B', parent_id: a.id });
    await expect(ctrl.updateDepartment(req, a.id, { parent_id: b.id })).rejects.toMatchObject({ status: 400 });
    const moved = await ctrl.updateDepartment(req, b.id, { parent_id: '', name: 'B2' });
    expect(moved).toMatchObject({ parent_id: org, name: 'B2' });
  });

  it('删除有下级的部门 409；成员接口经服务（任职派生的成员在移除后保留）', async () => {
    const p = await ctrl.createDepartment(req, { name: '父' });
    await ctrl.createDepartment(req, { name: '子', parent_id: p.id });
    await expect(ctrl.deleteDepartment(req, p.id)).rejects.toMatchObject({ status: 409 });

    const m = await ctrl.addDeptMember(req, p.id, { user_id: 'u1' });
    expect(m).toMatchObject({ department_id: p.id, user_id: 'u1', role: 'member' });
    const listed = await ctrl.listDeptMembers(req, p.id);
    expect(listed).toEqual([expect.objectContaining({ user_id: 'u1', source: 'manual', user_name: '甲' })]);
    await ctrl.removeDeptMember(req, p.id, m.id);
    expect(await ctrl.listDeptMembers(req, p.id)).toEqual([]);
  });
});
