import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { authenticate, Csrf, TicketBook, SECURITY_HEADERS, type AccessPolicy, type IngressUser } from './security.ts';
import type { Store, EventRow } from '../store/db.ts';
import type { SessionManager } from '../agent/sessionManager.ts';
import { isValidSessionId } from '../shared/paths.ts';
import { logger } from '../shared/log.ts';

const log = logger('http');

export type AuthView = {
  mode: string;
  status: { loggedIn: boolean; authMethod: string; fields: Record<string, unknown>; checkedAt: string; ok: boolean; mismatch?: boolean } | null;
};

export interface AuthApi {
  view(): AuthView;
  refresh(): Promise<AuthView>;
  /** Device-code login: returns the official verification URL and the one-time user code. */
  loginStart(user: IngressUser): Promise<{ login_id: string; url: string; code: string }>;
  loginCancel(loginId: string, user: IngressUser): Promise<void>;
  logout(): Promise<boolean>;
}

export interface ModelApi {
  list(): Promise<{ models: Array<{ value: string; displayName: string; description: string; isDefault?: boolean }>; source: string }>;
}

/** Context handed to feature route modules (MCP, approvals, uploads, ...). */
export type RouteCtx = {
  method: string;
  seg: string[];
  url: URL;
  req: IncomingMessage;
  res: ServerResponse;
  user: IngressUser;
  readJson: () => Promise<Record<string, unknown>>;
  send: (status: number, body: unknown, headers?: Record<string, string>) => void;
};
/** Returns true when it handled the request. Throw HttpError for client errors. */
export type Route = (ctx: RouteCtx) => Promise<boolean> | boolean;

export type AppDeps = {
  routes?: Route[];
  onSessionDeleted?: (sessionId: string) => void;
  /** Mode of a chat (stored value or the add-on default). */
  chatModeOf?: (sessionId: string) => string;
  /** Model / effort a new chat starts with (UI default, else add-on option). */
  newSessionDefaults?: () => { model: string | null; effort: string | null };
  setDefaults?: (d: { model?: string | null; effort?: string | null }) => void;
  onChatModeChanged?: (sessionId: string, mode: string) => void;
  /** Extra attachments allowed on a message (validated by the uploads module). */
  messageMeta?: (sessionId: string, body: Record<string, unknown>) => Record<string, unknown>;
  store: Store;
  sessions: SessionManager;
  auth: AuthApi;
  models: ModelApi;
  access: AccessPolicy;
  csrfKey: Buffer;
  webDist: string;
  info: () => Record<string, unknown>;
};

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MAX_BODY = 512 * 1024;
const MIME: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
};

export { send as sendRaw };

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const isString = typeof body === 'string';
  const payload = isString ? body : JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'cache-control': 'no-store',
    'content-type': isString ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    ...headers,
  });
  res.end(payload);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'expected application/json');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

export function str(v: unknown, field: string, max: number, opts: { optional?: boolean; pattern?: RegExp } = {}): string {
  if (v === undefined || v === null || v === '') {
    if (opts.optional) return '';
    throw new HttpError(400, `${field} is required`);
  }
  if (typeof v !== 'string' || v.length > max) throw new HttpError(400, `${field} is invalid`);
  if (opts.pattern && !opts.pattern.test(v)) throw new HttpError(400, `${field} is invalid`);
  return v;
}

function eventDto(e: EventRow) {
  return { seq: e.seq, session_id: e.session_id, turn_id: e.turn_id, type: e.type, payload: JSON.parse(e.payload), ts: e.created_at };
}

function sessionDto(s: ReturnType<Store['getSession']> & {}, modeOf?: (id: string) => string) {
  return { id: s.id, title: s.title, model: s.model, effort: s.effort ?? null, mode: modeOf ? modeOf(s.id) : (s.mode ?? null), state: s.state, created_at: s.created_at, updated_at: s.updated_at };
}

const CHAT_MODES = new Set(['auto', 'bypass', 'ask', 'plan']);

const MODEL_RE = /^[A-Za-z0-9._\-[\]:/]{1,100}$/;
const EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);

const UUIDISH = /^[A-Za-z0-9-]{8,64}$/;

