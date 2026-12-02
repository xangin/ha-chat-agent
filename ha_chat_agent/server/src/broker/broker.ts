import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Store } from '../store/db.ts';
import { HaMcpClient, resultText, type McpTool } from '../mcp/haClient.ts';
import { classify, decide, exposureTier, maxTier, type ChatMode, type Classification, type PermissionMode, type Tier } from '../policy/policy.ts';
import { ApprovalBook, argsHash, type ApprovalCard } from '../policy/approvals.ts';
import { ConfigFiles, Checkpoints, PathError, applyEdits, atomicWrite, checkYaml, maskInlineSecrets, sha256, unifiedDiff, type Edit } from '../config/files.ts';
import { parseConfigCheck, type ConfigCheck } from './configCheck.ts';
import { redact } from '../shared/redact.ts';
import { logger } from '../shared/log.ts';

const log = logger('broker');

export const RESULT_LIMIT = 64 * 1024;
const PREVIEW_LIMIT = 2_000;
const RELOAD_TARGETS = /^(automation|script|scene|template|group|input_boolean|input_number|input_select|input_text|input_datetime|input_button|timer|counter|schedule|zone|person|themes|custom_templates|homeassistant|core|all|[a-z_][a-z0-9_]*)$/;

export type BrokerDeps = {
  store: Store;
  ha: HaMcpClient;
  approvals: ApprovalBook;
  files: ConfigFiles | null;
  checkpoints: Checkpoints;
  mode: () => PermissionMode;
  /** Current mode of a chat (auto / bypass / ask / plan). */
  chatMode: (sessionId: string) => ChatMode;
  /** Maintenance mode whitelist: tool names or `domain.service`. */
  maintenanceAllow: string[];
  highRiskEntities: string[];
  /** Persist + broadcast an event for a session (SessionManager.record). */
  record: (sessionId: string, turnId: string | null, type: string, payload: unknown) => void;
  /** Turn currently running in a session (null when idle). */
  currentTurn: (sessionId: string) => string | null;
};

type CallCtx = { sessionId: string; turnId: string | null };

type ToolOut = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const text = (t: string, isError = false): ToolOut => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

function truncate(s: string, limit: number): string {
  if (s.length <= limit) return s;
  return `${s.slice(0, limit)}\n…[truncated ${s.length - limit} characters; narrow the query]`;
}

function preview(v: unknown, limit = 600): string {
  return truncate(redact(typeof v === 'string' ? v : JSON.stringify(v ?? {}, null, 1)), limit);
}

/** Local tools implemented by the add-on (direct HA config file access, decision D3). */
const LOCAL_TOOLS: Tool[] = [
  {
    name: 'config_list',
    description: 'List files in the Home Assistant config folder (secrets, .storage, databases and keys are hidden).',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Folder relative to the HA config root. Default: root.' }, recursive: { type: 'boolean' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'config_read',
    description: 'Read a text file from the HA config folder. Returns the content and its sha256 (pass it as expected_sha256 when editing). Inline credentials are masked.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, start_line: { type: 'integer', minimum: 1 }, max_lines: { type: 'integer', minimum: 1, maximum: 5000 } }, required: ['path'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'config_search',
    description: 'Search text in HA config files (YAML, Jinja, etc.). Case-insensitive.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, path: { type: 'string' }, regex: { type: 'boolean' } }, required: ['query'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'config_edit',
    description:
      'Change ONE file in the HA config folder. mode=preview: only returns the diff and a YAML syntax check (no write). mode=write_validate: after user approval, backs up, writes, and runs the real HA config check; never reloads (restores the file if the check fails). mode=apply_reload: same, then reloads reload_target if the check passes. Give either `edits` (exact old_string/new_string replacements) or full `content`. expected_sha256 (from config_read) is required for existing files.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        mode: { type: 'string', enum: ['preview', 'write_validate', 'apply_reload'] },
        edits: { type: 'array', items: { type: 'object', properties: { old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } }, required: ['old_string', 'new_string'] } },
        content: { type: 'string' },
        expected_sha256: { type: 'string' },
        reload_target: { type: 'string', description: 'For apply_reload: smallest ha_reload_core target, e.g. automation, script, scene, template, group.' },
        summary: { type: 'string', description: 'One line for the user: what and why.' },
      },
      required: ['path', 'mode', 'summary'],
    },
  },
  {
    name: 'config_checkpoints',
    description: 'List recent checkpoints (backups taken before each config_edit / restore).',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'config_restore',
    description: 'Restore one file from a checkpoint (with user approval), then run the HA config check. Refuses if the file changed again after that checkpoint.',
    inputSchema: {
      type: 'object',
      properties: { checkpoint_id: { type: 'string' }, path: { type: 'string' }, mode: { type: 'string', enum: ['write_validate', 'apply_reload'] }, reload_target: { type: 'string' } },
      required: ['checkpoint_id', 'path', 'mode'],
    },
  },
  {
    name: 'ha_config_check',
    description: 'Run the real Home Assistant configuration check (HA Core check_config) and return valid/invalid with errors. Read-only: changes nothing, never reloads or restarts. Use it whenever the user asks to check/validate the HA configuration.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'ha_status',
    description: 'Status of the connection to the HA-MCP server, the permission mode and which HA tools are available or blocked.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
];

