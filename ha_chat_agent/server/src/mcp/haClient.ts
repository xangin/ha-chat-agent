import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { redact } from '../shared/redact.ts';
import { logger } from '../shared/log.ts';

const log = logger('mcp');

export type McpTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  /** sha256 of name + input schema: a changed schema invalidates earlier approvals. */
  schemaHash: string;
};

export type McpState = 'disabled' | 'connecting' | 'connected' | 'error';

export type McpStatus = {
  state: McpState;
  transport: 'streamable_http' | 'sse' | null;
  server: { name: string; version: string } | null;
  protocolVersion: string | null;
  toolCount: number;
  lastError: string | null;
  connectedAt: string | null;
  checkedAt: string | null;
};

export type ToolResult = { content: Array<Record<string, unknown>>; isError?: boolean; structuredContent?: unknown };

/**
 * Only plain http(s) URLs to a non-empty host are accepted, and the backend
 * never follows redirects: the secret URL can't be bounced to another host.
 */
export function validateMcpUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('mcp_url is not a valid URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('mcp_url must be http or https');
  if (!u.hostname) throw new Error('mcp_url has no host');
  if (u.username || u.password) throw new Error('mcp_url must not contain credentials');
  // App hostnames use hyphens (81f33d0f-ha-mcp); the slug uses underscores (81f33d0f_ha_mcp).
  // Underscores are never valid in a host name, so a pasted slug is corrected.
  if (u.hostname.includes('_')) u.hostname = u.hostname.replace(/_/g, '-');
  return u;
}

export function schemaHash(name: string, inputSchema: unknown): string {
  return createHash('sha256').update(name).update('\0').update(stableJson(inputSchema)).digest('hex').slice(0, 16);
}

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** fetch that refuses redirects (SSRF / secret forwarding guard). */
const noRedirectFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: 'error' });

/**
 * MCP client for the user's existing HA-MCP server. Streamable HTTP first,
 * SSE as a fallback. Reconnects with backoff; tools/list_changed refreshes the
 * tool list. Failure here never stops chat: the broker just reports HA as
 * unavailable.
 */
export class HaMcpClient extends EventEmitter {
  private client: Client | null = null;
  private tools: McpTool[] = [];
  private status: McpStatus = { state: 'disabled', transport: null, server: null, protocolVersion: null, toolCount: 0, lastError: null, connectedAt: null, checkedAt: null };
  private retry = 0;
  private timer: NodeJS.Timeout | null = null;
  private connecting: Promise<void> | null = null;
  private stopped = false;
  private readonly url: URL | null;
  private readonly clientVersion: string;
  private readonly callTimeoutMs: number;

  constructor(rawUrl: string | undefined, clientVersion: string, callTimeoutMs = 120_000) {
    super();
    this.clientVersion = clientVersion;
    this.callTimeoutMs = callTimeoutMs;
    if (!rawUrl) {
      this.url = null;
      return;
    }
    try {
      this.url = validateMcpUrl(rawUrl);
    } catch (err) {
      this.url = null;
      this.status = { ...this.status, state: 'error', lastError: (err as Error).message };
    }
  }

  get configured(): boolean {
    return this.url !== null;
  }

  getStatus(): McpStatus {
    return { ...this.status };
  }

  listTools(): McpTool[] {
    return this.tools;
  }

  start(): void {
    if (!this.url) return;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    void this.client?.close().catch(() => undefined);
    this.client = null;
  }

  /** Force a reconnect (settings page "test connection"). */
  async reconnect(): Promise<McpStatus> {
    if (!this.url) return this.getStatus();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const old = this.client;
    this.client = null;
    await old?.close().catch(() => undefined);
    this.retry = 0;
    await this.connect();
    return this.getStatus();
  }

  private setStatus(patch: Partial<McpStatus>): void {
    this.status = { ...this.status, ...patch, checkedAt: new Date().toISOString() };
    this.emit('status', this.getStatus());
  }

  private connect(): Promise<void> {
    if (this.connecting) return this.connecting;
    this.connecting = this.doConnect().finally(() => (this.connecting = null));
    return this.connecting;
  }

