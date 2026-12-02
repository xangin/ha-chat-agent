import { logger } from '../shared/log.ts';

const log = logger('supervisor');

/**
 * The only Supervisor endpoint this add-on uses: the MQTT service credentials
 * (`services: mqtt:want`). The token stays in the Node process; Codex's
 * environment never contains SUPERVISOR_TOKEN.
 */
export async function mqttServiceConfig(): Promise<{ host: string; port: number; ssl: boolean; username?: string; password?: string } | null> {
  const token = process.env.SUPERVISOR_TOKEN;
  if (!token) return null;
  try {
    const r = await fetch('http://supervisor/services/mqtt', { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (!r.ok) {
      log.info(`MQTT service not available (HTTP ${r.status})`);
      return null;
    }
    const j = (await r.json()) as { data?: Record<string, unknown> };
    const d = j.data ?? {};
    if (!d.host) return null;
    return {
      host: String(d.host),
      port: Number(d.port ?? 1883),
      ssl: !!d.ssl,
      ...(d.username ? { username: String(d.username) } : {}),
      ...(d.password ? { password: String(d.password) } : {}),
    };
  } catch (err) {
    log.info(`MQTT service lookup failed: ${(err as Error).message}`);
    return null;
  }
}

/** Add-on slug from the container hostname (local-ha-chat-agent -> local_ha_chat_agent). */
export function addonSlug(): string {
  return (process.env.HOSTNAME ?? 'local-ha-chat-agent').replace(/-/g, '_');
}