const LOCAL_NAMES = new Set(LOCAL_TOOLS.map((t) => t.name));

/**
 * The only MCP server Codex sees. It runs inside the add-on's Node process on
 * 127.0.0.1 with an unguessable per-session path. Every HA-MCP call goes
 * through policy → (approval card) → HA-MCP → truncation/redaction → audit.
 * The HA-MCP secret URL never leaves this process.
 */
export class Broker {
  private readonly deps: BrokerDeps;
  private readonly tokens = new Map<string, string>(); // token -> sessionId
  private readonly bySession = new Map<string, string>(); // sessionId -> token
  private readonly turnFlags = new Map<string, { validateOnly: boolean }>();
  private lastCheck: (ConfigCheck & { at: number }) | null = null;
  private lock: Promise<unknown> = Promise.resolve();
  private server: http.Server | null = null;
  private port = 0;

  constructor(deps: BrokerDeps) {
    this.deps = deps;
  }

  async listen(): Promise<number> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    // Long approval waits keep a request open; don't let Node time it out.
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 30_000;
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as { port: number }).port;
    log.info(`broker listening on 127.0.0.1:${this.port}`);
    return this.port;
  }

  close(): void {
    this.server?.close();
  }

  /** URL Codex uses for this session. The token is the only credential. */
  urlFor(sessionId: string): string {
    let token = this.bySession.get(sessionId);
    if (!token) {
      token = randomBytes(24).toString('hex');
      this.bySession.set(sessionId, token);
      this.tokens.set(token, sessionId);
    }
    return `http://127.0.0.1:${this.port}/mcp/${token}`;
  }

  forgetSession(sessionId: string): void {
    const t = this.bySession.get(sessionId);
    if (t) this.tokens.delete(t);
    this.bySession.delete(sessionId);
  }

  endTurn(turnId: string): void {
    this.turnFlags.delete(turnId);
  }

  private sessionForToken(token: string): string | null {
    for (const [t, s] of this.tokens) {
      const a = Buffer.from(t);
      const b = Buffer.from(token);
      if (a.length === b.length && timingSafeEqual(a, b)) return s;
    }
    return null;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const m = /^\/mcp\/([0-9a-f]{48})\/?$/.exec(req.url ?? '');
    const sessionId = m ? this.sessionForToken(m[1]!) : null;
    // Only loopback, only known tokens.
    if (!sessionId || !['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket.remoteAddress ?? '')) {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' }).end();
      return;
    }
    const server = this.mcpServer(sessionId);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      log.warn('broker request failed', redact(String(err)));
      if (!res.headersSent) res.writeHead(500).end();
    }
  }

  private mcpServer(sessionId: string): Server {
    const server = new Server({ name: 'ha_chat_agent', version: '1' }, { capabilities: { tools: { listChanged: false } } });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools = this.exposedTools();
      log.info(`tools/list for session ${sessionId.slice(0, 8)}: ${tools.length} tools`);
      return { tools };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const ctx = { sessionId, turnId: this.deps.currentTurn(sessionId) };
      const name = request.params.name;
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      return this.call(ctx, name, args);
    });
    return server;
  }

  /** Tools Codex may see. X tools are never listed; read_only lists only R tools. */
  exposedTools(): Tool[] {
    const mode = this.deps.mode();
    const local = LOCAL_TOOLS.filter((t) => {
      if (t.name.startsWith('config_') && !this.deps.files) return false;
      if (mode === 'read_only' && (t.name === 'config_restore')) return false;
      return true;
    });
    const ha = this.deps.ha.listTools().filter((t) => {
      const tier = exposureTier(t.name);
      if (tier === 'X' || LOCAL_NAMES.has(t.name)) return false;
      if (mode === 'read_only') return tier === 'R';
      return true;
    });
    return [...local, ...ha.map((t) => ({ name: t.name, description: t.description.slice(0, 4000), inputSchema: t.inputSchema as Tool['inputSchema'], ...(t.annotations ? { annotations: t.annotations } : {}) }))];
  }

  /** Tools blocked by policy (for the capability page). */
  toolMatrix(): Array<{ name: string; tier: Tier; exposed: boolean; changed: boolean }> {
    const mode = this.deps.mode();
    return this.deps.ha.listTools().map((t) => {
      const tier = exposureTier(t.name);
      return { name: t.name, tier, exposed: tier !== 'X' && (mode !== 'read_only' || tier === 'R'), changed: this.schemaChanged(t) };
    });
  }

  /** First-seen schema hash is the approved baseline; a later different hash forces confirmation. */
  schemaChanged(t: McpTool): boolean {
    const key = `schema:${t.name}`;
    const base = this.deps.store.getKv(key);
    if (base === null) {
      this.deps.store.setKv(key, t.schemaHash);
      return false;
    }
    return base !== t.schemaHash;
  }

  acceptSchemas(): number {
    let n = 0;
    for (const t of this.deps.ha.listTools()) {
      if (this.deps.store.getKv(`schema:${t.name}`) !== t.schemaHash) {
        this.deps.store.setKv(`schema:${t.name}`, t.schemaHash);
        n++;
      }
    }
    return n;
  }

  // ------------------------------------------------------------------ calls

  async call(ctx: CallCtx, name: string, args: Record<string, unknown>): Promise<ToolOut> {
    log.info(`tool call ${name} (session ${ctx.sessionId.slice(0, 8)})`);
    try {
      if (LOCAL_NAMES.has(name)) {
        // config_edit / config_restore emit their own cards (after the approval).
        if (name === 'config_restore' || (name === 'config_edit' && args.mode !== 'preview')) return await this.callLocal(ctx, name, args);
        const callId = randomBytes(8).toString('hex');
        const started = this.emitStart(ctx, callId, name, 'R', args);
        try {
          const r = await this.callLocal(ctx, name, args);
          this.emitEnd(ctx, callId, name, started, !r.isError, r.content[0]?.text ?? '');
          return r;
        } catch (err) {
          const msg = err instanceof PathError ? err.message : redact(String((err as Error)?.message ?? err)).slice(0, 500);
          this.emitEnd(ctx, callId, name, started, false, msg);
          return text(`Error: ${msg}`, true);
        }
      }
      return await this.callHa(ctx, name, args);
    } catch (err) {
      const msg = err instanceof PathError ? err.message : redact(String((err as Error)?.message ?? err)).slice(0, 500);
      return text(`Error: ${msg}`, true);
    }
  }

  private emitStart(ctx: CallCtx, callId: string, tool: string, tier: Tier, args: unknown): number {
    this.deps.record(ctx.sessionId, ctx.turnId, 'tool_started', { call_id: callId, tool, tier, args_preview: preview(args) });
    return Date.now();
  }

  private emitEnd(ctx: CallCtx, callId: string, tool: string, started: number, ok: boolean, out: string, extra: Record<string, unknown> = {}): void {
    this.deps.record(ctx.sessionId, ctx.turnId, 'tool_finished', { call_id: callId, tool, ok, duration_ms: Date.now() - started, result_preview: truncate(redact(out), PREVIEW_LIMIT), ...extra });
  }

  private denied(ctx: CallCtx, tool: string, tier: Tier, reason: string, args: unknown): ToolOut {
    this.deps.record(ctx.sessionId, ctx.turnId, 'tool_denied', { kind: 'policy', tool, tier, summary: `${tool}: ${reason}`, args_preview: preview(args, 300) });
    this.deps.store.audit(null, 'tool.denied', `${ctx.sessionId} ${tool} ${reason}`);
    if (reason === 'plan_mode') return text('Not executed: this chat is in plan mode (read-only). Finish investigating, then present a clear step-by-step plan and tell the user to switch the chat to 自動 or 核准 to carry it out.', true);
    return text(`Refused by HA Chat Agent policy (${reason}). Do not retry the same call; explain to the user what you wanted to do.`, true);
  }

  /** Ask the user. Resolves true when allowed. */
  private async ask(ctx: CallCtx, tool: string, c: Classification, card: Omit<ApprovalCard, 'tool' | 'tier' | 'reason' | 'targets'>, scopeKey: string): Promise<{ ok: boolean; by: string | null; via: string }> {
    const { id, outcome } = this.deps.approvals.request({
      sessionId: ctx.sessionId,
      turnId: ctx.turnId,
      tool,
      tier: c.tier,
      args: c.args,
      scopeKey,
      card: { ...card, tool, tier: c.tier, reason: c.reason, targets: c.targets.slice(0, 50) },
    });
    log.info(`approval ${id.slice(0, 8)} requested for ${tool} (${c.tier})`);
    const o = await outcome;
    this.deps.store.audit(o.by, `approval.${o.decision}`, `${ctx.sessionId} ${tool} ${c.tier} via ${o.via}`);
    return { ok: o.decision === 'allow', by: o.by, via: o.via };
  }

  private flags(ctx: CallCtx) {
    if (!ctx.turnId) return { validateOnly: false };
    let f = this.turnFlags.get(ctx.turnId);
    if (!f) this.turnFlags.set(ctx.turnId, (f = { validateOnly: false }));
    return f;
  }

  private async callHa(ctx: CallCtx, name: string, rawArgs: Record<string, unknown>): Promise<ToolOut> {
    const tool = this.deps.ha.listTools().find((t) => t.name === name);
    if (!tool) {
      const st = this.deps.ha.getStatus();
      if (st.state !== 'connected') return text(`HA-MCP is not available right now (${st.state}${st.lastError ? `: ${st.lastError}` : ''}). Tell the user HA operations are temporarily unavailable; do not try other ways.`, true);
      return this.denied(ctx, name, 'X', 'unknown_tool', rawArgs);
    }
    const c = classify(name, rawArgs, { highRiskEntities: this.deps.highRiskEntities });
    const mode = this.deps.mode();

    // Write & validate turn: nothing may make a change take effect.
    if (this.flags(ctx).validateOnly) {
      const applies = name === 'ha_reload_core' || name === 'ha_restart' || name === 'ha_call_service' || /^ha_config_set_/.test(name) || /_remove_|delete/.test(name);
      if (applies) return this.denied(ctx, name, c.tier, 'write_validate_turn_no_apply', rawArgs);
    }
    if (name === 'ha_restart') {
      const fresh = this.lastCheck && Date.now() - this.lastCheck.at < 5 * 60_000;
      if (!fresh || this.lastCheck?.result !== 'valid') return this.denied(ctx, name, 'H', 'restart_requires_valid_config_check_within_5_min', rawArgs);
    }

    const scopeKey = `${name}|${[...c.targets].sort().join(',')}|${name === 'ha_call_service' ? `${c.args.domain}.${c.args.service}` : ''}`;
    const granted = this.deps.approvals.hasGrant(ctx.sessionId, name, scopeKey, c.tier);
    const maintenanceAllowed =
      (c.tier === 'C' || c.tier === 'W') && (this.deps.maintenanceAllow.includes(name) || (name === 'ha_call_service' && this.deps.maintenanceAllow.includes(`${c.args.domain}.${c.args.service}`)));
    const d = decide(c, mode, { chatMode: this.deps.chatMode(ctx.sessionId), granted, maintenanceAllowed, schemaChanged: this.schemaChanged(tool) });
    if (d.action === 'deny') return this.denied(ctx, name, c.tier, d.reason, rawArgs);

    if (d.action === 'ask') {
      const ans = await this.ask(
        ctx,
        name,
        c,
        {
          title: describeCall(name, c),
          args_preview: preview(c.args, 1500),
          side_effects: sideEffects(name, c),
          reversible: reversibility(name),
        },
        scopeKey,
      );
      if (!ans.ok) return this.denied(ctx, name, c.tier, ans.via === 'user' ? 'user_denied' : `approval_${ans.via}`, rawArgs);
    }

    const callId = randomBytes(8).toString('hex');
    const mutating = c.tier !== 'R';
    this.deps.store.startToolCall({ id: callId, session_id: ctx.sessionId, turn_id: ctx.turnId, tool: name, tier: c.tier, args_hash: argsHash(name, c.args), mutating });
    const started = this.emitStart(ctx, callId, name, c.tier, c.args);
    try {
      const r = await this.deps.ha.callTool(name, c.args);
      let out = resultText(r);
      if (name === 'ha_get_system_health' && /config_check/.test(JSON.stringify(c.args))) {
        const chk = parseConfigCheck(out);
        if (chk) this.lastCheck = { ...chk, at: Date.now() };
      }
      out = truncate(redact(maskInlineSecrets(out)), RESULT_LIMIT);
      this.deps.store.endToolCall(callId, r.isError ? 'error' : 'ok');
      this.emitEnd(ctx, callId, name, started, !r.isError, out);
      this.deps.store.audit(null, 'tool.call', `${ctx.sessionId} ${name} ${c.tier} ${r.isError ? 'error' : 'ok'}`);
      return text(out, !!r.isError);
    } catch (err) {
      const msg = redact(String((err as Error)?.message ?? err)).slice(0, 500);
      // A mutating call that timed out may still have happened: never retry it automatically.
      const inDoubt = mutating && /timeout|timed out|closed|ECONNRESET|socket/i.test(msg);
      this.deps.store.endToolCall(callId, 'error');
      this.emitEnd(ctx, callId, name, started, false, msg, inDoubt ? { in_doubt: true } : {});
      return text(inDoubt ? `Result unknown (${msg}). The change MAY have been applied. Do not retry; check the actual state first and tell the user.` : `Error: ${msg}`, true);
    }
  }

  // ------------------------------------------------------------- local tools

  private requireFiles(): ConfigFiles {
    if (!this.deps.files) throw new PathError('the HA config folder is not mounted in this version');
    return this.deps.files;
  }

  private async callLocal(ctx: CallCtx, name: string, args: Record<string, unknown>): Promise<ToolOut> {
    switch (name) {
      case 'ha_config_check': {
        if (this.deps.ha.getStatus().state !== 'connected') return text('HA-MCP is not connected; the config check cannot run right now.', true);
        const chk = await this.runConfigCheck();
        return text(JSON.stringify({ result: chk.result, errors: chk.errors, warnings: chk.warnings, ...(chk.raw ? { raw: chk.raw } : {}) }, null, 1), chk.result === 'unknown');
      }
      case 'ha_status':
        return text(JSON.stringify({ mcp: this.deps.ha.getStatus(), permission_mode: this.deps.mode(), chat_mode: this.deps.chatMode(ctx.sessionId), config_folder: !!this.deps.files, tools: this.toolMatrix().filter((t) => !t.exposed).map((t) => `${t.name} (blocked)`) }, null, 1));
      case 'config_list': {
        const files = this.requireFiles().list(String(args.path ?? ''), { recursive: !!args.recursive, limit: 800 });
        return text(truncate(files.map((f) => (f.type === 'dir' ? `${f.path}/` : `${f.path}  ${f.size ?? ''}`)).join('\n') || '(empty)', RESULT_LIMIT));
      }
      case 'config_read': {
        const f = this.requireFiles().read(String(args.path ?? ''));
        const lines = f.content.split('\n');
        const start = Math.max(1, Number(args.start_line ?? 1) || 1);
        const count = Math.min(5000, Math.max(1, Number(args.max_lines ?? 2000) || 2000));
        const slice = lines.slice(start - 1, start - 1 + count).map((l, i) => `${String(start + i).padStart(5)}\t${l}`).join('\n');
        const header = `path: ${f.rel}\nsha256: ${f.sha256}\nlines: ${lines.length}${start > 1 || start - 1 + count < lines.length ? ` (showing ${start}-${Math.min(lines.length, start - 1 + count)})` : ''}\n---\n`;
        return text(truncate(header + redact(maskInlineSecrets(slice)), RESULT_LIMIT));
      }
      case 'config_search': {
        const hits = this.requireFiles().search(String(args.query ?? ''), { dir: args.path ? String(args.path) : undefined, regex: !!args.regex });
        return text(truncate(hits.map((h) => `${h.path}:${h.line}: ${redact(maskInlineSecrets(h.text))}`).join('\n') || 'no matches', RESULT_LIMIT));
      }
      case 'config_checkpoints': {
        const rows = this.deps.store.listCheckpoints(30);
        return text(rows.map((r) => `${r.id}  ${new Date(r.created_at).toISOString()}  ${r.state}  ${JSON.parse(r.files).join(', ')}  ${r.note}`).join('\n') || 'no checkpoints');
      }
      case 'config_edit':
        return this.configEdit(ctx, args);
      case 'config_restore':
        return this.configRestore(ctx, args);
    }
    return text('unknown tool', true);
  }

  /** Serializes all HA config changes. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  private async configEdit(ctx: CallCtx, args: Record<string, unknown>): Promise<ToolOut> {
    const files = this.requireFiles();
    const mode = String(args.mode ?? 'preview');
    if (!['preview', 'write_validate', 'apply_reload'].includes(mode)) throw new PathError('mode must be preview, write_validate or apply_reload');
    const target = files.resolve(String(args.path ?? ''), 'write');
    const before = target.exists ? files.read(target.rel).content : null;
    const beforeHash = before === null ? null : sha256(before);
    if (before !== null && args.expected_sha256 !== beforeHash) {
      throw new PathError(args.expected_sha256 ? 'the file changed since you read it (sha256 mismatch); read it again' : 'expected_sha256 is required for existing files; call config_read first');
    }
    let after: string;
    if (typeof args.content === 'string') after = args.content;
    else if (Array.isArray(args.edits)) {
      if (before === null) throw new PathError('the file does not exist; give full content');
      after = applyEdits(before, args.edits as Edit[]);
    } else throw new PathError('give either edits or content');
    if (Buffer.byteLength(after) > 1024 * 1024) throw new PathError('new content is larger than 1 MB');
    if (after === before) return text('No change: the new content is identical.');
    const diff = unifiedDiff(target.rel, before, after);
    const syntax = checkYaml(target.rel, after);
    const summary = String(args.summary ?? '').slice(0, 300);
    const reloadTarget = mode === 'apply_reload' ? String(args.reload_target ?? '') : '';
    if (mode === 'apply_reload' && !RELOAD_TARGETS.test(reloadTarget)) throw new PathError('apply_reload needs a valid reload_target (e.g. automation, script, scene, template, group)');

    if (mode === 'preview') {
      return text(`Preview only (nothing written).\nYAML syntax: ${syntax.ok ? 'ok' : `ERRORS:\n${syntax.errors.join('\n')}`}\n\n${truncate(redact(maskInlineSecrets(diff)), RESULT_LIMIT)}`);
    }
    if (!syntax.ok) return text(`Not written: YAML syntax errors:\n${syntax.errors.join('\n')}`, true);
    if (this.deps.mode() === 'read_only') return this.denied(ctx, 'config_edit', 'W', 'read_only_mode', { path: target.rel });
    if (this.flags(ctx).validateOnly && mode === 'apply_reload') return this.denied(ctx, 'config_edit', 'W', 'write_validate_turn_no_apply', { path: target.rel });
    const st = this.deps.ha.getStatus();
    if (st.state !== 'connected') return text('Not written: HA-MCP is not connected, so the real HA config check cannot run. Use mode=preview or try later.', true);

    const tier: Tier = reloadTarget === 'all' || reloadTarget === 'core' ? 'H' : 'W';
    const c: Classification = { tier, reason: mode, targets: [target.rel, ...(reloadTarget ? [`reload:${reloadTarget}`] : [])], args: { path: target.rel, mode, reload_target: reloadTarget, sha: sha256(after) } };
    const gate = decide(c, this.deps.mode(), { chatMode: this.deps.chatMode(ctx.sessionId) });
    if (gate.action === 'deny') return this.denied(ctx, 'config_edit', tier, gate.reason, { path: target.rel });
    const ans = gate.action === 'allow' ? { ok: true, via: gate.reason } : await this.ask(
      ctx,
      'config_edit',
      c,
      {
        title: `${mode === 'apply_reload' ? '寫入並重新載入' : '寫入並檢查（不重新載入）'}：${target.rel}${summary ? ` — ${summary}` : ''}`,
        args_preview: summary,
        diff: truncate(redact(maskInlineSecrets(diff)), 60_000),
        side_effects:
          mode === 'apply_reload'
            ? `寫入檔案 → HA 設定檢查 → 通過才執行 ha_reload_core(${reloadTarget})`
            : '寫入檔案 → HA 設定檢查；不 reload、不 restart。檢查失敗會自動還原。',
        reversible: '修改前會建立 checkpoint，可用 config_restore 還原',
      },
      // A config grant is bound to the exact resulting content: no reuse for other edits.
      `config_edit|${target.rel}|${sha256(after)}`,
    );
    if (!ans.ok) return this.denied(ctx, 'config_edit', tier, ans.via === 'user' ? 'user_denied' : `approval_${ans.via}`, { path: target.rel });
    if (mode === 'write_validate') this.flags(ctx).validateOnly = true;

    return this.exclusive(() => this.writeCheckReload(ctx, { rel: target.rel, abs: target.abs, before, beforeHash, after, mode, reloadTarget, note: summary || `edit ${target.rel}` }));
  }

  private async writeCheckReload(
    ctx: CallCtx,
    w: { rel: string; abs: string; before: string | null; beforeHash: string | null; after: string; mode: string; reloadTarget: string; note: string; restoredFrom?: string },
  ): Promise<ToolOut> {
    const files = this.requireFiles();
    const callId = randomBytes(8).toString('hex');
    const started = this.emitStart(ctx, callId, w.restoredFrom ? 'config_restore' : 'config_edit', 'W', { path: w.rel, mode: w.mode, reload_target: w.reloadTarget });
    // Concurrency guard: re-check right before writing (approval can take minutes).
    if (files.currentHash(w.rel) !== w.beforeHash) {
      this.emitEnd(ctx, callId, 'config_edit', started, false, 'conflict: file changed while waiting for approval');
      return text('Not written: the file was changed by someone else while waiting for approval. Read it again.', true);
    }
    const cp = this.deps.checkpoints;
    const id = cp.newId();
    cp.save(id, w.rel, w.before);
    this.deps.store.insertCheckpoint({ id, session_id: ctx.sessionId, note: w.note.slice(0, 200), files: [w.rel] });
    this.deps.store.startToolCall({ id: callId, session_id: ctx.sessionId, turn_id: ctx.turnId, tool: 'config_edit', tier: 'W', args_hash: sha256(w.after), mutating: true });
    atomicWrite(w.abs, w.after);
    cp.setAfter(id, w.rel, w.after);
    this.deps.store.audit(null, 'config.write', `${ctx.sessionId} ${w.rel} checkpoint=${id}`);

    const check = await this.runConfigCheck();
    const summary: Record<string, unknown> = { path: w.rel, mode: w.mode, checkpoint_id: id, check, reloaded: null, restored: false, restored_from: w.restoredFrom ?? null };
    let resultMsg: string;
    let ok = true;
    if (check.result !== 'valid') {
      // Failed or unknown: never reload; put the old file back and check again.
      if (w.before === null) {
        try {
          (await import('node:fs')).rmSync(w.abs);
        } catch {
          /* ignore */
        }
      } else atomicWrite(w.abs, w.before);
      this.deps.store.setCheckpointState(id, 'reverted');
      const recheck = await this.runConfigCheck();
      summary.restored = true;
      summary.recheck = recheck;
      ok = false;
      resultMsg = `HA config check ${check.result === 'invalid' ? 'FAILED' : 'could not be completed'}; the change was reverted (checkpoint ${id}). Nothing was reloaded.\nErrors:\n${check.errors.join('\n') || check.raw}\nRe-check after revert: ${recheck.result}`;
    } else if (w.mode === 'apply_reload') {
      try {
        const r = await this.deps.ha.callTool('ha_reload_core', { target: w.reloadTarget });
        const out = resultText(r);
        summary.reloaded = w.reloadTarget;
        summary.reload_ok = !r.isError;
        ok = !r.isError;
        resultMsg = `Written, HA config check passed, reload(${w.reloadTarget}) ${r.isError ? 'FAILED' : 'done'}.\n${truncate(redact(out), 4000)}\nCheckpoint: ${id}. Verify the result (e.g. read back the entity) and tell the user.`;
      } catch (err) {
        summary.reloaded = w.reloadTarget;
        summary.reload_ok = null;
        ok = false;
        resultMsg = `Written and config check passed, but the reload result is unknown (${redact(String((err as Error).message))}). Do not retry blindly; check the state. Checkpoint: ${id}.`;
      }
    } else {
      resultMsg = `Written and HA config check passed. Not reloaded (write & validate mode). Checkpoint: ${id}.${check.warnings.length ? `\nWarnings:\n${check.warnings.join('\n')}` : ''}`;
    }
    this.deps.store.endToolCall(callId, ok ? 'ok' : 'error');
    this.deps.record(ctx.sessionId, ctx.turnId, 'change_summary', summary);
    this.emitEnd(ctx, callId, 'config_edit', started, ok, resultMsg);
    return text(resultMsg, !ok);
  }

  private async configRestore(ctx: CallCtx, args: Record<string, unknown>): Promise<ToolOut> {
    const files = this.requireFiles();
    const id = String(args.checkpoint_id ?? '');
    const row = this.deps.store.getCheckpoint(id);
    if (!row) throw new PathError('checkpoint not found');
    const target = files.resolve(String(args.path ?? ''), 'write');
    const meta = this.deps.checkpoints.meta(id).files[target.rel];
    if (!meta) throw new PathError('that file is not in the checkpoint');
    const current = target.exists ? files.read(target.rel).content : null;
    const currentHash = current === null ? null : sha256(current);
    if (meta.after && currentHash !== meta.after) throw new PathError('the file changed after that checkpoint; restoring would overwrite later changes. Show the user and edit manually.');
    const restoreTo = this.deps.checkpoints.before(id, target.rel);
    const mode = String(args.mode ?? 'write_validate');
    const reloadTarget = mode === 'apply_reload' ? String(args.reload_target ?? '') : '';
    if (mode === 'apply_reload' && !RELOAD_TARGETS.test(reloadTarget)) throw new PathError('apply_reload needs a valid reload_target');
    if (this.deps.mode() === 'read_only') return this.denied(ctx, 'config_restore', 'W', 'read_only_mode', { path: target.rel });
    const diff = unifiedDiff(target.rel, current, restoreTo ?? '');
    const c: Classification = { tier: 'W', reason: 'restore', targets: [target.rel], args: { checkpoint_id: id, path: target.rel, mode } };
    const gate = decide(c, this.deps.mode(), { chatMode: this.deps.chatMode(ctx.sessionId) });
    if (gate.action === 'deny') return this.denied(ctx, 'config_restore', 'W', gate.reason, { path: target.rel });
    const ans = gate.action === 'allow' ? { ok: true, via: gate.reason } : await this.ask(
      ctx,
      'config_restore',
      c,
      { title: `還原 ${target.rel}（checkpoint ${id}）`, args_preview: '', diff: truncate(redact(maskInlineSecrets(diff)), 60_000), side_effects: mode === 'apply_reload' ? `還原 → 設定檢查 → reload(${reloadTarget})` : '還原 → 設定檢查，不 reload', reversible: '還原前也會建立 checkpoint' },
      `config_restore|${id}|${target.rel}`,
    );
    if (!ans.ok) return this.denied(ctx, 'config_restore', 'W', 'user_denied', { path: target.rel });
    if (restoreTo === null) {
      // The file did not exist before: deleting it is the restore.
      return this.exclusive(async () => {
        if (files.currentHash(target.rel) !== currentHash) return text('Not restored: the file changed while waiting for approval.', true);
        const cpId = this.deps.checkpoints.newId();
        this.deps.checkpoints.save(cpId, target.rel, current);
        this.deps.store.insertCheckpoint({ id: cpId, session_id: ctx.sessionId, note: `before restore ${id}`, files: [target.rel] });
        (await import('node:fs')).rmSync(target.abs);
        this.deps.store.setCheckpointState(id, 'restored');
        const check = await this.runConfigCheck();
        this.deps.record(ctx.sessionId, ctx.turnId, 'change_summary', { path: target.rel, mode, checkpoint_id: cpId, check, restored_from: id, reloaded: null });
        return text(`Removed ${target.rel} (it did not exist at checkpoint ${id}). Config check: ${check.result}.`);
      });
    }
    const out = await this.exclusive(() =>
      this.writeCheckReload(ctx, { rel: target.rel, abs: target.abs, before: current, beforeHash: currentHash, after: restoreTo, mode, reloadTarget, note: `restore ${id}`, restoredFrom: id }),
    );
    if (!out.isError) this.deps.store.setCheckpointState(id, 'restored');
    return out;
  }

  /** A chat switched mode: pending cards the new mode would allow are approved now. */
  onChatModeChanged(sessionId: string, chatMode: ChatMode): number {
    let n = 0;
    for (const p of this.deps.approvals.pendingRequests(sessionId)) {
      const d = decide({ tier: p.tier, reason: '', targets: [], args: {} }, this.deps.mode(), { chatMode });
      if (d.action === 'allow' && this.deps.approvals.approveByMode(p.id, sessionId, chatMode)) n++;
    }
    return n;
  }

  /** Diff between a checkpoint and the current file (for the UI). */
  checkpointDiff(id: string, rel: string): { diff: string; conflict: boolean } {
    const files = this.requireFiles();
    const target = files.resolve(rel, 'write');
    const meta = this.deps.checkpoints.meta(id).files[target.rel];
    if (!meta) throw new PathError('that file is not in the checkpoint');
    const current = target.exists ? files.read(target.rel).content : null;
    const restoreTo = this.deps.checkpoints.before(id, target.rel);
    const conflict = !!meta.after && (current === null ? null : sha256(current)) !== meta.after;
    return { diff: truncate(redact(maskInlineSecrets(unifiedDiff(target.rel, current, restoreTo ?? ''))), 200_000), conflict };
  }

  /** Restore started by the user from the checkpoint list: the click is the approval. */
  async restoreFromUi(id: string, rel: string, userId: string): Promise<{ ok: boolean; message: string }> {
    const row = this.deps.store.getCheckpoint(id);
    if (!row) throw new PathError('checkpoint not found');
    const files = this.requireFiles();
    const target = files.resolve(rel, 'write');
    const { conflict } = this.checkpointDiff(id, target.rel);
    if (conflict) throw new PathError('the file changed after that checkpoint; restoring would overwrite later changes');
    const restoreTo = this.deps.checkpoints.before(id, target.rel);
    if (restoreTo === null) throw new PathError('the file did not exist at that checkpoint; delete it manually if intended');
    const current = target.exists ? files.read(target.rel).content : null;
    this.deps.store.audit(userId, 'config.restore.ui', `${id} ${target.rel}`);
    const ctx = { sessionId: row.session_id ?? 'system', turnId: null };
    const out = await this.exclusive(() =>
      this.writeCheckReload(ctx, { rel: target.rel, abs: target.abs, before: current, beforeHash: current === null ? null : sha256(current), after: restoreTo, mode: 'write_validate', reloadTarget: '', note: `restore ${id} (UI)`, restoredFrom: id }),
    );
    if (!out.isError) this.deps.store.setCheckpointState(id, 'restored');
    return { ok: !out.isError, message: out.content[0]?.text ?? '' };
  }

  /** The real HA Core config check through HA-MCP. Anything unclear counts as not valid. */
  async runConfigCheck(): Promise<ConfigCheck> {
    try {
      const r = await this.deps.ha.callTool('ha_get_system_health', { include: 'config_check' }, 120_000);
      const raw = resultText(r);
      const parsed = parseConfigCheck(raw);
      const chk: ConfigCheck = parsed ?? { result: 'unknown', errors: [], warnings: [], raw: truncate(redact(raw), 2000) };
      this.lastCheck = { ...chk, at: Date.now() };
      return chk;
    } catch (err) {
      return { result: 'unknown', errors: [redact(String((err as Error).message)).slice(0, 300)], warnings: [], raw: '' };
    }
  }

  lastConfigCheck() {
    return this.lastCheck;
  }
}

