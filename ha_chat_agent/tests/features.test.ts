import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { Store } from '../server/src/store/db.ts';
import { classify, decide } from '../server/src/policy/policy.ts';
import { parseConfigCheck } from '../server/src/broker/configCheck.ts';
import { discoveryConfigs, recordTurnUsage, statePayload, thresholdCrossings, todayUsage } from '../server/src/usage/usage.ts';
import { Uploads } from '../server/src/media/uploads.ts';
import { sniff, pickTimes } from '../server/src/media/media.ts';
import { Shortcuts, renderTemplate } from '../server/src/shortcuts/shortcuts.ts';
import { applyEdits, checkYaml, maskInlineSecrets } from '../server/src/config/files.ts';
import { LOCKDOWN } from '../server/src/engine/codexEngine.ts';
import { validateMcpUrl } from '../server/src/mcp/haClient.ts';

const tmpStore = () => new Store(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hca-f-')), 'app.db'));

test('policy: ha_call_service tiers by domain and target; tool annotations ignored', () => {
  assert.equal(classify('ha_call_service', { domain: 'light', service: 'turn_off', entity_id: 'light.a' }).tier, 'C');
  assert.equal(classify('ha_call_service', { domain: 'light', service: 'turn_off', entity_id: 'lock.front' }).tier, 'H');
  assert.equal(classify('ha_call_service', { domain: 'cover', service: 'open_cover', entity_id: 'cover.garage' }).tier, 'H');
  assert.equal(classify('ha_call_service', { domain: 'script', service: 'turn_on', entity_id: 'script.x' }).tier, 'H');
  assert.equal(classify('ha_call_service', { domain: 'light', service: 'turn_on', data: { area_id: 'kitchen' } }).tier, 'H');
  assert.equal(classify('ha_call_service', { domain: 'homeassistant', service: 'restart' }).tier, 'X');
  assert.equal(classify('ha_call_service', { domain: 'automation', service: 'reload' }).tier, 'X');
  assert.equal(classify('ha_call_service', { domain: 'light', service: 'turn_on', entity_id: 'all' }).tier, 'X');
  assert.equal(classify('ha_call_service', { domain: 'weird_custom', service: 'go' }).tier, 'X');
  assert.equal(classify('ha_config_set_automation', { config: {}, python_transform: 'x' }).tier, 'X');
  assert.equal(classify('ha_config_set_automation', { config: {}, run_actions: true }).tier, 'H');
  assert.equal(classify('ha_manage_backup', { scope: 'snapshot', action: 'restore' }).tier, 'X');
  assert.equal(classify('ha_manage_backup', { scope: 'edits', action: 'list' }).tier, 'R');
  assert.equal(classify('ha_config_get_dashboard', { url_path: 'x', include_screenshot: true }).args.include_screenshot, false);
  assert.equal(decide(classify('ha_get_state', {}), 'read_only').action, 'allow');
  assert.equal(decide(classify('ha_call_service', { domain: 'light', service: 'turn_on', entity_id: 'light.a' }), 'read_only').action, 'deny');
  const light = classify('ha_call_service', { domain: 'light', service: 'turn_on', entity_id: 'light.a' });
  const lock = classify('ha_call_service', { domain: 'lock', service: 'unlock', entity_id: 'lock.a' });
  assert.equal(decide(light, 'confirm', { chatMode: 'auto' }).action, 'allow');
  assert.equal(decide(lock, 'confirm', { chatMode: 'auto' }).action, 'ask');
  assert.equal(decide(lock, 'confirm', { chatMode: 'bypass' }).action, 'allow');
  assert.equal(decide(light, 'confirm', { chatMode: 'plan' }).action, 'deny');
  assert.equal(decide(light, 'read_only', { chatMode: 'bypass' }).action, 'deny', 'admin read_only is a ceiling');
  assert.equal(decide(classify('ha_manage_app', {}), 'confirm', { chatMode: 'bypass' }).action, 'deny');
});

test('config check parser: valid/invalid/unknown', () => {
  assert.equal(parseConfigCheck(JSON.stringify({ config_check: { result: 'valid', errors: null } }))!.result, 'valid');
  const bad = parseConfigCheck('prefix {"data":{"config_check":{"result":"invalid","errors":"Invalid config for [automation]"}}}')!;
  assert.equal(bad.result, 'invalid');
  assert.match(bad.errors[0]!, /automation/);
  assert.equal(parseConfigCheck('no json here'), null);
  assert.equal(parseConfigCheck('{"ok":true}'), null);
});

test('usage: per-turn dedupe, today totals, MQTT state never invents values', () => {
  const s = tmpStore();
  assert.ok(recordTurnUsage(s, 't1', 'gpt-x', { inputTokens: 100, cachedInputTokens: 40, outputTokens: 10, reasoningOutputTokens: 5 }));
  assert.ok(!recordTurnUsage(s, 't1', 'gpt-x', { inputTokens: 100, outputTokens: 10 }), 'replayed turn is not counted twice');
  recordTurnUsage(s, 't2', 'gpt-y', { inputTokens: 1, outputTokens: 1 });
  const today = todayUsage(s);
  assert.deepEqual([today.input, today.cached, today.output, today.turns], [101, 40, 16, 2]);
  const unknown = statePayload({ loggedIn: null, task: 'idle', model: null, mcp: 'disabled', rateLimits: null, rateLimitsAt: null, today });
  assert.equal(unknown.primary, null);
  assert.equal(unknown.logged_in, null);
  assert.equal(unknown.rate_limit_reached, null);
  const known = statePayload({ loggedIn: true, task: 'running', model: 'gpt-x', mcp: 'connected', rateLimits: { primary: { usedPercent: 12.34, windowDurationMins: 300, resetsAt: 1796055284 }, secondary: null, planType: 'plus' }, rateLimitsAt: 1, today });
  assert.deepEqual(known.primary, { used_percent: 12.3, resets_at: new Date(1796055284000).toISOString(), window_minutes: 300 });
  assert.equal(known.secondary, null);
});

test('mqtt discovery: stable unique ids, one device, availability, window labels from real durations', () => {
  const cfgs = discoveryConfigs('ha_chat_agent', '0.3.0', { primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: 1 }, secondary: { usedPercent: 1, windowDurationMins: 10080, resetsAt: 1 } });
  const ids = cfgs.map((c) => c.payload.unique_id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(cfgs.every((c) => (c.payload.device as { identifiers: string[] }).identifiers[0] === 'ha_chat_agent'));
  assert.ok(cfgs.every((c) => (c.payload.availability as Array<{ topic: string }>)[0]!.topic === 'ha_chat_agent/status'));
  const p = cfgs.find((c) => c.payload.unique_id === 'ha_chat_agent_primary_used')!;
  assert.match(String(p.payload.name), /5 小時/);
  assert.match(String(cfgs.find((c) => c.payload.unique_id === 'ha_chat_agent_secondary_used')!.payload.name), /每週/);
  assert.equal((p.payload.availability as unknown[]).length, 2, 'unknown percent → unavailable');
  assert.ok(cfgs.some((c) => c.topic === 'homeassistant/binary_sensor/ha_chat_agent/logged_in/config'));
});

test('threshold notifications: once per window reset, unknown data never notifies', () => {
  const sent = new Set<string>();
  const rl = { primary: { usedPercent: 91, windowDurationMins: 300, resetsAt: 100 }, secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 200 } };
  const a = thresholdCrossings(rl, 85, (k) => sent.has(k));
  assert.equal(a.length, 1);
  a.forEach((x) => sent.add(x.key));
  assert.equal(thresholdCrossings(rl, 85, (k) => sent.has(k)).length, 0);
  assert.equal(thresholdCrossings({ ...rl, primary: { ...rl.primary, resetsAt: 999 } }, 85, (k) => sent.has(k)).length, 1, 'new window → notify again');
  assert.equal(thresholdCrossings(null, 85, () => false).length, 0);
});

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)]);

