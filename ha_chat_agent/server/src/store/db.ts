import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export type SessionRow = {
  id: string;
  title: string;
  model: string | null;
  sdk_session_id: string | null;
  state: string;
  created_at: number;
  updated_at: number;
  effort?: string | null;
  mode?: string | null;
};

export type TurnRow = {
  id: string;
  session_id: string;
  client_msg_id: string;
  text: string;
  state: 'queued' | 'running' | 'done' | 'error' | 'interrupted' | 'cancelled';
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  meta?: string | null;
};

export type EventRow = {
  seq: number;
  session_id: string;
  turn_id: string | null;
  type: string;
  payload: string;
  created_at: number;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  model TEXT,
  sdk_session_id TEXT,
  state TEXT NOT NULL DEFAULT 'idle',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  client_msg_id TEXT NOT NULL UNIQUE,
  text TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS turns_state ON turns(state, created_at);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  turn_id TEXT,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_session ON events(session_id, seq);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  user_id TEXT,
  action TEXT NOT NULL,
  detail TEXT
);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_id TEXT,
  tool TEXT NOT NULL,
  tier TEXT NOT NULL,
  args_hash TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  decision TEXT,
  decided_by TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE TABLE IF NOT EXISTS grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS grants_lookup ON grants(session_id, tool, scope_key);
CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_id TEXT,
  tool TEXT NOT NULL,
  tier TEXT NOT NULL,
  args_hash TEXT NOT NULL,
  mutating INTEGER NOT NULL,
  state TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE TABLE IF NOT EXISTS checkpoints (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  created_at INTEGER NOT NULL,
  note TEXT NOT NULL,
  files TEXT NOT NULL,
  state TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS shortcuts (
  id TEXT PRIMARY KEY,
  sort INTEGER NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage_turns (
  turn_id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  cached_input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_day ON usage_turns(day);
CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  mime TEXT NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  received INTEGER NOT NULL,
  sha256 TEXT,
  state TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
`;

export type ToolCallRow = { id: string; session_id: string; turn_id: string | null; tool: string; tier: string; args_hash: string; mutating: number; state: string; started_at: number; ended_at: number | null };
export type CheckpointRow = { id: string; session_id: string | null; created_at: number; note: string; files: string; state: string };
export type UploadRow = { id: string; session_id: string; kind: string; mime: string; name: string; size: number; received: number; sha256: string | null; state: string; meta: string; created_at: number };

export class Store {
  readonly db: DatabaseSync;

  private readonly now: () => number;

  constructor(file: string, now: () => number = Date.now) {
    this.now = now;
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Additive migrations for databases created by older versions. */
  private migrate(): void {
    const cols = (table: string) => new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    if (!cols('turns').has('meta')) this.db.exec("ALTER TABLE turns ADD COLUMN meta TEXT NOT NULL DEFAULT '{}'");
    if (!cols('sessions').has('effort')) this.db.exec('ALTER TABLE sessions ADD COLUMN effort TEXT');
    if (!cols('sessions').has('mode')) this.db.exec('ALTER TABLE sessions ADD COLUMN mode TEXT');
  }

  close(): void {
    this.db.close();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---- kv ----
  getKv(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    return r?.value ?? null;
  }
  setKv(key: string, value: string): void {
    this.db.prepare('INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }
  setKvIfAbsent(key: string, value: string): string {
    this.db.prepare('INSERT OR IGNORE INTO kv(key, value) VALUES (?, ?)').run(key, value);
    return this.getKv(key)!;
  }

  // ---- sessions ----
  createSession(title: string, model: string | null): SessionRow {
    const t = this.now();
    const row: SessionRow = { id: randomUUID(), title, model, sdk_session_id: null, state: 'idle', created_at: t, updated_at: t };
    this.db
      .prepare('INSERT INTO sessions(id, title, model, sdk_session_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(row.id, row.title, row.model, row.sdk_session_id, row.state, row.created_at, row.updated_at);
    return row;
  }
  getSession(id: string): SessionRow | null {
    return (this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined) ?? null;
  }
  listSessions(query?: string, limit = 200): SessionRow[] {
    if (query) {
      const like = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      return this.db
        .prepare(
          `SELECT * FROM sessions WHERE title LIKE ?1 ESCAPE '\\'
             OR id IN (SELECT session_id FROM turns WHERE text LIKE ?1 ESCAPE '\\')
           ORDER BY updated_at DESC LIMIT ?2`,
        )
        .all(like, limit) as SessionRow[];
    }
    return this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?').all(limit) as SessionRow[];
  }
  updateSession(id: string, patch: Partial<Pick<SessionRow, 'title' | 'model' | 'sdk_session_id' | 'state' | 'effort' | 'mode'>>): void {
    const keys = Object.keys(patch) as Array<keyof typeof patch>;
    if (!keys.length) return;
    const sets = keys.map((k) => `${k} = ?`).join(', ');
    const vals = keys.map((k) => (patch[k] ?? null) as SQLInputValue);
    this.db.prepare(`UPDATE sessions SET ${sets}, updated_at = ? WHERE id = ?`).run(...vals, this.now(), id);
  }
  deleteSession(id: string): boolean {
    return this.tx(() => {
      this.db.prepare('DELETE FROM events WHERE session_id = ?').run(id);
      this.db.prepare('DELETE FROM grants WHERE session_id = ?').run(id);
      const r = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
      return Number(r.changes) > 0;
    });
  }

  // ---- turns ----
  /** Idempotent on client_msg_id: a resend returns the original turn. */
  createTurn(sessionId: string, clientMsgId: string, text: string, meta: Record<string, unknown> = {}): { turn: TurnRow; duplicate: boolean } {
    return this.tx(() => {
      const existing = this.db.prepare('SELECT * FROM turns WHERE client_msg_id = ?').get(clientMsgId) as TurnRow | undefined;
      if (existing) {
        if (existing.session_id !== sessionId) throw new Error('client_msg_id already used in another session');
        return { turn: existing, duplicate: true };
      }
      const turn: TurnRow = {
        id: randomUUID(),
        session_id: sessionId,
        client_msg_id: clientMsgId,
        text,
        state: 'queued',
        created_at: this.now(),
        started_at: null,
        ended_at: null,
        meta: JSON.stringify(meta),
      };
      this.db
        .prepare('INSERT INTO turns(id, session_id, client_msg_id, text, state, created_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(turn.id, turn.session_id, turn.client_msg_id, turn.text, turn.state, turn.created_at, turn.meta!);
      return { turn, duplicate: false };
    });
  }
  getTurn(id: string): TurnRow | null {
    return (this.db.prepare('SELECT * FROM turns WHERE id = ?').get(id) as TurnRow | undefined) ?? null;
  }
  setTurnState(id: string, state: TurnRow['state']): void {
    const t = this.now();
    if (state === 'running') this.db.prepare('UPDATE turns SET state = ?, started_at = ? WHERE id = ?').run(state, t, id);
    else if (state === 'queued') this.db.prepare('UPDATE turns SET state = ? WHERE id = ?').run(state, id);
    else this.db.prepare('UPDATE turns SET state = ?, ended_at = ? WHERE id = ?').run(state, t, id);
  }
  /** Oldest queued turn per session, excluding sessions that already have a running turn. */
  queuedTurns(): TurnRow[] {
    return this.db
      .prepare(
        `SELECT t.* FROM turns t
         WHERE t.state = 'queued'
           AND NOT EXISTS (SELECT 1 FROM turns r WHERE r.session_id = t.session_id AND r.state = 'running')
           AND t.rowid = (SELECT q.rowid FROM turns q WHERE q.session_id = t.session_id AND q.state = 'queued'
                          ORDER BY q.created_at, q.rowid LIMIT 1)
         ORDER BY t.created_at, t.rowid`,
      )
      .all() as TurnRow[];
  }
  turnsInState(state: TurnRow['state']): TurnRow[] {
    return this.db.prepare('SELECT * FROM turns WHERE state = ?').all(state) as TurnRow[];
  }

  // ---- events ----
  appendEvent(sessionId: string, turnId: string | null, type: string, payload: unknown): EventRow {
    const created_at = this.now();
    const json = JSON.stringify(payload ?? {});
    const r = this.db
      .prepare('INSERT INTO events(session_id, turn_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(sessionId, turnId, type, json, created_at);
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(created_at, sessionId);
    return { seq: Number(r.lastInsertRowid), session_id: sessionId, turn_id: turnId, type, payload: json, created_at };
  }
  eventsSince(afterSeq: number, opts: { sessionId?: string; limit?: number } = {}): EventRow[] {
    const limit = Math.min(opts.limit ?? 2000, 5000);
    if (opts.sessionId) {
      return this.db
        .prepare('SELECT * FROM events WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?')
        .all(opts.sessionId, afterSeq, limit) as EventRow[];
    }
    return this.db.prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(afterSeq, limit) as EventRow[];
  }
  /** Final assistant text of one turn (assistant_message events, in order). */
  turnAssistantText(turnId: string): string {
    const rows = this.db.prepare("SELECT payload FROM events WHERE turn_id = ? AND type = 'assistant_message' ORDER BY seq").all(turnId) as Array<{ payload: string }>;
    return rows.map((r) => String((JSON.parse(r.payload) as { text?: unknown }).text ?? '')).join('\n');
  }
  /** Smallest retained seq (0 when empty). Clients behind this need a snapshot. */
  minSeq(): number {
    const r = this.db.prepare('SELECT MIN(seq) AS m FROM events').get() as { m: number | null };
    return r.m ?? 0;
  }
  maxSeq(): number {
    const r = this.db.prepare('SELECT MAX(seq) AS m FROM events').get() as { m: number | null };
    return r.m ?? 0;
  }
  pruneEvents(retentionDays: number): number {
    const cutoff = this.now() - retentionDays * 86_400_000;
    return Number(this.db.prepare('DELETE FROM events WHERE created_at < ?').run(cutoff).changes);
  }

  // ---- audit (redacted summaries only) ----
  audit(userId: string | null, action: string, detail: string): void {
    this.db.prepare('INSERT INTO audit(ts, user_id, action, detail) VALUES (?, ?, ?, ?)').run(this.now(), userId, action, detail);
  }

  // ---- approvals / grants ----
  insertApproval(a: { id: string; session_id: string; turn_id: string | null; tool: string; tier: string; args_hash: string; scope_key: string; expires_at: number }): void {
    this.db
      .prepare('INSERT INTO approvals(id, session_id, turn_id, tool, tier, args_hash, scope_key, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(a.id, a.session_id, a.turn_id, a.tool, a.tier, a.args_hash, a.scope_key, this.now(), a.expires_at);
  }
  /** Atomic: only a pending, unexpired-by-state row can be decided, exactly once. */
  decideApproval(id: string, state: string, by: string | null, decision: string): boolean {
    const r = this.db
      .prepare("UPDATE approvals SET state = ?, decided_by = ?, decision = ?, decided_at = ? WHERE id = ? AND state = 'pending'")
      .run(state, by, decision, this.now(), id);
    return Number(r.changes) === 1;
  }
  expireStaleApprovals(): number {
    return Number(this.db.prepare("UPDATE approvals SET state = 'cancelled', decided_at = ? WHERE state = 'pending'").run(this.now()).changes);
  }
  insertGrant(sessionId: string, tool: string, scopeKey: string, expiresAt: number, by: string): void {
    this.db.prepare('INSERT INTO grants(session_id, tool, scope_key, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(sessionId, tool, scopeKey, expiresAt, by, this.now());
  }
  findGrant(sessionId: string, tool: string, scopeKey: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM grants WHERE session_id = ? AND tool = ? AND scope_key = ? AND expires_at > ? LIMIT 1').get(sessionId, tool, scopeKey, this.now());
  }

  // ---- tool calls (in-doubt tracking) ----
  startToolCall(c: { id: string; session_id: string; turn_id: string | null; tool: string; tier: string; args_hash: string; mutating: boolean }): void {
    this.db
      .prepare("INSERT INTO tool_calls(id, session_id, turn_id, tool, tier, args_hash, mutating, state, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'started', ?)")
      .run(c.id, c.session_id, c.turn_id, c.tool, c.tier, c.args_hash, c.mutating ? 1 : 0, this.now());
  }
  endToolCall(id: string, state: 'ok' | 'error' | 'denied'): void {
    this.db.prepare('UPDATE tool_calls SET state = ?, ended_at = ? WHERE id = ?').run(state, this.now(), id);
  }
  /** Calls that were sent but never returned (process died). Marks them in_doubt. */
  markInDoubt(): ToolCallRow[] {
    const rows = this.db.prepare("SELECT * FROM tool_calls WHERE state = 'started'").all() as ToolCallRow[];
    this.db.prepare("UPDATE tool_calls SET state = 'in_doubt', ended_at = ? WHERE state = 'started'").run(this.now());
    return rows;
  }

  // ---- checkpoints ----
  insertCheckpoint(c: { id: string; session_id: string | null; note: string; files: string[] }): void {
    this.db.prepare("INSERT INTO checkpoints(id, session_id, created_at, note, files, state) VALUES (?, ?, ?, ?, ?, 'active')").run(c.id, c.session_id, this.now(), c.note, JSON.stringify(c.files));
  }
  listCheckpoints(limit = 100): CheckpointRow[] {
    return this.db.prepare('SELECT * FROM checkpoints ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit) as CheckpointRow[];
  }
  getCheckpoint(id: string): CheckpointRow | null {
    return (this.db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(id) as CheckpointRow | undefined) ?? null;
  }
  setCheckpointState(id: string, state: string): void {
    this.db.prepare('UPDATE checkpoints SET state = ? WHERE id = ?').run(state, id);
  }
  pruneCheckpoints(keep: number): CheckpointRow[] {
    const old = this.db.prepare('SELECT * FROM checkpoints ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?').all(keep) as CheckpointRow[];
    for (const c of old) this.db.prepare('DELETE FROM checkpoints WHERE id = ?').run(c.id);
    return old;
  }

  // ---- shortcuts ----
  listShortcuts(): Array<{ id: string; sort: number; data: string; updated_at: number }> {
    return this.db.prepare('SELECT * FROM shortcuts ORDER BY sort, rowid').all() as Array<{ id: string; sort: number; data: string; updated_at: number }>;
  }
  replaceShortcuts(items: Array<{ id: string; data: string }>): void {
    this.tx(() => {
      this.db.exec('DELETE FROM shortcuts');
      const ins = this.db.prepare('INSERT INTO shortcuts(id, sort, data, updated_at) VALUES (?, ?, ?, ?)');
      items.forEach((it, i) => ins.run(it.id, i, it.data, this.now()));
    });
  }

  // ---- usage (deduplicated per turn) ----
  recordUsage(u: { turn_id: string; day: string; model: string; input: number; cached: number; output: number }): boolean {
    const r = this.db
      .prepare('INSERT OR IGNORE INTO usage_turns(turn_id, day, model, input_tokens, cached_input_tokens, output_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(u.turn_id, u.day, u.model, u.input, u.cached, u.output, this.now());
    return Number(r.changes) === 1;
  }
  usageForDay(day: string): Array<{ model: string; input: number; cached: number; output: number; turns: number }> {
    return this.db
      .prepare('SELECT model, SUM(input_tokens) AS input, SUM(cached_input_tokens) AS cached, SUM(output_tokens) AS output, COUNT(*) AS turns FROM usage_turns WHERE day = ? GROUP BY model')
      .all(day) as Array<{ model: string; input: number; cached: number; output: number; turns: number }>;
  }

  // ---- uploads ----
  insertUpload(u: Omit<UploadRow, 'created_at' | 'received' | 'sha256' | 'state' | 'meta'>): void {
    this.db
      .prepare("INSERT INTO uploads(id, session_id, kind, mime, name, size, received, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, 'receiving', ?)")
      .run(u.id, u.session_id, u.kind, u.mime, u.name, u.size, this.now());
  }
  getUpload(id: string): UploadRow | null {
    return (this.db.prepare('SELECT * FROM uploads WHERE id = ?').get(id) as UploadRow | undefined) ?? null;
  }
  updateUpload(id: string, patch: Partial<Pick<UploadRow, 'received' | 'sha256' | 'state' | 'meta' | 'mime' | 'kind'>>): void {
    const keys = Object.keys(patch) as Array<keyof typeof patch>;
    if (!keys.length) return;
    this.db.prepare(`UPDATE uploads SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => patch[k] as SQLInputValue), id);
  }
  listUploads(sessionId: string): UploadRow[] {
    return this.db.prepare('SELECT * FROM uploads WHERE session_id = ? ORDER BY created_at').all(sessionId) as UploadRow[];
  }
  uploadsOlderThan(ts: number): UploadRow[] {
    return this.db.prepare('SELECT * FROM uploads WHERE created_at < ?').all(ts) as UploadRow[];
  }
  totalUploadBytes(): number {
    const r = this.db.prepare('SELECT COALESCE(SUM(received), 0) AS n FROM uploads').get() as { n: number };
    return r.n;
  }
  deleteUpload(id: string): void {
    this.db.prepare('DELETE FROM uploads WHERE id = ?').run(id);
  }
}
