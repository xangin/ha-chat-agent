import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.ts';

/**
 * Read-only resource snapshot of this add-on's container: per-process memory
 * and CPU (from /proc, sampled over `sampleMs`) and disk use under /data.
 * Only program names and numbers are returned: never command-line arguments,
 * environments or file contents.
 */
export type ProcInfo = { pid: number; name: string; rssMB: number; anonMB: number; fileMB: number; cpuPct: number; threads: number };
export type ResourceSnapshot = {
  processes: ProcInfo[];
  totals: { rssMB: number; anonMB: number; cpuPct: number };
  disk: Array<{ path: string; MB: number; files: number }>;
  heap?: { usedMB: number; totalMB: number };
  sampledMs: number;
  pidsSeen: number;
};

const TICK = 100; // USER_HZ on Linux

function readStat(pid: number): { comm: string; ticks: number; threads: number } | null {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = s.lastIndexOf(')');
    const comm = s.slice(s.indexOf('(') + 1, close);
    const f = s.slice(close + 2).split(' ');
    // fields after ")": state(0) ... utime(11) stime(12) ... num_threads(17)
    return { comm, ticks: Number(f[11]) + Number(f[12]), threads: Number(f[17]) };
  } catch {
    return null;
  }
}

function mem(pid: number): { rss: number; anon: number; file: number } {
  try {
    const t = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const kb = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)\\s+kB`).exec(t)?.[1] ?? 0) / 1024;
    return { rss: kb('VmRSS'), anon: kb('RssAnon'), file: kb('RssFile') + kb('RssShmem') };
  } catch {
    return { rss: 0, anon: 0, file: 0 };
  }
}

/** Friendly label from the program name only (argv[0] basename, plus the script name for node). */
function label(pid: number, comm: string): string {
  try {
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    const prog = path.basename(argv[0] ?? comm);
    if (prog === 'node' && argv[1]) return `node ${path.basename(argv[argv.length - 1]!).replace(/[^\w.-]/g, '')}`;
    if (prog === 'codex' && argv[1] === 'app-server') return 'codex app-server';
    return prog.replace(/[^\w.-]/g, '').slice(0, 40) || comm;
  } catch {
    return comm;
  }
}

function pids(): number[] {
  try {
    return fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number);
  } catch {
    return [];
  }
}

function dirSize(dir: string, budget = { files: 20_000 }): { bytes: number; files: number } {
  let bytes = 0;
  let files = 0;
  const walk = (d: string) => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (budget.files-- <= 0) return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          bytes += fs.statSync(p).size;
          files++;
        } catch {
          /* gone */
        }
      }
    }
  };
  walk(dir);
  return { bytes, files };
}

export async function resourceSnapshot(sampleMs = 1000): Promise<ResourceSnapshot> {
  const first = new Map<number, number>();
  for (const pid of pids()) {
    const s = readStat(pid);
    if (s) first.set(pid, s.ticks);
  }
  const t0 = Date.now();
  await new Promise((r) => setTimeout(r, sampleMs));
  const elapsed = (Date.now() - t0) / 1000;
  const processes: ProcInfo[] = [];
  for (const pid of pids()) {
    const s = readStat(pid);
    if (!s) continue;
    const before = first.get(pid) ?? s.ticks;
    const m = mem(pid);
    processes.push({ pid, name: label(pid, s.comm), rssMB: +m.rss.toFixed(1), anonMB: +m.anon.toFixed(1), fileMB: +m.file.toFixed(1), cpuPct: +((((s.ticks - before) / TICK) / elapsed) * 100).toFixed(1), threads: s.threads });
  }
  processes.sort((a, b) => b.rssMB - a.rssMB);
  const sub = (p: string) => path.join(paths.data, p);
  const dirs = ['app', 'home/.codex/sessions', 'home/.codex/log', 'home/.codex', 'home/.tmp', 'workspaces', 'checkpoints', 'uploads'];
  const disk = dirs.map((d) => {
    const { bytes, files } = dirSize(sub(d));
    return { path: `/data/${d}`, MB: +(bytes / 1048576).toFixed(2), files };
  });
  // Codex's own home, item by item (names and sizes only; nothing is opened).
  try {
    for (const e of fs.readdirSync(paths.codexHome, { withFileTypes: true })) {
      const p = path.join(paths.codexHome, e.name);
      let r = { bytes: 0, files: 0 };
      if (e.isDirectory()) r = dirSize(p);
      else if (e.isFile()) r = { bytes: fs.statSync(p).size, files: 1 };
      if (r.bytes > 256 * 1024) disk.push({ path: `/data/home/.codex/${e.name.replace(/[^\w.-]/g, '')}`, MB: +(r.bytes / 1048576).toFixed(2), files: r.files });
    }
  } catch {
    /* not created yet */
  }
  const mu = process.memoryUsage();
  return {
    processes,
    totals: { rssMB: +processes.reduce((a, p) => a + p.rssMB, 0).toFixed(1), anonMB: +processes.reduce((a, p) => a + p.anonMB, 0).toFixed(1), cpuPct: +processes.reduce((a, p) => a + p.cpuPct, 0).toFixed(1) },
    disk,
    heap: { usedMB: +(mu.heapUsed / 1048576).toFixed(1), totalMB: +(mu.heapTotal / 1048576).toFixed(1) },
    sampledMs: Math.round(elapsed * 1000),
    pidsSeen: first.size,
  };
}
