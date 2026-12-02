import { EventEmitter } from 'node:events';
import { AppServer, type ServerRequest } from './appServer.ts';
import type { CodexSession, SessionHost, ThreadSettings } from '../agent/codexSession.ts';
import type { Options } from '../shared/options.ts';
import { redact } from '../shared/redact.ts';
import { logger } from '../shared/log.ts';

const log = logger('engine');

/**
 * Per-thread config overrides. Codex's own shell, patch, browser, computer-use,
 * plugin/app and sub-agent tools are switched off, so HA config access goes
 * only through the broker's policy-checked tools. The AppArmor child profile
 * is the second layer if any of these switches stops working in a new Codex.
 */
export const LOCKDOWN: Record<string, unknown> = {
  web_search: 'disabled',
  'features.shell_tool': false,
  'features.unified_exec': false,
  'features.shell_snapshot': false,
  'features.apps': false,
  'features.plugins': false,
  'features.browser_use': false,
  'features.browser_use_external': false,
  'features.in_app_browser': false,
  'features.computer_use': false,
  'features.image_generation': false,
  'features.multi_agent': false,
  'features.goals': false,
  'features.hooks': false,
  'features.view_image': false,
  'features.tool_suggest': false,
  'features.skill_mcp_dependency_install': false,
  'features.remote_plugin': false,
  'features.workspace_dependencies': false,
};

/**
 * The same switches as process-wide `-c` overrides for `codex app-server`.
 * Per-thread config alone does not stop work Codex does at startup, such as
 * syncing the plugin marketplace into CODEX_HOME (tens of MB and thousands of files).
 */
export function lockdownArgs(): string[] {
  return Object.entries(LOCKDOWN).flatMap(([k, v]) => ['-c', `${k}=${typeof v === 'string' ? JSON.stringify(v) : String(v)}`]);
}

export type AccountView = {
  ok: boolean;
  loggedIn: boolean;
  authMethod: string;
  fields: Record<string, string | null>;
  checkedAt: string;
  mismatch?: boolean;
};

export type LoginEvent =
  | { kind: 'device'; url: string; code: string }
  | { kind: 'exit'; success: boolean; error?: string };

/** Only links on these hosts are offered as buttons. */
const LOGIN_HOSTS = /^(?:auth\.openai\.com|chatgpt\.com|[a-z0-9-]+\.openai\.com)$/;

export function isOfficialLoginUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && LOGIN_HOSTS.test(u.hostname);
  } catch {
    return false;
  }
}

/** Summaries for approval requests, so the UI can say what was refused. Never the full payload. */
export function summarizeApproval(method: string, p: any): { kind: string; summary: string } {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'execCommandApproval': {
      const cmd = Array.isArray(p?.command) ? p.command.join(' ') : String(p?.command ?? '');
      return { kind: 'command', summary: cmd };
    }
    case 'item/fileChange/requestApproval':
    case 'applyPatchApproval':
      return { kind: 'file_change', summary: String(p?.grantRoot ?? p?.reason ?? 'file change') };
    case 'mcpServer/elicitation/request':
      return { kind: 'mcp', summary: `${String(p?.serverName ?? 'mcp')}: ${String(p?.message ?? '')}` };
    case 'item/permissions/requestApproval':
      return { kind: 'permissions', summary: String(p?.reason ?? 'extra permissions') };
    default:
      return { kind: method, summary: '' };
  }
}

/**
 * Owns the single `codex app-server` process: account state, device-code
 * login, model list, rate limits, and routing of thread notifications and
 * approval requests to chat sessions.
 *
 * M1 policy: every approval request is refused. Codex itself still runs its
 * "known-safe read-only" commands without asking under approval_policy
 * "untrusted"; the AppArmor child profile is what stops those from reading
 * secrets (docs/SECURITY.md).
 */
export class CodexEngine extends EventEmitter implements SessionHost {
  readonly server: AppServer;
  readonly engineVersion: string;
  private readonly sessions = new Map<string, CodexSession>();
  private readonly opts: Options;
  private readonly systemPrompt: string;
  private account: AccountView | null = null;
  rateLimits: unknown = null;
  private login: { id: string; ownerUserId: string } | null = null;

  constructor(server: AppServer, opts: Options, systemPrompt: string, engineVersion: string) {
    super();
    this.server = server;
    this.opts = opts;
    this.systemPrompt = systemPrompt;
    this.engineVersion = engineVersion;
    server.on('notification', (method: string, params: any) => this.onNotification(method, params));
    server.on('request', (req: ServerRequest) => this.onRequest(req));
    server.on('exit', () => {
      for (const s of [...this.sessions.values()]) void s.close('engine_exit');
      this.sessions.clear();
    });
  }

  private readonly oneShots = new Map<string, { text: string[]; done: (text: string) => void; fail: (err: Error) => void }>();

