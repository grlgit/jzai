/**
 * 钉钉开放平台的服务端接口（MC21，企业内部应用免登）。只用到三个接口：
 * - 取应用的访问凭证：GET {oapi}/gettoken?appkey&appsecret → { errcode, errmsg, access_token, expires_in }（秒，通常 7200）；
 * - 免登码换用户：POST {oapi}/topapi/v2/user/getuserinfo?access_token { code } → { errcode, result: { userid, unionid, name } }；
 * - 用户详情：POST {oapi}/topapi/v2/user/get?access_token { userid, language } → { errcode, result: { userid, unionid, name, mobile, email, job_number, active } }。
 * errcode 不为 0 时抛 DingTalkApiError（带钉钉的错误码与说明，不含凭证与免登码）。地址可用 DINGTALK_OAPI_BASE 改（代理或测试）；
 * 每次请求 10 秒超时。接口与字段按钉钉开放平台文档《企业内部应用免登》《获取企业内部应用的 accessToken》《通过免登码获取用户信息》
 * 《查询用户详情》实现；接入真实企业时以官方文档为准核对（70 §3）。
 */
export interface DingTalkUserInfo {
  userid: string;
  unionid?: string;
  name?: string;
}
export interface DingTalkUserDetail extends DingTalkUserInfo {
  mobile?: string;
  email?: string;
  orgEmail?: string;
  jobNumber?: string;
  active?: boolean;
}
export class DingTalkApiError extends Error {
  constructor(
    readonly errcode: number | string,
    readonly errmsg: string,
    readonly step: 'token' | 'userinfo' | 'user',
  ) {
    super(`钉钉接口返回错误（${step}）：${errcode} ${errmsg}`);
    this.name = 'DingTalkApiError';
  }
}
/** 钉钉服务端接口（测试中替换为假的实现） */
export interface DingTalkApi {
  accessToken(
    appKey: string,
    appSecret: string,
  ): Promise<{ accessToken: string; expiresIn: number }>;
  userInfoByCode(accessToken: string, code: string): Promise<DingTalkUserInfo>;
  userDetail(accessToken: string, userid: string): Promise<DingTalkUserDetail>;
}
type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;
export class DingTalkHttpClient implements DingTalkApi {
  private readonly base: string;
  constructor(
    private readonly fetchFn: FetchLike = (url, init) =>
      fetch(url, init as RequestInit) as any,
    base = process.env.DINGTALK_OAPI_BASE || 'https://oapi.dingtalk.com',
  ) {
    this.base = base.replace(/\/$/, '');
  }
  private async call(
    step: DingTalkApiError['step'],
    url: string,
    body?: unknown,
  ): Promise<any> {
    let res;
    try {
      res = await this.fetchFn(url, {
        method: body === undefined ? 'GET' : 'POST',
        headers:
          body === undefined ? {} : { 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err: any) {
      throw new DingTalkApiError(
        'network',
        `访问钉钉开放平台失败（${err?.name === 'TimeoutError' ? '超时' : (err?.message ?? err)}），请确认服务器能访问 ${this.base}`,
        step,
      );
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data)
      throw new DingTalkApiError(
        `http_${res.status}`,
        '钉钉开放平台没有返回可识别的结果',
        step,
      );
    if (data.errcode !== 0 && data.errcode !== undefined)
      throw new DingTalkApiError(data.errcode, String(data.errmsg ?? ''), step);
    return data;
  }
  async accessToken(appKey: string, appSecret: string) {
    const q = new URLSearchParams({ appkey: appKey, appsecret: appSecret });
    const d = await this.call('token', `${this.base}/gettoken?${q}`);
    if (typeof d.access_token !== 'string' || !d.access_token)
      throw new DingTalkApiError('no_token', '没有返回访问凭证', 'token');
    return {
      accessToken: d.access_token,
      expiresIn: Number(d.expires_in) || 7200,
    };
  }
  async userInfoByCode(accessToken: string, code: string) {
    const d = await this.call(
      'userinfo',
      `${this.base}/topapi/v2/user/getuserinfo?access_token=${encodeURIComponent(accessToken)}`,
      { code },
    );
    const r = d.result ?? {};
    if (typeof r.userid !== 'string' || !r.userid)
      throw new DingTalkApiError(
        'no_user',
        '免登码没有对应的企业用户',
        'userinfo',
      );
    return {
      userid: r.userid,
      ...(r.unionid ? { unionid: String(r.unionid) } : {}),
      ...(r.name ? { name: String(r.name) } : {}),
    };
  }
  async userDetail(accessToken: string, userid: string) {
    const d = await this.call(
      'user',
      `${this.base}/topapi/v2/user/get?access_token=${encodeURIComponent(accessToken)}`,
      { userid, language: 'zh_CN' },
    );
    const r = d.result ?? {};
    return {
      userid: String(r.userid ?? userid),
      ...(r.unionid ? { unionid: String(r.unionid) } : {}),
      ...(r.name ? { name: String(r.name) } : {}),
      ...(r.mobile ? { mobile: String(r.mobile) } : {}),
      ...(r.email ? { email: String(r.email) } : {}),
      ...(r.org_email ? { orgEmail: String(r.org_email) } : {}),
      ...(r.job_number ? { jobNumber: String(r.job_number) } : {}),
      ...(typeof r.active === 'boolean' ? { active: r.active } : {}),
    };
  }
}
