import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppServer } from '../server/src/engine/appServer.ts';
import { CodexEngine } from '../server/src/engine/codexEngine.ts';
import { CodexSession } from '../server/src/agent/codexSession.ts';
import { parseOptions } from '../server/src/shared/options.ts';
import type { AgentEvent } from '../server/src/agent/events.ts';

// A fake `codex app-server`: a tiny Node script speaking the same JSONL JSON-RPC.
// It also asks for one command approval, to prove the engine refuses it.
const FAKE = `
const rl = require('readline').createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let approvalAnswer = null;
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ id: m.id, result: { userAgent: 'fake' } });
  if (m.method === 'initialized') return;
  if (m.method === 'account/read') return send({ id: m.id, result: { account: { type: 'chatgpt', email: 'me@example.com', planType: 'plus', workspaceName: null }, userId: 'u', requiresOpenaiAuth: true } });
  if (m.method === 'thread/start') return send({ id: m.id, result: { thread: { id: 'thr_1' }, model: 'gpt-test', cwd: m.params.cwd } });
  if (m.method === 'turn/start') {
    send({ id: m.id, result: { turn: { id: 'turn_1', status: 'inProgress', items: [] } } });
    send({ id: 900, method: 'item/commandExecution/requestApproval', params: { threadId: 'thr_1', turnId: 'turn_1', command: ['cat', '/homeassistant/secrets.yaml'] } });
    return;
  }
  if (m.id === 900) {
    approvalAnswer = m.result;
    send({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'i1', delta: 'Hel' } });
    send({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'i1', delta: 'lo ' + approvalAnswer.decision } });
    send({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: { type: 'agentMessage', id: 'i1', text: 'Hello ' + approvalAnswer.decision } } });
    send({ method: 'thread/tokenUsage/updated', params: { threadId: 'thr_1', turnId: 'turn_1', tokenUsage: { total: { totalTokens: 12 }, last: { totalTokens: 12, inputTokens: 10, outputTokens: 2 } } } });
    send({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', error: null } } });
  }
});
`;

test('codex engine: handshake, thread, streaming, approvals refused, usage', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hca-codex-'));
  const script = path.join(dir, 'fake.cjs');
  fs.writeFileSync(script, FAKE);
  const wrapper = path.join(dir, 'codex');
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });

  const server = new AppServer({ bin: wrapper, env: { PATH: process.env.PATH ?? '' }, cwd: dir, version: 'test' });
  const engine = new CodexEngine(server, parseOptions({ auth_mode: 'chatgpt' }), 'prompt', 'fake');
  const acct = await engine.refreshAccount();
  assert.equal(acct.loggedIn, true);
  assert.equal(acct.authMethod, 'chatgpt');
  assert.equal(acct.mismatch, false);
  assert.equal(acct.fields.email, 'me@example.com');

  const events: AgentEvent[] = [];
  const done = new Promise<void>((resolve) => {
    const s = new CodexSession(engine, { sessionId: 'sess-0001', threadId: null, model: undefined }, (e) => {
      events.push(e);
      if (e.type === 'turn_result' || e.type === 'closed') resolve();
    });
    s.start();
    s.send({ text: 'hi' });
  });
  await done;
  server.stop();

  const types = events.map((e) => e.type);
  assert.deepEqual(types, ['system_init', 'tool_denied', 'assistant_delta', 'assistant_delta', 'assistant_message', 'turn_result']);
  const denied = events.find((e) => e.type === 'tool_denied') as Extract<AgentEvent, { type: 'tool_denied' }>;
  assert.equal(denied.payload.kind, 'command');
  const msg = events.find((e) => e.type === 'assistant_message') as Extract<AgentEvent, { type: 'assistant_message' }>;
  assert.equal(msg.payload.text, 'Hello decline', 'the engine answered the approval with decline');
  const result = events.find((e) => e.type === 'turn_result') as Extract<AgentEvent, { type: 'turn_result' }>;
  assert.equal(result.payload.is_error, false);
  assert.equal((result.payload.usage as { totalTokens: number }).totalTokens, 12);
});

