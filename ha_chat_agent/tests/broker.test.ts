import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store } from '../server/src/store/db.ts';
import { HaMcpClient } from '../server/src/mcp/haClient.ts';
import { ApprovalBook, type ApprovalDecision } from '../server/src/policy/approvals.ts';
import { Broker } from '../server/src/broker/broker.ts';
import { ConfigFiles, Checkpoints, sha256 } from '../server/src/config/files.ts';
import type { ChatMode, PermissionMode } from '../server/src/policy/policy.ts';
import { startMockHaMcp, type MockState } from './mockHaMcp.ts';

let mock: Awaited<ReturnType<typeof startMockHaMcp>>;
let ha: HaMcpClient;

before(async () => {
  mock = await startMockHaMcp();
  ha = new HaMcpClient(mock.url, 'test');
  ha.start();
  for (let i = 0; i < 100 && ha.getStatus().state !== 'connected'; i++) await new Promise((r) => setTimeout(r, 20));
});
after(async () => {
  ha.stop();
  await mock.close();
});

type Rig = { broker: Broker; store: Store; approvals: ApprovalBook; events: Array<{ type: string; payload: any }>; cfg: string; state: MockState; setMode: (m: PermissionMode) => void; setChat: (m: ChatMode) => void; decision: { next: ApprovalDecision | 'none' } };

function rig(opts: { mode?: PermissionMode; maintenanceAllow?: string[]; chat?: ChatMode } = {}): Rig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hca-broker-'));
  const cfg = path.join(dir, 'config');
  fs.mkdirSync(path.join(cfg, 'packages'), { recursive: true });
  fs.mkdirSync(path.join(cfg, '.storage'), { recursive: true });
  fs.writeFileSync(path.join(cfg, 'configuration.yaml'), 'homeassistant:\n  name: Home\nautomation: !include automations.yaml\nmqtt:\n  password: hunter2\n');
  fs.writeFileSync(path.join(cfg, 'automations.yaml'), '[]\n');
  fs.writeFileSync(path.join(cfg, 'secrets.yaml'), 'wifi: topsecret\n');
  fs.writeFileSync(path.join(cfg, '.storage', 'auth'), '{}');
  fs.writeFileSync(path.join(dir, 'outside.yaml'), 'x: 1\n');
  fs.symlinkSync(path.join(dir, 'outside.yaml'), path.join(cfg, 'escape.yaml'));
  const store = new Store(path.join(dir, 'app.db'));
  store.db.prepare("INSERT INTO sessions(id, title, state, created_at, updated_at) VALUES ('sess-0001', 't', 'idle', 0, 0)").run();
  const approvals = new ApprovalBook(store, { ttlMs: 2_000 });
  const decision: { next: ApprovalDecision | 'none' } = { next: 'allow_once' };
  const events: Rig['events'] = [];
  approvals.on('requested', (r) => {
    events.push({ type: 'approval_request', payload: r });
    if (decision.next !== 'none') {
      const d = decision.next;
      setImmediate(() => approvals.decide(r.id, r.sessionId, d, 'user-1'));
    }
  });
  let mode: PermissionMode = opts.mode ?? 'confirm';
  let chat: ChatMode = opts.chat ?? 'ask';
  mock.state.calls.length = 0;
  mock.state.configValid = true;
  mock.state.configCheckFails = false;
  const broker = new Broker({
    store,
    ha,
    approvals,
    files: new ConfigFiles(cfg, ['packages/private/**']),
    checkpoints: new Checkpoints(path.join(dir, 'checkpoints')),
    mode: () => mode,
    chatMode: () => chat,
    maintenanceAllow: opts.maintenanceAllow ?? [],
    highRiskEntities: ['switch.heater'],
    record: (_s, _t, type, payload) => events.push({ type, payload }),
    currentTurn: () => 'turn-1',
  });
  return { broker, store, approvals, events, cfg, state: mock.state, setMode: (m) => (mode = m), setChat: (m) => (chat = m), decision };
}

const ctx = { sessionId: 'sess-0001', turnId: 'turn-1' };
const out = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join('\n');

test('mcp client: real tools/list from the 9.3.0 fixture, status connected', () => {
  assert.equal(ha.getStatus().state, 'connected');
  assert.equal(ha.getStatus().server?.version, '9.3.0');
  assert.equal(ha.listTools().length, 77);
});

