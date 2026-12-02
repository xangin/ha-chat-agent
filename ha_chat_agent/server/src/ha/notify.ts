import type { HaMcpClient } from '../mcp/haClient.ts';
import { logger } from '../shared/log.ts';
import { addonSlug } from './supervisor.ts';

const log = logger('notify');

/**
 * HA persistent notifications (decision D5: native notifications only, no
 * actionable approvals). Sent by the backend itself through HA-MCP — never
 * by the agent, and never with secrets or approval tokens. Clicking the link
 * opens the add-on panel, where the user decides.
 */
export class Notifier {
  private readonly ha: HaMcpClient;
  private readonly last = new Map<string, number>();

  constructor(ha: HaMcpClient) {
    this.ha = ha;
  }

  panelPath(): string {
    return `/app/${addonSlug()}`;
  }

  async send(notificationId: string, title: string, message: string, cooldownMs = 0): Promise<boolean> {
    const now = Date.now();
    if (cooldownMs && now - (this.last.get(notificationId) ?? 0) < cooldownMs) return false;
    if (this.ha.getStatus().state !== 'connected') {
      log.info(`notification ${notificationId} skipped: HA-MCP not connected`);
      return false;
    }
    try {
      const r = await this.ha.callTool(
        'ha_call_service',
        {
          domain: 'persistent_notification',
          service: 'create',
          data: { notification_id: `hca_${notificationId}`.slice(0, 120), title: title.slice(0, 120), message: `${message.slice(0, 600)}\n\n[開啟 HA Chat Agent](${this.panelPath()})` },
        },
        20_000,
      );
      if (r.isError) {
        log.warn(`notification ${notificationId} failed`);
        return false;
      }
      this.last.set(notificationId, now);
      return true;
    } catch (err) {
      log.warn(`notification ${notificationId} failed: ${(err as Error).message}`);
      return false;
    }
  }

  async dismiss(notificationId: string): Promise<void> {
    if (this.ha.getStatus().state !== 'connected') return;
    await this.ha
      .callTool('ha_call_service', { domain: 'persistent_notification', service: 'dismiss', data: { notification_id: `hca_${notificationId}`.slice(0, 120) } }, 20_000)
      .catch(() => undefined);
  }
}
