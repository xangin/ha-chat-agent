import { redact } from './redact.ts';

const LEVELS = ['trace', 'debug', 'info', 'warning', 'error'] as const;
export type LogLevel = (typeof LEVELS)[number];

let threshold = LEVELS.indexOf('info');

export function setLogLevel(level: string): void {
  const i = LEVELS.indexOf(level as LogLevel);
  if (i >= 0) threshold = i;
}

function emit(level: LogLevel, scope: string, msg: string, extra?: unknown): void {
  if (LEVELS.indexOf(level) < threshold) return;
  let line = `${new Date().toISOString()} [${level.toUpperCase()}] ${scope}: ${msg}`;
  if (extra !== undefined) {
    const detail = extra instanceof Error ? `${extra.name}: ${extra.message}` : safe(extra);
    line += ` ${detail}`;
  }
  const out = redact(line);
  if (level === 'error' || level === 'warning') process.stderr.write(`${out}\n`);
  else process.stdout.write(`${out}\n`);
}

function safe(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export function logger(scope: string) {
  return {
    trace: (m: string, e?: unknown) => emit('trace', scope, m, e),
    debug: (m: string, e?: unknown) => emit('debug', scope, m, e),
    info: (m: string, e?: unknown) => emit('info', scope, m, e),
    warn: (m: string, e?: unknown) => emit('warning', scope, m, e),
    error: (m: string, e?: unknown) => emit('error', scope, m, e),
  };
}