  /**
   * One short, tool-less completion on a throw-away (ephemeral) thread: no MCP
   * server, every Codex tool off, our own base instructions. Used for chat titles.
   */
  async oneShot(prompt: string, o: { instructions: string; cwd: string; model?: string; effort?: string; timeoutMs?: number }): Promise<string> {
    await this.server.ready();
    const r: any = await this.server.request('thread/start', {
      ephemeral: true,
      cwd: o.cwd,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      baseInstructions: o.instructions,
      config: { ...LOCKDOWN },
      ...(o.model ? { model: o.model } : {}),
    });
    const threadId = String(r.thread.id);
    let timer: NodeJS.Timeout | undefined;
    const result = new Promise<string>((done, fail) => {
      this.oneShots.set(threadId, { text: [], done, fail });
      timer = setTimeout(() => fail(new Error('one-shot timed out')), o.timeoutMs ?? 60_000);
    });
    try {
      const input = [{ type: 'text', text: prompt, text_elements: [] }];
      try {
        await this.server.request('turn/start', { threadId, input, ...(o.effort ? { effort: o.effort } : {}) });
      } catch (err) {
        if (!o.effort) throw err;
        // The model may not support this effort level: retry with its default.
        await this.server.request('turn/start', { threadId, input });
      }
      return await result;
    } finally {
      clearTimeout(timer);
      this.oneShots.delete(threadId);
      void this.server.request('thread/unsubscribe', { threadId }).catch(() => undefined);
    }
  }

  private routeOneShot(method: string, threadId: string, p: any): boolean {
    const os = this.oneShots.get(threadId);
    if (!os) return false;
    if (method === 'item/completed' && p?.item?.type === 'agentMessage') os.text.push(String(p.item.text ?? ''));
    else if (method === 'turn/completed') {
      const status = String(p?.turn?.status ?? 'completed');
      if (status === 'completed') os.done(os.text.join('\n'));
      else os.fail(new Error(`one-shot ${status}`));
    } else if (method === 'error' && !p?.willRetry) os.fail(new Error(redact(String(p?.error?.message ?? 'error')).slice(0, 200)));
    return true;
  }

  /** Set by main.ts: the per-session broker URL (the only MCP server Codex gets). */
  brokerUrl: ((sessionId: string) => string) | null = null;

  threadSettings(cwd: string, model: string | undefined, sessionId: string): ThreadSettings {
    const config: Record<string, unknown> = { ...LOCKDOWN };
    if (this.opts.effort) config.model_reasoning_effort = this.opts.effort;
    if (this.brokerUrl) {
      config['mcp_servers.hca.url'] = this.brokerUrl(sessionId);
      config['mcp_servers.hca.startup_timeout_sec'] = 20;
      // Approval cards can wait for the user; the broker enforces its own timeouts.
      config['mcp_servers.hca.tool_timeout_sec'] = 900;
    }
    return {
      cwd,
      approvalPolicy: 'untrusted',
      sandbox: 'read-only',
      developerInstructions: this.systemPrompt,
      config,
      ...(model ? { model } : {}),
    };
  }

  register(threadId: string, session: CodexSession): void {
    this.sessions.set(threadId, session);
  }

  unregister(threadId: string): void {
    this.sessions.delete(threadId);
  }

  // ---------- account ----------

  view(): AccountView | null {
    return this.account;
  }

  async refreshAccount(): Promise<AccountView> {
    const checkedAt = new Date().toISOString();
    try {
      await this.server.ready();
      const r: any = await this.server.request('account/read', { refreshToken: false }, 20_000);
      const a = r?.account ?? null;
      const authMethod = a?.type ?? 'none';
      const expected = this.opts.auth_mode === 'chatgpt' ? 'chatgpt' : this.opts.auth_mode === 'api_key' ? 'apiKey' : null;
      this.account = {
        ok: true,
        loggedIn: !!a,
        authMethod,
        fields: a?.type === 'chatgpt' ? { email: a.email ?? null, planType: a.planType ?? null, workspaceName: a.workspaceName ?? null } : {},
        checkedAt,
        // Logged in with the other billing path than the one configured: never use it silently.
        mismatch: !!a && !!expected && authMethod !== expected,
      };
    } catch (err) {
      log.warn('account/read failed', (err as Error).message);
      this.account = { ok: false, loggedIn: false, authMethod: 'unknown', fields: {}, checkedAt };
    }
    this.emit('account', this.account);
    return this.account;
  }

  /** api_key mode: hand the configured key to Codex once (Codex stores it in CODEX_HOME). */
  async ensureApiKey(apiKey: string): Promise<void> {
    const acct = await this.refreshAccount();
    if (acct.authMethod === 'apiKey') return;
    if (acct.loggedIn) throw new Error('Codex is signed in with a ChatGPT account; sign out before switching to api_key mode');
    await this.server.request('account/login/start', { type: 'apiKey', apiKey }, 30_000);
    await this.refreshAccount();
  }

  /** Start the official device-code login. Returns the login id; URL and code arrive via 'login' events. */
  async startDeviceLogin(ownerUserId: string): Promise<{ loginId: string; url: string; code: string }> {
    if (this.login) throw new Error('a login is already in progress');
    await this.server.ready();
    const r: any = await this.server.request('account/login/start', { type: 'chatgptDeviceCode' }, 30_000);
    const url = String(r?.verificationUrl ?? '');
    const code = String(r?.userCode ?? '');
    if (!isOfficialLoginUrl(url)) throw new Error('unexpected login URL from Codex');
    this.login = { id: String(r.loginId), ownerUserId };
    log.info('device-code login started');
    return { loginId: this.login.id, url, code };
  }

