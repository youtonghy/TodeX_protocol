/**
 * Agent Calling: one TodeX agent calls another.
 *
 * Two entry points share one backend call layer and one settings layer
 * (`GET|PUT /v2/agent-calling`, see `AgentCallingSettings` in `v2.ts`):
 *
 * - CLI entry: the external API (`/api/v1/*`) authenticated with API keys.
 * - MCP entry: the injected `todex_agents` MCP server; an agent running in
 *   TodeX starts a child conversation with another agent. The parent's
 *   journal records each call as `agent.call.*` events, projected into
 *   `ConversationRuntime.agentCalls`.
 */

/** MCP server name agents see; tools appear as `mcp__todex_agents__agent_run`. */
export const AGENT_CALLING_SERVER = 'todex_agents';

/** Tools of {@link AGENT_CALLING_SERVER}; each mirrors an `/api/v1` endpoint. */
export const AGENT_CALLING_TOOLS = ['agents_list', 'agent_run', 'agent_turn', 'agent_wait', 'agent_status', 'agent_cancel'] as const;
export type AgentCallingTool = typeof AGENT_CALLING_TOOLS[number];

/** The `/api/v1` endpoint each tool mirrors (`agent_wait` and `agent_status` have none). */
export const AGENT_CALLING_TOOL_ENDPOINTS: Record<AgentCallingTool, string | null> = {
  agents_list: 'GET /agents',
  agent_run: 'POST /runs',
  agent_turn: 'POST /conversations/{id}/turns',
  agent_wait: null,
  agent_status: null,
  agent_cancel: 'POST /conversations/{id}/cancel',
};

export function isAgentCallingTool(value: unknown): value is AgentCallingTool {
  return typeof value === 'string' && (AGENT_CALLING_TOOLS as readonly string[]).includes(value);
}

/** Status of one call (a child turn) and of a child conversation (its latest turn). */
export type AgentCallStatus = 'running' | 'waiting_permission' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

export const AGENT_CALL_STATUSES: readonly AgentCallStatus[] = ['running', 'waiting_permission', 'completed', 'failed', 'cancelled', 'interrupted'];

export function isActiveAgentCallStatus(status: AgentCallStatus): boolean {
  return status === 'running' || status === 'waiting_permission';
}

export type AgentCallError = { code?: string; message: string };

/** Who stopped a cancelled call: the user (in the child's conversation or a
 * client's stop button), the calling agent (`agent_cancel`, or `agent_turn`
 * with `interrupt`), or the parent's own turn ending. */
export type AgentCallStoppedBy = 'user' | 'caller' | 'parent';

export const AGENT_CALL_STOPPED_BY: readonly AgentCallStoppedBy[] = ['user', 'caller', 'parent'];

/** One turn of a child conversation, started by `agent_run` or `agent_turn`. */
export type AgentCallTurn = {
  childTurnId: string;
  /** The task the parent agent sent. */
  text: string;
  model?: string;
  reasoningEffort?: string;
  status: AgentCallStatus;
  output?: string;
  error?: AgentCallError;
  /** Set on a cancelled turn (by backends that report it). */
  stoppedBy?: AgentCallStoppedBy;
  /** ISO 8601. */
  startedAt?: string;
  durationMs?: number;
  /** Started with `background: true`: the call returned at once, and the
   * turn's end wakes the parent with a notice (see {@link agentCallNoticeTurnId}). */
  background?: boolean;
};

/** A child conversation as the parent's journal describes it. */
export type AgentCallSession = {
  childConversationId: string;
  /** Provider id (`codex`, `claude-code`, ...); '' until the start event is loaded. */
  agent: string;
  title?: string;
  /** The Agent preset `agent_run` launched the child with (its system prompt and locked fields). */
  presetId?: string;
  presetName?: string;
  /** The latest turn's status. */
  status: AgentCallStatus;
  /** Start order. */
  turns: AgentCallTurn[];
  /** Sequence of the newest parent event about this child. */
  updatedSequence: number;
};

// ---- Parent conversation events ---------------------------------------------
// Payload keys name the child explicitly; `turnId`/`conversationId` belong to
// the parent (the supervisor stamps the parent's turn id into payloads).

/** `agent.call.started` */
export type AgentCallStartedEvent = {
  childConversationId: string;
  childTurnId: string;
  agent: string;
  model?: string;
  reasoningEffort?: string;
  text: string;
  title?: string;
  /** Set when the child runs an Agent preset (`GET /v2/agent-presets`). */
  presetId?: string;
  presetName?: string;
  /** A background call: its end wakes the parent. */
  background?: true;
  status: 'running';
  startedAt: string;
};

/** `agent.call.updated` */
export type AgentCallUpdatedEvent = {
  childConversationId: string;
  childTurnId: string;
  status: 'running' | 'waiting_permission';
};

/** `agent.call.completed` */
export type AgentCallCompletedEvent = {
  childConversationId: string;
  childTurnId: string;
  status: 'completed';
  output: string;
  durationMs: number;
};

/** `agent.call.failed`; `error.code` is `DAEMON_RESTARTED` for calls a daemon restart cut off. */
export type AgentCallFailedEvent = {
  childConversationId: string;
  childTurnId: string;
  status: 'failed' | 'interrupted';
  error: AgentCallError;
  output?: string;
  durationMs?: number;
};

