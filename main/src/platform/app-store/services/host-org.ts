/**
 * 首方门面 appstore:host 的组织查询（企业套件 48 T-W-02：运行时流程的审批人规则与选人控件；组织架构重构 T5，
 * 设计 docs/组织架构与岗位账户重构-设计方案.md §3.5、§4.3）。只读；不按应用划分（组织是全企业的）。
 * - listOrgUsers：按指定用户、角色（jz_users.role_id）、岗位（任职 jz_position_members；给出的值按岗位编号匹配，不是编号时按岗位名称
 *   匹配，兼容 061 之前按名称保存的条件；只看在用的岗位）、部门（成员或负责人，可含下级部门、可向上第 N 级）、组织（整棵子树的成员）
 *   取并集，可再限定在某些部门内（within；其中的组织总是含整棵子树）、某些用户中（among）；排除停用与 OEM 影子用户；按用户 id 排序，最多 500 人。
 * - managersOf / managerChains：直接上级依次取第一个非空的：资料中的上级（manager_id）→ 所任岗位的汇报岗位的任职人 →
 *   所在部门的负责人（不含本人），本人是负责人或部门没有负责人时逐级向上，直到顶。所任岗位缺省为主岗，可按用户指定（positionIds）；
 *   没有在用的主岗时按账户所在的全部部门（以及登记为负责人的部门）。第 N 级上级逐级展开，到顶或出现环时停止。
 * - searchOrg：按关键字查用户、角色、部门（含组织节点）、组织、岗位（分页、给出总数），或按编号取名称（选人控件回显；岗位的旧名称也能取到）。
 * - orgTree：组织与部门树（平铺）；userAssignments：账户的任职。
 * 部门负责人有三种登记方式：jz_departments.head_user_id、成员角色 head、在用的负责人岗位（is_head）的任职人。
 */
import { BadRequestException } from '@nestjs/common';
import { loadAssignments } from '../../org/org.service';
import type { Assignment } from '../../org/org.types';

