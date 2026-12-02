import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { paths } from './shared/paths.ts';
import { loadOptions, type Options } from './shared/options.ts';
import { logger, setLogLevel } from './shared/log.ts';
import { Store } from './store/db.ts';
import { SessionManager, type TurnEnd } from './agent/sessionManager.ts';
import { CodexSession } from './agent/codexSession.ts';
import { buildSystemPrompt } from './agent/systemPrompt.ts';
import { TITLE_INSTRUCTIONS, cleanTitle, provisionalTitle, titleRequest } from './agent/autoTitle.ts';
import { AppServer } from './engine/appServer.ts';
import { CodexEngine, lockdownArgs } from './engine/codexEngine.ts';
import { codexBinaryPath, codexPackageVersion } from './engine/codexBinary.ts';
import { buildCodexEnv } from './engine/env.ts';
import { checkRuntime, type RuntimeCheck } from './engine/selfCheck.ts';
import { probeAppArmor, type ProbeResult } from './engine/apparmorProbe.ts';
import { createApp, pushOf, type AuthApi, type AuthView, type ModelApi, type Route } from './http/server.ts';
import { mcpRoutes } from './http/featureRoutes.ts';
import { SUPERVISOR_INGRESS_IP } from './http/security.ts';
import { HaMcpClient } from './mcp/haClient.ts';
import { ApprovalBook } from './policy/approvals.ts';
import type { ChatMode } from './policy/policy.ts';
import { Broker } from './broker/broker.ts';
import { ConfigFiles, Checkpoints } from './config/files.ts';
import { Uploads, uploadRoutes } from './media/uploads.ts';
import { ffmpegAvailable } from './media/media.ts';
import { Shortcuts, shortcutRoutes } from './shortcuts/shortcuts.ts';
import { Notifier } from './ha/notify.ts';
import { mqttServiceConfig } from './ha/supervisor.ts';
import { MqttPublisher } from './usage/mqttClient.ts';
import { RETIRED_DISCOVERY_TOPICS, discoveryConfigs, recordTurnUsage, statePayload, thresholdCrossings, todayUsage, type RateLimits, type StatusSnapshot } from './usage/usage.ts';

const log = logger('main');
const APP_VERSION = process.env.HCA_VERSION ?? '0.7.0';

function loadServerSecret(): Buffer {
  try {
    const b = fs.readFileSync(paths.serverSecret);
    if (b.length >= 32) return b;
  } catch {
    /* create below */
  }
  const b = randomBytes(32);
  fs.writeFileSync(paths.serverSecret, b, { mode: 0o600 });
  return b;
}

