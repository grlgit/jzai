/**
 * Frontend panel message registry.
 *
 * Two kinds of handlers:
 * - static: builtin panels registered at startup via registerPanelHandler
 * - dynamic: extension panels — the manifest declares panels[].messageSchema
 *   (an ESM validator module shipped as an app asset); the sidebar API returns
 *   it, and we import() it on demand (cached), per framework Decision 9.
 *
 * Validator module contract: default export (payload) => normalized | null.
 * MC22（企业套件 72）：模块另可导出 batch(payloads[]) => normalized | null，收到这个面板最近的消息（按时间，最多
 * PANEL_BATCH_MAX 条）而不只是最后一条——智能体一轮中连发几条（如先写草稿、再选中一项）时面板不漏掉前面的。
 */
import { extractAllPanelMessages, getMessagesForPanel } from './panel-message-parser';

type PanelHandler = (payload: any) => any | null;
type PanelBatchHandler = (payloads: any[]) => any | null;
/** batch 收到的最多条数 */
export const PANEL_BATCH_MAX = 20;

export interface PanelMessageSchemaRef {
  id: string;
  sourceAppId?: string | null;
  messageSchema?: string | null;
  appVersion?: string | null;
}

const handlers = new Map<string, PanelHandler>();
const dynamicCache = new Map<string, Promise<{ single: PanelHandler; batch?: PanelBatchHandler } | null>>();

const MAIN_URL = process.env.NEXT_PUBLIC_API_URL ?? '';

/** Register a static (builtin) panel message handler. */
export function registerPanelHandler(panelId: string, handler: PanelHandler): void {
  handlers.set(panelId, handler);
}

/** Get a statically registered handler, or undefined if not registered. */
export function getPanelHandler(panelId: string): PanelHandler | undefined {
  return handlers.get(panelId);
}

/** Dynamically import an app's message validator module (cached per URL). */
function loadDynamicHandler(panel: PanelMessageSchemaRef): Promise<{ single: PanelHandler; batch?: PanelBatchHandler } | null> {
  const url = `${MAIN_URL}/api/app-store/apps/${panel.sourceAppId}/assets/${panel.messageSchema}?v=${panel.appVersion ?? '0'}`;
  let cached = dynamicCache.get(url);
  if (!cached) {
    cached = import(/* webpackIgnore: true */ url)
      .then((mod: any) => {
        if (typeof mod?.default !== 'function') {
          console.warn(`[panel-message-registry] ${url} 缺少默认导出函数`);
          return null;
        }
        return { single: mod.default as PanelHandler, ...(typeof mod.batch === 'function' ? { batch: mod.batch as PanelBatchHandler } : {}) };
      })
      .catch((err: any) => {
        console.warn(`[panel-message-registry] 动态加载面板校验器失败: ${url}`, err?.message ?? err);
        return null;
      });
    dynamicCache.set(url, cached);
  }
  return cached;
}

/** MC22：只对这么久之内发出的消息切换面板（打开以前的会话时，历史中的消息不切换） */
export const PANEL_OPEN_MAX_AGE_MS = 2 * 60 * 1000;
export interface PanelOpenRef {
  id: string;
  agentId?: string | null;
}
/**
 * MC22（72 T-P-32）：消息中 metadata.open 为真的面板消息 → 要切到的面板（最后一条）。
 * 只认来源为目标面板绑定的智能体的消息（智能体不能借此打开别的面板）；每条消息只取一次（seen 按目标、来源与时间戳记下），
 * 超过 PANEL_OPEN_MAX_AGE_MS 的不取。没有时为 null
 */
export function takePanelOpenRequest(
  messages: unknown[],
  panels: PanelOpenRef[],
  seen: Set<string>,
  now: number = Date.now(),
): { panelId: string; source: string } | null {
  if (messages.length === 0) return null;
  let out: { panelId: string; source: string } | null = null;
  for (const m of extractAllPanelMessages(messages)) {
    if (m.metadata?.open !== true) continue;
    const key = `${m.target}|${m.source}|${m.timestamp}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (typeof m.timestamp !== 'number' || now - m.timestamp > PANEL_OPEN_MAX_AGE_MS) continue;
    const panel = panels.find(p => p.id === m.target);
    if (!panel?.agentId || panel.agentId !== m.source) continue;
    out = { panelId: panel.id, source: m.source };
  }
  return out;
}

/**
 * Process all panel messages in the message list and return a patch
 * for agentPanelData. Returns null if nothing changed.
 */
export async function processPanelMessages(
  messages: any[],
  panels: PanelMessageSchemaRef[] = [],
): Promise<Record<string, any> | null> {
  if (messages.length === 0) return null;

  const panelMessages = extractAllPanelMessages(messages);
  if (panelMessages.length === 0) return null;

  const targets = Array.from(new Set(panelMessages.map(m => m.target)));
  const patch: Record<string, any> = {};

  for (const panelId of targets) {
    let handler = handlers.get(panelId);
    let batch: PanelBatchHandler | undefined;

    if (!handler) {
      const panel = panels.find(p => p.id === panelId);
      if (panel?.sourceAppId && panel?.messageSchema) {
        const loaded = await loadDynamicHandler(panel);
        handler = loaded?.single;
        batch = loaded?.batch;
      }
    }
    if (!handler) continue;

    const panelMsgs = getMessagesForPanel(panelMessages, panelId);
    if (panelMsgs.length === 0) continue;

    const latest = panelMsgs[panelMsgs.length - 1];
    const result = batch ? batch(panelMsgs.slice(-PANEL_BATCH_MAX).map(m => m.payload)) : handler(latest.payload);
    if (result !== null && result !== undefined) {
      patch[panelId] = result;
    }
  }

  return Object.keys(patch).length > 0 ? patch : null;
}
