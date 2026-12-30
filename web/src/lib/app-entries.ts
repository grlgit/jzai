/**
 * 「应用」入口的数据形状与纯函数（MC12，T-P-19）。
 * 数据来自 GET /api/app-entries：后端已按侧栏同一授权规则过滤，按应用与宿主的授权状态隐藏或标记只读，
 * 并把面板按 manifest sortOrder 排好序。PC「应用」浮层与移动「应用」标签共用（useAppEntries）。
 */

export interface AppEntryPanel {
  id: string;
  name?: { zh?: string; en?: string };
  icon?: string;
  entryComponent?: string;
  sortOrder?: number;
  /** P4 移动端声明（manifest panels[].mobile） */
  mobile?: { supported: boolean; entryComponent?: string; layout?: 'full' | 'sheet' };
  /** 「应用」入口中的分组（manifest panels[].entryGroup，MC20）；没有时在应用的默认块中 */
  group?: string;
}
/** 「应用」入口中的一块：一个应用的一个分组（MC20） */
export interface AppEntryBlock {
  /** React 键：appId 加分组 */
  key: string;
  /** 块标题：有分组时为「{应用名}-{分组}」，没有时为应用名 */
  title: string;
  group: string | null;
  panels: AppEntryPanel[];
}

export interface AppEntryLicense {
  state: 'valid' | 'readonly';
  readonlyUntil: string | null;
}

export interface AppEntry {
  appId: string;
  name?: { zh?: string; en?: string } | null;
  version?: string;
  description?: { zh?: string; en?: string } | null;
  /** 只读期内为 readonly；到期且不在只读期的应用后端不返回 */
  license?: AppEntryLicense;
  /** 只读的来源：self 为应用自身授权，host 为宿主（如企业套件）授权 */
  readonlyCause?: 'self' | 'host';
  /** 托管应用的宿主 appId */
  hostAppId?: string;
  entryPanels: AppEntryPanel[];
}

const langOf = (locale: string): 'zh' | 'en' => (locale.startsWith('zh') ? 'zh' : 'en');

export function appEntryPanelTitle(p: AppEntryPanel, locale: string): string {
  const lang = langOf(locale);
  return p.name?.[lang] || p.name?.zh || p.name?.en || p.id;
}

export function appDisplayName(name: AppEntry['name'], appId: string): string {
  return name?.zh || name?.en || appId;
}

/**
 * 一个应用的面板按分组分块（MC20）：面板保持后端排好的顺序；块按其中第一个面板的位置排列；
 * 没有分组的面板在标题为应用名的块中。没有任何分组时只有一块（与原来相同）
 */
export function appEntryBlocks(app: AppEntry): AppEntryBlock[] {
  const name = appDisplayName(app.name, app.appId);
  const blocks: AppEntryBlock[] = [];
  const byGroup = new Map<string, AppEntryBlock>();
  for (const p of app.entryPanels) {
    const group = typeof p.group === 'string' && p.group.trim() ? p.group.trim() : null;
    const k = group ?? '';
    let block = byGroup.get(k);
    if (!block) {
      block = { key: `${app.appId}\u0000${k}`, title: group ? `${name}-${group}` : name, group, panels: [] };
      byGroup.set(k, block);
      blocks.push(block);
    }
    block.panels.push(p);
  }
  return blocks;
}
export function appEntryDescription(app: AppEntry, locale: string): string | undefined {
  const lang = langOf(locale);
  return app.description?.[lang] || app.description?.zh || app.description?.en || undefined;
}

export function isReadonlyEntry(app: AppEntry): boolean {
  return app.license?.state === 'readonly';
}

function formatDate(iso: string): string | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 只读标记的说明文字（悬停提示用）；不在只读期返回 null */
export function appReadonlyHint(app: AppEntry): string | null {
  if (!isReadonlyEntry(app)) return null;
  const who = app.readonlyCause === 'host' ? '宿主应用的授权已到期' : '授权已到期';
  const until = app.license?.readonlyUntil ? formatDate(app.license.readonlyUntil) : null;
  return until ? `${who}，只读至 ${until}，续订后恢复` : `${who}，当前为只读，续订后恢复`;
}
