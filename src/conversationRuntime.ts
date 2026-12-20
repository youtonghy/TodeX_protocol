/** Shared deterministic projection for both realtime delivery and history replay. */
import { canonicalConversationEventType, contextCompactionStatus, normalizeConversationEvent } from './v2';
import type { ConversationEvent, ContextCompactionState, ExtensionScope, MemoryEntry, ProviderRuntimeState, SubagentRun, SubagentStatus } from './v2';
import { assistantSegmentBase, classifyV2ConversationEvent, contextUsageFromV2Event, coveredAssistantSegmentIds, coveredAssistantSegmentPrefixIds, isStepProgressEntry, shouldAppendV2ConversationEvent, usageRecordFromV2Event } from './mobileParity';
import type { ConversationContextUsage, TimelineEntry, UsageRecord } from './mobileParity';
import { SSH_EXEC_RUN_LIMIT, parseAgentOutputRedactions, parseSshExecRedactedValues, parseSshExecTransfer, type SshExecLogin, type SshExecOutputChunk, type SshExecRun, type SshLoginOutcome } from './ssh';
import type { AgentCameraCapture, DesktopBrowserActionEvent, DesktopCameraEndReason, DesktopComputerActionEvent } from './agentDesktop';
import { AGENT_CALL_STATUSES, AGENT_CALL_STOPPED_BY, isActiveAgentCallStatus, type AgentCallStoppedBy, type AgentCallError, type AgentCallSession, type AgentCallStatus, type AgentCallTurn } from './agentCalling';
export type { AgentCallError, AgentCallSession, AgentCallStatus, AgentCallStoppedBy, AgentCallTurn } from './agentCalling';

type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue => value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
const string = (value: unknown): string => typeof value === 'string' ? value : '';
const SUBAGENT_STATUSES = new Set<string>(['queued', 'running', 'completed', 'failed', 'cancelled']);
const SUBAGENT_STATUS_ALIASES: Record<string, SubagentStatus> = {
  inProgress: 'running', in_progress: 'running', errored: 'failed', notFound: 'failed',
  interrupted: 'cancelled', shutdown: 'cancelled', stopped: 'cancelled', killed: 'cancelled',
  pendingInit: 'queued', pending: 'queued',
};
function reportedSubagentStatus(value: unknown): SubagentStatus | undefined {
  const status = string(value);
  return SUBAGENT_STATUSES.has(status) ? status as SubagentStatus : SUBAGENT_STATUS_ALIASES[status];
}
const number = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
export type RuntimePermission = { id: string; turnId: string; scope?: ExtensionScope; runtimeId?: string; event: ConversationEvent; payload: RecordValue };
export type RuntimeCompaction = ContextCompactionState & { recommended: boolean };
/** The goal the agent pursues on its own across turns (`goal.updated`, Codex
 * `thread/goal/*`). `status`: active, paused, blocked, usageLimited,
 * budgetLimited or complete. */
export type RuntimeGoal = { objective: string; status: string; tokensUsed: number; timeUsedSeconds: number; tokenBudget: number | null; updatedAt: string };
/** One step of the agent's working plan; `status` is normalized. */
export type RuntimePlanStep = { text: string; status: 'pending' | 'in_progress' | 'completed' };
/** The agent's latest working plan for the current turn (`plan.updated`:
 * Codex `turn/plan/updated`, ACP `plan`, Claude Code `TodoWrite`, Pi's
 * `@tintinweb/pi-tasks` task tools). Each update is a full snapshot; a new
 * turn clears it, and Pi re-reports tasks still open when its next turn
 * starts. Never part of the timeline. */
export type RuntimePlan = { turnId: string; explanation?: string; steps: RuntimePlanStep[]; updatedAt: string };
export type NativeQueueItem = { id: string; text: string; status: string };
/** One prompt waiting in the daemon's follow-up queue (`followups.updated`). */
export type FollowUpQueueItem = { id: string; text: string; status: string; queuedAt: string; contentCount: number; skills: string[] };
/** `resumeAt` (ISO 8601) is when a `rate_limited` pause lifts by itself; empty otherwise. */
export type FollowUpQueueState = { items: FollowUpQueueItem[]; paused: boolean; pauseReason: string; pauseMessage: string; resumeAt: string };
export const EMPTY_FOLLOW_UP_QUEUE: FollowUpQueueState = Object.freeze({ items: [], paused: false, pauseReason: '', pauseMessage: '', resumeAt: '' }) as FollowUpQueueState;
/** Reads a backend follow-up queue snapshot (event payload or list result). */
export function parseFollowUpQueue(value: unknown): FollowUpQueueState {
  const snapshot = object(value);
  if (!Array.isArray(snapshot.items)) return EMPTY_FOLLOW_UP_QUEUE;
  const items = snapshot.items.flatMap((entry): FollowUpQueueItem[] => {
    const item = object(entry); const id = string(item.id);
    return id ? [{ id, text: string(item.text), status: string(item.status) || 'queued', queuedAt: string(item.queuedAt),
      contentCount: number(item.contentCount), skills: Array.isArray(item.skills) ? item.skills.map(string).filter(Boolean) : [] }] : [];
  });
  const paused = snapshot.paused === true && items.length > 0;
  return { items, paused, pauseReason: paused ? string(snapshot.pauseReason) : '', pauseMessage: paused ? string(snapshot.pauseMessage) : '',
    resumeAt: paused ? string(snapshot.resumeAt) : '' };
}
/** A queued prompt removed by `conversation.queue.take`, to be edited in the composer. `content` keeps the daemon's prompt content refs. */
export type TakenFollowUp = { id: string; text: string; content: Record<string, unknown>[]; skills: { resourceId: string; name: string }[] };
/** Reads the `item` of a `conversation.queue.take` result. */
export function parseTakenFollowUp(value: unknown): TakenFollowUp | undefined {
  const item = object(value); const id = string(item.id);
  if (!id) return undefined;
  return { id, text: string(item.text),
    content: Array.isArray(item.content) ? item.content.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object' && !Array.isArray(entry)) : [],
    skills: Array.isArray(item.skills) ? item.skills.flatMap((entry) => { const skill = object(entry); const resourceId = string(skill.resourceId); return resourceId ? [{ resourceId, name: string(skill.name) || resourceId }] : []; }) : [] };
}
type ExtensionEventIdentity = { runtimeId: string; eventId: string; sequence: number };
export type ExtensionStatus = ExtensionEventIdentity & { key: string; text: string };
export type ExtensionWidget = ExtensionEventIdentity & { key: string; lines: string[]; placement: 'aboveEditor' | 'belowEditor' };
export type ExtensionEditorRequest = ExtensionEventIdentity & { text: string };
export type ExtensionNotice = ExtensionEventIdentity & {
  message: string; level: 'info' | 'warning' | 'error'; time: string; scope: ExtensionScope;
};
export type ExtensionUiState = {
  runtimeId: string;
  statuses: Record<string, ExtensionStatus>;
  widgets: Record<string, ExtensionWidget>;
  title?: string;
  editorRequest?: ExtensionEditorRequest;
  notices: ExtensionNotice[];
};
const LEGACY_PI_RUNTIME = 'legacy:pi';
function createExtensionUi(runtimeId = '', notices: ExtensionNotice[] = []): ExtensionUiState {
  return { runtimeId, statuses: {}, widgets: {}, notices };
}

export type ConversationRuntime = {
  conversationId: string;
  workspaceId: string;
  appliedSequence: number;
  highWaterSequence: number;
  pendingEvents: Record<number, ConversationEvent>;
  timeline: TimelineEntry[];
  activeTurnId: string;
  status: 'idle' | 'running' | 'waitingPermission' | 'completed' | 'cancelled' | 'failed' | 'interrupted';
  usageRecords: UsageRecord[];
  contextUsage: ConversationContextUsage | null;
  cumulativeUsage: Record<string, number> | null;
  subagents: SubagentRun[];
  /** Child conversations this conversation's agent called through the
   * `todex_agents` MCP server (`agent.call.*`), one per child; active ones
   * first, then settled ones. */
  agentCalls: AgentCallSession[];
  /** Agent `ssh_exec` calls, oldest first (see `ssh.exec.*` events). */
  sshExecs: SshExecRun[];
  /** Agent desktop browser: whether the conversation holds a grant, and its
   * newest actions (`desktop.browser.*`). History pages do not extend it. */
  desktopBrowser: DesktopBrowserState;
  /** Computer Use: whether the conversation holds the screen, and its
   * newest actions (`desktop.computer.*`). History pages do not extend it. */
  desktopComputer: DesktopComputerState;
  /** Agent camera: the session recording now, if any, and how the last one
   * ended (`desktop.camera.*`). */
  desktopCamera: DesktopCameraState;
  compaction: RuntimeCompaction;
  /** `null` when none is set, or none was seen in the loaded history. */
  goal: RuntimeGoal | null;
  /** The current turn's latest plan; `null` when none was reported. */
  plan: RuntimePlan | null;
  memoryEntries: MemoryEntry[];
  pendingPermissions: RuntimePermission[];
  extensionUi: ExtensionUiState;
  providerRuntime?: ProviderRuntimeState;
  /** Retired native instances cannot become current again through delayed frames. */
  retiredRuntimeIds: string[];
  requestedConfig: RecordValue | null;
  effectiveConfig: RecordValue | null;
  configurationStatus: 'unknown' | 'validated' | 'provider-confirmed' | 'pending' | 'rejected';
  configurationRequestId?: string;
  pendingControl?: { requestId: string; turnId: string; status: 'pending' | 'unknown' };
  configurationError?: string;
  messageCategories: Record<string, string>;
  /** Sequence of the chunk that opened the current segment of the shared
   * assistant stream (0: none open). Activity between two chunks starts a new
   * segment so narration interleaves with folded steps; naming segments by
   * their first sequence keeps ids stable however much history is loaded. */
  assistantSegmentStart: number;
  assistantStreamInterrupted: boolean;
  /** How the loaded window's stream began, for joining history paged in below
   * it: the id of the segment its first chunk opened before anything
   * interrupted the stream, `null` when a turn start or step came first, and
   * undefined while nothing decided it yet. */
  floorAssistantSegment?: string | null;
  queueItems: NativeQueueItem[];
  queuePaused: boolean;
  /** The daemon-held follow-up queue; separate from a provider's native queue. */
  followUps: FollowUpQueueState;
  lastProgressAt: string | null;
  /** Provider background tasks (e.g. a CI watcher) the agent still waits on
   * after the model has stopped answering, during the turn and after it
   * completed. Set by `background_tasks_pending`, refreshed by
   * `task_progress`, shrunk by `task_notification`, emptied once the model
   * resumes, a new turn starts (the provider's own follow-up included), the
   * turn ends any other way than completing, or `background_tasks_ended`
   * reports the work gone — so a non-empty list means the conversation is
   * only waiting. */
  backgroundTasks: BackgroundTask[];
};
/** One background task as the provider described it; every field but the id
 * is optional because older backends only announced ids. `toolUseId` names the
 * tool call that launched it, `taskType` the provider's kind (Claude:
 * `local_bash`, `local_agent`, `remote_agent`). */
