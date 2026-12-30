/**
 * 组织架构与岗位的管理接口（主台 /api/org/*，组织架构重构 T3/T6）与前端共用的类型、树形工具。
 */
import { getMainUrl } from '@/lib/env';

const MAIN_URL = getMainUrl();

export type UnitKind = 'org' | 'dept';
export type OrgStatus = 'active' | 'disabled';

export interface OrgNode {
  id: string;
  kind: UnitKind;
  parentId: string | null;
  orgId: string;
  name: string;
  code: string | null;
  slug: string | null;
  legalName: string | null;
  creditCode: string | null;
  headUserId: string | null;
  status: OrgStatus;
  sortOrder: number;
  positionCount: number;
  memberCount: number;
}

export interface Position {
  id: string;
  orgId: string;
  departmentId: string | null;
  categoryId: string | null;
  name: string;
  code: string | null;
  grade: string | null;
  reportsToId: string | null;
  isHead: boolean;
  headcount: number | null;
  status: OrgStatus;
  description: string | null;
  sortOrder: number;
  memberCount?: number;
}

export interface PositionCategory { id: string; orgId: string; parentId: string | null; name: string; sortOrder: number }

export interface Assignment {
  positionId: string;
  positionName: string;
  isPrimary: boolean;
  departmentId: string | null;
  departmentName: string | null;
  orgId: string;
  orgName: string;
}

export interface UnitMember { id: string; userId: string; name: string; email: string; role: string; source: 'manual' | 'position' }
export interface PositionMember { userId: string; name: string; username: string | null; status: string; isPrimary: boolean }

/** 接口错误：message 为服务端给出的说明；blockers 为删除时的阻塞项 */
export class OrgApiError extends Error {
  constructor(message: string, readonly status: number, readonly blockers?: Record<string, number>) {
    super(message);
  }
}

function headers() {
  return { Authorization: `Bearer ${localStorage.getItem('jz_token') || ''}`, 'Content-Type': 'application/json' };
}

export async function orgApi<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${MAIN_URL}/api/${path}`, {
    method: init.method ?? 'GET',
    headers: headers(),
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const msg = Array.isArray(data?.message) ? data.message.join('；') : data?.message || res.statusText;
    throw new OrgApiError(String(msg), res.status, data?.details?.blockers);
  }
  return data as T;
}

interface TreeItem { id: string; parentId: string | null; name: string; sortOrder: number }

/** 按上级组织成树（同级按 sortOrder、名称），返回根节点列表与子节点表 */
export function buildTree<T extends TreeItem>(nodes: T[]) {
  const children = new Map<string | null, T[]>();
  const ids = new Set(nodes.map(n => n.id));
  for (const n of nodes) {
    const key = n.parentId && ids.has(n.parentId) ? n.parentId : null;
    if (!children.has(key)) children.set(key, []);
    children.get(key)!.push(n);
  }
  for (const list of children.values()) list.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, 'zh-CN'));
  return { roots: children.get(null) ?? [], childrenOf: (id: string) => children.get(id) ?? [] };
}

/** 节点及其全部下级的编号（移动时排除，防环） */
export function subtreeIds(nodes: OrgNode[], rootId: string): Set<string> {
  const out = new Set<string>([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const n of nodes) if (n.parentId && out.has(n.parentId) && !out.has(n.id)) { out.add(n.id); grew = true; }
  }
  return out;
}

/** 节点的完整路径名（组织 / 部门 / …） */
export function pathName(nodes: TreeItem[], id: string | null): string {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const parts: string[] = [];
  const seen = new Set<string>();
  let cur = id ? byId.get(id) : undefined;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    parts.unshift(cur.name);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return parts.join(' / ');
}

/** 一批账户的任职（每次最多 100 个，超过时分批） */
export async function loadAssignments(userIds: string[]): Promise<Record<string, Assignment[]>> {
  const out: Record<string, Assignment[]> = {};
  for (let i = 0; i < userIds.length; i += 100) {
    const batch = userIds.slice(i, i + 100);
    if (!batch.length) continue;
    Object.assign(out, await orgApi<Record<string, Assignment[]>>(`org/assignments?userIds=${batch.map(encodeURIComponent).join(',')}`));
  }
  return out;
}

export const inputCls = 'w-full px-2 py-1 border border-gray-200 rounded text-sm outline-none focus:border-indigo-500 bg-white disabled:bg-gray-50';
export const labelCls = 'text-xs text-gray-500 block mb-0.5';
