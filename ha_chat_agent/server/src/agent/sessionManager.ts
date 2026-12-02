import { EventEmitter } from 'node:events';
import type { Store, EventRow, SessionRow } from '../store/db.ts';
import type { AgentEvent } from './events.ts';
import { logger } from '../shared/log.ts';
import { provisionalTitle } from './autoTitle.ts';

const log = logger('sessions');

/** One user turn as handed to the agent. */
export type TurnInput = { text: string; images?: string[]; model?: string; effort?: string };

/** What the manager needs from an agent runtime. CodexSession implements it; tests use a fake. */
export interface AgentHandle {
  readonly sdkSessionId: string | null;
  start(): void;
  send(turn: TurnInput): void;
  interrupt(): Promise<void>;
  close(reason?: string): Promise<void>;
}

export type AgentFactory = (session: SessionRow, emit: (ev: AgentEvent) => void) => AgentHandle;

export type ManagerConfig = {
  maxActive: number;
  idleCloseMs: number;
  deltaFlushMs: number;
  /** Returns null when chat is allowed, else a user-facing reason (e.g. not logged in). */
  canRun: () => string | null;
  /** Builds the agent input for a stored turn (attachments, per-session model). */
  prepare?: (sessionId: string, turnId: string, text: string, meta: Record<string, unknown>) => TurnInput;
};

export type TurnEnd = { sessionId: string; turnId: string; state: 'done' | 'error' | 'interrupted'; result?: Record<string, unknown> };

type Live = { agent: AgentHandle; runningTurn: string | null; idleTimer: NodeJS.Timeout | null; delta: string; deltaTimer: NodeJS.Timeout | null };

/**
 * Owns turn scheduling and event persistence. Every event is written to SQLite
 * first and only then emitted ('event') for broadcast, so a reconnecting client
 * can always replay from its last seq.
 */
export class SessionManager extends EventEmitter {
  private readonly live = new Map<string, Live>();

  private readonly store: Store;
  private readonly factory: AgentFactory;
  private readonly cfg: ManagerConfig;

  constructor(store: Store, factory: AgentFactory, cfg: ManagerConfig) {
    super();
    this.store = store;
    this.factory = factory;
    this.cfg = cfg;
  }

  /** Called once at startup: anything that was running when the process died is interrupted, never re-run. */
  recover(): void {
    for (const t of this.store.turnsInState('running')) {
      this.store.setTurnState(t.id, 'interrupted');
      this.record(t.session_id, t.id, 'turn_interrupted', { reason: 'backend_restart' });
    }
    for (const s of this.store.listSessions(undefined, 10_000)) {
      if (s.state !== 'idle') this.store.updateSession(s.id, { state: 'idle' });
    }
  }

  record(sessionId: string, turnId: string | null, type: string, payload: unknown): EventRow {
    const row = this.store.appendEvent(sessionId, turnId, type, payload);
    this.emit('event', row);
    return row;
  }

  submit(sessionId: string, clientMsgId: string, text: string, meta: Record<string, unknown> = {}): { turnId: string; duplicate: boolean } {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error('session not found');
    const { turn, duplicate } = this.store.createTurn(sessionId, clientMsgId, text, meta);
    if (!duplicate) {
      this.record(sessionId, turn.id, 'user_message', { text, client_msg_id: clientMsgId, ...(Object.keys(meta).length ? { meta } : {}) });
      if (session.title === '' || session.title === 'New chat') {
        const title = provisionalTitle(text);
        this.store.updateSession(sessionId, { title });
        this.record(sessionId, null, 'session_updated', { title });
      }
      this.schedule();
    }
    return { turnId: turn.id, duplicate };
  }

  async interrupt(sessionId: string): Promise<boolean> {
    const l = this.live.get(sessionId);
    if (!l?.runningTurn) return false;
    this.emit('interrupt', sessionId);
    await l.agent.interrupt();
    return true;
  }

  runningTurn(sessionId: string): string | null {
    return this.live.get(sessionId)?.runningTurn ?? null;
  }

  /** True when a turn is running anywhere. */
  busy(): boolean {
    return this.activeCount() > 0;
  }

