/**
 * 钉钉 SSO（MC21；企业套件 70 §3、§4、§7）：企业内部应用的免登与设置。
 * - 设置（jz_sso_configs 的 dingtalk 行）：启用、CorpId、AgentId、AppKey、AppSecret（密文，接口只给出是否已设置）、见智地址（生成免登地址用）、
 *   用户匹配（mobile 手机号、email 邮箱、job_number 工号即见智账号、bound 只按已绑定）、匹配不到时（reject 拒绝、create 自动创建，带缺省角色与部门）；
 * - 免登（login）：核对启用与 CorpId → 取访问凭证（按 AppKey 缓存到过期前 5 分钟）→ 免登码换钉钉用户 → 已绑定的直接登录；否则取用户详情按匹配方式找见智用户
 *   （只找在用、不是集成账号与 OEM 影子用户的；找到多个时拒绝），找到后写绑定；匹配不到时按设置拒绝或自动创建；签发与口令登录相同的令牌（UserService.issueSession）；
 * - 每个 CorpId 每分钟最多 300 次免登（另有按 IP 的全局限流与接口自己的限流）；免登码、凭证与钉钉的原始响应不写日志、不返回前端；
 * - 审计：保存设置、解除绑定、免登成功与失败都写 jz_audit_log（失败记原因的代码，不记免登码）。
 */
import { Injectable, Logger, Optional } from '@nestjs/common';
import * as crypto from 'crypto';
import { DbService } from '../../db/db.service';
import { CredentialService } from '../../capability/skill/credential.service';
import { UserService } from '../../user/user.service';
import {
  DingTalkApiError,
  DingTalkHttpClient,
  type DingTalkApi,
  type DingTalkUserDetail,
} from './dingtalk.client';

export const DINGTALK_MATCH_MODES = [
  'mobile',
  'email',
  'job_number',
  'bound',
] as const;
export type DingTalkMatchMode = (typeof DINGTALK_MATCH_MODES)[number];
export interface DingTalkSsoSettings {
  enabled: boolean;
  corpId: string;
  agentId: string;
  appKey: string;
  /** AppSecret 是否已设置（不返回密钥本身） */
  secretSet: boolean;
  /** 见智地址（如 https://ai.example.com），生成免登地址用；不写时界面用浏览器当前的地址 */
  baseUrl: string;
  match: DingTalkMatchMode;
  onMissing: 'reject' | 'create';
  defaultRoleId: string | null;
  defaultDepartmentId: string | null;
  updatedBy: string | null;
  updatedAt: string | null;
}
export interface DingTalkSsoSettingsInput {
  enabled?: boolean;
  corpId?: string;
  agentId?: string;
  appKey?: string;
  /** 给出时替换；空串清除；不给出时不变 */
  appSecret?: string;
  baseUrl?: string;
  match?: string;
  onMissing?: string;
  defaultRoleId?: string | null;
  defaultDepartmentId?: string | null;
}
export type SsoLoginErrorCode =
  | 'disabled'
  | 'bad_request'
  | 'corp_mismatch'
  | 'not_configured'
  | 'rate_limited'
  | 'dingtalk_error'
  | 'no_match'
  | 'ambiguous'
  | 'account_disabled';
export class SsoLoginError extends Error {
  constructor(
    readonly code: SsoLoginErrorCode,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SsoLoginError';
  }
}
export class SsoSettingsError extends Error {
  constructor(
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = 'SsoSettingsError';
  }
}
export interface IdentityView {
  userId: string;
  userName: string | null;
  email: string | null;
  externalId: string;
  externalName: string | null;
  corpId: string;
  boundBy: string;
  boundAt: string;
  lastLoginAt: string | null;
}
const PROVIDER = 'dingtalk';
const CORP_LIMIT_PER_MINUTE = 300;
const TOKEN_EARLY_MS = 5 * 60_000;
const TEXT_MAX = 200;
const ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
/** 手机号规范化：只留数字，去掉 86 国家码（13 位且以 86 开头） */
export function normalizeMobile(v: string | null | undefined): string | null {
  const d = String(v ?? '').replace(/\D/g, '');
  if (!d) return null;
  return d.length === 13 && d.startsWith('86') ? d.slice(2) : d;
}
const clip = (v: unknown, max = TEXT_MAX) =>
  String(v ?? '')
    .trim()
    .slice(0, max);
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

