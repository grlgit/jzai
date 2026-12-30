/**
 * T-P-28-C01（MC20）：manifest 面板的 entryGroup：「应用」入口中的分组，可选，1 至 40 个字符（去掉首尾空白）。
 */
import { AppManifestSchema } from './manifest.schema';
const panels = AppManifestSchema.shape.panels;
const panel = (more: Record<string, unknown>) => [{ id: 'u1F1', name: { zh: '通用代码' }, ...more }];
describe('manifest panels[].entryGroup（MC20）', () => {
  it('可选：不写时照常通过，没有这一项', () => {
    const r = panels.parse(panel({}));
    expect(r![0]).not.toHaveProperty('entryGroup');
  });
  it('写了时保留，去掉首尾空白', () => {
    expect(panels.parse(panel({ entryGroup: ' 基础数据 ' }))![0].entryGroup).toBe('基础数据');
  });
  it('空白、超过 40 个字符或不是文本时拒绝', () => {
    expect(panels.safeParse(panel({ entryGroup: '   ' })).success).toBe(false);
    expect(panels.safeParse(panel({ entryGroup: '组'.repeat(41) })).success).toBe(false);
    expect(panels.safeParse(panel({ entryGroup: 3 })).success).toBe(false);
  });
});
