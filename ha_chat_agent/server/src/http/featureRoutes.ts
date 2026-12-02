import { resourceSnapshot } from '../shared/resources.ts';
import type { Route } from './server.ts';
import { HttpError, str } from './server.ts';
import type { Broker } from '../broker/broker.ts';
import type { HaMcpClient } from '../mcp/haClient.ts';
import type { ApprovalBook, ApprovalDecision } from '../policy/approvals.ts';
import type { Store } from '../store/db.ts';
import { PathError } from '../config/files.ts';
import { isValidSessionId } from '../shared/paths.ts';

/** HA capabilities the agent needs (B2). Shown as "missing" when HA-MCP doesn't list them. */
export const REQUIRED_CAPABILITIES: Array<{ key: string; tools: string[] }> = [
  { key: 'query', tools: ['ha_search', 'ha_get_state'] },
  { key: 'control', tools: ['ha_call_service'] },
  { key: 'automation', tools: ['ha_config_get_automation', 'ha_config_set_automation'] },
  { key: 'template', tools: ['ha_eval_template'] },
  { key: 'config_check', tools: ['ha_get_system_health'] },
  { key: 'reload', tools: ['ha_reload_core'] },
  { key: 'traces_logs', tools: ['ha_get_automation_traces', 'ha_get_logs'] },
  { key: 'dashboard', tools: ['ha_config_get_dashboard', 'ha_config_set_dashboard'] },
  { key: 'restart', tools: ['ha_restart'] },
];

export function mcpRoutes(deps: { ha: HaMcpClient; broker: Broker; approvals: ApprovalBook; store: Store; filesMounted: boolean; loadedThreads?: () => Promise<unknown> }): Route {
  return async ({ method, seg, user, readJson, send }) => {
    if (method === 'GET' && seg[0] === 'diag' && seg[1] === 'resources' && seg.length === 2) {
      const [snap, threads] = await Promise.all([resourceSnapshot(1000), deps.loadedThreads ? deps.loadedThreads().catch(() => null) : Promise.resolve(null)]);
      return send(200, { ...snap, codexThreads: threads }), true;
    }
    const [a, b, c] = seg;

    if (a === 'mcp') {
      if (method === 'GET' && !b) {
        const names = new Set(deps.ha.listTools().map((t) => t.name));
        const connected = deps.ha.getStatus().state === 'connected';
        return (
          send(200, {
            configured: deps.ha.configured,
            status: deps.ha.getStatus(),
            tools: deps.broker.toolMatrix(),
            capabilities: REQUIRED_CAPABILITIES.map((cap) => ({ key: cap.key, ok: connected && cap.tools.every((t) => names.has(t)), missing: connected ? cap.tools.filter((t) => !names.has(t)) : cap.tools })),
            config_folder: deps.filesMounted,
            last_config_check: deps.broker.lastConfigCheck(),
          }),
          true
        );
      }
      if (method === 'POST' && b === 'reconnect') {
        deps.store.audit(user.id, 'mcp.reconnect', '');
        return send(200, { status: await deps.ha.reconnect() }), true;
      }
      if (method === 'POST' && b === 'accept-schemas') {
        deps.store.audit(user.id, 'mcp.accept_schemas', '');
        return send(200, { accepted: deps.broker.acceptSchemas() }), true;
      }
      if (method === 'POST' && b === 'config-check') {
        return send(200, { check: await deps.broker.runConfigCheck() }), true;
      }
    }

    if (a === 'approvals' && b && method === 'POST' && !c) {
      if (!/^[0-9a-f]{32}$/.test(b)) throw new HttpError(400, 'invalid approval id');
      const body = await readJson();
      const sessionId = str(body.session_id, 'session_id', 64);
      if (!isValidSessionId(sessionId)) throw new HttpError(400, 'invalid session id');
      const decision = str(body.decision, 'decision', 20) as ApprovalDecision;
      if (!['allow_once', 'allow_session', 'deny'].includes(decision)) throw new HttpError(400, 'invalid decision');
      const ok = deps.approvals.decide(b, sessionId, decision, user.id);
      if (!ok) throw new HttpError(409, 'approval is no longer pending');
      return send(200, { ok: true }), true;
    }

    if (a === 'checkpoints') {
      try {
        if (method === 'GET' && !b) {
          return send(200, { checkpoints: deps.store.listCheckpoints(100).map((r) => ({ id: r.id, session_id: r.session_id, created_at: r.created_at, note: r.note, files: JSON.parse(r.files), state: r.state })) }), true;
        }
        if (b && !/^[0-9TZ]+-[0-9a-f]{8}$/.test(b)) throw new HttpError(400, 'invalid checkpoint id');
        if (method === 'POST' && b && c === 'diff') {
          const body = await readJson();
          return send(200, deps.broker.checkpointDiff(b, str(body.path, 'path', 500))), true;
        }
        if (method === 'POST' && b && c === 'restore') {
          const body = await readJson();
          return send(200, await deps.broker.restoreFromUi(b, str(body.path, 'path', 500), user.id)), true;
        }
      } catch (err) {
        if (err instanceof PathError) throw new HttpError(409, err.message);
        throw err;
      }
    }
    return false;
  };
}
