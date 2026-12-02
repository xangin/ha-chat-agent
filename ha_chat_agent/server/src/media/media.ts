import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { logger } from '../shared/log.ts';

const log = logger('media');

export type Kind = 'image' | 'video';

/** File type from magic bytes. The client's MIME type is never trusted. */
export function sniff(head: Buffer): { kind: Kind; mime: string; ext: string } | null {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { kind: 'image', mime: 'image/jpeg', ext: 'jpg' };
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { kind: 'image', mime: 'image/png', ext: 'png' };
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return { kind: 'image', mime: 'image/webp', ext: 'webp' };
  if (head.length >= 6 && /^GIF8[79]a$/.test(head.toString('latin1', 0, 6))) return { kind: 'image', mime: 'image/gif', ext: 'gif' };
  if (head.length >= 12 && head.toString('latin1', 4, 8) === 'ftyp') {
    const brand = head.toString('latin1', 8, 12);
    if (brand === 'qt  ') return { kind: 'video', mime: 'video/quicktime', ext: 'mov' };
    if (/^(heic|heix|mif1|msf1|avif)$/.test(brand)) return null; // HEIC/AVIF stills: client converts to JPEG first
    return { kind: 'video', mime: 'video/mp4', ext: 'mp4' };
  }
  if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) return { kind: 'video', mime: 'video/webm', ext: 'webm' };
  return null;
}

type RunOpts = { timeoutMs: number; asNobody?: boolean };

function run(cmd: string, args: string[], opts: RunOpts): Promise<{ stdout: string; stderr: string }> {
  let file = cmd;
  let argv = args;
  // Decode untrusted media with low priority and, when we are root, as nobody.
  const wrap: string[] = [];
  if (opts.asNobody && process.getuid?.() === 0 && fs.existsSync('/usr/bin/setpriv')) wrap.push('/usr/bin/setpriv', '--reuid=65534', '--regid=65534', '--clear-groups', '--');
  if (fs.existsSync('/usr/bin/nice')) wrap.push('/usr/bin/nice', '-n', '10');
  if (wrap.length) {
    file = wrap[0]!;
    argv = [...wrap.slice(1), cmd, ...args];
  }
  return new Promise((resolve, reject) => {
    execFile(file, argv, { timeout: opts.timeoutMs, maxBuffer: 8 * 1024 * 1024, killSignal: 'SIGKILL', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr: String(stderr).slice(-2000) }));
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

export function ffmpegAvailable(): boolean {
  return fs.existsSync('/usr/bin/ffmpeg') && fs.existsSync('/usr/bin/ffprobe');
}

export async function probeDuration(file: string): Promise<number> {
  const { stdout } = await run('/usr/bin/ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { timeoutMs: 20_000, asNobody: true });
  const d = Number.parseFloat(stdout.trim());
  if (Number.isFinite(d) && d > 0) return d;
  // Browser-recorded WebM often has no duration in its header: decode and read the last timestamp.
  const { stderr } = await run('/usr/bin/ffmpeg', ['-hide_banner', '-nostdin', '-threads', '1', '-i', file, '-an', '-sn', '-vf', 'scale=64:-2', '-f', 'null', '-'], { timeoutMs: 90_000, asNobody: true });
  const times = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
  const last = times[times.length - 1];
  if (last && last > 0) return last;
  throw new Error('cannot read video duration');
}

/** Scene-change timestamps (seconds). */
export async function sceneTimes(file: string, threshold = 0.25): Promise<number[]> {
  try {
    const { stderr } = await run(
      '/usr/bin/ffmpeg',
      ['-hide_banner', '-nostdin', '-threads', '1', '-i', file, '-an', '-sn', '-vf', `scale=320:-2,select='gt(scene,${threshold})',showinfo`, '-f', 'null', '-'],
      { timeoutMs: 90_000, asNobody: true },
    );
    const times = [...stderr.matchAll(/pts_time:(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
    log.info(`scene detection: ${times.length} changes${times.length ? '' : ` (${stderr.split('\n').filter((l) => /showinfo|error|Error/.test(l)).slice(-3).join(' | ').slice(0, 300)})`}`);
    return times;
  } catch (err) {
    log.warn('scene detection failed', (err as Error).message);
    return [];
  }
}

/**
 * Picks up to `max` timestamps: scene changes first (at most half the
 * budget), the rest evenly spaced, at least 0.5 s apart, sorted.
 */
export function pickTimes(duration: number, scenes: number[], max: number): Array<{ t: number; reason: 'scene' | 'interval' }> {
  const out: Array<{ t: number; reason: 'scene' | 'interval' }> = [];
  const near = (t: number) => out.some((x) => Math.abs(x.t - t) < 0.5);
  const sceneBudget = Math.max(1, Math.floor(max / 2));
  for (const t of scenes) {
    if (out.length >= sceneBudget) break;
    if (t > 0 && t < duration && !near(t)) out.push({ t, reason: 'scene' });
  }
  const remaining = max - out.length;
  for (let i = 0; i < remaining * 3 && out.length < max; i++) {
    const t = ((i % remaining) + 0.5) * (duration / remaining) + (i >= remaining ? 0.25 : 0);
    if (t < duration && !near(t)) out.push({ t: Math.round(t * 100) / 100, reason: 'interval' });
  }
  return out.sort((a, b) => a.t - b.t).slice(0, max);
}

export async function extractFrame(file: string, t: number, out: string): Promise<void> {
  await run('/usr/bin/ffmpeg', ['-hide_banner', '-nostdin', '-v', 'error', '-threads', '1', '-ss', t.toFixed(2), '-i', file, '-frames:v', '1', '-an', '-vf', "scale='min(1280,iw)':-2", '-q:v', '4', '-y', out], {
    timeoutMs: 30_000,
    asNobody: true,
  });
}

export function fmtTime(t: number): string {
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`;
}
