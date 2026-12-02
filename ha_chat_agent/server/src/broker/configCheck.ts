export type ConfigCheck = { result: 'valid' | 'invalid' | 'unknown'; errors: string[]; warnings: string[]; raw: string };

function findCheck(v: unknown, depth = 0): Record<string, unknown> | null {
  if (!v || typeof v !== 'object' || depth > 6) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.result === 'string' && /^(valid|invalid)$/i.test(o.result)) return o;
  for (const k of ['config_check', 'configCheck', 'check_config', 'data', 'result']) {
    const r = findCheck(o[k], depth + 1);
    if (r) return r;
  }
  for (const val of Object.values(o)) {
    const r = findCheck(val, depth + 1);
    if (r) return r;
  }
  return null;
}

function toList(v: unknown): string[] {
  if (v === null || v === undefined || v === '') return [];
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).map((s) => s.slice(0, 500));
  return [String(typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 2000)];
}

/**
 * Extracts HA Core's `{result, errors, warnings}` from the text HA-MCP returns
 * for ha_get_system_health(include="config_check"). Returns null when it
 * cannot be found; callers treat that as "unknown", never as valid.
 */
export function parseConfigCheck(text: string): ConfigCheck | null {
  const candidates: unknown[] = [];
  try {
    candidates.push(JSON.parse(text));
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        candidates.push(JSON.parse(text.slice(start, end + 1)));
      } catch {
        /* not JSON */
      }
    }
  }
  for (const c of candidates) {
    const chk = findCheck(c);
    if (chk) {
      return {
        result: String(chk.result).toLowerCase() === 'valid' ? 'valid' : 'invalid',
        errors: toList(chk.errors),
        warnings: toList(chk.warnings),
        raw: '',
      };
    }
  }
  return null;
}
