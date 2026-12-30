/**
 * 组织架构重构 T1：061 迁移在真实 PostgreSQL 上执行（空库、存量库、重复执行）。
 * 只在设置 ORG_TEST_DATABASE_URL 时运行：在该库中建临时 schema（含 001/006/013/026 中用到的最小表），结束后删除整个 schema。
 */
import { Pool } from 'pg';
import { BASE_SCHEMA, ORG_TEST_DB_URL, migrate, tempSchema } from './org-test-db';

const suite = ORG_TEST_DB_URL ? describe : describe.skip;

const count = async (pool: Pool, sql: string, params: unknown[] = []) => Number((await pool.query(sql, params)).rows[0].n);

suite('061 迁移在 PostgreSQL 上（组织架构 T1）', () => {
  jest.setTimeout(30_000);

  describe('空库', () => {
    let pool: Pool;
    let drop: () => Promise<void>;
    beforeAll(async () => {
      ({ pool, drop } = await tempSchema('org061_empty'));
      await pool.query(BASE_SCHEMA);
    });
    afterAll(async () => drop?.());

    it('C1: 执行两次无报错，只有一个默认组织；没有登记公司名时为「本公司」', async () => {
      await migrate(pool);
      await migrate(pool);
      const { rows } = await pool.query(`SELECT id, name, org_id, parent_id FROM jz_departments WHERE kind = 'org'`);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ name: '本公司', parent_id: null });
      expect(rows[0].org_id).toBe(rows[0].id);
      expect(await count(pool, 'SELECT count(*) AS n FROM jz_positions')).toBe(0);
    });
  });

  describe('存量库', () => {
    let pool: Pool;
    let drop: () => Promise<void>;
    let org: string;
    const before: Record<string, number> = {};

    beforeAll(async () => {
      ({ pool, drop } = await tempSchema('org061_data'));
      await pool.query(BASE_SCHEMA);
      await pool.query(`INSERT INTO jz_installation (company_name) VALUES ('  见智科技  ')`);
      await pool.query(`INSERT INTO jz_users (id, name, email, status) VALUES
        ('u1','甲','u1@x','active'), ('u2','乙','u2@x','active'), ('u3','丙','u3@x','disabled'),
        ('u4','丁','u4@x','active'), ('u5','戊','u5@x','active'), ('u6','己','u6@x','active')`);
      // 销售部 → 华东组；研发部；cycA ↔ cycB 成环（旧接口不防环）
      await pool.query(`INSERT INTO jz_departments (id, parent_id, name, slug) VALUES
        ('sales', NULL, '销售部', 'sales'), ('east', 'sales', '华东组', 'east'), ('rd', NULL, '研发部', 'rd'),
        ('cycA', NULL, '环A', 'cyc-a'), ('cycB', 'cycA', '环B', 'cyc-b')`);
      await pool.query(`UPDATE jz_departments SET parent_id = 'cycB' WHERE id = 'cycA'`);
      await pool.query(`INSERT INTO jz_department_members (department_id, user_id, role) VALUES
        ('east','u1','member'), ('sales','u2','head'), ('rd','u4','member'), ('sales','u4','member')`);
      // u1 只在华东组；u2 只在销售部；u3 停用、无部门；u4 两个部门；u5 只有部门文本；u6 无岗位
      await pool.query(`INSERT INTO jz_user_profiles (user_id, department, position) VALUES
        ('u1', NULL, ' 销售代表 '), ('u2', '销售部', '销售经理'), ('u3', NULL, '销售代表'),
        ('u4', '研发部', '工程师'), ('u5', '研发部', '  '), ('u6', NULL, NULL)`);
      for (const t of ['jz_departments', 'jz_department_members', 'jz_user_profiles']) before[t] = await count(pool, `SELECT count(*) AS n FROM ${t}`);
      await migrate(pool);
      org = (await pool.query(`SELECT id FROM jz_departments WHERE kind = 'org'`)).rows[0].id;
    });
    afterAll(async () => drop?.());

    it('C2: 默认组织名取登记的公司名，根部门挂到其下，org_id 正确', async () => {
      const { rows } = await pool.query(`SELECT id, name, parent_id, org_id, kind FROM jz_departments ORDER BY id`);
      const by = Object.fromEntries(rows.map(r => [r.id, r]));
      expect(by[org]).toMatchObject({ name: '见智科技', kind: 'org', org_id: org, parent_id: null });
      expect(by.sales).toMatchObject({ parent_id: org, org_id: org, kind: 'dept' });
      expect(by.rd).toMatchObject({ parent_id: org, org_id: org });
      expect(by.east).toMatchObject({ parent_id: 'sales', org_id: org });
    });

    it('C4a: 成环的部门挂到默认组织下', async () => {
      const { rows } = await pool.query(`SELECT id, parent_id, org_id FROM jz_departments WHERE id IN ('cycA','cycB') ORDER BY id`);
      expect(rows).toEqual([
        { id: 'cycA', parent_id: org, org_id: org },
        { id: 'cycB', parent_id: org, org_id: org },
      ]);
    });

    it('C3: 岗位文本转为岗位与主岗；只属于一个部门时建在该部门下', async () => {
      const { rows } = await pool.query(
        `SELECT pm.user_id, p.name, p.department_id, p.org_id, pm.is_primary FROM jz_position_members pm JOIN jz_positions p ON p.id = pm.position_id ORDER BY pm.user_id`);
      expect(rows).toEqual([
        { user_id: 'u1', name: '销售代表', department_id: 'east', org_id: org, is_primary: true },
        { user_id: 'u2', name: '销售经理', department_id: 'sales', org_id: org, is_primary: true },
        { user_id: 'u3', name: '销售代表', department_id: null, org_id: org, is_primary: true },
        { user_id: 'u4', name: '工程师', department_id: null, org_id: org, is_primary: true },
      ]);
      // 同名「销售代表」按部门区分为两个岗位
      expect(await count(pool, `SELECT count(*) AS n FROM jz_positions WHERE name = '销售代表'`)).toBe(2);
    });

    it('C3/C4: 派生成员只给组织级岗位的人加组织节点；部门文本不产生成员', async () => {
      const key = (r: any) => `${r.user_id}|${r.department_id}`;
      const { rows } = await pool.query(`SELECT department_id, user_id, role, source FROM jz_department_members`);
      expect(rows.sort((x, y) => (key(x) < key(y) ? -1 : 1))).toEqual([
        { department_id: 'east', user_id: 'u1', role: 'member', source: 'manual' },
        { department_id: 'sales', user_id: 'u2', role: 'head', source: 'manual' },
        { department_id: org, user_id: 'u3', role: 'member', source: 'position' },
        { department_id: org, user_id: 'u4', role: 'member', source: 'position' },
        { department_id: 'rd', user_id: 'u4', role: 'member', source: 'manual' },
        { department_id: 'sales', user_id: 'u4', role: 'member', source: 'manual' },
      ].sort((x, y) => (key(x) < key(y) ? -1 : 1)));
      expect(await count(pool, `SELECT count(*) AS n FROM jz_department_members WHERE user_id = 'u5'`)).toBe(0);
    });

    it('C5: 再执行一次数量不变', async () => {
      const snap = async () => Promise.all(
        ['jz_departments', 'jz_department_members', 'jz_positions', 'jz_position_members'].map(t => count(pool, `SELECT count(*) AS n FROM ${t}`)));
      const a = await snap();
      await migrate(pool);
      expect(await snap()).toEqual(a);
    });

    it('C6: jz_user_unit_ids 为直属节点与组织祖先，不含中间的部门祖先', async () => {
      const ids = async (u: string) => (await pool.query(`SELECT x AS id FROM jz_user_unit_ids($1) x ORDER BY 1`, [u])).rows.map(r => r.id);
      expect(await ids('u1')).toEqual(['east', org].sort());
      expect(await ids('u4')).toEqual(['rd', 'sales', org].sort());
      expect(await ids('u6')).toEqual([]);
      // 子组织：其下部门的成员同时属于子组织与上级组织
      await pool.query(`INSERT INTO jz_departments (id, parent_id, name, kind, org_id) VALUES ('sub', $1, '子公司', 'org', 'sub'), ('subd', 'sub', '子公司财务', 'dept', 'sub')`, [org]);
      await pool.query(`INSERT INTO jz_department_members (department_id, user_id) VALUES ('subd', 'u6')`);
      expect(await ids('u6')).toEqual(['sub', 'subd', org].sort());
    });

    it('C7: 备份表的行数与迁移前一致', async () => {
      for (const t of ['jz_departments', 'jz_department_members', 'jz_user_profiles']) {
        expect([t, await count(pool, `SELECT count(*) AS n FROM ${t}_bak_061`)]).toEqual([t, before[t]]);
      }
    });

    it('资料变更触发器：部门变更不再报错，来源取会话设置', async () => {
      await pool.query(`UPDATE jz_user_profiles SET is_first_fill = false WHERE user_id = 'u2'`);
      await pool.query(`UPDATE jz_user_profiles SET department = '销售一部' WHERE user_id = 'u2'`);
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('jz.profile_change_source', 'org', true)`);
        await c.query(`UPDATE jz_user_profiles SET department = '销售二部', position = '总监' WHERE user_id = 'u2'`);
        await c.query('COMMIT');
      } finally {
        c.release();
      }
      const { rows } = await pool.query(`SELECT field_name, new_value, change_source FROM jz_user_profile_changes WHERE user_id = 'u2' ORDER BY changed_at, field_name`);
      expect(rows).toEqual([
        { field_name: 'department', new_value: '销售一部', change_source: 'user' },
        { field_name: 'department', new_value: '销售二部', change_source: 'org' },
        { field_name: 'position', new_value: '总监', change_source: 'org' },
      ]);
    });

    it('slug：同一上级下唯一，不同上级可以同名', async () => {
      await pool.query(`INSERT INTO jz_departments (id, parent_id, name, slug, org_id) VALUES ('s1', 'sales', 'x', 'dup', $1), ('s2', 'rd', 'x', 'dup', $1)`, [org]);
      await expect(pool.query(`INSERT INTO jz_departments (id, parent_id, name, slug, org_id) VALUES ('s3', 'sales', 'y', 'dup', $1)`, [org])).rejects.toThrow(/uq_departments_parent_slug/);
      await pool.query(`INSERT INTO jz_departments (id, parent_id, name, org_id) VALUES ('s4', 'sales', '无slug', $1)`, [org]);
    });
  });
});
