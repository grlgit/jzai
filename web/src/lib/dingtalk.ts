/**
 * 钉钉免登（MC21；企业套件 70 §3）：在钉钉中（手机工作台、PC 客户端）打开 `/?dd=1&corpId=$CORPID$[&panel=…&r=…]` 时，
 * 取免登码（dingtalk-jsapi 的 runtime.permission.requestAuthCode，随前端打包）并换取见智的登录令牌，之后按 panel 与 r 打开深链（MC06）。
 * - 何时尝试：地址带 dd=1，或 UA 为钉钉；且服务端启用了钉钉免登（GET /api/auth/dingtalk/status）；
 * - CorpId：优先取地址中的 corpId（钉钉把 $CORPID$ 换成企业的 CorpId），没有或未替换时用服务端配置的；
 * - 免登成功后从地址中去掉 dd 与 corpId，保留其他参数（深链照常）。
 */
export const DINGTALK_FLAG_PARAM = 'dd';
export const DINGTALK_CORP_PARAM = 'corpId';
const CORP_PLACEHOLDER = '$CORPID$';
function params(search: string): Array<[string, string, string]> {
  const q = (search ?? '').replace(/^\?/, '');
  if (!q) return [];
  return q.split('&').filter(Boolean).map(part => {
    const eq = part.indexOf('=');
    const rawKey = eq < 0 ? part : part.slice(0, eq);
    const rawValue = eq < 0 ? '' : part.slice(eq + 1);
    let key = rawKey;
    let value = rawValue;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      value = decodeURIComponent(rawValue.replace(/\+/g, ' '));
    } catch { /* 保留原样 */ }
    return [key, value, part];
  });
}
/** 是否为钉钉中打开的免登地址：带 dd=1，或在钉钉客户端中（UA 含 DingTalk） */
export function isDingTalkEntry(search: string, userAgent: string): boolean {
  return params(search).some(([k, v]) => k === DINGTALK_FLAG_PARAM && v === '1') || /DingTalk/i.test(userAgent ?? '');
}
/** 地址中的 CorpId（钉钉已替换 $CORPID$ 时）；没有或未替换时为 null */
export function corpIdFromSearch(search: string): string | null {
  const v = params(search).find(([k]) => k === DINGTALK_CORP_PARAM)?.[1] ?? '';
  return v && v !== CORP_PLACEHOLDER && /^[A-Za-z0-9_.-]{1,128}$/.test(v) ? v : null;
}
/** 去掉 dd 与 corpId，保留其他参数及其原始编码；返回带开头 ? 的查询串，没有参数时为空串 */
export function stripDingTalkParams(search: string): string {
  const kept = params(search).filter(([k]) => k !== DINGTALK_FLAG_PARAM && k !== DINGTALK_CORP_PARAM).map(([, , raw]) => raw);
  return kept.length ? `?${kept.join('&')}` : '';
}
/** 免登地址（与服务端 dingTalkEntryUrl 同一写法）：{见智地址}/?dd=1&corpId=$CORPID$[&panel=…&r=…] */
export function dingTalkEntryUrl(baseUrl: string, panelId?: string | null, route?: string | null): string {
  const base = (baseUrl ?? '').replace(/\/+$/, '');
  let q = `dd=1&corpId=${CORP_PLACEHOLDER}`;
  if (panelId && /^[A-Za-z0-9_-]{1,64}$/.test(panelId)) {
    q += `&panel=${encodeURIComponent(panelId)}`;
    if (route && route.length <= 512) q += `&r=${encodeURIComponent(route)}`;
  }
  return `${base}/?${q}`;
}
export interface DingTalkStatus {
  enabled: boolean;
  corpId: string | null;
  clientId: string | null;
}
/** 免登失败的说明（服务端的 reason → 给用户看的话；没有时用服务端的 message） */
export function dingTalkFailureText(reason: string | undefined, message: string | undefined): string {
  switch (reason) {
    case 'no_match':
      return '没有找到对应的见智账号，请联系管理员开通见智账号';
    case 'account_disabled':
      return '见智账号已停用，请联系管理员';
    case 'corp_mismatch':
      return '这个钉钉企业没有接入见智';
    case 'rate_limited':
      return '免登过于频繁，请稍后再试';
    case 'disabled':
      return '见智没有启用钉钉免登';
    default:
      return message || '钉钉免登失败';
  }
}
/** 在钉钉中取免登码（5 分钟内有效、只能用一次）；不在钉钉中时抛错 */
interface DdLike {
  env?: { platform?: string };
  runtime: { permission: { requestAuthCode(p: { corpId: string }): Promise<{ code?: string }> } };
}
export async function requestDingTalkCode(corpId: string): Promise<string> {
  const mod = (await import('dingtalk-jsapi')) as unknown as DdLike & { default?: DdLike };
  const dd = mod.default ?? mod;
  if (dd?.env?.platform === 'notInDingTalk') throw new Error('请在钉钉中打开');
  const r = await dd.runtime.permission.requestAuthCode({ corpId });
  if (!r?.code) throw new Error('钉钉没有返回免登码');
  return String(r.code);
}
