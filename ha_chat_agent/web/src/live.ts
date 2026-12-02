import { api, wsUrl, type EventDto, type AuthView } from './api';

export type LiveStatus = 'connecting' | 'online' | 'offline';

export type LiveHandlers = {
  onEvent: (e: EventDto) => void;
  onReset: () => Promise<number>;
  onAuth: (a: AuthView) => void;
  onLogin: (m: { login_id: string | null; kind: 'exit'; success?: boolean; error?: string }) => void;
  onSessionDeleted: (id: string) => void;
  onStatus: (s: LiveStatus) => void;
  /** Non-persisted pushes: MCP status, shortcuts changed, ... */
  onOther?: (msg: { type: string; [k: string]: unknown }) => void;
};

/**
 * WebSocket through HA Ingress with replay from the last seen seq.
 * Reconnects immediately on visibilitychange/online/pageshow and otherwise
 * with exponential backoff. Events are de-duplicated by seq.
 */
export class Live {
  private ws: WebSocket | null = null;
  private lastSeq: number;
  private retry = 0;
  private timer: number | null = null;
  private pingTimer: number | null = null;
  private stopped = false;
  private h: LiveHandlers;
  /** Chat the user has open; reported only while the page is visible (used to skip notifications). */
  private viewing: string | null = null;

  constructor(startSeq: number, h: LiveHandlers) {
    this.lastSeq = startSeq;
    this.h = h;
    const wake = () => {
      if (document.visibilityState === 'visible' && (!this.ws || this.ws.readyState > WebSocket.OPEN)) this.connectNow();
    };
    document.addEventListener('visibilitychange', () => {
      this.sendPresence();
      wake();
    });
    window.addEventListener('pagehide', () => this.sendPresence(true));
    window.addEventListener('online', wake);
    window.addEventListener('pageshow', wake);
  }

  setViewing(sessionId: string | null): void {
    this.viewing = sessionId;
    this.sendPresence();
  }

  private sendPresence(leaving = false): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const id = !leaving && document.visibilityState === 'visible' ? this.viewing : null;
    ws.send(JSON.stringify({ type: 'presence', session_id: id }));
  }

  get seq(): number {
    return this.lastSeq;
  }

  start(): void {
    this.connectNow();
  }

  private connectNow(): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.retry = Math.min(this.retry, 1);
    void this.connect();
  }

  private schedule(): void {
    if (this.stopped || this.timer) return;
    const delay = Math.min(30_000, 500 * 2 ** this.retry) * (0.75 + Math.random() * 0.5);
    this.retry++;
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.connect();
    }, delay);
  }

  private async connect(): Promise<void> {
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return;
    this.h.onStatus('connecting');
    let ticket: string;
    try {
      ticket = (await api<{ ticket: string }>('ws-ticket', { method: 'POST' })).ticket;
    } catch {
      this.h.onStatus('offline');
      return this.schedule();
    }
    const ws = new WebSocket(wsUrl(ticket));
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      ws.send(JSON.stringify({ type: 'hello', last_seq: this.lastSeq }));
      this.sendPresence();
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = window.setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('{"type":"ping"}'), 20_000);
    };
    ws.onmessage = async (m) => {
      const msg = JSON.parse(String(m.data));
      switch (msg.type) {
        case 'event': {
          const e = msg.event as EventDto;
          if (e.seq <= this.lastSeq) return; // duplicate from replay
          this.lastSeq = e.seq;
          this.h.onEvent(e);
          return;
        }
        case 'ready':
          this.h.onStatus('online');
          if (msg.auth) this.h.onAuth(msg.auth);
          return;
        case 'reset':
          this.lastSeq = await this.h.onReset();
          ws.send(JSON.stringify({ type: 'hello', last_seq: this.lastSeq }));
          return;
        case 'auth':
          return this.h.onAuth(msg.auth);
        case 'login':
          return this.h.onLogin(msg);
        case 'session_deleted':
          return this.h.onSessionDeleted(msg.session_id);
        default:
          return this.h.onOther?.(msg);
      }
    };
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.h.onStatus('offline');
      this.schedule();
    };
    ws.onerror = () => ws.close();
  }
}
