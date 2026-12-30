/**
 * 组织架构重构 T2：OrgService 的入参检查（不连数据库；数据库上的规则见 org.service.pg.spec.ts）。
 */
import { OrgService } from './org.service';

const db = {
  query: jest.fn(() => { throw new Error('不应访问数据库'); }),
  transaction: jest.fn(() => { throw new Error('不应访问数据库'); }),
};
const svc = new OrgService(db as any);

describe('OrgService 入参检查（组织架构 T2）', () => {
  it('节点：名称必填、不超过 100 字；类型只能是 org 或 dept', async () => {
    await expect(svc.createUnit({ name: '  ' })).rejects.toThrow('名称不能为空');
    await expect(svc.createUnit({ name: 'x'.repeat(101) })).rejects.toThrow('100');
    await expect(svc.createUnit({ kind: 'team' as any, name: 'x' })).rejects.toThrow('类型');
    await expect(svc.createUnit({ name: 'x', status: 'gone' as any })).rejects.toThrow('状态');
    await expect(svc.createUnit({ name: 'x', sortOrder: 1.5 })).rejects.toThrow('排序');
  });

  it('岗位：名称必填；编制人数为非负整数；负责人岗位为布尔', async () => {
    await expect(svc.createPosition({ orgId: 'o' })).rejects.toThrow('岗位名称不能为空');
    await expect(svc.createPosition({ orgId: 'o', name: 'a', headcount: -1 })).rejects.toThrow('编制人数');
    await expect(svc.createPosition({ orgId: 'o', name: 'a', isHead: 'yes' as any })).rejects.toThrow('负责人岗位');
  });

  it('任职：须为数组、岗位不重复、至多一个主岗、不超过 50 个', async () => {
    await expect(svc.setUserPositions('u', null)).rejects.toThrow('须为数组');
    await expect(svc.setUserPositions('u', [{}])).rejects.toThrow('positionId');
    await expect(svc.setUserPositions('u', [{ positionId: 'a' }, { positionId: 'a' }])).rejects.toThrow('不能重复');
    await expect(svc.setUserPositions('u', [{ positionId: 'a', isPrimary: true }, { positionId: 'b', isPrimary: true }])).rejects.toThrow('一个主岗');
    await expect(svc.setUserPositions('u', Array.from({ length: 51 }, (_, i) => ({ positionId: `p${i}` })))).rejects.toThrow('50');
    expect(db.query).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('getAssignments：每次最多 100 个账户；空列表不查库', async () => {
    await expect(svc.getAssignments(Array.from({ length: 101 }, (_, i) => `u${i}`))).rejects.toThrow('100');
    await expect(svc.getAssignments([])).resolves.toEqual({});
  });
});
