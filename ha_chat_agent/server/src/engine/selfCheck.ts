import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { codexBinaryPath } from './codexBinary.ts';
import { redact } from '../shared/redact.ts';

/** x86-64 instruction-set extensions; reported for diagnosis only. */
const X86_FLAGS = ['sse4_1', 'sse4_2', 'popcnt', 'avx', 'avx2', 'bmi2'] as const;

export type RuntimeCheck = {
  ok: boolean;
  engineVersion: string | null;
  error: string | null;
  arch: string;
  cpuModel: string | null;
  missingCpuFlags: string[];
};

export function cpuInfo(text?: string): { model: string | null; missing: string[] } {
  let raw = text;
  if (raw === undefined) {
    try {
      raw = fs.readFileSync('/proc/cpuinfo', 'utf8');
    } catch {
      return { model: null, missing: [] };
    }
  }
  const model = /^model name\s*:\s*(.+)$/m.exec(raw)?.[1]?.trim() ?? null;
  const flagsLine = /^flags\s*:\s*(.+)$/m.exec(raw)?.[1];
  if (!flagsLine) return { model, missing: [] };
  const flags = new Set(flagsLine.trim().split(/\s+/));
  return { model, missing: X86_FLAGS.filter((f) => !flags.has(f)) };
}

/** Run `codex --version` once at startup so an unusable binary shows up clearly in the UI. */
export function checkRuntime(env: Record<string, string>): Promise<RuntimeCheck> {
  const { model, missing } = cpuInfo();
  const base = { arch: process.arch, cpuModel: model, missingCpuFlags: missing };
  return new Promise((resolve) => {
    let bin: string;
    try {
      bin = codexBinaryPath();
    } catch (err) {
      return resolve({ ...base, ok: false, engineVersion: null, error: `binary not found: ${(err as Error).message}` });
    }
    execFile(bin, ['--version'], { env, timeout: 30_000, maxBuffer: 64 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const e = err as NodeJS.ErrnoException & { signal?: string | null; code?: unknown };
        const reason = e.signal ? `signal ${e.signal}` : `exit ${String(e.code)}`;
        const detail = redact(String(stderr).split('\n').find((l) => l.trim()) ?? '').slice(0, 200);
        return resolve({ ...base, ok: false, engineVersion: null, error: `codex --version failed: ${reason}${detail ? ` — ${detail}` : ''}` });
      }
      resolve({ ...base, ok: true, engineVersion: String(stdout).trim().slice(0, 100), error: null });
    });
  });
}
