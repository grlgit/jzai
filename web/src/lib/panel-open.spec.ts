import { describe, it } from 'node:test';
import assert from 'node:assert';
import { PANEL_OPEN_MAX_AGE_MS, takePanelOpenRequest } from './panel-message-registry';

/** 工具结果中带 _panel_output 的一条助手消息 */
const msg = (target: string, source: string, timestamp: number, open?: boolean) => ({
  role: 'assistant',
  content: '',
  toolCalls: [{ name: 'es_workflow_save', result: { ok: true, _panel_output: { version: '1.0', type: 'panel_data', source, target, timestamp, payload: { type: 'es.changed' }, metadata: { replace: true, ...(open ? { open: true } : {}) } } } }],
});
const PANELS = [
  { id: 'u001WF', agentId: 'es_workflow_assistant' },
  { id: 'u001PT', agentId: 'es_print_assistant' },
  { id: 'plain', agentId: null },
];
const NOW = 1_766_000_000_000;

describe('MC22 面板消息要求切到面板（72 T-P-32）', () => {
  it('metadata.open 为真、来源为面板绑定的智能体：取最后一条；每条只取一次', () => {
    const seen = new Set<string>();
    const list = [msg('u001PT', 'es_print_assistant', NOW - 2000, true), msg('u001WF', 'es_workflow_assistant', NOW - 1000, true)];
    assert.deepStrictEqual(takePanelOpenRequest(list, PANELS, seen, NOW), { panelId: 'u001WF', source: 'es_workflow_assistant' });
    // 主台对同一组消息再次处理（流式输出中重渲染）
    assert.strictEqual(takePanelOpenRequest(list, PANELS, seen, NOW), null);
    // 新来一条
    assert.deepStrictEqual(takePanelOpenRequest([...list, msg('u001PT', 'es_print_assistant', NOW, true)], PANELS, seen, NOW), { panelId: 'u001PT', source: 'es_print_assistant' });
  });
  it('不切换：没有 open、来源不是绑定的智能体、面板没有绑定或不存在、会话历史中的旧消息', () => {
    const seen = new Set<string>();
    assert.strictEqual(takePanelOpenRequest([msg('u001WF', 'es_workflow_assistant', NOW)], PANELS, seen, NOW), null);
    assert.strictEqual(takePanelOpenRequest([msg('u001WF', 'es_print_assistant', NOW, true)], PANELS, seen, NOW), null);
    assert.strictEqual(takePanelOpenRequest([msg('plain', 'es_print_assistant', NOW, true)], PANELS, seen, NOW), null);
    assert.strictEqual(takePanelOpenRequest([msg('nope', 'es_print_assistant', NOW, true)], PANELS, seen, NOW), null);
    assert.strictEqual(takePanelOpenRequest([msg('u001WF', 'es_workflow_assistant', NOW - PANEL_OPEN_MAX_AGE_MS - 1, true)], PANELS, seen, NOW), null);
    assert.strictEqual(takePanelOpenRequest([], PANELS, seen, NOW), null);
  });
});
