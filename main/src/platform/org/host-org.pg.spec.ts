/**
 * 组织架构重构 T5：首方门面的组织查询在 061 之后的真实库上（岗位编号与旧名称、组织条件、within 组织、上下级新规则、组织树与任职）。
 * 旧语义的回归见 app-platform.host.spec.ts（48 T-W-02、44 T-S3-09）。只在设置 ORG_TEST_DATABASE_URL 时运行。
 */
import { Pool } from 'pg';
import { listOrgUsers, managerChains, managersOf, orgTree, searchOrg, userAssignments } from '../app-store/services/host-org';
import { OrgService } from './org.service';
import { BASE_SCHEMA, ORG_TEST_DB_URL, dbOf, migrate, tempSchema } from './org-test-db';

const suite = ORG_TEST_DB_URL ? describe : describe.skip;

suite('组织查询（组织架构 T5）', () => {
  jest.setTimeout(30_000);
  let pool: Pool;
  let drop: () => Promise<void>;
  let db: ReturnType<typeof dbOf>;
  let svc: OrgService;
  const id: Record<string, string> = {};

  /**
   * 集团 G（组织）
   * ├─ 总经办 GM（部门）：岗位 CEO（负责人岗位，ceo）
   * ├─ 销售中心 S（部门）：岗位 销售总监（负责人岗位，汇报 CEO；dir）、销售代表（汇报 销售总监；rep1、rep2、multi 兼岗）
   * │   └─ 华东组 SE（部门，没有负责人）：岗位 华东专员（没有汇报岗位；east）
   * ├─ 研发中心 R（部门，head_user_id 为 rdh）：岗位 工程师（multi 主岗）
   * └─ 子公司 C（组织）：组织级岗位 子公司总经理（负责人岗位；cgm）；财务部 CF：岗位 会计（acc）
   */
  beforeAll(async () => {
    ({ pool, drop } = await tempSchema('org_host'));
    await pool.query(BASE_SCHEMA);
    await pool.query(`INSERT INTO jz_installation (company_name) VALUES ('集团')`);
    const users = ['ceo', 'dir', 'rep1', 'rep2', 'east', 'rdh', 'multi', 'cgm', 'acc', 'gone', 'mgr'];
    await pool.query(`INSERT INTO jz_users (id, name, email, status) SELECT u, u, u || '@x', CASE WHEN u = 'gone' THEN 'disabled' ELSE 'active' END FROM unnest($1::text[]) u`, [users]);
    await migrate(pool);
    db = dbOf(pool);
    svc = new OrgService(db as any);
    id.G = (await svc.getDefaultOrgId())!;
    id.GM = (await svc.createUnit({ parentId: id.G, name: '总经办' })).id;
    id.S = (await svc.createUnit({ parentId: id.G, name: '销售中心' })).id;
    id.SE = (await svc.createUnit({ parentId: id.S, name: '华东组' })).id;
    id.R = (await svc.createUnit({ parentId: id.G, name: '研发中心', headUserId: 'rdh' })).id;
    id.C = (await svc.createUnit({ kind: 'org', parentId: id.G, name: '子公司' })).id;
    id.CF = (await svc.createUnit({ parentId: id.C, name: '财务部' })).id;
    id.pCEO = (await svc.createPosition({ departmentId: id.GM, name: 'CEO', isHead: true })).id;
    id.pDir = (await svc.createPosition({ departmentId: id.S, name: '销售总监', isHead: true, reportsToId: id.pCEO })).id;
    id.pRep = (await svc.createPosition({ departmentId: id.S, name: '销售代表', reportsToId: id.pDir })).id;
    id.pEast = (await svc.createPosition({ departmentId: id.SE, name: '华东专员' })).id;
    id.pEng = (await svc.createPosition({ departmentId: id.R, name: '工程师' })).id;
    id.pCgm = (await svc.createPosition({ orgId: id.C, name: '子公司总经理', isHead: true })).id;
    id.pAcc = (await svc.createPosition({ departmentId: id.CF, name: '会计' })).id;
    const assign: Array<[string, string[]]> = [
      ['ceo', [id.pCEO]], ['dir', [id.pDir]], ['rep1', [id.pRep]], ['rep2', [id.pRep]], ['east', [id.pEast]],
      ['multi', [id.pEng, id.pRep]], ['cgm', [id.pCgm]], ['acc', [id.pAcc]], ['gone', [id.pRep]],
    ];
    for (const [u, ps] of assign) await svc.setUserPositions(u, ps.map(positionId => ({ positionId })));
    await svc.addMember(id.R, 'rdh');
  });
  afterAll(async () => drop?.());

  const users = async (q: any) => (await listOrgUsers(db, q)).userIds;

  it('C1: 岗位按编号与旧名称都能找到人（不含停用账户）；停用的岗位不再匹配', async () => {
    expect(await users({ positions: [id.pRep] })).toEqual(['multi', 'rep1', 'rep2']);
    expect(await users({ positions: ['销售代表'] })).toEqual(['multi', 'rep1', 'rep2']);
    await svc.updatePosition(id.pEast, { status: 'disabled' });
    expect(await users({ positions: [id.pEast] })).toEqual([]);
    await svc.updatePosition(id.pEast, { status: 'active' });
  });

  it('C2: 组织条件返回整棵子树的成员（含子组织与组织级岗位的人）；within 组织总是含子树', async () => {
    expect(await users({ orgs: [id.C] })).toEqual(['acc', 'cgm']);
    // 集团下在用的 9 人（停用的 gone、不在任何部门的 mgr 不算）
    expect(await users({ orgs: [id.G] })).toEqual(['acc', 'ceo', 'cgm', 'dir', 'east', 'multi', 'rdh', 'rep1', 'rep2']);
    expect(await users({ orgs: [id.S] })).toEqual([]); // 不是组织
    expect(await users({ positions: [id.pRep, id.pAcc], within: { departmentIds: [id.C] } })).toEqual(['acc']);
    // 部门的 within 不带 includeSub 时只看直属
    expect(await users({ positions: [id.pEast, id.pRep], within: { departmentIds: [id.S] } })).toEqual(['multi', 'rep1', 'rep2']);
  });

  it('负责人：负责人岗位的任职人算部门负责人（组织级负责人岗位记在组织上）', async () => {
    expect(await users({ departments: [{ id: id.S, heads: true }] })).toEqual(['dir']);
    expect(await users({ departments: [{ id: id.CF, heads: true, up: 1 }] })).toEqual(['cgm']);
    expect(await users({ departments: [{ id: id.R, heads: true }] })).toEqual(['rdh']);
  });

  it('C3: 上级——手工上级优先；其次汇报岗位；其次部门负责人，没有或本人是负责人时逐级向上', async () => {
    expect(await managersOf(db, ['rep1', 'dir', 'ceo', 'east', 'acc', 'cgm', 'rdh', 'mgr'])).toEqual({
      rep1: ['dir'], // 汇报岗位 销售总监
      dir: ['ceo'], // 汇报岗位 CEO
      ceo: [], // 总经办的负责人是本人，集团没有负责人
      east: ['dir'], // 华东组没有负责人，向上到销售中心
      acc: ['cgm'], // 财务部没有负责人，向上到子公司（组织级负责人岗位）
      cgm: [], // 子公司负责人是本人，向上集团没有负责人
      rdh: [], // 研发中心负责人是本人
      mgr: [],
    });
    await pool.query(`INSERT INTO jz_user_profiles (user_id, manager_id) VALUES ('rep1', 'mgr') ON CONFLICT (user_id) DO UPDATE SET manager_id = 'mgr'`);
    expect((await managersOf(db, ['rep1'])).rep1).toEqual(['mgr']);
    await pool.query(`UPDATE jz_user_profiles SET manager_id = NULL WHERE user_id = 'rep1'`);
  });

  it('C3: 多岗按主岗计算，可按 positionIds 指定岗位；第 N 级上级逐级展开', async () => {
    expect((await managersOf(db, ['multi'])).multi).toEqual(['rdh']); // 主岗 工程师 → 研发中心负责人
    expect((await managersOf(db, ['multi'], { positionIds: { multi: id.pRep } })).multi).toEqual(['dir']);
    // 没有在任的岗位时忽略，按主岗
    expect((await managersOf(db, ['multi'], { positionIds: { multi: id.pAcc } })).multi).toEqual(['rdh']);
    expect(await managerChains(db, ['multi', 'rep1'], 3, { positionIds: { multi: id.pRep } })).toEqual({
      multi: [['dir'], ['ceo']],
      rep1: [['dir'], ['ceo']],
    });
    expect(await managerChains(db, ['multi'], 3)).toEqual({ multi: [['rdh']] });
    await expect(managerChains(db, ['multi'], 2, { positionIds: { multi: '' } as any })).rejects.toThrow('positionIds.multi');
  });

  it('C4: searchOrg——组织、岗位条目字段；用户的任职与组织', async () => {
    const orgs = await searchOrg(db, { kind: 'org' });
    expect(orgs.items.map(i => i.name).sort()).toEqual(['子公司', '集团'].sort());
    const p = (await searchOrg(db, { kind: 'position', keyword: '会计' })).items;
    expect(p).toEqual([{ id: id.pAcc, name: '会计', orgId: id.C, orgName: '子公司', departmentId: id.CF, departmentName: '财务部', userCount: 1, active: true }]);
    const u = (await searchOrg(db, { kind: 'user', ids: ['multi', 'cgm'] })).items;
    expect(u.find(x => x.id === 'multi')).toMatchObject({
      position: '工程师', departmentIds: [id.R, id.S].sort(), orgIds: [id.G],
      positions: [{ id: id.pEng, name: '工程师', isPrimary: true }, { id: id.pRep, name: '销售代表', isPrimary: false }],
    });
    // 组织级岗位的人：不算部门成员，组织含子公司与集团
    expect(u.find(x => x.id === 'cgm')).toMatchObject({ departmentIds: [], orgIds: [id.C, id.G].sort() });
  });

  it('C5: 组织树按组织取；任职批量取，上限 100', async () => {
    const all = await orgTree(db);
    expect(all.items.length).toBe(7);
    expect(all.truncated).toBe(false);
    const sub = await orgTree(db, { orgId: id.C });
    expect(sub.items.map(i => [i.name, i.kind, i.orgId])).toEqual(expect.arrayContaining([['子公司', 'org', id.C], ['财务部', 'dept', id.C]]));
    expect(sub.items).toHaveLength(2);
    const a = await userAssignments(db, ['multi', 'nobody']);
    expect(a.multi.map(x => [x.positionName, x.isPrimary])).toEqual([['工程师', true], ['销售代表', false]]);
    expect(a.nobody).toEqual([]);
    await expect(userAssignments(db, Array.from({ length: 101 }, (_, i) => `u${i}`))).rejects.toThrow('At most 100 users');
  });
});
