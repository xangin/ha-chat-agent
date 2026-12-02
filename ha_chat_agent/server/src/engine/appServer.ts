import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { redact } from '../shared/redact.ts';
import { logger } from '../shared/log.ts';

const log = logger('codex');

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; method: string };

export type ServerRequest = { id: number | string; method: string; params: any };

export class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const MAX_LINE = 32 * 1024 * 1024;

/**
 * JSON-RPC 2.0 client for the official `codex app-server` (newline-delimited
 * JSON over stdio). One process serves every chat thread.
 *
 * Events: 'notification' (method, params), 'request' (ServerRequest), 'exit' (code).
 */
export class AppServer extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buf = '';
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly bin: string;
  private readonly env: Record<string, string>;
  private readonly cwd: string;
  private readonly version: string;
  private readonly args: string[];
  private readyPromise: Promise<void> | null = null;

  constructor(opts: { bin: string; env: Record<string, string>; cwd: string; version: string; args?: string[] }) {
    super();
    this.bin = opts.bin;
    this.env = opts.env;
    this.cwd = opts.cwd;
    this.version = opts.version;
    this.args = opts.args ?? [];
  }

  get running(): boolean {
    return !!this.child && this.child.exitCode === null;
  }

  /** Start (or reuse) the process and complete the initialize handshake. */
  ready(): Promise<void> {
    if (this.readyPromise && this.running) return this.readyPromise;
    this.readyPromise = this.start();
    return this.readyPromise;
  }

  private async start(): Promise<void> {
    const child = spawn(this.bin, ['app-server', ...this.args], { env: this.env, cwd: this.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    this.buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onData(chunk));
    child.stderr.setEncoding('utf8');
    const tail: string[] = [];
    child.stderr.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        if (!line.trim()) continue;
        const clean = redact(line).slice(0, 500);
        tail.push(clean);
        if (tail.length > 20) tail.shift();
        log.debug(`app-server: ${clean}`);
      }
    });
    child.on('error', (err) => log.error('app-server spawn failed', err));
    child.on('exit', (code, signal) => {
      log.warn(`app-server exited (code ${code ?? 'null'}, signal ${signal ?? 'none'})`);
      // Show why it failed without needing log_level debug.
      if (code !== 0 && tail.length) for (const l of tail.slice(-12)) log.warn(`app-server stderr: ${l}`);
      if (this.child === child) this.child = null;
      this.readyPromise = null;
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`app-server exited during ${p.method}`));
        this.pending.delete(id);
      }
      this.emit('exit', code);
    });
    await this.request('initialize', { clientInfo: { name: 'ha_chat_agent', title: 'HA Chat Agent', version: this.version }, capabilities: null }, 30_000);
    this.notify('initialized');
    log.info('app-server initialized');
  }

  stop(): void {
    this.child?.kill('SIGTERM');
  }

  request<T = any>(method: string, params?: unknown, timeoutMs = 60_000): Promise<T> {
    const child = this.child;
    if (!child) return Promise.reject(new Error('app-server is not running'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.write({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  notify(method: string, params?: unknown): void {
    this.write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
  }

  respond(id: number | string, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result });
  }

  respondError(id: number | string, code: number, message: string): void {
    this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private write(msg: unknown): void {
    this.child?.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    if (this.buf.length > MAX_LINE) {
      log.error('app-server sent an oversized message; restarting it');
      this.buf = '';
      this.child?.kill('SIGKILL');
      return;
    }
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line) this.onLine(line);
    }
  }

  private onLine(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      log.warn('app-server sent a non-JSON line');
      return;
    }
    if (msg.id !== undefined && msg.method) {
      this.emit('request', { id: msg.id, method: msg.method, params: msg.params ?? {} } satisfies ServerRequest);
    } else if (msg.id !== undefined) {
      const p = this.pending.get(Number(msg.id));
      if (!p) return;
      this.pending.delete(Number(msg.id));
      clearTimeout(p.timer);
      if (msg.error) p.reject(new RpcError(Number(msg.error.code ?? -1), redact(String(msg.error.message ?? 'error'))));
      else p.resolve(msg.result);
    } else if (msg.method) {
      this.emit('notification', msg.method, msg.params ?? {});
    }
  }
}