test('media: magic bytes decide the type, not the client', () => {
  assert.equal(sniff(png)?.mime, 'image/png');
  assert.equal(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))?.mime, 'image/jpeg');
  assert.equal(sniff(Buffer.from('\0\0\0\x18ftypmp42', 'latin1'))?.kind, 'video');
  assert.equal(sniff(Buffer.from('\0\0\0\x18ftypheic', 'latin1')), null);
  assert.equal(sniff(Buffer.from('<svg onload=alert(1)>')), null);
  assert.equal(sniff(Buffer.from('#!/bin/sh\nrm -rf /')), null);
});

test('media: frame times = scene changes + even interval, capped, sorted, spaced', () => {
  const t = pickTimes(20, [0.1, 3.2, 3.3, 7.9, 12.5, 15, 16, 17, 18], 12);
  assert.ok(t.length <= 12 && t.length >= 10);
  assert.ok(t.filter((x) => x.reason === 'scene').length <= 6);
  for (let i = 1; i < t.length; i++) assert.ok(t[i]!.t - t[i - 1]!.t >= 0.49);
  assert.ok(t.every((x) => x.t > 0 && x.t < 20));
});

test('uploads: chunked + resumable + dedupe + checksum + magic bytes + limits', async () => {
  const store = tmpStore();
  const sid = store.createSession('A', null).id;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hca-up-'));
  const up = new Uploads(store, root, { maxBytes: 1000, totalBytes: 2000, retentionDays: 7, videoMaxFrames: 4, videoMaxSeconds: 60 });
  assert.throws(() => up.create(sid, 'a.exe', 'application/x-msdownload', 10), /accepted/);
  assert.throws(() => up.create(sid, 'big.png', 'image/png', 5000), /larger/);
  const u = up.create(sid, '../../evil name.png', 'image/png', png.length);
  assert.ok(!u.name.includes('/'));
  const chunk = (b: Buffer) => Readable.from([b]);
  assert.equal(await up.writeChunk(up.get(u.id), 0, chunk(png.subarray(0, 100))), 100);
  assert.equal(await up.writeChunk(up.get(u.id), 0, chunk(png.subarray(0, 100))), 100, 'duplicate chunk acknowledged, not appended');
  await assert.rejects(up.writeChunk(up.get(u.id), 150, chunk(png.subarray(150))), /expected offset 100/);
  await up.writeChunk(up.get(u.id), 100, chunk(png.subarray(100)));
  await assert.rejects(up.complete(up.get(u.id), '0'.repeat(64)), /checksum/);
  const u2 = up.create(sid, 'b.png', 'image/png', png.length);
  await up.writeChunk(up.get(u2.id), 0, chunk(png));
  const done = await up.complete(up.get(u2.id), createHash('sha256').update(png).digest('hex'));
  assert.equal(done.state, 'ready');
  assert.deepEqual(up.messageMeta(sid, { attachments: [u2.id] }), { attachments: [{ id: u2.id, kind: 'image', name: 'b.png' }] });
  const other = store.createSession('B', null).id;
  assert.throws(() => up.messageMeta(other, { attachments: [u2.id] }), /another session/);
  const input = up.agentInput({ attachments: [{ id: u2.id }] });
  assert.equal(input.images.length, 1);
  assert.ok(fs.existsSync(input.images[0]!));
  // a text file renamed .png is rejected by content
  const fake = Buffer.from('not really a png at all');
  const u3 = up.create(sid, 'c.png', 'image/png', fake.length);
  await up.writeChunk(up.get(u3.id), 0, chunk(fake));
  await assert.rejects(up.complete(up.get(u3.id), createHash('sha256').update(fake).digest('hex')), /unsupported/);
  up.removeSession(sid);
  assert.equal(store.listUploads(sid).length, 0);
});