export type BackgroundTask = {
  taskId: string;
  description?: string;
  taskType?: string;
  toolUseId?: string;
  startedAt?: string;
};
export function createConversationRuntime(conversationId: string, workspaceId: string, appliedSequence = 0): ConversationRuntime {
  return {
    conversationId, workspaceId, appliedSequence, highWaterSequence: 0, pendingEvents: {},
    timeline: [], activeTurnId: '', status: 'idle', usageRecords: [], contextUsage: null, cumulativeUsage: null,
    subagents: [], agentCalls: [], sshExecs: [], desktopBrowser: { granted: false, actions: [] }, desktopComputer: { active: false, actions: [] }, desktopCamera: { active: false }, compaction: { status: 'idle', recommended: false, updatedAt: '' }, goal: null, plan: null, memoryEntries: [],
    messageCategories: {}, assistantSegmentStart: 0, assistantStreamInterrupted: false, queueItems: [], queuePaused: false, followUps: EMPTY_FOLLOW_UP_QUEUE,
    extensionUi: createExtensionUi(), retiredRuntimeIds: [],
    pendingPermissions: [], requestedConfig: null, effectiveConfig: null, configurationStatus: 'unknown', lastProgressAt: null,
    backgroundTasks: [],
  };
}

/** Cached tokens are a subset for included semantics; unknown counts are never added twice. */
export function usageTotalTokens(record: UsageRecord): number {
  return record.totalTokens ?? record.inputTokens + record.outputTokens
    + (record.cacheSemantics === 'additional' ? record.cachedInputTokens + record.cacheWriteTokens : 0);
}
export function upsertUsageRecord(records: UsageRecord[], record: UsageRecord, limit = 2000): UsageRecord[] {
  const previous = records.find(item => item.id === record.id);
  if (previous && (previous.sequence ?? 0) > (record.sequence ?? 0)) return records;
  return [record, ...records.filter(item => item.id !== record.id)].slice(0, limit);
}
function usageProjection(state: ConversationRuntime, event: ConversationEvent, turnId: string): void {
  const usage = contextUsageFromV2Event(event);
  if (!usage) return;
  const payload = object(event.payload);
  const provider = string(event.provider) || string(payload.provider) || 'unknown';
  // A subagent's call or a turn's summed calls do not describe the main
  // context; they only refine its window. Claude turn totals predate the flag.
  const summed = payload.aggregation === 'sum'
    || (provider === 'claude-code' && canonicalConversationEventType(event) === 'usage.updated' && !object(payload.usage).last);
  const previous = state.contextUsage;
  const context = payload.subagentId || summed
    ? previous && usage.contextWindow ? { ...previous, contextWindow: usage.contextWindow } : previous
    : { ...usage, contextWindow: usage.contextWindow
      ?? (previous && (!usage.model || !previous.model || usage.model === previous.model) ? previous.contextWindow : undefined) };
  if (context && context !== previous) {
    state.contextUsage = context;
    state.compaction = { ...state.compaction, usedTokens: context.usedTokens, contextWindow: context.contextWindow,
      recommended: contextCompactionStatus(context.usedTokens, context.contextWindow) === 'recommended' };
  }
  const raw = usageRecordFromV2Event(event, { provider });
  if (!raw) return;
  const normalized = object(payload.usage);
  const tokenUsage = object(payload.tokenUsage ?? object(payload.metadata).tokenUsage);
  const cumulative = object(normalized.cumulative ?? tokenUsage.total);
  const read = (primary: string, alias: string) => number(cumulative[primary] ?? cumulative[alias]);
  const cacheSemantics = string(normalized.cacheSemantics ?? payload.cacheSemantics);
  const semantics: UsageRecord['cacheSemantics'] = cacheSemantics === 'included' || cacheSemantics === 'additional'
    ? cacheSemantics : provider === 'codex' ? 'included' : provider === 'claude-code' ? 'additional' : 'unknown';
  let record: UsageRecord = { ...raw, turnId: turnId || undefined, sequence: event.sequence,
    scope: turnId ? 'turn' : 'unknown', cacheSemantics: semantics };
  if (Object.keys(cumulative).length > 0) {
    const counters = { inputTokens: read('input', 'inputTokens'), outputTokens: read('output', 'outputTokens'),
      cachedInputTokens: read('cacheRead', 'cachedInputTokens'), cacheWriteTokens: read('cacheWrite', 'cacheWriteInputTokens'),
      totalTokens: read('total', 'totalTokens') };
    // Session counters can reset on process replacement. The new epoch starts at zero.
    const prior = state.cumulativeUsage;
    const reset = prior && Object.keys(counters).some(key => counters[key as keyof typeof counters] < (prior[key] ?? 0));
    const baseline = reset ? null : prior;
    const id = `${state.conversationId}:usage:${turnId || 'unattributed'}`;
    const previous = state.usageRecords.find(item => item.id === id);
    record = { ...record, id };
    for (const key of Object.keys(counters) as Array<keyof typeof counters>) {
      record[key] = (previous?.[key] ?? 0) + Math.max(0, counters[key] - (baseline?.[key] ?? 0));
    }
    if (!counters.totalTokens) record.totalTokens = record.inputTokens + record.outputTokens;
    state.cumulativeUsage = counters;
  } else {
    const message = object(payload.message);
    const messageId = string(payload.messageId ?? message.id ?? object(payload.block).id);
    const requestId = string(payload.usageId ?? payload.requestId);
    const messageScope = payload.scope === 'message' || canonicalConversationEventType(event) === 'message.completed';
    // Equal token values cannot prove two provider calls were the same call.
    const identity = messageId || requestId || (messageScope ? event.eventId : turnId || event.eventId);
    record.id = `${state.conversationId}:usage:${identity}`;
    record.scope = messageId || requestId || messageScope ? 'request' : turnId ? 'turn' : 'unknown';
    const explicitTotal = object(normalized.last).total ?? normalized.totalTokens ?? normalized.total_tokens ?? normalized.total
      ?? object(message.usage).totalTokens ?? object(message.usage).total_tokens ?? object(message.usage).total;
    if (typeof explicitTotal === 'number') record.totalTokens = number(explicitTotal);
  }
  // A provider's final turn snapshot, or a running sum of the turn's calls,
  // supersedes its earlier per-request usage.
  if (payload.scope === 'turn' && turnId && ((payload.aggregation === 'snapshot' && payload.final === true) || summed)) {
    state.usageRecords = state.usageRecords.filter(item => item.turnId !== turnId);
    record = { ...record, id: `${state.conversationId}:usage:${turnId}`, scope: 'turn' };
  }
  state.usageRecords = upsertUsageRecord(state.usageRecords, record);
}

const MODEL_ACTIVITY_EVENT = /^(?:message|assistant|reasoning|tool|permission|turn)\./;
function planStepStatus(value: unknown): RuntimePlanStep['status'] {
  return value === 'completed' ? 'completed' : value === 'in_progress' || value === 'inProgress' ? 'in_progress' : 'pending';
}
/** Steps from a normalized `plan.updated` (`steps`), or from the raw `plan`
 * older backends sent (Codex `[{ step, status }]`, ACP `{ entries }`). */
function planSteps(payload: RecordValue): RuntimePlanStep[] {
  const raw = Array.isArray(payload.steps) ? payload.steps
    : Array.isArray(payload.plan) ? payload.plan : object(payload.plan).entries;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(item => {
    const step = object(item);
    const text = string(step.text ?? step.step ?? step.content).trim();
    return text ? [{ text, status: planStepStatus(step.status) }] : [];
  });
}
function projectPlan(state: ConversationRuntime, type: string, payload: RecordValue, turnId: string, time: string): void {
  if (type === 'turn.started') {
    if (state.plan && state.plan.turnId !== turnId) state.plan = null;
  } else if (type === 'plan.updated') {
    const steps = planSteps(payload);
    const explanation = string(payload.explanation).trim();
    state.plan = steps.length > 0 ? { turnId, ...(explanation ? { explanation } : {}), steps, updatedAt: time } : null;
  }
}
function projectBackgroundTasks(state: ConversationRuntime, type: string, payload: RecordValue): void {
  if (type === 'provider.event') {
    const metadata = object(payload.metadata);
    if (payload.providerMethod === 'background_tasks_ended') {
      state.backgroundTasks = [];
    } else if (payload.providerMethod === 'background_tasks_pending') {
      state.backgroundTasks = pendingBackgroundTasks(metadata);
    } else if (payload.providerMethod === 'task_progress' && state.backgroundTasks.length > 0) {
      const description = string(metadata.description);
      if (description) {
        state.backgroundTasks = state.backgroundTasks.map(task => task.taskId === metadata.taskId ? { ...task, description } : task);
      }
    } else if (payload.providerMethod === 'task_notification' && state.backgroundTasks.length > 0) {
      state.backgroundTasks = state.backgroundTasks.filter(task => task.taskId !== metadata.taskId);
    }
  } else if (state.backgroundTasks.length > 0 && type !== 'turn.completed' && MODEL_ACTIVITY_EVENT.test(type)) {
    // A completed turn leaves the tasks running: the provider reports back
    // in a turn of its own.
    state.backgroundTasks = [];
  }
}
/** How long background tasks can keep a provider waiting: Claude Code holds
 * them at most 6 h past the turn. Older ones are gone even when no
 * `background_tasks_ended` reached the journal. */
const BACKGROUND_TASK_HORIZON_MS = 7 * 3600_000;
/** The background tasks still worth showing as awaited at `now`. */
export function awaitedBackgroundTasks(tasks: readonly BackgroundTask[], now = Date.now()): readonly BackgroundTask[] {
  return tasks.filter(task => {
    const started = task.startedAt ? Date.parse(task.startedAt) : NaN;
    return Number.isNaN(started) || now - started < BACKGROUND_TASK_HORIZON_MS;
  });
}
function pendingBackgroundTasks(metadata: RecordValue): BackgroundTask[] {
  // Backends that predate `tasks` only send `taskIds`.
  const source: unknown[] = Array.isArray(metadata.tasks) ? metadata.tasks
    : Array.isArray(metadata.taskIds) ? metadata.taskIds.map(taskId => ({ taskId })) : [];
  return source.flatMap((value): BackgroundTask[] => {
    const item = object(value);
    const taskId = string(item.taskId);
    if (!taskId) return [];
    const task: BackgroundTask = { taskId };
    for (const key of ['description', 'taskType', 'toolUseId', 'startedAt'] as const) {
      const field = string(item[key]);
      if (field) task[key] = field;
    }
    return [task];
  });
}

