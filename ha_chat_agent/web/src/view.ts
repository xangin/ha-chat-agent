import type { EventDto } from './types.ts';

export type Part = { text: string; streaming: boolean };

export type ApprovalCard = {
  title: string;
  tool: string;
  tier: string;
  reason: string;
  targets: string[];
  args_preview: string;
  diff?: string;
  side_effects: string;
  reversible: string;
};

export type Item =
  | { kind: 'text'; text: string; streaming: boolean }
  | { kind: 'tool'; callId: string; tool: string; tier: string; args: string; state: 'running' | 'done' | 'error'; result?: string; durationMs?: number; inDoubt?: boolean }
  | { kind: 'approval'; id: string; card: ApprovalCard; expiresAt: number; state: 'pending' | 'allowed' | 'denied' | 'expired' | 'cancelled' }
  | { kind: 'summary'; data: Record<string, any> }
  | { kind: 'denied'; tool: string; summary: string }
  | { kind: 'notice'; text: string };

export type Attachment = { id: string; kind: string; name: string; duration?: number; frames?: number };

export type TurnView = {
  turnId: string;
  user: string;
  attachments?: Attachment[];
  /** Assistant text only (kept for simple consumers and tests). */
  parts: Part[];
  /** Everything in order: text, tool calls, approval cards, summaries. */
  items: Item[];
  state: 'queued' | 'running' | 'done' | 'error' | 'interrupted';
  error?: { category: string; message: string };
  denied?: Array<{ kind: string; summary: string }>;
  model?: string;
  /** When the backend started working on this turn (ms). */
  startedAt?: number;
  meta?: { duration_ms?: number; total_cost_usd?: number; num_turns?: number; usage?: Record<string, number> };
};
export type ChatView = { turns: TurnView[]; model?: string; lastSeq: number };

export function emptyView(): ChatView {
  return { turns: [], lastSeq: 0 };
}

function closeStreams(t: TurnView): TurnView {
  return { ...t, parts: t.parts.map((p) => ({ ...p, streaming: false })), items: t.items.map((i) => (i.kind === 'text' ? { ...i, streaming: false } : i.kind === 'approval' && i.state === 'pending' ? { ...i, state: 'cancelled' } : i)) };
}

/**
 * Fold one session's events into the chat view. Pure and idempotent per seq:
 * applying an event with seq <= lastSeq is a no-op, so replays never duplicate text.
 */