@Injectable()
export class DingTalkSsoService {
  private readonly logger = new Logger(DingTalkSsoService.name);
  private readonly api: DingTalkApi;
  private readonly tokens = new Map<
    string,
    { token: string; expiresAt: number }
  >();
  private readonly corpHits = new Map<string, number[]>();
  private now: () => number = () => Date.now();
  constructor(
    private readonly db: DbService,
    private readonly credentials: CredentialService,
    private readonly users: UserService,
    @Optional() api?: DingTalkHttpClient,
  ) {
    this.api = api ?? new DingTalkHttpClient();
  }
  /** 测试用：换钉钉接口与时钟 */
  static forTest(
    db: any,
    credentials: Pick<CredentialService, 'encrypt' | 'decrypt'>,
    users: Pick<UserService, 'issueSession' | 'createUser'>,
    api: DingTalkApi,
    now?: () => number,
  ): DingTalkSsoService {
    const s = new DingTalkSsoService(
      db,
      credentials as CredentialService,
      users as UserService,
      api as DingTalkHttpClient,
    );
    if (now) s.now = now;
    return s;
  }
  // ───────────────────────────── 设置
  private async row(): Promise<{
    enabled: boolean;
    config: any;
    secret_enc: string | null;
    updated_by: string | null;
    updated_at: Date | null;
  } | null> {
    const { rows } = await this.db.query(
      'SELECT enabled, config, secret_enc, updated_by, updated_at FROM jz_sso_configs WHERE provider = $1',
      [PROVIDER],
    );
    return rows[0] ?? null;
  }
  private toSettings(
    r: Awaited<ReturnType<DingTalkSsoService['row']>>,
  ): DingTalkSsoSettings {
    const c = r?.config ?? {};
    return {
      enabled: r?.enabled === true,
      corpId: c.corpId ?? '',
      agentId: c.agentId ?? '',
      appKey: c.appKey ?? '',
      secretSet: !!r?.secret_enc,
      baseUrl: c.baseUrl ?? '',
      match: DINGTALK_MATCH_MODES.includes(c.match) ? c.match : 'mobile',
      onMissing: c.onMissing === 'create' ? 'create' : 'reject',
      defaultRoleId: c.defaultRoleId ?? null,
      defaultDepartmentId: c.defaultDepartmentId ?? null,
      updatedBy: r?.updated_by ?? null,
      updatedAt: iso(r?.updated_at),
    };
  }
  async getSettings(): Promise<DingTalkSsoSettings> {
    return this.toSettings(await this.row());
  }
  /** 免登前端要的公开信息：是否启用、CorpId 与 AppKey（Client ID，不是密钥） */
  async publicStatus(): Promise<{
    enabled: boolean;
    corpId: string | null;
    clientId: string | null;
  }> {
    const s = await this.getSettings();
    const ready = s.enabled && !!s.corpId && !!s.appKey && s.secretSet;
    return {
      enabled: ready,
      corpId: ready ? s.corpId : null,
      clientId: ready ? s.appKey : null,
    };
  }
  async saveSettings(
    input: DingTalkSsoSettingsInput,
    actor: { id: string; name: string | null },
    req?: { ip?: string; ua?: string | null },
  ): Promise<DingTalkSsoSettings> {
    const cur = await this.getSettings();
    const next = {
      corpId: input.corpId === undefined ? cur.corpId : clip(input.corpId, 128),
      agentId:
        input.agentId === undefined ? cur.agentId : clip(input.agentId, 64),
      appKey: input.appKey === undefined ? cur.appKey : clip(input.appKey, 128),
      baseUrl:
        input.baseUrl === undefined
          ? cur.baseUrl
          : clip(input.baseUrl, 300).replace(/\/+$/, ''),
      match: (input.match ?? cur.match) as DingTalkMatchMode,
      onMissing: (input.onMissing ?? cur.onMissing) as 'reject' | 'create',
      defaultRoleId:
        input.defaultRoleId === undefined
          ? cur.defaultRoleId
          : input.defaultRoleId || null,
      defaultDepartmentId:
        input.defaultDepartmentId === undefined
          ? cur.defaultDepartmentId
          : input.defaultDepartmentId || null,
    };
    const enabled = input.enabled ?? cur.enabled;
    if (next.corpId && !ID_RE.test(next.corpId))
      throw new SsoSettingsError('CorpId 只能包含字母、数字与 _ . -', 'corpId');
    if (next.appKey && !ID_RE.test(next.appKey))
      throw new SsoSettingsError('AppKey 只能包含字母、数字与 _ . -', 'appKey');
    if (next.agentId && !/^\d{1,20}$/.test(next.agentId))
      throw new SsoSettingsError('AgentId 须为数字', 'agentId');
    if (
      next.baseUrl &&
      !/^https?:\/\/[^\s/?#]+(?:\/[^\s?#]*)?$/.test(next.baseUrl)
    )
      throw new SsoSettingsError(
        '见智地址须为 http(s):// 开头的地址，如 https://ai.example.com',
        'baseUrl',
      );
    if (!DINGTALK_MATCH_MODES.includes(next.match))
      throw new SsoSettingsError(
        `用户匹配须为 ${DINGTALK_MATCH_MODES.join('、')} 之一`,
        'match',
      );
    if (next.onMissing !== 'reject' && next.onMissing !== 'create')
      throw new SsoSettingsError(
        '匹配不到时须为 reject 或 create',
        'onMissing',
      );
    let secretEnc = (await this.row())?.secret_enc ?? null;
    if (input.appSecret !== undefined) {
      const v = String(input.appSecret).trim();
      if (v.length > 256)
        throw new SsoSettingsError('AppSecret 过长', 'appSecret');
      secretEnc = v ? this.credentials.encrypt(v) : null;
    }
    if (next.onMissing === 'create') {
      if (!next.defaultRoleId)
        throw new SsoSettingsError('自动创建用户须选缺省角色', 'defaultRoleId');
      if (next.defaultRoleId === 'admin')
        throw new SsoSettingsError(
          '自动创建的用户不能是管理员',
          'defaultRoleId',
        );
      const role = (
        await this.db.query('SELECT id FROM jz_roles WHERE id = $1', [
          next.defaultRoleId,
        ])
      ).rows[0];
      if (!role)
        throw new SsoSettingsError(
          `角色 ${next.defaultRoleId} 不存在`,
          'defaultRoleId',
        );
    }
    if (next.defaultDepartmentId) {
      const dept = (
        await this.db.query('SELECT id FROM jz_departments WHERE id = $1', [
          next.defaultDepartmentId,
        ])
      ).rows[0];
      if (!dept)
        throw new SsoSettingsError(
          `部门 ${next.defaultDepartmentId} 不存在`,
          'defaultDepartmentId',
        );
    }
    if (enabled && (!next.corpId || !next.appKey || !secretEnc))
      throw new SsoSettingsError(
        '启用前须填写 CorpId、AppKey 与 AppSecret',
        'enabled',
      );
    await this.db.query(
      `INSERT INTO jz_sso_configs (provider, enabled, config, secret_enc, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (provider) DO UPDATE SET enabled = EXCLUDED.enabled, config = EXCLUDED.config, secret_enc = EXCLUDED.secret_enc, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [PROVIDER, enabled, JSON.stringify(next), secretEnc, actor.id],
    );
    this.tokens.clear();
    this.audit(
      actor.id,
      actor.name,
      'sso_settings_saved',
      actor.id,
      {
        enabled,
        corpId: next.corpId,
        appKey: next.appKey,
        secretChanged: input.appSecret !== undefined,
        match: next.match,
        onMissing: next.onMissing,
      },
      req,
    );
    return this.getSettings();
  }
  /** 测试连接：用给出的或已保存的 AppKey、AppSecret 取访问凭证 */
  async testConnection(
    input: { appKey?: string; appSecret?: string } = {},
  ): Promise<
    | { ok: true; expiresIn: number }
    | { ok: false; errcode: string; message: string }
  > {
    const r = await this.row();
    const appKey = clip(input.appKey || r?.config?.appKey, 128);
    const secret =
      input.appSecret?.trim() ||
      (r?.secret_enc ? this.credentials.decrypt(r.secret_enc) : '');
    if (!appKey || !secret)
      return {
        ok: false,
        errcode: 'not_configured',
        message: '没有 AppKey 或 AppSecret',
      };
    try {
      const t = await this.api.accessToken(appKey, secret);
      return { ok: true, expiresIn: t.expiresIn };
    } catch (err) {
      if (err instanceof DingTalkApiError)
        return { ok: false, errcode: String(err.errcode), message: err.errmsg };
      throw err;
    }
  }
  // ───────────────────────────── 免登
  private hitCorp(corpId: string): boolean {
    const t = this.now();
    const list = (this.corpHits.get(corpId) ?? []).filter(
      (x) => t - x < 60_000,
    );
    if (list.length >= CORP_LIMIT_PER_MINUTE) {
      this.corpHits.set(corpId, list);
      return false;
    }
    list.push(t);
    this.corpHits.set(corpId, list);
    return true;
  }
  private async accessToken(
    appKey: string,
    secret: string,
    fresh = false,
  ): Promise<string> {
    const key = `${appKey}:${crypto.createHash('sha256').update(secret).digest('hex').slice(0, 16)}`;
    const hit = this.tokens.get(key);
    if (!fresh && hit && hit.expiresAt > this.now()) return hit.token;
    const t = await this.api.accessToken(appKey, secret);
    this.tokens.set(key, {
      token: t.accessToken,
      expiresAt: this.now() + t.expiresIn * 1000 - TOKEN_EARLY_MS,
    });
    return t.accessToken;
  }
  /** 访问凭证失效（40014、42001）时重新取一次 */
  private async withToken<T>(
    appKey: string,
    secret: string,
    fn: (token: string) => Promise<T>,
  ): Promise<T> {
    try {
      return await fn(await this.accessToken(appKey, secret));
    } catch (err) {
      if (
        err instanceof DingTalkApiError &&
        (String(err.errcode) === '40014' || String(err.errcode) === '42001')
      )
        return fn(await this.accessToken(appKey, secret, true));
      throw err;
    }
  }
  private loginable = (alias: string) =>
    `${alias}.status <> 'disabled' AND NOT COALESCE(${alias}.is_integration, FALSE) AND NOT COALESCE(${alias}.is_oem_shadow, FALSE)`;
  /** 按匹配方式找见智用户；找到多个时 ambiguous */
  private async match(
    mode: DingTalkMatchMode,
    d: DingTalkUserDetail,
  ): Promise<any | null> {
    let rows: any[] = [];
    if (mode === 'mobile') {
      const m = normalizeMobile(d.mobile);
      if (!m) return null;
      rows = (
        await this.db.query(
          `SELECT u.* FROM jz_users u JOIN jz_user_profiles p ON p.user_id = u.id
            WHERE ${this.loginable('u')} AND regexp_replace(COALESCE(p.phone, ''), '\\D', '', 'g') IN ($1, '86' || $1) LIMIT 2`,
          [m],
        )
      ).rows;
    } else if (mode === 'email') {
      const emails = [d.email, d.orgEmail]
        .map((e) =>
          String(e ?? '')
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean);
      if (!emails.length) return null;
      rows = (
        await this.db.query(
          `SELECT u.* FROM jz_users u WHERE ${this.loginable('u')} AND lower(u.email) = ANY($1::text[]) LIMIT 2`,
          [emails],
        )
      ).rows;
    } else if (mode === 'job_number') {
      const no = String(d.jobNumber ?? '').trim();
      if (!no) return null;
      rows = (
        await this.db.query(
          `SELECT u.* FROM jz_users u WHERE ${this.loginable('u')} AND u.username = $1 LIMIT 2`,
          [no],
        )
      ).rows;
    }
    if (rows.length > 1)
      throw new SsoLoginError(
        'ambiguous',
        '钉钉账号对应了多个见智用户，请联系管理员处理',
        { mode },
      );
    return rows[0] ?? null;
  }
  /** 自动创建见智用户（缺省角色与部门）；手机号写入资料 */
  private async createUser(
    d: DingTalkUserDetail,
    s: DingTalkSsoSettings,
  ): Promise<any> {
    const name = clip(d.name || d.userid, 100);
    let email = String(d.email || d.orgEmail || '')
      .trim()
      .toLowerCase();
    if (
      !email ||
      (
        await this.db.query('SELECT 1 FROM jz_users WHERE lower(email) = $1', [
          email,
        ])
      ).rows.length
    )
      email = `dd-${d.userid}@dingtalk.local`.toLowerCase();
    const username = clip(d.jobNumber || name, 100);
    const created = await this.users.createUser(
      name,
      email,
      crypto.randomBytes(24).toString('base64url'),
      s.defaultRoleId ?? 'user',
      username,
    );
    const mobile = normalizeMobile(d.mobile);
    if (mobile)
      await this.db.query(
        'INSERT INTO jz_user_profiles (user_id, phone) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET phone = COALESCE(jz_user_profiles.phone, EXCLUDED.phone)',
        [created.id, mobile],
      );
    if (s.defaultDepartmentId)
      await this.db.query(
        "INSERT INTO jz_department_members (department_id, user_id, role) VALUES ($1, $2, 'member') ON CONFLICT (department_id, user_id) DO NOTHING",
        [s.defaultDepartmentId, created.id],
      );
    return (
      await this.db.query('SELECT * FROM jz_users WHERE id = $1', [created.id])
    ).rows[0];
  }
  /**
   * 免登：code 为钉钉 JSAPI 的免登码，corpId 为钉钉替换的 $CORPID$。成功时返回与口令登录相同的结果，另带 boundNow（这次新绑定）
   */
  async login(
    code: string,
    corpId: string,
    req?: { ip?: string; ua?: string | null },
  ) {
    const fail = (
      e: SsoLoginError,
      who?: { id: string | null; name: string | null },
    ) => {
      this.audit(
        who?.id ?? null,
        who?.name ?? null,
        'login_failed',
        null,
        { method: 'dingtalk', reason: e.code, ...(e.detail ?? {}) },
        req,
      );
      return e;
    };
    if (
      typeof code !== 'string' ||
      !/^[A-Za-z0-9_-]{4,200}$/.test(code) ||
      typeof corpId !== 'string' ||
      !ID_RE.test(corpId)
    )
      throw fail(new SsoLoginError('bad_request', '免登参数不对'));
    const r = await this.row();
    const s = this.toSettings(r);
    if (!s.enabled)
      throw fail(new SsoLoginError('disabled', '见智没有启用钉钉免登'));
    if (!s.corpId || !s.appKey || !r?.secret_enc)
      throw fail(new SsoLoginError('not_configured', '钉钉免登没有配置完整'));
    if (corpId !== s.corpId)
      throw fail(
        new SsoLoginError('corp_mismatch', '这个钉钉企业没有接入见智', {
          corpId,
        }),
      );
    if (!this.hitCorp(corpId))
      throw fail(new SsoLoginError('rate_limited', '免登过于频繁，请稍后再试'));
    const secret = this.credentials.decrypt(r.secret_enc);
    let info;
    try {
      info = await this.withToken(s.appKey, secret, (t) =>
        this.api.userInfoByCode(t, code),
      );
    } catch (err) {
      if (err instanceof DingTalkApiError)
        throw fail(
          new SsoLoginError(
            'dingtalk_error',
            `钉钉免登失败：${err.errmsg || err.errcode}`,
            { step: err.step, errcode: String(err.errcode) },
          ),
        );
      throw err;
    }
    // 已绑定：直接按绑定登录
    const bound = (
      await this.db.query(
        `SELECT u.*, i.id AS identity_id FROM jz_user_identities i JOIN jz_users u ON u.id = i.user_id WHERE i.provider = $1 AND i.corp_id = $2 AND i.external_id = $3`,
        [PROVIDER, corpId, info.userid],
      )
    ).rows[0];
    let user = bound ?? null;
    let boundNow = false;
    if (!user) {
      let detail: DingTalkUserDetail = info;
      if (s.match !== 'bound' || s.onMissing === 'create') {
        try {
          detail = {
            ...info,
            ...(await this.withToken(s.appKey, secret, (t) =>
              this.api.userDetail(t, info.userid),
            )),
          };
        } catch (err) {
          if (err instanceof DingTalkApiError)
            throw fail(
              new SsoLoginError(
                'dingtalk_error',
                `取钉钉用户信息失败：${err.errmsg || err.errcode}`,
                { step: err.step, errcode: String(err.errcode) },
              ),
            );
          throw err;
        }
      }
      let by: string = s.match;
      try {
        user = s.match === 'bound' ? null : await this.match(s.match, detail);
      } catch (e) {
        if (e instanceof SsoLoginError) throw fail(e);
        throw e;
      }
      if (!user && s.onMissing === 'create') {
        user = await this.createUser(detail, s);
        by = 'created';
      }
      if (!user)
        throw fail(
          new SsoLoginError(
            'no_match',
            '没有找到对应的见智账号，请联系管理员开通见智账号',
            { mode: s.match, externalId: info.userid },
          ),
        );
      await this.db.query(
        `INSERT INTO jz_user_identities (provider, corp_id, external_id, union_id, external_name, user_id, bound_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (provider, corp_id, external_id) DO NOTHING`,
        [
          PROVIDER,
          corpId,
          info.userid,
          detail.unionid ?? null,
          detail.name ? clip(detail.name, 100) : null,
          user.id,
          by,
        ],
      );
      boundNow = true;
    }
    if (user.status === 'disabled' || user.is_integration)
      throw fail(new SsoLoginError('account_disabled', '见智账号已停用'), {
        id: user.id,
        name: user.username ?? user.name,
      });
    await this.db.query(
      'UPDATE jz_user_identities SET last_login_at = now() WHERE provider = $1 AND corp_id = $2 AND external_id = $3',
      [PROVIDER, corpId, info.userid],
    );
    const session = await this.users.issueSession(user);
    this.audit(
      user.id,
      user.username ?? user.name,
      'login',
      user.id,
      {
        method: 'dingtalk',
        corpId,
        externalId: info.userid,
        ...(boundNow ? { bound: true } : {}),
      },
      req,
    );
    return { ...session, boundNow };
  }
  /** 设置页的选项：自动创建用户可选的角色（不含管理员）与部门（持有 cfg:sso 不一定能读用户与组织） */
  async options(): Promise<{
    roles: Array<{ id: string; name: string }>;
    departments: Array<{ id: string; name: string }>;
  }> {
    const roles = (
      await this.db.query(
        "SELECT id, name FROM jz_roles WHERE id <> 'admin' ORDER BY name",
      )
    ).rows;
    const departments = (
      await this.db.query(
        'SELECT id, name FROM jz_departments ORDER BY name LIMIT 1000',
      )
    ).rows;
    return {
      roles: roles.map((r: any) => ({ id: r.id, name: r.name ?? r.id })),
      departments: departments.map((x: any) => ({
        id: x.id,
        name: x.name ?? x.id,
      })),
    };
  }
  // ───────────────────────────── 绑定
  async listIdentities(
    opts: { keyword?: string; limit?: number; offset?: number } = {},
  ): Promise<{ items: IdentityView[]; total: number }> {
    const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 200);
    const offset = Math.max(Number(opts.offset) || 0, 0);
    const kw = clip(opts.keyword, 100);
    const where = ['i.provider = $1'];
    const params: unknown[] = [PROVIDER];
    if (kw) {
      params.push(`%${kw.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      where.push(
        `(u.name ILIKE $2 OR u.username ILIKE $2 OR u.email ILIKE $2 OR i.external_id ILIKE $2 OR i.external_name ILIKE $2)`,
      );
    }
    const total = Number(
      (
        await this.db.query(
          `SELECT count(*)::int AS n FROM jz_user_identities i JOIN jz_users u ON u.id = i.user_id WHERE ${where.join(' AND ')}`,
          params,
        )
      ).rows[0]?.n ?? 0,
    );
    const { rows } = await this.db.query(
      `SELECT i.*, u.name AS user_name, u.email FROM jz_user_identities i JOIN jz_users u ON u.id = i.user_id WHERE ${where.join(' AND ')}
        ORDER BY i.last_login_at DESC NULLS LAST, i.bound_at DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    return {
      total,
      items: rows.map((x: any) => ({
        userId: x.user_id,
        userName: x.user_name ?? null,
        email: x.email ?? null,
        externalId: x.external_id,
        externalName: x.external_name ?? null,
        corpId: x.corp_id,
        boundBy: x.bound_by,
        boundAt: iso(x.bound_at)!,
        lastLoginAt: iso(x.last_login_at),
      })),
    };
  }
  /** 解除一个见智用户的钉钉绑定；下次免登重新按匹配规则找 */
  async unbind(
    userId: string,
    actor: { id: string; name: string | null },
    req?: { ip?: string; ua?: string | null },
  ): Promise<{ removed: number }> {
    const r = await this.db.query(
      'DELETE FROM jz_user_identities WHERE provider = $1 AND user_id = $2 RETURNING external_id, corp_id',
      [PROVIDER, userId],
    );
    const removed = r.rowCount ?? r.rows.length;
    if (removed)
      this.audit(
        actor.id,
        actor.name,
        'sso_identity_unbound',
        userId,
        {
          provider: PROVIDER,
          externalIds: r.rows.map((x: any) => x.external_id),
        },
        req,
      );
    return { removed };
  }
  /** 应用查询（门面）：见智用户绑定的钉钉 userid；没有绑定时为 null */
  async externalId(
    userId: string,
  ): Promise<{
    corpId: string;
    userid: string;
    unionid: string | null;
  } | null> {
    const row = (
      await this.db.query(
        'SELECT corp_id, external_id, union_id FROM jz_user_identities WHERE provider = $1 AND user_id = $2 ORDER BY bound_at DESC LIMIT 1',
        [PROVIDER, userId],
      )
    ).rows[0];
    return row
      ? {
          corpId: row.corp_id,
          userid: row.external_id,
          unionid: row.union_id ?? null,
        }
      : null;
  }
  /**
   * 免登地址（70 §3）：{见智地址}/?dd=1&corpId=$CORPID$[&panel=…&r=…]，$CORPID$ 由钉钉替换；没有设置见智地址时为以 / 开头的相对地址
   */
  async entryUrl(
    panelId?: string | null,
    route?: string | null,
  ): Promise<string> {
    const s = await this.getSettings();
    return dingTalkEntryUrl(s.baseUrl, panelId, route);
  }
  private audit(
    userId: string | null,
    userName: string | null,
    action: string,
    resourceId: string | null,
    detail: unknown,
    req?: { ip?: string; ua?: string | null },
  ) {
    this.db
      .query(
        `INSERT INTO jz_audit_log (user_id, user_name, action, resource, resource_id, detail, ip_address, user_agent) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          userId,
          userName,
          action,
          action.startsWith('login') ? 'auth' : 'sso',
          resourceId,
          JSON.stringify(detail ?? null),
          req?.ip ?? null,
          req?.ua ?? null,
        ],
      )
      .catch((e: any) => this.logger.warn(`审计写入失败：${e.message}`));
  }
}
const PANEL_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** 免登地址（纯函数，前端与门面共用同一写法）：路由参数为 r（MC06 深链） */
export function dingTalkEntryUrl(
  baseUrl: string | null | undefined,
  panelId?: string | null,
  route?: string | null,
): string {
  const base = String(baseUrl ?? '').replace(/\/+$/, '');
  let q = 'dd=1&corpId=$CORPID$';
  if (panelId) {
    if (!PANEL_RE.test(panelId))
      throw new SsoSettingsError(
        '面板编号只能包含字母、数字、_ 与 -',
        'panelId',
      );
    q += `&panel=${encodeURIComponent(panelId)}`;
    if (route && route.length <= 512) q += `&r=${encodeURIComponent(route)}`;
  }
  return `${base}/?${q}`;
}
