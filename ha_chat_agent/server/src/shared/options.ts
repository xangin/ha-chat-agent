import fs from 'node:fs';
import { z } from 'zod';
import { registerSecret } from './redact.ts';

// Mirrors config.yaml `schema`. Supervisor already validates types; this is a
// second check so a hand-edited options.json in development fails loudly.

const optStr = (max: number) =>
  z.preprocess((v) => (v === '' || v === null ? undefined : v), z.string().max(max).optional());

export const optionsSchema = z.object({
  log_level: z.enum(['trace', 'debug', 'info', 'warning', 'error']).default('info'),
  locale: z.enum(['zh-Hant', 'en']).default('zh-Hant'),
  auth_mode: z.enum(['none', 'chatgpt', 'api_key']).default('none'),
  openai_api_key: optStr(500),
  mcp_url: optStr(2000),
  model: optStr(100),
  effort: z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.enum(['minimal', 'low', 'medium', 'high', 'xhigh']).optional(),
  ),
  permission_mode: z.enum(['read_only', 'confirm', 'maintenance']).default('confirm'),
  default_chat_mode: z.enum(['auto', 'bypass', 'ask', 'plan']).default('auto'),
  max_active_sessions: z.number().int().min(1).max(4).default(1),
  event_retention_days: z.number().int().min(1).max(365).default(30),
  allowed_users: z.array(z.string().min(1).max(200)).default([]),
  sensitive_paths: z.array(z.string().min(1).max(300)).default([]),
  maintenance_allow: z.array(z.string().min(1).max(120)).default([]),
  high_risk_entities: z.array(z.string().min(1).max(200)).default([]),
  notify_on_complete: z.boolean().default(false),
  notify_on_permission: z.boolean().default(true),
  notify_on_error: z.boolean().default(true),
  notify_threshold: z.number().int().min(0).max(100).default(0),
  mqtt_enabled: z.boolean().default(true),
  image_max_edge: z.number().int().min(512).max(4096).default(2048),
  upload_max_mb: z.number().int().min(1).max(500).default(50),
  upload_total_max_mb: z.number().int().min(10).max(5000).default(500),
  upload_retention_days: z.number().int().min(1).max(365).default(7),
  video_max_frames: z.number().int().min(1).max(30).default(12),
  video_max_seconds: z.number().int().min(5).max(600).default(120),
  extra_system_prompt: optStr(4000),
});
export type Options = z.infer<typeof optionsSchema>;

export function parseOptions(raw: unknown): Options {
  const parsed = optionsSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    // Never echo values (may contain the API key or MCP URL); only field paths.
    const fields = parsed.error.issues.map((i) => i.path.join('.') || '(root)').join(', ');
    throw new Error(`invalid add-on options: ${fields}`);
  }
  if (parsed.data.auth_mode === 'api_key' && !parsed.data.openai_api_key) {
    throw new Error('invalid add-on options: auth_mode is api_key but openai_api_key is empty');
  }
  return parsed.data;
}

export function loadOptions(file: string): Options {
  let raw: unknown = {};
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`cannot read options file: ${(err as Error).message}`);
    }
  }
  const opts = parseOptions(raw);
  registerSecret(opts.openai_api_key);
  if (opts.mcp_url) {
    registerSecret(opts.mcp_url);
    try {
      const p = new URL(opts.mcp_url).pathname;
      if (p.length > 1) registerSecret(p.replace(/^\//, ''));
    } catch {
      /* validated later */
    }
  }
  return opts;
}
