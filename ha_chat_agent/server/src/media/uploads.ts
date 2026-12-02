import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { Store, UploadRow } from '../store/db.ts';
import type { Route } from '../http/server.ts';
import { HttpError, str } from '../http/server.ts';
import { isValidSessionId } from '../shared/paths.ts';
import { sniff, ffmpegAvailable, probeDuration, sceneTimes, pickTimes, extractFrame, fmtTime } from './media.ts';
import { logger } from '../shared/log.ts';

const log = logger('uploads');

export type UploadLimits = { maxBytes: number; totalBytes: number; retentionDays: number; videoMaxFrames: number; videoMaxSeconds: number };

export const CHUNK_SIZE = 1024 * 1024;
const ALLOWED_MIME = /^(image\/(jpeg|png|webp|gif)|video\/(mp4|quicktime|webm))$/;
const ID = /^[0-9a-f]{24}$/;

type Frame = { file: string; t: number; reason: string };
type Meta = { ext?: string; duration?: number; frames?: Frame[]; error?: string };

/**
 * Chunked, resumable uploads to /data/uploads/<session>/.
 * - the server picks ids and file names; the client name is display-only;
 * - chunks must arrive at the current offset (a resent chunk that is fully
 *   below the offset is acknowledged without writing: dedupe);
 * - completion checks size + sha256 + magic bytes; videos are sampled into
 *   at most `videoMaxFrames` JPEG frames with timestamps.
 */
export class Uploads {
  private readonly store: Store;
  private readonly root: string;
  private readonly limits: UploadLimits;

  constructor(store: Store, root: string, limits: UploadLimits) {
    this.store = store;
    this.root = root;
    this.limits = limits;
    fs.mkdirSync(root, { recursive: true, mode: 0o711 });
  }

  private dir(sessionId: string): string {
    if (!isValidSessionId(sessionId)) throw new HttpError(400, 'invalid session id');
    const d = path.join(this.root, sessionId);
    fs.mkdirSync(d, { recursive: true, mode: 0o711 });
    return d;
  }

  private partFile(u: UploadRow): string {
    return path.join(this.dir(u.session_id), `${u.id}.part`);
  }

  private meta(u: UploadRow): Meta {
    try {
      return JSON.parse(u.meta);
    } catch {
      return {};
    }
  }

  finalFile(u: UploadRow): string {
    return path.join(this.dir(u.session_id), `${u.id}.${this.meta(u).ext ?? 'bin'}`);
  }

  dto(u: UploadRow) {
    const m = this.meta(u);
    return {
      id: u.id,
      session_id: u.session_id,
      kind: u.kind,
      mime: u.mime,
      name: u.name,
      size: u.size,
      received: u.received,
      state: u.state,
      chunk_size: CHUNK_SIZE,
      ...(m.duration ? { duration: m.duration } : {}),
      ...(m.frames ? { frames: m.frames.map((f) => ({ t: f.t, label: fmtTime(f.t), reason: f.reason })) } : {}),
      ...(m.error ? { error: m.error } : {}),
    };
  }