function permissionScope(payload: RecordValue): ExtensionScope {
  return (payload.scope ?? object(payload.details).scope) === 'session' ? 'session' : 'turn';
}
function permissionRuntimeId(payload: RecordValue): string {
  return string(payload.runtimeId ?? object(payload.details).runtimeId);
}
function clearRuntimePermissions(state: ConversationRuntime, runtimeId: string): void {
  state.pendingPermissions = state.pendingPermissions.filter(item => item.runtimeId !== runtimeId);
  if (state.status === 'waitingPermission' && !state.pendingPermissions.some(item => item.scope !== 'session')) {
    state.status = state.activeTurnId ? 'running' : 'idle';
  }
}
function activateExtensionRuntime(state: ConversationRuntime, runtimeId: string): void {
  const previous = state.extensionUi.runtimeId;
  if (previous === runtimeId) return;
  if (previous) {
    state.retiredRuntimeIds = [...state.retiredRuntimeIds, previous];
    clearRuntimePermissions(state, previous);
  }
  state.extensionUi = createExtensionUi(runtimeId, state.extensionUi.notices);
}
function acceptsRuntimeFrame(state: ConversationRuntime, runtimeId: string): boolean {
  if (!runtimeId || state.retiredRuntimeIds.includes(runtimeId)) return false;
  if (!state.extensionUi.runtimeId) activateExtensionRuntime(state, runtimeId);
  return state.extensionUi.runtimeId === runtimeId
    && !(state.providerRuntime?.runtimeId === runtimeId && state.providerRuntime.status === 'stopped');
}
/** Older backends journalled non-dialog UI requests as opaque provider events. */
function piUiPayload(event: ConversationEvent): RecordValue | undefined {
  const payload = object(event.payload);
  const type = canonicalConversationEventType(event);
  if (type === 'extension.ui') return payload;
  if (type !== 'provider.event' || (payload.provider ?? event.provider) !== 'pi') return undefined;
  const metadata = object(payload.metadata);
  if (payload.providerMethod !== 'extension_ui_request' && metadata.type !== 'extension_ui_request') return undefined;
  return { ...metadata, runtimeId: payload.runtimeId ?? metadata.runtimeId ?? LEGACY_PI_RUNTIME,
    scope: payload.scope ?? metadata.scope ?? 'session' };
}
/** Returns true for events whose effects are confined to the extension surface. */
function projectExtensionEvent(state: ConversationRuntime, event: ConversationEvent): boolean {
  const type = canonicalConversationEventType(event);
  const payload = object(event.payload);
  if (type === 'provider.runtime') {
    const runtimeId = string(payload.runtimeId);
    const status = payload.status;
    if ((payload.provider ?? event.provider) !== 'pi' || !runtimeId || (status !== 'ready' && status !== 'stopped')) return true;
    if (state.retiredRuntimeIds.includes(runtimeId)) return true;
    if (status === 'ready') {
      if (state.providerRuntime?.runtimeId === runtimeId && state.providerRuntime.status === 'stopped') return true;
      activateExtensionRuntime(state, runtimeId);
    } else {
      if (state.extensionUi.runtimeId && state.extensionUi.runtimeId !== runtimeId) return true;
      activateExtensionRuntime(state, runtimeId);
      state.extensionUi = createExtensionUi(runtimeId, state.extensionUi.notices);
      clearRuntimePermissions(state, runtimeId);
    }
    state.providerRuntime = { provider: 'pi', runtimeId, status,
      ...(typeof payload.reason === 'string' ? { reason: payload.reason } : {}) };
    return true;
  }
  const request = piUiPayload(event);
  if (!request) return false;
  const runtimeId = string(request.runtimeId) || LEGACY_PI_RUNTIME;
  if (!acceptsRuntimeFrame(state, runtimeId)) return true;
  const identity = { runtimeId, eventId: event.eventId, sequence: event.sequence };
  const ui = state.extensionUi;
  switch (request.method) {
    case 'notify': {
      if (typeof request.message !== 'string' || !request.message) break;
      const level = request.notifyType === 'error' || request.notifyType === 'warning' ? request.notifyType : 'info';
      const notice: ExtensionNotice = { ...identity, message: request.message, level, time: event.time,
        scope: request.scope === 'turn' ? 'turn' : 'session' };
      state.extensionUi = { ...ui, notices: [...ui.notices.filter(item => item.eventId !== event.eventId), notice].slice(-200) };
      break;
    }
    case 'setStatus': {
      const key = string(request.statusKey);
      if (!key) break;
      const statuses = typeof request.statusText === 'string'
        ? { ...ui.statuses, [key]: { ...identity, key, text: request.statusText } } : { ...ui.statuses };
      if (typeof request.statusText !== 'string') delete statuses[key];
      state.extensionUi = { ...ui, statuses };
      break;
    }
    case 'setWidget': {
      const key = string(request.widgetKey);
      if (!key) break;
      const widget: ExtensionWidget | undefined = Array.isArray(request.widgetLines) ? { ...identity, key,
        lines: request.widgetLines.filter((line): line is string => typeof line === 'string'),
        placement: request.widgetPlacement === 'belowEditor' ? 'belowEditor' : 'aboveEditor' } : undefined;
      const widgets = widget ? { ...ui.widgets, [key]: widget } : { ...ui.widgets };
      if (!widget) delete widgets[key];
      state.extensionUi = { ...ui, widgets };
      break;
    }
    case 'setTitle':
      state.extensionUi = { ...ui, title: typeof request.title === 'string' ? request.title : undefined };
      break;
    case 'set_editor_text':
    case 'setEditorText':
      if (typeof request.text === 'string') state.extensionUi = { ...ui, editorRequest: { ...identity, text: request.text } };
      break;
  }
  return true;
}

/** A final answer names the progress blocks its text was streamed under
 * (`block.supersedes`); those copies are dropped so the answer shows once.
 * Applied to whole timelines because hydrated or older pages can bring the
 * progress rows back after the final answer was projected. */
function dropSupersededProgressEntries(timeline: TimelineEntry[]): TimelineEntry[] {
  const superseded = new Set<string>();
  for (const entry of timeline) {
    if (entry.category !== 'assistant_final') continue;
    for (const blockId of entry.supersedes ?? []) superseded.add(`${entry.turnId ?? ''}\u0000${blockId}`);
  }
  if (!superseded.size) return timeline;
  const next = timeline.filter((entry) => entry.category !== 'assistant_progress'
    || !superseded.has(`${entry.turnId ?? ''}\u0000${entry.blockId ?? ''}`));
  return next.length === timeline.length ? timeline : next;
}

/** Lookup structures of one timeline array. Positions count from the oldest
 * row: a newest-first timeline only grows at the front, so they stay valid
 * while rows are added or replaced. */
type TimelineIndex = {
  positions: Map<string, number>;
  /** Assistant_progress row ids by `turnId\0blockId`. */
  progress: Map<string, Set<string>>;
  /** Final answers naming each `turnId\0blockId` in `supersedes`. */
  superseding: Map<string, number>;
  /** Progress rows a final answer in the timeline supersedes. */
  superseded: Set<string>;
  /** Assistant stream segment row ids by message (`assistantSegmentBase`). */
  segments: Map<string, Set<string>>;
};
/** Each index belongs to exactly one timeline array. A batch takes it from
 * the array it starts from and hands it to the array it produces, so arrays
 * that were never projected here (or were derived after rows were removed)
 * simply rebuild it once. */
const timelineIndexes = new WeakMap<readonly TimelineEntry[], TimelineIndex>();

const progressKey = (entry: TimelineEntry) => `${entry.turnId ?? ''}\u0000${entry.blockId ?? ''}`;
function supersededKeys(entry: TimelineEntry): string[] {
  if (entry.category !== 'assistant_final' || !entry.supersedes?.length) return [];
  return [...new Set(entry.supersedes.map((blockId) => `${entry.turnId ?? ''}\u0000${blockId}`))];
}
function indexEntry(index: TimelineIndex, entry: TimelineEntry): void {
  const base = assistantSegmentBase(entry.id);
  if (base) {
    const ids = index.segments.get(base) ?? new Set<string>();
    ids.add(entry.id);
    index.segments.set(base, ids);
  }
  if (entry.category === 'assistant_progress') {
    const key = progressKey(entry);
    const ids = index.progress.get(key) ?? new Set<string>();
    ids.add(entry.id);
    index.progress.set(key, ids);
    if (index.superseding.has(key)) index.superseded.add(entry.id);
  }
  for (const key of supersededKeys(entry)) {
    const count = index.superseding.get(key) ?? 0;
    index.superseding.set(key, count + 1);
    if (!count) for (const id of index.progress.get(key) ?? []) index.superseded.add(id);
  }
}
function unindexEntry(index: TimelineIndex, entry: TimelineEntry): void {
  const base = assistantSegmentBase(entry.id);
  const segmentIds = base ? index.segments.get(base) : undefined;
  segmentIds?.delete(entry.id);
  if (segmentIds && !segmentIds.size) index.segments.delete(base);
  if (entry.category === 'assistant_progress') {
    const key = progressKey(entry);
    const ids = index.progress.get(key);
    ids?.delete(entry.id);
    if (ids && !ids.size) index.progress.delete(key);
    index.superseded.delete(entry.id);
  }
  for (const key of supersededKeys(entry)) {
    const count = (index.superseding.get(key) ?? 1) - 1;
    if (count > 0) { index.superseding.set(key, count); continue; }
    index.superseding.delete(key);
    for (const id of index.progress.get(key) ?? []) index.superseded.delete(id);
  }
}
function buildTimelineIndex(timeline: readonly TimelineEntry[]): TimelineIndex {
  const index: TimelineIndex = { positions: new Map(), progress: new Map(), superseding: new Map(), superseded: new Set(), segments: new Map() };
  // Oldest first, so a (never expected) duplicate id resolves to its newest row.
  for (let position = 0; position < timeline.length; position++) {
    const entry = timeline[timeline.length - 1 - position];
    index.positions.set(entry.id, position);
    indexEntry(index, entry);
  }
  return index;
}

/** A timeline under projection. Rows are looked up by id instead of scanned,
 * the base array is copied at most once per batch, and new rows collect
 * oldest-first until the batch finishes, so projecting a page is linear in
 * its events and a single delta costs no scan of the timeline. */
class TimelineDraft {
  private readonly index: TimelineIndex;
  private rows: Array<TimelineEntry | null> | null = null;
  private readonly added: Array<TimelineEntry | null> = [];
  private removed = false;
  changed = false;

  constructor(private readonly base: readonly TimelineEntry[]) {
    const cached = timelineIndexes.get(base);
    if (cached) timelineIndexes.delete(base);
    this.index = cached ?? buildTimelineIndex(base);
  }

  private at(position: number): TimelineEntry | null | undefined {
    const baseLength = this.base.length;
    if (position >= baseLength) return this.added[position - baseLength];
    return (this.rows ?? this.base)[baseLength - 1 - position];
  }

  private put(position: number, entry: TimelineEntry | null): void {
    const baseLength = this.base.length;
    if (position >= baseLength) {
      this.added[position - baseLength] = entry;
      return;
    }
    this.rows ??= this.base.slice();
    this.rows[baseLength - 1 - position] = entry;
  }

  get(id: string): TimelineEntry | undefined {
    const position = this.index.positions.get(id);
    return position === undefined ? undefined : this.at(position) ?? undefined;
  }

  /** Replace the row with the entry's id, or add the entry as the newest row. */
  set(entry: TimelineEntry): void {
    this.changed = true;
    const position = this.index.positions.get(entry.id);
    const existing = position === undefined ? undefined : this.at(position);
    if (position !== undefined && existing) {
      unindexEntry(this.index, existing);
      this.put(position, entry);
    } else {
      this.index.positions.set(entry.id, this.base.length + this.added.length);
      this.added.push(entry);
    }
    indexEntry(this.index, entry);
  }

  /** The draft's rows as dropSupersededProgressEntries would leave them. */
  dropSuperseded(): void {
    if (!this.index.superseded.size) return;
    this.changed = true;
    for (const id of [...this.index.superseded]) {
      const position = this.index.positions.get(id)!;
      unindexEntry(this.index, this.at(position)!);
      this.index.positions.delete(id);
      this.put(position, null);
    }
    this.removed = true;
  }