interface Db {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

export const ORG_USERS_LIMIT = 500;
/** 每类条件最多的项数 */
export const ORG_SELECTOR_LIMIT = 100;
export const ORG_DEPARTMENT_LEVELS = 10;
export const MANAGER_CHAIN_USERS_LIMIT = 100;
export const MANAGER_CHAIN_DEPTH_LIMIT = 10;
export const ORG_SEARCH_DEFAULT_LIMIT = 20;
export const ORG_SEARCH_LIMIT = 100;
export const ORG_TREE_LIMIT = 5000;
export const USER_ASSIGNMENTS_LIMIT = 100;
const ORG_SEARCH_OFFSET_LIMIT = 10_000;
const ID_MAX = 100;
const KEYWORD_MAX = 50;

export interface OrgDepartmentSelector {
  id: string;
  /** 含下级部门（递归） */
  includeSub?: boolean;
  /** true 时取负责人，否则取成员（含负责人） */
  heads?: boolean;
  /** 先向上第 N 级部门（0 为本部门）；不够 N 级时没有人 */
  up?: number;
}

export interface OrgUsersQuery {
  userIds?: string[];
  roleIds?: string[];
  /** 岗位编号；不是编号的值按岗位名称匹配（兼容旧条件） */
  positions?: string[];
  departments?: OrgDepartmentSelector[];
  /** 组织：整棵子树的成员 */
  orgs?: string[];
  /** 只保留属于这些部门（includeSub 时含下级；组织总是含整棵子树）的用户 */
  within?: { departmentIds: string[]; includeSub?: boolean };
  /** 只保留这些用户（企业套件 48 T-W-03：判断某人是否为可发起人） */
  among?: string[];
}

export interface OrgUsers {
  userIds: string[];
  /** 超过 500 人时为 true，userIds 只含前 500 个（按用户 id 排序） */
  truncated: boolean;
}

export interface ManagerChainOptions {
  /** 按用户指定计算第一级上级用的岗位（须是该用户在任的在用岗位，否则按主岗） */
  positionIds?: Record<string, string>;
}

export type OrgKind = 'user' | 'role' | 'department' | 'org' | 'position';

export interface OrgSearchQuery {
  kind: OrgKind;
  keyword?: string;
  /** 按编号取；给出时不看 keyword 与分页，最多 100 个。岗位：不是编号的值按名称取（legacy 为 true） */
  ids?: string[];
  limit?: number;
  offset?: number;
}

export interface OrgEntry {
  id: string;
  name: string;
  /** 用户：主岗的岗位名称 */
  position?: string | null;
  /** 用户：任职（主岗在前） */
  positions?: Array<{ id: string; name: string; isPrimary: boolean }>;
  /** 用户：直属的部门（不含组织节点） */
  departmentIds?: string[];
  /** 用户：所在的组织（直属成员所在的组织与所有组织祖先） */
  orgIds?: string[];
  /** 用户、部门、组织、岗位：是否在用（按编号取时可能是停用的） */
  active?: boolean;
  /** 部门、组织：上级 */
  parentId?: string | null;
  /** 部门、组织：节点类型 */
  kind?: 'org' | 'dept';
  /** 部门、组织、岗位：所属组织 */
  orgId?: string;
  /** 组织：法人全称 */
  legalName?: string | null;
  /** 岗位：所在部门（组织级岗位为空）与名称；组织名称 */
  departmentId?: string | null;
  departmentName?: string | null;
  orgName?: string | null;
  /** 角色：说明 */
  description?: string | null;
  /** 岗位：在用的人数 */
  userCount?: number;
  /** 岗位：按旧名称取到的（id 为名称，userCount 为同名岗位的合计） */
  legacy?: boolean;
}

export interface OrgSearchResult {
  items: OrgEntry[];
  /** 符合条件的总数（按编号取时为找到的个数） */
  total: number;
}

export interface OrgTreeEntry {
  id: string;
  kind: 'org' | 'dept';
  parentId: string | null;
  orgId: string;
  name: string;
  active: boolean;
  sortOrder: number;
}

export interface OrgTree {
  items: OrgTreeEntry[];
  /** 超过 5000 个节点时为 true */
  truncated: boolean;
}

const bad = (msg: string) => new BadRequestException(msg);

function strings(v: unknown, name: string, max = ORG_SELECTOR_LIMIT): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some(x => typeof x !== 'string' || !x.length || x.length > ID_MAX)) throw bad(`${name} must be an array of non-empty strings (at most ${ID_MAX} characters)`);
  const out = [...new Set(v as string[])];
  if (out.length > max) throw bad(`At most ${max} ${name}`);
  return out;
}

function level(v: unknown, name: string): number {
  if (v === undefined || v === null) return 0;
  if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > ORG_DEPARTMENT_LEVELS) throw bad(`${name} must be an integer between 0 and ${ORG_DEPARTMENT_LEVELS}`);
  return v as number;
}

function normalizeQuery(q: OrgUsersQuery) {
  if (!q || typeof q !== 'object') throw bad('query must be an object');
  const userIds = strings(q.userIds, 'userIds');
  const roleIds = strings(q.roleIds, 'roleIds');
  const positions = strings(
    Array.isArray(q.positions) ? q.positions.map(p => (typeof p === 'string' ? p.trim() : p)) : q.positions,
    'positions',
  );
  const orgs = strings(q.orgs, 'orgs');
  if (q.departments !== undefined && !Array.isArray(q.departments)) throw bad('departments must be an array');
  const departments = (q.departments ?? []).map((d, i) => {
    if (!d || typeof d !== 'object' || typeof d.id !== 'string' || !d.id.length || d.id.length > ID_MAX) throw bad(`departments[${i}].id must be a non-empty string`);
    return { id: d.id, include_sub: d.includeSub === true, heads: d.heads === true, up: level(d.up, `departments[${i}].up`) };
  });
  if (departments.length > ORG_SELECTOR_LIMIT) throw bad(`At most ${ORG_SELECTOR_LIMIT} departments`);
  let within: { ids: string[]; includeSub: boolean } | null = null;
  if (q.within !== undefined && q.within !== null) {
    if (typeof q.within !== 'object') throw bad('within must be an object');
    within = { ids: strings(q.within.departmentIds, 'within.departmentIds'), includeSub: q.within.includeSub === true };
  }
  const among = q.among === undefined || q.among === null ? null : strings(q.among, 'among');
  if (!userIds.length && !roleIds.length && !positions.length && !departments.length && !orgs.length) {
    throw bad('At least one of userIds, roleIds, positions, departments or orgs is required');
  }
  return { userIds, roleIds, positions, departments, orgs, within, among };
}

