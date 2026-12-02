/**
 * Tool policy. Tiers (docs/MCP_CAPABILITIES.md):
 *   R  read-only, runs without asking
 *   C  control, needs a confirmation card
 *   W  configuration write, diff + confirmation (maintenance mode may auto-allow whitelisted ones)
 *   H  high risk, separate confirmation every time, never auto-allowed
 *   X  blocked: never exposed to the agent
 *
 * Tool annotations (readOnlyHint, destructiveHint) are NOT trusted. Unknown
 * tools are X. Decisions depend on the tool AND its arguments.
 */

export type Tier = 'R' | 'C' | 'W' | 'H' | 'X';
export type PermissionMode = 'read_only' | 'confirm' | 'maintenance';

export type Classification = {
  tier: Tier;
  /** Short machine-readable reason (shown in cards and audit). */
  reason: string;
  /** Entities / files / objects this call touches, when known. */
  targets: string[];
  /** Arguments after forced safe values (e.g. include_screenshot=false). */
  args: Record<string, unknown>;
};

const ORDER: Record<Tier, number> = { R: 0, C: 1, W: 2, H: 3, X: 4 };
export const maxTier = (...t: Tier[]): Tier => t.reduce((a, b) => (ORDER[b] > ORDER[a] ? b : a), 'R');

const READ = new Set([
  'ha_get_skill_guide', 'ha_search', 'ha_get_overview', 'ha_get_state', 'ha_get_entity', 'ha_get_device',
  'ha_list_floors_areas', 'ha_list_services', 'ha_get_zone', 'ha_get_todo', 'ha_config_get_automation',
  'ha_config_get_script', 'ha_config_get_scene', 'ha_config_list_helpers', 'ha_config_list_groups',
  'ha_config_get_label', 'ha_config_get_category', 'ha_config_get_dashboard', 'ha_config_list_dashboard_resources',
  'ha_eval_template', 'ha_get_system_health', 'ha_get_automation_traces', 'ha_get_logs', 'ha_get_history',
  'ha_get_integration', 'ha_get_hacs_info', 'ha_get_app', 'ha_get_operation_status', 'ha_config_get_calendar_events',
]);

const CONTROL = new Set(['ha_get_camera_image', 'ha_set_todo_item', 'ha_remove_todo_item', 'ha_config_set_calendar_event', 'ha_config_remove_calendar_event']);

const WRITE = new Set([
  'ha_config_set_automation', 'ha_config_set_script', 'ha_config_set_scene', 'ha_config_set_helper',
  'ha_config_set_dashboard', 'ha_config_set_group', 'ha_config_set_label', 'ha_config_set_category',
  'ha_set_area_or_floor', 'ha_set_entity', 'ha_set_device', 'ha_set_zone',
]);

const HIGH = new Set([
  'ha_restart', 'ha_config_remove_automation', 'ha_config_remove_script', 'ha_config_remove_scene',
  'ha_config_delete_dashboard', 'ha_remove_entity', 'ha_remove_device', 'ha_remove_helpers_integrations',
  'ha_config_set_dashboard_resource', 'ha_config_remove_group', 'ha_config_remove_label', 'ha_config_remove_category',
  'ha_remove_area_or_floor', 'ha_remove_zone',
]);

const BLOCKED = new Set([
  'ha_manage_app', 'ha_manage_hacs', 'ha_manage_updates', 'ha_set_integration', 'ha_manage_radio',
  'ha_manage_pipeline', 'ha_manage_theme', 'ha_manage_logs', 'ha_call_event', 'ha_bulk_control',
  'ha_report_issue', 'ha_config_delete_dashboard_resource',
]);

// ---- ha_call_service ----
const CONTROL_DOMAINS = new Set(['light', 'switch', 'fan', 'media_player', 'input_boolean', 'input_number', 'input_select', 'input_text', 'input_datetime', 'input_button', 'button', 'number', 'select', 'counter', 'timer', 'humidifier', 'vacuum', 'remote', 'todo', 'persistent_notification']);
const HIGH_DOMAINS = new Set(['lock', 'alarm_control_panel', 'cover', 'climate', 'water_heater', 'siren', 'valve', 'lawn_mower']);
const INDIRECT_DOMAINS = new Set(['script', 'automation', 'scene', 'homeassistant']);
const BYPASS_DOMAINS = new Set(['shell_command', 'rest_command', 'python_script', 'pyscript', 'hassio', 'mqtt', 'recorder', 'system_log', 'backup', 'notify', 'tts', 'logger', 'frontend', 'cloud', 'conversation', 'zwave_js', 'zha', 'esphome', 'update', 'device_tracker']);
const ENTITY_ID = /^[a-z_][a-z0-9_]*\.[a-z0-9_]+$/;

