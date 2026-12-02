import fs from 'node:fs';
import type { AgentHandle, TurnInput } from './sessionManager.ts';
import type { AgentEvent, ErrorCategory } from './events.ts';
import type { AppServer } from '../engine/appServer.ts';
import { workspaceFor } from '../shared/paths.ts';
import { redact } from '../shared/redact.ts';
import { logger } from '../shared/log.ts';

const log = logger('session');

export type ThreadSettings = Record<string, unknown>;

export interface SessionHost {
  readonly server: AppServer;
  readonly engineVersion: string;
  threadSettings(cwd: string, model: string | undefined, sessionId: string): ThreadSettings;
  register(threadId: string, session: CodexSession): void;
  unregister(threadId: string): void;
}

export function classifyTurnError(err: { message?: string; codexErrorInfo?: unknown } | null | undefined): ErrorCategory {
  const info = JSON.stringify(err?.codexErrorInfo ?? '').toLowerCase();
  const msg = String(err?.message ?? '').toLowerCase();
  if (/unauthori|auth|login|401|403|token/.test(info + msg)) return 'auth';
  if (/connection|network|stream|timeout|503|502/.test(info + msg)) return 'network';
  return 'ai';
}

/**
 * One chat session = one Codex thread on the shared app-server. Lifetime is
 * independent of any browser connection.
 */
export class CodexSession implements AgentHandle {
  private threadId: string | null;
  private turnId: string | null = null;
  private model = '';
  private lastUsage: { total?: unknown; last?: unknown } | null = null;
  private turnStartedAt = 0;
  private opening: Promise<void> | null = null;
  private closed = false;
  private readonly host: SessionHost;
  private readonly sessionId: string;
  private readonly wantedModel: string | undefined;
  private readonly emit: (ev: AgentEvent) => void;

  constructor(host: SessionHost, cfg: { sessionId: string; threadId: string | null; model: string | undefined }, emit: (ev: AgentEvent) => void) {
    this.host = host;
    this.sessionId = cfg.sessionId;
    this.threadId = cfg.threadId;
    this.wantedModel = cfg.model;
    this.emit = emit;
  }

  get sdkSessionId(): string | null {
    return this.threadId;
  }

  start(): void {
    this.opening = this.open().catch((err) => this.fail(err));
  }

  private async open(): Promise<void> {
    const cwd = workspaceFor(this.sessionId);
    fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
    await this.host.server.ready();
    const settings = this.host.threadSettings(cwd, this.wantedModel, this.sessionId);
    let resumed = false;
    let r: any;
    if (this.threadId) {
      try {
        r = await this.host.server.request('thread/resume', { threadId: this.threadId, ...settings });
        resumed = true;
      } catch (err) {
        log.warn(`could not resume thread, starting a new one: ${(err as Error).message}`);
      }
    }
    if (!r) r = await this.host.server.request('thread/start', settings);
    this.threadId = String(r.thread.id);
    this.model = String(r.model ?? '');
    this.host.register(this.threadId, this);
    this.emit({ type: 'system_init', payload: { sdk_session_id: this.threadId, model: this.model, engine_version: this.host.engineVersion, resumed } });
  }

  send(turn: TurnInput): void {
    const opening = this.opening ?? Promise.resolve();
    void opening
      .then(async () => {
        if (this.closed || !this.threadId) return;
        this.turnStartedAt = Date.now();
        this.lastUsage = null;
        const input: Array<Record<string, unknown>> = [{ type: 'text', text: turn.text, text_elements: [] }];
        for (const img of turn.images ?? []) input.push({ type: 'localImage', path: img });
        const params: Record<string, unknown> = { threadId: this.threadId, input };
        // Model / effort changes take effect from this turn on (never mid-turn).
        if (turn.model) {
          params.model = turn.model;
          this.model = turn.model;
        }
        if (turn.effort) params.effort = turn.effort;
        const r: any = await this.host.server.request('turn/start', params);
        this.turnId = r?.turn?.id ?? this.turnId;
      })
      .catch((err) => this.fail(err));
  }

