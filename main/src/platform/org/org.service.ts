/**
 * 组织架构与岗位的维护（设计：docs/组织架构与岗位账户重构-设计方案.md §3、§4.1；任务 T2）。
 * - 树：组织（kind=org）与部门（kind=dept）同在 jz_departments。部门必须有上级；组织的上级只能是组织或为空。
 *   org_id 组织为自身、部门为最近的组织祖先，新建与移动时写入；移动时防环，整棵子树与其中岗位的 org_id 一并更新。
 *   删除有下级或岗位的节点时拒绝并给出阻塞项；最后一个顶级组织不能删除。
 * - 岗位：属于组织，可挂在本组织的部门下；汇报岗位须同组织、不成环；岗位序列须同组织。
 * - 任职：全量设置账户的岗位（至多一个主岗；没有标主岗时保留原主岗，否则取第一个）。事务内重算该账户 source='position' 的
 *   部门成员（任组织级岗位为组织节点的成员），手工成员不动；再把主岗的岗位名与部门名（组织级岗位为组织名）回写到资料的展示列。
 * 树与汇报线的修改用事务级咨询锁串行，避免并发移动造成环。
 */
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'crypto';
import type { PoolClient } from 'pg';
import { DbService } from '../../db/db.service';
import type {
  Assignment, AssignmentInput, CategoryInput, DeleteBlockers, OrgStatus, OrgTreeNode, OrgUnit, Position, PositionCategory,
  PositionInput, PositionMember, PositionQuery, UnitInput, UnitKind,
} from './org.types';

type Q = Pick<PoolClient, 'query'> | Pick<DbService, 'query'>;

const NAME_MAX = 100;
const TEXT_MAX = 200;
const DESCRIPTION_MAX = 2000;
export const ASSIGNMENTS_PER_USER_MAX = 50;
export const ASSIGNMENT_USERS_MAX = 100;
/** 树与汇报线修改的咨询锁 */
const TREE_LOCK = 0x6f726731; // 'org1'
const POSITION_LOCK = 0x6f726732; // 'org2'

const bad = (msg: string) => new BadRequestException(msg);

function name(v: unknown, label = '名称'): string {
  if (typeof v !== 'string' || !v.trim()) throw bad(`${label}不能为空`);
  const s = v.trim();
  if (s.length > NAME_MAX) throw bad(`${label}不能超过 ${NAME_MAX} 个字`);
  return s;
}

function optText(v: unknown, label: string, max = TEXT_MAX): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw bad(`${label}须为文本`);
  const s = v.trim();
  if (s.length > max) throw bad(`${label}不能超过 ${max} 个字`);
  return s || null;
}

function optId(v: unknown, label: string): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.length > 100) throw bad(`${label}无效`);
  return v;
}

function status(v: unknown): OrgStatus {
  if (v !== 'active' && v !== 'disabled') throw bad('状态须为 active 或 disabled');
  return v;
}

function sortOrder(v: unknown): number {
  if (v === undefined || v === null) return 0;
  if (!Number.isInteger(v) || Math.abs(v as number) > 1_000_000) throw bad('排序须为整数');
  return v as number;
}

/** 唯一约束、外键错误转为 409、400 */
function pgError(err: any, what: string): never {
  if (err?.code === '23505') {
    const c = String(err.constraint ?? '');
    if (c === 'uq_departments_parent_slug') throw new ConflictException('同一上级下已有相同标识（slug）的节点');
    if (c === 'uq_positions_code') throw new ConflictException('本组织已有相同编码的岗位');
    if (c === 'uq_positions_name') throw new ConflictException('同一部门下已有同名岗位');
    throw new ConflictException(`${what}重复`);
  }
  if (err?.code === '23503') throw bad(`${what}引用的对象不存在`);
  throw err;
}

const toUnit = (r: any): OrgUnit => ({
  id: r.id,
  kind: r.kind,
  parentId: r.parent_id ?? null,
  orgId: r.org_id,
  name: r.name,
  code: r.code ?? null,
  slug: r.slug ?? null,
  legalName: r.legal_name ?? null,
  creditCode: r.credit_code ?? null,
  headUserId: r.head_user_id ?? null,
  status: r.status,
  sortOrder: r.sort_order ?? 0,
});

const toPosition = (r: any): Position => ({
  id: r.id,
  orgId: r.org_id,
  departmentId: r.department_id ?? null,
  categoryId: r.category_id ?? null,
  name: r.name,
  code: r.code ?? null,
  grade: r.grade ?? null,
  reportsToId: r.reports_to_id ?? null,
  isHead: !!r.is_head,
  headcount: r.headcount ?? null,
  status: r.status,
  description: r.description ?? null,
  sortOrder: r.sort_order ?? 0,
  ...(r.member_count !== undefined ? { memberCount: Number(r.member_count) } : {}),
});