test('shortcuts: defaults seeded once, validated replace, safe templates', () => {
  const store = tmpStore();
  const sc = new Shortcuts(store);
  assert.ok(sc.list().length >= 5);
  assert.throws(() => sc.replace([{ name: '', template: 'x' }]), /invalid/);
  const out = sc.replace([{ name: 'A', template: 'do {{input}} on {{date}} at {{ time }}', action: 'send', new_session: true, model: 'gpt-x' }]);
  assert.equal(out.length, 1);
  new Shortcuts(store);
  assert.equal(sc.list().length, 1, 'defaults not re-seeded');
  const r = renderTemplate('{{input}} {{date}} {{time}} {{constructor}} ${process.env}', { input: '<b>x</b>', now: new Date('2026-11-30T03:04:00Z'), timeZone: 'Asia/Taipei' });
  assert.equal(r, '<b>x</b> 2026-11-30 11:04 {{constructor}} ${process.env}');
});

test('config helpers: exact edits, HA YAML tags, inline secret masking', () => {
  assert.equal(applyEdits('a: 1\nb: 2\n', [{ old_string: 'b: 2', new_string: 'b: 3' }]), 'a: 1\nb: 3\n');
  assert.throws(() => applyEdits('x x', [{ old_string: 'x', new_string: 'y' }]), /matches 2 times/);
  assert.throws(() => applyEdits('x', [{ old_string: 'z', new_string: 'y' }]), /not found/);
  assert.ok(checkYaml('a.yaml', 'wifi: !secret wifi\nauto: !include_dir_merge_list automations/\nenv: !env_var HOME\n').ok);
  assert.ok(!checkYaml('a.yaml', 'a: 1\na: 2\n').ok, 'duplicate keys are errors');
  assert.ok(!checkYaml('a.yaml', 'a: [1,\n').ok);
  const m = maskInlineSecrets('mqtt:\n  password: hunter2\n  token: "abc"\n  api_key: !secret k\n  username: me\n');
  assert.ok(!m.includes('hunter2') && !m.includes('abc'));
  assert.match(m, /api_key: !secret k/);
  assert.match(m, /username: me/);
});