/** 部门负责人：head_user_id、成员角色 head、在用的负责人岗位的任职人（组织级负责人岗位记在组织节点上） */
const HEADS_SQL = `
  SELECT id AS dept_id, head_user_id AS user_id FROM jz_departments WHERE head_user_id IS NOT NULL
  UNION
  SELECT department_id, user_id FROM jz_department_members WHERE role = 'head'
  UNION
  SELECT COALESCE(p.department_id, p.org_id), pm.user_id FROM jz_positions p JOIN jz_position_members pm ON pm.position_id = p.id
  WHERE p.is_head AND p.status = 'active'`;

/** 按条件列用户（并集，再按 within 过滤） */
export async function listOrgUsers(db: Db, query: OrgUsersQuery): Promise<OrgUsers & { query: ReturnType<typeof normalizeQuery> }> {
  const q = normalizeQuery(query);
  const { rows } = await db.query(
    `WITH RECURSIVE
     sel AS (
       SELECT x.id, x.include_sub, x.heads, x.up, row_number() OVER () AS n
       FROM jsonb_to_recordset($4::jsonb) AS x(id text, include_sub boolean, heads boolean, up int)
     ),
     walk AS (
       SELECT s.n, s.id AS dept_id, 0 AS lvl FROM sel s
       UNION ALL
       SELECT w.n, d.parent_id, w.lvl + 1 FROM walk w
         JOIN sel s ON s.n = w.n
         JOIN jz_departments d ON d.id = w.dept_id
       WHERE w.lvl < s.up AND d.parent_id IS NOT NULL
     ),
     targets AS (
       SELECT w.dept_id, s.include_sub, s.heads FROM walk w JOIN sel s ON s.n = w.n WHERE w.lvl = s.up
     ),
     expanded(dept_id, include_sub, heads) AS (
       SELECT dept_id, include_sub, heads FROM targets
       UNION
       SELECT d.id, e.include_sub, e.heads FROM expanded e JOIN jz_departments d ON d.parent_id = e.dept_id WHERE e.include_sub
     ),
     heads AS (${HEADS_SQL}),
     org_units(id) AS (
       SELECT d.id FROM jz_departments d WHERE d.id = ANY($9::text[]) AND d.kind = 'org'
       UNION
       SELECT d.id FROM jz_departments d JOIN org_units o ON d.parent_id = o.id
     ),
     picked AS (
       SELECT unnest($1::text[]) AS user_id
       UNION SELECT u.id FROM jz_users u WHERE u.role_id = ANY($2::text[])
       UNION SELECT pm.user_id FROM jz_position_members pm JOIN jz_positions p ON p.id = pm.position_id
             WHERE p.status = 'active' AND (p.id = ANY($3::text[]) OR p.name = ANY($3::text[]))
       UNION SELECT m.user_id FROM expanded e JOIN jz_department_members m ON m.department_id = e.dept_id WHERE NOT e.heads
       UNION SELECT h.user_id FROM expanded e JOIN heads h ON h.dept_id = e.dept_id
       UNION SELECT m.user_id FROM org_units o JOIN jz_department_members m ON m.department_id = o.id
     ),
     within_d(id, sub) AS (
       SELECT d.id, ($6::boolean OR d.kind = 'org') FROM jz_departments d WHERE d.id = ANY($5::text[])
       UNION
       SELECT c.id, w.sub FROM within_d w JOIN jz_departments c ON c.parent_id = w.id WHERE w.sub
     )
     SELECT u.id FROM picked p JOIN jz_users u ON u.id = p.user_id
     WHERE u.status <> 'disabled' AND NOT COALESCE(u.is_oem_shadow, FALSE)
       AND ($7::boolean IS NOT TRUE OR EXISTS (
         SELECT 1 FROM jz_department_members m JOIN within_d w ON w.id = m.department_id WHERE m.user_id = u.id
       ) OR EXISTS (
         SELECT 1 FROM jz_departments hd JOIN within_d w ON w.id = hd.id WHERE hd.head_user_id = u.id
       ))
       AND ($8::text[] IS NULL OR u.id = ANY($8::text[]))
     ORDER BY u.id
     LIMIT ${ORG_USERS_LIMIT + 1}`,
    [q.userIds, q.roleIds, q.positions, JSON.stringify(q.departments), q.within?.ids ?? [], q.within?.includeSub ?? false, q.within !== null, q.among, q.orgs],
  );
  const truncated = rows.length > ORG_USERS_LIMIT;
  return { userIds: rows.slice(0, ORG_USERS_LIMIT).map((r: { id: string }) => r.id), truncated, query: q };
}

