'use client';

/**
 * 账户的任职编辑（组织架构重构 T6）：可任多个岗位（可跨组织），至多一个主岗。选岗位后带出部门与组织；保存由调用方提交
 * PUT /api/users/:id/positions（全量）。已任的停用岗位可以保留，不能新选。
 */
import { useEffect, useMemo, useState } from 'react';
import { type OrgNode, type Position, orgApi, pathName } from './orgApi';


export interface AssignmentRow { positionId: string; isPrimary: boolean }

export default function AssignmentEditor({ value, onChange }: { value: AssignmentRow[]; onChange: (v: AssignmentRow[]) => void }) {
  const [nodes, setNodes] = useState<OrgNode[]>([]);
  const [positions, setPositions] = useState<Position[]>([]);
  const [failed, setFailed] = useState('');

  useEffect(() => {
    Promise.all([orgApi<OrgNode[]>('org/tree'), orgApi<Position[]>('org/positions?includeDisabled=true')])
      .then(([n, p]) => { setNodes(n); setPositions(p); })
      .catch(e => setFailed((e as Error).message));
  }, []);

  // 选项：组织 / 部门 / 岗位，按路径排序
  const options = useMemo(
    () => positions
      .map(p => ({ ...p, label: `${pathName(nodes, p.departmentId ?? p.orgId)} / ${p.name}` }))
      .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN')),
    [positions, nodes],
  );

  const set = (i: number, patch: Partial<AssignmentRow>) => {
    const next = value.map((r, k) => (k === i ? { ...r, ...patch } : patch.isPrimary ? { ...r, isPrimary: false } : r));
    onChange(next);
  };
  const remove = (i: number) => {
    const next = value.filter((_, k) => k !== i);
    if (next.length && !next.some(r => r.isPrimary)) next[0] = { ...next[0], isPrimary: true };
    onChange(next);
  };
  const add = () => onChange([...value, { positionId: '', isPrimary: value.length === 0 }]);

  if (failed) return <div className="text-xs text-red-500">岗位加载失败：{failed}</div>;

  return (
    <div className="space-y-1.5">
      {value.length === 0 && <div className="text-xs text-gray-400">未任职（不属于任何岗位）</div>}
      {value.map((r, i) => {
        const chosen = new Set(value.filter((_, k) => k !== i).map(x => x.positionId));
        return (
          <div key={i} className="flex items-center gap-1.5">
            <select value={r.positionId} onChange={e => set(i, { positionId: e.target.value })}
              className="flex-1 min-w-0 px-2 py-1 border border-gray-200 rounded text-xs bg-white outline-none focus:border-indigo-500">
              <option value="">选择岗位…</option>
              {options.filter(p => !chosen.has(p.id) && (p.status === 'active' || p.id === r.positionId)).map(p => (
                <option key={p.id} value={p.id}>{p.label}{p.status === 'disabled' ? '（已停用）' : ''}</option>
              ))}
            </select>
            <label className="flex items-center gap-0.5 text-[11px] text-gray-500 shrink-0">
              <input type="radio" checked={r.isPrimary} onChange={() => set(i, { isPrimary: true })} />主岗
            </label>
            <button type="button" onClick={() => remove(i)} className="text-red-400 hover:text-red-600 text-xs shrink-0">×</button>
          </div>
        );
      })}
      <button type="button" onClick={add} className="text-xs text-indigo-600 hover:text-indigo-700">+ 添加任职</button>
    </div>
  );
}