  async interrupt(): Promise<void> {
    if (this.threadId && this.turnId) await this.host.server.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId });
  }

  async close(reason = 'closed'): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.threadId) {
      this.host.unregister(this.threadId);
      // Let Codex unload the thread from memory (it is resumed from disk on the next message).
      if (reason !== 'engine_exit' && this.host.server.running) void this.host.server.request('thread/unsubscribe', { threadId: this.threadId }, 10_000).catch(() => undefined);
    }
    this.emit({ type: 'closed', payload: { reason } });
  }

  private fail(err: unknown): void {
    if (this.closed) return;
    const message = redact((err as Error)?.message ?? String(err)).slice(0, 500);
    log.warn('session failed', message);
    this.emit({ type: 'session_error', payload: { category: /auth|login|401|403/i.test(message) ? 'auth' : 'backend', message } });
    void this.close('error');
  }

  /** Notifications for this thread, routed by the engine. */
  handleNotification(method: string, p: any): void {
    switch (method) {
      case 'turn/started':
        this.turnId = p?.turn?.id ?? this.turnId;
        return;
      case 'item/agentMessage/delta':
        if (typeof p?.delta === 'string') this.emit({ type: 'assistant_delta', payload: { text: p.delta } });
        return;
      case 'item/started':
        if (p?.item?.type === 'commandExecution') {
          this.emit({ type: 'tool_event', payload: { phase: 'started', call_id: String(p.item.id), tool: 'codex_shell', tier: 'X', args_preview: redact(String(p.item.command ?? '')).slice(0, 300) } });
        }
        return;
      case 'item/completed':
        if (p?.item?.type === 'commandExecution') {
          this.emit({ type: 'tool_event', payload: { phase: 'finished', call_id: String(p.item.id), tool: 'codex_shell', ok: p.item.exitCode === 0, result_preview: redact(String(p.item.aggregatedOutput ?? p.item.status ?? '')).slice(0, 1000) } });
          return;
        }
        if (p?.item?.type === 'agentMessage') {
          this.emit({ type: 'assistant_message', payload: { message_id: String(p.item.id), model: this.model, text: String(p.item.text ?? '') } });
        }
        return;
      case 'thread/tokenUsage/updated':
        this.lastUsage = p?.tokenUsage ?? null;
        return;
      case 'mcpServer/startupStatus/updated':
        if (p?.status === 'failed') this.emit({ type: 'session_error', payload: { category: 'mcp', message: `HA tools unavailable: ${redact(String(p?.error ?? 'MCP startup failed')).slice(0, 300)}` } });
        return;
      case 'model/rerouted':
        if (typeof p?.toModel === 'string') this.model = p.toModel;
        return;
      case 'error':
        if (!p?.willRetry) this.emit({ type: 'session_error', payload: { category: classifyTurnError(p?.error), message: redact(String(p?.error?.message ?? 'error')).slice(0, 500) } });
        return;
      case 'turn/completed': {
        const turn = p?.turn ?? {};
        const status = String(turn.status ?? 'completed');
        this.turnId = null;
        this.emit({
          type: 'turn_result',
          payload: {
            subtype: status === 'interrupted' ? 'error_during_execution' : status,
            is_error: status !== 'completed',
            duration_ms: this.turnStartedAt ? Date.now() - this.turnStartedAt : undefined,
            usage: (this.lastUsage?.last as Record<string, unknown>) ?? undefined,
            model_usage: this.model ? { [this.model]: this.lastUsage?.total ?? null } : undefined,
            ...(turn.error ? { errors: [redact(String(turn.error.message ?? '')).slice(0, 500)] } : {}),
          },
        });
        return;
      }
      default:
        return;
    }
  }

  /** A Codex approval request that was refused by policy (M1 refuses all). */
  reportDenied(kind: string, summary: string): void {
    this.emit({ type: 'tool_denied', payload: { kind, summary: redact(summary).slice(0, 300) } });
  }
}