  async closeSession(sessionId: string, reason: string): Promise<void> {
    const l = this.live.get(sessionId);
    if (!l) return;
    this.live.delete(sessionId);
    if (l.idleTimer) clearTimeout(l.idleTimer);
    await l.agent.close(reason);
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.live.keys()].map((id) => this.closeSession(id, 'shutdown')));
  }

  activeCount(): number {
    let n = 0;
    for (const l of this.live.values()) if (l.runningTurn) n++;
    return n;
  }

  schedule(): void {
    const blocked = this.cfg.canRun();
    for (const turn of this.store.queuedTurns()) {
      if (this.activeCount() >= this.cfg.maxActive) break;
      if (blocked) {
        this.store.setTurnState(turn.id, 'error');
        this.record(turn.session_id, turn.id, 'turn_error', { category: 'auth', message: blocked });
        continue;
      }
      let meta: Record<string, unknown> = {};
      try {
        meta = JSON.parse(turn.meta ?? '{}');
      } catch {
        /* ignore */
      }
      this.startTurn(turn.session_id, turn.id, turn.text, meta);
    }
  }

  private startTurn(sessionId: string, turnId: string, text: string, meta: Record<string, unknown>): void {
    let l = this.live.get(sessionId);
    try {
      if (!l) {
        const session = this.store.getSession(sessionId)!;
        const agent = this.factory(session, (ev) => this.onAgentEvent(sessionId, ev));
        l = { agent, runningTurn: null, idleTimer: null, delta: '', deltaTimer: null };
        this.live.set(sessionId, l);
        agent.start();
      }
      if (l.idleTimer) clearTimeout(l.idleTimer);
      l.idleTimer = null;
      l.runningTurn = turnId;
      this.store.setTurnState(turnId, 'running');
      this.store.updateSession(sessionId, { state: 'running' });
      const input = this.cfg.prepare ? this.cfg.prepare(sessionId, turnId, text, meta) : { text };
      this.record(sessionId, turnId, 'turn_started', input.model ? { model: input.model } : {});
      l.agent.send(input);
    } catch (err) {
      log.error('failed to start turn', err);
      this.store.setTurnState(turnId, 'error');
      this.record(sessionId, turnId, 'turn_error', { category: 'backend', message: 'failed to start the agent' });
      if (l) {
        l.runningTurn = null;
        void this.closeSession(sessionId, 'start_failed');
      }
    }
  }

  private flushDelta(sessionId: string): void {
    const l = this.live.get(sessionId);
    if (!l) return;
    if (l.deltaTimer) clearTimeout(l.deltaTimer);
    l.deltaTimer = null;
    if (!l.delta) return;
    const text = l.delta;
    l.delta = '';
    this.record(sessionId, l.runningTurn, 'assistant_delta', { text });
  }

  private endTurn(sessionId: string, state: 'done' | 'error' | 'interrupted', result?: Record<string, unknown>): void {
    const l = this.live.get(sessionId);
    if (!l?.runningTurn) return;
    const turnId = l.runningTurn;
    this.store.setTurnState(turnId, state);
    l.runningTurn = null;
    this.emit('turn_end', { sessionId, turnId, state, ...(result ? { result } : {}) } satisfies TurnEnd);
    this.store.updateSession(sessionId, { state: 'idle' });
    l.idleTimer = setTimeout(() => void this.closeSession(sessionId, 'idle'), this.cfg.idleCloseMs);
    l.idleTimer.unref?.();
    this.schedule();
  }

  private onAgentEvent(sessionId: string, ev: AgentEvent): void {
    const l = this.live.get(sessionId);
    const turnId = l?.runningTurn ?? null;
    if (ev.type === 'assistant_delta') {
      if (!l) return;
      l.delta += ev.payload.text;
      if (!l.deltaTimer) l.deltaTimer = setTimeout(() => this.flushDelta(sessionId), this.cfg.deltaFlushMs);
      return;
    }
    this.flushDelta(sessionId);
    switch (ev.type) {
      case 'system_init':
        this.store.updateSession(sessionId, { sdk_session_id: ev.payload.sdk_session_id });
        this.record(sessionId, turnId, 'system_init', ev.payload);
        return;
      case 'assistant_message':
        this.record(sessionId, turnId, 'assistant_message', ev.payload);
        return;
      case 'tool_denied':
        this.record(sessionId, turnId, 'tool_denied', ev.payload);
        return;
      case 'tool_event': {
        const { phase, ...rest } = ev.payload;
        this.record(sessionId, turnId, phase === 'started' ? 'tool_started' : 'tool_finished', rest);
        return;
      }
      case 'rate_limit':
        this.record(sessionId, turnId, 'rate_limit', ev.payload);
        this.emit('rate_limit', ev.payload);
        return;
      case 'turn_result': {
        const interrupted = ev.payload.subtype === 'error_during_execution';
        this.record(sessionId, turnId, 'turn_result', ev.payload);
        this.endTurn(sessionId, ev.payload.is_error ? (interrupted ? 'interrupted' : 'error') : 'done', ev.payload as unknown as Record<string, unknown>);
        return;
      }
      case 'session_error':
        this.record(sessionId, turnId, 'turn_error', ev.payload);
        return;
      case 'closed': {
        if (l?.runningTurn) {
          const tid = l.runningTurn;
          this.store.setTurnState(tid, 'interrupted');
          this.record(sessionId, tid, 'turn_interrupted', { reason: ev.payload.reason });
          l.runningTurn = null;
          this.emit('turn_end', { sessionId, turnId: tid, state: 'interrupted' } satisfies TurnEnd);
        }
        if (l) {
          if (l.idleTimer) clearTimeout(l.idleTimer);
          this.live.delete(sessionId);
        }
        this.store.updateSession(sessionId, { state: 'idle' });
        this.schedule();
        return;
      }
    }
  }
}
