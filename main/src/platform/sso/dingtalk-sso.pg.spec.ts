/**
 * MC21 钉钉 SSO（企业套件 70 T-P-29、T-P-30）：DingTalkSsoService 在真实 PostgreSQL 上验证，钉钉接口为假的实现（不访问钉钉）——
 * 设置（AppSecret 加密、只给出是否已设置、启用的前提、自动创建的角色）；免登（CorpId 不符、没有启用、按手机号匹配并绑定、之后按绑定、
 * 匹配不到时拒绝或自动创建、多个用户同号时拒绝、停用的用户、访问凭证缓存与失效重取、按 CorpId 限流）；绑定列表、解除绑定、门面查询与免登地址；审计。
 * 只在设置 SSO_TEST_DATABASE_URL 时运行：在该库中建临时 schema（最小的 jz_users、jz_roles、jz_user_profiles、jz_departments、
 * jz_department_members、jz_audit_log），执行两次 058 迁移，结束后删除整个 schema。
 */
import * as fs from 'fs';
import * as path from 'path';
import * as jwt from 'jsonwebtoken';
import { Pool } from 'pg';
import { UserService } from '../../user/user.service';
import {
  DingTalkApiError,
  type DingTalkApi,
  type DingTalkUserDetail,
} from './dingtalk.client';
import {
  DingTalkSsoService,
  SsoLoginError,
  SsoSettingsError,
  dingTalkEntryUrl,
  normalizeMobile,
} from './dingtalk-sso.service';
const DB_URL = process.env.SSO_TEST_DATABASE_URL;
const suite = DB_URL ? describe : describe.skip;
const MIGRATION = fs.readFileSync(
  path.join(__dirname, '../../db/migrations/058_dingtalk_sso.sql'),
  'utf-8',
);
const CORP = 'ding_corp_1';
/** 假的钉钉：免登码 → 钉钉用户；记下调用 */
class FakeDingTalk implements DingTalkApi {
  calls: string[] = [];
  tokenNo = 0;
  users = new Map<string, DingTalkUserDetail>();
  codes = new Map<string, string>();
  expireNext = false;
  async accessToken(appKey: string, appSecret: string) {
    this.calls.push(`token:${appKey}`);
    if (appSecret !== 'sec-1')
      throw new DingTalkApiError(40089, '不合法的corpid或corpsecret', 'token');
    return { accessToken: `tk${++this.tokenNo}`, expiresIn: 7200 };
  }
  async userInfoByCode(token: string, code: string) {
    this.calls.push(`userinfo:${token}`);
    if (this.expireNext) {
      this.expireNext = false;
      throw new DingTalkApiError(40014, '不合法的access_token', 'userinfo');
    }
    const id = this.codes.get(code);
    if (!id)
      throw new DingTalkApiError(40078, '不存在的临时授权码', 'userinfo');
    const u = this.users.get(id)!;
    return {
      userid: u.userid,
      ...(u.unionid ? { unionid: u.unionid } : {}),
      ...(u.name ? { name: u.name } : {}),
    };
  }
  async userDetail(token: string, userid: string) {
    this.calls.push(`user:${token}`);
    return this.users.get(userid)!;
  }
}
suite('DingTalkSsoService on PostgreSQL（MC21 / T-P-29、T-P-30）', () => {
  jest.setTimeout(30_000);
  const schema = `sso_test_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6)}`;
  let pool: Pool;
  let db: any;
  let api: FakeDingTalk;
  let svc: DingTalkSsoService;
  let clock = 1_000_000;
  const credentials = {
    encrypt: (v: string) => `enc:${Buffer.from(v).toString('base64')}`,
    decrypt: (v: string) => Buffer.from(v.slice(4), 'base64').toString(),
  };
  const admin = { id: 'admin', name: 'admin' };
  const q = async (sql: string, params?: unknown[]) =>
    (await pool.query(sql, params as any[])).rows;
  const code = (userid: string) => {
    const c = `code${Math.random().toString(36).slice(2, 10)}`;
    api.codes.set(c, userid);
    return c;
  };
  const err = async (p: Promise<unknown>) => {
    const e = await p.catch((x) => x);
    expect(e).toBeInstanceOf(SsoLoginError);
    return (e as SsoLoginError).code;
  };
  beforeAll(async () => {
    const root = new Pool({ connectionString: DB_URL, max: 1 });
    await root.query(`CREATE SCHEMA ${schema}`);
    await root.end();
    pool = new Pool({
      connectionString: DB_URL,
      max: 4,
      options: `-c search_path=${schema}`,
    });
    await pool.query(`CREATE TABLE jz_users (id TEXT PRIMARY KEY, name TEXT, username TEXT, email TEXT UNIQUE NOT NULL, password TEXT NOT NULL, role_id TEXT DEFAULT 'user',
      status TEXT DEFAULT 'active', is_integration BOOLEAN NOT NULL DEFAULT FALSE, is_oem_shadow BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ DEFAULT now(), last_login_at TIMESTAMPTZ, password_changed BOOLEAN NOT NULL DEFAULT TRUE)`);
    await pool.query(
      `CREATE TABLE jz_roles (id TEXT PRIMARY KEY, name TEXT, description TEXT, permissions TEXT[], is_system BOOLEAN DEFAULT FALSE)`,
    );
    await pool.query(
      `CREATE TABLE jz_user_profiles (id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text, user_id TEXT NOT NULL UNIQUE REFERENCES jz_users(id) ON DELETE CASCADE, phone TEXT)`,
    );
    await pool.query(
      `CREATE TABLE jz_departments (id TEXT PRIMARY KEY, name TEXT)`,
    );
    await pool.query(
      `CREATE TABLE jz_department_members (id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text, department_id TEXT NOT NULL REFERENCES jz_departments(id), user_id TEXT NOT NULL REFERENCES jz_users(id), role TEXT NOT NULL DEFAULT 'member', UNIQUE (department_id, user_id))`,
    );
    await pool.query(
      `CREATE TABLE jz_audit_log (id SERIAL PRIMARY KEY, user_id TEXT, user_name TEXT, action TEXT, resource TEXT, resource_id TEXT, detail JSONB, ip_address TEXT, user_agent TEXT, created_at TIMESTAMPTZ DEFAULT now())`,
    );
    await pool.query(
      `INSERT INTO jz_roles (id, name, permissions) VALUES ('user', '普通用户', ARRAY['chat:use','nav:apps']), ('admin', '管理员', ARRAY['sys:admin']), ('staff', '员工', ARRAY['chat:use'])`,
    );
    await pool.query(
      `INSERT INTO jz_departments (id, name) VALUES ('d-sales', '销售部')`,
    );
    await pool.query(`INSERT INTO jz_users (id, name, username, email, password) VALUES ('u-zs', '张三', 'zs001', 'zs@x.com', 'x'), ('u-ls', '李四', 'ls002', 'ls@x.com', 'x'),
      ('u-w1', '王五', 'w1', 'w1@x.com', 'x'), ('u-w2', '王五二', 'w2', 'w2@x.com', 'x'), ('u-off', '停用', 'off', 'off@x.com', 'x')`);
    await pool.query(
      `UPDATE jz_users SET status = 'disabled' WHERE id = 'u-off'`,
    );
    await pool.query(
      `INSERT INTO jz_user_profiles (user_id, phone) VALUES ('u-zs', '138-0000-0001'), ('u-ls', '+86 13800000002'), ('u-w1', '13800000003'), ('u-w2', '8613800000003'), ('u-off', '13800000004')`,
    );
    await pool.query(MIGRATION);
    await pool.query(MIGRATION);
    db = {
      query: (text: string, params?: unknown[]) =>
        pool.query(text, params as any[]),
    };
    api = new FakeDingTalk();
    api.users.set('dd-zs', {
      userid: 'dd-zs',
      unionid: 'un-zs',
      name: '张三',
      mobile: '13800000001',
      jobNumber: 'zs001',
    });
    api.users.set('dd-ls', {
      userid: 'dd-ls',
      name: '李四',
      mobile: '13800000002',
      email: 'LS@x.com',
    });
    api.users.set('dd-w', {
      userid: 'dd-w',
      name: '王五',
      mobile: '13800000003',
    });
    api.users.set('dd-off', {
      userid: 'dd-off',
      name: '停用',
      mobile: '13800000004',
    });
    api.users.set('dd-new', {
      userid: 'dd-new',
      unionid: 'un-new',
      name: '赵六',
      mobile: '+86 139 0000 0009',
      jobNumber: 'z006',
    });
    svc = DingTalkSsoService.forTest(
      db,
      credentials,
      new UserService(db, { isAvailable: false } as any),
      api,
      () => clock,
    );
  });
  afterAll(async () => {
    await pool?.end();
    const root = new Pool({ connectionString: DB_URL, max: 1 });
    await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await root.end();
  });
  it('设置：AppSecret 加密保存、只给出是否已设置；启用须填完；自动创建须选非管理员的角色；测试连接', async () => {
    expect(await svc.getSettings()).toMatchObject({
      enabled: false,
      secretSet: false,
      match: 'mobile',
      onMissing: 'reject',
    });
    await expect(
      svc.saveSettings({ enabled: true, corpId: CORP, appKey: 'key-1' }, admin),
    ).rejects.toThrow(SsoSettingsError);
    await expect(
      svc.saveSettings({ corpId: 'bad corp' }, admin),
    ).rejects.toThrow('CorpId');
    await expect(
      svc.saveSettings({ onMissing: 'create', defaultRoleId: 'admin' }, admin),
    ).rejects.toThrow('不能是管理员');
    await expect(
      svc.saveSettings({ onMissing: 'create', defaultRoleId: 'nope' }, admin),
    ).rejects.toThrow('不存在');
    const s = await svc.saveSettings(
      {
        enabled: true,
        corpId: CORP,
        agentId: '123456',
        appKey: 'key-1',
        appSecret: 'sec-1',
        baseUrl: 'https://ai.example.com/',
      },
      admin,
    );
    expect(s).toMatchObject({
      enabled: true,
      corpId: CORP,
      agentId: '123456',
      appKey: 'key-1',
      secretSet: true,
      baseUrl: 'https://ai.example.com',
      updatedBy: 'admin',
    });
    expect(JSON.stringify(s)).not.toContain('sec-1');
    const [row] = await q(
      "SELECT secret_enc, config FROM jz_sso_configs WHERE provider = 'dingtalk'",
    );
    expect([
      row.secret_enc.startsWith('enc:'),
      JSON.stringify(row.config).includes('sec-1'),
    ]).toEqual([true, false]);
    // 不给 appSecret 时不变
    expect(
      (await svc.saveSettings({ agentId: '654321' }, admin)).secretSet,
    ).toBe(true);
    expect(await svc.publicStatus()).toEqual({
      enabled: true,
      corpId: CORP,
      clientId: 'key-1',
    });
    expect(await svc.testConnection()).toEqual({ ok: true, expiresIn: 7200 });
    expect(
      await svc.testConnection({ appKey: 'key-1', appSecret: 'wrong' }),
    ).toEqual({
      ok: false,
      errcode: '40089',
      message: '不合法的corpid或corpsecret',
    });
    expect(
      (
        await q(
          "SELECT action FROM jz_audit_log WHERE action = 'sso_settings_saved'",
        )
      ).length,
    ).toBe(2);
  });
  it('免登：参数与 CorpId 不符拒绝；按手机号匹配（去掉 86 与分隔符）并绑定，之后按绑定；访问凭证缓存', async () => {
    expect(await err(svc.login('x', CORP))).toBe('bad_request');
    expect(await err(svc.login(code('dd-zs'), 'other_corp'))).toBe(
      'corp_mismatch',
    );
    api.calls = [];
    const r = await svc.login(code('dd-zs'), CORP, {
      ip: '1.2.3.4',
      ua: 'DingTalk',
    });
    expect([r.user.id, r.boundNow, typeof r.accessToken]).toEqual([
      'u-zs',
      true,
      'string',
    ]);
    expect((jwt.decode(r.accessToken) as any).id).toBe('u-zs');
    expect(
      await q(
        "SELECT user_id, external_id, union_id, bound_by, last_login_at IS NOT NULL AS used FROM jz_user_identities WHERE external_id = 'dd-zs'",
      ),
    ).toEqual([
      {
        user_id: 'u-zs',
        external_id: 'dd-zs',
        union_id: 'un-zs',
        bound_by: 'mobile',
        used: true,
      },
    ]);
    // 李四：资料中为 +86 13800000002
    expect((await svc.login(code('dd-ls'), CORP)).user.id).toBe('u-ls');
    // 张三第二次：按绑定，不再取用户详情；访问凭证用缓存
    api.calls = [];
    const again = await svc.login(code('dd-zs'), CORP);
    expect([again.user.id, again.boundNow]).toEqual(['u-zs', false]);
    // 测试连接取的凭证不缓存（tk1），免登取的缓存（tk2）
    expect(api.calls).toEqual(['userinfo:tk2']);
    // 访问凭证失效（40014）时重新取一次
    api.expireNext = true;
    api.calls = [];
    expect((await svc.login(code('dd-zs'), CORP)).user.id).toBe('u-zs');
    expect(api.calls).toEqual(['userinfo:tk2', 'token:key-1', 'userinfo:tk3']);
    const audit = await q(
      "SELECT action, user_id, detail FROM jz_audit_log WHERE resource = 'auth' ORDER BY id",
    );
    expect(
      audit
        .filter((a) => a.action === 'login_failed')
        .map((a) => a.detail.reason),
    ).toEqual(['bad_request', 'corp_mismatch']);
    expect(
      audit
        .filter((a) => a.action === 'login')
        .map((a) => [a.user_id, a.detail.method]),
    ).toEqual(expect.arrayContaining([['u-zs', 'dingtalk']]));
    expect(JSON.stringify(audit)).not.toMatch(/code[a-z0-9]{8}/);
  });
  it('免登：多个见智用户同一手机号、停用的用户、匹配不到时拒绝；钉钉返回错误', async () => {
    expect(await err(svc.login(code('dd-w'), CORP))).toBe('ambiguous');
    expect(await err(svc.login(code('dd-off'), CORP))).toBe('no_match');
    expect(await err(svc.login(code('dd-new'), CORP))).toBe('no_match');
    expect(await err(svc.login('code-unknown', CORP))).toBe('dingtalk_error');
    // 已绑定的用户被停用后拒绝
    await pool.query(
      "UPDATE jz_users SET status = 'disabled' WHERE id = 'u-ls'",
    );
    expect(await err(svc.login(code('dd-ls'), CORP))).toBe('account_disabled');
    await pool.query("UPDATE jz_users SET status = 'active' WHERE id = 'u-ls'");
  });
  it('按邮箱、按工号（见智账号）、只按绑定；匹配不到时自动创建（缺省角色与部门，手机号写入资料）', async () => {
    await pool.query(
      "DELETE FROM jz_user_identities WHERE external_id = 'dd-ls'",
    );
    await svc.saveSettings({ match: 'email' }, admin);
    expect((await svc.login(code('dd-ls'), CORP)).user.id).toBe('u-ls');
    await pool.query(
      "DELETE FROM jz_user_identities WHERE external_id = 'dd-zs'",
    );
    await svc.saveSettings({ match: 'job_number' }, admin);
    expect((await svc.login(code('dd-zs'), CORP)).user.id).toBe('u-zs');
    await svc.saveSettings({ match: 'bound' }, admin);
    expect((await svc.login(code('dd-zs'), CORP)).user.id).toBe('u-zs');
    expect(await err(svc.login(code('dd-w'), CORP))).toBe('no_match');
    await svc.saveSettings(
      {
        match: 'mobile',
        onMissing: 'create',
        defaultRoleId: 'staff',
        defaultDepartmentId: 'd-sales',
      },
      admin,
    );
    const r = await svc.login(code('dd-new'), CORP);
    expect([
      r.user.name,
      r.user.username,
      r.user.email,
      r.user.role.id,
      r.boundNow,
    ]).toEqual(['赵六', 'z006', 'dd-dd-new@dingtalk.local', 'staff', true]);
    expect(
      await q('SELECT phone FROM jz_user_profiles WHERE user_id = $1', [
        r.user.id,
      ]),
    ).toEqual([{ phone: '13900000009' }]);
    expect(
      await q(
        'SELECT department_id FROM jz_department_members WHERE user_id = $1',
        [r.user.id],
      ),
    ).toEqual([{ department_id: 'd-sales' }]);
    expect(
      (
        await q(
          "SELECT bound_by FROM jz_user_identities WHERE external_id = 'dd-new'",
        )
      )[0].bound_by,
    ).toBe('created');
    // 第二次按绑定，不再创建
    expect((await svc.login(code('dd-new'), CORP)).user.id).toBe(r.user.id);
    expect(
      Number(
        (await q("SELECT count(*) AS n FROM jz_users WHERE name = '赵六'"))[0]
          .n,
      ),
    ).toBe(1);
    await svc.saveSettings({ onMissing: 'reject' }, admin);
  });
  it('绑定列表、解除绑定（之后重新按匹配规则）、门面查询、免登地址；没有启用时拒绝；按 CorpId 限流', async () => {
    const list = await svc.listIdentities({ keyword: '张' });
    expect(list.items.map((i) => [i.userId, i.externalId, i.boundBy])).toEqual([
      ['u-zs', 'dd-zs', 'job_number'],
    ]);
    expect(await svc.externalId('u-zs')).toEqual({
      corpId: CORP,
      userid: 'dd-zs',
      unionid: 'un-zs',
    });
    expect(await svc.unbind('u-zs', admin)).toEqual({ removed: 1 });
    expect(await svc.externalId('u-zs')).toBeNull();
    expect((await svc.login(code('dd-zs'), CORP)).boundNow).toBe(true);
    expect(
      (
        await q(
          "SELECT action FROM jz_audit_log WHERE action = 'sso_identity_unbound'",
        )
      ).length,
    ).toBe(1);
    expect(await svc.entryUrl('io_jzai_esuite_tasks', '/t/1?a=b')).toBe(
      'https://ai.example.com/?dd=1&corpId=$CORPID$&panel=io_jzai_esuite_tasks&r=%2Ft%2F1%3Fa%3Db',
    );
    expect(dingTalkEntryUrl('', null)).toBe('/?dd=1&corpId=$CORPID$');
    expect(() => dingTalkEntryUrl('', 'bad panel')).toThrow(SsoSettingsError);
    expect([
      normalizeMobile('+86 138-0000-0001'),
      normalizeMobile('8613800000001'),
      normalizeMobile(''),
      normalizeMobile('12345'),
    ]).toEqual(['13800000001', '13800000001', null, '12345']);
    // 限流：同一 CorpId 每分钟 300 次
    for (let i = 0; i < 300; i++)
      await svc.login(code('dd-zs'), CORP).catch(() => undefined);
    expect(await err(svc.login(code('dd-zs'), CORP))).toBe('rate_limited');
    clock += 61_000;
    expect((await svc.login(code('dd-zs'), CORP)).user.id).toBe('u-zs');
    await svc.saveSettings({ enabled: false }, admin);
    expect(await err(svc.login(code('dd-zs'), CORP))).toBe('disabled');
    expect(await svc.publicStatus()).toEqual({
      enabled: false,
      corpId: null,
      clientId: null,
    });
  });
});