  private async doConnect(): Promise<void> {
    if (!this.url || this.stopped) return;
    this.setStatus({ state: 'connecting' });
    const attempts: Array<['streamable_http' | 'sse', () => import('@modelcontextprotocol/sdk/shared/transport.js').Transport]> = [
      ['streamable_http', () => new StreamableHTTPClientTransport(this.url!, { fetch: noRedirectFetch, requestInit: { redirect: 'error' } })],
      ['sse', () => new SSEClientTransport(this.url!, { fetch: noRedirectFetch, requestInit: { redirect: 'error' } } as never)],
    ];
    let lastErr: unknown = null;
    for (const [kind, make] of attempts) {
      const client = new Client({ name: 'ha_chat_agent', version: this.clientVersion }, { capabilities: {} });
      try {
        await client.connect(make(), { timeout: 15_000 });
        client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
          log.info('tools/list_changed received');
          void this.refreshTools().catch((err) => log.warn('tool refresh failed', redact(String(err))));
        });
        client.onclose = () => {
          if (this.client !== client) return;
          this.client = null;
          this.setStatus({ state: 'error', lastError: 'connection closed' });
          this.scheduleReconnect();
        };
        client.onerror = (err) => log.debug('transport error', redact(String(err)));
        this.client = client;
        const v = client.getServerVersion();
        await this.refreshTools();
        this.setStatus({
          state: 'connected',
          transport: kind,
          server: v ? { name: String(v.name), version: String(v.version) } : null,
          protocolVersion: (client as unknown as { _transport?: { protocolVersion?: string } })._transport?.protocolVersion ?? null,
          lastError: null,
          connectedAt: new Date().toISOString(),
        });
        this.retry = 0;
        log.info(`connected to ${v?.name ?? 'MCP server'} ${v?.version ?? ''} via ${kind}, ${this.tools.length} tools`);
        return;
      } catch (err) {
        lastErr = err;
        await client.close().catch(() => undefined);
        // A 4xx from a streamable endpoint means the URL is wrong; SSE won't help.
        if (/\b40[134]\b/.test(String((err as Error)?.message))) break;
      }
    }
    const msg = redact(String((lastErr as Error)?.message ?? lastErr)).slice(0, 300);
    log.warn(`cannot connect to HA-MCP: ${msg}`);
    this.setStatus({ state: 'error', lastError: msg });
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.timer) return;
    const delay = Math.min(300_000, 2_000 * 2 ** this.retry) * (0.75 + Math.random() * 0.5);
    this.retry++;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.connect();
    }, delay);
    this.timer.unref?.();
  }

  async refreshTools(): Promise<McpTool[]> {
    const client = this.client;
    if (!client) throw new Error('HA-MCP is not connected');
    const out: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const r = await client.listTools(cursor ? { cursor } : {}, { timeout: 30_000 });
      for (const t of r.tools) {
        out.push({
          name: t.name,
          description: String(t.description ?? ''),
          inputSchema: (t.inputSchema ?? { type: 'object' }) as Record<string, unknown>,
          ...(t.annotations ? { annotations: t.annotations as Record<string, unknown> } : {}),
          schemaHash: schemaHash(t.name, t.inputSchema),
        });
      }
      cursor = r.nextCursor;
      if (!cursor) break;
    }
    this.tools = out;
    this.setStatus({ toolCount: out.length });
    this.emit('tools', out);
    return out;
  }

  /** Raw call. Policy, approval and audit happen in the broker before this. */
  async callTool(name: string, args: Record<string, unknown>, timeoutMs = this.callTimeoutMs): Promise<ToolResult> {
    if (!this.client) {
      void this.connect();
      throw new Error('HA-MCP is not connected');
    }
    const r = await this.client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
    return r as ToolResult;
  }
}

/** Joins the text blocks of a tool result. */
export function resultText(r: ToolResult): string {
  return (r.content ?? [])
    .map((c) => (c.type === 'text' ? String(c.text ?? '') : `[${String(c.type)}]`))
    .join('\n');
}