const toCategory = (r: any): PositionCategory => ({
  id: r.id, orgId: r.org_id, parentId: r.parent_id ?? null, name: r.name, sortOrder: r.sort_order ?? 0,
});

/** 一批账户的任职（主岗在前）；查不到的账户为空数组。首方门面 listUserAssignments 也用它 */
export async function loadAssignments(q: Q, userIds: readonly string[]): Promise<Record<string, Assignment[]>> {
  if (!Array.isArray(userIds) || userIds.some(u => typeof u !== 'string')) throw bad('userIds 须为字符串数组');
  const ids = [...new Set(userIds)];
  if (ids.length > ASSIGNMENT_USERS_MAX) throw bad(`每次最多 ${ASSIGNMENT_USERS_MAX} 个账户`);
  const out: Record<string, Assignment[]> = Object.fromEntries(ids.map(id => [id, [] as Assignment[]]));
  if (!ids.length) return out;
  const { rows } = await q.query(
    `SELECT pm.user_id, p.id AS position_id, p.name AS position_name, pm.is_primary, p.department_id, d.name AS department_name,
            p.org_id, o.name AS org_name
     FROM jz_position_members pm
     JOIN jz_positions p ON p.id = pm.position_id
     JOIN jz_departments o ON o.id = p.org_id
     LEFT JOIN jz_departments d ON d.id = p.department_id
     WHERE pm.user_id = ANY($1::text[])
     ORDER BY pm.user_id, pm.is_primary DESC, o.sort_order, o.name, d.sort_order NULLS FIRST, d.name NULLS FIRST, p.sort_order, p.name`,
    [ids],
  );
  for (const r of rows) {
    out[r.user_id].push({
      positionId: r.position_id, positionName: r.position_name, isPrimary: !!r.is_primary,
      departmentId: r.department_id ?? null, departmentName: r.department_name ?? null, orgId: r.org_id, orgName: r.org_name,
    });
  }
  return out;
}

@Injectable()
export class OrgService {
  constructor(private readonly db: DbService) {}

  // ═══════════════════════════════ 树 ═══════════════════════════════

  /** 最早建立的顶级组织（旧接口新建部门没有上级时挂到这里）；没有组织时为 null */
  async getDefaultOrgId(q: Q = this.db): Promise<string | null> {
    const { rows } = await q.query(
      `SELECT id FROM jz_departments WHERE kind = 'org' AND parent_id IS NULL ORDER BY created_at, id LIMIT 1`);
    return rows[0]?.id ?? null;
  }

  async getUnit(id: string, q: Q = this.db): Promise<OrgUnit> {
    const { rows } = await q.query(`SELECT * FROM jz_departments WHERE id = $1`, [id]);
    if (!rows[0]) throw new NotFoundException('组织或部门不存在');
    return toUnit(rows[0]);
  }

  /** 整棵树（orgId 给出时为该组织及其下全部节点，含子组织），平铺，按排序与名称 */
  async listTree(orgId?: string | null): Promise<OrgTreeNode[]> {
    const root = optId(orgId, '组织');
    if (root) {
      const u = await this.getUnit(root);
      if (u.kind !== 'org') throw bad('须指定组织');
    }
    const { rows } = await this.db.query(
      `WITH RECURSIVE sub(id) AS (
         SELECT id FROM jz_departments WHERE id = $1
         UNION
         SELECT d.id FROM jz_departments d JOIN sub ON d.parent_id = sub.id
       )
       SELECT d.*,
         (SELECT count(*) FROM jz_positions p
            WHERE (d.kind = 'dept' AND p.department_id = d.id) OR (d.kind = 'org' AND p.org_id = d.id AND p.department_id IS NULL)) AS position_count,
         (SELECT count(*) FROM jz_department_members m WHERE m.department_id = d.id) AS member_count
       FROM jz_departments d
       WHERE $1::text IS NULL OR d.id IN (SELECT id FROM sub)
       ORDER BY d.sort_order NULLS LAST, d.name, d.id`,
      [root],
    );
    return rows.map(r => ({ ...toUnit(r), positionCount: Number(r.position_count), memberCount: Number(r.member_count) }));
  }

  /** 按节点类型检查上级：部门必须有上级；组织的上级只能是组织或为空。返回上级（没有时为 null） */
  private async checkParent(q: Q, kind: UnitKind, parentId: string | null): Promise<OrgUnit | null> {
    if (!parentId) {
      if (kind === 'dept') throw bad('部门必须有上级（组织或部门）');
      return null;
    }
    const { rows } = await q.query(`SELECT * FROM jz_departments WHERE id = $1`, [parentId]);
    if (!rows[0]) throw bad('上级不存在');
    const parent = toUnit(rows[0]);
    if (kind === 'org' && parent.kind !== 'org') throw bad('组织的上级只能是组织');
    return parent;
  }