  async cancelLogin(loginId: string, userId: string): Promise<void> {
    if (!this.login || this.login.id !== loginId) return;
    if (this.login.ownerUserId !== userId) throw new Error('login belongs to another user');
    this.login = null;
    await this.server.request('account/login/cancel', { loginId }).catch(() => undefined);
  }

  get loginOwner(): string | null {
    return this.login?.ownerUserId ?? null;
  }

  async logout(): Promise<void> {
    await this.server.ready();
    await this.server.request('account/logout', undefined, 20_000);
    await this.refreshAccount();
  }

  async listModels(): Promise<Array<{ value: string; displayName: string; description: string; isDefault: boolean }>> {
    await this.server.ready();
    const r: any = await this.server.request('model/list', { includeHidden: false }, 30_000);
    return (r?.data ?? []).map((m: any) => ({ value: String(m.model ?? m.id), displayName: String(m.displayName ?? m.model), description: String(m.description ?? ''), isDefault: !!m.isDefault }));
  }

  /** Threads Codex currently holds in memory (diagnostics). */
  async loadedThreads(): Promise<{ total: number; oneShots: number; chats: number }> {
    if (!this.server.running) return { total: 0, oneShots: 0, chats: 0 };
    const r: any = await this.server.request('thread/loaded/list', {}, 10_000);
    const ids: string[] = Array.isArray(r?.data) ? r.data : [];
    return { total: ids.length, oneShots: ids.filter((id) => this.oneShots.has(id)).length, chats: ids.filter((id) => this.sessions.has(id)).length };
  }

  async readRateLimits(): Promise<unknown> {
    await this.server.ready();
    const r: any = await this.server.request('account/rateLimits/read', {}, 20_000);
    this.rateLimits = r?.rateLimits ?? null;
    return this.rateLimits;
  }

  // ---------- routing ----------

  private onNotification(method: string, p: any): void {
    if (method === 'account/login/completed') {
      const owner = this.login?.ownerUserId;
      if (this.login && (!p?.loginId || p.loginId === this.login.id)) this.login = null;
      log.info(`login completed: ${p?.success ? 'success' : 'failed'}`);
      if (owner) this.emit('login', owner, { kind: 'exit', success: !!p?.success, ...(p?.error ? { error: redact(String(p.error)).slice(0, 200) } : {}) } satisfies LoginEvent);
      void this.refreshAccount();
      return;
    }
    if (method === 'account/updated') {
      void this.refreshAccount();
      return;
    }
    if (method === 'account/rateLimits/updated') {
      this.rateLimits = p?.rateLimits ?? p ?? null;
      this.emit('rateLimits', this.rateLimits);
      return;
    }
    if (method === 'mcpServer/startupStatus/updated') {
      const line = `MCP server ${String(p?.name)}: ${String(p?.status)}${p?.error ? ` (${redact(String(p.error)).slice(0, 300)})` : ''}`;
      if (p?.status === 'failed') log.warn(line);
      else log.info(line);
    } else if (method === 'warning' || method === 'configWarning') {
      log.warn(`codex ${method}: ${redact(String(p?.message ?? p?.summary ?? '')).slice(0, 300)}`);
    }
    const threadId = p?.threadId ?? p?.thread?.id;
    if (typeof threadId === 'string' && this.routeOneShot(method, threadId, p)) return;
    if (typeof threadId === 'string') this.sessions.get(threadId)?.handleNotification(method, p);
  }

  private onRequest(req: ServerRequest): void {
    const p = req.params ?? {};
    const session = typeof p.threadId === 'string' ? this.sessions.get(p.threadId) : undefined;
    const { kind, summary } = summarizeApproval(req.method, p);
    switch (req.method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        this.server.respond(req.id, { decision: 'decline' });
        break;
      case 'execCommandApproval':
      case 'applyPatchApproval':
        this.server.respond(req.id, { decision: 'denied' });
        break;
      case 'mcpServer/elicitation/request':
        // Our own broker enforces policy and shows its own cards; Codex asking
        // about it is accepted. Any other server is refused.
        if (p?.serverName === 'hca') {
          log.info(`accepted codex approval for broker tool (${redact(JSON.stringify(p).slice(0, 300))})`);
          this.server.respond(req.id, { action: 'accept', content: {}, _meta: null });
          return;
        }
        this.server.respond(req.id, { action: 'decline', content: null, _meta: null });
        break;
      case 'item/tool/requestUserInput':
        this.server.respond(req.id, { answers: {} });
        break;
      default:
        this.server.respondError(req.id, -32601, 'not supported by HA Chat Agent');
    }
    log.info(`refused ${req.method}: ${redact(JSON.stringify(p).slice(0, 300))}`);
    session?.reportDenied(kind, summary);
  }
}
