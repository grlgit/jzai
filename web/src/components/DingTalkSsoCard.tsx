'use client';
/**
 * 设置 → 三方扩展 → 钉钉 SSO（MC21；企业套件 70 §4）：钉钉企业内部应用的免登设置、测试连接、免登地址与绑定列表。
 * 权限：sys:admin 或 cfg:sso。AppSecret 只显示是否已设置，修改时重新输入。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '@/hooks/useAuth';
import { getMainUrl } from '@/lib/env';
import { confirmDialog } from '@/components/AppDialog';
import { dingTalkEntryUrl } from '@/lib/dingtalk';
const MAIN_URL = getMainUrl();
type Match = 'mobile' | 'email' | 'job_number' | 'bound';
interface Settings {
  enabled: boolean;
  corpId: string;
  agentId: string;
  appKey: string;
  secretSet: boolean;
  baseUrl: string;
  match: Match;
  onMissing: 'reject' | 'create';
  defaultRoleId: string | null;
  defaultDepartmentId: string | null;
  updatedBy: string | null;
  updatedAt: string | null;
}
interface Identity {
  userId: string;
  userName: string | null;
  email: string | null;
  externalId: string;
  externalName: string | null;
  boundBy: string;
  boundAt: string;
  lastLoginAt: string | null;
}
const MATCH_LABELS: Record<Match, string> = { mobile: '按手机号（见智用户资料中的手机）', email: '按邮箱', job_number: '按工号（与见智账号相同）', bound: '只按已绑定的钉钉账号' };
const BOUND_BY: Record<string, string> = { mobile: '手机号', email: '邮箱', job_number: '工号', created: '自动创建' };
const input = 'w-full border border-gray-200 rounded px-2 py-1.5 text-xs focus:outline-none focus:border-indigo-400';
const label = 'block text-xs text-gray-500 mb-1';
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- 接口的结果按页面用到的字段读取
async function json(r: Response): Promise<any> {
  const t = await r.text();
  try {
    return t ? JSON.parse(t) : {};
  } catch {
    return {};
  }
}
const time = (v: string | null) => (v ? new Date(v).toLocaleString() : '—');
export default function DingTalkSsoCard(props: { panels?: Array<{ id: string; name: string }> }) {
  const { token } = useAuth();
  const [s, setS] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Partial<Settings> & { appSecret?: string }>({});
  const [options, setOptions] = useState<{ roles: Array<{ id: string; name: string }>; departments: Array<{ id: string; name: string }> }>({ roles: [], departments: [] });
  const [ids, setIds] = useState<{ items: Identity[]; total: number }>({ items: [], total: 0 });
  const [keyword, setKeyword] = useState('');
  const [msg, setMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState('');
  const [route, setRoute] = useState('');
  const headers = useMemo(() => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }), [token]);
  const loadIdentities = useCallback(
    async (kw = keyword) => {
      if (!token) return;
      const r = await fetch(`${MAIN_URL}/api/settings/sso/dingtalk/identities?limit=100${kw ? `&keyword=${encodeURIComponent(kw)}` : ''}`, { headers });
      if (r.ok) setIds(await json(r));
    },
    [token, headers, keyword],
  );
  const load = useCallback(async () => {
    if (!token) return;
    const [a, b] = await Promise.all([fetch(`${MAIN_URL}/api/settings/sso/dingtalk`, { headers }), fetch(`${MAIN_URL}/api/settings/sso/dingtalk/options`, { headers })]);
    if (a.ok) {
      setS(await json(a));
      setDraft({});
    } else setMsg({ tone: 'err', text: (await json(a)).message || '读取设置失败' });
    if (b.ok) setOptions(await json(b));
    await loadIdentities('');
  }, [token, headers, loadIdentities]);
  useEffect(() => {
    // 进入时读取设置（外部数据）
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    // 只在进入时读取
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);
  if (!s) return <div className="text-xs text-gray-400">{msg?.text ?? '加载中…'}</div>;
  const v = { ...s, ...draft } as Settings & { appSecret?: string };
  const set = (patch: Partial<Settings> & { appSecret?: string }) => setDraft(d => ({ ...d, ...patch }));
  const dirty = Object.keys(draft).length > 0;
  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await fetch(`${MAIN_URL}/api/settings/sso/dingtalk`, { method: 'PUT', headers, body: JSON.stringify(draft) });
      const d = await json(r);
      if (!r.ok) setMsg({ tone: 'err', text: d.message || '保存失败' });
      else {
        setS(d);
        setDraft({});
        setMsg({ tone: 'ok', text: '已保存' });
      }
    } finally {
      setBusy(false);
    }
  };
  const test = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const body = draft.appSecret || draft.appKey ? { appKey: v.appKey, appSecret: draft.appSecret } : {};
      const r = await fetch(`${MAIN_URL}/api/settings/sso/dingtalk/test`, { method: 'POST', headers, body: JSON.stringify(body) });
      const d = await json(r);
      if (r.ok && d.ok) setMsg({ tone: 'ok', text: `连接成功：取到访问凭证（${Math.round(d.expiresIn / 60)} 分钟有效）` });
      else setMsg({ tone: 'err', text: d.ok === false ? `连接失败：${d.errcode} ${d.message}` : d.message || '连接失败' });
    } finally {
      setBusy(false);
    }
  };
  const unbind = async (i: Identity) => {
    if (!(await confirmDialog(`解除「${i.userName ?? i.userId}」与钉钉账号 ${i.externalId} 的绑定？下次免登将重新按匹配规则查找。`, { danger: true }))) return;
    const r = await fetch(`${MAIN_URL}/api/settings/sso/dingtalk/identities/${encodeURIComponent(i.userId)}`, { method: 'DELETE', headers });
    if (r.ok) await loadIdentities();
    else setMsg({ tone: 'err', text: (await json(r)).message || '解除绑定失败' });
  };
  const base = v.baseUrl || (typeof window !== 'undefined' ? window.location.origin : '');
  const url = dingTalkEntryUrl(base, panel || null, route || null);
  return (
    <div className="space-y-5 text-xs" data-testid="dingtalk-sso">
      <section className="border border-gray-200 rounded-lg p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <div className="text-sm font-medium text-gray-800">钉钉企业内部应用免登</div>
            <div className="text-gray-400 mt-0.5">在钉钉中打开见智或应用面板的地址时，不输密码即以对应的见智用户登录。服务器须能访问 oapi.dingtalk.com。</div>
          </div>
          <label className="flex items-center gap-2">
            <input type="checkbox" data-field="enabled" checked={v.enabled} onChange={e => set({ enabled: e.target.checked })} />
            启用
          </label>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={label}>CorpId</label>
            <input className={input} data-field="corpId" value={v.corpId} onChange={e => set({ corpId: e.target.value.trim() })} placeholder="ding…" />
          </div>
          <div>
            <label className={label}>AgentId</label>
            <input className={input} data-field="agentId" value={v.agentId} onChange={e => set({ agentId: e.target.value.trim() })} placeholder="企业内部应用的 AgentId" />
          </div>
          <div>
            <label className={label}>AppKey（Client ID）</label>
            <input className={input} data-field="appKey" value={v.appKey} onChange={e => set({ appKey: e.target.value.trim() })} />
          </div>
          <div>
            <label className={label}>AppSecret（Client Secret）{s.secretSet ? '：已设置，留空不修改' : '：未设置'}</label>
            <input className={input} data-field="appSecret" type="password" autoComplete="new-password" value={draft.appSecret ?? ''} onChange={e => set({ appSecret: e.target.value })} placeholder={s.secretSet ? '••••••（重新输入以修改）' : ''} />
          </div>
          <div className="col-span-2">
            <label className={label}>见智地址（生成免登地址用；不填时用当前浏览器的地址 {typeof window !== 'undefined' ? window.location.origin : ''}）</label>
            <input className={input} data-field="baseUrl" value={v.baseUrl} onChange={e => set({ baseUrl: e.target.value.trim() })} placeholder="https://ai.example.com" />
          </div>
          <div>
            <label className={label}>用户匹配（首次匹配成功后记下绑定，之后按绑定）</label>
            <select className={input} data-field="match" value={v.match} onChange={e => set({ match: e.target.value as Match })}>
              {(Object.keys(MATCH_LABELS) as Match[]).map(k => (
                <option key={k} value={k}>
                  {MATCH_LABELS[k]}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={label}>匹配不到时</label>
            <select className={input} data-field="onMissing" value={v.onMissing} onChange={e => set({ onMissing: e.target.value as 'reject' | 'create' })}>
              <option value="reject">拒绝并提示「请联系管理员开通见智账号」</option>
              <option value="create">自动创建见智用户</option>
            </select>
          </div>
          {v.onMissing === 'create' && (
            <>
              <div>
                <label className={label}>自动创建的用户的角色</label>
                <select className={input} data-field="defaultRoleId" value={v.defaultRoleId ?? ''} onChange={e => set({ defaultRoleId: e.target.value || null })}>
                  <option value="">请选择</option>
                  {options.roles.map(r => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={label}>自动创建的用户的部门（可不选）</label>
                <select className={input} data-field="defaultDepartmentId" value={v.defaultDepartmentId ?? ''} onChange={e => set({ defaultDepartmentId: e.target.value || null })}>
                  <option value="">不加入部门</option>
                  {options.departments.map(d => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
              </div>
            </>
          )}
        </div>
        {msg && <div className={msg.tone === 'ok' ? 'text-green-600' : 'text-red-500'} data-testid="dingtalk-sso-msg">{msg.text}</div>}
        <div className="flex gap-2">
          <button className="px-3 py-1.5 rounded bg-indigo-500 text-white disabled:opacity-50" data-action="save" disabled={!dirty || busy} onClick={() => void save()}>
            保存
          </button>
          <button className="px-3 py-1.5 rounded border border-gray-200 text-gray-600 disabled:opacity-50" data-action="test" disabled={busy || !(v.appKey && (s.secretSet || draft.appSecret))} onClick={() => void test()}>
            测试连接
          </button>
          {dirty && (
            <button className="px-3 py-1.5 rounded text-gray-400" onClick={() => setDraft({})}>
              放弃修改
            </button>
          )}
          {s.updatedAt && <span className="text-gray-400 self-center">最近保存：{time(s.updatedAt)}（{s.updatedBy}）</span>}
        </div>
      </section>
      <section className="border border-gray-200 rounded-lg p-4 space-y-2">
        <div className="text-sm font-medium text-gray-800">免登地址</div>
        <div className="text-gray-400">配置到钉钉工作台的应用首页（或消息、待办中的链接）。钉钉会把 $CORPID$ 换成企业的 CorpId。</div>
        <div className="flex gap-2">
          <select className={`${input} w-56`} data-field="entryPanel" value={panel} onChange={e => setPanel(e.target.value)}>
            <option value="">见智首页</option>
            {(props.panels ?? []).map(p => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <input className={input} data-field="entryRoute" value={route} disabled={!panel} onChange={e => setRoute(e.target.value)} placeholder="面板内的路由（可不填），如 /tasks" />
        </div>
        <div className="flex gap-2 items-center">
          <code className="flex-1 bg-gray-50 border border-gray-100 rounded px-2 py-1.5 break-all" data-testid="dingtalk-entry-url">
            {url}
          </code>
          <button className="px-3 py-1.5 rounded border border-gray-200 text-gray-600" data-action="copy-url" onClick={() => void navigator.clipboard?.writeText(url)}>
            复制
          </button>
        </div>
      </section>
      <section className="border border-gray-200 rounded-lg p-4 space-y-2">
        <div className="flex items-center justify-between">
          <div className="text-sm font-medium text-gray-800">已绑定的账号（{ids.total}）</div>
          <input
            className={`${input} w-56`}
            value={keyword}
            placeholder="按姓名、账号、邮箱或钉钉 userid 查找"
            onChange={e => setKeyword(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') void loadIdentities(keyword);
            }}
          />
        </div>
        {ids.items.length === 0 ? (
          <div className="text-gray-400">还没有绑定的账号</div>
        ) : (
          <table className="w-full" data-testid="dingtalk-identities">
            <thead>
              <tr className="text-left text-gray-400">
                <th className="py-1">见智用户</th>
                <th>钉钉 userid</th>
                <th>绑定方式</th>
                <th>绑定时间</th>
                <th>最近免登</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {ids.items.map(i => (
                <tr key={`${i.userId}:${i.externalId}`} className="border-t border-gray-100">
                  <td className="py-1.5">
                    {i.userName ?? i.userId}
                    {i.email ? <span className="text-gray-400"> · {i.email}</span> : null}
                  </td>
                  <td>
                    {i.externalId}
                    {i.externalName ? <span className="text-gray-400">（{i.externalName}）</span> : null}
                  </td>
                  <td>{BOUND_BY[i.boundBy] ?? i.boundBy}</td>
                  <td>{time(i.boundAt)}</td>
                  <td>{time(i.lastLoginAt)}</td>
                  <td className="text-right">
                    <button className="text-red-500" data-action="unbind" onClick={() => void unbind(i)}>
                      解除绑定
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
