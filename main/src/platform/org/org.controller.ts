/**
 * 组织架构与岗位的管理接口（设计 §4.2；任务 T3）。全部要求 cfg:users（sys:admin 直通），修改类接口写审计。
 * - 树：GET /api/org/tree?orgId；POST /api/org/units；PUT /api/org/units/:id；POST /api/org/units/:id/move { parentId }；
 *   GET /api/org/units/:id/delete-check；DELETE /api/org/units/:id（有下级或岗位时 409，body.details.blockers 给出数量）
 * - 成员（手工）：GET/POST /api/org/units/:id/members，DELETE /api/org/units/:id/members/:memberId
 * - 岗位：GET /api/org/positions?orgId&departmentId&categoryId&keyword&includeDisabled；GET/PUT/DELETE /api/org/positions/:id；
 *   POST /api/org/positions；GET /api/org/positions/:id/members
 * - 岗位序列：GET /api/org/position-categories?orgId；POST；PUT/DELETE /api/org/position-categories/:id
 * - 任职：GET /api/org/assignments?userIds=a,b（最多 100 个）；GET/PUT /api/users/:id/positions（PUT 为全量 { positions: [{ positionId, isPrimary }] }）
 */
import { BadRequestException, Body, Controller, Delete, Get, Param, Post, Put, Query } from '@nestjs/common';
import { Audit } from '../../common/audit.interceptor';
import { RequirePermission } from '../authz/require-permission.decorator';
import { ASSIGNMENT_USERS_MAX, OrgService } from './org.service';
import type { CategoryInput, PositionInput, UnitInput } from './org.types';

const body = <T>(b: unknown): T => {
  if (b === null || b === undefined) return {} as T;
  if (typeof b !== 'object' || Array.isArray(b)) throw new BadRequestException('请求体须为对象');
  return b as T;
};

@RequirePermission('cfg:users')
@Controller('api')
export class OrgController {
  constructor(private readonly org: OrgService) {}

  // ── 树 ──
  @Get('org/tree')
  tree(@Query('orgId') orgId?: string) {
    return this.org.listTree(orgId || null);
  }

  @Post('org/units')
  @Audit('org_create_unit', 'org_unit')
  createUnit(@Body() b: unknown) {
    return this.org.createUnit(body<UnitInput>(b));
  }

  @Get('org/units/:id')
  getUnit(@Param('id') id: string) {
    return this.org.getUnit(id);
  }

  @Put('org/units/:id')
  @Audit('org_update_unit', 'org_unit')
  updateUnit(@Param('id') id: string, @Body() b: unknown) {
    return this.org.updateUnit(id, body<UnitInput>(b));
  }

  @Post('org/units/:id/move')
  @Audit('org_move_unit', 'org_unit')
  moveUnit(@Param('id') id: string, @Body() b: unknown) {
    const { parentId } = body<{ parentId?: string | null }>(b);
    return this.org.moveUnit(id, parentId ?? null);
  }

  @Get('org/units/:id/delete-check')
  deleteCheck(@Param('id') id: string) {
    return this.org.deleteBlockers(id);
  }

  @Delete('org/units/:id')
  @Audit('org_delete_unit', 'org_unit')
  async deleteUnit(@Param('id') id: string) {
    await this.org.deleteUnit(id);
    return { deleted: true };
  }

  // ── 成员（手工） ──
  @Get('org/units/:id/members')
  members(@Param('id') id: string) {
    return this.org.listMembers(id);
  }

  @Post('org/units/:id/members')
  @Audit('org_add_member', 'org_unit')
  addMember(@Param('id') id: string, @Body() b: unknown) {
    const { userId, role } = body<{ userId?: string; role?: string }>(b);
    if (typeof userId !== 'string' || !userId) throw new BadRequestException('userId 必填');
    return this.org.addMember(id, userId, role ?? 'member');
  }

  @Delete('org/units/:id/members/:memberId')
  @Audit('org_remove_member', 'org_unit')
  async removeMember(@Param('id') id: string, @Param('memberId') memberId: string) {
    await this.org.removeMember(id, memberId);
    return { deleted: true };
  }

  // ── 岗位 ──
  @Get('org/positions')
  positions(
    @Query('orgId') orgId?: string,
    @Query('departmentId') departmentId?: string,
    @Query('categoryId') categoryId?: string,
    @Query('keyword') keyword?: string,
    @Query('includeDisabled') includeDisabled?: string,
  ) {
    return this.org.listPositions({
      orgId: orgId || undefined, departmentId: departmentId || undefined, categoryId: categoryId || undefined,
      keyword: keyword || undefined, includeDisabled: includeDisabled === 'true' || includeDisabled === '1',
    });
  }

  @Get('org/positions/:id')
  position(@Param('id') id: string) {
    return this.org.getPosition(id);
  }

  @Post('org/positions')
  @Audit('org_create_position', 'org_position')
  createPosition(@Body() b: unknown) {
    return this.org.createPosition(body<PositionInput>(b));
  }

  @Put('org/positions/:id')
  @Audit('org_update_position', 'org_position')
  updatePosition(@Param('id') id: string, @Body() b: unknown) {
    return this.org.updatePosition(id, body<PositionInput>(b));
  }

  @Delete('org/positions/:id')
  @Audit('org_delete_position', 'org_position')
  async deletePosition(@Param('id') id: string) {
    await this.org.deletePosition(id);
    return { deleted: true };
  }

  @Get('org/positions/:id/members')
  positionMembers(@Param('id') id: string) {
    return this.org.listPositionMembers(id);
  }

  // ── 岗位序列 ──
  @Get('org/position-categories')
  categories(@Query('orgId') orgId: string) {
    return this.org.listCategories(orgId);
  }

  @Post('org/position-categories')
  @Audit('org_create_position_category', 'org_position_category')
  createCategory(@Body() b: unknown) {
    return this.org.createCategory(body<CategoryInput>(b));
  }

  @Put('org/position-categories/:id')
  @Audit('org_update_position_category', 'org_position_category')
  updateCategory(@Param('id') id: string, @Body() b: unknown) {
    return this.org.updateCategory(id, body<CategoryInput>(b));
  }

  @Delete('org/position-categories/:id')
  @Audit('org_delete_position_category', 'org_position_category')
  async deleteCategory(@Param('id') id: string) {
    await this.org.deleteCategory(id);
    return { deleted: true };
  }

  // ── 任职 ──
  @Get('org/assignments')
  assignments(@Query('userIds') userIds?: string) {
    const ids = (userIds ?? '').split(',').map(s => s.trim()).filter(Boolean);
    if (ids.length > ASSIGNMENT_USERS_MAX) throw new BadRequestException(`每次最多 ${ASSIGNMENT_USERS_MAX} 个账户`);
    return this.org.getAssignments(ids);
  }

  @Get('users/:id/positions')
  async userPositions(@Param('id') id: string) {
    return (await this.org.getAssignments([id]))[id];
  }

  @Put('users/:id/positions')
  @Audit('org_set_user_positions', 'user')
  setUserPositions(@Param('id') id: string, @Body() b: unknown) {
    return this.org.setUserPositions(id, body<{ positions?: unknown }>(b).positions);
  }
}