/** 一次计算中复用的组织快照（树与各部门的负责人），按需加载一次 */
interface OrgSnapshot {
  parent: Map<string, string | null>;
  heads: Map<string, Set<string>>;
}

export class ManagerResolver {
  private snapshot: Promise<OrgSnapshot> | null = null;

  constructor(private readonly db: Db) {}

  private load(): Promise<OrgSnapshot> {
    if (!this.snapshot) {
      this.snapshot = (async () => {
        const [tree, heads] = await Promise.all([
          this.db.query(`SELECT id, parent_id FROM jz_departments`),
          this.db.query(`SELECT h.dept_id, h.user_id FROM (${HEADS_SQL}) h JOIN jz_users u ON u.id = h.user_id WHERE u.status <> 'disabled'`),
        ]);
        const parent = new Map<string, string | null>(tree.rows.map((r: any) => [r.id, r.parent_id ?? null]));
        const byDept = new Map<string, Set<string>>();
        for (const r of heads.rows as Array<{ dept_id: string; user_id: string }>) {
          if (!byDept.has(r.dept_id)) byDept.set(r.dept_id, new Set());
          byDept.get(r.dept_id)!.add(r.user_id);
        }
        return { parent, heads: byDept };
      })();
    }
    return this.snapshot;
  }

  /** 从部门起逐级向上，取第一个有（本人以外的）负责人的部门的负责人 */
  private headsAbove(s: OrgSnapshot, start: string, self: string): string[] {
    const seen = new Set<string>();
    let cur: string | null | undefined = start;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const hs = [...(s.heads.get(cur) ?? [])].filter(h => h !== self);
      if (hs.length) return hs;
      cur = s.parent.get(cur);
    }
    return [];
  }

  /** 一批用户的直接上级（不做参数检查、不写审计）。只含在用的用户 */
  async managersOf(ids: readonly string[], opts: ManagerChainOptions = {}): Promise<Record<string, string[]>> {
    const out: Record<string, string[]> = Object.fromEntries(ids.map(id => [id, [] as string[]]));
    if (!ids.length) return out;
    const list = [...ids];
    const [profiles, held, units] = await Promise.all([
      this.db.query(
        `SELECT p.user_id, p.manager_id FROM jz_user_profiles p JOIN jz_users mu ON mu.id = p.manager_id
         WHERE p.user_id = ANY($1::text[]) AND p.manager_id IS NOT NULL AND p.manager_id <> p.user_id AND mu.status <> 'disabled'`,
        [list],
      ),
      this.db.query(
        `SELECT pm.user_id, pm.position_id, pm.is_primary, p.reports_to_id, COALESCE(p.department_id, p.org_id) AS unit
         FROM jz_position_members pm JOIN jz_positions p ON p.id = pm.position_id
         WHERE pm.user_id = ANY($1::text[]) AND p.status = 'active'`,
        [list],
      ),
      this.db.query(
        `SELECT user_id, department_id AS unit FROM jz_department_members WHERE user_id = ANY($1::text[])
         UNION SELECT head_user_id, id FROM jz_departments WHERE head_user_id = ANY($1::text[])`,
        [list],
      ),
    ]);
    const profile = new Map<string, string>();
    for (const r of profiles.rows) profile.set(String(r.user_id), r.manager_id);
    // 计算用的岗位：指定的（须在任）> 主岗
    const context = new Map<string, { reportsTo: string | null; unit: string }>();
    for (const id of list) {
      const mine = held.rows.filter((r: any) => r.user_id === id);
      const wanted = opts.positionIds?.[id];
      const pick = (wanted && mine.find((r: any) => r.position_id === wanted)) || mine.find((r: any) => r.is_primary);
      if (pick) context.set(id, { reportsTo: pick.reports_to_id ?? null, unit: pick.unit });
    }
    const reportsTo = [...new Set([...context.values()].map(c => c.reportsTo).filter((x): x is string => !!x))];
    const holders = new Map<string, string[]>();
    if (reportsTo.length) {
      const { rows } = await this.db.query(
        `SELECT pm.position_id, pm.user_id FROM jz_position_members pm
         JOIN jz_positions p ON p.id = pm.position_id AND p.status = 'active'
         JOIN jz_users u ON u.id = pm.user_id AND u.status <> 'disabled'
         WHERE pm.position_id = ANY($1::text[])`,
        [reportsTo],
      );
      for (const r of rows) {
        if (!holders.has(r.position_id)) holders.set(r.position_id, []);
        holders.get(r.position_id)!.push(r.user_id);
      }
    }
    let snapshot: OrgSnapshot | null = null;
    for (const id of list) {
      const m = profile.get(id);
      if (m) {
        out[id] = [m];
        continue;
      }
      const ctx = context.get(id);
      const line = ctx?.reportsTo ? (holders.get(ctx.reportsTo) ?? []).filter(u => u !== id) : [];
      if (line.length) {
        out[id] = [...new Set(line)].sort();
        continue;
      }
      const bases = ctx ? [ctx.unit] : units.rows.filter((r: any) => r.user_id === id).map((r: any) => r.unit as string);
      if (!bases.length) continue;
      snapshot ??= await this.load();
      out[id] = [...new Set(bases.flatMap(b => this.headsAbove(snapshot!, b, id)))].sort();
    }
    return out;
  }
}

