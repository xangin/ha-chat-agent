import { paths } from '../shared/paths.ts';

/** Variables that could change which account or billing path Codex uses. Never inherited. */
const CREDENTIAL_VARS = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID', 'CODEX_ACCESS_TOKEN', 'AZURE_OPENAI_API_KEY'] as const;

/**
 * Complete environment for the Codex app-server child. Nothing from this
 * process leaks unless listed here: no SUPERVISOR_TOKEN, no API keys. The API
 * key (api_key mode) is handed to Codex through account/login/start instead,
 * so the two auth modes can never silently fall back to each other.
 */
export function buildCodexEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: paths.agentHome,
    CODEX_HOME: paths.codexHome,
    LANG: 'C.UTF-8',
    TERM: 'dumb',
    // No browser in the container; the login page shows the device code instead.
    BROWSER: '/bin/true',
    // SQLite (Codex state DB migrations) needs a temp dir it can write under
    // AppArmor; without this it picks /var/tmp and fails with SQLITE_CANTOPEN.
    TMPDIR: paths.codexTmp,
    SQLITE_TMPDIR: paths.codexTmp,
  };
  if (base.TZ) env.TZ = base.TZ;
  for (const v of CREDENTIAL_VARS) delete env[v];
  return env;
}

export const __test = { CREDENTIAL_VARS };
