import type { Store } from '../store/db.ts';

/** One Codex rate-limit window as reported by account/rateLimits/read. */
export type Window = { usedPercent: number; windowDurationMins: number | null; resetsAt: number | null };

export type RateLimits = {
  primary?: Window | null;
  secondary?: Window | null;
  planType?: string | null;
  rateLimitReachedType?: string | null;
  [k: string]: unknown;
} | null;

export type StatusSnapshot = {
  loggedIn: boolean | null;
  task: 'idle' | 'running' | 'waiting_permission' | 'error' | 'offline';
  model: string | null;
  mcp: string;
  rateLimits: RateLimits;
  rateLimitsAt: number | null;
  today: { input: number; cached: number; output: number; turns: number; byModel: Record<string, { input: number; cached: number; output: number; turns: number }> };
};

export function localDay(ts: number, tz = process.env.TZ): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz || undefined, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(0, 10);
  }
}

/** Codex usage for one finished turn → stored once per turn id (replays never double count). */
export function recordTurnUsage(store: Store, turnId: string, model: string, usage: unknown, ts = Date.now()): boolean {
  const u = (usage ?? {}) as Record<string, unknown>;
  const num = (k: string) => (Number.isFinite(Number(u[k])) ? Math.max(0, Math.trunc(Number(u[k]))) : 0);
  const input = num('inputTokens');
  const cached = num('cachedInputTokens');
  const output = num('outputTokens') + num('reasoningOutputTokens');
  if (!input && !output) return false;
  return store.recordUsage({ turn_id: turnId, day: localDay(ts), model: model || 'unknown', input, cached, output });
}

export function todayUsage(store: Store, ts = Date.now()): StatusSnapshot['today'] {
  const rows = store.usageForDay(localDay(ts));
  const byModel: StatusSnapshot['today']['byModel'] = {};
  const total = { input: 0, cached: 0, output: 0, turns: 0 };
  for (const r of rows) {
    byModel[r.model] = { input: r.input, cached: r.cached, output: r.output, turns: r.turns };
    total.input += r.input;
    total.cached += r.cached;
    total.output += r.output;
    total.turns += r.turns;
  }
  return { ...total, byModel };
}

function windowLabel(w: Window | null | undefined, fallback: string): string {
  const m = w?.windowDurationMins;
  if (!m) return fallback;
  if (m === 300) return '5 小時';
  if (m === 10080) return '每週';
  if (m % 1440 === 0) return `${m / 1440} 天`;
  if (m % 60 === 0) return `${m / 60} 小時`;
  return `${m} 分鐘`;
}

const iso = (sec: number | null | undefined) => (typeof sec === 'number' && sec > 0 ? new Date(sec * 1000).toISOString() : null);

/** JSON published on <base>/state. Unknown values are null, never guessed. */
export function statePayload(s: StatusSnapshot): Record<string, unknown> {
  const w = (x: Window | null | undefined) =>
    x && typeof x.usedPercent === 'number' ? { used_percent: Math.round(x.usedPercent * 10) / 10, resets_at: iso(x.resetsAt), window_minutes: x.windowDurationMins ?? null } : null;
  return {
    logged_in: s.loggedIn === null ? null : s.loggedIn ? 'ON' : 'OFF',
    task: s.task,
    model: s.model,
    mcp: s.mcp,
    plan: s.rateLimits?.planType ?? null,
    rate_limit_reached: s.rateLimits ? (s.rateLimits.rateLimitReachedType ?? 'none') : null,
    primary: w(s.rateLimits?.primary),
    secondary: w(s.rateLimits?.secondary),
    rate_limits_updated: s.rateLimitsAt ? new Date(s.rateLimitsAt).toISOString() : null,
    today: { input_tokens: s.today.input, cached_input_tokens: s.today.cached, output_tokens: s.today.output, turns: s.today.turns, by_model: s.today.byModel },
  };
}

/**
 * HA MQTT Discovery configs (topic → payload). Stable unique_ids, one device,
 * availability = add-on online AND the specific value known.
 */