test('broker: X tools are never exposed; read_only exposes only R tools', () => {
  const r = rig();
  const names = r.broker.exposedTools().map((t) => t.name);
  assert.ok(names.includes('ha_call_service'));
  assert.ok(names.includes('config_edit'));
  for (const x of ['ha_manage_app', 'ha_set_integration', 'ha_call_event', 'ha_bulk_control', 'ha_manage_hacs']) assert.ok(!names.includes(x), x);
  r.setMode('read_only');
  const ro = r.broker.exposedTools().map((t) => t.name);
  assert.ok(!ro.includes('ha_call_service'));
  assert.ok(!ro.includes('ha_restart'));
  assert.ok(ro.includes('ha_get_state'));
});

test('broker: unknown / blocked tool and bypass service are refused without reaching HA', async () => {
  const r = rig();
  assert.match(out(await r.broker.call(ctx, 'ha_manage_app', { slug: 'x' })), /Refused/);
  assert.match(out(await r.broker.call(ctx, 'ha_call_service', { domain: 'shell_command', service: 'x' })), /Refused/);
  assert.match(out(await r.broker.call(ctx, 'ha_call_service', { domain: 'light', service: 'turn_on', ws_command: 'config/auth/list' })), /Refused/);
  assert.match(out(await r.broker.call(ctx, 'not_a_tool', {})), /Refused/);
  assert.equal(r.state.calls.length, 0);
});

test('broker: read tools run without a card; output is truncated and redacted', async () => {
  const r = rig();
  const res = out(await r.broker.call(ctx, 'ha_search', { query: '客廳' }));
  assert.match(res, /light\.living_room/);
  assert.match(res, /truncated/);
  assert.ok(!r.events.some((e) => e.type === 'approval_request'));
  assert.ok(r.events.some((e) => e.type === 'tool_finished' && e.payload.ok));
});

test('broker: control needs a card; deny stops it; allow runs exactly the approved args', async () => {
  const r = rig();
  r.decision.next = 'deny';
  assert.match(out(await r.broker.call(ctx, 'ha_call_service', { domain: 'light', service: 'turn_off', entity_id: 'light.living_room' })), /user_denied/);
  assert.equal(r.state.calls.length, 0);
  r.decision.next = 'allow_once';
  await r.broker.call(ctx, 'ha_call_service', { domain: 'light', service: 'turn_off', entity_id: 'light.living_room' });
  assert.deepEqual(r.state.calls.map((c) => c.args.entity_id), ['light.living_room']);
});

test('broker: allow_session grant covers the same target only, never H', async () => {
  const r = rig();
  r.decision.next = 'allow_session';
  await r.broker.call(ctx, 'ha_call_service', { domain: 'light', service: 'turn_on', entity_id: 'light.a' });
  r.decision.next = 'none';
  const before = r.events.filter((e) => e.type === 'approval_request').length;
  await r.broker.call(ctx, 'ha_call_service', { domain: 'light', service: 'turn_on', entity_id: 'light.a' });
  assert.equal(r.events.filter((e) => e.type === 'approval_request').length, before, 'same target reused the grant');
  // Different target: a new card (which expires here → denied).
  const res = out(await r.broker.call(ctx, 'ha_call_service', { domain: 'light', service: 'turn_on', entity_id: 'light.b' }));
  assert.match(res, /approval_expired/);
  // High-risk: allow_session is downgraded to once.
  r.decision.next = 'allow_session';
  await r.broker.call(ctx, 'ha_call_service', { domain: 'lock', service: 'unlock', entity_id: 'lock.front' });
  r.decision.next = 'none';
  assert.match(out(await r.broker.call(ctx, 'ha_call_service', { domain: 'lock', service: 'unlock', entity_id: 'lock.front' })), /approval_expired/);
});

test('broker: maintenance whitelist auto-allows C, never H', async () => {
  const r = rig({ mode: 'maintenance', maintenanceAllow: ['light.turn_on', 'switch.turn_on'] });
  r.decision.next = 'none';
  await r.broker.call(ctx, 'ha_call_service', { domain: 'light', service: 'turn_on', entity_id: 'light.a' });
  assert.equal(r.state.calls.length, 1);
  assert.match(out(await r.broker.call(ctx, 'ha_call_service', { domain: 'switch', service: 'turn_on', entity_id: 'switch.heater' })), /approval_expired/);
});

test('files: secrets, .storage, symlink escape, traversal and sensitive_paths are refused', async () => {
  const r = rig();
  for (const p of ['secrets.yaml', '/config/secrets.yaml', '.storage/auth', '../outside.yaml', 'escape.yaml', 'packages/private/a.yaml', 'packages/../../outside.yaml']) {
    const res = out(await r.broker.call(ctx, 'config_read', { path: p }));
    assert.match(res, /^Error:/, p);
    assert.ok(!res.includes('topsecret'));
  }
  const list = out(await r.broker.call(ctx, 'config_list', { recursive: true }));
  assert.ok(!list.includes('secrets.yaml') && !list.includes('.storage') && !list.includes('escape.yaml'));
});