/** 一批用户的直接上级（listUserManagers 的规则，不做参数检查、不写审计） */
export async function managersOf(db: Db, ids: string[], opts: ManagerChainOptions = {}): Promise<Record<string, string[]>> {
  return new ManagerResolver(db).managersOf(ids, opts);
}

export function checkUserIds(userIds: unknown, limit: number): string[] {
  if (!Array.isArray(userIds) || userIds.some(id => typeof id !== 'string')) throw bad('userIds must be an array of strings');
  const ids = [...new Set(userIds as string[])];
  if (ids.length > limit) throw bad(`At most ${limit} users per call`);
  return ids;
}

function checkPositionIds(v: unknown): Record<string, string> | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) throw bad('positionIds must be an object of userId to positionId');
  const out: Record<string, string> = {};
  for (const [k, p] of Object.entries(v as Record<string, unknown>)) {
    if (typeof p !== 'string' || !p.length || p.length > ID_MAX) throw bad(`positionIds.${k} must be a non-empty string`);
    out[k] = p;
  }
  return out;
}

/**
 * 第 1 至 depth 级上级：levels[0] 为直接上级（按 positionIds 指定的岗位或主岗），levels[k] 为 levels[k-1] 中各人的上级的并集
 * （按各人的主岗；去掉链上已出现的人与本人）；某一级为空时停止（不写空的级）
 */