  /** The stream segment rows of one assistant message, newest→oldest. Read
   * from the index, so a completed message costs no scan of the timeline. */
  private segmentRowsNewestFirst(base: string): TimelineEntry[] {
    const positions: number[] = [];
    for (const id of this.index.segments.get(base) ?? []) {
      const position = this.index.positions.get(id);
      if (position !== undefined) positions.push(position);
    }
    return positions.sort((left, right) => right - left)
      .map((position) => this.at(position))
      .filter((row): row is TimelineEntry => Boolean(row));
  }

  /** A full assistant message carries the text its streamed fragments were
   * rendered under; the covered segments are dropped so the answer shows
   * once. A non-matching chain keeps every row (providers that only deliver
   * completed messages see no segments). Returns the earliest firstSequence
   * among dropped rows so the surviving entry keeps the message's start. */
  dropCoveredAssistantSegments(entryId: string, text: string): number | undefined {
    let first: number | undefined;
    const base = assistantSegmentBase(entryId);
    if (!base) return undefined;
    for (const id of coveredAssistantSegmentIds(this.segmentRowsNewestFirst(base), entryId, text)) {
      const position = this.index.positions.get(id);
      if (position === undefined) continue;
      const row = this.at(position);
      if (!row) continue;
      unindexEntry(this.index, row);
      this.index.positions.delete(id);
      this.put(position, null);
      this.changed = true;
      this.removed = true;
      const start = row.firstSequence ?? row.sequence;
      if (start !== undefined && (first === undefined || start < first)) first = start;
    }
    return first;
  }

  /** The projected newest-first timeline; the base array while unchanged. */
  finish(): TimelineEntry[] {
    if (!this.changed) {
      timelineIndexes.set(this.base, this.index);
      return this.base as TimelineEntry[];
    }
    const older = this.rows ?? this.base;
    let timeline: TimelineEntry[];
    if (this.removed) {
      timeline = [...this.added].reverse().concat(older).filter((entry): entry is TimelineEntry => entry !== null);
    } else if (!this.added.length) {
      timeline = older as TimelineEntry[];
    } else {
      timeline = ([...this.added].reverse() as TimelineEntry[]).concat(older as TimelineEntry[]);
    }
    // Removing rows shifts positions; the next batch rebuilds the index.
    if (!this.removed) timelineIndexes.set(timeline, this.index);
    return timeline;
  }
}

/** Streamed text continues the row's earlier text; the reply placeholder is
 * replaced rather than kept as a prefix. */
function appendedSubtitle(earlier: TimelineEntry, later: TimelineEntry): string {
  return `${earlier.subtitle === '正在回复...' ? '' : earlier.subtitle}${later.subtitle}`;
}

function projectEvent(state: ConversationRuntime, event: ConversationEvent, timeline: TimelineDraft): void {
  const payload = object(event.payload);
  const type = canonicalConversationEventType(event);
  if (projectExtensionEvent(state, event)) return;
  const scopedRuntimeId = permissionRuntimeId(payload);
  if (type === 'extension.message' && !acceptsRuntimeFrame(state, string(payload.runtimeId) || LEGACY_PI_RUNTIME)) return;
  if ((type === 'permission.requested' || type === 'permission.resolved' || type === 'tool.awaitingApproval')
    && scopedRuntimeId && !acceptsRuntimeFrame(state, scopedRuntimeId)) return;
  const block = object(payload.block);
  const explicitTurnId = string(payload.turnId ?? payload.turn_id ?? block.turnId);
  const sessionScoped = ['extension.message', 'permission.requested', 'permission.resolved', 'tool.awaitingApproval'].includes(type)
    && permissionScope(payload) === 'session';
  const turnId = sessionScoped ? '' : explicitTurnId || state.activeTurnId;
  if (type === 'turn.started') {
    state.activeTurnId = explicitTurnId;
    state.messageCategories = {};
    state.assistantSegmentStart = 0;
    state.assistantStreamInterrupted = false;
    if (state.floorAssistantSegment === undefined) state.floorAssistantSegment = null;
    state.status = 'running';
    state.requestedConfig = payload.requestedPermissions ? object(payload.requestedPermissions) : null;
    state.effectiveConfig = payload.effectivePermissions
      ? { ...object(payload.effectivePermissions), source: 'locally-validated' } : null;
    state.configurationStatus = payload.configurationStatus === 'validated' ? 'validated' : 'unknown';
  }
  // Codex deltas have no phase. Keep the category advertised by item/started
  // for this native item instead of promoting commentary into the final answer.
  const messageKey = `${turnId}:${string(block.id)}`;
  let projectedEvent = event;
  if (block.category === 'assistant_final' || block.category === 'assistant_progress') {
    if (block.phase === 'started' || block.phase === 'completed') {
      state.messageCategories = { ...state.messageCategories, [messageKey]: string(block.category) };
    } else if (state.messageCategories[messageKey]) {
      projectedEvent = { ...event, payload: { ...payload, block: { ...block, category: state.messageCategories[messageKey] } } };
    }
  }
  const classifiedEntry = classifyV2ConversationEvent(projectedEvent, state.workspaceId, turnId);
  // The generic assistant stream shares one entry per turn. A step between
  // two chunks means the agent moved on, so the next chunk opens a new
  // segment instead of growing the previous text into one blob. Steps tagged
  // as a subagent's run alongside the stream and never split it.
  if (classifiedEntry && classifiedEntry.kind !== 'incoming' && !classifiedEntry.subagentId) {
    state.assistantStreamInterrupted = true;
    if (state.floorAssistantSegment === undefined) state.floorAssistantSegment = null;
  }
  let segmentedId: string | undefined;
  if (classifiedEntry && classifiedEntry.kind === 'incoming' && classifiedEntry.id.startsWith('v2-assistant-')) {
    if (state.assistantStreamInterrupted || !state.assistantSegmentStart) {
      state.assistantSegmentStart = event.sequence;
      state.assistantStreamInterrupted = false;
    }
    segmentedId = `${classifiedEntry.id}#s${state.assistantSegmentStart}`;
    if (state.floorAssistantSegment === undefined) state.floorAssistantSegment = segmentedId;
  }
  const entry = classifiedEntry && segmentedId ? { ...classifiedEntry, id: segmentedId } : classifiedEntry;
  if (entry) {
    const append = shouldAppendV2ConversationEvent(event);
    const coveredStart = !append && entry.kind === 'incoming' && entry.subtitle
      ? timeline.dropCoveredAssistantSegments(entry.id, entry.subtitle) : undefined;
    const existing = timeline.get(entry.id);
    const next: TimelineEntry = existing && append
      ? { ...existing, ...entry, subtitle: appendedSubtitle(existing, entry) }
      : { ...entry, firstSequence: coveredStart ?? existing?.firstSequence ?? event.sequence, firstAt: existing?.firstAt ?? entry.at, ...(!existing && append ? { streamedText: true } : {}) };
    timeline.set(next);
    if (next.supersedes?.length) timeline.dropSuperseded();
  }
  const autoApproved = payload.autoApproved === true;
  // An envelope whose content failed authentication (`detailCorrupt`) is
  // not trusted to ask for anything, and client-side auto-approvals never
  // wait on the user.
  if ((type === 'permission.requested' || type === 'tool.awaitingApproval') && payload.detailCorrupt !== true && !autoApproved) {
    const id = string(payload.permissionId ?? payload.requestId);
    const scope = permissionScope(payload);
    if (id) state.pendingPermissions = [...state.pendingPermissions.filter(item => item.id !== id),
      { id, turnId, scope, ...(scopedRuntimeId ? { runtimeId: scopedRuntimeId } : {}), event, payload }];
    if (id && scope !== 'session' && (!explicitTurnId || explicitTurnId === state.activeTurnId)) state.status = 'waitingPermission';
  }
  if (type === 'permission.resolved' && !autoApproved) {
    const id = string(payload.permissionId ?? payload.requestId);
    state.pendingPermissions = state.pendingPermissions.filter(item => item.id !== id);
    if (!state.pendingPermissions.some(item => item.scope !== 'session') && state.status === 'waitingPermission') state.status = state.activeTurnId ? 'running' : 'idle';
  }
  if (['turn.completed', 'turn.cancelled', 'turn.interrupted', 'turn.failed'].includes(type)) {
    // A prompt asked from inside an agent tool call (`lifetime: 'call'`, e.g.
    // an SSH host grant) lives as long as that call, which can outlast the
    // turn (a background subagent); only its `permission.resolved` ends it.
    state.pendingPermissions = state.pendingPermissions.filter(item => item.scope === 'session'
      || item.payload.lifetime === 'call' || (explicitTurnId && item.turnId !== explicitTurnId));
    if (!explicitTurnId || !state.activeTurnId || explicitTurnId === state.activeTurnId) {
      state.activeTurnId = '';
      state.status = type === 'turn.failed' || (type === 'turn.completed' && payload.stopReason === 'error') ? 'failed' : type === 'turn.cancelled' ? 'cancelled' : type === 'turn.interrupted' ? 'interrupted' : 'completed';
    }
  }
  projectBackgroundTasks(state, type, payload);
  projectPlan(state, type, payload, turnId, event.time);
  usageProjection(state, event, turnId);
  if (type.startsWith('compaction.')) {
    const phase = type.slice('compaction.'.length);
    if (['started', 'completed', 'failed', 'cancelled'].includes(phase)) {
      state.compaction = { ...state.compaction,
        status: phase === 'started' ? 'running' : phase === 'cancelled' ? 'idle' : phase as 'completed' | 'failed',
        updatedAt: event.time, summary: string(payload.summary) || undefined,
        error: phase === 'failed' ? string(payload.error ?? payload.message) || '上下文压缩失败' : undefined };
    }
  }
  if (type === 'goal.updated') {
    const goal = object(payload.goal);
    state.goal = string(goal.objective) ? { objective: string(goal.objective), status: string(goal.status) || 'active',
      tokensUsed: Number(goal.tokensUsed) || 0, timeUsedSeconds: Number(goal.timeUsedSeconds) || 0,
      tokenBudget: typeof goal.tokenBudget === 'number' ? goal.tokenBudget : null, updatedAt: event.time } : null;
  }
  if (type.startsWith('subagent.')) {
    const id = string(payload.subagentId ?? payload.agentId ?? payload.id);
    if (id) {
      const previous = state.subagents.find(item => item.id === id);
      const phase = type.slice('subagent.'.length);
      const reportedStatus = reportedSubagentStatus(payload.status);
      // 'queued' marks a run whose start event sits below the loaded window;
      // a progress frame reporting the real phase outranks that placeholder.
      const current = previous && previous.status !== 'queued' ? previous.status : undefined;
      const status: SubagentRun['status'] = phase === 'started' ? 'running' : phase === 'completed' ? 'completed'
        : phase === 'failed' ? 'failed' : phase === 'cancelled' ? 'cancelled' : current ?? reportedStatus ?? 'queued';
      const metadata = object(payload.metadata);
      const usage = object(payload.usage);
      const nestedUsage = object(metadata.usage);
      const run: SubagentRun = { ...previous,
        id, conversationId: state.conversationId,
        title: string(payload.title) || previous?.title || 'Subagent', task: string(payload.task ?? payload.prompt) || previous?.task || '',
        status,
        ...(typeof payload.result === 'string' ? { result: payload.result } : {}),
        ...(typeof payload.error === 'string' ? { error: payload.error } : {}),
        provider: string(payload.provider) || previous?.provider,
        parentId: string(payload.parentId) || previous?.parentId,
        turnId: string(payload.turnId) || previous?.turnId,
        providerItemId: string(payload.providerItemId) || previous?.providerItemId,
        agentKind: string(payload.agentKind) || previous?.agentKind,
        agentId: string(payload.agentId) || previous?.agentId,
        outputFile: string(payload.outputFile ?? metadata.outputFile) || previous?.outputFile,
        usage: (Object.keys(usage).length ? usage : Object.keys(nestedUsage).length ? nestedUsage : previous?.usage) as SubagentRun['usage'],
        metadata: Object.keys(metadata).length ? metadata : previous?.metadata,
        ...(status === 'running' ? { startedAt: previous?.startedAt ?? event.time }
          : status !== 'queued' ? { finishedAt: event.time } : {}),
      };
      // Runs keep their slot while they update — only a first sighting or the
      // transition into a settled status changes position, so the list does
      // not reshuffle on every progress event and finished runs collect below
      // the active ones.
      if (previous && isSettledSubagent(previous) === isSettledSubagent(run)) {
        state.subagents = state.subagents.map(item => (item.id === id ? run : item));
      } else {
        const others = state.subagents.filter(item => item.id !== id);
        const firstSettled = others.findIndex(isSettledSubagent);
        const insertAt = isSettledSubagent(run) ? (firstSettled === -1 ? others.length : firstSettled) : 0;
        others.splice(insertAt, 0, run);
        state.subagents = others;
      }
    }
  }
  if (type.startsWith('agent.call.')) projectAgentCall(state, type.slice('agent.call.'.length), payload, event);
  if (type.startsWith('ssh.exec.')) projectSshExec(state, type.slice('ssh.exec.'.length), payload, event.time);
  if (type === 'ssh.login.requested' || type === 'ssh.login.resolved') projectSshLogin(state, type, payload);
  if (type === 'desktop.browser.action' || type === 'desktop.browser.grant' || type === 'desktop.browser.tab') projectDesktopBrowser(state, type, payload, event.time);
  if (type === 'desktop.computer.action' || type === 'desktop.computer.session' || type === 'desktop.computer.grant') projectDesktopComputer(state, type, payload, event.time);
  if (type === 'desktop.camera.session') projectDesktopCamera(state, payload, event.time);
  if (type === 'memory.updated' || type === 'memory.created') {
    const id = string(payload.memoryId ?? payload.id);
    const content = string(payload.content ?? payload.text);
    if (id && content) {
      const previous = state.memoryEntries.find(item => item.id === id);
      const memory: MemoryEntry = { id, content, scope: payload.scope === 'user' || payload.scope === 'workspace' ? payload.scope : 'conversation',
        source: string(payload.source) || undefined, createdAt: previous?.createdAt ?? event.time, updatedAt: event.time };
      state.memoryEntries = [memory, ...state.memoryEntries.filter(item => item.id !== id)];
    }
  } else if (type === 'memory.deleted') {
    state.memoryEntries = state.memoryEntries.filter(item => item.id !== string(payload.memoryId ?? payload.id));
  }
  if ((!explicitTurnId || !state.activeTurnId || explicitTurnId === state.activeTurnId)
    && (type === 'turn.configuration' || payload.effectiveConfig)) {
    if (payload.requested) state.requestedConfig = object(payload.requested);
    const effective = object(payload.effective ?? payload.effectiveConfig);
    state.effectiveConfig = { ...state.effectiveConfig, ...effective };
    state.configurationError = undefined;
    state.configurationStatus = effective.source === 'provider-confirmed' ? 'provider-confirmed' : 'unknown';
  }
  if (type === 'control.requested' && explicitTurnId === state.activeTurnId) {
    state.pendingControl = { requestId: string(payload.requestId), turnId: explicitTurnId, status: 'pending' };
  }
  if (type === 'control.unknown' && payload.requestId === state.pendingControl?.requestId) {
    state.pendingControl = { ...state.pendingControl!, status: 'unknown' };
  }
  if ((type === 'control.completed' || type === 'control.rejected') && payload.requestId === state.pendingControl?.requestId) {
    state.pendingControl = undefined;
  }
  if (!state.activeTurnId) state.pendingControl = undefined;
  if (type === 'control.requested' && object(payload.control).action === 'configure') {
    const { action: _, ...requested } = object(payload.control);
    state.requestedConfig = { ...state.requestedConfig, ...requested };
    state.configurationRequestId = string(payload.requestId);
    state.configurationStatus = 'pending';
    state.configurationError = undefined;
  }
  if ((type === 'control.rejected' || type === 'control.unknown') && payload.requestId === state.configurationRequestId) {
    state.configurationStatus = type === 'control.unknown' ? 'unknown' : 'rejected';
    state.configurationError = string(payload.message) || 'Agent 未应用这次配置';
  }
  if (type === 'control.completed' && payload.requestId === state.configurationRequestId
    && state.configurationStatus === 'pending') {
    // A transport ACK alone is not an effective-value readback.
    state.configurationStatus = 'unknown';
  }
  if (type === 'queue.updated' && Array.isArray(payload.items)) {
    state.queueItems = payload.items.flatMap((value) => {
      const item = object(value); const id = string(item.id ?? item.itemId);
      return id ? [{ id, text: string(item.text), status: string(item.status) || 'queued' }] : [];
    });
    state.queuePaused = payload.paused === true;
  }
  if (type === 'queue.paused' || ['turn.failed', 'turn.cancelled', 'turn.interrupted'].includes(type)) {
    state.queuePaused = state.queueItems.length > 0;
  }
  if (type === 'followups.updated') state.followUps = parseFollowUpQueue(payload);
  state.lastProgressAt = event.time;
}

