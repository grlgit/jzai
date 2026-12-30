/**
 * 组织架构与岗位（设计：docs/组织架构与岗位账户重构-设计方案.md §3、§4.1）。
 * 组织与部门同树（jz_departments.kind）；岗位属于组织、可挂在部门下；任职为账户与岗位的多对多，至多一个主岗。
 */

export type UnitKind = 'org' | 'dept';
export type OrgStatus = 'active' | 'disabled';

export interface OrgUnit {
  id: string;
  kind: UnitKind;
  parentId: string | null;
  /** 组织为自身，部门为最近的组织祖先 */
  orgId: string;
  name: string;
  code: string | null;
  slug: string | null;
  /** 组织：法人全称、统一社会信用代码 */
  legalName: string | null;
  creditCode: string | null;
  headUserId: string | null;
  status: OrgStatus;
  sortOrder: number;
}

export interface OrgTreeNode extends OrgUnit {
  /** 挂在本节点的岗位数（部门：department_id 为本节点；组织：组织级岗位） */
  positionCount: number;
  /** 直属成员数（含手工与任职派生） */
  memberCount: number;
}

export interface UnitInput {
  kind?: UnitKind;
  parentId?: string | null;
  name?: string;
  code?: string | null;
  slug?: string | null;
  legalName?: string | null;
  creditCode?: string | null;
  headUserId?: string | null;
  status?: OrgStatus;
  sortOrder?: number;
}

export interface Position {
  id: string;
  orgId: string;
  /** 为空表示组织级岗位 */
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
  /** 在岗人数（含停用账户以外的全部任职） */
  memberCount?: number;
}

export interface PositionInput {
  orgId?: string;
  departmentId?: string | null;
  categoryId?: string | null;
  name?: string;
  code?: string | null;
  grade?: string | null;
  reportsToId?: string | null;
  isHead?: boolean;
  headcount?: number | null;
  status?: OrgStatus;
  description?: string | null;
  sortOrder?: number;
}

export interface PositionQuery {
  orgId?: string;
  departmentId?: string;
  categoryId?: string;
  keyword?: string;
  includeDisabled?: boolean;
}

export interface PositionCategory {
  id: string;
  orgId: string;
  parentId: string | null;
  name: string;
  sortOrder: number;
}

export interface CategoryInput {
  orgId?: string;
  parentId?: string | null;
  name?: string;
  sortOrder?: number;
}

/** 账户的一条任职 */
export interface Assignment {
  positionId: string;
  positionName: string;
  isPrimary: boolean;
  /** 岗位所在的部门；组织级岗位为空 */
  departmentId: string | null;
  departmentName: string | null;
  orgId: string;
  orgName: string;
}

export interface AssignmentInput {
  positionId: string;
  isPrimary?: boolean;
}

export interface PositionMember {
  userId: string;
  name: string;
  username: string | null;
  status: string;
  isPrimary: boolean;
}

/** 删除节点时的阻塞项 */
export interface DeleteBlockers {
  children: number;
  positions: number;
}
