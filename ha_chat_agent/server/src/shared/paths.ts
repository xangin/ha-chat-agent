import path from 'node:path';

// All locations derive from HCA_DATA_DIR so tests and local development never
// touch /data. In the container HCA_DATA_DIR is unset and /data is used.
const DATA = process.env.HCA_DATA_DIR ?? '/data';

export const paths = {
  data: DATA,
  /** Supervisor-written add-on options. The agent's AppArmor profile denies reading it. */
  options: process.env.HCA_OPTIONS_FILE ?? path.join(DATA, 'options.json'),
  app: path.join(DATA, 'app'),
  appDb: path.join(DATA, 'app', 'app.db'),
  serverSecret: path.join(DATA, 'app', 'server_secret'),
  /** HOME for the official Codex binary. */
  agentHome: path.join(DATA, 'home'),
  /** CODEX_HOME: Codex's own config, sessions and auth.json. This code never reads auth.json. */
  codexHome: path.join(DATA, 'home', '.codex'),
  /** Private temp dir for Codex and its SQLite (inside the AppArmor-allowed home). */
  codexTmp: path.join(DATA, 'home', '.tmp'),
  workspaces: path.join(DATA, 'workspaces'),
  checkpoints: path.join(DATA, 'checkpoints'),
  uploads: path.join(DATA, 'uploads'),
  /** HA configuration mount (map: homeassistant_config). */
  haConfig: process.env.HCA_HA_CONFIG_DIR ?? '/homeassistant',
  webDist: process.env.HCA_WEB_DIST ?? path.resolve(import.meta.dirname, '../../../web/dist'),
};

const SESSION_ID = /^[A-Za-z0-9-]{8,64}$/;

export function isValidSessionId(id: string): boolean {
  return SESSION_ID.test(id);
}

export function workspaceFor(sessionId: string): string {
  if (!isValidSessionId(sessionId)) throw new Error('invalid session id');
  return path.join(paths.workspaces, sessionId);
}