function describeCall(tool: string, c: Classification): string {
  if (tool === 'ha_call_service') return `呼叫服務 ${String(c.args.domain)}.${String(c.args.service)}${c.targets.length ? ` → ${c.targets.slice(0, 5).join(', ')}${c.targets.length > 5 ? '…' : ''}` : ''}`;
  if (tool === 'ha_reload_core') return `重新載入 ${String(c.args.target ?? c.args.entry_id ?? '')}`;
  if (tool === 'ha_restart') return '重新啟動 Home Assistant Core';
  return tool;
}

function sideEffects(tool: string, c: Classification): string {
  if (tool === 'ha_call_service') return '立即對實體執行動作（實體狀態會改變）';
  if (/^ha_config_set_/.test(tool)) return c.tier === 'H' ? '寫入 HA 設定並立即執行' : '經 HA 設定 API 寫入，儲存後立即生效';
  if (tool === 'ha_reload_core') return '重新載入該部分設定，相關自動化/實體會重建';
  if (tool === 'ha_restart') return 'HA Core 重新啟動，期間所有自動化暫停';
  if (/remove|delete/.test(tool)) return '刪除項目';
  if (tool === 'ha_get_camera_image') return '影像會傳給雲端 AI 模型';
  return '依工具說明';
}

function reversibility(tool: string): string {
  if (/^ha_config_set_/.test(tool)) return 'HA-MCP 若開啟 enable_auto_backup，可用 ha_manage_backup(scope=edits) 還原';
  if (tool === 'ha_call_service') return '實體動作無法撤銷（可再下相反指令）';
  if (/remove|delete|restart/.test(tool)) return '不可逆';
  return '—';
}

export { maxTier };
