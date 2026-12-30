'use client';

import { useState, useEffect, useCallback } from 'react';
import { useI18n } from '@/i18n';

import { getMainUrl } from '@/lib/env';
import { confirmDialog } from '@/components/AppDialog';
import { Tabs } from '@/components/ui/Tabs';
import OrgTreePanel from '@/components/org/OrgTreePanel';
import PositionsPanel from '@/components/org/PositionsPanel';
import AssignmentEditor, { type AssignmentRow } from '@/components/org/AssignmentEditor';
import { type Assignment, loadAssignments, orgApi } from '@/components/org/orgApi';
const MAIN_URL = getMainUrl();

interface Role { id: string; name: string; description: string; permissions: string[]; isSystem: boolean }
interface UserItem { id: string; name: string; username: string; email: string; role: Role; status: string; lastLoginAt?: string }

function getToken() { return localStorage.getItem('jz_token') || ''; }
function authHeaders() { return { 'Authorization': `Bearer ${getToken()}`, 'Content-Type': 'application/json' }; }

export default function UserManagePanel({ embedded }: { embedded?: boolean }) {
  const { t } = useI18n();
  const [tab, setTab] = useState<'users' | 'org' | 'positions' | 'workgroups'>('users');
  const [users, setUsers] = useState<UserItem[]>([]);
  const [roles, setRoles] = useState<Role[]>([]);
  const [showAddUser, setShowAddUser] = useState(false);
  const [editUser, setEditUser] = useState<UserItem | null>(null);
  const [resetPwdUser, setResetPwdUser] = useState<UserItem | null>(null);
  const [resetPwdValue, setResetPwdValue] = useState('');
  const [resetPwdDone, setResetPwdDone] = useState(false);
  const [resetPwdCopied, setResetPwdCopied] = useState(false);
  const [msg, setMsg] = useState('');
  // 组织架构重构 T6：账户的任职（岗位、部门、组织；主岗在前），代替原来的单一部门
  const [assignments, setAssignments] = useState<Record<string, Assignment[]>>({});
  const [editRows, setEditRows] = useState<AssignmentRow[]>([]);

  const load = useCallback(async () => {
    const [u, r] = await Promise.all([
      fetch(`${MAIN_URL}/api/users`, { headers: authHeaders() }).then(r => r.json()).catch(() => []),
      fetch(`${MAIN_URL}/api/roles`, { headers: authHeaders() }).then(r => r.json()).catch(() => []),
    ]);
    const list: UserItem[] = Array.isArray(u) ? u : [];
    setUsers(list);
    setRoles(Array.isArray(r) ? r : []);
    try { setAssignments(await loadAssignments(list.map(x => x.id))); } catch { setAssignments({}); }
  }, []);

  const openEditor = (u: UserItem | null) => {
    setEditUser(u);
    setEditRows(u ? (assignments[u.id] ?? []).map(a => ({ positionId: a.positionId, isPrimary: a.isPrimary })) : []);
    setShowAddUser(true);
  };

  /** 任职有变化时全量提交；返回错误说明（没有错误为空） */
  const savePositions = async (userId: string, before: Assignment[]): Promise<string> => {
    const rows = editRows.filter(r => r.positionId);
    const same = rows.length === before.length
      && rows.every(r => before.some(b => b.positionId === r.positionId && b.isPrimary === r.isPrimary));
    if (same) return '';
    try {
      await orgApi(`users/${userId}/positions`, { method: 'PUT', body: { positions: rows } });
      return '';
    } catch (e) { return (e as Error).message; }
  };

  useEffect(() => { load(); }, [load]);

  const flash = (m: string) => { setMsg(m); setTimeout(() => setMsg(''), 3000); };

  // Add user
  const handleAddUser = async (fd: FormData) => {
    const res = await fetch(`${MAIN_URL}/api/users`, {
      method: 'POST', headers: authHeaders(),
      body: JSON.stringify({ name: fd.get('name'), username: fd.get('username') || undefined, email: fd.get('email'), password: fd.get('password'), roleId: fd.get('roleId') }),
    });
    if (!res.ok) { const d = await res.json(); flash(`❌ ${d.message}`); return; }
    const created: UserItem = await res.json();
    // 新账户的任职
    const err = created?.id ? await savePositions(created.id, []) : '';
    flash(err ? `❌ 账户已创建，任职保存失败：${err}` : '✅ ' + t('common.saved'));
    setShowAddUser(false);
    load();
  };

  // Toggle user status
  const toggleStatus = async (u: UserItem) => {
    await fetch(`${MAIN_URL}/api/users/${u.id}`, {
      method: 'PUT', headers: authHeaders(),
      body: JSON.stringify({ status: u.status === 'active' ? 'disabled' : 'active' }),
    });
    load();
  };

  // Delete user
  const delUser = async (id: string) => {
    if (!(await confirmDialog(t('common.confirm') + '?', { danger: true }))) return;
    await fetch(`${MAIN_URL}/api/users/${id}`, { method: 'DELETE', headers: authHeaders() });
    load();
  };

  // 角色的平台权限与应用权限在设置「角色与权限」中维护（T-P-27）

  return (
    <div className={embedded ? 'overflow-y-auto h-full' : 'p-6 overflow-y-auto h-full'}>
      {msg && <div className="mb-4 text-sm px-3 py-2 bg-gray-50 rounded-lg">{msg}</div>}

      <Tabs
        className="mb-6"
        items={[
          { key: 'users', label: t('users.accountTab') },
          { key: 'org', label: '组织架构' },
          { key: 'positions', label: '岗位' },
          { key: 'workgroups', label: '工作组' },
        ]}
        value={tab}
        onChange={(k) => setTab(k as typeof tab)}
      />

      {/* ===== Users Tab ===== */}
      {tab === 'users' && (
        <div>
          <div className="flex justify-between items-center mb-4">
            <h3 className="text-sm font-semibold">{t('users.accountList', { n: users.length })}</h3>
            <button onClick={() => openEditor(null)} className="px-3 py-1.5 bg-indigo-600 text-white text-xs rounded-lg hover:bg-indigo-700">{t('users.addAccount')}</button>
          </div>

          <div className="border border-gray-200 rounded-lg overflow-hidden">
            <table className="w-full text-sm">
              <thead><tr className="text-[11px] text-gray-400 bg-gray-50 border-b">
                <th className="text-left py-2 px-4">{t('users.account')}</th>
                <th className="text-left py-2 px-4">{t('users.username')}</th>
                <th className="text-left py-2 px-4">{t('users.email')}</th>
                <th className="text-left py-2 px-4">任职（主岗）</th>
                <th className="text-left py-2 px-4">{t('users.role')}</th>
                <th className="text-left py-2 px-4">{t('users.status')}</th>
                <th className="text-left py-2 px-4">{t('users.lastLogin')}</th>
                <th className="py-2 px-4"></th>
              </tr></thead>
              <tbody>
                {users.map(u => (
                  <tr key={u.id} className="border-b border-gray-50 hover:bg-gray-50">
                    <td className="py-2.5 px-4 font-medium">{u.name}</td>
                    <td className="py-2.5 px-4">{u.username || u.name}</td>
                    <td className="py-2.5 px-4 text-gray-500 text-xs">{u.email}</td>
                    <td className="py-2.5 px-4 text-xs text-gray-500">
                      {(() => {
                        const list = assignments[u.id] ?? [];
                        const main = list.find(a => a.isPrimary) ?? list[0];
                        if (!main) return '—';
                        return (
                          <span title={list.map(a => `${a.orgName} / ${a.departmentName ?? '组织级'} / ${a.positionName}${a.isPrimary ? '（主岗）' : ''}`).join('\n')}>
                            {main.positionName}<span className="text-gray-400"> · {main.departmentName ?? main.orgName}</span>
                            {list.length > 1 && <span className="ml-1 text-indigo-500">+{list.length - 1}</span>}
                          </span>
                        );
                      })()}
                    </td>
                    <td className="py-2.5 px-4"><span className="px-2 py-0.5 bg-indigo-50 text-indigo-600 rounded text-xs">{u.role.name}</span></td>
                    <td className="py-2.5 px-4">
                      <span className={`text-xs ${u.status === 'active' ? 'text-green-500' : 'text-red-400'}`}>
                        {u.status === 'active' ? t('common.enabled') : t('common.disabled')}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-xs text-gray-400">{u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString('zh-CN') : '—'}</td>
                    <td className="py-2.5 px-4 text-right space-x-2">
                      <button onClick={() => openEditor(u)} className="text-xs text-gray-400 hover:text-indigo-600">{t('common.edit')}</button>
                      <button onClick={() => {
                        setResetPwdUser(u);
                        setResetPwdValue('Jz' + Math.random().toString(36).slice(2, 8) + '!');
                        setResetPwdDone(false); setResetPwdCopied(false);
                      }} className="text-xs text-gray-400 hover:text-amber-600">重置密码</button>
                      <button onClick={() => toggleStatus(u)} className="text-xs text-gray-400 hover:text-gray-600">{u.status === 'active' ? t('common.disable') : t('common.enable')}</button>
                      <button onClick={() => delUser(u.id)} className="text-xs text-red-400 hover:text-red-600">{t('common.delete')}</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Add/Edit User Dialog */}
          {showAddUser && (
            <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50">
              <form onSubmit={async (e) => {
                e.preventDefault();
                const fd = new FormData(e.currentTarget);
                if (editRows.some(r => !r.positionId)) { flash('❌ 有未选择岗位的任职行'); return; }
                if (editUser) {
                  // Edit mode — update user fields
                  const body: any = {};
                  const name = fd.get('name') as string;
                  const username = fd.get('username') as string;
                  const roleId = fd.get('roleId') as string;
                  const password = fd.get('password') as string;
                  if (name && name !== editUser.name) body.name = name;
                  if (username && username !== editUser.username) body.username = username;
                  if (roleId && roleId !== editUser.role.id) body.roleId = roleId;
                  if (password) body.password = password;
                  if (Object.keys(body).length > 0) {
                    await fetch(`${MAIN_URL}/api/users/${editUser.id}`, {
                      method: 'PUT', headers: authHeaders(), body: JSON.stringify(body),
                    });
                  }
                  // 任职（全量；部门成员由任职派生）
                  const err = await savePositions(editUser.id, assignments[editUser.id] ?? []);
                  if (err) { flash(`❌ 任职保存失败：${err}`); load(); return; }
                } else {
                  await handleAddUser(fd);
                  return;
                }
                setShowAddUser(false); setEditUser(null); load();
              }} className="bg-white rounded-xl p-6 w-[480px] max-h-[90vh] overflow-y-auto shadow-xl">
                <h3 className="text-sm font-semibold mb-4">{editUser ? '编辑账户' : t('users.addTitle')}</h3>
                <div className="space-y-3">
                  <div><label className="block text-xs text-gray-500 mb-1">{t('users.accountName')}</label><input name="name" required defaultValue={editUser?.name} className="w-full px-3 py-1.5 border border-gray-200 rounded-lg text-sm outline-none focus:border-indigo-500" placeholder={t('users.accountNameHint')} /></div>
                  <div><label className="block text-xs text-gray-500 mb-1">{t('users.displayName')}</label><input name="username" defaultValue={editUser?.username} className="w-full px-3 py-1.5 border border-gray-200 rounded-lg text-sm outline-none focus:border-indigo-500" placeholder={t('users.displayNameHint')} /></div>
                  {!editUser && <div><label className="block text-xs text-gray-500 mb-1">{t('users.email')}</label><input name="email" type="email" required className="w-full px-3 py-1.5 border border-gray-200 rounded-lg text-sm outline-none focus:border-indigo-500" /></div>}
                  <div><label className="block text-xs text-gray-500 mb-1">{editUser ? '新密码（留空不改）' : t('users.password')}</label><input name="password" type="password" {...(editUser ? {} : { required: true })} className="w-full px-3 py-1.5 border border-gray-200 rounded-lg text-sm outline-none focus:border-indigo-500" placeholder={editUser ? '留空保持不变' : ''} /></div>
                  <div><label className="block text-xs text-gray-500 mb-1">{t('users.role')}</label>
                    <select name="roleId" defaultValue={editUser?.role.id} className="w-full px-3 py-1.5 border border-gray-200 rounded-lg text-sm outline-none focus:border-indigo-500">
                      {roles.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
                    </select>
                  </div>
                  <div><label className="block text-xs text-gray-500 mb-1">任职（岗位决定所在部门与组织；可多岗，选一个主岗）</label>
                    <AssignmentEditor value={editRows} onChange={setEditRows} />
                  </div>
                </div>
                <div className="flex justify-end gap-2 mt-4">
                  <button type="button" onClick={() => { setShowAddUser(false); setEditUser(null); }} className="px-4 py-1.5 text-xs border border-gray-200 rounded-lg">{t('common.cancel')}</button>
                  <button type="submit" className="px-4 py-1.5 bg-indigo-600 text-white text-xs rounded-lg">{editUser ? '保存' : t('common.create')}</button>
                </div>
              </form>
            </div>
          )}
          {/* Reset Password Dialog */}
          {resetPwdUser && (
            <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50">
              <div className="bg-white rounded-xl p-6 w-96 shadow-xl">
                <h3 className="text-sm font-semibold mb-1">重置密码</h3>
                <p className="text-xs text-gray-400 mb-4">为 <span className="font-medium text-gray-700">{resetPwdUser.name}</span> ({resetPwdUser.email}) 设置新密码</p>

                <div className="mb-4">
                  <label className="block text-xs text-gray-500 mb-1">新密码</label>
                  <div className="flex gap-2">
                    <input
                      value={resetPwdValue}
                      onChange={e => { setResetPwdValue(e.target.value); setResetPwdDone(false); }}
                      className="flex-1 px-3 py-1.5 border border-gray-200 rounded-lg text-sm font-mono outline-none focus:border-indigo-500"
                    />
                    <button
                      type="button"
                      onClick={() => { navigator.clipboard.writeText(resetPwdValue); setResetPwdCopied(true); setTimeout(() => setResetPwdCopied(false), 2000); }}
                      className={`px-3 py-1.5 text-xs rounded-lg border transition-all ${resetPwdCopied ? 'bg-green-50 border-green-300 text-green-600' : 'border-gray-200 text-gray-500 hover:bg-gray-50'}`}
                    >
                      {resetPwdCopied ? '已复制' : '复制'}
                    </button>
                  </div>
                </div>

                {resetPwdDone && (
                  <div className="mb-4 px-3 py-2 bg-green-50 border border-green-200 rounded-lg text-xs text-green-700">
                    密码已重置成功，请将新密码告知用户。
                  </div>
                )}

                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setResetPwdUser(null)}
                    className="px-4 py-1.5 text-xs border border-gray-200 rounded-lg hover:bg-gray-50"
                  >
                    {resetPwdDone ? '关闭' : '取消'}
                  </button>
                  {!resetPwdDone && (
                    <button
                      type="button"
                      disabled={!resetPwdValue.trim()}
                      onClick={async () => {
                        await fetch(`${MAIN_URL}/api/users/${resetPwdUser.id}`, {
                          method: 'PUT', headers: authHeaders(), body: JSON.stringify({ password: resetPwdValue }),
                        });
                        setResetPwdDone(true);
                      }}
                      className="px-4 py-1.5 bg-amber-500 text-white text-xs rounded-lg hover:bg-amber-600 disabled:opacity-50"
                    >
                      确认重置
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {tab === 'org' && <OrgTreePanel users={users.map(u => ({ id: u.id, name: u.name, email: u.email }))} />}
      {tab === 'positions' && <PositionsPanel />}
      {tab === 'workgroups' && <WorkgroupPanel />}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// 工作组（组织架构与岗位见 components/org/*；工作组为跨部门的人员分组，用于知识库授权）
// ═══════════════════════════════════════════════════════════════════════════════

interface Wg { id: string; name: string; slug: string; description?: string }
interface WgMember { id: string; user_id: string; user_name: string; user_email: string }

function WorkgroupPanel() {
  const [wgs, setWgs] = useState<Wg[]>([]);
  const [users, setUsers] = useState<{ id: string; name: string; email: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');
  const flash = useCallback((m: string) => { setMsg(m); setTimeout(() => setMsg(''), 3000); }, []);

  const [selWg, setSelWg] = useState<Wg | null>(null);
  const [wgMembers, setWgMembers] = useState<WgMember[]>([]);
  const [wgForm, setWgForm] = useState({ name: '', slug: '', description: '' });
  const [addingWg, setAddingWg] = useState(false);
  const [addWgUserId, setAddWgUserId] = useState('');

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [w, u] = await Promise.all([
        fetch(`${MAIN_URL}/api/workgroups`, { headers: authHeaders() }).then(r => r.ok ? r.json() : []),
        fetch(`${MAIN_URL}/api/users`, { headers: authHeaders() }).then(r => r.ok ? r.json() : []),
      ]);
      setWgs(Array.isArray(w) ? w : []);
      setUsers(Array.isArray(u) ? u.map((x: any) => ({ id: x.id, name: x.name, email: x.email })) : []);
    } catch { flash('!加载失败'); }
    setLoading(false);
  }, [flash]);

  useEffect(() => { loadAll(); }, [loadAll]);

  const selectWg = async (w: Wg) => {
    setSelWg(w); setAddingWg(false);
    setWgForm({ name: w.name, slug: w.slug, description: w.description || '' });
    try {
      const res = await fetch(`${MAIN_URL}/api/workgroups/${w.id}/members`, { headers: authHeaders() });
      setWgMembers(res.ok ? await res.json() : []);
    } catch { setWgMembers([]); }
  };

  const saveWg = async () => {
    if (!wgForm.name.trim() || !wgForm.slug.trim()) { flash('!名称和标识不能为空'); return; }
    try {
      const res = await fetch(`${MAIN_URL}/api/workgroups`, { method: 'POST', headers: authHeaders(), body: JSON.stringify(wgForm) });
      if (!res.ok) { flash('!创建失败'); return; }
      flash('工作组已创建'); setAddingWg(false); await loadAll();
    } catch { flash('!操作失败'); }
  };

  const deleteWg = async (id: string) => {
    await fetch(`${MAIN_URL}/api/workgroups/${id}`, { method: 'DELETE', headers: authHeaders() });
    flash('已删除'); setSelWg(null); await loadAll();
  };

  const addWgMember = async () => {
    if (!selWg || !addWgUserId) return;
    const res = await fetch(`${MAIN_URL}/api/workgroups/${selWg.id}/members`, {
      method: 'POST', headers: authHeaders(), body: JSON.stringify({ user_id: addWgUserId }),
    });
    if (!res.ok) { flash('!添加失败'); return; }
    flash('成员已添加'); setAddWgUserId(''); selectWg(selWg);
  };

  const removeWgMember = async (mid: string) => {
    if (!selWg) return;
    await fetch(`${MAIN_URL}/api/workgroups/${selWg.id}/members/${mid}`, { method: 'DELETE', headers: authHeaders() });
    flash('已移除'); selectWg(selWg);
  };

  if (loading) return <div className="text-gray-400 text-sm py-8 text-center">加载中...</div>;

  const wgAvailUsers = users.filter(u => !wgMembers.some(m => m.user_id === u.id));

  return (
    <div className="space-y-6">
      {msg && <div className={`fixed top-6 right-6 z-50 px-4 py-2 rounded-lg text-sm shadow-lg ${msg.startsWith('!') ? 'bg-red-600 text-white' : 'bg-gray-900 text-white'}`}>{msg.startsWith('!') ? msg.slice(1) : msg}</div>}

      {/* Workgroups */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-sm font-semibold text-gray-800">工作组管理</h3>
          <button onClick={() => { setAddingWg(true); setSelWg(null); setWgForm({ name: '', slug: '', description: '' }); }}
            className="text-xs text-indigo-600 hover:text-indigo-700">+ 添加工作组</button>
        </div>
        <div className="flex gap-0 h-52 border border-gray-200 rounded-lg overflow-hidden">
          <div className="w-52 border-r border-gray-200 overflow-y-auto bg-gray-50/30">
            {wgs.length === 0 && !addingWg && <div className="py-6 text-center text-gray-400 text-xs">暂无工作组</div>}
            {wgs.map(w => (
              <button key={w.id} onClick={() => selectWg(w)}
                className={`w-full text-left px-3 py-2 border-b border-gray-100 text-sm ${selWg?.id === w.id ? 'bg-indigo-50 text-indigo-600' : 'text-gray-700 hover:bg-gray-50'}`}>
                {w.name}
              </button>
            ))}
          </div>
          <div className="flex-1 overflow-y-auto p-3">
            {!selWg && !addingWg ? (
              <div className="h-full flex items-center justify-center text-gray-400 text-xs">选择工作组或创建新工作组</div>
            ) : (
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-xs text-gray-500 block mb-0.5">名称</label>
                    <input value={wgForm.name} onChange={e => setWgForm(p => ({ ...p, name: e.target.value }))}
                      className="w-full px-2 py-1 border border-gray-200 rounded text-sm outline-none focus:border-indigo-500" />
                  </div>
                  <div>
                    <label className="text-xs text-gray-500 block mb-0.5">标识 (slug)</label>
                    <input value={wgForm.slug} onChange={e => setWgForm(p => ({ ...p, slug: e.target.value }))} disabled={!!selWg}
                      className="w-full px-2 py-1 border border-gray-200 rounded text-sm outline-none focus:border-indigo-500 disabled:bg-gray-50" />
                  </div>
                </div>
                {addingWg ? (
                  <div className="flex gap-2">
                    <button onClick={saveWg} className="bg-indigo-600 text-white px-3 py-1 rounded text-xs hover:bg-indigo-700">创建</button>
                    <button onClick={() => setAddingWg(false)} className="text-gray-500 text-xs">取消</button>
                  </div>
                ) : selWg && (
                  <>
                    <button onClick={() => deleteWg(selWg.id)} className="text-red-500 text-xs">删除工作组</button>
                    <div className="pt-2 border-t border-gray-200">
                      <span className="text-xs font-medium text-gray-600 block mb-1">成员 ({wgMembers.length})</span>
                      <div className="space-y-1 mb-2 max-h-24 overflow-y-auto">
                        {wgMembers.map(m => (
                          <div key={m.id} className="flex items-center justify-between px-2 py-1 bg-gray-50 rounded text-xs">
                            <span className="text-gray-700">{m.user_name} <span className="text-gray-400">({m.user_email})</span></span>
                            <button onClick={() => removeWgMember(m.id)} className="text-red-400 hover:text-red-600">×</button>
                          </div>
                        ))}
                      </div>
                      <div className="flex gap-1">
                        <select value={addWgUserId} onChange={e => setAddWgUserId(e.target.value)}
                          className="flex-1 px-2 py-1 border border-gray-200 rounded text-xs bg-white">
                          <option value="">选择用户...</option>
                          {wgAvailUsers.map(u => <option key={u.id} value={u.id}>{u.name} ({u.email})</option>)}
                        </select>
                        <button onClick={addWgMember} disabled={!addWgUserId}
                          className="text-indigo-600 disabled:text-gray-300 text-xs font-medium">添加</button>
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