/** Project events in order on a fresh runtime of the same conversation. */
function projectScratchRuntime(previous: ConversationRuntime, events: readonly ConversationEvent[]): ConversationRuntime {
  const scratch = createConversationRuntime(previous.conversationId, previous.workspaceId);
  const timeline = new TimelineDraft(scratch.timeline);
  for (const event of events) projectEvent(scratch, event, timeline);
  scratch.timeline = timeline.finish();
  return scratch;
}

export type ConversationRuntimeUpdate = { state: ConversationRuntime; appliedEvents: ConversationEvent[]; missingSequences: number[] };
/** Never seed appliedSequence from a high-water mark or a truncated timeline. */
export function applyConversationRuntimeEvents(previous: ConversationRuntime, events: readonly ConversationEvent[]): ConversationRuntimeUpdate {
  const incoming = events.map(normalizeConversationEvent).filter((event): event is ConversationEvent =>
    event !== null && event.conversationId === previous.conversationId && event.sequence > previous.appliedSequence
    && !previous.pendingEvents[event.sequence]);
  // Continuous journal sequence is the authoritative delivery identity.
  if (!incoming.length) return { state: previous, appliedEvents: [], missingSequences: missingRuntimeSequences(previous) };
  const state: ConversationRuntime = { ...previous, pendingEvents: { ...previous.pendingEvents } };
  const appliedEvents: ConversationEvent[] = [];
  for (const event of incoming) {
    state.highWaterSequence = Math.max(state.highWaterSequence, event.sequence);
    if (!state.pendingEvents[event.sequence]) state.pendingEvents[event.sequence] = event;
  }
  const timeline = new TimelineDraft(state.timeline);
  while (state.pendingEvents[state.appliedSequence + 1]) {
    const event = state.pendingEvents[state.appliedSequence + 1];
    delete state.pendingEvents[event.sequence];
    state.appliedSequence = event.sequence;
    projectEvent(state, event, timeline);
    appliedEvents.push(event);
  }
  state.timeline = timeline.finish();
  return { state, appliedEvents, missingSequences: missingRuntimeSequences(state) };
}
function missingRuntimeSequences(state: ConversationRuntime): number[] {
  const missing: number[] = [];
  const end = Math.min(state.highWaterSequence, state.appliedSequence + 10000);
  for (let sequence = state.appliedSequence + 1; sequence <= end; sequence++) {
    if (!state.pendingEvents[sequence]) missing.push(sequence);
  }
  return missing;
}

/** Hydrate folded process entries after a `detail=summary` replay. Full events
 * for an expanded group's sequence range are projected on a scratch runtime —
 * their turn context comes from the events themselves — then merged back by
 * entry id, falling back to the covering stub's sequence when replay-time
 * context changed the id. Only folded-step entries merge: visible output
 * already arrived complete, and assistant segment ids depend on context
 * outside the range. Fetched stubs that project to no row are dropped so a
 * group cannot stay stuck on placeholders that will never resolve. */
export function hydrateConversationRuntimeEvents(
  previous: ConversationRuntime,
  events: readonly ConversationEvent[],
): ConversationRuntime {
  const normalized = events
    .map(normalizeConversationEvent)
    .filter((event): event is ConversationEvent =>
      event !== null && event.conversationId === previous.conversationId)
    .sort((left, right) => left.sequence - right.sequence);
  if (!normalized.length) return previous;
  const scratch = projectScratchRuntime(previous, normalized);
  const details = scratch.timeline.filter(isStepProgressEntry);
  const covered = new Set(normalized.map((event) => event.sequence));
  const timeline = [...previous.timeline];
  let changed = false;
  for (const entry of details) {
    const { detailStub: _stub, ...hydrated } = entry;
    const index = timeline.findIndex(item => item.id === entry.id);
    if (index >= 0) {
      // A hydrated block only spans the fetched range; never downgrade a row
      // the full stream already advanced past this event.
      const existing = timeline[index];
      if (!existing.detailStub && (existing.sequence ?? 0) > (entry.sequence ?? 0)) continue;
      // The fetched range may start after the row's first event.
      timeline[index] = { ...hydrated, firstAt: earliest(existing.firstAt, hydrated.firstAt) };
      changed = true;
      continue;
    }
    // Stub ids can embed replay-time turn context a partial range cannot
    // reproduce; the covering event still shares the same sequence.
    const stubIndex = timeline.findIndex(item => item.detailStub && item.sequence === entry.sequence);
    if (stubIndex >= 0) {
      timeline[stubIndex] = hydrated;
      changed = true;
      continue;
    }
    const sequence = entry.sequence ?? Number.MAX_SAFE_INTEGER;
    const position = timeline.findIndex(item => (item.sequence ?? 0) < sequence);
    if (position < 0) timeline.push(hydrated);
    else timeline.splice(position, 0, hydrated);
    changed = true;
  }
  // Placeholders whose covering events were fetched but project to no row are
  // resolved stubs, not failures; leaving them would pin the group loading.
  const nextTimeline = dropSupersededProgressEntries(timeline.filter(item =>
    !item.detailStub || item.sequence === undefined || !covered.has(item.sequence)));
  changed ||= nextTimeline.length !== timeline.length;
  if (!changed) return previous;
  return { ...previous, timeline: nextTimeline };
}

/** Row fields that describe how a projection built the row rather than what
 * it shows; an older projection must not copy them onto a newer row. */
const PROJECTION_FLAGS: ReadonlySet<string> = new Set(['detailStub', 'detailLocked', 'detailCorrupt', 'streamedText']);

/** Merge a row projected from an earlier history page into the loaded row of
 * the same id. Streamed text continues the earlier text; any other newer row
 * wins and only takes the fields it lacks from the older projection. */