async function main(): Promise<void> {
  const opts: Options = loadOptions(paths.options);
  setLogLevel(opts.log_level);
  // Declared up front: event handlers registered below may fire during startup.
  let rateLimitsAt: number | null = null;
  let mqtt: MqttPublisher | null = null;
  let discoveryKey = '';
  let publishTimer: NodeJS.Timeout | null = null;
  for (const d of [paths.app, paths.agentHome, paths.codexHome, paths.codexTmp, paths.workspaces, paths.checkpoints]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  fs.mkdirSync(paths.uploads, { recursive: true, mode: 0o711 });
  // Codex is started with plugins off (lockdownArgs), so its plugin marketplace
  // downloads from older versions are dead weight: remove them (Codex-managed caches only).
  for (const d of ['plugins', '.tmp']) {
    const p = `${paths.codexHome}/${d}`;
    if (fs.existsSync(p)) {
      fs.rmSync(p, { recursive: true, force: true });
      log.info(`removed unused Codex cache ${d}`);
    }
  }
  const pkgVersion = codexPackageVersion();
  log.info(`starting HA Chat Agent ${APP_VERSION}: @openai/codex ${pkgVersion}, auth_mode ${opts.auth_mode}, permission_mode ${opts.permission_mode}`);

  const env = buildCodexEnv();
  const runtime: RuntimeCheck = await checkRuntime(env);
  if (runtime.ok) log.info(`codex binary ok: ${runtime.engineVersion} (${runtime.arch}, cpu: ${runtime.cpuModel ?? 'unknown'})`);
  else log.error(`codex binary unusable: ${runtime.error} (${runtime.arch}, cpu: ${runtime.cpuModel ?? 'unknown'})`);

  // ---- HA config folder + AppArmor self-test ----
  const filesRoot = new ConfigFiles(paths.haConfig, opts.sensitive_paths);
  const files = filesRoot.available() ? filesRoot : null;
  const apparmor: ProbeResult = await probeAppArmor(paths.haConfig, paths.data).catch(() => ({ available: false, self: null, agent: null, checks: [], enforced: false }));
  if (apparmor.available) {
    const failed = apparmor.checks.filter((c) => !c.ok);
    log.info(`AppArmor: main=${apparmor.self ?? '?'} agent=${apparmor.agent ?? '?'} enforced=${apparmor.enforced}${failed.length ? ` FAILED: ${failed.map((c) => `${c.path}=${c.actual}`).join(', ')}` : ''}`);
  }
  log.info(`HA config folder: ${files ? 'mounted' : 'not mounted'}; ffmpeg: ${ffmpegAvailable() ? 'yes' : 'no'}`);

  const store = new Store(paths.appDb);
  const stale = store.expireStaleApprovals();
  if (stale) log.info(`cancelled ${stale} approvals left pending by the previous run`);

  const ha = new HaMcpClient(opts.mcp_url, APP_VERSION);
  const approvals = new ApprovalBook(store);
  const checkpoints = new Checkpoints(paths.checkpoints);
  const uploads = new Uploads(store, paths.uploads, {
    maxBytes: opts.upload_max_mb * 1024 * 1024,
    totalBytes: opts.upload_total_max_mb * 1024 * 1024,
    retentionDays: opts.upload_retention_days,
    videoMaxFrames: opts.video_max_frames,
    videoMaxSeconds: opts.video_max_seconds,
  });
  const shortcuts = new Shortcuts(store);
  const notifier = new Notifier(ha);

  const appServer = new AppServer({ bin: runtime.ok ? codexBinaryPath() : '/nonexistent', env, cwd: paths.workspaces, version: APP_VERSION, args: lockdownArgs() });
  const engine = new CodexEngine(appServer, opts, buildSystemPrompt(opts), runtime.engineVersion ?? pkgVersion);

  // ---- auth ----
  let push: ReturnType<typeof pushOf> | null = null;
  let currentLogin: string | null = null;
  const view = (): AuthView => ({ mode: opts.auth_mode, status: engine.view() });
  const refresh = async (): Promise<AuthView> => {
    if (runtime.ok && opts.auth_mode !== 'none') await engine.refreshAccount();
    return view();
  };
  engine.on('account', () => {
    push?.broadcast({ type: 'auth', auth: view() });
    publishSoon();
  });
  engine.on('login', (ownerUserId: string, ev: { kind: string }) => {
    // Login progress goes only to the user who started it; never stored or logged.
    push?.toUser(ownerUserId, { type: 'login', login_id: currentLogin, ...ev });
    currentLogin = null;
  });
  engine.on('rateLimits', () => {
    rateLimitsAt = Date.now();
    onRateLimits();
  });
  const authApi: AuthApi = {
    view,
    refresh,
    loginStart: async (user) => {
      if (opts.auth_mode !== 'chatgpt') throw new Error('login is only available when auth_mode is chatgpt');
      if (!runtime.ok) throw new Error('the Codex binary cannot run on this system');
      const r = await engine.startDeviceLogin(user.id);
      currentLogin = r.loginId;
      return { login_id: r.loginId, url: r.url, code: r.code };
    },
    loginCancel: async (id, user) => {
      await engine.cancelLogin(id, user.id);
      currentLogin = null;
    },
    logout: async () => {
      if (!runtime.ok || opts.auth_mode === 'none') return false;
      await engine.logout();
      return true;
    },
  };

  const canRun = (): string | null => {
    if (!runtime.ok) return 'binary_unavailable';
    if (opts.auth_mode === 'none') return 'auth_mode_none';
    const acct = engine.view();
    if (acct?.mismatch) return 'auth_mismatch';
    if (!acct?.loggedIn) return 'not_logged_in';
    return null;
  };

  // ---- sessions ----
  let lastModel: string | null = opts.model ?? null;
  let lastTurnError = false;
  // Default model/effort for new chats: chosen in the UI (kv; '' = Codex default), else the add-on option.
  const defaults = (): { model: string | null; effort: string | null } => {
    const m = store.getKv('default_model');
    const e = store.getKv('default_effort');
    return { model: m !== null ? m || null : (opts.model ?? null), effort: e !== null ? e || null : (opts.effort ?? null) };
  };
  const chatModeOf = (sid: string): ChatMode => (store.getSession(sid)?.mode as ChatMode | null | undefined) ?? opts.default_chat_mode;
  const sessions: SessionManager = new SessionManager(
    store,
    (session, emit) => new CodexSession(engine, { sessionId: session.id, threadId: session.sdk_session_id, model: session.model ?? defaults().model ?? undefined }, emit),
    {
      maxActive: opts.max_active_sessions,
      idleCloseMs: 15 * 60_000,
      deltaFlushMs: 120,
      canRun,
      prepare: (sessionId, _turnId, text, meta) => {
        const s = store.getSession(sessionId);
        const att = uploads.agentInput(meta);
        const model = s?.model ?? defaults().model ?? undefined;
        const effort = s?.effort ?? defaults().effort ?? undefined;
        // Plan mode: the model is told up front; the broker also refuses every change.
        const planNote = chatModeOf(sessionId) === 'plan' ? '[規劃模式：只能讀取與調查，不能修改任何東西。請調查後提出具體的步驟計畫，最後提醒使用者把對話切到「自動」或「核准」來執行。]\n\n' : '';
        return { text: planNote + text + att.note, ...(att.images.length ? { images: att.images } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
      },
    },
  );

  // ---- broker (the only MCP server Codex sees) ----
  const broker = new Broker({
    store,
    ha,
    approvals,
    files,
    checkpoints,
    mode: () => opts.permission_mode,
    chatMode: chatModeOf,
    maintenanceAllow: opts.maintenance_allow,
    highRiskEntities: opts.high_risk_entities,
    record: (sid, tid, type, payload) => {
      if (store.getSession(sid)) sessions.record(sid, tid, type, payload);
    },
    currentTurn: (sid) => sessions.runningTurn(sid),
  });
  await broker.listen();
  engine.brokerUrl = (sid) => broker.urlFor(sid);

  // ---- notifications: only for chats nobody is looking at right now ----
  // The panel reports which chat is open while the page is visible (WebSocket
  // "presence"); a hidden tab, locked phone or closed page counts as away.
  const watching = (sid: string) => push?.isViewed(sid) ?? false;
  const sentNotes = new Set<string>();
  const notify = (id: string, title: string, message: string) => {
    sentNotes.add(id);
    void notifier.send(id, title, message);
  };
  const chatName = (sid: string) => (store.getSession(sid)?.title ?? '').slice(0, 40);
  const notifyApproval = (sid: string) =>
    notify(`approval_${sid.slice(0, 8)}`, 'HA Chat Agent 等待你的核准', `對話「${chatName(sid)}」有一個操作需要你確認。請開啟 HA Chat Agent 檢視並允許或拒絕。`);
  const awayTimers = new Map<string, NodeJS.Timeout>();
  const visited = new Set<string>();
  const onPresence = (sid: string, watched: boolean) => {
    clearTimeout(awayTimers.get(sid));
    awayTimers.delete(sid);
    if (watched) {
      // Opened the chat: its notifications are no longer needed.
      // The first visit after a restart also clears ones sent before the restart (sentNotes is in memory).
      const first = !visited.has(sid);
      visited.add(sid);
      for (const id of [`approval_${sid.slice(0, 8)}`, `done_${sid.slice(0, 8)}`, `error_${sid.slice(0, 8)}`]) {
        if (sentNotes.delete(id) || first) void notifier.dismiss(id);
      }
      return;
    }
    // Left while a card is still waiting: remind them (after a short grace period, so switching chats or apps briefly is quiet).
    if (!opts.notify_on_permission) return;
    awayTimers.set(
      sid,
      setTimeout(() => {
        awayTimers.delete(sid);
        if (!watching(sid) && approvals.pendingFor(sid).length > 0) notifyApproval(sid);
      }, 5_000),
    );
  };

  approvals.on('requested', (r: { id: string; sessionId: string; turnId: string | null; card: unknown; expiresAt: number }) => {
    sessions.record(r.sessionId, r.turnId, 'approval_request', { id: r.id, card: r.card, expires_at: r.expiresAt });
    publishSoon();
    if (opts.notify_on_permission && !watching(r.sessionId)) notifyApproval(r.sessionId);
  });
  approvals.on('resolved', (r: { id: string; sessionId: string; turnId: string | null; state: string; decision: string; by: string | null }) => {
    sessions.record(r.sessionId, r.turnId, 'approval_resolved', { id: r.id, state: r.state, decision: r.decision });
    publishSoon();
    const nid = `approval_${r.sessionId.slice(0, 8)}`;
    if (approvals.pendingFor(r.sessionId).length === 0 && sentNotes.delete(nid)) void notifier.dismiss(nid);
  });
  sessions.on('interrupt', (sid: string) => approvals.cancelSession(sid));
  sessions.on('turn_end', (t: TurnEnd) => {
    broker.endTurn(t.turnId);
    approvals.cancelSession(t.sessionId);
    lastTurnError = t.state === 'error';
    const usage = (t.result?.usage ?? null) as Record<string, unknown> | null;
    const modelUsage = (t.result?.model_usage ?? {}) as Record<string, unknown>;
    const model = Object.keys(modelUsage)[0] ?? lastModel ?? 'unknown';
    if (model !== 'unknown') lastModel = model;
    if (usage) recordTurnUsage(store, t.turnId, model, usage);
    publishSoon();
    // Seen it happen on screen: no notification.
    if (!watching(t.sessionId)) {
      if (t.state === 'done' && opts.notify_on_complete) notify(`done_${t.sessionId.slice(0, 8)}`, 'HA Chat Agent 完成', `對話「${chatName(t.sessionId)}」已完成。`);
      if (t.state === 'error' && opts.notify_on_error) notify(`error_${t.sessionId.slice(0, 8)}`, 'HA Chat Agent 發生錯誤', `對話「${chatName(t.sessionId)}」執行失敗，請開啟查看。`);
    }
  });
  // ---- AI chat titles: after the first completed turn, replace the first-message placeholder ----
  const titling = new Set<string>();
  const autoTitle = async (sessionId: string, turnId: string): Promise<void> => {
    const s = store.getSession(sessionId);
    const turn = store.getTurn(turnId);
    if (!s || !turn || titling.has(sessionId)) return;
    const placeholder = provisionalTitle(turn.text);
    // Only a title the app set itself; a name the user typed is never replaced.
    if (s.title !== placeholder) return;
    titling.add(sessionId);
    try {
      const raw = await engine.oneShot(titleRequest(turn.text, store.turnAssistantText(turnId)), {
        instructions: TITLE_INSTRUCTIONS,
        cwd: paths.codexTmp,
        model: s.model ?? defaults().model ?? undefined,
        effort: 'low',
        timeoutMs: 60_000,
      });
      const title = cleanTitle(raw);
      const now = store.getSession(sessionId);
      if (!title || !now || now.title !== placeholder) return;
      store.updateSession(sessionId, { title });
      sessions.record(sessionId, null, 'session_updated', { title, auto: true });
      log.info('chat titled by AI');
    } catch (err) {
      log.warn(`auto title failed: ${(err as Error).message}`);
    } finally {
      titling.delete(sessionId);
    }
  };
  sessions.on('turn_end', (t: TurnEnd) => {
    if (t.state === 'done' && !canRun()) void autoTitle(t.sessionId, t.turnId);
  });
  sessions.recover();
  // Calls that were sent to HA but never returned (crash): mark in doubt, never re-run.
  for (const c of store.markInDoubt()) {
    if (!store.getSession(c.session_id)) continue;
    sessions.record(c.session_id, c.turn_id, 'tool_in_doubt', { call_id: c.id, tool: c.tool, tier: c.tier, mutating: !!c.mutating });
  }
  ha.on('status', () => publishSoon());

  // ---- models (dynamic, cached) ----
  let modelCache: { at: number; data: Awaited<ReturnType<ModelApi['list']>> } | null = null;
  const modelsApi: ModelApi = {
    list: async () => {
      if (modelCache && Date.now() - modelCache.at < 10 * 60_000) return modelCache.data;
      const blocked = canRun();
      if (blocked) throw new Error(blocked);
      const data = { models: await engine.listModels(), source: 'codex' };
      modelCache = { at: Date.now(), data };
      return data;
    },
  };

  // ---- usage / MQTT ----
  const snapshot = (): StatusSnapshot => ({
    loggedIn: opts.auth_mode === 'none' ? null : (engine.view()?.loggedIn ?? null),
    task: !runtime.ok ? 'offline' : approvals.pendingCount > 0 ? 'waiting_permission' : sessions.busy() ? 'running' : lastTurnError ? 'error' : 'idle',
    model: lastModel,
    mcp: ha.configured ? ha.getStatus().state : 'disabled',
    rateLimits: engine.rateLimits as RateLimits,
    rateLimitsAt,
    today: todayUsage(store),
  });
  const BASE = 'ha_chat_agent';
  const publishNow = () => {
    if (!mqtt?.isConnected) return;
    const rl = engine.rateLimits as RateLimits;
    const configs = discoveryConfigs(BASE, APP_VERSION, rl);
    const key = JSON.stringify(configs.map((c) => c.payload.name));
    if (key !== discoveryKey) {
      for (const c of configs) mqtt.publish(c.topic, JSON.stringify(c.payload), { retain: true, qos: 1 });
      for (const topic of RETIRED_DISCOVERY_TOPICS) mqtt.publish(topic, '', { retain: true, qos: 1 });
      discoveryKey = key;
    }
    mqtt.publish(`${BASE}/status`, 'online', { retain: true, qos: 1 });
    mqtt.publish(`${BASE}/state`, JSON.stringify(statePayload(snapshot())), { retain: true, qos: 1 });
  };
  function publishSoon(): void {
    if (publishTimer) return;
    publishTimer = setTimeout(() => {
      publishTimer = null;
      publishNow();
    }, 1500);
    publishTimer.unref?.();
  }
  function onRateLimits(): void {
    publishSoon();
    if (opts.notify_threshold > 0) {
      for (const x of thresholdCrossings(engine.rateLimits as RateLimits, opts.notify_threshold, (k) => store.getKv(`notified:${k}`) !== null)) {
        store.setKv(`notified:${x.key}`, String(Date.now()));
        void notifier.send(`quota_${x.key.split(':')[0]}`, 'Codex 額度提醒', `Codex ${x.label}額度只剩 ${Math.max(0, Math.round(100 - x.percent))}%${x.resetsAt ? `，將於 ${new Date(x.resetsAt).toLocaleString('zh-TW', { timeZone: process.env.TZ || undefined })} 重置` : ''}。`);
      }
    }
  }
  if (opts.mqtt_enabled) {
    void mqttServiceConfig().then((cfg) => {
      if (!cfg) return log.info('MQTT: no broker from Supervisor; sensors disabled');
      mqtt = new MqttPublisher({ ...cfg, clientId: `ha_chat_agent_${randomBytes(3).toString('hex')}` }, { topic: `${BASE}/status`, payload: 'offline' });
      mqtt.on('connect', () => {
        discoveryKey = '';
        publishNow();
      });
      mqtt.start();
    });
    setInterval(publishNow, 60_000).unref();
  }

  // ---- http ----
  const usageRoute: Route = ({ method, seg, send }) => {
    if (method !== 'GET' || seg[0] !== 'usage' || seg.length > 1) return false;
    send(200, { ...statePayload(snapshot()), mqtt: opts.mqtt_enabled ? (mqtt?.isConnected ? 'connected' : 'disconnected') : 'disabled' });
    return true;
  };
  const trustedPeers = new Set<string>([SUPERVISOR_INGRESS_IP, ...(process.env.HCA_TRUSTED_PEERS?.split(',').filter(Boolean) ?? [])]);
  const server = createApp({
    store,
    sessions,
    auth: authApi,
    models: modelsApi,
    routes: [mcpRoutes({ ha, broker, approvals, store, filesMounted: !!files, loadedThreads: () => engine.loadedThreads() }), uploadRoutes(uploads, store), shortcutRoutes(shortcuts, () => push?.broadcast({ type: 'shortcuts_changed' })), usageRoute],
    messageMeta: (sid, body) => uploads.messageMeta(sid, body),
    chatModeOf,
    newSessionDefaults: defaults,
    setDefaults: (d) => {
      if (d.model !== undefined) store.setKv('default_model', d.model ?? '');
      if (d.effort !== undefined) store.setKv('default_effort', d.effort ?? '');
    },
    onChatModeChanged: (sid, mode) => {
      const n = broker.onChatModeChanged(sid, mode as ChatMode);
      if (n) log.info(`mode ${mode}: approved ${n} pending card(s) in session ${sid.slice(0, 8)}`);
    },
    onSessionDeleted: (sid) => {
      approvals.cancelSession(sid);
      broker.forgetSession(sid);
      uploads.removeSession(sid);
    },
    access: {
      trustedPeers,
      allowedUsers: opts.allowed_users,
      ownerFor: (candidate) => {
        const owner = store.setKvIfAbsent('owner_user_id', candidate);
        if (owner === candidate) store.audit(candidate, 'owner', 'recorded');
        return owner;
      },
    },
    csrfKey: loadServerSecret(),
    webDist: paths.webDist,
    info: () => ({
      version: APP_VERSION,
      engine: 'codex',
      engine_version: runtime.engineVersion ?? pkgVersion,
      locale: opts.locale,
      timezone: process.env.TZ ?? null,
      default_model: defaults().model,
      default_effort: defaults().effort,
      permission_mode: opts.permission_mode,
      default_chat_mode: opts.default_chat_mode,
      mcp_configured: ha.configured,
      mcp: ha.getStatus(),
      config_folder: !!files,
      apparmor: { available: apparmor.available, enforced: apparmor.enforced, agent: apparmor.agent },
      active_turns: sessions.activeCount(),
      pending_approvals: approvals.pendingCount,
      rate_limits: engine.rateLimits,
      limits: { image_max_edge: opts.image_max_edge, upload_max_mb: opts.upload_max_mb, video_max_frames: opts.video_max_frames, video_max_seconds: opts.video_max_seconds, ffmpeg: ffmpegAvailable() },
      runtime: { ok: runtime.ok, error: runtime.error, arch: runtime.arch, cpu_model: runtime.cpuModel, missing_cpu_flags: runtime.missingCpuFlags },
    }),
  });
  push = pushOf(server);
  push.onPresence(onPresence);
  ha.on('status', (st) => push?.broadcast({ type: 'mcp', status: st }));
  ha.start();

  if (runtime.ok && opts.auth_mode === 'api_key' && opts.openai_api_key) {
    await engine.ensureApiKey(opts.openai_api_key).catch((err) => log.error('api_key login failed', err));
  } else {
    await refresh().catch((err) => log.warn('initial account check failed', err));
  }
  if (!canRun()) {
    void engine
      .readRateLimits()
      .then(() => {
        rateLimitsAt = Date.now();
        onRateLimits();
      })
      .catch(() => undefined);
  }
  setInterval(() => void refresh().catch(() => undefined), 5 * 60_000).unref();
  setInterval(() => {
    if (!canRun()) {
      void engine
        .readRateLimits()
        .then(() => {
          rateLimitsAt = Date.now();
          onRateLimits();
        })
        .catch(() => undefined);
    }
  }, 5 * 60_000).unref();
  setInterval(() => {
    store.pruneEvents(opts.event_retention_days);
    const n = uploads.cleanup();
    if (n) log.info(`removed ${n} expired uploads`);
    for (const c of store.pruneCheckpoints(200)) checkpoints.remove(c.id);
  }, 6 * 3_600_000).unref();

  const port = Number(process.env.HCA_PORT ?? 8099);
  const host = process.env.HCA_HOST ?? '0.0.0.0';
  server.listen(port, host, () => log.info(`listening on ${host}:${port} (ingress only)`));

  const stop = async (sig: string) => {
    log.info(`${sig}: shutting down`);
    server.close();
    approvals.cancelAll();
    await sessions.shutdown().catch(() => undefined);
    appServer.stop();
    broker.close();
    ha.stop();
    if (mqtt) {
      mqtt.publish(`${BASE}/status`, 'offline', { retain: true, qos: 1 });
      mqtt.stop();
    }
    store.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));
}

main().catch((err) => {
  log.error('fatal', err);
  process.exit(1);
});
