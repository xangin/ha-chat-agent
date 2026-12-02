// All URLs are relative to <base href>, which the server sets to the HA
// Ingress path. Never use absolute paths: they would hit Home Assistant itself.

const csrf = document.querySelector<HTMLMetaElement>('meta[name="hca-csrf"]')?.content ?? '';

export function csrfToken(): string {
  return csrf;
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = init.method ?? 'GET';
  const headers: Record<string, string> = { accept: 'application/json' };
  if (method !== 'GET') {
    headers['x-hca-csrf'] = csrf;
    headers['content-type'] = 'application/json';
  }
  const res = await fetch(new URL(`api/${path}`, document.baseURI), {
    method,
    headers,
    body: method === 'GET' ? undefined : JSON.stringify(init.body ?? {}),
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) throw new ApiError(res.status, (data && data.error) || res.statusText);
  return data as T;
}

export function wsUrl(ticket: string): string {
  const u = new URL(`api/ws?ticket=${encodeURIComponent(ticket)}`, document.baseURI);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return u.toString();
}

export type { SessionDto, EventDto, AuthView, StateDto, McpInfo, ModelDto, CheckpointDto, ShortcutDto, UploadDto } from './types.ts';
