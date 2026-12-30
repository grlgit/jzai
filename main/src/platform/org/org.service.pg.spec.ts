/**
 * 组织架构重构 T2：OrgService 在真实 PostgreSQL 上（树、岗位、序列、任职与成员重算、资料回写）。
 * 只在设置 ORG_TEST_DATABASE_URL 时运行；每个用例组在独立的临时 schema 中先执行 061。
 */
import { Pool } from 'pg';
import { OrgService } from './org.service';
import { BASE_SCHEMA, ORG_TEST_DB_URL, dbOf, migrate, tempSchema } from './org-test-db';

const suite = ORG_TEST_DB_URL ? describe : describe.skip;

suite('OrgService on PostgreSQL（组织架构 T2）', () => {
  jest.setTimeout(30_000);
  let pool: Pool;
  let drop: () => Promise<void>;
  let svc: OrgService;
  let org: string;

  const members = async (user: string) =>
    (await pool.query(`SELECT department_id AS d, source AS s FROM jz_department_members WHERE user_id = $1 ORDER BY 1, 2`, [user])).rows;
  const profile = async (user: string) =>
    (await pool.query(`SELECT position, department FROM jz_user_profiles WHERE user_id = $1`, [user])).rows[0];

  beforeAll(async () => {
    ({ pool, drop } = await tempSchema('org_svc'));
    await pool.query(BASE_SCHEMA);
    await pool.query(`INSERT INTO jz_installation (company_name) VALUES ('总公司')`);
    await pool.query(`INSERT INTO jz_users (id, name, email) VALUES ('u1','甲','u1@x'), ('u2','乙','u2@x'), ('u3','丙','u3@x')`);
    await pool.query(`INSERT INTO jz_user_profiles (user_id, is_first_fill) VALUES ('u1', false), ('u2', false)`);
    await migrate(pool);
    svc = new OrgService(dbOf(pool) as any);
    org = (await svc.getDefaultOrgId())!;
  });
  afterAll(async () => drop?.());

  describe('树', () => {
    it('C1: 部门不能没有上级；组织的上级不能是部门', async () => {
      await expect(svc.createUnit({ kind: 'dept', name: '无上级' })).rejects.toThrow('部门必须有上级');
      const d = await svc.createUnit({ parentId: org, name: '行政部' });
      await expect(svc.createUnit({ kind: 'org', parentId: d.id, name: '子公司' })).rejects.toThrow('组织的上级只能是组织');
      const sub = await svc.createUnit({ kind: 'org', parentId: org, name: '子公司', legalName: '某某子公司有限公司' });
      expect(sub).toMatchObject({ kind: 'org', orgId: sub.id, parentId: org, legalName: '某某子公司有限公司' });
      expect(d).toMatchObject({ kind: 'dept', orgId: org });
    });

    it('C2: 不能移到自己的子孙下；移到另一组织后子树与其中岗位的 org_id 更新，跨组织的汇报岗位与序列清除', async () => {
      const a = await svc.createUnit({ parentId: org, name: 'A' });
      const b = await svc.createUnit({ parentId: a.id, name: 'B' });
      const c = await svc.createUnit({ parentId: b.id, name: 'C' });
      await expect(svc.moveUnit(a.id, c.id)).rejects.toThrow('自己的下级');
      await expect(svc.moveUnit(a.id, a.id)).rejects.toThrow('自己下面');
      await expect(svc.moveUnit(a.id, null)).rejects.toThrow('部门必须有上级');

      const boss = await svc.createPosition({ orgId: org, name: '总经理' });
      const cat = await svc.createCategory({ orgId: org, name: '管理序列' });
      const pc = await svc.createPosition({ departmentId: c.id, name: 'C 主管', reportsToId: boss.id, categoryId: cat.id });
      expect(pc.orgId).toBe(org);

      const sub = await svc.createUnit({ kind: 'org', parentId: org, name: '子公司二' });
      await svc.moveUnit(a.id, sub.id);
      const tree = Object.fromEntries((await svc.listTree(sub.id)).map(n => [n.id, n]));
      expect(Object.keys(tree).sort()).toEqual([sub.id, a.id, b.id, c.id].sort());
      expect([tree[a.id].orgId, tree[b.id].orgId, tree[c.id].orgId]).toEqual([sub.id, sub.id, sub.id]);
      expect(tree[c.id].positionCount).toBe(1);
      expect(await svc.getPosition(pc.id)).toMatchObject({ orgId: sub.id, reportsToId: null, categoryId: null });
    });

    it('C3: 删除有下级或岗位的节点报错并给出数量；空节点可删；最后一个顶级组织不能删', async () => {
      const p = await svc.createUnit({ parentId: org, name: '待删' });
      const ch = await svc.createUnit({ parentId: p.id, name: '待删子' });
      const pos = await svc.createPosition({ departmentId: ch.id, name: '岗' });
      await expect(svc.deleteUnit(p.id)).rejects.toMatchObject({ response: { details: { blockers: { children: 1, positions: 0 } } } });
      await expect(svc.deleteUnit(ch.id)).rejects.toMatchObject({ response: { details: { blockers: { children: 0, positions: 1 } } } });
      await svc.deletePosition(pos.id);
      await svc.deleteUnit(ch.id);
      await svc.deleteUnit(p.id);
      await expect(svc.getUnit(p.id)).rejects.toThrow('不存在');

      const lone = await (async () => {
        const { rows } = await pool.query(`SELECT count(*) AS n FROM jz_departments WHERE kind = 'org' AND parent_id IS NULL`);
        return Number(rows[0].n);
      })();
      expect(lone).toBe(1);
      // 默认组织下还有节点：先报阻塞项
      await expect(svc.deleteUnit(org)).rejects.toMatchObject({ status: 409 });
    });

    it('改名后主岗任职人的资料展示值跟着变', async () => {
      const d = await svc.createUnit({ parentId: org, name: '市场部' });
      const p = await svc.createPosition({ departmentId: d.id, name: '市场专员' });
      await svc.setUserPositions('u3', [{ positionId: p.id }]);
      await svc.updateUnit(d.id, { name: '品牌部' });
      expect(await profile('u3')).toEqual({ position: '市场专员', department: '品牌部' });
      await svc.updatePosition(p.id, { name: '品牌专员' });
      expect(await profile('u3')).toEqual({ position: '品牌专员', department: '品牌部' });
      await svc.setUserPositions('u3', []);
    });

    it('同一上级下 slug 重复为 409', async () => {
      await svc.createUnit({ parentId: org, name: 'X', slug: 'same' });
      await expect(svc.createUnit({ parentId: org, name: 'Y', slug: 'same' })).rejects.toMatchObject({ status: 409 });
    });
  });

  describe('岗位与序列', () => {
    it('C4: 汇报岗位成环、跨组织报错；部门须属于指定组织', async () => {
      const p1 = await svc.createPosition({ orgId: org, name: '一级' });
      const p2 = await svc.createPosition({ orgId: org, name: '二级', reportsToId: p1.id });
      const p3 = await svc.createPosition({ orgId: org, name: '三级', reportsToId: p2.id });
      await expect(svc.updatePosition(p1.id, { reportsToId: p3.id })).rejects.toThrow('成环');
      await expect(svc.updatePosition(p1.id, { reportsToId: p1.id })).rejects.toThrow('自己');
      const other = await svc.createUnit({ kind: 'org', name: '另一家公司' });
      const q = await svc.createPosition({ orgId: other.id, name: '外部' });
      await expect(svc.updatePosition(p1.id, { reportsToId: q.id })).rejects.toThrow('同一组织');
      const od = await svc.createUnit({ parentId: other.id, name: '外部部门' });
      await expect(svc.createPosition({ orgId: org, departmentId: od.id, name: '错配' })).rejects.toThrow('不属于指定的组织');
      await expect(svc.updatePosition(p1.id, { departmentId: od.id })).rejects.toThrow('其他组织');
      await expect(svc.createPosition({ departmentId: org, name: '挂在组织' })).rejects.toThrow('须为部门');
      await expect(svc.createPosition({ name: '无归属' })).rejects.toThrow('须指定组织');
    });

    it('同组织编码唯一、同部门名称唯一；不同部门可同名', async () => {
      const d1 = await svc.createUnit({ parentId: org, name: '一部' });
      const d2 = await svc.createUnit({ parentId: org, name: '二部' });
      await svc.createPosition({ departmentId: d1.id, name: '经理', code: 'M-01' });
      await svc.createPosition({ departmentId: d2.id, name: '经理' });
      await expect(svc.createPosition({ departmentId: d1.id, name: '经理' })).rejects.toThrow('同名岗位');
      await expect(svc.createPosition({ departmentId: d2.id, name: '副经理', code: 'M-01' })).rejects.toThrow('相同编码');
      expect((await svc.listPositions({ orgId: org, keyword: '经理' })).length).toBeGreaterThanOrEqual(2);
    });

    it('岗位序列：上级不能成环、须同组织；删除后岗位的序列置空', async () => {
      const a = await svc.createCategory({ orgId: org, name: '技术' });
      const b = await svc.createCategory({ orgId: org, name: '后端', parentId: a.id });
      await expect(svc.updateCategory(a.id, { parentId: b.id })).rejects.toThrow('下级');
      const p = await svc.createPosition({ orgId: org, name: '后端工程师', categoryId: b.id });
      await svc.deleteCategory(a.id);
      expect((await svc.getPosition(p.id)).categoryId).toBeNull();
    });

    it('删除有任职人的岗位为 409', async () => {
      const p = await svc.createPosition({ orgId: org, name: '有人' });
      await svc.setUserPositions('u2', [{ positionId: p.id }]);
      await expect(svc.deletePosition(p.id)).rejects.toMatchObject({ response: { details: { blockers: { members: 1 } } } });
      await svc.setUserPositions('u2', []);
      await svc.deletePosition(p.id);
    });
  });

  describe('任职', () => {
    let sales: string;
    let rd: string;
    let rep: string;
    let eng: string;
    let ceo: string;

    beforeAll(async () => {
      sales = (await svc.createUnit({ parentId: org, name: '销售中心' })).id;
      rd = (await svc.createUnit({ parentId: org, name: '研发中心' })).id;
      rep = (await svc.createPosition({ departmentId: sales, name: '销售代表' })).id;
      eng = (await svc.createPosition({ departmentId: rd, name: '工程师' })).id;
      ceo = (await svc.createPosition({ orgId: org, name: 'CEO' })).id;
    });

    it('C5: 派生成员只增删 position 来源的行；同部门有手工成员时取消任职后仍在', async () => {
      await svc.addMember(sales, 'u1');
      await svc.setUserPositions('u1', [{ positionId: rep }, { positionId: eng, isPrimary: true }, { positionId: ceo }]);
      expect(await members('u1')).toEqual(
        [{ d: sales, s: 'manual' }, { d: rd, s: 'position' }, { d: org, s: 'position' }].sort((x, y) => (x.d < y.d ? -1 : 1)));
      await svc.setUserPositions('u1', []);
      expect(await members('u1')).toEqual([{ d: sales, s: 'manual' }]);
    });

    it('移除手工成员时仍任该部门岗位的，保留一行任职派生的成员', async () => {
      await svc.setUserPositions('u1', [{ positionId: rep }]);
      const m = (await svc.listMembers(sales)).find(x => x.userId === 'u1')!;
      expect(m.source).toBe('manual');
      await svc.removeMember(sales, m.id);
      expect(await members('u1')).toEqual([{ d: sales, s: 'position' }]);
      await svc.setUserPositions('u1', []);
      expect(await members('u1')).toEqual([]);
    });

    it('C6: 主岗多于一个报错；只有一个岗位时为主岗；不标主岗时保留原主岗；资料回写主岗', async () => {
      await expect(svc.setUserPositions('u2', [{ positionId: rep, isPrimary: true }, { positionId: eng, isPrimary: true }])).rejects.toThrow('只能有一个主岗');
      await expect(svc.setUserPositions('u2', [{ positionId: rep }, { positionId: rep }])).rejects.toThrow('不能重复');
      await expect(svc.setUserPositions('u2', [{ positionId: 'nope' }])).rejects.toThrow('岗位不存在');
      await expect(svc.setUserPositions('nobody', [])).rejects.toThrow('账户不存在');

      let a = await svc.setUserPositions('u2', [{ positionId: rep }]);
      expect(a).toEqual([expect.objectContaining({ positionId: rep, isPrimary: true, departmentId: sales, departmentName: '销售中心', orgId: org, orgName: '总公司' })]);
      expect(await profile('u2')).toEqual({ position: '销售代表', department: '销售中心' });

      a = await svc.setUserPositions('u2', [{ positionId: eng }, { positionId: rep }]);
      expect(a.find(x => x.isPrimary)!.positionId).toBe(rep);
      expect(a[0].positionId).toBe(rep);

      a = await svc.setUserPositions('u2', [{ positionId: ceo, isPrimary: true }, { positionId: eng }]);
      expect(a.map(x => [x.positionId, x.isPrimary])).toEqual([[ceo, true], [eng, false]]);
      expect(await profile('u2')).toEqual({ position: 'CEO', department: '总公司' });

      await svc.setUserPositions('u2', []);
      expect(await profile('u2')).toEqual({ position: null, department: null });
      const { rows } = await pool.query(`SELECT DISTINCT change_source FROM jz_user_profile_changes WHERE user_id = 'u2'`);
      expect(rows).toEqual([{ change_source: 'org' }]);
    });

    it('停用岗位不能新任，已任的可以保留', async () => {
      const p = await svc.createPosition({ orgId: org, name: '将停用' });
      await svc.setUserPositions('u3', [{ positionId: p.id }]);
      await svc.updatePosition(p.id, { status: 'disabled' });
      await svc.setUserPositions('u3', [{ positionId: p.id }, { positionId: rep }]);
      await expect(svc.setUserPositions('u2', [{ positionId: p.id }])).rejects.toThrow('已停用');
      await svc.setUserPositions('u3', []);
    });

    it('岗位换部门后任职人的派生成员跟着换', async () => {
      await svc.setUserPositions('u3', [{ positionId: eng }]);
      await svc.updatePosition(eng, { departmentId: sales });
      expect(await members('u3')).toEqual([{ d: sales, s: 'position' }]);
      expect(await profile('u3')).toEqual({ position: '工程师', department: '销售中心' });
      await svc.updatePosition(eng, { departmentId: null });
      expect(await members('u3')).toEqual([{ d: org, s: 'position' }]);
      await svc.setUserPositions('u3', []);
    });

    it('getAssignments：批量、主岗在前、上限 100', async () => {
      await svc.setUserPositions('u1', [{ positionId: eng }, { positionId: rep, isPrimary: true }]);
      const r = await svc.getAssignments(['u1', 'u2', 'ghost']);
      expect(r.u1.map(x => x.positionId)).toEqual([rep, eng]);
      expect(r.u2).toEqual([]);
      expect(r.ghost).toEqual([]);
      await expect(svc.getAssignments(Array.from({ length: 101 }, (_, i) => `x${i}`))).rejects.toThrow('最多 100');
      expect((await svc.listPositionMembers(rep)).map(m => [m.userId, m.isPrimary])).toEqual([['u1', true]]);
    });
  });
});