export async function managerChains(db: Db, userIds: unknown, depth: unknown, opts?: ManagerChainOptions): Promise<Record<string, string[][]>> {
  const ids = checkUserIds(userIds, MANAGER_CHAIN_USERS_LIMIT);
  if (!Number.isInteger(depth) || (depth as number) < 1 || (depth as number) > MANAGER_CHAIN_DEPTH_LIMIT) {
    throw bad(`depth must be an integer between 1 and ${MANAGER_CHAIN_DEPTH_LIMIT}`);
  }
  const positionIds = checkPositionIds(opts?.positionIds);
  const resolver = new ManagerResolver(db);
  const out: Record<string, string[][]> = Object.fromEntries(ids.map(id => [id, [] as string[][]]));
  const seen = new Map<string, Set<string>>(ids.map(id => [id, new Set([id])]));
  let frontier = new Map<string, string[]>(ids.map(id => [id, [id]]));
  const known = new Map<string, string[]>();
  for (let k = 0; k < (depth as number) && frontier.size; k++) {
    let firstLevel: Record<string, string[]> | null = null;
    if (k === 0 && positionIds && Object.keys(positionIds).length) {
      // 第一级按指定岗位算，不进共用的缓存（同一人作为别人的上级时按主岗）
      firstLevel = await resolver.managersOf(ids, { positionIds });
    } else {
      const ask = [...new Set([...frontier.values()].flat())].filter(u => !known.has(u));
      if (ask.length) for (const [u, m] of Object.entries(await resolver.managersOf(ask))) known.set(u, m);
    }
    const next = new Map<string, string[]>();
    for (const [user, from] of frontier) {
      const chain = seen.get(user)!;
      const lvl = [...new Set(from.flatMap(f => (firstLevel ? firstLevel[f] : known.get(f)) ?? []))].filter(m => !chain.has(m)).sort();
      if (!lvl.length) continue;
      lvl.forEach(m => chain.add(m));
      out[user].push(lvl);
      next.set(user, lvl);
    }
    frontier = next;
  }
  return out;
}

const likePattern = (keyword: string) => `%${keyword.replace(/[\\%_]/g, m => `\\${m}`)}%`;

export function normalizeSearch(q: OrgSearchQuery) {
  if (!q || typeof q !== 'object') throw bad('query must be an object');
  if (!['user', 'role', 'department', 'org', 'position'].includes(q.kind)) throw bad('kind must be one of user, role, department, org, position');
  if (q.keyword !== undefined && q.keyword !== null && typeof q.keyword !== 'string') throw bad('keyword must be a string');
  const keyword = (q.keyword ?? '').trim();
  if (keyword.length > KEYWORD_MAX) throw bad(`keyword must be at most ${KEYWORD_MAX} characters`);
  const ids = q.ids === undefined || q.ids === null ? null : strings(q.ids, 'ids', ORG_SEARCH_LIMIT);
  const limit = q.limit ?? ORG_SEARCH_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > ORG_SEARCH_LIMIT) throw bad(`limit must be an integer between 1 and ${ORG_SEARCH_LIMIT}`);
  const offset = q.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0 || offset > ORG_SEARCH_OFFSET_LIMIT) throw bad(`offset must be an integer between 0 and ${ORG_SEARCH_OFFSET_LIMIT}`);
  return { kind: q.kind, keyword, ids, limit, offset };
}

const unitEntry = (r: any): OrgEntry => ({
  id: r.id, name: r.name, parentId: r.parent_id ?? null, kind: r.kind, orgId: r.org_id ?? undefined, active: r.status !== 'disabled',
  ...(r.kind === 'org' ? { legalName: r.legal_name ?? null } : {}),
});

