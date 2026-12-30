/**
 * 组织架构重构 T3：OrgController 的权限声明、入参与转发（不连数据库）。旧接口 /api/departments* 的兼容见 org-legacy.pg.spec.ts。
 */
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from '../authz/permissions.guard';
import { PERMISSIONS_KEY } from '../authz/require-permission.decorator';
import { OrgController } from './org.controller';

const ctxFor = (handler: (...a: any[]) => unknown, permissions: string[]) => ({
  getHandler: () => handler,
  getClass: () => OrgController,
  getType: () => 'http',
  switchToHttp: () => ({ getRequest: () => ({ user: { role: { permissions } } }) }),
}) as any;

describe('OrgController（组织架构 T3）', () => {
  const guard = new PermissionsGuard(new Reflector());
  const handlers = Object.getOwnPropertyNames(OrgController.prototype).filter(n => n !== 'constructor');

  it('C1: 类上要求 cfg:users；没有时每个端点都 403，有 cfg:users 或 sys:admin 时放行', () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, OrgController)).toEqual(['cfg:users']);
    expect(handlers.length).toBeGreaterThanOrEqual(20);
    for (const h of handlers) {
      const fn = (OrgController.prototype as any)[h];
      expect(() => guard.canActivate(ctxFor(fn, ['chat:use']))).toThrow(ForbiddenException);
      expect(guard.canActivate(ctxFor(fn, ['cfg:users']))).toBe(true);
      expect(guard.canActivate(ctxFor(fn, ['sys:admin']))).toBe(true);
    }
  });

  describe('转发与入参', () => {
    const org = {
      listTree: jest.fn(async () => []),
      moveUnit: jest.fn(async () => ({})),
      addMember: jest.fn(async () => ({ id: 'm1' })),
      listPositions: jest.fn(async () => []),
      getAssignments: jest.fn(async (ids: string[]) => Object.fromEntries(ids.map(i => [i, []]))),
      setUserPositions: jest.fn(async () => []),
      createUnit: jest.fn(async () => ({})),
    };
    const ctrl = new OrgController(org as any);
    beforeEach(() => jest.clearAllMocks());

    it('树：orgId 为空串时取全部', async () => {
      await ctrl.tree('');
      expect(org.listTree).toHaveBeenCalledWith(null);
    });

    it('移动：parentId 缺省为 null（移到顶级，由服务检查是否允许）', async () => {
      await ctrl.moveUnit('d1', {});
      expect(org.moveUnit).toHaveBeenCalledWith('d1', null);
    });

    it('请求体须为对象', () => {
      expect(() => ctrl.createUnit([])).toThrow('请求体须为对象');
      expect(() => ctrl.createUnit('x')).toThrow('请求体须为对象');
    });

    it('加成员：userId 必填，角色缺省 member', async () => {
      expect(() => ctrl.addMember('d1', {})).toThrow('userId');
      await ctrl.addMember('d1', { userId: 'u1' });
      expect(org.addMember).toHaveBeenCalledWith('d1', 'u1', 'member');
    });

    it('岗位筛选：includeDisabled 只认 true/1', async () => {
      await ctrl.positions('o1', '', undefined, '经理', 'yes');
      expect(org.listPositions).toHaveBeenCalledWith({ orgId: 'o1', departmentId: undefined, categoryId: undefined, keyword: '经理', includeDisabled: false });
      await ctrl.positions(undefined, undefined, undefined, undefined, '1');
      expect(org.listPositions).toHaveBeenLastCalledWith(expect.objectContaining({ includeDisabled: true }));
    });

    it('C3: 任职查询与全量设置', async () => {
      await expect(ctrl.assignments('u1, u2,,')).resolves.toEqual({ u1: [], u2: [] });
      expect(() => ctrl.assignments(Array.from({ length: 101 }, (_, i) => `u${i}`).join(','))).toThrow('最多 100');
      await expect(ctrl.userPositions('u1')).resolves.toEqual([]);
      await ctrl.setUserPositions('u1', { positions: [{ positionId: 'p1', isPrimary: true }] });
      expect(org.setUserPositions).toHaveBeenCalledWith('u1', [{ positionId: 'p1', isPrimary: true }]);
    });
  });
});
