import { csrfToken } from './api';
import { Sha256 } from './sha256';
import type { UploadDto } from './types';

export type Pending = {
  key: string;
  name: string;
  kind: 'image' | 'video';
  preview?: string;
  progress: number;
  state: 'preparing' | 'uploading' | 'processing' | 'ready' | 'error';
  error?: string;
  upload?: UploadDto;
  abort?: AbortController;
};

/** Long edge ≤ maxEdge, re-encoded as JPEG (also turns HEIC into JPEG where the browser can decode it). */
export async function compressImage(file: File, maxEdge: number): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('cannot decode image'));
      i.src = url;
    });
    const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d')!.drawImage(img, 0, 0, w, h);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
    if (!blob) throw new Error('cannot encode image');
    return blob;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function sha256Hex(blob: Blob): Promise<string> {
  const h = new Sha256();
  const step = 4 * 1024 * 1024;
  for (let o = 0; o < blob.size; o += step) h.update(new Uint8Array(await blob.slice(o, o + step).arrayBuffer()));
  return h.hex();
}

function apiUrl(p: string): string {
  return new URL(`api/${p}`, document.baseURI).toString();
}

async function call<T>(p: string, init: RequestInit): Promise<T> {
  const r = await fetch(apiUrl(p), { credentials: 'same-origin', cache: 'no-store', ...init, headers: { 'x-hca-csrf': csrfToken(), ...(init.headers ?? {}) } });
  const text = await r.text();
  const data = text ? JSON.parse(text) : {};
  if (!r.ok) throw Object.assign(new Error(data.error ?? r.statusText), { status: r.status, data });
  return data as T;
}

/**
 * Chunked, resumable upload. On a network error it asks the server how much
 * arrived and continues from there (a few retries); a resent chunk is ignored
 * by the server. Videos stay as-is (the server samples frames).
 */
export async function uploadFile(sessionId: string, blob: Blob, name: string, mime: string, onProgress: (p: number) => void, signal: AbortSignal): Promise<UploadDto> {
  const u = await call<UploadDto>('uploads', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: sessionId, name, mime, size: blob.size }), signal });
  let offset = 0;
  let failures = 0;
  while (offset < blob.size) {
    if (signal.aborted) throw new Error('cancelled');
    const chunk = blob.slice(offset, offset + u.chunk_size);
    try {
      const r = await call<{ received: number }>(`uploads/${u.id}?offset=${offset}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: chunk, signal });
      offset = r.received;
      failures = 0;
      onProgress(offset / blob.size);
    } catch (err) {
      if (signal.aborted) throw err;
      if (++failures > 5) throw err;
      await new Promise((r) => setTimeout(r, 1000 * failures));
      offset = (await call<UploadDto>(`uploads/${u.id}`, { method: 'GET', signal })).received;
    }
  }
  const sha = await sha256Hex(blob);
  let done = await call<UploadDto>(`uploads/${u.id}/complete`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sha256: sha }), signal });
  // Videos are sampled server-side; wait until frames are ready.
  for (let i = 0; i < 180 && done.state === 'processing'; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    done = await call<UploadDto>(`uploads/${u.id}`, { method: 'GET', signal });
  }
  if (done.state !== 'ready') throw new Error(done.error ?? done.state);
  return done;
}

export async function deleteUpload(id: string): Promise<void> {
  await call(`uploads/${id}`, { method: 'DELETE' }).catch(() => undefined);
}