/** 按关键字查（分页）或按编号取 */
export async function searchOrg(db: Db, query: OrgSearchQuery): Promise<OrgSearchResult & { query: ReturnType<typeof normalizeSearch> }> {
  const q = normalizeSearch(query);
  const like = q.keyword ? likePattern(q.keyword) : null;
  const page = q.ids ? '' : `LIMIT ${q.limit} OFFSET ${q.offset}`;
  let rows: any[];
  switch (q.kind) {
    case 'user':
      ({ rows } = await db.query(
        `SELECT u.id, u.name, u.status, COALESCE(pp.name, NULLIF(btrim(p.position), '')) AS position,
                COALESCE((SELECT array_agg(m.department_id ORDER BY m.department_id) FROM jz_department_members m
                          JOIN jz_departments d ON d.id = m.department_id WHERE m.user_id = u.id AND d.kind <> 'org'), '{}') AS department_ids,
                COALESCE((SELECT array_agg(x ORDER BY x) FROM jz_user_unit_ids(u.id) x JOIN jz_departments o ON o.id = x WHERE o.kind = 'org'), '{}') AS org_ids,
                COALESCE((SELECT json_agg(json_build_object('id', q.id, 'name', q.name, 'isPrimary', m.is_primary) ORDER BY m.is_primary DESC, q.name, q.id)
                          FROM jz_position_members m JOIN jz_positions q ON q.id = m.position_id WHERE m.user_id = u.id), '[]'::json) AS positions,
                COUNT(*) OVER () AS total
         FROM jz_users u
         LEFT JOIN jz_user_profiles p ON p.user_id = u.id
         LEFT JOIN jz_position_members ppm ON ppm.user_id = u.id AND ppm.is_primary
         LEFT JOIN jz_positions pp ON pp.id = ppm.position_id
         WHERE NOT COALESCE(u.is_oem_shadow, FALSE)
           AND (CASE WHEN $1::text[] IS NOT NULL THEN u.id = ANY($1::text[])
                ELSE u.status <> 'disabled' AND ($2::text IS NULL OR u.name ILIKE $2 ESCAPE '\\' OR u.username ILIKE $2 ESCAPE '\\') END)
         ORDER BY u.name, u.id ${page}`,
        [q.ids, like],
      ));
      return {
        items: rows.map(r => ({
          id: r.id, name: r.name, position: r.position ?? null, positions: r.positions ?? [], departmentIds: r.department_ids ?? [],
          orgIds: r.org_ids ?? [], active: r.status !== 'disabled',
        })),
        total: rows.length ? Number(rows[0].total) : 0,
        query: q,
      };
    case 'role':
      ({ rows } = await db.query(
        `SELECT r.id, r.name, NULLIF(r.description, '') AS description, COUNT(*) OVER () AS total FROM jz_roles r
         WHERE (CASE WHEN $1::text[] IS NOT NULL THEN r.id = ANY($1::text[])
                ELSE $2::text IS NULL OR r.name ILIKE $2 ESCAPE '\\' OR r.id ILIKE $2 ESCAPE '\\' END)
         ORDER BY r.name, r.id ${page}`,
        [q.ids, like],
      ));
      return { items: rows.map(r => ({ id: r.id, name: r.name, description: r.description ?? null })), total: rows.length ? Number(rows[0].total) : 0, query: q };
    case 'department':
    case 'org':
      // department 含组织节点（选部门的控件可选到公司本身，与升级前一致）；org 只有组织
      ({ rows } = await db.query(
        `SELECT d.id, d.name, d.parent_id, d.kind, d.org_id, d.status, d.legal_name, COUNT(*) OVER () AS total FROM jz_departments d
         WHERE ($3::boolean IS NOT TRUE OR d.kind = 'org')
           AND (CASE WHEN $1::text[] IS NOT NULL THEN d.id = ANY($1::text[])
                ELSE d.status <> 'disabled' AND ($2::text IS NULL OR d.name ILIKE $2 ESCAPE '\\' OR d.code ILIKE $2 ESCAPE '\\') END)
         ORDER BY d.sort_order NULLS LAST, d.name, d.id ${page}`,
        [q.ids, like, q.kind === 'org'],
      ));
      return { items: rows.map(unitEntry), total: rows.length ? Number(rows[0].total) : 0, query: q };
    case 'position': {
      ({ rows } = await db.query(
        `SELECT p.id, p.name, p.org_id, p.department_id, p.status, d.name AS department_name, o.name AS org_name,
                (SELECT count(*) FROM jz_position_members pm JOIN jz_users u ON u.id = pm.user_id
                 WHERE pm.position_id = p.id AND u.status <> 'disabled' AND NOT COALESCE(u.is_oem_shadow, FALSE)) AS n,
                COUNT(*) OVER () AS total
         FROM jz_positions p
         LEFT JOIN jz_departments d ON d.id = p.department_id
         LEFT JOIN jz_departments o ON o.id = p.org_id
         WHERE (CASE WHEN $1::text[] IS NOT NULL THEN p.id = ANY($1::text[])
                ELSE p.status = 'active' AND ($2::text IS NULL OR p.name ILIKE $2 ESCAPE '\\' OR p.code ILIKE $2 ESCAPE '\\') END)
         ORDER BY o.sort_order NULLS LAST, o.name, d.sort_order NULLS FIRST, d.name NULLS FIRST, p.sort_order, p.name, p.id ${page}`,
        [q.ids, like],
      ));
      const items: OrgEntry[] = rows.map(r => ({
        id: r.id, name: r.name, orgId: r.org_id, orgName: r.org_name ?? null, departmentId: r.department_id ?? null,
        departmentName: r.department_name ?? null, userCount: Number(r.n), active: r.status !== 'disabled',
      }));
      if (q.ids) {
        // 旧条件按岗位名称保存：不是编号的值按名称取（同名岗位合计人数）
        const missing = q.ids.filter(id => !rows.some(r => r.id === id));
        if (missing.length) {
          const legacy = await db.query(
            `SELECT p.name, count(DISTINCT pm.user_id) FILTER (WHERE u.status <> 'disabled' AND NOT COALESCE(u.is_oem_shadow, FALSE)) AS n
             FROM jz_positions p LEFT JOIN jz_position_members pm ON pm.position_id = p.id LEFT JOIN jz_users u ON u.id = pm.user_id
             WHERE p.name = ANY($1::text[]) AND p.status = 'active' GROUP BY p.name ORDER BY p.name`,
            [missing],
          );
          for (const r of legacy.rows) items.push({ id: r.name, name: r.name, userCount: Number(r.n), legacy: true, active: true });
        }
        return { items, total: items.length, query: q };
      }
      return { items, total: rows.length ? Number(rows[0].total) : 0, query: q };
    }
  }
}

