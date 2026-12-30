'use client';

/**
 * 组织架构（组织架构重构 T6，设计 §6）：左侧为组织与部门树（层级不限），右侧为所选节点的属性、移动、岗位与成员。
 * 组织的上级只能是组织或为空；部门必须在组织或部门下。删除有下级或岗位的节点时服务端拒绝，这里列出阻塞项。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { confirmDialog } from '@/components/AppDialog';
import {
  type OrgNode, type Position, type UnitKind, type UnitMember, OrgApiError, buildTree, inputCls, labelCls, orgApi, pathName, subtreeIds,
} from './orgApi';

interface UserOption { id: string; name: string; email: string }

interface Form {
  name: string;
  code: string;
  legalName: string;
  creditCode: string;
  headUserId: string;
  status: 'active' | 'disabled';
  sortOrder: string;
}

const emptyForm: Form = { name: '', code: '', legalName: '', creditCode: '', headUserId: '', status: 'active', sortOrder: '0' };

export default function OrgTreePanel({ users }: { users: UserOption[] }) {
  const [nodes, setNodes] = useState<OrgNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');
  const flash = useCallback((m: string) => { setMsg(m); setTimeout(() => setMsg(''), 3000); }, []);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const [selId, setSelId] = useState<string | null>(null);
  /** 新建：上级与类型；为 null 时是在编辑所选节点 */
  const [creating, setCreating] = useState<{ parentId: string | null; kind: UnitKind } | null>(null);
  const [form, setForm] = useState<Form>(emptyForm);
  const [moveTo, setMoveTo] = useState('');
  const [members, setMembers] = useState<UnitMember[]>([]);
  const [positions, setPositions] = useState<Position[]>([]);
  const [addUser, setAddUser] = useState('');
  const [addRole, setAddRole] = useState('member');

  const sel = useMemo(() => nodes.find(n => n.id === selId) ?? null, [nodes, selId]);
  const tree = useMemo(() => buildTree(nodes), [nodes]);

  const load = useCallback(async () => {
    try { setNodes(await orgApi<OrgNode[]>('org/tree')); } catch (e) { flash(`!加载失败：${(e as Error).message}`); }
    setLoading(false);
  }, [flash]);
  useEffect(() => {
    // 进入时读取组织树（外部数据）
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const loadDetail = useCallback(async (n: OrgNode) => {
    try {
      const [m, p] = await Promise.all([
        orgApi<UnitMember[]>(`org/units/${n.id}/members`),
        orgApi<Position[]>(n.kind === 'dept'
          ? `org/positions?departmentId=${encodeURIComponent(n.id)}&includeDisabled=true`
          : `org/positions?orgId=${encodeURIComponent(n.id)}&includeDisabled=true`),
      ]);
      setMembers(m);
      setPositions(n.kind === 'dept' ? p : p.filter(x => !x.departmentId));
    } catch { setMembers([]); setPositions([]); }
  }, []);

  const select = (n: OrgNode) => {
    setSelId(n.id);
    setCreating(null);
    setForm({
      name: n.name, code: n.code ?? '', legalName: n.legalName ?? '', creditCode: n.creditCode ?? '', headUserId: n.headUserId ?? '',
      status: n.status, sortOrder: String(n.sortOrder ?? 0),
    });
    setMoveTo(n.parentId ?? '');
    loadDetail(n);
  };

  const startCreate = (parentId: string | null, kind: UnitKind) => {
    setCreating({ parentId, kind });
    setForm(emptyForm);
  };

  const save = async () => {
    if (!form.name.trim()) { flash('!名称不能为空'); return; }
    const kind = creating ? creating.kind : sel!.kind;
    const body = {
      name: form.name.trim(), code: form.code.trim() || null, headUserId: form.headUserId || null, status: form.status,
      sortOrder: Number.parseInt(form.sortOrder, 10) || 0,
      ...(kind === 'org' ? { legalName: form.legalName.trim() || null, creditCode: form.creditCode.trim() || null } : {}),
    };
    try {
      if (creating) {
        const saved = await orgApi<OrgNode>('org/units', { method: 'POST', body: { ...body, kind: creating.kind, parentId: creating.parentId } });
        flash(creating.kind === 'org' ? '组织已创建' : '部门已创建');
        if (creating.parentId) setCollapsed(c => { const s = new Set(c); s.delete(creating.parentId!); return s; });
        setCreating(null);
        await load();
        setSelId(saved.id);
        select({ ...saved, positionCount: 0, memberCount: 0 });
      } else if (sel) {
        await orgApi(`org/units/${sel.id}`, { method: 'PUT', body });
        flash('已保存');
        await load();
      }
    } catch (e) { flash(`!${(e as Error).message}`); }
  };

  const move = async () => {
    if (!sel) return;
    const target = moveTo || null;
    if (target === (sel.parentId ?? null)) return;
    try {
      await orgApi(`org/units/${sel.id}/move`, { method: 'POST', body: { parentId: target } });
      flash(`已移到「${target ? pathName(nodes, target) : '顶级'}」下`);
      await load();
    } catch (e) { flash(`!${(e as Error).message}`); }
  };

  const remove = async () => {
    if (!sel) return;
    if (!(await confirmDialog(`删除「${sel.name}」？其中手工加入的成员关系一并删除。`, { danger: true }))) return;
    try {
      await orgApi(`org/units/${sel.id}`, { method: 'DELETE' });
      flash('已删除');
      setSelId(null);
      await load();
    } catch (e) {
      const b = e instanceof OrgApiError ? e.blockers : undefined;
      flash(`!${(e as Error).message}${b ? '（请先移走或删除下级与岗位）' : ''}`);
    }
  };

  const addMember = async () => {
    if (!sel || !addUser) return;
    try {
      await orgApi(`org/units/${sel.id}/members`, { method: 'POST', body: { userId: addUser, role: addRole } });
      setAddUser('');
      await loadDetail(sel);
      await load();
    } catch (e) { flash(`!${(e as Error).message}`); }
  };

  const removeMember = async (m: UnitMember) => {
    if (!sel) return;
    try {
      await orgApi(`org/units/${sel.id}/members/${m.id}`, { method: 'DELETE' });
      await loadDetail(sel);
      await load();
    } catch (e) { flash(`!${(e as Error).message}`); }
  };

  // 可移到的上级：排除自己与下级；组织只能在组织下或顶级，部门可在任何节点下
  const moveTargets = useMemo(() => {
    if (!sel) return [];
    const banned = subtreeIds(nodes, sel.id);
    return nodes.filter(n => !banned.has(n.id) && (sel.kind === 'dept' || n.kind === 'org'));
  }, [nodes, sel]);

  const toggle = (id: string) => setCollapsed(c => { const s = new Set(c); if (s.has(id)) s.delete(id); else s.add(id); return s; });

  const renderNode = (n: OrgNode, depth: number): React.ReactNode => {
    const kids = tree.childrenOf(n.id);
    const open = !collapsed.has(n.id);
    return (
      <div key={n.id}>
        <div
          className={`flex items-center gap-1 py-1.5 pr-2 border-b border-gray-100 text-sm cursor-pointer ${selId === n.id ? 'bg-indigo-50 text-indigo-600' : 'text-gray-700 hover:bg-gray-50'}`}
          style={{ paddingLeft: `${8 + depth * 16}px` }}
          onClick={() => select(n)}
        >
          <button type="button" onClick={e => { e.stopPropagation(); toggle(n.id); }} className={`w-4 text-gray-400 text-[10px] ${kids.length ? '' : 'invisible'}`}>
            {open ? '▾' : '▸'}
          </button>
          <span className={`text-[10px] px-1 rounded ${n.kind === 'org' ? 'bg-amber-50 text-amber-600' : 'bg-gray-100 text-gray-500'}`}>{n.kind === 'org' ? '组织' : '部门'}</span>
          <span className={`truncate ${n.status === 'disabled' ? 'line-through text-gray-400' : ''}`}>{n.name}</span>
          <span className="ml-auto text-[10px] text-gray-400 shrink-0">{n.memberCount}人</span>
        </div>
        {open && kids.map(c => renderNode(c, depth + 1))}
      </div>
    );
  };

  if (loading && !nodes.length) return <div className="text-gray-400 text-sm py-8 text-center">加载中...</div>;

  const editingKind: UnitKind | null = creating ? creating.kind : sel?.kind ?? null;
  const headName = (id: string | null) => users.find(u => u.id === id)?.name;

  return (
    <div>
      {msg && <div className={`fixed top-6 right-6 z-50 px-4 py-2 rounded-lg text-sm shadow-lg ${msg.startsWith('!') ? 'bg-red-600 text-white' : 'bg-gray-900 text-white'}`}>{msg.startsWith('!') ? msg.slice(1) : msg}</div>}
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-sm font-semibold text-gray-800">组织架构</h3>
        <button onClick={() => startCreate(null, 'org')} className="text-xs text-indigo-600 hover:text-indigo-700">+ 新建组织（法人）</button>
      </div>
      <div className="flex border border-gray-200 rounded-lg overflow-hidden" style={{ height: 520 }}>
        <div className="w-64 border-r border-gray-200 overflow-y-auto bg-gray-50/30">
          {tree.roots.length === 0 && <div className="py-6 text-center text-gray-400 text-xs">暂无组织</div>}
          {tree.roots.map(n => renderNode(n, 0))}
        </div>
        <div className="flex-1 overflow-y-auto p-4">
          {!editingKind ? (
            <div className="h-full flex items-center justify-center text-gray-400 text-xs">选择左侧的组织或部门</div>
          ) : (
            <div className="space-y-4">
              <div className="text-xs text-gray-400">
                {creating
                  ? `新建${creating.kind === 'org' ? '组织' : '部门'}${creating.parentId ? `，上级：${pathName(nodes, creating.parentId)}` : '（顶级）'}`
                  : pathName(nodes, sel!.id)}
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={labelCls}>{editingKind === 'org' ? '组织名称' : '部门名称'}</label>
                  <input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} className={inputCls} />
                </div>
                <div>
                  <label className={labelCls}>编码</label>
                  <input value={form.code} onChange={e => setForm(f => ({ ...f, code: e.target.value }))} className={inputCls} />
                </div>
                {editingKind === 'org' && (
                  <>
                    <div>
                      <label className={labelCls}>法人全称</label>
                      <input value={form.legalName} onChange={e => setForm(f => ({ ...f, legalName: e.target.value }))} className={inputCls} />
                    </div>
                    <div>
                      <label className={labelCls}>统一社会信用代码</label>
                      <input value={form.creditCode} onChange={e => setForm(f => ({ ...f, creditCode: e.target.value }))} className={inputCls} />
                    </div>
                  </>
                )}
                <div>
                  <label className={labelCls}>负责人（也可在岗位中设负责人岗位）</label>
                  <select value={form.headUserId} onChange={e => setForm(f => ({ ...f, headUserId: e.target.value }))} className={inputCls}>
                    <option value="">无</option>
                    {users.map(u => <option key={u.id} value={u.id}>{u.name}（{u.email}）</option>)}
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className={labelCls}>状态</label>
                    <select value={form.status} onChange={e => setForm(f => ({ ...f, status: e.target.value as Form['status'] }))} className={inputCls}>
                      <option value="active">在用</option>
                      <option value="disabled">停用</option>
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>排序</label>
                    <input value={form.sortOrder} onChange={e => setForm(f => ({ ...f, sortOrder: e.target.value }))} className={inputCls} inputMode="numeric" />
                  </div>
                </div>
              </div>
              <div className="flex gap-2 items-center">
                <button onClick={save} className="bg-indigo-600 text-white px-3 py-1 rounded text-xs hover:bg-indigo-700">{creating ? '创建' : '保存'}</button>
                {creating && <button onClick={() => setCreating(null)} className="text-gray-500 text-xs">取消</button>}
                {sel && !creating && (
                  <>
                    <button onClick={() => startCreate(sel.id, 'dept')} className="text-xs text-indigo-600">+ 下级部门</button>
                    {sel.kind === 'org' && <button onClick={() => startCreate(sel.id, 'org')} className="text-xs text-indigo-600">+ 子组织</button>}
                    <button onClick={remove} className="text-red-500 text-xs ml-auto">删除</button>
                  </>
                )}
              </div>

              {sel && !creating && (
                <>
                  <div className="pt-3 border-t border-gray-200 flex items-end gap-2">
                    <div className="flex-1">
                      <label className={labelCls}>移动到（上级）</label>
                      <select value={moveTo} onChange={e => setMoveTo(e.target.value)} className={inputCls}>
                        {sel.kind === 'org' && <option value="">顶级</option>}
                        {moveTargets.map(n => <option key={n.id} value={n.id}>{pathName(nodes, n.id)}</option>)}
                      </select>
                    </div>
                    <button onClick={move} disabled={(moveTo || null) === (sel.parentId ?? null)} className="px-3 py-1 text-xs border border-gray-200 rounded disabled:text-gray-300">移动</button>
                  </div>

                  <div className="pt-3 border-t border-gray-200">
                    <span className="text-xs font-medium text-gray-600 block mb-1">
                      {sel.kind === 'org' ? '组织级岗位' : '岗位'}（{positions.length}）<span className="text-gray-400 font-normal ml-1">在「岗位」页签中维护</span>
                    </span>
                    <div className="flex flex-wrap gap-1">
                      {positions.length === 0 && <span className="text-xs text-gray-400">无</span>}
                      {positions.map(p => (
                        <span key={p.id} className={`px-2 py-0.5 rounded text-xs ${p.status === 'disabled' ? 'bg-gray-100 text-gray-400 line-through' : 'bg-indigo-50 text-indigo-600'}`}>
                          {p.name}{p.isHead ? '（负责人）' : ''} · {p.memberCount ?? 0}人
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="pt-3 border-t border-gray-200">
                    <span className="text-xs font-medium text-gray-600 block mb-1">直属成员（{members.length}）{sel.headUserId && <span className="text-gray-400 font-normal ml-1">负责人：{headName(sel.headUserId) ?? sel.headUserId}</span>}</span>
                    <div className="space-y-1 mb-2 max-h-44 overflow-y-auto">
                      {members.map(m => (
                        <div key={m.id} className="flex items-center justify-between px-2 py-1 bg-gray-50 rounded text-xs">
                          <span className="text-gray-700">{m.name} <span className="text-gray-400">({m.email})</span></span>
                          <div className="flex items-center gap-1">
                            <span className={`px-1 rounded text-[10px] ${m.source === 'position' ? 'bg-green-50 text-green-600' : 'bg-gray-100 text-gray-500'}`}>{m.source === 'position' ? '任职' : '手工'}</span>
                            {m.role !== 'member' && <span className="px-1 rounded text-[10px] bg-amber-50 text-amber-600">{m.role === 'head' ? '负责人' : '编辑'}</span>}
                            {m.source === 'manual'
                              ? <button onClick={() => removeMember(m)} className="text-red-400 hover:text-red-600 ml-1">×</button>
                              : <span className="text-gray-300 ml-1" title="由任职产生，在账户的任职中修改">×</span>}
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="flex gap-1">
                      <select value={addUser} onChange={e => setAddUser(e.target.value)} className="flex-1 px-2 py-1 border border-gray-200 rounded text-xs bg-white">
                        <option value="">手工加入成员（一般通过任职产生）…</option>
                        {users.filter(u => !members.some(m => m.userId === u.id && m.source === 'manual')).map(u => <option key={u.id} value={u.id}>{u.name}（{u.email}）</option>)}
                      </select>
                      <select value={addRole} onChange={e => setAddRole(e.target.value)} className="px-2 py-1 border border-gray-200 rounded text-xs bg-white w-20">
                        <option value="member">成员</option>
                        <option value="editor">编辑</option>
                        <option value="head">负责人</option>
                      </select>
                      <button onClick={addMember} disabled={!addUser} className="text-indigo-600 disabled:text-gray-300 text-xs font-medium">添加</button>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