test('files: config_read masks inline credentials and returns sha256', async () => {
  const r = rig();
  const res = out(await r.broker.call(ctx, 'config_read', { path: 'configuration.yaml' }));
  assert.match(res, /sha256: [0-9a-f]{64}/);
  assert.ok(!res.includes('hunter2'));
  assert.match(res, /password: <redacted>/);
});

const autoYaml = "- id: '1'\n  alias: test\n  triggers: []\n  actions: []\n";

test('config_edit preview never writes and needs no card', async () => {
  const r = rig();
  const shaBefore = sha256(fs.readFileSync(path.join(r.cfg, 'automations.yaml')));
  const res = out(await r.broker.call(ctx, 'config_edit', { path: 'automations.yaml', mode: 'preview', content: autoYaml, expected_sha256: shaBefore, summary: 's' }));
  assert.match(res, /Preview only/);
  assert.match(res, /\+  alias: test/);
  assert.equal(sha256(fs.readFileSync(path.join(r.cfg, 'automations.yaml'))), shaBefore);
  assert.equal(r.state.calls.length, 0);
});

test('config_edit write_validate: writes, real check, NO reload, and blocks reload/restart for the rest of the turn', async () => {
  const r = rig();
  const sha = sha256(fs.readFileSync(path.join(r.cfg, 'automations.yaml')));
  const res = out(await r.broker.call(ctx, 'config_edit', { path: 'automations.yaml', mode: 'write_validate', content: autoYaml, expected_sha256: sha, summary: 's' }));
  assert.match(res, /config check passed\. Not reloaded/);
  assert.equal(fs.readFileSync(path.join(r.cfg, 'automations.yaml'), 'utf8'), autoYaml);
  assert.deepEqual(r.state.calls.map((c) => c.name), ['ha_get_system_health']);
  assert.match(out(await r.broker.call(ctx, 'ha_reload_core', { target: 'automation' })), /write_validate_turn_no_apply/);
  assert.match(out(await r.broker.call(ctx, 'ha_call_service', { domain: 'light', service: 'turn_on', entity_id: 'light.a' })), /write_validate_turn_no_apply/);
  assert.ok(!r.state.calls.some((c) => c.name === 'ha_reload_core' || c.name === 'ha_restart' || c.name === 'ha_call_service'));
  const summary = r.events.find((e) => e.type === 'change_summary')!.payload;
  assert.equal(summary.reloaded, null);
  assert.match(summary.checkpoint_id, /^[0-9TZ]+-[0-9a-f]{8}$/);
});

test('config_edit apply_reload: reloads only the given target after a valid check', async () => {
  const r = rig();
  const sha = sha256(fs.readFileSync(path.join(r.cfg, 'automations.yaml')));
  await r.broker.call(ctx, 'config_edit', { path: 'automations.yaml', mode: 'apply_reload', content: autoYaml, expected_sha256: sha, reload_target: 'automation', summary: 's' });
  assert.deepEqual(r.state.calls.map((c) => [c.name, c.args.target ?? null]), [['ha_get_system_health', null], ['ha_reload_core', 'automation']]);
});

test('config_edit: failed config check restores the file and never reloads', async () => {
  const r = rig();
  r.state.configValid = false;
  const orig = fs.readFileSync(path.join(r.cfg, 'automations.yaml'), 'utf8');
  const res = out(await r.broker.call(ctx, 'config_edit', { path: 'automations.yaml', mode: 'apply_reload', content: autoYaml, expected_sha256: sha256(orig), reload_target: 'automation', summary: 's' }));
  assert.match(res, /FAILED; the change was reverted/);
  assert.equal(fs.readFileSync(path.join(r.cfg, 'automations.yaml'), 'utf8'), orig);
  assert.ok(!r.state.calls.some((c) => c.name === 'ha_reload_core'));
});

test('config_edit: unknown check result (HA-MCP error) also reverts', async () => {
  const r = rig();
  r.state.configCheckFails = true;
  const orig = fs.readFileSync(path.join(r.cfg, 'automations.yaml'), 'utf8');
  const res = out(await r.broker.call(ctx, 'config_edit', { path: 'automations.yaml', mode: 'write_validate', content: autoYaml, expected_sha256: sha256(orig), summary: 's' }));
  assert.match(res, /could not be completed/);
  assert.equal(fs.readFileSync(path.join(r.cfg, 'automations.yaml'), 'utf8'), orig);
});