test('codex lockdown: shell, patch, browser, computer use and plugins are switched off', () => {
  for (const k of ['features.shell_tool', 'features.unified_exec', 'features.apps', 'features.plugins', 'features.browser_use', 'features.computer_use', 'features.multi_agent']) {
    assert.equal(LOCKDOWN[k], false, k);
  }
  assert.equal(LOCKDOWN.web_search, 'disabled');
});

test('mcp url validation: http(s) only, no embedded credentials', () => {
  assert.throws(() => validateMcpUrl('file:///etc/passwd'));
  assert.throws(() => validateMcpUrl('http://user:pw@host/x'));
  assert.equal(validateMcpUrl('http://81f33d0f-ha-mcp:9583/private_x').hostname, '81f33d0f-ha-mcp');
  assert.equal(validateMcpUrl('http://81f33d0f_ha_mcp:9583/private_x').hostname, '81f33d0f-ha-mcp', 'slug pasted as host is corrected');
  assert.equal(validateMcpUrl('http://81f33d0f_ha_mcp:9583/private_x').pathname, '/private_x');
});

test('shortcuts: defaults fill the input box; existing default sends are migrated once, custom ones untouched', () => {
  const store = tmpStore();
  assert.ok(new Shortcuts(store).list().every((s) => s.action === 'fill'));
  const old = tmpStore();
  const sc = new Shortcuts(old);
  sc.replace([...sc.list().map((s) => ({ ...s, action: 'send' as const })), { name: '我的', template: 'x', action: 'send', new_session: false, icon: '', model: null }]);
  old.db.prepare("DELETE FROM kv WHERE key = 'shortcuts_defaults_fill'").run();
  const migrated = new Shortcuts(old).list();
  assert.ok(migrated.filter((s) => s.name !== '我的').every((s) => s.action === 'fill'));
  assert.equal(migrated.find((s) => s.name === '我的')!.action, 'send');
});