/** `agent.call.cancelled` */
export type AgentCallCancelledEvent = {
  childConversationId: string;
  childTurnId: string;
  status: 'cancelled';
  /** Absent from backends older than the field. */
  stoppedBy?: AgentCallStoppedBy;
  output?: string;
  durationMs?: number;
};

export type AgentCallEventType = 'agent.call.started' | 'agent.call.updated' | 'agent.call.completed' | 'agent.call.failed' | 'agent.call.cancelled';

/**
 * The Agent Calling tool a provider-native tool name names, or null:
 * `mcp__todex_agents__agent_run` (Claude), `todex_agents.agent_run` (Codex),
 * `todex_agents/agent_run` or `todex_agents__agent_run`.
 */
export function agentCallingToolFromName(name: string): AgentCallingTool | null {
  const match = /^(?:mcp__)?todex_agents(?:__|\.|\/|:)([a-z_]+)$/.exec(name.trim());
  return match && isAgentCallingTool(match[1]) ? match[1] : null;
}

function toolArgs(argsText: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(argsText) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return null;
  }
}

/** The Agent preset an `agent_run` call's arguments (JSON text) name, or ''. */
export function agentCallingToolPreset(argsText: string): string {
  const preset = toolArgs(argsText)?.preset;
  return typeof preset === 'string' ? preset.trim() : '';
}

/** One-line summary of an Agent Calling tool call's arguments (JSON text):
 * `codex · <first line of the task>` for runs, the conversation id otherwise. */
export function agentCallingToolSummary(argsText: string): string {
  const args = toolArgs(argsText);
  if (!args) return '';
  const text = (key: string) => (typeof args[key] === 'string' ? (args[key] as string).trim() : '');
  const task = text('text').split('\n').map(line => line.trim()).find(Boolean) ?? '';
  const shortTask = task.length > 120 ? `${task.slice(0, 120)}…` : task;
  return [text('agent') || text('conversationId'), shortTask].filter(Boolean).join(' · ');
}

const TRUNCATED_TEXT_NOTE = '\n[output truncated]';

function startedAt(turn: AgentCallTurn): number {
  return Date.parse(turn.startedAt ?? '') || 0;
}

/** Whether a call event's recorded task (cut at 16 KiB) is `text`. */
function sameTask(recorded: string, text: string): boolean {
  if (!recorded || !text) return false;
  if (recorded === text) return true;
  return recorded.endsWith(TRUNCATED_TEXT_NOTE) && text.startsWith(recorded.slice(0, -TRUNCATED_TEXT_NOTE.length));
}

/**
 * The agent call (child session and turn) an Agent Calling tool call of the
 * parent is about, from its tool name and arguments (JSON text), or null:
 * `agent_run` by its task (the first turn of a child), `agent_turn` by its
 * conversation and message, `agent_wait` by its conversation and turn (the
 * latest without one). Of several matches the newest wins. Clients use it to
 * put a stop button and a "stopped by you" note on the tool's row.
 */
export function agentCallForTool(
  name: string,
  argsText: string,
  calls: readonly AgentCallSession[],
): { call: AgentCallSession; turn: AgentCallTurn } | null {
  const tool = agentCallingToolFromName(name);
  if (tool !== 'agent_run' && tool !== 'agent_turn' && tool !== 'agent_wait') return null;
  const args = toolArgs(argsText);
  if (!args) return null;
  const text = (key: string) => (typeof args[key] === 'string' ? (args[key] as string) : '');
  if (tool === 'agent_run') {
    const task = text('text');
    let found: { call: AgentCallSession; turn: AgentCallTurn } | null = null;
    for (const call of calls) {
      const turn = call.turns[0];
      if (turn && sameTask(turn.text, task) && (!found || startedAt(turn) >= startedAt(found.turn))) found = { call, turn };
    }
    return found;
  }
  const call = calls.find(item => item.childConversationId === text('conversationId').trim());
  if (!call?.turns.length) return null;
  if (tool === 'agent_turn') {
    const task = text('text');
    const turn = [...call.turns].reverse().find(item => sameTask(item.text, task));
    return turn ? { call, turn } : null;
  }
  const turnId = text('turnId').trim();
  const turn = turnId ? call.turns.find(item => item.childTurnId === turnId) : call.turns[call.turns.length - 1];
  return turn ? { call, turn } : null;
}

/**
 * Prefix of the `clientRequestId` of a user message the backend wrote into
 * the parent when a background agent call ended (the follow-up queue item
 * `agent-call-<childTurnId>`). Such a message is TodeX's notice with the
 * call's result, not something the user typed.
 */
export const AGENT_CALL_NOTICE_PREFIX = 'agent-call-';

/** The child turn whose end a user message announces, from the message's
 * `clientRequestId`, or '' when it is an ordinary message. */
export function agentCallNoticeTurnId(clientRequestId: unknown): string {
  if (typeof clientRequestId !== 'string' || !clientRequestId.startsWith(AGENT_CALL_NOTICE_PREFIX)) return '';
  return clientRequestId.slice(AGENT_CALL_NOTICE_PREFIX.length);
}

/** The agent call (child session and turn) with turn `childTurnId`, or null. */
export function agentCallForTurn(
  childTurnId: string,
  calls: readonly AgentCallSession[],
): { call: AgentCallSession; turn: AgentCallTurn } | null {
  if (!childTurnId) return null;
  for (const call of calls) {
    const turn = call.turns.find(item => item.childTurnId === childTurnId);
    if (turn) return { call, turn };
  }
  return null;
}