export function applyEvent(view: ChatView, e: EventDto): ChatView {
  if (e.seq <= view.lastSeq) return view;
  const v: ChatView = { ...view, turns: view.turns.slice(), lastSeq: e.seq };
  let idx = e.turn_id ? v.turns.findIndex((t) => t.turnId === e.turn_id) : -1;
  // Session-level events (e.g. model change, UI restore) attach to the last turn.
  if (idx < 0 && !e.turn_id && ['model_changed', 'mode_changed', 'change_summary', 'tool_started', 'tool_finished', 'approval_request', 'approval_resolved'].includes(e.type)) idx = v.turns.length - 1;
  const turn = idx >= 0 ? { ...v.turns[idx]!, parts: v.turns[idx]!.parts.slice(), items: v.turns[idx]!.items.slice() } : null;
  const put = (t: TurnView) => {
    if (idx >= 0) v.turns[idx] = t;
    else v.turns.push(t);
  };
  const p = e.payload ?? {};
  switch (e.type) {
    case 'user_message':
      if (!e.turn_id || turn) return v;
      put({ turnId: e.turn_id, user: String(p.text ?? ''), parts: [], items: [], state: 'queued', ...(p.meta?.attachments ? { attachments: p.meta.attachments } : {}) });
      return v;
    case 'turn_started':
      if (turn) put({ ...turn, state: 'running', startedAt: turn.startedAt ?? e.ts, ...(p.model ? { model: p.model } : {}) });
      return v;
    case 'assistant_delta': {
      if (!turn) return v;
      const text = String(p.text ?? '');
      const last = turn.parts[turn.parts.length - 1];
      if (last?.streaming) turn.parts[turn.parts.length - 1] = { text: last.text + text, streaming: true };
      else turn.parts.push({ text, streaming: true });
      const li = turn.items[turn.items.length - 1];
      if (li?.kind === 'text' && li.streaming) turn.items[turn.items.length - 1] = { ...li, text: li.text + text };
      else turn.items.push({ kind: 'text', text, streaming: true });
      put(turn);
      return v;
    }
    case 'assistant_message': {
      if (!turn) return v;
      const text = String(p.text ?? '');
      const last = turn.parts[turn.parts.length - 1];
      if (last?.streaming) turn.parts[turn.parts.length - 1] = { text, streaming: false };
      else if (text) turn.parts.push({ text, streaming: false });
      const li = turn.items[turn.items.length - 1];
      if (li?.kind === 'text' && li.streaming) turn.items[turn.items.length - 1] = { kind: 'text', text, streaming: false };
      else if (text) turn.items.push({ kind: 'text', text, streaming: false });
      put({ ...turn, model: p.model || turn.model });
      if (p.model) v.model = p.model;
      return v;
    }
    case 'system_init':
      if (p.model) v.model = p.model;
      return v;
    case 'model_changed':
      if (p.model !== undefined) v.model = p.model ?? undefined;
      if (turn) put({ ...turn, items: [...turn.items, { kind: 'notice', text: `model:${p.model ?? ''}${p.effort !== undefined ? ` effort:${p.effort ?? ''}` : ''}` }] });
      return v;
    case 'mode_changed':
      if (turn) put({ ...turn, items: [...turn.items, { kind: 'notice', text: `mode:${p.mode ?? ''}` }] });
      return v;
    case 'tool_started':
      if (turn) {
        // A finished text block before a tool call is no longer streaming.
        const items = turn.items.map((i) => (i.kind === 'text' ? { ...i, streaming: false } : i));
        items.push({ kind: 'tool', callId: String(p.call_id), tool: String(p.tool ?? ''), tier: String(p.tier ?? ''), args: String(p.args_preview ?? ''), state: 'running' });
        put({ ...turn, items, parts: turn.parts.map((x) => ({ ...x, streaming: false })) });
      }
      return v;
    case 'tool_finished':
      if (turn) {
        const i = turn.items.findIndex((x) => x.kind === 'tool' && x.callId === String(p.call_id));
        const patch = { state: (p.ok ? 'done' : 'error') as 'done' | 'error', result: String(p.result_preview ?? ''), durationMs: p.duration_ms, inDoubt: !!p.in_doubt };
        if (i >= 0) turn.items[i] = { ...(turn.items[i] as Extract<Item, { kind: 'tool' }>), ...patch };
        else turn.items.push({ kind: 'tool', callId: String(p.call_id), tool: String(p.tool ?? ''), tier: '', args: '', ...patch });
        put(turn);
      }
      return v;
    case 'tool_in_doubt':
      if (turn) put({ ...turn, items: [...turn.items, { kind: 'notice', text: `in_doubt:${p.tool}` }] });
      return v;
    case 'approval_request':
      if (turn) put({ ...turn, items: [...turn.items.map((i) => (i.kind === 'text' ? { ...i, streaming: false } : i)), { kind: 'approval', id: String(p.id), card: p.card, expiresAt: Number(p.expires_at), state: 'pending' }] });
      return v;
    case 'approval_resolved':
      if (turn) {
        const i = turn.items.findIndex((x) => x.kind === 'approval' && x.id === String(p.id));
        if (i >= 0) turn.items[i] = { ...(turn.items[i] as Extract<Item, { kind: 'approval' }>), state: p.state };
        put(turn);
      }
      return v;
    case 'change_summary':
      if (turn) put({ ...turn, items: [...turn.items, { kind: 'summary', data: p }] });
      return v;
    case 'turn_result':
      if (turn) {
        put({
          ...closeStreams(turn),
          state: p.is_error ? (p.subtype === 'error_during_execution' ? 'interrupted' : 'error') : 'done',
          meta: { duration_ms: p.duration_ms, total_cost_usd: p.total_cost_usd, num_turns: p.num_turns, usage: p.usage },
        });
      }
      return v;
    case 'tool_denied':
      if (turn) {
        put({
          ...turn,
          denied: [...(turn.denied ?? []), { kind: String(p.kind ?? ''), summary: String(p.summary ?? '') }],
          items: [...turn.items, { kind: 'denied', tool: String(p.tool ?? p.kind ?? ''), summary: String(p.summary ?? '') }],
        });
      }
      return v;
    case 'turn_error':
      if (turn) put({ ...closeStreams(turn), state: 'error', error: { category: String(p.category ?? 'backend'), message: String(p.message ?? '') } });
      return v;
    case 'turn_interrupted':
      if (turn) put({ ...closeStreams(turn), state: 'interrupted' });
      return v;
    default:
      return v;
  }
}

export function buildView(events: EventDto[]): ChatView {
  return events.reduce(applyEvent, emptyView());
}