export function discoveryConfigs(base: string, version: string, rl: RateLimits): Array<{ topic: string; payload: Record<string, unknown> }> {
  const device = { identifiers: ['ha_chat_agent'], name: 'HA Chat Agent', manufacturer: 'HA Chat Agent (self-hosted)', model: 'OpenAI Codex', sw_version: version };
  const status = `${base}/status`;
  const state = `${base}/state`;
  const avail = (known?: string) => ({
    availability: [{ topic: status }, ...(known ? [{ topic: state, value_template: `{{ 'online' if ${known} is not none else 'offline' }}` }] : [])],
    availability_mode: 'all',
  });
  const sensor = (id: string, name: string, tpl: string, extra: Record<string, unknown> = {}, known?: string) => ({
    topic: `homeassistant/sensor/ha_chat_agent/${id}/config`,
    // default_entity_id (HA ≥ 2025.10) keeps entity ids stable and ASCII regardless of the zh-Hant name.
    payload: { name, unique_id: `ha_chat_agent_${id}`, default_entity_id: `sensor.ha_chat_agent_${id}`, state_topic: state, value_template: tpl, device, ...avail(known), ...extra },
  });
  const p = windowLabel(rl?.primary, '主要視窗');
  const s = windowLabel(rl?.secondary, '次要視窗');
  return [
    sensor('primary_used', `${p}用量`, '{{ value_json.primary.used_percent if value_json.primary else none }}', { unit_of_measurement: '%', state_class: 'measurement', icon: 'mdi:gauge', json_attributes_topic: state, json_attributes_template: '{{ (value_json.primary or {}) | tojson }}' }, 'value_json.primary'),
    sensor('primary_resets', `${p}重置時間`, '{{ value_json.primary.resets_at if value_json.primary else none }}', { device_class: 'timestamp' }, 'value_json.primary'),
    sensor('secondary_used', `${s}用量`, '{{ value_json.secondary.used_percent if value_json.secondary else none }}', { unit_of_measurement: '%', state_class: 'measurement', icon: 'mdi:gauge', json_attributes_topic: state, json_attributes_template: '{{ (value_json.secondary or {}) | tojson }}' }, 'value_json.secondary'),
    sensor('secondary_resets', `${s}重置時間`, '{{ value_json.secondary.resets_at if value_json.secondary else none }}', { device_class: 'timestamp' }, 'value_json.secondary'),
    sensor('rate_limit_reached', '額度狀態', '{{ value_json.rate_limit_reached }}', { icon: 'mdi:speedometer' }, 'value_json.rate_limit_reached'),
    sensor('plan', '方案', '{{ value_json.plan }}', { icon: 'mdi:card-account-details' }, 'value_json.plan'),
    sensor('today_input_tokens', '今日輸入 tokens（本 App）', '{{ value_json.today.input_tokens }}', { unit_of_measurement: 'tokens', state_class: 'total', icon: 'mdi:counter' }),
    sensor('today_cached_tokens', '今日快取輸入 tokens（本 App）', '{{ value_json.today.cached_input_tokens }}', { unit_of_measurement: 'tokens', state_class: 'total', icon: 'mdi:counter' }),
    sensor('today_output_tokens', '今日輸出 tokens（本 App）', '{{ value_json.today.output_tokens }}', { unit_of_measurement: 'tokens', state_class: 'total', icon: 'mdi:counter' }),
    sensor('today_turns', '今日對話輪數（本 App）', '{{ value_json.today.turns }}', { state_class: 'total', icon: 'mdi:message-text' }),
    sensor('task', 'Agent 任務狀態', '{{ value_json.task }}', { icon: 'mdi:robot' }),
    sensor('mcp', 'HA-MCP 連線', '{{ value_json.mcp }}', { icon: 'mdi:connection' }),
    {
      topic: 'homeassistant/binary_sensor/ha_chat_agent/logged_in/config',
      payload: { name: '已登入', unique_id: 'ha_chat_agent_logged_in', default_entity_id: 'binary_sensor.ha_chat_agent_logged_in', state_topic: state, value_template: '{{ value_json.logged_in }}', payload_on: 'ON', payload_off: 'OFF', device, ...avail('value_json.logged_in') },
    },
  ];
}

/** Discovery topics of entities removed in later versions: an empty retained config deletes them in HA. */
export const RETIRED_DISCOVERY_TOPICS = ['homeassistant/sensor/ha_chat_agent/model/config'];

/** Windows at or over the threshold that haven't been notified for this reset period. */
export function thresholdCrossings(rl: RateLimits, threshold: number, alreadyNotified: (key: string) => boolean): Array<{ key: string; label: string; percent: number; resetsAt: string | null }> {
  if (!rl || threshold <= 0) return [];
  const out: Array<{ key: string; label: string; percent: number; resetsAt: string | null }> = [];
  for (const [name, w, fb] of [['primary', rl.primary, '主要視窗'], ['secondary', rl.secondary, '次要視窗']] as const) {
    if (!w || typeof w.usedPercent !== 'number' || w.usedPercent < threshold) continue;
    const key = `${name}:${w.resetsAt ?? 'none'}`;
    if (alreadyNotified(key)) continue;
    out.push({ key, label: windowLabel(w, fb), percent: w.usedPercent, resetsAt: iso(w.resetsAt) });
  }
  return out;
}