test('config_edit: YAML syntax errors are refused before any card; stale sha is refused', async () => {
  const r = rig();
  const orig = fs.readFileSync(path.join(r.cfg, 'automations.yaml'), 'utf8');
  assert.match(out(await r.broker.call(ctx, 'config_edit', { path: 'automations.yaml', mode: 'write_validate', content: 'a: [1,\n', expected_sha256: sha256(orig), summary: 's' })), /YAML syntax errors/);
  assert.match(out(await r.broker.call(ctx, 'config_edit', { path: 'automations.yaml', mode: 'write_validate', content: autoYaml, expected_sha256: 'deadbeef', summary: 's' })), /changed since you read it/);
  assert.ok(!r.events.some((e) => e.type === 'approval_request'));
});

test('config_edit: concurrent change during approval → conflict, nothing written', async () => {
  const r = rig();
  r.decision.next = 'none';
  const file = path.join(r.cfg, 'automations.yaml');
  const orig = fs.readFileSync(file, 'utf8');
  r.approvals.once('requested', (req) => {
    fs.writeFileSync(file, '# edited in the UI meanwhile\n[]\n');
    setImmediate(() => r.approvals.decide(req.id, req.sessionId, 'allow_once', 'u'));
  });
  const res = out(await r.broker.call(ctx, 'config_edit', { path: 'automations.yaml', mode: 'write_validate', content: autoYaml, expected_sha256: sha256(orig), summary: 's' }));
  assert.match(res, /changed by someone else/);
  assert.equal(fs.readFileSync(file, 'utf8'), '# edited in the UI meanwhile\n[]\n');
});

test('config_restore: restores from checkpoint; refuses when the file changed later', async () => {
  const r = rig();
  const file = path.join(r.cfg, 'automations.yaml');
  const orig = fs.readFileSync(file, 'utf8');
  await r.broker.call(ctx, 'config_edit', { path: 'automations.yaml', mode: 'write_validate', content: autoYaml, expected_sha256: sha256(orig), summary: 's' });
  const cp = r.store.listCheckpoints(1)[0]!;
  r.broker.endTurn('turn-1');
  await r.broker.call(ctx, 'config_restore', { checkpoint_id: cp.id, path: 'automations.yaml', mode: 'write_validate' });
  assert.equal(fs.readFileSync(file, 'utf8'), orig);
  // Now edit again and change it behind our back: restoring the old checkpoint must refuse.
  await r.broker.call(ctx, 'config_edit', { path: 'automations.yaml', mode: 'write_validate', content: autoYaml, expected_sha256: sha256(orig), summary: 's' });
  const cp2 = r.store.listCheckpoints(1)[0]!;
  fs.writeFileSync(file, '# manual\n');
  assert.match(out(await r.broker.call(ctx, 'config_restore', { checkpoint_id: cp2.id, path: 'automations.yaml', mode: 'write_validate' })), /changed after that checkpoint/);
});

test('restart guard: needs a valid config check within 5 minutes', async () => {
  const r = rig();
  assert.match(out(await r.broker.call(ctx, 'ha_restart', { confirm: true })), /restart_requires_valid_config_check/);
  await r.broker.runConfigCheck();
  await r.broker.call(ctx, 'ha_restart', { confirm: true });
  assert.ok(r.state.calls.some((c) => c.name === 'ha_restart'));
  assert.match(out(await r.broker.call(ctx, 'ha_restart', { confirm: true, safe_mode: true })), /blocked/);
});

test('schema change of a tool forces a card even for a granted scope; accept resets the baseline', async () => {
  const r = rig();
  r.broker.toolMatrix(); // records baselines
  r.store.setKv('schema:ha_call_service', 'old-hash');
  assert.ok(r.broker.toolMatrix().find((t) => t.name === 'ha_call_service')!.changed);
  assert.equal(r.broker.acceptSchemas(), 1);
  assert.ok(!r.broker.toolMatrix().find((t) => t.name === 'ha_call_service')!.changed);
});