export type PolicyConfig = {
  /** Extra entity ids treated as high power / safety relevant (H). */
  highRiskEntities?: string[];
  /** Extra `domain` names the user allowed as C. */
  extraControlDomains?: string[];
};

function asList(v: unknown): string[] {
  if (typeof v === 'string') return v.split(',').map((s) => s.trim()).filter(Boolean);
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  return [];
}

function classifyService(args: Record<string, unknown>, cfg: PolicyConfig): Classification {
  const domain = String(args.domain ?? '');
  const service = String(args.service ?? '');
  const data = (args.data && typeof args.data === 'object' ? args.data : {}) as Record<string, unknown>;
  const target = (args.target && typeof args.target === 'object' ? args.target : {}) as Record<string, unknown>;
  const base = { args, targets: [] as string[] };
  if (!/^[a-z_][a-z0-9_]*$/.test(domain) || !/^[a-z_][a-z0-9_]*$/.test(service)) return { ...base, tier: 'X', reason: 'invalid_service' };
  if (args.ws_command !== undefined || data.ws_command !== undefined) return { ...base, tier: 'X', reason: 'ws_command' };
  if (BYPASS_DOMAINS.has(domain)) return { ...base, tier: 'X', reason: `bypass_domain:${domain}` };
  if (service === 'reload' || /^reload/.test(service)) return { ...base, tier: 'X', reason: 'use_ha_reload_core' };
  if (domain === 'homeassistant' && /^(restart|stop|check_config|update_entity|set_location)$/.test(service)) return { ...base, tier: 'X', reason: `homeassistant.${service}` };

  const entities = [...asList(args.entity_id), ...asList(data.entity_id), ...asList(target.entity_id)];
  const indirectTargets = ['device_id', 'area_id', 'label_id', 'floor_id'].flatMap((k) => asList(target[k]).concat(asList(data[k])));
  if (entities.some((e) => e !== 'all' && !ENTITY_ID.test(e)) || entities.includes('all')) return { ...base, tier: 'X', reason: 'invalid_or_all_entities', targets: entities };

  let tier: Tier;
  let reason: string;
  if (HIGH_DOMAINS.has(domain)) [tier, reason] = ['H', `high_risk_domain:${domain}`];
  else if (INDIRECT_DOMAINS.has(domain)) [tier, reason] = ['H', `indirect_execution:${domain}`];
  else if (CONTROL_DOMAINS.has(domain) || cfg.extraControlDomains?.includes(domain)) [tier, reason] = ['C', `control:${domain}`];
  else return { ...base, tier: 'X', reason: `unknown_domain:${domain}`, targets: entities };

  for (const e of entities) {
    const d = e.split('.')[0]!;
    if (HIGH_DOMAINS.has(d) || INDIRECT_DOMAINS.has(d) || cfg.highRiskEntities?.includes(e)) [tier, reason] = ['H', `high_risk_target:${e}`];
  }
  if (indirectTargets.length) {
    // Area/device/label targets can fan out to anything; we don't expand them silently.
    tier = maxTier(tier, 'H');
    reason = `${reason};broad_target`;
  }
  if (!entities.length && !indirectTargets.length && tier === 'C') reason = `${reason};no_target`;
  return { tier, reason, targets: [...entities, ...indirectTargets.map((t) => `target:${t}`)], args };
}

function classifyBackup(args: Record<string, unknown>): Classification {
  const scope = String(args.scope ?? '');
  const action = String(args.action ?? '');
  const base = { args, targets: [] as string[] };
  if (scope === 'edits' && ['list', 'view', 'diff'].includes(action)) return { ...base, tier: 'R', reason: 'backup_read' };
  if (scope === 'snapshot' && action === 'list') return { ...base, tier: 'R', reason: 'backup_read' };
  if (scope === 'edits' && action === 'restore') return { ...base, tier: 'W', reason: 'edits_restore' };
  if (scope === 'snapshot' && action === 'create') return { ...base, tier: 'C', reason: 'snapshot_create' };
  return { ...base, tier: 'X', reason: `backup:${scope}.${action}` };
}

