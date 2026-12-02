// DTOs shared by the UI and by server-side tests (no DOM dependencies).

export type ChatMode = 'auto' | 'bypass' | 'ask' | 'plan';
export type SessionDto = { id: string; title: string; model: string | null; effort: string | null; mode: ChatMode | null; state: string; created_at: number; updated_at: number };
export type EventDto = { seq: number; session_id: string; turn_id: string | null; type: string; payload: any; ts: number };
export type AuthView = {
  mode: 'none' | 'chatgpt' | 'api_key';
  status: { ok: boolean; loggedIn: boolean; authMethod: string; fields: Record<string, unknown>; checkedAt: string; mismatch?: boolean } | null;
};
export type McpStatus = { state: 'disabled' | 'connecting' | 'connected' | 'error'; transport: string | null; server: { name: string; version: string } | null; toolCount: number; lastError: string | null; checkedAt: string | null };
export type RateWindow = { usedPercent: number; windowDurationMins: number | null; resetsAt: number | null };
export type StateDto = {
  user: { id: string; name: string };
  auth: AuthView;
  max_seq: number;
  version: string;
  engine: string;
  engine_version: string;
  locale: 'zh-Hant' | 'en';
  timezone: string | null;
  default_model: string | null;
  default_effort: string | null;
  permission_mode: string;
  default_chat_mode: ChatMode;
  mcp_configured: boolean;
  mcp: McpStatus;
  config_folder: boolean;
  apparmor: { available: boolean; enforced: boolean; agent: string | null };
  pending_approvals: number;
  rate_limits: { primary?: RateWindow | null; secondary?: RateWindow | null; planType?: string | null; rateLimitReachedType?: string | null } | null;
  limits: { image_max_edge: number; upload_max_mb: number; video_max_frames: number; video_max_seconds: number; ffmpeg: boolean };
  runtime?: { ok: boolean; error: string | null; arch: string; cpu_model: string | null; missing_cpu_flags: string[] };
};
export type ModelDto = { value: string; displayName: string; description: string; isDefault?: boolean };
export type McpInfo = {
  configured: boolean;
  status: McpStatus;
  tools: Array<{ name: string; tier: string; exposed: boolean; changed: boolean }>;
  capabilities: Array<{ key: string; ok: boolean; missing: string[] }>;
  config_folder: boolean;
  last_config_check: { result: string; errors: string[]; at: number } | null;
};
export type CheckpointDto = { id: string; session_id: string | null; created_at: number; note: string; files: string[]; state: string };
export type ShortcutDto = { id?: string; name: string; icon: string; template: string; action: 'send' | 'fill'; new_session: boolean; model?: string | null };
export type UploadDto = { id: string; session_id: string; kind: string; mime: string; name: string; size: number; received: number; state: string; chunk_size: number; duration?: number; frames?: Array<{ t: number; label: string; reason: string }>; error?: string };
