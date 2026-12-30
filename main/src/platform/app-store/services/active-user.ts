import type { DbService } from '../../../db/db.service';
import { createInvocationPrincipal, InvocationPrincipal } from '../runtime/invocation-principal';

/** 在职用户的身份与权限（角色权限、所属部门） */
export interface ActiveUser {
  id: string;
  name: string;
  roleId: string | null;
  /** 直属的部门（不含组织节点） */
  departmentIds: string[];
  /** 所在的组织：直属成员所在的组织与所有组织祖先 */
  orgIds: string[];
  permissions: string[];
}

/**
 * 读取在职用户。用户不存在或 status = 'disabled' 时返回 null。
 * 开发 MCP 的签发人判定（MC01）与首方门面 host（MC02）共用。
 */
export async function loadActiveUser(db: Pick<DbService, 'query'>, userId: string): Promise<ActiveUser | null> {
  const { rows } = await db.query(
    `SELECT u.id, u.name, u.role_id, u.status, r.permissions
     FROM jz_users u LEFT JOIN jz_roles r ON r.id = u.role_id WHERE u.id = $1`, [userId]);
  const row = rows[0];
  if (!row || row.status === 'disabled') return null;
  // 组织架构重构 T4：departmentIds 只含直属的部门类节点（任组织级岗位的人是组织节点的直属成员，不能当成"同部门"）；
  // orgIds 为直属成员所在的组织与所有组织祖先。没有任何成员行时两者都为空
  const dm = await db.query(
    `SELECT m.department_id, d.kind,
            ARRAY(SELECT x FROM jz_user_unit_ids($1) x JOIN jz_departments o ON o.id = x WHERE o.kind = 'org' ORDER BY 1) AS org_ids
     FROM jz_department_members m LEFT JOIN jz_departments d ON d.id = m.department_id
     WHERE m.user_id=$1`, [userId]);
  return {
    id: row.id,
    name: row.name,
    roleId: row.role_id ?? null,
    departmentIds: dm.rows.filter((r: any) => r.kind !== 'org').map((r: any) => r.department_id),
    orgIds: dm.rows[0]?.org_ids ?? [],
    permissions: row.permissions ?? [],
  };
}

/** 以用户的真实身份构造授权判定主体（type = 'user'） */
export function userPrincipalOf(user: ActiveUser, origin: string): InvocationPrincipal {
  return createInvocationPrincipal({
    type: 'user',
    principalId: `user:${user.id}`,
    userId: user.id,
    roleIds: user.roleId ? [user.roleId] : [],
    departmentIds: user.departmentIds,
    permissions: user.permissions,
    origin,
    issuedAt: Date.now(),
  });
}