export function createApp(deps: AppDeps): http.Server {
  const csrf = new Csrf(deps.csrfKey);
  const tickets = new TicketBook();
  const indexTemplate = () => fs.readFileSync(path.join(deps.webDist, 'index.html'), 'utf8');
  const clients = new Set<{ ws: WebSocket; user: IngressUser; alive: boolean; viewing: string | null }>();
  // Presence: which chats are open on a visible page right now. Used only to skip
  // notifications for something the user is already looking at.
  const presenceListeners: Array<(sessionId: string, watched: boolean) => void> = [];
  const isViewed = (sessionId: string) => [...clients].some((c) => c.viewing === sessionId);
  const setViewing = (client: { viewing: string | null }, next: string | null) => {
    const prev = client.viewing;
    if (prev === next) return;
    client.viewing = next;
    for (const id of [prev, next]) {
      if (!id) continue;
      const watched = isViewed(id);
      for (const fn of presenceListeners) fn(id, watched);
    }
  };

  const broadcast = (msg: unknown, filter?: (userId: string) => boolean) => {
    const data = JSON.stringify(msg);
    for (const c of clients) if (!filter || filter(c.user.id)) c.ws.send(data);
  };
  deps.sessions.on('event', (e: EventRow) => broadcast({ type: 'event', event: eventDto(e) }));

  const server = http.createServer(async (req, res) => {
    try {
      const auth = authenticate(req, deps.access);
      if (!auth.ok) {
        log.warn(`rejected ${req.method} request: ${auth.reason}`);
        return send(res, auth.status, { error: 'forbidden' });
      }
      const user = auth.user;
      const url = new URL(req.url ?? '/', 'http://local');
      const p = url.pathname.replace(/\/{2,}/g, '/');
      const method = req.method ?? 'GET';
      const mutating = method !== 'GET' && method !== 'HEAD';
      if (p.startsWith('/api/')) {
        if (mutating && !csrf.verify(req, user.id)) return send(res, 403, { error: 'csrf' });
        return await routeApi(method, p, url, req, res, user);
      }
      if (mutating) return send(res, 405, { error: 'method not allowed' });
      return serveStatic(p, res, user, auth.ingressPath);
    } catch (err) {
      // The unread rest of an oversized body would poison a keep-alive socket.
      if (err instanceof HttpError) return send(res, err.status, { error: err.message }, err.status === 413 ? { connection: 'close' } : {});
      log.error('request failed', err);
      return send(res, 500, { error: 'internal error' });
    }
  });

  function serveStatic(p: string, res: ServerResponse, user: IngressUser, ingressPath: string): void {
    if (p === '/' || p === '/index.html') {
      const base = ingressPath ? `${ingressPath}/` : './';
      const html = indexTemplate()
        .replace('<!--HCA_BASE-->', `<base href="${base}">`)
        .replace('__HCA_CSRF__', csrf.tokenFor(user.id));
      return send(res, 200, html, { 'content-type': 'text/html; charset=utf-8' });
    }
    const rel = path.normalize(decodeURIComponent(p)).replace(/^(\.\.(\/|$))+/, '');
    const file = path.join(deps.webDist, rel);
    if (!file.startsWith(path.join(deps.webDist, path.sep)) || !rel.startsWith('/assets/')) return send(res, 404, { error: 'not found' });
    fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, { error: 'not found' });
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
        'cache-control': 'public, max-age=31536000, immutable',
      });
      res.end(data);
    });
  }

  async function routeApi(method: string, p: string, url: URL, req: IncomingMessage, res: ServerResponse, user: IngressUser): Promise<void> {
    const seg = p.split('/').filter(Boolean).slice(1); // drop "api"
    const [a, b, c] = seg;
    if (deps.routes?.length) {
      const ctx: RouteCtx = { method, seg, url, req, res, user, readJson: () => readJson(req), send: (st, body, h) => send(res, st, body, h) };
      for (const r of deps.routes) if (await r(ctx)) return;
    }

    if (method === 'GET' && a === 'state' && !b) {
      return send(res, 200, { user: { id: user.id, name: user.displayName || user.name }, auth: deps.auth.view(), max_seq: deps.store.maxSeq(), ...deps.info() });
    }
    if (method === 'POST' && a === 'ws-ticket' && !b) return send(res, 200, { ticket: tickets.issue(user.id) });

    if (a === 'sessions') {
      if (!b) {
        if (method === 'GET') {
          const q = url.searchParams.get('q')?.slice(0, 200) || undefined;
          return send(res, 200, { sessions: deps.store.listSessions(q).map((x: Parameters<typeof sessionDto>[0]) => sessionDto(x, deps.chatModeOf)) });
        }
        if (method === 'POST') {
          const body = await readJson(req);
          const title = str(body.title, 'title', 120, { optional: true }) || 'New chat';
          const defaults = deps.newSessionDefaults?.() ?? { model: null, effort: null };
          const model = str(body.model, 'model', 100, { optional: true, pattern: MODEL_RE }) || defaults.model;
          const s = deps.store.createSession(title, model);
          const effort = body.effort && EFFORTS.has(String(body.effort)) ? String(body.effort) : defaults.effort;
          if (effort) deps.store.updateSession(s.id, { effort });
          if (effort) s.effort = effort;
          if (body.mode && CHAT_MODES.has(String(body.mode))) deps.store.updateSession(s.id, { mode: String(body.mode) });
          deps.sessions.record(s.id, null, 'session_created', { title: s.title, model: s.model });
          deps.store.audit(user.id, 'session.create', s.id);
          return send(res, 201, { session: sessionDto(s, deps.chatModeOf) });
        }
      }
      if (b) {
        if (!isValidSessionId(b)) throw new HttpError(400, 'invalid session id');
        const s = deps.store.getSession(b);
        if (!s) throw new HttpError(404, 'session not found');
        if (!c) {
          if (method === 'GET') return send(res, 200, { session: sessionDto(s, deps.chatModeOf) });
          if (method === 'PATCH') {
            const body = await readJson(req);
            const patch: { title?: string; model?: string | null; effort?: string | null; mode?: string } = {};
            if (body.mode !== undefined) {
              if (!CHAT_MODES.has(String(body.mode))) throw new HttpError(400, 'mode is invalid');
              patch.mode = String(body.mode);
            }
            if (body.title !== undefined) patch.title = str(body.title, 'title', 120);
            if (body.model !== undefined) patch.model = body.model === null || body.model === '' ? null : str(body.model, 'model', 100, { pattern: MODEL_RE });
            if (body.effort !== undefined) {
              if (body.effort !== null && body.effort !== '' && !EFFORTS.has(String(body.effort))) throw new HttpError(400, 'effort is invalid');
              patch.effort = body.effort === '' ? null : (body.effort as string | null);
            }
            if (!Object.keys(patch).length) throw new HttpError(400, 'nothing to change');
            const { mode, ...rest } = patch;
            if (mode) {
              deps.store.updateSession(b, { mode });
              deps.sessions.record(b, deps.sessions.runningTurn(b), 'mode_changed', { mode });
              deps.store.audit(user.id, 'session.mode', `${b} ${mode}`);
              deps.onChatModeChanged?.(b, mode);
            }
            if (Object.keys(rest).length) {
              deps.store.updateSession(b, rest);
              deps.sessions.record(b, null, rest.model !== undefined || rest.effort !== undefined ? 'model_changed' : 'session_updated', rest);
            }
            return send(res, 200, { ok: true });
          }
          if (method === 'DELETE') {
            await deps.sessions.closeSession(b, 'deleted');
            deps.store.deleteSession(b);
            deps.onSessionDeleted?.(b);
            deps.store.audit(user.id, 'session.delete', b);
            broadcast({ type: 'session_deleted', session_id: b });
            return send(res, 200, { ok: true });
          }
        }
        if (c === 'events' && method === 'GET') {
          const after = Number(url.searchParams.get('after') ?? '0');
          const limit = Number(url.searchParams.get('limit') ?? '2000');
          if (!Number.isInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1) throw new HttpError(400, 'invalid paging');
          return send(res, 200, { events: deps.store.eventsSince(after, { sessionId: b, limit }).map(eventDto), min_seq: deps.store.minSeq() });
        }
        if (c === 'messages' && method === 'POST') {
          const body = await readJson(req);
          const clientMsgId = str(body.client_msg_id, 'client_msg_id', 64, { pattern: UUIDISH });
          const text = str(body.text, 'text', 32_000);
          if (!text.trim()) throw new HttpError(400, 'text is empty');
          const meta = deps.messageMeta ? deps.messageMeta(b, body) : {};
          try {
            const r = deps.sessions.submit(b, clientMsgId, text, meta);
            return send(res, r.duplicate ? 200 : 202, { turn_id: r.turnId, duplicate: r.duplicate });
          } catch (err) {
            throw new HttpError(409, (err as Error).message);
          }
        }
        if (c === 'interrupt' && method === 'POST') {
          return send(res, 200, { interrupted: await deps.sessions.interrupt(b) });
        }
      }
    }

    if (a === 'auth') {
      if (method === 'GET' && b === 'status') return send(res, 200, deps.auth.view());
      if (method === 'POST' && b === 'refresh') return send(res, 200, await deps.auth.refresh());
      if (method === 'POST' && b === 'logout') {
        deps.store.audit(user.id, 'auth.logout', '');
        return send(res, 200, { ok: await deps.auth.logout() });
      }
      if (method === 'POST' && b === 'login') {
        try {
          if (c === 'start') {
            deps.store.audit(user.id, 'auth.login.start', '');
            return send(res, 200, await deps.auth.loginStart(user));
          }
          if (c === 'cancel') {
            const body = await readJson(req);
            await deps.auth.loginCancel(str(body.login_id, 'login_id', 128, { pattern: /^[A-Za-z0-9_-]{1,128}$/ }), user);
            return send(res, 200, { ok: true });
          }
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw new HttpError(409, (err as Error).message);
        }
      }
    }

    if (method === 'PUT' && a === 'settings' && !b && deps.setDefaults) {
      const body = await readJson(req);
      const patch: { model?: string | null; effort?: string | null } = {};
      if (body.default_model !== undefined) patch.model = body.default_model === null || body.default_model === '' ? null : str(body.default_model, 'default_model', 100, { pattern: MODEL_RE });
      if (body.default_effort !== undefined) {
        if (body.default_effort !== null && body.default_effort !== '' && !EFFORTS.has(String(body.default_effort))) throw new HttpError(400, 'default_effort is invalid');
        patch.effort = body.default_effort ? String(body.default_effort) : null;
      }
      deps.setDefaults(patch);
      deps.store.audit(user.id, 'settings.defaults', JSON.stringify(patch));
      return send(res, 200, { ok: true, ...(deps.newSessionDefaults?.() ?? {}) });
    }

    if (method === 'GET' && a === 'models' && !b) {
      try {
        return send(res, 200, await deps.models.list());
      } catch (err) {
        throw new HttpError(503, (err as Error).message);
      }
    }

    throw new HttpError(404, 'not found');
  }

  // ---- WebSocket ----
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const reject = (code: number) => {
      socket.write(`HTTP/1.1 ${code} Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    const auth = authenticate(req, deps.access);
    if (!auth.ok) return reject(auth.status);
    const url = new URL(req.url ?? '/', 'http://local');
    if (url.pathname.replace(/\/{2,}/g, '/') !== '/api/ws') return reject(404);
    const ticket = url.searchParams.get('ticket') ?? '';
    if (!tickets.consume(ticket, auth.user.id)) return reject(403);
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, auth.user));
  });

  function onConnection(ws: WebSocket, user: IngressUser): void {
    const client = { ws, user, alive: true, viewing: null as string | null };
    clients.add(client);
    ws.on('pong', () => (client.alive = true));
    ws.on('close', () => {
      clients.delete(client);
      const id = client.viewing;
      client.viewing = null;
      if (id && !isViewed(id)) for (const fn of presenceListeners) fn(id, false);
    });
    ws.on('message', (raw) => {
      let msg: { type?: string; last_seq?: unknown; session_id?: unknown };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg.type === 'ping') return ws.send(JSON.stringify({ type: 'pong' }));
      if (msg.type === 'presence') {
        const id = typeof msg.session_id === 'string' && UUIDISH.test(msg.session_id) && deps.store.getSession(msg.session_id) ? msg.session_id : null;
        return setViewing(client, id);
      }
      if (msg.type === 'hello') {
        const last = Number(msg.last_seq ?? 0);
        const minSeq = deps.store.minSeq();
        if (!Number.isInteger(last) || last < 0 || (last > 0 && minSeq > 0 && last < minSeq - 1)) {
          // Retention passed the client's position: it must reload a snapshot via REST.
          return ws.send(JSON.stringify({ type: 'reset', min_seq: minSeq }));
        }
        // eventsSince is synchronous, so no live event can interleave with the replay.
        let after = last;
        for (;;) {
          const batch = deps.store.eventsSince(after, { limit: 2000 });
          for (const e of batch) ws.send(JSON.stringify({ type: 'event', event: eventDto(e) }));
          if (batch.length < 2000) break;
          after = batch[batch.length - 1]!.seq;
        }
        ws.send(JSON.stringify({ type: 'ready', max_seq: deps.store.maxSeq(), auth: deps.auth.view() }));
      }
    });
  }

  const heartbeat = setInterval(() => {
    for (const c of clients) {
      if (!c.alive) {
        c.ws.terminate();
        clients.delete(c);
        const id = c.viewing;
        c.viewing = null;
        if (id && !isViewed(id)) for (const fn of presenceListeners) fn(id, false);
        continue;
      }
      c.alive = false;
      c.ws.ping();
    }
  }, 25_000);
  heartbeat.unref();
  server.on('close', () => clearInterval(heartbeat));

  // Exposed for main.ts: push non-persisted messages (auth state, login output).
  (server as http.Server & { hca?: unknown }).hca = {
    broadcast,
    toUser: (userId: string, msg: unknown) => broadcast(msg, (id) => id === userId),
    isViewed,
    onPresence: (fn: (sessionId: string, watched: boolean) => void) => presenceListeners.push(fn),
  } satisfies AppPush;
  return server;
}

export type AppPush = {
  broadcast: (msg: unknown) => void;
  toUser: (userId: string, msg: unknown) => void;
  /** True while some client has this chat open on a visible page. */
  isViewed: (sessionId: string) => boolean;
  /** Called when a chat gains its first or loses its last visible viewer. */
  onPresence: (fn: (sessionId: string, watched: boolean) => void) => void;
};
export function pushOf(server: http.Server): AppPush {
  return (server as http.Server & { hca: AppPush }).hca;
}