test('codex engine: logged in with the other billing path is flagged, never used silently', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hca-codex-'));
  const script = path.join(dir, 'fake.cjs');
  fs.writeFileSync(script, FAKE);
  const wrapper = path.join(dir, 'codex');
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });
  const server = new AppServer({ bin: wrapper, env: { PATH: process.env.PATH ?? '' }, cwd: dir, version: 'test' });
  const engine = new CodexEngine(server, parseOptions({ auth_mode: 'api_key', openai_api_key: 'sk-proj-xxxxxxxxxxxxxxxx' }), 'p', 'fake');
  const acct = await engine.refreshAccount();
  server.stop();
  assert.equal(acct.mismatch, true);
});

// One-shot (chat titles): ephemeral thread, our base instructions, no MCP, low effort; unsupported effort is retried without it.
const FAKE_ONESHOT = `
const rl = require('readline').createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const fs = require('fs');
const log = (x) => fs.appendFileSync(process.env.ONESHOT_LOG, JSON.stringify(x) + '\\n');
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({ id: m.id, result: { userAgent: 'fake' } });
  if (m.method === 'initialized') return;
  log({ method: m.method, params: m.params });
  if (m.method === 'thread/start') return send({ id: m.id, result: { thread: { id: 'thr_t' }, model: 'gpt-test' } });
  if (m.method === 'thread/unsubscribe') return send({ id: m.id, result: {} });
  if (m.method === 'turn/start') {
    if (m.params.effort) return send({ id: m.id, error: { code: -32600, message: 'unsupported effort' } });
    send({ id: m.id, result: { turn: { id: 't1', status: 'inProgress', items: [] } } });
    send({ method: 'item/completed', params: { threadId: 'thr_t', turnId: 't1', item: { type: 'agentMessage', id: 'a', text: '標題：「客廳燈晚上自動開。」\\n多餘說明' } } });
    send({ method: 'turn/completed', params: { threadId: 'thr_t', turn: { id: 't1', status: 'completed', error: null } } });
  }
});
`;

test('codex engine: one-shot title on an ephemeral, tool-less thread', async () => {
  const { cleanTitle, TITLE_INSTRUCTIONS } = await import('../server/src/agent/autoTitle.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hca-oneshot-'));
  const script = path.join(dir, 'fake.cjs');
  fs.writeFileSync(script, FAKE_ONESHOT);
  const logFile = path.join(dir, 'log.jsonl');
  const wrapper = path.join(dir, 'codex');
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });
  const server = new AppServer({ bin: wrapper, env: { PATH: process.env.PATH ?? '', ONESHOT_LOG: logFile }, cwd: dir, version: 'test' });
  const engine = new CodexEngine(server, parseOptions({ auth_mode: 'chatgpt' }), 'prompt', 'fake');
  engine.brokerUrl = () => 'http://127.0.0.1:1/should-not-be-used';
  const raw = await engine.oneShot('hi', { instructions: TITLE_INSTRUCTIONS, cwd: dir, model: 'gpt-x', effort: 'low', timeoutMs: 5000 });
  assert.equal(cleanTitle(raw), '客廳燈晚上自動開');
  await new Promise((r) => setTimeout(r, 100));
  const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const start = calls.find((c) => c.method === 'thread/start').params;
  assert.equal(start.ephemeral, true);
  assert.equal(start.baseInstructions, TITLE_INSTRUCTIONS);
  assert.equal(start.model, 'gpt-x');
  assert.equal(start.developerInstructions, undefined);
  assert.ok(!Object.keys(start.config).some((k) => k.startsWith('mcp_servers')), 'no MCP server on the title thread');
  assert.equal(start.config['features.shell_tool'], false);
  const turns = calls.filter((c) => c.method === 'turn/start');
  assert.equal(turns.length, 2);
  assert.equal(turns[0].params.effort, 'low');
  assert.equal(turns[1].params.effort, undefined);
  assert.ok(calls.some((c) => c.method === 'thread/unsubscribe'));
  server.stop();
});