/** Pure classification of an HA-MCP call. */
export function classify(tool: string, rawArgs: Record<string, unknown>, cfg: PolicyConfig = {}): Classification {
  const args = { ...rawArgs };
  const base = { args, targets: [] as string[] };
  if (JSON.stringify(args).includes('ws_command')) return { ...base, tier: 'X', reason: 'ws_command' };
  if (BLOCKED.has(tool)) return { ...base, tier: 'X', reason: 'blocked_tool' };

  if (tool === 'ha_call_service') return classifyService(args, cfg);
  if (tool === 'ha_manage_backup') return classifyBackup(args);
  if (tool === 'ha_manage_blueprints') {
    return ['list', 'get', 'substitute'].includes(String(args.action ?? '')) ? { ...base, tier: 'R', reason: 'blueprint_read' } : { ...base, tier: 'X', reason: 'blueprint_write' };
  }
  if (tool === 'ha_manage_energy_prefs') {
    return args.dry_run === true || ['get', 'read'].includes(String(args.action ?? '')) ? { ...base, tier: 'R', reason: 'energy_read' } : { ...base, tier: 'X', reason: 'energy_write' };
  }
  if (tool === 'ha_reload_core') {
    const target = String(args.target ?? '');
    if (target === 'all' || target === 'core') return { ...base, tier: 'H', reason: `reload:${target}`, targets: [target] };
    if (!/^[a-z_][a-z0-9_]*$/.test(target) && !args.entry_id) return { ...base, tier: 'X', reason: 'reload_target_invalid' };
    return { ...base, tier: 'W', reason: `reload:${target || 'entry'}`, targets: [target || String(args.entry_id)] };
  }
  if (tool === 'ha_restart') {
    if (args.safe_mode === true) return { ...base, tier: 'X', reason: 'restart_safe_mode' };
    return { ...base, tier: 'H', reason: 'restart' };
  }
  if (READ.has(tool)) {
    if (tool === 'ha_config_get_dashboard') args.include_screenshot = false;
    if (tool === 'ha_get_integration' && args.include_diagnostics === true) return { ...base, tier: 'C', reason: 'diagnostics' };
    return { ...base, tier: 'R', reason: 'read' };
  }
  if (CONTROL.has(tool)) return { ...base, tier: 'C', reason: tool === 'ha_get_camera_image' ? 'camera_privacy' : 'control' };
  if (WRITE.has(tool)) {
    if (args.python_transform !== undefined) return { ...base, tier: 'X', reason: 'python_transform' };
    if (args.run_actions === true || args.run === true || args.activate === true) return { ...base, tier: 'H', reason: 'write_and_execute' };
    return { ...base, tier: 'W', reason: 'config_write' };
  }
  if (HIGH.has(tool)) return { ...base, tier: 'H', reason: 'destructive' };
  return { ...base, tier: 'X', reason: 'unknown_tool' };
}

/** Tier ceiling for exposing a tool at all (before arguments are known). */
export function exposureTier(tool: string): Tier {
  if (BLOCKED.has(tool)) return 'X';
  if (tool === 'ha_call_service' || tool === 'ha_reload_core' || tool === 'ha_manage_backup' || tool === 'ha_manage_blueprints' || tool === 'ha_manage_energy_prefs') return 'C';
  if (READ.has(tool)) return 'R';
  if (CONTROL.has(tool)) return 'C';
  if (WRITE.has(tool)) return 'W';
  if (HIGH.has(tool)) return 'H';
  return 'X';
}

export type Decision = { action: 'allow' | 'ask' | 'deny'; reason: string };

/**
 * Per-chat mode, switchable at any time (like a coding agent's modes):
 *   ask     every C/W/H change shows a card (session grants and the
 *           maintenance allow-list still apply)
 *   auto    C and W run without a card; H still asks          (default)
 *   bypass  everything runs without a card, H included
 *   plan    read-only: investigate and propose, no changes
 * X tools are blocked in every mode; the add-on option permission_mode
 * read_only is a hard ceiling over all chats.
 */
export type ChatMode = 'ask' | 'auto' | 'bypass' | 'plan';
export const CHAT_MODES: ChatMode[] = ['auto', 'bypass', 'ask', 'plan'];

export function decide(
  c: Classification,
  mode: PermissionMode,
  opts: { chatMode?: ChatMode; granted?: boolean; maintenanceAllowed?: boolean; schemaChanged?: boolean } = {},
): Decision {
  const chat = opts.chatMode ?? 'ask';
  if (c.tier === 'X') return { action: 'deny', reason: `blocked:${c.reason}` };
  if (mode === 'read_only' && c.tier !== 'R') return { action: 'deny', reason: 'read_only_mode' };
  if (c.tier === 'R') return { action: 'allow', reason: 'read' };
  if (chat === 'plan') return { action: 'deny', reason: 'plan_mode' };
  if (chat === 'bypass') return { action: 'allow', reason: 'bypass_mode' };
  if (opts.schemaChanged) return { action: 'ask', reason: 'schema_changed' };
  if (c.tier === 'H') return { action: 'ask', reason: 'high_risk' };
  if (chat === 'auto') return { action: 'allow', reason: 'auto_mode' };
  if (opts.granted) return { action: 'allow', reason: 'session_grant' };
  if (mode === 'maintenance' && opts.maintenanceAllowed) return { action: 'allow', reason: 'maintenance_whitelist' };
  return { action: 'ask', reason: 'needs_confirmation' };
}
