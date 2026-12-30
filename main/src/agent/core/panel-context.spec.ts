import { PANEL_CONTEXT_MAX_CHARS, normalizePanelContext, panelContextLine } from './panel-context';

describe('面板上下文写进提示（PLAT-012 / MC22）', () => {
  it('标量与短数组照抄，非法键、对象与函数去掉；没有可用字段时为空', () => {
    expect(normalizePanelContext({ panelId: 'u004WF', appId: 'esapp.user.tw15eyeg', appCode: 'tw15eyeg', kind: 'workflow', id: 'w1', ver: 3, focus: 'nodes[review]', label: '生产评审', ok: true, tags: ['a', 1, { x: 1 }], nested: { a: 1 }, 'bad key': 1, fn: () => 1 })).toEqual({
      panelId: 'u004WF',
      appId: 'esapp.user.tw15eyeg',
      appCode: 'tw15eyeg',
      kind: 'workflow',
      id: 'w1',
      ver: 3,
      focus: 'nodes[review]',
      label: '生产评审',
      ok: true,
      tags: ['a', 1],
    });
    expect([normalizePanelContext(null), normalizePanelContext('x'), normalizePanelContext([1]), normalizePanelContext({ a: {} })]).toEqual([null, null, null, null]);
    expect(panelContextLine(undefined)).toBe('');
  });
  it('提示行带 JSON，超长时截断', () => {
    expect(panelContextLine({ appCode: 'ord', ver: 2 })).toBe('\n【面板上下文 panelContext（来自用户正在操作的面板）: {"appCode":"ord","ver":2}】');
    const long = panelContextLine(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, 'x'.repeat(400)])));
    expect(long.length).toBeLessThan(PANEL_CONTEXT_MAX_CHARS + 80);
    expect(long).toContain('…】');
  });
});