/** 组织与部门树（平铺，按排序与名称）；orgId 给出时为该组织及其下全部节点 */
export async function orgTree(db: Db, opts: { orgId?: string | null } = {}): Promise<OrgTree> {
  const orgId = opts?.orgId ?? null;
  if (orgId !== null && (typeof orgId !== 'string' || !orgId.length || orgId.length > ID_MAX)) throw bad('orgId must be a non-empty string');
  const { rows } = await db.query(
    `WITH RECURSIVE sub(id) AS (
       SELECT id FROM jz_departments WHERE id = $1
       UNION
       SELECT d.id FROM jz_departments d JOIN sub ON d.parent_id = sub.id
     )
     SELECT d.id, d.kind, d.parent_id, d.org_id, d.name, d.status, d.sort_order FROM jz_departments d
     WHERE $1::text IS NULL OR d.id IN (SELECT id FROM sub)
     ORDER BY d.sort_order NULLS LAST, d.name, d.id
     LIMIT ${ORG_TREE_LIMIT + 1}`,
    [orgId],
  );
  return {
    items: rows.slice(0, ORG_TREE_LIMIT).map(r => ({
      id: r.id, kind: r.kind, parentId: r.parent_id ?? null, orgId: r.org_id, name: r.name, active: r.status !== 'disabled', sortOrder: r.sort_order ?? 0,
    })),
    truncated: rows.length > ORG_TREE_LIMIT,
  };
}

/** 一批账户的任职（主岗在前）；每次最多 100 个 */
export async function userAssignments(db: Db, userIds: unknown): Promise<Record<string, Assignment[]>> {
  return loadAssignments(db, checkUserIds(userIds, USER_ASSIGNMENTS_LIMIT));
}