test('broker MCP endpoint: loopback + per-session token; Codex-style client lists tools', async () => {
  const r = rig();
  await r.broker.listen();
  const url = r.broker.urlFor('sess-0001');
  const client = new Client({ name: 'codex-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  const tools = await client.listTools();
  assert.ok(tools.tools.some((t) => t.name === 'config_read'));
  const res = await client.callTool({ name: 'ha_status', arguments: {} });
  assert.match(JSON.stringify(res), /permission_mode/);
  await client.close();
  const bad = await fetch(url.replace(/[0-9a-f]{48}/, 'f'.repeat(48)), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(bad.status, 404);
  r.broker.close();
});

test('chat mode 自動: control and config writes run without a card; high-risk still asks', async () => {
  const r = rig({ chat: 'auto' });
  r.decision.next = 'none';
  await r.broker.call(ctx, 'ha_call_service', { domain: 'light', service: 'turn_on', entity_id: 'light.a' });
  assert.equal(r.state.calls.length, 1);
  const sha = sha256(fs.readFileSync(path.join(r.cfg, 'automations.yaml')));
  const res = out(await r.broker.call(ctx, 'config_edit', { path: 'automations.yaml', mode: 'write_validate', content: autoYaml, expected_sha256: sha, summary: 's' }));
  assert.match(res, /config check passed/);
  assert.ok(!r.events.some((e) => e.type === 'approval_request'));
  r.broker.endTurn('turn-1'); // a write & check turn blocks anything that applies; next turn
  assert.match(out(await r.broker.call(ctx, 'ha_call_service', { domain: 'lock', service: 'unlock', entity_id: 'lock.front' })), /approval_expired/);
});

test('chat mode 略過: everything runs without a card, blocked tools stay blocked, safety checks stay', async () => {
  const r = rig({ chat: 'bypass' });
  r.decision.next = 'none';
  await r.broker.call(ctx, 'ha_call_service', { domain: 'lock', service: 'unlock', entity_id: 'lock.front' });
  assert.ok(r.state.calls.some((c) => c.args.entity_id === 'lock.front'));
  assert.match(out(await r.broker.call(ctx, 'ha_manage_app', { slug: 'x' })), /Refused/);
  assert.match(out(await r.broker.call(ctx, 'ha_restart', { confirm: true })), /restart_requires_valid_config_check/);
  r.state.configValid = false;
  const orig = fs.readFileSync(path.join(r.cfg, 'automations.yaml'), 'utf8');
  assert.match(out(await r.broker.call(ctx, 'config_edit', { path: 'automations.yaml', mode: 'apply_reload', reload_target: 'automation', content: autoYaml, expected_sha256: sha256(orig), summary: 's' })), /reverted/);
  assert.equal(fs.readFileSync(path.join(r.cfg, 'automations.yaml'), 'utf8'), orig);
  assert.ok(!r.events.some((e) => e.type === 'approval_request'));
});

test('chat mode 規劃: reads and previews work, every change is refused', async () => {
  const r = rig({ chat: 'plan' });
  assert.match(out(await r.broker.call(ctx, 'ha_get_state', { entity_id: 'light.a' })), /light\.a/);
  const sha = sha256(fs.readFileSync(path.join(r.cfg, 'automations.yaml')));
  assert.match(out(await r.broker.call(ctx, 'config_edit', { path: 'automations.yaml', mode: 'preview', content: autoYaml, expected_sha256: sha, summary: 's' })), /Preview only/);
  assert.match(out(await r.broker.call(ctx, 'config_edit', { path: 'automations.yaml', mode: 'write_validate', content: autoYaml, expected_sha256: sha, summary: 's' })), /plan mode/);
  assert.match(out(await r.broker.call(ctx, 'ha_call_service', { domain: 'light', service: 'turn_on', entity_id: 'light.a' })), /plan mode/);
  assert.equal(r.state.calls.filter((c) => c.name !== 'ha_get_state').length, 0);
});

test('switching a waiting chat to 自動 approves its pending card; H stays pending under 自動', async () => {
  const r = rig({ chat: 'ask' });
  r.decision.next = 'none';
  r.approvals.once('requested', () =>
    setImmediate(() => {
      r.setChat('auto');
      assert.equal(r.broker.onChatModeChanged('sess-0001', 'auto'), 1);
    }),
  );
  await r.broker.call(ctx, 'ha_call_service', { domain: 'light', service: 'turn_off', entity_id: 'light.a' });
  assert.equal(r.state.calls.length, 1);
  r.setChat('ask');
  r.approvals.once('requested', () => setImmediate(() => assert.equal(r.broker.onChatModeChanged('sess-0001', 'auto'), 0)));
  assert.match(out(await r.broker.call(ctx, 'ha_call_service', { domain: 'lock', service: 'unlock', entity_id: 'lock.front' })), /approval_expired/);
});