function mergeEarlierEntry(older: TimelineEntry, newer: TimelineEntry): TimelineEntry {
  const firstSequence = older.firstSequence ?? newer.firstSequence;
  const firstAt = older.firstAt ?? newer.firstAt;
  if (newer.streamedText) {
    const merged: TimelineEntry = { ...older, ...newer, subtitle: appendedSubtitle(older, newer), firstSequence, firstAt };
    if (!older.streamedText) delete merged.streamedText;
    return merged;
  }
  const merged: Record<string, unknown> = { ...newer, firstSequence, firstAt };
  for (const [key, value] of Object.entries(older)) {
    if (merged[key] === undefined && !PROJECTION_FLAGS.has(key)) merged[key] = value;
  }
  return merged as TimelineEntry;
}

function earliest(left: number | undefined, right: number | undefined): number | undefined {
  return left === undefined ? right : right === undefined ? left : Math.min(left, right);
}

const SEGMENT_SUFFIX = '#s';
function segmentStart(segmentId: string): number {
  return Number(segmentId.slice(segmentId.lastIndexOf(SEGMENT_SUFFIX) + SEGMENT_SUFFIX.length));
}

/** Newer fields win; fields the newer entry lacks take the earlier
 * projection's value. Returns the newer entry when nothing filled in. */
function fillEarlierFields<T extends { id: string }>(older: T, newer: T): T {
  const merged: Record<string, unknown> = { ...newer };
  for (const [key, value] of Object.entries(older)) {
    if (merged[key] === undefined) merged[key] = value;
  }
  return Object.keys(merged).some(key => merged[key] !== (newer as Record<string, unknown>)[key])
    ? merged as T : newer;
}

/** Merge a run projected from an earlier history page into the loaded run of
 * the same id. 'Subagent', '' and 'queued' are placeholders for a run whose
 * start sits below the loaded window, so the paged-in start replaces them;
 * every other field keeps the newer projection's value. */
export type DesktopBrowserState = {
  granted: boolean;
  /** The conversation has a tab open (the last successful open/close says so). */
  tabOpen?: boolean;
  /** `actionId` of the call that started the current tab lifetime; cleared when the tab goes. */
  tabSince?: string;
  /** The computer the browser runs on. */
  deviceName?: string;
  actions: Array<DesktopBrowserActionEvent & { time: string }>;
};

/** Newest `desktop.browser.action` events kept per conversation. */
export const DESKTOP_BROWSER_ACTION_LIMIT = 50;

function projectDesktopBrowser(state: ConversationRuntime, type: string, payload: RecordValue, time: string): void {
  if (type === 'desktop.browser.grant') {
    const granted = payload.status === 'granted';
    state.desktopBrowser = {
      ...state.desktopBrowser,
      granted,
      tabOpen: granted ? state.desktopBrowser.tabOpen : false,
      tabSince: granted ? state.desktopBrowser.tabSince : undefined,
      deviceName: granted ? string(payload.deviceName) || undefined : undefined,
    };
    return;
  }
  if (type === 'desktop.browser.tab') {
    if (payload.status === 'closed') state.desktopBrowser = { ...state.desktopBrowser, tabOpen: false, tabSince: undefined };
    return;
  }
  const actionId = string(payload.actionId);
  if (!actionId || state.desktopBrowser.actions.some(action => action.actionId === actionId)) return;
  const action = { ...(payload as unknown as DesktopBrowserActionEvent), actionId, time };
  const previous = state.desktopBrowser.tabOpen;
  const tabOpen = action.ok
    ? action.tool !== 'browser_close'
    : action.error?.code === 'NO_TAB' ? false : previous ?? action.tool !== 'browser_open';
  // A new lifetime starts when a successful call finds the tab not yet open:
  // `browser_open` unless one was known open, any other call only after a
  // known close (an unknown state may be a tab that was already there).
  const startsTab = action.ok && tabOpen && (action.tool === 'browser_open' ? previous !== true : previous === false);
  state.desktopBrowser = {
    ...state.desktopBrowser,
    // Acting implies a grant even when the grant event lies below the window.
    granted: true,
    tabOpen,
    tabSince: !tabOpen ? undefined : startsTab ? actionId : state.desktopBrowser.tabSince,
    deviceName: string(payload.deviceName) || state.desktopBrowser.deviceName,
    actions: [...state.desktopBrowser.actions, action].slice(-DESKTOP_BROWSER_ACTION_LIMIT),
  };
}

export type DesktopCameraState = {
  /** A camera session is recording for the conversation. */
  active: boolean;
  sessionId?: string;
  deviceId?: string;
  deviceName?: string;
  capture?: AgentCameraCapture;
  maxSeconds?: number;
  maxFrames?: number;
  /** When the running session started. */
  startedAt?: string;
  /** The newest session that ended. */
  lastEnded?: { sessionId: string; reason: DesktopCameraEndReason | string; frames: number; durationMs: number; time: string };
};

function projectDesktopCamera(state: ConversationRuntime, payload: RecordValue, time: string): void {
  const sessionId = string(payload.sessionId);
  if (!sessionId) return;
  if (payload.status === 'started') {
    const capture = object(payload.capture);
    state.desktopCamera = {
      active: true,
      sessionId,
      deviceId: string(payload.deviceId) || undefined,
      deviceName: string(payload.deviceName) || undefined,
      capture: capture.mode === 'fixed' || capture.mode === 'dynamic'
        ? { mode: capture.mode, fps: Number(capture.fps) || 1, sensitivity: Number(capture.sensitivity) || 50 }
        : undefined,
      maxSeconds: typeof payload.maxSeconds === 'number' ? payload.maxSeconds : undefined,
      maxFrames: typeof payload.maxFrames === 'number' ? payload.maxFrames : undefined,
      startedAt: time,
      lastEnded: state.desktopCamera.lastEnded,
    };
    return;
  }
  if (payload.status !== 'ended') return;
  const ended = {
    sessionId,
    reason: string(payload.reason),
    frames: typeof payload.frames === 'number' ? payload.frames : 0,
    durationMs: typeof payload.durationMs === 'number' ? payload.durationMs : 0,
    time,
  };
  // An older session's end must not stop the view of a newer one.
  state.desktopCamera = state.desktopCamera.sessionId === sessionId || !state.desktopCamera.active
    ? { ...state.desktopCamera, active: false, lastEnded: ended }
    : { ...state.desktopCamera, lastEnded: ended };
}

export type DesktopComputerState = {
  /** The conversation currently controls the host's screen. */
  active: boolean;
  /** Its first grant waits for the person at the host. */
  awaitingHost?: boolean;
  deviceId?: string;
  /** The host's name. */
  deviceName?: string;
  actions: Array<DesktopComputerActionEvent & { time: string }>;
};

function projectDesktopComputer(state: ConversationRuntime, type: string, payload: RecordValue, time: string): void {
  if (type === 'desktop.computer.grant') {
    state.desktopComputer = {
      ...state.desktopComputer,
      awaitingHost: payload.status === 'requested',
      deviceName: string(payload.deviceName) || state.desktopComputer.deviceName,
    };
    return;
  }
  if (type === 'desktop.computer.session') {
    const active = payload.status === 'started';
    state.desktopComputer = {
      ...state.desktopComputer,
      active,
      deviceId: active ? string(payload.deviceId) || undefined : state.desktopComputer.deviceId,
      deviceName: active ? string(payload.deviceName) || undefined : state.desktopComputer.deviceName,
    };
    return;
  }
  const actionId = string(payload.actionId);
  if (!actionId || state.desktopComputer.actions.some(action => action.actionId === actionId)) return;
  const action = { ...(payload as unknown as DesktopComputerActionEvent), actionId, time };
  state.desktopComputer = {
    ...state.desktopComputer,
    deviceId: string(payload.deviceId) || state.desktopComputer.deviceId,
    deviceName: string(payload.deviceName) || state.desktopComputer.deviceName,
    actions: [...state.desktopComputer.actions, action].slice(-DESKTOP_BROWSER_ACTION_LIMIT),
  };
}

function projectSshExec(state: ConversationRuntime, phase: string, payload: RecordValue, time: string): void {
  const id = string(payload.execId);
  if (!id || !['started', 'output', 'completed'].includes(phase)) return;
  const previous = state.sshExecs.find(item => item.id === id);
  // Output or completion whose start lies below the loaded window still gets
  // a run; paging in the start fills the command (see mergeEarlierSshExec).
  const base: SshExecRun = previous ?? { id, host: '', command: '', status: 'running', output: [] };
  const transfer = parseSshExecTransfer(payload.transfer, base.transfer);
  let run: SshExecRun = { ...base,
    host: string(payload.host) || base.host,
    turnId: string(payload.turnId) || base.turnId,
    ...(transfer ? { transfer } : {}) };
  if (phase === 'started') {
    run = { ...run, command: string(payload.command) || run.command, cwd: string(payload.cwd) || run.cwd, startedAt: run.startedAt ?? time };
  } else if (phase === 'output') {
    const stream = payload.stream === 'stderr' ? 'stderr' : 'stdout';
    const data = string(payload.data);
    if (!data) return;
    run = { ...run, output: appendSshExecOutput(run.output, [{ stream, data }]) };
  } else {
    const failure = string(payload.failure);
    const redactions = parseAgentOutputRedactions(payload.redactions);
    const redactedValues = parseSshExecRedactedValues(payload.redactedValues);
    run = { ...run,
      status: failure === 'cancelled' ? 'cancelled' : failure ? 'failed' : 'completed',
      ...(typeof payload.exitCode === 'number' ? { exitCode: payload.exitCode } : {}),
      ...(failure ? { failure: failure as SshExecRun['failure'] } : {}),
      durationMs: number(payload.durationMs),
      truncated: payload.truncated === true,
      outputTruncated: payload.outputTruncated === true,
      ...(redactions ? { redactions } : {}),
      ...(redactedValues ? { redactedValues } : {}),
      finishedAt: time };
  }
  state.sshExecs = previous
    ? state.sshExecs.map(item => (item.id === id ? run : item))
    : [...state.sshExecs, run].slice(-SSH_EXEC_RUN_LIMIT);
}

const SSH_LOGIN_OUTCOMES: readonly SshLoginOutcome[] = ['connected', 'declined', 'timedOut', 'cancelled'];

/** Attaches an agent's login request to the call that asked for it. */
function projectSshLogin(state: ConversationRuntime, type: string, payload: RecordValue): void {
  const requestId = string(payload.requestId);
  if (!requestId) return;
  if (type === 'ssh.login.requested') {
    const execId = string(payload.execId);
    const login: SshExecLogin = { requestId, status: 'pending', ...(string(payload.expiresAt) ? { expiresAt: string(payload.expiresAt) } : {}) };
    state.sshExecs = state.sshExecs.map(item => (item.id === execId ? { ...item, login } : item));
    return;
  }
  const outcome = SSH_LOGIN_OUTCOMES.find(item => item === payload.outcome) ?? 'cancelled';
  state.sshExecs = state.sshExecs.map(item => (item.login?.requestId === requestId
    ? { ...item, login: { ...item.login, status: outcome, remembered: payload.remembered === true } }
    : item));
}

function appendSshExecOutput(output: SshExecOutputChunk[], chunks: readonly SshExecOutputChunk[]): SshExecOutputChunk[] {
  const next = [...output];
  for (const chunk of chunks) {
    const last = next[next.length - 1];
    if (last && last.stream === chunk.stream) next[next.length - 1] = { stream: last.stream, data: last.data + chunk.data };
    else next.push(chunk);
  }
  return next;
}

