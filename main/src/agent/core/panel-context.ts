/**
 * PLAT-012 / MC22（企业套件 72 T-P-32）：面板经 sdk.agent.send(text, context) 带来的结构化上下文（宿主放在 pageContext.panelContext：
 * 面板编号、应用与面板自己给的字段，如应用码、对象、版本与选中的项）写进本轮提示，智能体据此确定对象，不必再问。
 * 只取标量与短数组，整段 JSON 不超过 PANEL_CONTEXT_MAX_CHARS；内容来自面板（用户的界面），作为数据交给模型。
 */
export const PANEL_CONTEXT_MAX_CHARS = 2000;
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
type Scalar = string | number | boolean;
const scalar = (v: unknown): Scalar | undefined =>
  typeof v === 'string' ? v.slice(0, 500) : typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'boolean' ? v : undefined;
/** 规范化的面板上下文：只留合法键的标量与标量数组（最多 20 项）；没有可用字段时为 null */
export function normalizePanelContext(ctx: unknown): Record<string, Scalar | Scalar[]> | null {
  if (!ctx || typeof ctx !== 'object' || Array.isArray(ctx)) return null;
  const out: Record<string, Scalar | Scalar[]> = {};
  for (const [k, v] of Object.entries(ctx as Record<string, unknown>).slice(0, 40)) {
    if (!KEY_RE.test(k)) continue;
    if (Array.isArray(v)) {
      const list = v.slice(0, 20).map(scalar).filter((x): x is Scalar => x !== undefined);
      if (list.length) out[k] = list;
      continue;
    }
    const s = scalar(v);
    if (s !== undefined) out[k] = s;
  }
  return Object.keys(out).length ? out : null;
}
/** 提示中的一行；没有可用字段时为空串 */
export function panelContextLine(ctx: unknown): string {
  const n = normalizePanelContext(ctx);
  if (!n) return '';
  let json = JSON.stringify(n);
  if (json.length > PANEL_CONTEXT_MAX_CHARS) json = `${json.slice(0, PANEL_CONTEXT_MAX_CHARS)}…`;
  return `\n【面板上下文 panelContext（来自用户正在操作的面板）: ${json}】`;
}
