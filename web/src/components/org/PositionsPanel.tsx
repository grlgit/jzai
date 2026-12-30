'use client';

/**
 * 岗位体系（组织架构重构 T6，设计 §6）：按组织切换；左侧岗位序列（可分层），右侧岗位表（部门、职级、汇报岗位、负责人岗位、编制与在岗人数）。
 * 岗位只能挂在本组织的部门下或为组织级岗位；汇报岗位须同组织、不成环（服务端检查）。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { confirmDialog } from '@/components/AppDialog';
import {
  type OrgNode, type Position, type PositionCategory, type PositionMember, buildTree, inputCls, labelCls, orgApi, pathName,
} from './orgApi';

interface PosForm {
  name: string;
  code: string;
  departmentId: string;
  categoryId: string;
  grade: string;
  reportsToId: string;
  isHead: boolean;
  headcount: string;
  status: 'active' | 'disabled';
  description: string;
}

const emptyPos: PosForm = { name: '', code: '', departmentId: '', categoryId: '', grade: '', reportsToId: '', isHead: false, headcount: '', status: 'active', description: '' };

export default function PositionsPanel() {
  const [nodes, setNodes] = useState<OrgNode[]>([]);
  const [orgId, setOrgId] = useState('');
  const [cats, setCats] = useState<PositionCategory[]>([]);
  const [catId, setCatId] = useState<string>(''); // '' 为全部
  const [positions, setPositions] = useState<Position[]>([]);
  const [msg, setMsg] = useState('');
  const flash = useCallback((m: string) => { setMsg(m); setTimeout(() => setMsg(''), 3000); }, []);

  const [editing, setEditing] = useState<Position | 'new' | null>(null);
  const [form, setForm] = useState<PosForm>(emptyPos);
  const [members, setMembers] = useState<{ pos: Position; list: PositionMember[] } | null>(null);
  const [catName, setCatName] = useState('');

  const orgs = useMemo(() => nodes.filter(n => n.kind === 'org'), [nodes]);
  const depts = useMemo(() => nodes.filter(n => n.kind === 'dept' && n.orgId === orgId), [nodes, orgId]);

  useEffect(() => {
    orgApi<OrgNode[]>('org/tree').then(list => {
      setNodes(list);
      const first = list.find(n => n.kind === 'org' && !n.parentId) ?? list.find(n => n.kind === 'org');
      if (first) setOrgId(o => o || first.id);
    }).catch(e => flash(`!加载失败：${(e as Error).message}`));
  }, [flash]);

  const load = useCallback(async () => {
    if (!orgId) return;
    try {
      const [c, p] = await Promise.all([
        orgApi<PositionCategory[]>(`org/position-categories?orgId=${encodeURIComponent(orgId)}`),
        orgApi<Position[]>(`org/positions?orgId=${encodeURIComponent(orgId)}&includeDisabled=true`),
      ]);
      setCats(c);
      setPositions(p);
    } catch (e) { flash(`!${(e as Error).message}`); }
  }, [orgId, flash]);
  useEffect(() => {
    // 切换组织时读取序列与岗位（外部数据）
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  // 序列：选中某序列时含其下级序列
  const catTree = useMemo(() => buildTree(cats), [cats]);
  const catScope = useMemo(() => {
    if (!catId) return null;
    const out = new Set([catId]);
    let grew = true;
    while (grew) { grew = false; for (const c of cats) if (c.parentId && out.has(c.parentId) && !out.has(c.id)) { out.add(c.id); grew = true; } }
    return out;
  }, [cats, catId]);
  const shown = positions.filter(p => !catScope || (p.categoryId && catScope.has(p.categoryId)));

  const posName = (id: string | null) => positions.find(p => p.id === id)?.name;
  const catLabel = (id: string | null) => (id ? pathName(cats, id) : '');

  const openEdit = (p: Position | 'new') => {
    setEditing(p);
    setForm(p === 'new'
      ? { ...emptyPos, categoryId: catId }
      : {
        name: p.name, code: p.code ?? '', departmentId: p.departmentId ?? '', categoryId: p.categoryId ?? '', grade: p.grade ?? '',
        reportsToId: p.reportsToId ?? '', isHead: p.isHead, headcount: p.headcount === null ? '' : String(p.headcount), status: p.status,
        description: p.description ?? '',
      });
  };

  const savePos = async () => {
    if (!form.name.trim()) { flash('!岗位名称不能为空'); return; }
    const headcount = form.headcount.trim() === '' ? null : Number.parseInt(form.headcount, 10);
    if (headcount !== null && (!Number.isInteger(headcount) || headcount < 0)) { flash('!编制人数须为不小于 0 的整数'); return; }
    const body = {
      name: form.name.trim(), code: form.code.trim() || null, departmentId: form.departmentId || null, categoryId: form.categoryId || null,
      grade: form.grade.trim() || null, reportsToId: form.reportsToId || null, isHead: form.isHead, headcount, status: form.status,
      description: form.description.trim() || null,
    };
    try {
      if (editing === 'new') await orgApi('org/positions', { method: 'POST', body: { ...body, orgId } });
      else if (editing) await orgApi(`org/positions/${editing.id}`, { method: 'PUT', body });
      flash('已保存');
      setEditing(null);
      await load();
    } catch (e) { flash(`!${(e as Error).message}`); }
  };

  const deletePos = async (p: Position) => {
    if (!(await confirmDialog(`删除岗位「${p.name}」？`, { danger: true }))) return;
    try { await orgApi(`org/positions/${p.id}`, { method: 'DELETE' }); flash('已删除'); await load(); } catch (e) { flash(`!${(e as Error).message}`); }
  };

  const showMembers = async (p: Position) => {
    try { setMembers({ pos: p, list: await orgApi<PositionMember[]>(`org/positions/${p.id}/members`) }); } catch (e) { flash(`!${(e as Error).message}`); }
  };

  const addCat = async () => {
    if (!catName.trim()) return;
    try {
      await orgApi('org/position-categories', { method: 'POST', body: { orgId, name: catName.trim(), parentId: catId || null } });
      setCatName('');
      await load();
    } catch (e) { flash(`!${(e as Error).message}`); }
  };

  const renameCat = async (c: PositionCategory) => {
    const name = window.prompt('岗位序列名称', c.name);
    if (!name || name.trim() === c.name) return;
    try { await orgApi(`org/position-categories/${c.id}`, { method: 'PUT', body: { name: name.trim() } }); await load(); } catch (e) { flash(`!${(e as Error).message}`); }
  };

  const deleteCat = async (c: PositionCategory) => {
    if (!(await confirmDialog(`删除岗位序列「${c.name}」及其下级序列？其中的岗位不会删除，序列置空。`, { danger: true }))) return;
    try { await orgApi(`org/position-categories/${c.id}`, { method: 'DELETE' }); if (catScope?.has(c.id)) setCatId(''); await load(); } catch (e) { flash(`!${(e as Error).message}`); }
  };

  const renderCat = (c: PositionCategory, depth: number): React.ReactNode => (
    <div key={c.id}>
      <div className={`group flex items-center py-1.5 pr-2 border-b border-gray-100 text-sm cursor-pointer ${catId === c.id ? 'bg-indigo-50 text-indigo-600' : 'text-gray-700 hover:bg-gray-50'}`}
        style={{ paddingLeft: `${12 + depth * 14}px` }} onClick={() => setCatId(c.id)}>
        <span className="truncate">{c.name}</span>
        <span className="ml-auto hidden group-hover:flex gap-1 text-[10px]">
          <button onClick={e => { e.stopPropagation(); renameCat(c); }} className="text-gray-400 hover:text-indigo-600">改名</button>
          <button onClick={e => { e.stopPropagation(); deleteCat(c); }} className="text-red-400 hover:text-red-600">删除</button>
        </span>
      </div>
      {catTree.childrenOf(c.id).map(k => renderCat(k, depth + 1))}
    </div>
  );

  return (
    <div>
      {msg && <div className={`fixed top-6 right-6 z-50 px-4 py-2 rounded-lg text-sm shadow-lg ${msg.startsWith('!') ? 'bg-red-600 text-white' : 'bg-gray-900 text-white'}`}>{msg.startsWith('!') ? msg.slice(1) : msg}</div>}
      <div className="flex items-center gap-3 mb-2">
        <h3 className="text-sm font-semibold text-gray-800">岗位体系</h3>
        <select value={orgId} onChange={e => { setCatId(''); setOrgId(e.target.value); }} className="px-2 py-1 border border-gray-200 rounded text-xs bg-white">
          {orgs.map(o => <option key={o.id} value={o.id}>{pathName(nodes, o.id)}</option>)}
        </select>
        <button onClick={() => openEdit('new')} disabled={!orgId} className="ml-auto text-xs text-indigo-600 hover:text-indigo-700 disabled:text-gray-300">+ 新建岗位</button>
      </div>
      <div className="flex border border-gray-200 rounded-lg overflow-hidden" style={{ height: 520 }}>
        <div className="w-52 border-r border-gray-200 flex flex-col bg-gray-50/30">
          <div className="flex-1 overflow-y-auto">
            <div onClick={() => setCatId('')} className={`px-3 py-1.5 border-b border-gray-100 text-sm cursor-pointer ${catId === '' ? 'bg-indigo-50 text-indigo-600' : 'text-gray-700 hover:bg-gray-50'}`}>全部岗位</div>
            {catTree.roots.map(c => renderCat(c, 0))}
          </div>
          <div className="p-2 border-t border-gray-200 flex gap-1">
            <input value={catName} onChange={e => setCatName(e.target.value)} placeholder={catId ? '新建下级序列' : '新建岗位序列'} className="flex-1 px-2 py-1 border border-gray-200 rounded text-xs" />
            <button onClick={addCat} disabled={!catName.trim()} className="text-xs text-indigo-600 disabled:text-gray-300">添加</button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto">
          <table className="w-full text-sm">
            <thead><tr className="text-[11px] text-gray-400 bg-gray-50 border-b">
              <th className="text-left py-2 px-3">岗位</th>
              <th className="text-left py-2 px-3">部门</th>
              <th className="text-left py-2 px-3">序列 / 职级</th>
              <th className="text-left py-2 px-3">汇报岗位</th>
              <th className="text-left py-2 px-3">在岗 / 编制</th>
              <th className="py-2 px-3"></th>
            </tr></thead>
            <tbody>
              {shown.length === 0 && <tr><td colSpan={6} className="py-8 text-center text-xs text-gray-400">暂无岗位</td></tr>}
              {shown.map(p => (
                <tr key={p.id} className="border-b border-gray-50 hover:bg-gray-50">
                  <td className="py-2 px-3">
                    <span className={p.status === 'disabled' ? 'line-through text-gray-400' : 'font-medium'}>{p.name}</span>
                    {p.isHead && <span className="ml-1 px-1 rounded text-[10px] bg-amber-50 text-amber-600">负责人</span>}
                    {p.code && <span className="ml-1 text-[10px] text-gray-400">{p.code}</span>}
                  </td>
                  <td className="py-2 px-3 text-xs text-gray-500">{p.departmentId ? pathName(nodes, p.departmentId) : '组织级'}</td>
                  <td className="py-2 px-3 text-xs text-gray-500">{[catLabel(p.categoryId), p.grade].filter(Boolean).join(' · ') || '—'}</td>
                  <td className="py-2 px-3 text-xs text-gray-500">{posName(p.reportsToId) ?? '—'}</td>
                  <td className="py-2 px-3 text-xs">
                    <button onClick={() => showMembers(p)} className="text-indigo-600 hover:underline">{p.memberCount ?? 0}</button>
                    <span className="text-gray-400"> / {p.headcount ?? '—'}</span>
                  </td>
                  <td className="py-2 px-3 text-right space-x-2 whitespace-nowrap">
                    <button onClick={() => openEdit(p)} className="text-xs text-gray-400 hover:text-indigo-600">编辑</button>
                    <button onClick={() => deletePos(p)} className="text-xs text-red-400 hover:text-red-600">删除</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {editing && (
        <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl p-6 w-[520px] shadow-xl">
            <h3 className="text-sm font-semibold mb-4">{editing === 'new' ? '新建岗位' : `编辑岗位「${editing.name}」`}</h3>
            <div className="grid grid-cols-2 gap-3">
              <div><label className={labelCls}>岗位名称</label><input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} className={inputCls} /></div>
              <div><label className={labelCls}>编码（本组织内唯一）</label><input value={form.code} onChange={e => setForm(f => ({ ...f, code: e.target.value }))} className={inputCls} /></div>
              <div className="col-span-2">
                <label className={labelCls}>所在部门</label>
                <select value={form.departmentId} onChange={e => setForm(f => ({ ...f, departmentId: e.target.value }))} className={inputCls}>
                  <option value="">组织级岗位（不属于部门）</option>
                  {depts.map(d => <option key={d.id} value={d.id}>{pathName(nodes, d.id)}</option>)}
                </select>
              </div>
              <div>
                <label className={labelCls}>岗位序列</label>
                <select value={form.categoryId} onChange={e => setForm(f => ({ ...f, categoryId: e.target.value }))} className={inputCls}>
                  <option value="">无</option>
                  {cats.map(c => <option key={c.id} value={c.id}>{catLabel(c.id)}</option>)}
                </select>
              </div>
              <div><label className={labelCls}>职级</label><input value={form.grade} onChange={e => setForm(f => ({ ...f, grade: e.target.value }))} className={inputCls} /></div>
              <div>
                <label className={labelCls}>汇报岗位（上级岗位）</label>
                <select value={form.reportsToId} onChange={e => setForm(f => ({ ...f, reportsToId: e.target.value }))} className={inputCls}>
                  <option value="">无</option>
                  {positions.filter(p => editing === 'new' || p.id !== editing.id).map(p => (
                    <option key={p.id} value={p.id}>{p.name}{p.departmentId ? `（${pathName(nodes, p.departmentId)}）` : '（组织级）'}</option>
                  ))}
                </select>
              </div>
              <div><label className={labelCls}>编制人数</label><input value={form.headcount} onChange={e => setForm(f => ({ ...f, headcount: e.target.value }))} className={inputCls} inputMode="numeric" placeholder="不限" /></div>
              <label className="flex items-center gap-2 text-xs text-gray-600">
                <input type="checkbox" checked={form.isHead} onChange={e => setForm(f => ({ ...f, isHead: e.target.checked }))} />
                负责人岗位（任职人为所在部门的负责人）
              </label>
              <div>
                <label className={labelCls}>状态</label>
                <select value={form.status} onChange={e => setForm(f => ({ ...f, status: e.target.value as PosForm['status'] }))} className={inputCls}>
                  <option value="active">在用</option>
                  <option value="disabled">停用（不能新任，不参与按岗位找人）</option>
                </select>
              </div>
              <div className="col-span-2"><label className={labelCls}>说明</label><textarea value={form.description} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} rows={2} className={inputCls} /></div>
            </div>
            <div className="flex justify-end gap-2 mt-4">
              <button onClick={() => setEditing(null)} className="px-4 py-1.5 text-xs border border-gray-200 rounded-lg">取消</button>
              <button onClick={savePos} className="px-4 py-1.5 bg-indigo-600 text-white text-xs rounded-lg">保存</button>
            </div>
          </div>
        </div>
      )}

      {members && (
        <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50" onClick={() => setMembers(null)}>
          <div className="bg-white rounded-xl p-6 w-96 shadow-xl" onClick={e => e.stopPropagation()}>
            <h3 className="text-sm font-semibold mb-3">「{members.pos.name}」的任职人（{members.list.length}）</h3>
            <div className="space-y-1 max-h-72 overflow-y-auto">
              {members.list.length === 0 && <div className="text-xs text-gray-400">无</div>}
              {members.list.map(m => (
                <div key={m.userId} className="flex items-center justify-between px-2 py-1 bg-gray-50 rounded text-xs">
                  <span className={m.status === 'disabled' ? 'text-gray-400 line-through' : 'text-gray-700'}>{m.name}</span>
                  <span className={`px-1 rounded text-[10px] ${m.isPrimary ? 'bg-indigo-50 text-indigo-600' : 'bg-gray-100 text-gray-500'}`}>{m.isPrimary ? '主岗' : '兼岗'}</span>
                </div>
              ))}
            </div>
            <p className="text-[11px] text-gray-400 mt-3">任职在「账户」页签编辑账户时设置。</p>
            <div className="flex justify-end mt-3"><button onClick={() => setMembers(null)} className="px-4 py-1.5 text-xs border border-gray-200 rounded-lg">关闭</button></div>
          </div>
        </div>
      )}
    </div>
  );
}