const SETTLED_AGENT_CALL_PHASES: Record<string, AgentCallStatus> = {
  completed: 'completed', failed: 'failed', cancelled: 'cancelled',
};
function agentCallStatus(value: unknown): AgentCallStatus | undefined {
  const status = string(value);
  return (AGENT_CALL_STATUSES as readonly string[]).includes(status) ? status as AgentCallStatus : undefined;
}
function agentCallError(value: unknown): AgentCallError | undefined {
  if (typeof value === 'string') return value ? { message: value } : undefined;
  const record = object(value);
  const message = string(record.message);
  const code = string(record.code);
  if (!message && !code) return undefined;
  return { ...(code ? { code } : {}), message: message || code };
}
function isSettledAgentCall(session: AgentCallSession): boolean {
  return !isActiveAgentCallStatus(session.status);
}
function latestAgentCallStatus(turns: AgentCallTurn[], fallback: AgentCallStatus): AgentCallStatus {
  return turns.length ? turns[turns.length - 1].status : fallback;
}

/** One `agent.call.*` event. A settled turn stays settled: a late or
 * duplicated `started`/`updated` only fills fields it lacks, so replays and
 * out-of-order progress frames cannot resurrect a finished call. */
function projectAgentCall(state: ConversationRuntime, phase: string, payload: RecordValue, event: ConversationEvent): void {
  const childConversationId = string(payload.childConversationId);
  if (!childConversationId) return;
  const childTurnId = string(payload.childTurnId);
  const previous = state.agentCalls.find(item => item.childConversationId === childConversationId);
  const turns = [...(previous?.turns ?? [])];
  if (childTurnId) {
    const index = turns.findIndex(turn => turn.childTurnId === childTurnId);
    const earlier = index >= 0 ? turns[index] : undefined;
    const settled = earlier !== undefined && !isActiveAgentCallStatus(earlier.status);
    const reported = phase === 'started' ? 'running'
      : phase === 'updated' ? agentCallStatus(payload.status)
        : phase === 'failed' ? (payload.status === 'interrupted' ? 'interrupted' : 'failed')
          : SETTLED_AGENT_CALL_PHASES[phase];
    if (!reported && !earlier) return;
    const status: AgentCallStatus = settled ? earlier.status
      : reported && (phase !== 'updated' || isActiveAgentCallStatus(reported)) ? reported : earlier?.status ?? 'running';
    const output = typeof payload.output === 'string' ? payload.output : undefined;
    const error = phase === 'failed' ? agentCallError(payload.error) : undefined;
    const stoppedBy = phase === 'cancelled' && (AGENT_CALL_STOPPED_BY as readonly string[]).includes(string(payload.stoppedBy))
      ? string(payload.stoppedBy) as AgentCallStoppedBy : undefined;
    const durationMs = typeof payload.durationMs === 'number' && Number.isFinite(payload.durationMs) ? Math.max(0, payload.durationMs) : undefined;
    const turn: AgentCallTurn = {
      ...earlier,
      childTurnId,
      text: earlier?.text || string(payload.text),
      status,
      ...(!earlier?.model && string(payload.model) ? { model: string(payload.model) } : {}),
      ...(!earlier?.reasoningEffort && string(payload.reasoningEffort) ? { reasoningEffort: string(payload.reasoningEffort) } : {}),
      ...(!settled && output !== undefined ? { output } : {}),
      ...(!settled && error ? { error } : {}),
      ...(!settled && stoppedBy ? { stoppedBy } : {}),
      ...(!settled && durationMs !== undefined ? { durationMs } : {}),
      ...(!earlier?.startedAt && phase === 'started' ? { startedAt: string(payload.startedAt) || event.time } : {}),
      ...(phase === 'started' && payload.background === true ? { background: true } : {}),
    };
    if (index >= 0) turns[index] = turn;
    else turns.push(turn);
  } else if (!previous) {
    return;
  }
  const session: AgentCallSession = {
    childConversationId,
    agent: previous?.agent || string(payload.agent),
    ...(previous?.title || string(payload.title) ? { title: previous?.title || string(payload.title) } : {}),
    ...(previous?.presetId || string(payload.presetId) ? { presetId: previous?.presetId || string(payload.presetId) } : {}),
    ...(previous?.presetName || string(payload.presetName) ? { presetName: previous?.presetName || string(payload.presetName) } : {}),
    status: latestAgentCallStatus(turns, previous?.status ?? 'running'),
    turns,
    updatedSequence: Math.max(previous?.updatedSequence ?? 0, event.sequence),
  };
  // Like subagent runs, a session keeps its slot while it updates; only a
  // first sighting or a change between active and settled moves it.
  if (previous && isSettledAgentCall(previous) === isSettledAgentCall(session)) {
    state.agentCalls = state.agentCalls.map(item => (item.childConversationId === childConversationId ? session : item));
  } else {
    const others = state.agentCalls.filter(item => item.childConversationId !== childConversationId);
    const firstSettled = others.findIndex(isSettledAgentCall);
    const insertAt = isSettledAgentCall(session) ? (firstSettled === -1 ? others.length : firstSettled) : 0;
    others.splice(insertAt, 0, session);
    state.agentCalls = others;
  }
}

/** A turn projected from an earlier page fills what the loaded turn lacks;
 * the loaded (newer) status wins. */
function mergeEarlierAgentCallTurn(older: AgentCallTurn, newer: AgentCallTurn): AgentCallTurn {
  const merged: Record<string, unknown> = { ...newer };
  for (const [key, value] of Object.entries(older)) {
    if (merged[key] === undefined || merged[key] === '') merged[key] = value;
  }
  return { ...merged, status: newer.status } as AgentCallTurn;
}

/** Merge child sessions projected from an earlier page: turns seen only in
 * the earlier page started first, so they go before the loaded ones. */
function mergeEarlierAgentCalls(current: AgentCallSession[], earlier: AgentCallSession[]): AgentCallSession[] {
  if (!earlier.length) return current;
  const olderById = new Map(earlier.map(item => [item.childConversationId, item]));
  const merged = current.map((session) => {
    const older = olderById.get(session.childConversationId);
    if (!older) return session;
    const newerTurns = new Map(session.turns.map(turn => [turn.childTurnId, turn]));
    const olderIds = new Set(older.turns.map(turn => turn.childTurnId));
    const turns = [
      ...older.turns.map(turn => {
        const newer = newerTurns.get(turn.childTurnId);
        return newer ? mergeEarlierAgentCallTurn(turn, newer) : turn;
      }),
      ...session.turns.filter(turn => !olderIds.has(turn.childTurnId)),
    ];
    return { ...session, agent: session.agent || older.agent,
      ...(session.title || older.title ? { title: session.title || older.title } : {}),
      ...(session.presetId || older.presetId ? { presetId: session.presetId || older.presetId } : {}),
      ...(session.presetName || older.presetName ? { presetName: session.presetName || older.presetName } : {}),
      turns, status: latestAgentCallStatus(turns, session.status) };
  });
  const known = new Set(current.map(item => item.childConversationId));
  const appended = earlier.filter(item => !known.has(item.childConversationId));
  if (!appended.length && merged.every((item, index) => item === current[index])) return current;
  const all = [...merged, ...appended];
  return [...all.filter(item => !isSettledAgentCall(item)), ...all.filter(isSettledAgentCall)];
}

/** An earlier page holds the start and the first output of a call whose
 * later output and completion are already loaded. */
function mergeEarlierSshExec(older: SshExecRun, newer: SshExecRun): SshExecRun {
  return { ...older, ...newer,
    host: newer.host || older.host,
    command: newer.command || older.command,
    cwd: newer.cwd ?? older.cwd,
    startedAt: older.startedAt ?? newer.startedAt,
    // The start's paths under the completion's size and hashes.
    ...(newer.transfer ?? older.transfer
      ? { transfer: newer.transfer && older.transfer ? { ...older.transfer, ...newer.transfer } : (newer.transfer ?? older.transfer) }
      : {}),
    // A request whose resolution is loaded but not the request itself.
    ...(newer.login ?? older.login ? { login: newer.login ?? older.login } : {}),
    output: appendSshExecOutput(older.output, newer.output) };
}

function mergeEarlierSubagent(older: SubagentRun, newer: SubagentRun): SubagentRun {
  const merged: Record<string, unknown> = { ...newer };
  for (const [key, value] of Object.entries(older)) {
    if (merged[key] === undefined) merged[key] = value;
  }
  if (merged.title === 'Subagent' && older.title) merged.title = older.title;
  if (!merged.task && older.task) merged.task = older.task;
  if (merged.status === 'queued' && older.status !== 'queued') merged.status = older.status;
  if (older.startedAt) merged.startedAt = older.startedAt;
  const candidate = merged as unknown as SubagentRun;
  return (Object.keys(merged) as Array<keyof SubagentRun>).some(key => candidate[key] !== newer[key])
    ? candidate : newer;
}

function isSettledSubagent(run: SubagentRun): boolean {
  return run.status !== 'running' && run.status !== 'queued';
}

/** Keep the active-before-settled group order after an earlier page merged:
 * a still-running run whose events all sit below the loaded window appends at
 * the tail and would otherwise land below finished runs. Returns the input
 * unchanged when the order already holds. */
function partitionSettledSubagents(subagents: SubagentRun[]): SubagentRun[] {
  const firstSettled = subagents.findIndex(isSettledSubagent);
  if (firstSettled === -1 || !subagents.slice(firstSettled).some(item => !isSettledSubagent(item))) return subagents;
  return [...subagents.filter(item => !isSettledSubagent(item)), ...subagents.filter(isSettledSubagent)];
}

/** Fold collection entries projected from an earlier page into the loaded
 * collection: known ids merge by `merge`, unseen entries append at the tail
 * to preserve newest-first ordering. */
/** Earlier calls go first: the collection is oldest-first. */
function mergeEarlierSshExecs(current: SshExecRun[], earlier: SshExecRun[]): SshExecRun[] {
  if (!earlier.length) return current;
  const newerById = new Map(current.map(item => [item.id, item]));
  const merged = earlier.map(item => {
    const newer = newerById.get(item.id);
    return newer ? mergeEarlierSshExec(item, newer) : item;
  });
  const known = new Set(earlier.map(item => item.id));
  return [...merged, ...current.filter(item => !known.has(item.id))].slice(-SSH_EXEC_RUN_LIMIT);
}

function mergeEarlierCollection<T extends { id: string }>(
  current: T[], earlier: T[], merge: (older: T, newer: T) => T = fillEarlierFields,
): T[] {
  if (!earlier.length) return current;
  const olderById = new Map(earlier.map(item => [item.id, item]));
  let changed = false;
  const merged = current.map(item => {
    const older = olderById.get(item.id);
    if (!older) return item;
    const next = merge(older, item);
    changed ||= next !== item;
    return next;
  });
  const known = new Set(current.map(item => item.id));
  const appended = earlier.filter(item => !known.has(item.id));
  return changed || appended.length ? [...merged, ...appended] : current;
}

/** The message's segment rows below `index` in event order (oldest first) —
 * the order their subtitles tile a completed message's text from its head.
 * `positions` holds the message's row indexes in ascending order. */