  create(sessionId: string, name: string, mime: string, size: number): UploadRow {
    if (!ALLOWED_MIME.test(mime)) throw new HttpError(415, 'only JPEG/PNG/WebP/GIF images and MP4/MOV/WebM videos are accepted');
    if (!Number.isInteger(size) || size <= 0) throw new HttpError(400, 'invalid size');
    if (size > this.limits.maxBytes) throw new HttpError(413, `file is larger than ${Math.round(this.limits.maxBytes / 1048576)} MB`);
    if (this.store.totalUploadBytes() + size > this.limits.totalBytes) throw new HttpError(507, 'upload storage is full; delete old attachments');
    const id = randomBytes(12).toString('hex');
    const kind = mime.startsWith('video/') ? 'video' : 'image';
    this.store.insertUpload({ id, session_id: sessionId, kind, mime, name: name.replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 120) || 'file', size });
    fs.writeFileSync(path.join(this.dir(sessionId), `${id}.part`), '', { mode: 0o600 });
    return this.store.getUpload(id)!;
  }

  get(id: string): UploadRow {
    if (!ID.test(id)) throw new HttpError(400, 'invalid upload id');
    const u = this.store.getUpload(id);
    if (!u) throw new HttpError(404, 'upload not found');
    return u;
  }

  async writeChunk(u: UploadRow, offset: number, body: AsyncIterable<Buffer>): Promise<number> {
    if (u.state !== 'receiving') throw new HttpError(409, 'upload is not receiving');
    if (!Number.isInteger(offset) || offset < 0) throw new HttpError(400, 'invalid offset');
    const chunks: Buffer[] = [];
    let len = 0;
    for await (const c of body) {
      len += c.length;
      if (len > CHUNK_SIZE) throw new HttpError(413, 'chunk too large');
      chunks.push(c);
    }
    const data = Buffer.concat(chunks);
    if (offset + data.length <= u.received) return u.received; // duplicate chunk
    if (offset !== u.received) throw new HttpError(409, `expected offset ${u.received}`);
    if (offset + data.length > u.size) throw new HttpError(413, 'more data than declared');
    fs.appendFileSync(this.partFile(u), data);
    const received = offset + data.length;
    this.store.updateUpload(u.id, { received });
    return received;
  }

  async complete(u: UploadRow, sha: string): Promise<UploadRow> {
    if (u.state === 'ready' || u.state === 'processing') return u;
    if (u.state !== 'receiving') throw new HttpError(409, `upload is ${u.state}`);
    if (u.received !== u.size) throw new HttpError(409, `incomplete: ${u.received}/${u.size}`);
    const part = this.partFile(u);
    const buf = fs.readFileSync(part);
    const actual = createHash('sha256').update(buf).digest('hex');
    if (!/^[0-9a-f]{64}$/.test(sha) || actual !== sha) {
      this.fail(u, 'checksum mismatch');
      throw new HttpError(422, 'checksum mismatch');
    }
    const type = sniff(buf.subarray(0, 64));
    if (!type) {
      this.fail(u, 'unsupported or unrecognised file content');
      throw new HttpError(415, 'unsupported or unrecognised file content');
    }
    const meta: Meta = { ext: type.ext };
    this.store.updateUpload(u.id, { sha256: actual, kind: type.kind, mime: type.mime, meta: JSON.stringify(meta), state: type.kind === 'video' ? 'processing' : 'ready' });
    const fresh = this.store.getUpload(u.id)!;
    fs.renameSync(part, this.finalFile(fresh));
    fs.chmodSync(this.finalFile(fresh), 0o644);
    if (type.kind === 'video') void this.processVideo(fresh);
    return this.store.getUpload(u.id)!;
  }

  private fail(u: UploadRow, error: string): void {
    this.store.updateUpload(u.id, { state: 'error', meta: JSON.stringify({ ...this.meta(u), error }) });
    fs.rmSync(this.partFile(u), { force: true });
  }

  private async processVideo(u: UploadRow): Promise<void> {
    const file = this.finalFile(u);
    const meta = this.meta(u);
    try {
      if (!ffmpegAvailable()) throw new Error('ffmpeg is not available');
      const duration = await probeDuration(file);
      if (duration > this.limits.videoMaxSeconds) throw new Error(`video is longer than ${this.limits.videoMaxSeconds} s`);
      const scenes = await sceneTimes(file);
      const times = pickTimes(duration, scenes, this.limits.videoMaxFrames);
      const framesDir = path.join(path.dirname(file), `${u.id}-frames`);
      fs.mkdirSync(framesDir, { recursive: true, mode: 0o755 });
      try {
        if (process.getuid?.() === 0) fs.chownSync(framesDir, 65534, 65534);
      } catch {
        /* ignore */
      }
      const frames: Frame[] = [];
      for (const [i, t] of times.entries()) {
        const out = path.join(framesDir, `${String(i + 1).padStart(2, '0')}.jpg`);
        try {
          await extractFrame(file, t.t, out);
          if (fs.existsSync(out) && sniff(fs.readFileSync(out).subarray(0, 16))?.mime === 'image/jpeg') frames.push({ file: out, t: t.t, reason: t.reason });
        } catch (err) {
          log.warn(`frame at ${t.t}s failed`, (err as Error).message);
        }
      }
      if (!frames.length) throw new Error('no frames could be extracted');
      this.store.updateUpload(u.id, { state: 'ready', meta: JSON.stringify({ ...meta, duration: Math.round(duration * 10) / 10, frames }) });
      log.info(`video ${u.id}: ${frames.length} frames from ${duration.toFixed(1)} s`);
    } catch (err) {
      this.store.updateUpload(u.id, { state: 'error', meta: JSON.stringify({ ...meta, error: String((err as Error).message).slice(0, 200) }) });
    }
  }

  remove(u: UploadRow): void {
    const d = this.dir(u.session_id);
    for (const f of fs.readdirSync(d)) if (f.startsWith(u.id)) fs.rmSync(path.join(d, f), { recursive: true, force: true });
    this.store.deleteUpload(u.id);
  }

  removeSession(sessionId: string): void {
    for (const u of this.store.listUploads(sessionId)) this.remove(u);
    try {
      fs.rmSync(this.dir(sessionId), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  cleanup(): number {
    const old = this.store.uploadsOlderThan(Date.now() - this.limits.retentionDays * 86_400_000);
    for (const u of old) this.remove(u);
    return old.length;
  }

  /** Validates `attachments` on a message: ready uploads of the same session. */
  messageMeta(sessionId: string, body: Record<string, unknown>): Record<string, unknown> {
    const ids = body.attachments;
    if (ids === undefined || ids === null) return {};
    if (!Array.isArray(ids) || ids.length > 10) throw new HttpError(400, 'attachments must be a list of up to 10 ids');
    const out = ids.map((id) => {
      const u = this.get(String(id));
      if (u.session_id !== sessionId) throw new HttpError(400, 'attachment belongs to another session');
      if (u.state !== 'ready') throw new HttpError(409, `attachment ${u.name} is ${u.state}`);
      return { id: u.id, kind: u.kind, name: u.name, ...(u.kind === 'video' ? { duration: this.meta(u).duration, frames: (this.meta(u).frames ?? []).length } : {}) };
    });
    return out.length ? { attachments: out } : {};
  }

  /** Image paths + a text note for the agent input (videos become sampled frames). */
  agentInput(meta: Record<string, unknown>): { images: string[]; note: string } {
    const list = Array.isArray(meta.attachments) ? (meta.attachments as Array<{ id: string }>) : [];
    const images: string[] = [];
    const notes: string[] = [];
    for (const a of list) {
      const u = this.store.getUpload(a.id);
      if (!u || u.state !== 'ready') continue;
      if (u.kind === 'image') {
        images.push(this.finalFile(u));
        notes.push(`圖片「${u.name}」= 第 ${images.length} 張附圖`);
      } else {
        const m = this.meta(u);
        const frames = m.frames ?? [];
        const first = images.length + 1;
        for (const f of frames) images.push(f.file);
        notes.push(
          `影片「${u.name}」長度 ${m.duration ?? '?'} 秒。你收到的是 ${frames.length} 張抽樣影格（第 ${first}–${images.length} 張附圖），不是完整影片：` +
            frames.map((f, i) => `#${first + i} ${fmtTime(f.t)}${f.reason === 'scene' ? '（畫面變化）' : ''}`).join('、'),
        );
      }
    }
    return { images, note: notes.length ? `\n\n[附件]\n${notes.join('\n')}` : '' };
  }
}

export function uploadRoutes(uploads: Uploads, store: Store): Route {
  return async ({ method, seg, url, req, readJson, send }) => {
    const [a, b, c] = seg;
    if (a !== 'uploads') return false;
    if (method === 'POST' && !b) {
      const body = await readJson();
      const sessionId = str(body.session_id, 'session_id', 64);
      if (!isValidSessionId(sessionId) || !store.getSession(sessionId)) throw new HttpError(404, 'session not found');
      const u = uploads.create(sessionId, str(body.name, 'name', 300), str(body.mime, 'mime', 100), Number(body.size));
      return send(201, uploads.dto(u)), true;
    }
    if (!b) return false;
    const u = uploads.get(b);
    if (method === 'GET' && !c) return send(200, uploads.dto(u)), true;
    if (method === 'PUT' && !c) {
      if (!/^application\/octet-stream\b/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'expected application/octet-stream');
      const received = await uploads.writeChunk(u, Number(url.searchParams.get('offset')), req as AsyncIterable<Buffer>);
      return send(200, { received }), true;
    }
    if (method === 'POST' && c === 'complete') {
      const body = await readJson();
      return send(200, uploads.dto(await uploads.complete(u, str(body.sha256, 'sha256', 64)))), true;
    }
    if (method === 'DELETE' && !c) {
      uploads.remove(u);
      return send(200, { ok: true }), true;
    }
    return false;
  };
}
