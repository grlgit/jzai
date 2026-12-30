/**
 * MC22（72 T-P-32）：应用面板绑定的智能体只认本应用与托管宿主（hosted-by:X）的；其他应用的智能体不带出，归属未知（内置、未纳管）的照旧。
 */
import { PanelService } from './panel.service';
import type { DbService } from '../../db/db.service';

function makeDb(rows: any[]) {
  return {
    query: jest.fn(async (sql: string) => {
      if (sql.includes('to_regclass')) return { rows: [{ tbl: null }] };
      if (sql.includes('jz_panels')) return { rows: rows.map(r => ({ visible: true, groupName: '', sortOrder: 1, isBuiltin: false, uninstallable: true, grantRole: 'user', ...r })) };
      return { rows: [] };
    }),
  } as unknown as DbService;
}
const panel = (id: string, sourceAppId: string, agentId: string, appTags: string[] = []) => ({ id, name: id, icon: '', permission: null, category: 'third_party', sourceAppId, agentId, appTags });
const OWNERS: Record<string, string> = { es_workflow_assistant: 'io.jzai.esuite', own_agent: 'esapp.user.ord', other_agent: 'com.other.app' };
const agents = { getOwnerAppId: (id: string) => OWNERS[id], get: (id: string) => ({ id, name: `名称 ${id}`, icon: '🤖' }) } as any;

describe('PanelService.getUserSidebar 面板绑定的智能体（MC22）', () => {
  it('托管宿主与本应用的智能体带出；其他应用的不带出；归属未知的照旧', async () => {
    const rows = [
      panel('u001WF', 'esapp.user.ord', 'es_workflow_assistant', ['hosted-by:io.jzai.esuite', 'esuite-app:ord']),
      panel('u001X', 'esapp.user.ord', 'own_agent', ['hosted-by:io.jzai.esuite']),
      panel('u001Y', 'esapp.user.ord', 'other_agent', ['hosted-by:io.jzai.esuite']),
      panel('plain', 'com.plain', 'es_workflow_assistant'),
      panel('legacy', 'com.plain', 'data_master'),
    ];
    const service = new PanelService(makeDb(rows), { getUserFilePath: jest.fn() } as any, agents);
    const out = await service.getUserSidebar('admin', ['sys:admin']);
    const bound = Object.fromEntries(out.map(p => [p.id, [p.agentId ?? null, (p as any).agentName ?? null]]));
    expect(bound).toEqual({
      u001WF: ['es_workflow_assistant', '名称 es_workflow_assistant'],
      u001X: ['own_agent', '名称 own_agent'],
      u001Y: [null, null],
      plain: [null, null],
      legacy: ['data_master', '名称 data_master'],
    });
  });
});
