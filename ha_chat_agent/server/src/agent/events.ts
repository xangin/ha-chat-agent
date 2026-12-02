/** Events an agent session emits to the session manager. Payloads are UI-safe (redacted). */
export type AgentEvent =
  | { type: 'system_init'; payload: { sdk_session_id: string; model: string; engine_version?: string; resumed?: boolean } }
  | { type: 'assistant_delta'; payload: { text: string } }
  | { type: 'assistant_message'; payload: { message_id: string; model: string; text: string } }
  | { type: 'tool_denied'; payload: { kind: string; summary: string } }
  | { type: 'tool_event'; payload: { phase: 'started' | 'finished'; call_id: string; tool: string; [k: string]: unknown } }
  | { type: 'turn_result'; payload: TurnResult }
  | { type: 'rate_limit'; payload: Record<string, unknown> }
  | { type: 'session_error'; payload: { category: ErrorCategory; message: string } }
  | { type: 'closed'; payload: { reason: string } };

export type ErrorCategory = 'auth' | 'ai' | 'network' | 'backend' | 'mcp';

export type TurnResult = {
  subtype: string;
  is_error: boolean;
  duration_ms?: number;
  num_turns?: number;
  total_cost_usd?: number;
  usage?: Record<string, unknown>;
  model_usage?: Record<string, unknown>;
  errors?: string[];
};
