import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  appDisplayName, appEntryBlocks, appEntryDescription, appEntryPanelTitle, appReadonlyHint, isReadonlyEntry, type AppEntry,
} from './app-entries';

const base: AppEntry = {
  appId: 'io.jzai.esuite',
  name: { zh: '企业套件', en: 'Enterprise Suite' },
  version: '1.0.0',
  description: { zh: '业务系统构建', en: 'Build business systems' },
  license: { state: 'valid', readonlyUntil: null },
  entryPanels: [{ id: 'esMain', name: { zh: '工作台', en: 'Workbench' } }],
};

describe('应用入口显示（T-P-19）', () => {
  it('标题、名称与说明按语言取值，缺失时回退', () => {
    assert.strictEqual(appEntryPanelTitle(base.entryPanels[0], 'en-US'), 'Workbench');
    assert.strictEqual(appEntryPanelTitle(base.entryPanels[0], 'zh-CN'), '工作台');
    assert.strictEqual(appEntryPanelTitle({ id: 'x' }, 'zh-CN'), 'x');
    assert.strictEqual(appDisplayName(null, 'app.x'), 'app.x');
    assert.strictEqual(appEntryDescription(base, 'en'), 'Build business systems');
    assert.strictEqual(appEntryDescription({ ...base, description: null }, 'zh'), undefined);
  });

  it('授权有效时没有只读标记', () => {
    assert.strictEqual(isReadonlyEntry(base), false);
    assert.strictEqual(appReadonlyHint(base), null);
    assert.strictEqual(appReadonlyHint({ ...base, license: undefined }), null);
  });

  // T-P-19-C05（前端显示）
  it('只读期内显示截止日；来自宿主时写明是宿主的授权', () => {
    const until = '2026-12-07T12:00:00.000Z';
    const local = new Date(until);
    const day = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`;
    const self: AppEntry = { ...base, license: { state: 'readonly', readonlyUntil: until }, readonlyCause: 'self' };
    assert.strictEqual(isReadonlyEntry(self), true);
    assert.strictEqual(appReadonlyHint(self), `授权已到期，只读至 ${day}，续订后恢复`);
    const hosted: AppEntry = { ...self, appId: 'jzs.order', readonlyCause: 'host', hostAppId: 'io.jzai.esuite' };
    assert.strictEqual(appReadonlyHint(hosted), `宿主应用的授权已到期，只读至 ${day}，续订后恢复`);
    assert.strictEqual(appReadonlyHint({ ...self, license: { state: 'readonly', readonlyUntil: null } }), '授权已到期，当前为只读，续订后恢复');
  });
});
describe('应用入口按分组分块（MC20，T-P-28）', () => {
  const app: AppEntry = {
    ...base,
    appId: 'esapp.user.textrade',
    name: { zh: '纺织贸易' },
    entryPanels: [
      { id: 'u1F1', name: { zh: '通用代码' }, group: '基础数据' },
      { id: 'u1F2', name: { zh: '销售订单' } },
      { id: 'u1F3', name: { zh: '物料' }, group: '基础数据' },
      { id: 'u1F4', name: { zh: '采购订单' }, group: '供应链' },
      { id: 'u1PT', name: { zh: '打印模板' }, group: '系统通用' },
      { id: 'u1WF', name: { zh: '流程定义管理' }, group: ' 系统通用 ' },
    ],
  };
  it('按分组分块：块标题为「应用名-分组」，没有分组的块标题为应用名；块按第一个面板的顺序，块内保持原顺序', () => {
    const blocks = appEntryBlocks(app);
    assert.deepStrictEqual(blocks.map(b => [b.title, b.group, b.panels.map(p => p.id)]), [
      ['纺织贸易-基础数据', '基础数据', ['u1F1', 'u1F3']],
      ['纺织贸易', null, ['u1F2']],
      ['纺织贸易-供应链', '供应链', ['u1F4']],
      ['纺织贸易-系统通用', '系统通用', ['u1PT', 'u1WF']],
    ]);
    assert.strictEqual(new Set(blocks.map(b => b.key)).size, blocks.length);
  });
  it('没有分组时只有一块，标题为应用名（与原来相同）', () => {
    const blocks = appEntryBlocks(base);
    assert.deepStrictEqual(blocks.map(b => [b.title, b.panels.length]), [['企业套件', 1]]);
    assert.deepStrictEqual(appEntryBlocks({ ...base, entryPanels: [{ id: 'a', group: '   ' }] }).map(b => b.title), ['企业套件']);
  });
});
