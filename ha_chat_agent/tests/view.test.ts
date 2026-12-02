import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyEvent, buildView, emptyView } from '../web/src/view.ts';

const ev = (seq: number, type: string, payload: object = {}, turn_id: string | null = 't1') => ({ seq, session_id: 's', turn_id, type, payload, ts: 0 });

test('view: streaming deltas become the final message; replay is a no-op', () => {
  const events = [
    ev(1, 'user_message', { text: 'hi' }),
    ev(2, 'turn_started'),
    ev(3, 'assistant_delta', { text: 'Hel' }),
    ev(4, 'assistant_delta', { text: 'lo' }),
    ev(5, 'assistant_message', { text: 'Hello', model: 'claude-x' }),
    ev(6, 'turn_result', { subtype: 'success', is_error: false, duration_ms: 900 }),
  ];
  const v = buildView(events);
  assert.equal(v.turns.length, 1);
  assert.deepEqual(v.turns[0]!.parts, [{ text: 'Hello', streaming: false }]);
  assert.equal(v.turns[0]!.state, 'done');
  assert.equal(v.model, 'claude-x');
  const replayed = events.reduce(applyEvent, v);
  assert.deepEqual(replayed, v, 'already-seen seqs change nothing');
});

test('view: interrupt and error states', () => {
  let v = emptyView();
  v = applyEvent(v, ev(1, 'user_message', { text: 'x' }));
  v = applyEvent(v, ev(2, 'assistant_delta', { text: 'par' }));
  v = applyEvent(v, ev(3, 'turn_interrupted', { reason: 'backend_restart' }));
  assert.equal(v.turns[0]!.state, 'interrupted');
  assert.equal(v.turns[0]!.parts[0]!.streaming, false);
  v = applyEvent(v, ev(4, 'user_message', { text: 'y' }, 't2'));
  v = applyEvent(v, ev(5, 'turn_error', { category: 'auth', message: 'not_logged_in' }, 't2'));
  assert.equal(v.turns[1]!.state, 'error');
  assert.equal(v.turns[1]!.error?.category, 'auth');
});
