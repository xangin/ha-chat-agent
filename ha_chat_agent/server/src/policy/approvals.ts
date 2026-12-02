import { EventEmitter } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import type { Store } from '../store/db.ts';
import type { Tier } from './policy.ts';

export type ApprovalDecision = 'allow_once' | 'allow_session' | 'deny';

export type ApprovalRequest = {
  sessionId: string;
  turnId: string | null;
  tool: string;
  tier: Tier;
  args: Record<string, unknown>;
  /** Grant key: same tool + same targets. Never broader than what the card shows. */
  scopeKey: string;
  card: ApprovalCard;
};

/** What the user sees. Already redacted and size-limited by the caller. */
export type ApprovalCard = {
  title: string;
  tool: string;
  tier: Tier;
  reason: string;
  targets: string[];
  args_preview: string;
  diff?: string;
  side_effects: string;
  reversible: string;
};

export type ApprovalOutcome = { decision: 'allow' | 'deny'; by: string | null; via: 'user' | 'grant' | 'expired' | 'cancelled' };

type Pending = { id: string; req: ApprovalRequest; argsHash: string; resolve: (o: ApprovalOutcome) => void; timer: NodeJS.Timeout };

export function argsHash(tool: string, args: unknown): string {
  return createHash('sha256').update(tool).update('\0').update(JSON.stringify(args ?? {})).digest('hex');
}

/**
 * Pending approval requests and session grants.
 *
 * - ids are 128-bit random; a decision is accepted once (SQLite row moves
 *   from pending in one UPDATE ... WHERE state='pending').
 * - a decision is bound to the session, tool and argument hash it was issued
 *   for; the broker executes exactly those arguments.
 * - "allow for this session" stores a grant for the same tool + targets only,
 *   with an expiry. High-risk (H) requests never create or use grants.
 * - unanswered requests expire (deny); interrupting or closing a session
 *   cancels its pending requests.
 */
export class ApprovalBook extends EventEmitter {
  private readonly pending = new Map<string, Pending>();
  private readonly store: Store;
  private readonly ttlMs: number;
  private readonly grantTtlMs: number;

  constructor(store: Store, opts: { ttlMs?: number; grantTtlMs?: number } = {}) {
    super();
    this.store = store;
    this.ttlMs = opts.ttlMs ?? 10 * 60_000;
    this.grantTtlMs = opts.grantTtlMs ?? 30 * 60_000;
  }

  hasGrant(sessionId: string, tool: string, scopeKey: string, tier: Tier): boolean {
    if (tier === 'H' || tier === 'X') return false;
    return this.store.findGrant(sessionId, tool, scopeKey);
  }

  request(req: ApprovalRequest): { id: string; outcome: Promise<ApprovalOutcome> } {
    const id = randomBytes(16).toString('hex');
    const hash = argsHash(req.tool, req.args);
    const expiresAt = Date.now() + this.ttlMs;
    this.store.insertApproval({ id, session_id: req.sessionId, turn_id: req.turnId, tool: req.tool, tier: req.tier, args_hash: hash, scope_key: req.scopeKey, expires_at: expiresAt });
    const outcome = new Promise<ApprovalOutcome>((resolve) => {
      const timer = setTimeout(() => this.finish(id, 'expired', null, 'deny'), this.ttlMs);
      timer.unref?.();
      this.pending.set(id, { id, req, argsHash: hash, resolve, timer });
    });
    this.emit('requested', { id, sessionId: req.sessionId, turnId: req.turnId, card: req.card, expiresAt });
    return { id, outcome };
  }

  /** A user decision from the UI. Returns false if the id is unknown, already decided, expired, or the session doesn't match. */
  decide(id: string, sessionId: string, decision: ApprovalDecision, userId: string): boolean {
    const p = this.pending.get(id);
    if (!p || p.req.sessionId !== sessionId) return false;
    if (decision === 'allow_session' && p.req.tier === 'H') decision = 'allow_once';
    const state = decision === 'deny' ? 'denied' : 'allowed';
    if (!this.store.decideApproval(id, state, userId, decision)) return false;
    if (decision === 'allow_session') this.store.insertGrant(p.req.sessionId, p.req.tool, p.req.scopeKey, Date.now() + this.grantTtlMs, userId);
    this.settle(p, { decision: decision === 'deny' ? 'deny' : 'allow', by: userId, via: 'user' }, state, decision);
    return true;
  }

  cancelSession(sessionId: string): void {
    for (const p of [...this.pending.values()]) if (p.req.sessionId === sessionId) this.finish(p.id, 'cancelled', null, 'deny');
  }

  cancelAll(): void {
    for (const p of [...this.pending.values()]) this.finish(p.id, 'cancelled', null, 'deny');
  }

  /** Pending requests of a session with their tier (for mode switches). */
  pendingRequests(sessionId: string): Array<{ id: string; tier: Tier; tool: string }> {
    return [...this.pending.values()].filter((p) => p.req.sessionId === sessionId).map((p) => ({ id: p.id, tier: p.req.tier, tool: p.req.tool }));
  }

  /** Approve a pending request because the chat switched to a mode that allows it. */
  approveByMode(id: string, sessionId: string, mode: string): boolean {
    const p = this.pending.get(id);
    if (!p || p.req.sessionId !== sessionId) return false;
    if (!this.store.decideApproval(id, 'allowed', `mode:${mode}`, 'allow_once')) return false;
    this.settle(p, { decision: 'allow', by: `mode:${mode}`, via: 'user' }, 'allowed', 'allow_once');
    return true;
  }

  pendingFor(sessionId: string): string[] {
    return [...this.pending.values()].filter((p) => p.req.sessionId === sessionId).map((p) => p.id);
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  private finish(id: string, state: 'expired' | 'cancelled', by: string | null, decision: 'deny'): void {
    const p = this.pending.get(id);
    if (!p) return;
    if (!this.store.decideApproval(id, state, by, decision)) return;
    this.settle(p, { decision: 'deny', by, via: state }, state, decision);
  }

  private settle(p: Pending, outcome: ApprovalOutcome, state: string, decision: string): void {
    clearTimeout(p.timer);
    this.pending.delete(p.id);
    p.resolve(outcome);
    this.emit('resolved', { id: p.id, sessionId: p.req.sessionId, turnId: p.req.turnId, state, decision, by: outcome.by });
  }
}