function* olderSegmentRows(timeline: readonly TimelineEntry[], positions: readonly number[], index: number, skipped: ReadonlySet<string>): Generator<TimelineEntry> {
  for (let cursor = positions.length - 1; cursor >= 0 && positions[cursor] > index; cursor -= 1) {
    const row = timeline[positions[cursor]];
    if (!skipped.has(row.id)) yield row;
  }
}

/** Fragments of a completed message that page in below the loaded window
 * resurface as tail rows after `projectEvent` already collapsed them. Every
 * non-streamed `v2-assistant` segment is a full text whose covered prefix
 * chain drops; a still-streaming segment covers nothing. Segment rows are
 * grouped by message once, so each message only walks its own rows. */
function dropCoveredAssistantSegmentEntries(timeline: TimelineEntry[]): TimelineEntry[] {
  const segments = new Map<string, number[]>();
  for (let index = 0; index < timeline.length; index += 1) {
    const base = assistantSegmentBase(timeline[index].id);
    if (!base) continue;
    const positions = segments.get(base);
    if (positions) positions.push(index);
    else segments.set(base, [index]);
  }
  if (!segments.size) return timeline;
  const dropped = new Set<string>();
  for (let index = 0; index < timeline.length; index += 1) {
    const cover = timeline[index];
    if (dropped.has(cover.id) || cover.kind !== 'incoming' || cover.streamedText) continue;
    const positions = segments.get(assistantSegmentBase(cover.id));
    if (!positions) continue;
    for (const id of coveredAssistantSegmentPrefixIds(olderSegmentRows(timeline, positions, index, dropped), cover.id, cover.subtitle)) {
      dropped.add(id);
    }
  }
  return dropped.size ? timeline.filter((entry) => !dropped.has(entry.id)) : timeline;
}

/** Merge an earlier history page under a lazily seeded runtime. Events must
 * lie below the loaded window; they project on a scratch runtime and only
 * their timeline rows merge in (timeline is newest-first), while turn state,
 * pending permissions, usage and extension UI keep reflecting the newest
 * events — replaying old events must not resurrect settled state. A row
 * spanning the floor merges with its older part by id, and the assistant
 * segment the window opened joins the segment still open at the page's end,
 * so paging in history yields the rows a full replay would. Auxiliary
 * collections (subagent runs, memory entries) merge per entry: a run whose
 * `subagent.started` pages in below the window fills the title, task and
 * lifecycle the loaded window only saw as `subagent.updated` frames. */
export function prependConversationRuntimeEvents(
  previous: ConversationRuntime,
  events: readonly ConversationEvent[],
): ConversationRuntime {
  const normalized = events
    .map(normalizeConversationEvent)
    .filter((event): event is ConversationEvent =>
      event !== null && event.conversationId === previous.conversationId)
    .sort((left, right) => left.sequence - right.sequence);
  if (!normalized.length) return previous;
  const scratch = projectScratchRuntime(previous, normalized);
  const subagents = partitionSettledSubagents(mergeEarlierCollection(previous.subagents, scratch.subagents, mergeEarlierSubagent));
  const memoryEntries = mergeEarlierCollection(previous.memoryEntries, scratch.memoryEntries);
  const sshExecs = mergeEarlierSshExecs(previous.sshExecs, scratch.sshExecs);
  const agentCalls = mergeEarlierAgentCalls(previous.agentCalls, scratch.agentCalls);
  if (!scratch.timeline.length) {
    return subagents === previous.subagents && memoryEntries === previous.memoryEntries && sshExecs === previous.sshExecs
      && agentCalls === previous.agentCalls
      ? previous : { ...previous, subagents, memoryEntries, sshExecs, agentCalls };
  }
  const older = new Map(scratch.timeline.map((entry) => [entry.id, entry]));
  let timeline = previous.timeline;
  // A window that never touched the assistant stream still continues the
  // stream state the page ended with.
  const stream: Partial<ConversationRuntime> = previous.floorAssistantSegment === undefined
    ? { assistantSegmentStart: scratch.assistantSegmentStart, assistantStreamInterrupted: scratch.assistantStreamInterrupted }
    : {};
  const leading = previous.floorAssistantSegment;
  if (leading && scratch.assistantSegmentStart && !scratch.assistantStreamInterrupted) {
    const continued = `${leading.slice(0, leading.lastIndexOf(SEGMENT_SUFFIX))}${SEGMENT_SUFFIX}${scratch.assistantSegmentStart}`;
    if (continued !== leading && older.has(continued)) {
      timeline = timeline.map((entry) => entry.id === leading ? { ...entry, id: continued } : entry);
      if (previous.assistantSegmentStart === segmentStart(leading)) stream.assistantSegmentStart = scratch.assistantSegmentStart;
    }
  }
  stream.floorAssistantSegment = scratch.floorAssistantSegment === undefined ? leading : scratch.floorAssistantSegment;
  const loaded = new Set(timeline.map((entry) => entry.id));
  const merged = timeline.map((entry) => {
    const earlier = older.get(entry.id);
    return earlier ? mergeEarlierEntry(earlier, entry) : entry;
  });
  const appended = scratch.timeline.filter((entry) => !loaded.has(entry.id));
  return { ...previous, ...stream, subagents, memoryEntries, sshExecs, agentCalls,
    timeline: dropCoveredAssistantSegmentEntries(dropSupersededProgressEntries([...merged, ...appended])) };
}

/** Keep the newest `limit` rows of a runtime's (newest-first) timeline; the
 * runtime comes back unchanged within the limit. `floor` is the sequence at
 * or below which history is already unloaded (0: none). The returned floor
 * rises to just below the oldest event a kept row was built from, so the
 * dropped rows become unloaded history that pages back in like any other —
 * and no kept row is projected from events at or below it, so nothing merges
 * twice. The window then no longer opens inside an assistant segment. */
export function capConversationRuntimeTimeline(
  state: ConversationRuntime,
  limit: number,
  floor = 0,
): { state: ConversationRuntime; floor: number } {
  if (state.timeline.length <= limit) return { state, floor };
  const timeline = state.timeline.slice(0, Math.max(0, limit));
  let start = Number.POSITIVE_INFINITY;
  for (const entry of timeline) {
    const sequence = entry.firstSequence ?? entry.sequence;
    if (sequence !== undefined && sequence < start) start = sequence;
  }
  const nextFloor = Number.isFinite(start) ? Math.max(floor, start - 1) : floor;
  return {
    state: { ...state, timeline, ...(nextFloor > floor ? { floorAssistantSegment: null } : {}) },
    floor: nextFloor,
  };
}

/** One permission the journal requested and never resolved, as
 * `conversation.subscribe` reports it (TodeX_backend docs/API.md): its id,
 * its request's own sequence (absent in history sealed before the daemon
 * kept it), its scope, and whether it can still be answered here. */
export type SubscribedPermission = { permissionId: string; sequence?: number; scope?: string; answerable: boolean };
/** The control state a subscribe result carries for a client that loaded
 * only the journal's tail: the dialogs still waiting and the newest
 * `goal.updated` (which may clear the goal). */
export type SubscribeControlState = { pendingPermissions: SubscribedPermission[]; goalSequence?: number };
const sequenceOf = (value: unknown): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined);
/** Reads a `conversation.subscribe` result's control state; `null` from a
 * daemon that reports none (an older one): show only what the window holds. */
export function parseSubscribeControlState(result: unknown): SubscribeControlState | null {
  const value = object(result);
  if (!Array.isArray(value.pendingPermissions)) return null;
  const pendingPermissions = value.pendingPermissions.flatMap((entry): SubscribedPermission[] => {
    const item = object(entry);
    const permissionId = string(item.permissionId);
    if (!permissionId) return [];
    const sequence = sequenceOf(item.sequence);
    const scope = string(item.scope);
    return [{ permissionId, ...(sequence ? { sequence } : {}), ...(scope ? { scope } : {}), answerable: item.answerable === true }];
  });
  const goalSequence = sequenceOf(value.goalSequence);
  return { pendingPermissions, ...(goalSequence ? { goalSequence } : {}) };
}

const CONTROL_EVENT_TYPES = new Set(['permission.requested', 'tool.awaitingApproval', 'goal.updated']);
/** Adopt the dialogs still waiting and the goal whose events lie below a
 * lazily loaded window (read back by the sequences `conversation.subscribe`
 * reported). Only those two are taken: every other event is ignored, so old
 * history cannot bring settled state back. A permission the runtime already
 * holds keeps its newer copy, one for a retired or stopped runtime is
 * dropped, and the goal is taken only while the runtime has none (the caller
 * passes a goal event only when the window held no `goal.updated` of its
 * own). Requests for the running turn put it back to `waitingPermission`.
 * The caller also leaves out permissions it saw resolved meanwhile: the
 * runtime keeps no record of those. */
export function adoptConversationRuntimeControlEvents(
  previous: ConversationRuntime,
  events: readonly ConversationEvent[],
): ConversationRuntime {
  const accepted = events.map(normalizeConversationEvent).filter((event): event is ConversationEvent =>
    event !== null && event.conversationId === previous.conversationId && CONTROL_EVENT_TYPES.has(canonicalConversationEventType(event)));
  if (!accepted.length) return previous;
  const scratch = projectScratchRuntime(previous, accepted);
  const known = new Set(previous.pendingPermissions.map(item => item.id));
  const stopped = (runtimeId: string) => previous.retiredRuntimeIds.includes(runtimeId)
    || (previous.providerRuntime?.runtimeId === runtimeId && previous.providerRuntime.status === 'stopped');
  const adopted = scratch.pendingPermissions.filter(item => !known.has(item.id) && !(item.runtimeId && stopped(item.runtimeId)));
  const goalEvent = accepted.some(event => canonicalConversationEventType(event) === 'goal.updated');
  const goal = previous.goal === null && goalEvent ? scratch.goal : previous.goal;
  if (!adopted.length && goal === previous.goal) return previous;
  const waiting = previous.status === 'running' && adopted.some(item => item.scope !== 'session'
    && (!item.turnId || item.turnId === previous.activeTurnId));
  return {
    ...previous,
    pendingPermissions: [...previous.pendingPermissions, ...adopted],
    goal,
    ...(waiting ? { status: 'waitingPermission' as const } : {}),
  };
}

/** Adopt a still-running turn whose `turn.started` lies below a lazily loaded
 * window. Only the turn's own state (id, running status and the configuration
 * it started with) is taken from the start event; timeline rows, usage and
 * permissions below the window stay unloaded. A runtime that already tracks a
 * turn keeps it — a newer projection is never overridden by older history. */
export function adoptConversationRuntimeTurn(
  previous: ConversationRuntime,
  started: ConversationEvent,
): ConversationRuntime {
  const event = normalizeConversationEvent(started);
  if (!event || event.conversationId !== previous.conversationId || previous.activeTurnId
    || canonicalConversationEventType(event) !== 'turn.started') return previous;
  const scratch = projectScratchRuntime(previous, [event]);
  if (!scratch.activeTurnId) return previous;
  return {
    ...previous,
    activeTurnId: scratch.activeTurnId,
    status: previous.pendingPermissions.some(item => item.scope !== 'session'
      && (!item.turnId || item.turnId === scratch.activeTurnId)) ? 'waitingPermission' : scratch.status,
    requestedConfig: scratch.requestedConfig,
    effectiveConfig: scratch.effectiveConfig,
    configurationStatus: scratch.configurationStatus,
  };
}