  private async checkUser(q: Q, userId: string | null, label: string): Promise<void> {
    if (!userId) return;
    const { rows } = await q.query(`SELECT 1 FROM jz_users WHERE id = $1`, [userId]);
    if (!rows[0]) throw bad(`${label}不存在`);
  }

  async createUnit(input: UnitInput): Promise<OrgUnit> {
    const kind: UnitKind = input.kind ?? 'dept';
    if (kind !== 'org' && kind !== 'dept') throw bad('类型须为 org 或 dept');
    const unitName = name(input.name);
    const parentId = optId(input.parentId, '上级');
    const headUserId = optId(input.headUserId, '负责人');
    const values = {
      code: optText(input.code, '编码', NAME_MAX),
      slug: optText(input.slug, '标识', NAME_MAX),
      legalName: kind === 'org' ? optText(input.legalName, '法人全称') : null,
      creditCode: kind === 'org' ? optText(input.creditCode, '统一社会信用代码', 50) : null,
      status: input.status === undefined ? 'active' : status(input.status),
      sortOrder: sortOrder(input.sortOrder),
    };
    return this.db.transaction(async c => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [TREE_LOCK]);
      const parent = await this.checkParent(c, kind, parentId);
      await this.checkUser(c, headUserId, '负责人');
      const id = crypto.randomUUID();
      const orgId = kind === 'org' ? id : parent!.orgId;
      try {
        await c.query(
          `INSERT INTO jz_departments (id, kind, parent_id, org_id, name, code, slug, legal_name, credit_code, head_user_id, status, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [id, kind, parentId, orgId, unitName, values.code, values.slug, values.legalName, values.creditCode, headUserId, values.status, values.sortOrder],
        );
      } catch (err) {
        pgError(err, '节点');
      }
      return this.getUnit(id, c);
    });
  }

  /** 修改节点的属性；parentId 变化时等同于移动。类型不能改 */
  async updateUnit(id: string, patch: UnitInput): Promise<OrgUnit> {
    const current = await this.getUnit(id);
    if (patch.kind !== undefined && patch.kind !== current.kind) throw bad('不能修改节点类型');
    if (patch.parentId !== undefined && (patch.parentId || null) !== current.parentId) await this.moveUnit(id, patch.parentId ?? null);
    const sets: string[] = [];
    const vals: unknown[] = [];
    const set = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
    if (patch.name !== undefined) set('name', name(patch.name));
    if (patch.code !== undefined) set('code', optText(patch.code, '编码', NAME_MAX));
    if (patch.slug !== undefined) set('slug', optText(patch.slug, '标识', NAME_MAX));
    if (patch.legalName !== undefined && current.kind === 'org') set('legal_name', optText(patch.legalName, '法人全称'));
    if (patch.creditCode !== undefined && current.kind === 'org') set('credit_code', optText(patch.creditCode, '统一社会信用代码', 50));
    if (patch.status !== undefined) set('status', status(patch.status));
    if (patch.sortOrder !== undefined) set('sort_order', sortOrder(patch.sortOrder));
    if (patch.headUserId !== undefined) {
      const head = optId(patch.headUserId, '负责人');
      await this.checkUser(this.db, head, '负责人');
      set('head_user_id', head);
    }
    if (!sets.length) return this.getUnit(id);
    return this.db.transaction(async c => {
      vals.push(id);
      try {
        await c.query(`UPDATE jz_departments SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${vals.length}`, vals);
      } catch (err) {
        pgError(err, '节点');
      }
      if (patch.name !== undefined) await this.refreshProfiles(c, await this.primaryHoldersOfUnit(c, id));
      return this.getUnit(id, c);
    });
  }

  /** 移动节点：检查上级与环，更新整棵子树与其中岗位的 org_id；跨组织后清除不同组织的汇报岗位与岗位序列 */
  async moveUnit(id: string, parentId: string | null): Promise<OrgUnit> {
    const target = optId(parentId, '上级');
    return this.db.transaction(async c => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [TREE_LOCK]);
      const unit = await this.getUnit(id, c);
      await this.checkParent(c, unit.kind, target);
      if (target) {
        if (target === id) throw bad('不能把节点移到自己下面');
        const { rows } = await c.query(
          `WITH RECURSIVE sub(id) AS (
             SELECT id FROM jz_departments WHERE id = $1
             UNION
             SELECT d.id FROM jz_departments d JOIN sub ON d.parent_id = sub.id
           ) SELECT 1 FROM sub WHERE id = $2`,
          [id, target],
        );
        if (rows.length) throw bad('不能把节点移到自己的下级下面');
      }
      await c.query(`UPDATE jz_departments SET parent_id = $2, updated_at = NOW() WHERE id = $1`, [id, target]);
      await c.query(
        `WITH RECURSIVE t(id, org_id) AS (
           SELECT d.id, CASE WHEN d.kind = 'org' THEN d.id ELSE p.org_id END
             FROM jz_departments d LEFT JOIN jz_departments p ON p.id = d.parent_id WHERE d.id = $1
           UNION ALL
           SELECT ch.id, CASE WHEN ch.kind = 'org' THEN ch.id ELSE t.org_id END
             FROM jz_departments ch JOIN t ON ch.parent_id = t.id
         )
         UPDATE jz_departments d SET org_id = t.org_id FROM t WHERE d.id = t.id AND d.org_id IS DISTINCT FROM t.org_id`,
        [id],
      );
      await this.realignPositions(c);
      return this.getUnit(id, c);
    });
  }

  /** 岗位的 org_id 跟随其部门；之后清除跨组织的汇报岗位与岗位序列 */
  private async realignPositions(c: Q): Promise<void> {
    await c.query(
      `UPDATE jz_positions p SET org_id = d.org_id, updated_at = NOW() FROM jz_departments d
       WHERE p.department_id = d.id AND p.org_id <> d.org_id`);
    await c.query(
      `UPDATE jz_positions p SET category_id = NULL, updated_at = NOW()
       WHERE p.category_id IS NOT NULL AND EXISTS (SELECT 1 FROM jz_position_categories k WHERE k.id = p.category_id AND k.org_id <> p.org_id)`);
    await c.query(
      `UPDATE jz_positions p SET reports_to_id = NULL, updated_at = NOW()
       WHERE p.reports_to_id IS NOT NULL AND EXISTS (SELECT 1 FROM jz_positions r WHERE r.id = p.reports_to_id AND r.org_id <> p.org_id)`);
  }

  async deleteBlockers(id: string, q: Q = this.db): Promise<DeleteBlockers> {
    const unit = await this.getUnit(id, q);
    const { rows } = await q.query(
      `SELECT (SELECT count(*) FROM jz_departments WHERE parent_id = $1) AS children,
              (SELECT count(*) FROM jz_positions WHERE ${unit.kind === 'org' ? 'org_id = $1' : 'department_id = $1'}) AS positions`,
      [id],
    );
    return { children: Number(rows[0].children), positions: Number(rows[0].positions) };
  }

  /** 删除节点：有下级或岗位时拒绝（409，带 blockers）；手工成员随之删除；最后一个顶级组织不能删除 */
  async deleteUnit(id: string): Promise<void> {
    await this.db.transaction(async c => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [TREE_LOCK]);
      const unit = await this.getUnit(id, c);
      const blockers = await this.deleteBlockers(id, c);
      if (blockers.children || blockers.positions) {
        const parts = [blockers.children ? `${blockers.children} 个下级` : '', blockers.positions ? `${blockers.positions} 个岗位` : ''].filter(Boolean);
        throw new ConflictException({ message: `还有${parts.join('、')}，不能删除`, details: { blockers } });
      }
      if (unit.kind === 'org' && !unit.parentId) {
        const { rows } = await c.query(`SELECT count(*) AS n FROM jz_departments WHERE kind = 'org' AND parent_id IS NULL`);
        if (Number(rows[0].n) <= 1) throw new ConflictException('至少保留一个组织');
      }
      await c.query(`DELETE FROM jz_departments WHERE id = $1`, [id]);
    });
  }

  // ═══════════════════════════════ 部门成员（手工） ═══════════════════════════════

  async listMembers(unitId: string): Promise<Array<{ id: string; userId: string; name: string; email: string; role: string; source: string }>> {
    await this.getUnit(unitId);
    const { rows } = await this.db.query(
      `SELECT m.id, m.user_id, u.name, u.email, m.role, m.source FROM jz_department_members m JOIN jz_users u ON u.id = m.user_id
       WHERE m.department_id = $1 ORDER BY u.name, u.id`,
      [unitId],
    );
    return rows.map(r => ({ id: r.id, userId: r.user_id, name: r.name, email: r.email, role: r.role, source: r.source }));
  }

  /** 手工加入（已因任职成为成员时改记为手工，取消任职后仍保留） */
  async addMember(unitId: string, userId: string, role: unknown = 'member'): Promise<{ id: string }> {
    if (role !== 'member' && role !== 'editor' && role !== 'head') throw bad('成员角色须为 member、editor 或 head');
    await this.getUnit(unitId);
    await this.checkUser(this.db, optId(userId, '用户'), '用户');
    const { rows } = await this.db.query(
      `INSERT INTO jz_department_members (department_id, user_id, role, source) VALUES ($1, $2, $3, 'manual')
       ON CONFLICT (department_id, user_id) DO UPDATE SET role = EXCLUDED.role, source = 'manual'
       RETURNING id`,
      [unitId, userId, role],
    );
    return { id: rows[0].id };
  }

  /** 移除成员；仍任该部门岗位的，重算后保留一行任职派生的成员 */
  async removeMember(unitId: string, memberId: string): Promise<void> {
    await this.db.transaction(async c => {
      const { rows } = await c.query(`DELETE FROM jz_department_members WHERE id = $1 AND department_id = $2 RETURNING user_id`, [memberId, unitId]);
      if (rows[0]) await this.syncMembership(c, [rows[0].user_id]);
    });
  }

  // ═══════════════════════════════ 岗位序列 ═══════════════════════════════

  private async requireOrg(q: Q, orgId: unknown): Promise<OrgUnit> {
    const id = optId(orgId, '组织');
    if (!id) throw bad('须指定组织');
    const { rows } = await q.query(`SELECT * FROM jz_departments WHERE id = $1`, [id]);
    if (!rows[0] || rows[0].kind !== 'org') throw bad('组织不存在');
    return toUnit(rows[0]);
  }

  async listCategories(orgId: string): Promise<PositionCategory[]> {
    await this.requireOrg(this.db, orgId);
    const { rows } = await this.db.query(
      `SELECT * FROM jz_position_categories WHERE org_id = $1 ORDER BY sort_order, name, id`, [orgId]);
    return rows.map(toCategory);
  }

  private async getCategory(q: Q, id: string): Promise<PositionCategory> {
    const { rows } = await q.query(`SELECT * FROM jz_position_categories WHERE id = $1`, [id]);
    if (!rows[0]) throw new NotFoundException('岗位序列不存在');
    return toCategory(rows[0]);
  }

  async createCategory(input: CategoryInput): Promise<PositionCategory> {
    const org = await this.requireOrg(this.db, input.orgId);
    const parentId = optId(input.parentId, '上级序列');
    if (parentId && (await this.getCategory(this.db, parentId)).orgId !== org.id) throw bad('上级序列不属于本组织');
    const id = crypto.randomUUID();
    await this.db.query(
      `INSERT INTO jz_position_categories (id, org_id, parent_id, name, sort_order) VALUES ($1, $2, $3, $4, $5)`,
      [id, org.id, parentId, name(input.name), sortOrder(input.sortOrder)],
    );
    return this.getCategory(this.db, id);
  }

  async updateCategory(id: string, patch: CategoryInput): Promise<PositionCategory> {
    const cur = await this.getCategory(this.db, id);
    if (patch.orgId !== undefined && patch.orgId !== cur.orgId) throw bad('不能修改岗位序列的组织');
    return this.db.transaction(async c => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [POSITION_LOCK]);
      const sets: string[] = [];
      const vals: unknown[] = [];
      const set = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
      if (patch.name !== undefined) set('name', name(patch.name));
      if (patch.sortOrder !== undefined) set('sort_order', sortOrder(patch.sortOrder));
      if (patch.parentId !== undefined) {
        const parentId = optId(patch.parentId, '上级序列');
        if (parentId) {
          if ((await this.getCategory(c, parentId)).orgId !== cur.orgId) throw bad('上级序列不属于本组织');
          const { rows } = await c.query(
            `WITH RECURSIVE up(id) AS (
               SELECT $1::text UNION SELECT k.parent_id FROM jz_position_categories k JOIN up ON k.id = up.id WHERE k.parent_id IS NOT NULL
             ) SELECT 1 FROM up WHERE id = $2`,
            [parentId, id],
          );
          if (rows.length) throw bad('岗位序列的上级不能是自己或自己的下级');
        }
        set('parent_id', parentId);
      }
      if (sets.length) {
        vals.push(id);
        await c.query(`UPDATE jz_position_categories SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
      }
      return this.getCategory(c, id);
    });
  }

  /** 删除序列（含下级序列）；其中岗位的序列置空 */
  async deleteCategory(id: string): Promise<void> {
    await this.getCategory(this.db, id);
    await this.db.query(`DELETE FROM jz_position_categories WHERE id = $1`, [id]);
  }

  // ═══════════════════════════════ 岗位 ═══════════════════════════════

  async getPosition(id: string, q: Q = this.db): Promise<Position> {
    const { rows } = await q.query(
      `SELECT p.*, (SELECT count(*) FROM jz_position_members pm JOIN jz_users u ON u.id = pm.user_id
                    WHERE pm.position_id = p.id AND u.status <> 'disabled') AS member_count
       FROM jz_positions p WHERE p.id = $1`, [id]);
    if (!rows[0]) throw new NotFoundException('岗位不存在');
    return toPosition(rows[0]);
  }

  async listPositions(query: PositionQuery = {}): Promise<Position[]> {
    const keyword = optText(query.keyword, '关键字', 50);
    const { rows } = await this.db.query(
      `SELECT p.*, (SELECT count(*) FROM jz_position_members pm JOIN jz_users u ON u.id = pm.user_id
                    WHERE pm.position_id = p.id AND u.status <> 'disabled') AS member_count
       FROM jz_positions p
       WHERE ($1::text IS NULL OR p.org_id = $1)
         AND ($2::text IS NULL OR p.department_id = $2)
         AND ($3::text IS NULL OR p.category_id = $3)
         AND ($4::text IS NULL OR p.name ILIKE $4 ESCAPE '\\' OR p.code ILIKE $4 ESCAPE '\\')
         AND ($5::boolean OR p.status = 'active')
       ORDER BY p.sort_order, p.name, p.id`,
      [optId(query.orgId, '组织'), optId(query.departmentId, '部门'), optId(query.categoryId, '岗位序列'),
        keyword ? `%${keyword.replace(/[\\%_]/g, m => `\\${m}`)}%` : null, query.includeDisabled === true],
    );
    return rows.map(toPosition);
  }

  /** 归属（组织、部门）、序列与汇报岗位的检查；返回岗位的组织 */
  private async checkPositionRefs(
    c: Q, input: PositionInput, current: Position | null,
  ): Promise<{ orgId: string; departmentId: string | null }> {
    const departmentId = input.departmentId !== undefined ? optId(input.departmentId, '部门') : current?.departmentId ?? null;
    let orgId: string;
    if (departmentId) {
      const dept = await this.getUnit(departmentId, c).catch(() => { throw bad('部门不存在'); });
      if (dept.kind !== 'dept') throw bad('岗位的部门须为部门（组织级岗位不填部门）');
      orgId = dept.orgId;
      if (input.orgId !== undefined && input.orgId !== orgId) throw bad('部门不属于指定的组织');
    } else if (current) {
      orgId = current.orgId;
    } else {
      orgId = (await this.requireOrg(c, input.orgId)).id;
    }
    if (current && orgId !== current.orgId) throw bad('岗位不能改到其他组织');
    if (input.categoryId) {
      const k = await this.getCategory(c, input.categoryId).catch(() => { throw bad('岗位序列不存在'); });
      if (k.orgId !== orgId) throw bad('岗位序列不属于本组织');
    }
    const reportsTo = input.reportsToId !== undefined ? optId(input.reportsToId, '汇报岗位') : null;
    if (reportsTo) {
      const r = await this.getPosition(reportsTo, c).catch(() => { throw bad('汇报岗位不存在'); });
      if (r.orgId !== orgId) throw bad('汇报岗位须在同一组织');
      if (current) {
        if (reportsTo === current.id) throw bad('汇报岗位不能是自己');
        const { rows } = await c.query(
          `WITH RECURSIVE up(id) AS (
             SELECT $1::text UNION SELECT p.reports_to_id FROM jz_positions p JOIN up ON p.id = up.id WHERE p.reports_to_id IS NOT NULL
           ) SELECT 1 FROM up WHERE id = $2`,
          [reportsTo, current.id],
        );
        if (rows.length) throw bad('汇报关系不能成环');
      }
    }
    return { orgId, departmentId };
  }

  private positionValues(input: PositionInput, creating: boolean): Record<string, unknown> {
    const v: Record<string, unknown> = {};
    if (creating || input.name !== undefined) v.name = name(input.name, '岗位名称');
    if (input.code !== undefined) v.code = optText(input.code, '编码', NAME_MAX);
    if (input.grade !== undefined) v.grade = optText(input.grade, '职级', NAME_MAX);
    if (input.categoryId !== undefined) v.category_id = optId(input.categoryId, '岗位序列');
    if (input.reportsToId !== undefined) v.reports_to_id = optId(input.reportsToId, '汇报岗位');
    if (input.isHead !== undefined) {
      if (typeof input.isHead !== 'boolean') throw bad('负责人岗位须为是或否');
      v.is_head = input.isHead;
    }
    if (input.headcount !== undefined) {
      if (input.headcount !== null && (!Number.isInteger(input.headcount) || input.headcount < 0 || input.headcount > 1_000_000)) throw bad('编制人数须为不小于 0 的整数');
      v.headcount = input.headcount;
    }
    if (input.status !== undefined) v.status = status(input.status);
    if (input.description !== undefined) v.description = optText(input.description, '说明', DESCRIPTION_MAX);
    if (input.sortOrder !== undefined) v.sort_order = sortOrder(input.sortOrder);
    return v;
  }

  async createPosition(input: PositionInput): Promise<Position> {
    const values = this.positionValues(input, true);
    return this.db.transaction(async c => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [POSITION_LOCK]);
      const { orgId, departmentId } = await this.checkPositionRefs(c, input, null);
      const id = crypto.randomUUID();
      const cols = ['id', 'org_id', 'department_id', ...Object.keys(values)];
      const vals = [id, orgId, departmentId, ...Object.values(values)];
      try {
        await c.query(`INSERT INTO jz_positions (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, vals);
      } catch (err) {
        pgError(err, '岗位');
      }
      return this.getPosition(id, c);
    });
  }

  /** 修改岗位；部门变化时重算任职人的部门成员，名称或部门变化时回写主岗任职人的资料展示值 */
  async updatePosition(id: string, patch: PositionInput): Promise<Position> {
    const values = this.positionValues(patch, false);
    return this.db.transaction(async c => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [POSITION_LOCK]);
      const current = await this.getPosition(id, c);
      const { departmentId } = await this.checkPositionRefs(c, patch, current);
      const deptChanged = patch.departmentId !== undefined && departmentId !== current.departmentId;
      if (deptChanged) values.department_id = departmentId;
      const cols = Object.keys(values);
      if (cols.length) {
        try {
          await c.query(
            `UPDATE jz_positions SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = NOW() WHERE id = $1`,
            [id, ...Object.values(values)],
          );
        } catch (err) {
          pgError(err, '岗位');
        }
      }
      if (deptChanged || values.name !== undefined) {
        const { rows } = await c.query(`SELECT user_id FROM jz_position_members WHERE position_id = $1`, [id]);
        const users = rows.map(r => r.user_id as string);
        if (deptChanged) await this.syncMembership(c, users);
        await this.refreshProfiles(c, users);
      }
      return this.getPosition(id, c);
    });
  }

  /** 删除岗位：有任职人时拒绝（409）；汇报到它的岗位的汇报岗位置空 */
  async deletePosition(id: string): Promise<void> {
    const p = await this.getPosition(id);
    const { rows } = await this.db.query(`SELECT count(*) AS n FROM jz_position_members WHERE position_id = $1`, [id]);
    const n = Number(rows[0].n);
    if (n) throw new ConflictException({ message: `岗位「${p.name}」还有 ${n} 人任职，不能删除`, details: { blockers: { members: n } } });
    await this.db.query(`DELETE FROM jz_positions WHERE id = $1`, [id]);
  }

  async listPositionMembers(positionId: string): Promise<PositionMember[]> {
    await this.getPosition(positionId);
    const { rows } = await this.db.query(
      `SELECT u.id, u.name, u.username, u.status, pm.is_primary FROM jz_position_members pm JOIN jz_users u ON u.id = pm.user_id
       WHERE pm.position_id = $1 ORDER BY pm.is_primary DESC, u.name, u.id`,
      [positionId],
    );
    return rows.map(r => ({ userId: r.id, name: r.name, username: r.username ?? null, status: r.status, isPrimary: !!r.is_primary }));
  }

  // ═══════════════════════════════ 任职 ═══════════════════════════════

  /** 一批账户的任职（主岗在前）；查不到的账户为空数组 */
  async getAssignments(userIds: readonly string[], q: Q = this.db): Promise<Record<string, Assignment[]>> {
    return loadAssignments(q, userIds);
  }

  /**
   * 全量设置账户的岗位。至多一个主岗；没有标主岗时保留原主岗（仍在列表中时），否则取第一个。
   * 新加的岗位须在用；已任的停用岗位可以保留。事务内重算部门成员与资料展示值。
   */
  async setUserPositions(userId: string, items: unknown): Promise<Assignment[]> {
    if (!Array.isArray(items)) throw bad('positions 须为数组');
    if (items.length > ASSIGNMENTS_PER_USER_MAX) throw bad(`每个账户最多 ${ASSIGNMENTS_PER_USER_MAX} 个岗位`);
    const list = (items as AssignmentInput[]).map((it, i) => {
      if (!it || typeof it !== 'object' || typeof it.positionId !== 'string' || !it.positionId) throw bad(`positions[${i}].positionId 无效`);
      if (it.isPrimary !== undefined && typeof it.isPrimary !== 'boolean') throw bad(`positions[${i}].isPrimary 须为是或否`);
      return { positionId: it.positionId, isPrimary: it.isPrimary === true };
    });
    const ids = list.map(x => x.positionId);
    if (new Set(ids).size !== ids.length) throw bad('岗位不能重复');
    if (list.filter(x => x.isPrimary).length > 1) throw bad('只能有一个主岗');

    return this.db.transaction(async c => {
      const { rows: users } = await c.query(`SELECT id FROM jz_users WHERE id = $1`, [userId]);
      if (!users[0]) throw new NotFoundException('账户不存在');
      const { rows: found } = await c.query(`SELECT id, name, status FROM jz_positions WHERE id = ANY($1::text[])`, [ids]);
      const byId = new Map<string, { name: string; status: string }>(found.map(r => [r.id as string, r]));
      const missing = ids.filter(id => !byId.has(id));
      if (missing.length) throw bad(`岗位不存在：${missing.join('、')}`);
      const { rows: held } = await c.query(`SELECT position_id, is_primary FROM jz_position_members WHERE user_id = $1`, [userId]);
      const heldIds = new Set(held.map(r => r.position_id as string));
      const disabled = ids.filter(id => !heldIds.has(id) && byId.get(id)!.status !== 'active');
      if (disabled.length) throw bad(`岗位已停用：${disabled.map(id => byId.get(id)!.name).join('、')}`);

      let primary = list.find(x => x.isPrimary)?.positionId ?? null;
      if (!primary && list.length) {
        const old = held.find(r => r.is_primary)?.position_id;
        primary = old && ids.includes(old) ? old : ids[0];
      }

      await c.query(`SELECT set_config('jz.profile_change_source', 'org', true)`);
      await c.query(`DELETE FROM jz_position_members WHERE user_id = $1 AND NOT (position_id = ANY($2::text[]))`, [userId, ids]);
      await c.query(`UPDATE jz_position_members SET is_primary = FALSE WHERE user_id = $1 AND is_primary`, [userId]);
      if (ids.length) {
        await c.query(
          `INSERT INTO jz_position_members (position_id, user_id, is_primary)
           SELECT x, $1, x = $3 FROM unnest($2::text[]) AS x
           ON CONFLICT (position_id, user_id) DO UPDATE SET is_primary = EXCLUDED.is_primary`,
          [userId, ids, primary],
        );
      }
      await this.syncMembership(c, [userId]);
      await this.refreshProfiles(c, [userId]);
      return (await this.getAssignments([userId], c))[userId];
    });
  }

  /** 重算账户 source='position' 的部门成员：任职所在的部门（组织级岗位为组织节点）；已有手工成员的不动 */
  async syncMembership(c: Q, userIds: readonly string[]): Promise<void> {
    const ids = [...new Set(userIds)];
    if (!ids.length) return;
    const want = `SELECT DISTINCT pm.user_id, COALESCE(p.department_id, p.org_id) AS dept
                  FROM jz_position_members pm JOIN jz_positions p ON p.id = pm.position_id WHERE pm.user_id = ANY($1::text[])`;
    await c.query(
      `DELETE FROM jz_department_members m WHERE m.user_id = ANY($1::text[]) AND m.source = 'position'
         AND NOT EXISTS (SELECT 1 FROM (${want}) w WHERE w.user_id = m.user_id AND w.dept = m.department_id)`,
      [ids],
    );
    await c.query(
      `INSERT INTO jz_department_members (department_id, user_id, role, source)
       SELECT w.dept, w.user_id, 'member', 'position' FROM (${want}) w
       ON CONFLICT (department_id, user_id) DO NOTHING`,
      [ids],
    );
  }

  /** 把主岗的岗位名与部门名（组织级岗位为组织名）回写到资料的展示列；没有主岗时清空 */
  async refreshProfiles(c: Q, userIds: readonly string[]): Promise<void> {
    const ids = [...new Set(userIds)];
    if (!ids.length) return;
    await c.query(`SELECT set_config('jz.profile_change_source', 'org', true)`);
    await c.query(
      `INSERT INTO jz_user_profiles (user_id, position, department)
       SELECT u.id, left(p.name, 100), left(COALESCE(d.name, o.name), 100)
       FROM jz_users u
       LEFT JOIN jz_position_members pm ON pm.user_id = u.id AND pm.is_primary
       LEFT JOIN jz_positions p ON p.id = pm.position_id
       LEFT JOIN jz_departments d ON d.id = p.department_id
       LEFT JOIN jz_departments o ON o.id = p.org_id
       WHERE u.id = ANY($1::text[])
       ON CONFLICT (user_id) DO UPDATE SET position = EXCLUDED.position, department = EXCLUDED.department
       WHERE jz_user_profiles.position IS DISTINCT FROM EXCLUDED.position OR jz_user_profiles.department IS DISTINCT FROM EXCLUDED.department`,
      [ids],
    );
  }

  /** 主岗在该节点的账户（部门：岗位在该部门；组织：组织级岗位） */
  private async primaryHoldersOfUnit(c: Q, unitId: string): Promise<string[]> {
    const { rows } = await c.query(
      `SELECT DISTINCT pm.user_id FROM jz_position_members pm JOIN jz_positions p ON p.id = pm.position_id
       WHERE pm.is_primary AND (p.department_id = $1 OR (p.org_id = $1 AND p.department_id IS NULL))`,
      [unitId],
    );
    return rows.map(r => r.user_id);
  }
}
