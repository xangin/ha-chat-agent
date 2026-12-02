import type { IncomingMessage } from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** The Supervisor Ingress proxy is the only allowed peer (official docs). */
export const SUPERVISOR_INGRESS_IP = '172.30.32.2';

export type IngressUser = { id: string; name: string; displayName: string };

export type AuthResult =
  | { ok: true; user: IngressUser; ingressPath: string }
  | { ok: false; status: 401 | 403; reason: string };

export type AccessPolicy = {
  trustedPeers: ReadonlySet<string>;
  allowedUsers: readonly string[];
  /** Returns the owner user id, recording `candidate` as owner if none exists yet (TOFU). */
  ownerFor: (candidate: string) => string;
};

export function normalizeIp(addr: string | undefined): string {
  if (!addr) return '';
  return addr.startsWith('::ffff:') ? addr.slice(7) : addr;
}

function header(req: IncomingMessage, name: string): string {
  const v = req.headers[name];
  return (Array.isArray(v) ? v[0] : v)?.trim() ?? '';
}

/**
 * Authenticate a request that arrived through HA Ingress.
 * 1. Peer must be the Supervisor (172.30.32.2).
 * 2. X-Remote-User-Id must be present (Supervisor strips client-sent copies and sets its own).
 * 3. User must be in allowed_users (id or username), or be the recorded owner when the list is empty.
 */
export function authenticate(req: IncomingMessage, policy: AccessPolicy): AuthResult {
  const peer = normalizeIp(req.socket.remoteAddress);
  if (!policy.trustedPeers.has(peer)) return { ok: false, status: 403, reason: 'not from ingress' };
  const id = header(req, 'x-remote-user-id');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return { ok: false, status: 401, reason: 'missing ingress user' };
  const user: IngressUser = {
    id,
    name: header(req, 'x-remote-user-name').slice(0, 200),
    displayName: header(req, 'x-remote-user-display-name').slice(0, 200),
  };
  if (policy.allowedUsers.length > 0) {
    const allowed = policy.allowedUsers.some((u) => u === user.id || (user.name !== '' && u === user.name));
    if (!allowed) return { ok: false, status: 403, reason: 'user not allowed' };
  } else if (policy.ownerFor(user.id) !== user.id) {
    return { ok: false, status: 403, reason: 'user not allowed' };
  }
  const ingressPath = header(req, 'x-ingress-path');
  return { ok: true, user, ingressPath: /^\/[A-Za-z0-9/_-]{0,512}$/.test(ingressPath) ? ingressPath : '' };
}

export class Csrf {
  private readonly key: Buffer;

  constructor(key: Buffer) {
    this.key = key;
  }

  tokenFor(userId: string): string {
    return createHmac('sha256', this.key).update(`csrf:${userId}`).digest('base64url');
  }

  /** State-changing requests need the per-user token header and must not be cross-site. */
  verify(req: IncomingMessage, userId: string): boolean {
    const site = header(req, 'sec-fetch-site');
    if (site && site !== 'same-origin') return false;
    const got = Buffer.from(header(req, 'x-hca-csrf'));
    const want = Buffer.from(this.tokenFor(userId));
    return got.length === want.length && timingSafeEqual(got, want);
  }
}

/** One-time WebSocket tickets, obtained via a CSRF-protected POST. */
export class TicketBook {
  private readonly tickets = new Map<string, { userId: string; exp: number }>();

  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(ttlMs = 30_000, now: () => number = Date.now) {
    this.ttlMs = ttlMs;
    this.now = now;
  }

  issue(userId: string): string {
    this.sweep();
    const t = randomBytes(24).toString('base64url');
    this.tickets.set(t, { userId, exp: this.now() + this.ttlMs });
    return t;
  }

  consume(ticket: string, userId: string): boolean {
    const entry = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    return !!entry && entry.userId === userId && entry.exp >= this.now();
  }

  private sweep(): void {
    const t = this.now();
    for (const [k, v] of this.tickets) if (v.exp < t) this.tickets.delete(k);
  }
}

export const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
};
