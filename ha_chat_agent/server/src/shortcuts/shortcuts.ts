import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../store/db.ts';
import type { Route } from '../http/server.ts';
import { HttpError } from '../http/server.ts';

export const shortcutSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).optional(),
  name: z.string().trim().min(1).max(40),
  icon: z.string().max(40).default(''),
  template: z.string().min(1).max(4000),
  /** send: submit immediately; fill: put into the composer for editing. */
  action: z.enum(['send', 'fill']).default('fill'),
  new_session: z.boolean().default(false),
  model: z.string().regex(/^[A-Za-z0-9._\-[\]:/]{1,100}$/).nullable().optional(),
});
export type Shortcut = z.infer<typeof shortcutSchema> & { id: string };

const listSchema = z.array(shortcutSchema).max(50);

/** Default examples (spec F). They only produce prompts; every HA action still goes through policy. */
export const DEFAULT_SHORTCUTS: Array<Omit<Shortcut, 'id'>> = [
  { name: '檢查設定', icon: '✅', template: '請執行 HA 設定檢查（config check），並說明結果。不要修改任何東西。', action: 'fill', new_session: false, model: null },
  { name: '分析錯誤日誌', icon: '🪲', template: '請讀取最近的 HA 錯誤日誌，歸納前幾個問題、可能原因與建議的處理方式。不要修改任何東西。', action: 'fill', new_session: true, model: null },
  { name: '不可用實體', icon: '❓', template: '列出目前 unavailable 或 unknown 的實體，依整合分組，並推測原因。', action: 'fill', new_session: false, model: null },
  { name: '寫自動化', icon: '🤖', template: '幫我寫一個自動化：{{input}}\n先讀取相關實體與現有設定，用 preview 給我看 diff，等我確認再寫入。', action: 'fill', new_session: true, model: null },
  { name: '重新載入自動化', icon: '🔄', template: '請先執行設定檢查，通過後重新載入自動化（automation reload）。', action: 'fill', new_session: false, model: null },
];

/** Variables: {{input}} {{date}} {{time}}. Plain string replacement, no evaluation. */
export function renderTemplate(template: string, vars: { input?: string; now?: Date; timeZone?: string }): string {
  const now = vars.now ?? new Date();
  const tz = vars.timeZone || undefined;
  const fmt = (o: Intl.DateTimeFormatOptions) => {
    try {
      return new Intl.DateTimeFormat('sv-SE', { ...o, timeZone: tz }).format(now);
    } catch {
      return new Intl.DateTimeFormat('sv-SE', o).format(now);
    }
  };
  const map: Record<string, string> = {
    input: vars.input ?? '',
    date: fmt({ year: 'numeric', month: '2-digit', day: '2-digit' }),
    time: fmt({ hour: '2-digit', minute: '2-digit', hour12: false }),
  };
  return template.replace(/\{\{\s*(input|date|time)\s*\}\}/g, (_m, k: string) => map[k]!);
}

export class Shortcuts {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
    if (this.store.getKv('shortcuts_seeded') === null) {
      this.replace(DEFAULT_SHORTCUTS);
      this.store.setKv('shortcuts_seeded', '1');
      this.store.setKv('shortcuts_defaults_fill', '1');
    }
    // 0.6.2: the default examples put text into the input box instead of sending it.
    if (this.store.getKv('shortcuts_defaults_fill') === null) {
      const names = new Set(DEFAULT_SHORTCUTS.map((d) => d.name));
      this.replace(this.list().map((s) => (names.has(s.name) ? { ...s, action: 'fill' as const } : s)));
      this.store.setKv('shortcuts_defaults_fill', '1');
    }
  }

  list(): Shortcut[] {
    return this.store.listShortcuts().map((r) => ({ ...(JSON.parse(r.data) as Shortcut), id: r.id }));
  }

  /** Validates and replaces the whole list (CRUD + reorder + import are all this). */
  replace(raw: unknown): Shortcut[] {
    const parsed = listSchema.safeParse(raw);
    if (!parsed.success) throw new HttpError(400, `invalid shortcuts: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
    const seen = new Set<string>();
    const items = parsed.data.map((s) => {
      let id = s.id && !seen.has(s.id) ? s.id : randomBytes(6).toString('hex');
      while (seen.has(id)) id = randomBytes(6).toString('hex');
      seen.add(id);
      return { ...s, id };
    });
    this.store.replaceShortcuts(items.map((s) => ({ id: s.id, data: JSON.stringify(s) })));
    return this.list();
  }
}

export function shortcutRoutes(sc: Shortcuts, onChange: () => void): Route {
  return async ({ method, seg, readJson, send }) => {
    if (seg[0] !== 'shortcuts' || seg.length > 1) return false;
    if (method === 'GET') return send(200, { version: 1, shortcuts: sc.list() }), true;
    if (method === 'PUT') {
      const body = await readJson();
      const list = sc.replace(body.shortcuts);
      onChange();
      return send(200, { version: 1, shortcuts: list }), true;
    }
    return false;
  };
}
