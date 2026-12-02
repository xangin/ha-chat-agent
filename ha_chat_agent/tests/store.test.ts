import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../server/src/store/db.ts';
import { SessionManager, type AgentHandle } from '../server/src/agent/sessionManager.ts';
import type { AgentEvent } from '../server/src/agent/events.ts';

function tmpStore(now?: () => number): Store {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hca-store-'));
  return new Store(path.join(dir, 'app.db'), now);
}

test('store: client_msg_id is idempotent and bound to one session', () => {
  const s = tmpStore();
  const a = s.createSession('A', null);
  const b = s.createSession('B', null);
  const first = s.createTurn(a.id, 'c0ffee00-0000-4000-8000-000000000001', 'hi');
  const again = s.createTurn(a.id, 'c0ffee00-0000-4000-8000-000000000001', 'hi');
  assert.equal(first.duplicate, false);
  assert.equal(again.duplicate, true);
  assert.equal(again.turn.id, first.turn.id);
  assert.throws(() => s.createTurn(b.id, 'c0ffee00-0000-4000-8000-000000000001', 'hi'), /another session/);
});

test('store: events are monotonic, replayable and prunable', () => {
  let t = 1_000_000;
  const s = tmpStore(() => t);
  const a = s.createSession('A', null);
  const e1 = s.appendEvent(a.id, null, 'x', { n: 1 });
  const e2 = s.appendEvent(a.id, null, 'x', { n: 2 });
  assert.ok(e2.seq > e1.seq);
  assert.deepEqual(s.eventsSince(e1.seq).map((e) => e.seq), [e2.seq]);
  t += 3 * 86_400_000;
  s.appendEvent(a.id, null, 'x', { n: 3 });
  assert.equal(s.pruneEvents(1), 2);
  assert.ok(s.minSeq() > e2.seq);
});

test('store: one queued turn per session, never while that session is running', () => {
  const s = tmpStore();
  const a = s.createSession('A', null);
  const b = s.createSession('B', null);
  const a1 = s.createTurn(a.id, 'aaaaaaaa-0000-4000-8000-000000000001', '1').turn;
  s.createTurn(a.id, 'aaaaaaaa-0000-4000-8000-000000000002', '2');
  const b1 = s.createTurn(b.id, 'bbbbbbbb-0000-4000-8000-000000000001', '1').turn;
  assert.deepEqual(s.queuedTurns().map((x) => x.id).sort(), [a1.id, b1.id].sort());
  s.setTurnState(a1.id, 'running');
  assert.deepEqual(s.queuedTurns().map((x) => x.id), [b1.id]);
});

test('store: search is LIKE-escaped', () => {
  const s = tmpStore();
  s.createSession('100% done', null);
  s.createSession('other', null);
  assert.equal(s.listSessions('%').length, 1);
  assert.equal(s.listSessions('_').length, 0);
});

class FakeAgent implements AgentHandle {
  sdkSessionId: string | null = null;
  sent: string[] = [];
  started = false;
  closed = false;
  interrupted = false;
  emit: (ev: AgentEvent) => void;
  constructor(emit: (ev: AgentEvent) => void) {
    this.emit = emit;
  }
  start() {
    this.started = true;
  }
  send(turn: { text: string }) {
    this.sent.push(turn.text);
  }
  async interrupt() {
    this.interrupted = true;
  }
  async close(reason = 'closed') {
    this.closed = true;
    this.emit({ type: 'closed', payload: { reason } });
  }
  finish() {
    this.emit({ type: 'assistant_delta', payload: { text: 'he' } });
    this.emit({ type: 'assistant_delta', payload: { text: 'llo' } });
    this.emit({ type: 'assistant_message', payload: { message_id: 'm1', model: 'claude-test', text: 'hello' } });
    this.emit({ type: 'turn_result', payload: { subtype: 'success', is_error: false, duration_ms: 5 } });
  }
}

function manager(opts: { maxActive?: number; canRun?: () => string | null } = {}) {
  const store = tmpStore();
  const agents: FakeAgent[] = [];
  const mgr = new SessionManager(
    store,
    (_s, emit) => {
      const a = new FakeAgent(emit);
      agents.push(a);
      return a;
    },
    { maxActive: opts.maxActive ?? 1, idleCloseMs: 60_000, deltaFlushMs: 5, canRun: opts.canRun ?? (() => null) },
  );
  return { store, mgr, agents };
}

