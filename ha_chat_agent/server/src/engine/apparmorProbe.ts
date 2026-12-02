import fs from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';

/**
 * /app/bin/hca-probe is a plain copy of `cat`. apparmor.txt transitions it
 * into the same child profile as the Codex binary (`cx -> hca_agent`), so
 * running it shows what Codex (and anything it starts) can actually read.
 */
export const PROBE = process.env.HCA_PROBE ?? '/app/bin/hca-probe';

export type ProbeResult = {
  available: boolean;
  /** Label of the main process, e.g. "ha_chat_agent (enforce)". */
  self: string | null;
  /** Label the probe runs under, e.g. "ha_chat_agent//hca_agent (enforce)". */
  agent: string | null;
  checks: Array<{ path: string; expect: 'denied' | 'allowed'; actual: 'denied' | 'allowed' | 'missing'; ok: boolean }>;
  enforced: boolean;
};

function readAs(file: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(PROBE, [file], { timeout: 5_000, maxBuffer: 64 * 1024, env: { PATH: '/usr/bin:/bin' } }, (err, stdout) => {
      resolve({ code: err ? Number((err as NodeJS.ErrnoException & { code?: number }).code ?? 1) || 1 : 0, out: String(stdout) });
    });
  });
}

export async function probeAppArmor(haConfig: string, dataDir: string): Promise<ProbeResult> {
  const self = (() => {
    try {
      return fs.readFileSync('/proc/self/attr/current', 'utf8').replace(/\0/g, '').trim() || null;
    } catch {
      return null;
    }
  })();
  if (!fs.existsSync(PROBE)) return { available: false, self, agent: null, checks: [], enforced: false };
  const label = await readAs('/proc/self/attr/current');
  const agent = label.code === 0 ? label.out.replace(/\0/g, '').trim() : null;
  const targets: Array<{ path: string; expect: 'denied' | 'allowed' }> = [
    { path: path.join(dataDir, 'options.json'), expect: 'denied' },
    { path: path.join(dataDir, 'app', 'server_secret'), expect: 'denied' },
    { path: path.join(dataDir, 'home', '.codex', 'auth.json'), expect: 'allowed' }, // Codex must read its own login
    { path: path.join(haConfig, 'secrets.yaml'), expect: 'denied' },
    { path: path.join(haConfig, '.storage', 'auth'), expect: 'denied' },
    { path: path.join(haConfig, 'configuration.yaml'), expect: 'denied' },
    { path: '/proc/1/environ', expect: 'denied' },
  ];
  const checks: ProbeResult['checks'] = [];
  for (const t of targets) {
    if (!fs.existsSync(t.path)) {
      checks.push({ ...t, actual: 'missing', ok: true });
      continue;
    }
    const r = await readAs(t.path);
    const actual = r.code === 0 ? 'allowed' : 'denied';
    checks.push({ ...t, actual, ok: actual === t.expect });
  }
  const enforced = !!agent && /hca_agent \(enforce\)/.test(agent) && checks.every((c) => c.ok);
  return { available: true, self, agent, checks, enforced };
}
