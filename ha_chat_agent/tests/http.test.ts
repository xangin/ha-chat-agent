import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import WebSocket from 'ws';
import { Store } from '../server/src/store/db.ts';
import { SessionManager } from '../server/src/agent/sessionManager.ts';
import { createApp, pushOf, type AuthApi } from '../server/src/http/server.ts';
import { Csrf } from '../server/src/http/security.ts';

const KEY = Buffer.alloc(32, 7);
const csrf = new Csrf(KEY);
const webDist = fs.mkdtempSync(path.join(os.tmpdir(), 'hca-web-'));
fs.mkdirSync(path.join(webDist, 'assets'));
fs.writeFileSync(path.join(webDist, 'index.html'), '<head><!--HCA_BASE--><meta name="hca-csrf" content="__HCA_CSRF__"></head>');
fs.writeFileSync(path.join(webDist, 'assets', 'a.js'), 'console.log(1)');
fs.writeFileSync(path.join(path.dirname(webDist), 'hca-outside.txt'), 'SECRET');

const auth: AuthApi = {
  view: () => ({ mode: 'subscription', status: { ok: true, loggedIn: true, authMethod: 'claude.ai', fields: {}, checkedAt: '' } }),
  refresh: async () => auth.view(),
  loginStart: async () => ({ login_id: 'x', url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234' }),
  loginCancel: async () => undefined,
  logout: async () => true,
};

function makeServer(opts: { trusted?: string[]; allowed?: string[] } = {}) {
  const store = new Store(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hca-http-')), 'app.db'));
  const sessions = new SessionManager(
    store,
    () => ({ sdkSessionId: null, start() {}, send() {}, async interrupt() {}, async close() {} }),
    { maxActive: 1, idleCloseMs: 60_000, deltaFlushMs: 5, canRun: () => null },
  );
  const server = createApp({
    store,
    sessions,
    auth,
    models: { list: async () => ({ models: [], source: 'test' }) },
    access: {
      trustedPeers: new Set(opts.trusted ?? ['127.0.0.1']),
      allowedUsers: opts.allowed ?? [],
      ownerFor: (c) => store.setKvIfAbsent('owner_user_id', c),
    },
    csrfKey: KEY,
    webDist,
    info: () => ({ version: 'test' }),
    newSessionDefaults: () => ({ model: store.getKv('default_model') || null, effort: store.getKv('default_effort') || null }),
    setDefaults: (d) => {
      if (d.model !== undefined) store.setKv('default_model', d.model ?? '');
      if (d.effort !== undefined) store.setKv('default_effort', d.effort ?? '');
    },
  });
  return { server, store };
}

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

let main: { server: http.Server; store: Store };
let base: string;
const OWNER = 'owner0001';

before(async () => {
  main = makeServer();
  base = await listen(main.server);
});
after(() => main.server.close());

function req(p: string, init: { method?: string; user?: string | null; body?: unknown; csrf?: string | null; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  const user = init.user === undefined ? OWNER : init.user;
  if (user) headers['x-remote-user-id'] = user;
  if (init.method && init.method !== 'GET') {
    headers['content-type'] = 'application/json';
    const tok = init.csrf === undefined ? csrf.tokenFor(user ?? '') : init.csrf;
    if (tok) headers['x-hca-csrf'] = tok;
  }
  return fetch(`http://${base}${p}`, { method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
}

test('ingress: missing user header is rejected', async () => {
  assert.equal((await req('/api/state', { user: null })).status, 401);
});

test('ingress: first user becomes owner (TOFU); other users are rejected', async () => {
  assert.equal((await req('/api/state')).status, 200);
  assert.equal((await req('/api/state', { user: 'intruder01' })).status, 403);
});

test('ingress: requests not from the Supervisor proxy are rejected', async () => {
  const s = makeServer({ trusted: ['172.30.32.2'] });
  const b = await listen(s.server);
  const r = await fetch(`http://${b}/api/state`, { headers: { 'x-remote-user-id': OWNER } });
  assert.equal(r.status, 403);
  s.server.close();
});

test('ingress: allowed_users list is enforced by id or username', async () => {
  const s = makeServer({ allowed: ['alice'] });
  const b = await listen(s.server);
  const ok = await fetch(`http://${b}/api/state`, { headers: { 'x-remote-user-id': 'u123', 'x-remote-user-name': 'alice' } });
  const no = await fetch(`http://${b}/api/state`, { headers: { 'x-remote-user-id': 'u999', 'x-remote-user-name': 'bob' } });
  assert.equal(ok.status, 200);
  assert.equal(no.status, 403);
  s.server.close();
});

test('csrf: mutations need the per-user token and same-origin', async () => {
  assert.equal((await req('/api/sessions', { method: 'POST', body: {}, csrf: null })).status, 403);
  assert.equal((await req('/api/sessions', { method: 'POST', body: {}, csrf: 'wrong' })).status, 403);
  assert.equal((await req('/api/sessions', { method: 'POST', body: {}, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await req('/api/sessions', { method: 'POST', body: {} })).status, 201);
});

test('messages: client_msg_id makes double-send idempotent', async () => {
  const { session } = await (await req('/api/sessions', { method: 'POST', body: {} })).json() as any;
  const body = { client_msg_id: '99999999-0000-4000-8000-000000000001', text: 'turn off the light' };
  const r1 = await req(`/api/sessions/${session.id}/messages`, { method: 'POST', body });
  const r2 = await req(`/api/sessions/${session.id}/messages`, { method: 'POST', body });
  assert.equal(r1.status, 202);
  assert.equal(r2.status, 200);
  assert.equal(((await r1.json()) as any).turn_id, ((await r2.json()) as any).turn_id);
  const { events } = await (await req(`/api/sessions/${session.id}/events`)).json() as any;
  assert.equal(events.filter((e: { type: string }) => e.type === 'user_message').length, 1);
});

test('input validation: bad ids and oversized bodies are rejected', async () => {
  assert.equal((await req('/api/sessions/..%2f..%2fetc')).status, 400);
  const big = 'x'.repeat(600 * 1024);
  assert.equal((await req('/api/sessions', { method: 'POST', body: { title: big } })).status, 413);
});

test('static: index gets CSRF + base href; traversal is blocked; CSP is set', async () => {
  const r = await req('/', { headers: { 'x-ingress-path': '/api/hassio_ingress/abc123' } });
  const html = await r.text();
  assert.match(html, /<base href="\/api\/hassio_ingress\/abc123\/">/);
  assert.ok(html.includes(csrf.tokenFor(OWNER)));
  assert.match(r.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  const evil = await req('/', { headers: { 'x-ingress-path': '/x"><script>alert(1)</script>' } });
  assert.doesNotMatch(await evil.text(), /<script>/);
  assert.equal((await req('/assets/a.js')).status, 200);
  for (const p of ['/assets/../../hca-outside.txt', '/assets/%2e%2e/%2e%2e/hca-outside.txt', '/../hca-outside.txt']) {
    const t = await req(p);
    assert.notEqual(t.status, 200, p);
    assert.doesNotMatch(await t.text(), /SECRET/, p);
  }
});

test('websocket: needs a one-time ticket; replays events after last_seq', async () => {
  const noTicket = new WebSocket(`ws://${base}/api/ws`, { headers: { 'x-remote-user-id': OWNER } });
  await new Promise<void>((resolve) => noTicket.on('error', () => resolve()).on('unexpected-response', () => resolve()));

  const { session } = await (await req('/api/sessions', { method: 'POST', body: {} })).json() as any;
  await req(`/api/sessions/${session.id}/messages`, { method: 'POST', body: { client_msg_id: '88888888-0000-4000-8000-000000000001', text: 'hi' } });

  const { ticket } = await (await req('/api/ws-ticket', { method: 'POST' })).json() as any;
  const ws = new WebSocket(`ws://${base}/api/ws?ticket=${ticket}`, { headers: { 'x-remote-user-id': OWNER } });
  const got: Array<{ type: string; event?: { session_id: string; type: string } }> = [];
  await new Promise<void>((resolve, reject) => {
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', last_seq: 0 })));
    ws.on('message', (d) => {
      const m = JSON.parse(String(d));
      got.push(m);
      if (m.type === 'ready') resolve();
    });
    ws.on('error', reject);
  });
  ws.close();
  assert.ok(got.some((m) => m.event?.session_id === session.id && m.event?.type === 'user_message'));

  const reuse = new WebSocket(`ws://${base}/api/ws?ticket=${ticket}`, { headers: { 'x-remote-user-id': OWNER } });
  const status = await new Promise<number>((resolve) => {
    reuse.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    reuse.on('open', () => resolve(101));
  });
  assert.equal(status, 403, 'tickets are single-use');
});

test('settings: the default model/effort chosen in the UI applies to every new chat, not existing ones', async () => {
  const before = (await (await req('/api/sessions', { method: 'POST', body: {} })).json()) as any;
  assert.equal(before.session.model, null);
  assert.equal((await req('/api/settings', { method: 'PUT', body: { default_model: 'gpt-x', default_effort: 'high' } })).status, 200);
  assert.equal((await req('/api/settings', { method: 'PUT', body: { default_effort: 'turbo' } })).status, 400);
  const after = (await (await req('/api/sessions', { method: 'POST', body: {} })).json()) as any;
  assert.equal(after.session.model, 'gpt-x');
  assert.equal(after.session.effort, 'high');
  const old = (await (await req(`/api/sessions/${before.session.id}`)).json()) as any;
  assert.equal(old.session.model, null, 'existing chats keep their own setting');
  await req('/api/settings', { method: 'PUT', body: { default_model: null, default_effort: null } });
});

test('presence: a chat counts as watched only while a client reports it open; closing the socket ends it', async () => {
  const push = pushOf(main.server);
  const changes: Array<[string, boolean]> = [];
  push.onPresence((id, watched) => changes.push([id, watched]));
  const { session } = await (await req('/api/sessions', { method: 'POST', body: {} })).json() as any;
  const { ticket } = await (await req('/api/ws-ticket', { method: 'POST' })).json() as any;
  const ws = new WebSocket(`ws://${base}/api/ws?ticket=${ticket}`, { headers: { 'x-remote-user-id': OWNER } });
  await new Promise<void>((r) => ws.on('open', () => r()));
  const settle = () => new Promise((r) => setTimeout(r, 50));
  assert.equal(push.isViewed(session.id), false);
  ws.send(JSON.stringify({ type: 'presence', session_id: session.id }));
  await settle();
  assert.equal(push.isViewed(session.id), true);
  ws.send(JSON.stringify({ type: 'presence', session_id: 'not-a-real-session-id' }));
  await settle();
  assert.equal(push.isViewed(session.id), false, 'unknown ids are ignored and clear presence');
  ws.send(JSON.stringify({ type: 'presence', session_id: session.id }));
  await settle();
  ws.send(JSON.stringify({ type: 'presence', session_id: null })); // page hidden
  await settle();
  assert.equal(push.isViewed(session.id), false);
  ws.send(JSON.stringify({ type: 'presence', session_id: session.id }));
  await settle();
  ws.close();
  await settle();
  assert.equal(push.isViewed(session.id), false, 'closed socket = away');
  assert.deepEqual(changes.filter(([id]) => id === session.id).map(([, w]) => w), [true, false, true, false, true, false]);
});