test('manager: duplicate submit creates one turn and sends once', () => {
  const { store, mgr, agents } = manager();
  const s = store.createSession('New chat', null);
  const r1 = mgr.submit(s.id, '11111111-0000-4000-8000-000000000001', 'hello');
  const r2 = mgr.submit(s.id, '11111111-0000-4000-8000-000000000001', 'hello');
  assert.equal(r2.duplicate, true);
  assert.equal(r1.turnId, r2.turnId);
  assert.equal(agents.length, 1);
  assert.deepEqual(agents[0]!.sent, ['hello']);
  assert.equal(store.getSession(s.id)!.title, 'hello');
});

test('manager: max_active_sessions queues work and resumes it after the result', async () => {
  const { store, mgr, agents } = manager({ maxActive: 1 });
  const a = store.createSession('A', null);
  const b = store.createSession('B', null);
  mgr.submit(a.id, '22222222-0000-4000-8000-000000000001', 'a1');
  mgr.submit(b.id, '22222222-0000-4000-8000-000000000002', 'b1');
  assert.equal(agents.length, 1);
  agents[0]!.finish();
  assert.equal(agents.length, 2);
  assert.deepEqual(agents[1]!.sent, ['b1']);
  await new Promise((r) => setTimeout(r, 20));
  const types = store.eventsSince(0, { sessionId: a.id }).map((e) => e.type);
  assert.deepEqual(types, ['user_message', 'turn_started', 'assistant_delta', 'assistant_message', 'turn_result']);
  const delta = store.eventsSince(0, { sessionId: a.id }).find((e) => e.type === 'assistant_delta')!;
  assert.equal(JSON.parse(delta.payload).text, 'hello', 'deltas are coalesced before persisting');
  await mgr.shutdown();
});

test('manager: blocked auth fails the turn without starting an agent', () => {
  const { store, mgr, agents } = manager({ canRun: () => 'not_logged_in' });
  const s = store.createSession('A', null);
  const r = mgr.submit(s.id, '33333333-0000-4000-8000-000000000001', 'x');
  assert.equal(agents.length, 0);
  assert.equal(store.getTurn(r.turnId)!.state, 'error');
});

test('manager: agent closing mid-turn marks the turn interrupted (no automatic re-run)', async () => {
  const { store, mgr, agents } = manager();
  const s = store.createSession('A', null);
  const r = mgr.submit(s.id, '44444444-0000-4000-8000-000000000001', 'x');
  await agents[0]!.close('error');
  assert.equal(store.getTurn(r.turnId)!.state, 'interrupted');
  assert.equal(agents[0]!.sent.length, 1);
});

test('manager: recover() interrupts turns left running by a crash', () => {
  const { store, mgr } = manager();
  const s = store.createSession('A', null);
  const t = store.createTurn(s.id, '55555555-0000-4000-8000-000000000001', 'x').turn;
  store.setTurnState(t.id, 'running');
  mgr.recover();
  assert.equal(store.getTurn(t.id)!.state, 'interrupted');
  assert.ok(store.eventsSince(0).some((e) => e.type === 'turn_interrupted'));
});

test('store: HA calls left in flight by a crash become in_doubt exactly once', () => {
  const s = tmpStore();
  const a = s.createSession('A', null);
  s.startToolCall({ id: 'c1', session_id: a.id, turn_id: null, tool: 'ha_call_service', tier: 'C', args_hash: 'h', mutating: true });
  s.startToolCall({ id: 'c2', session_id: a.id, turn_id: null, tool: 'ha_get_state', tier: 'R', args_hash: 'h', mutating: false });
  s.endToolCall('c2', 'ok');
  const doubt = s.markInDoubt();
  assert.deepEqual(doubt.map((c) => c.id), ['c1']);
  assert.equal(s.markInDoubt().length, 0, 'never re-reported, never re-run');
});

test('store: approvals decide exactly once (replay-safe)', () => {
  const s = tmpStore();
  s.insertApproval({ id: 'a'.repeat(32), session_id: 's', turn_id: null, tool: 't', tier: 'C', args_hash: 'h', scope_key: 'k', expires_at: Date.now() + 1000 });
  assert.equal(s.decideApproval('a'.repeat(32), 'allowed', 'u', 'allow_once'), true);
  assert.equal(s.decideApproval('a'.repeat(32), 'allowed', 'u', 'allow_once'), false);
  assert.equal(s.decideApproval('a'.repeat(32), 'denied', 'u', 'deny'), false);
});
