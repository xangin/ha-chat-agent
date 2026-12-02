// Central redaction used by every logger and by audit summaries.
// Anything that might carry a credential must pass through redact() before it
// leaves the process (stdout, SQLite, WebSocket, notifications).

const runtimeSecrets = new Set<string>();

/** Register an exact secret value (API key, MCP secret path, MQTT password). */
export function registerSecret(value: string | null | undefined): void {
  if (value && value.length >= 6) runtimeSecrets.add(value);
}

const PATTERNS: Array<[RegExp, string]> = [
  // OpenAI / Anthropic style API keys.
  [/\bsk-(?:proj-|svcacct-|ant-)?[A-Za-z0-9_-]{16,}/g, 'sk-<redacted>'],
  // JWTs (ChatGPT access/id tokens).
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '<jwt-redacted>'],
  // HA-MCP secret path (http://host:port/private_xxx...).
  [/(https?:\/\/[^\s/"'<>]+)\/private_[A-Za-z0-9_-]+/g, '$1/<redacted>'],
  // Bearer tokens.
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 <redacted>'],
  // key=value / "key": "value" for sensitive keys. Skips values the Bearer rule
  // already handled, so "Authorization: Bearer <redacted>" keeps its scheme word.
  [
    /((?:authorization|x-api-key|api[_-]?key|password|passwd|secret|token|access_token|refresh_token)["']?\s*[:=]\s*["']?)(?!Bearer\s|<redacted>)([^\s"',}&]+)/gi,
    '$1<redacted>',
  ],
];

export function redact(input: string): string {
  let out = input;
  for (const secret of runtimeSecrets) {
    if (out.includes(secret)) out = out.split(secret).join('<redacted>');
  }
  for (const [re, repl] of PATTERNS) out = out.replace(re, repl);
  return out;
}

/** Redact and cap length, for audit summaries and error messages. */
export function summarize(input: unknown, max = 300): string {
  const s = typeof input === 'string' ? input : safeJson(input);
  const r = redact(s);
  return r.length > max ? `${r.slice(0, max)}…(${r.length - max} more chars)` : r;
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}
