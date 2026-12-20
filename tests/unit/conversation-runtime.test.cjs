const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const runtime = require(path.join(__dirname, '../../dist/unit/lib/conversationRuntime.js'));
const parity = require(path.join(__dirname, '../../dist/unit/lib/mobileParity.js'));
function event(sequence, type, payload = {}, extra = {}) {
  return { schemaVersion: 2, eventId: `event-${sequence}`, conversationId: 'c', sequence,
    time: '2026-09-06T00:00:00.000Z', type, payload, ...extra };
}
function empty() { return runtime.createConversationRuntime('c', 'w'); }
function apply(state, ...events) { return runtime.applyConversationRuntimeEvents(state, events); }

test('live/replay interleaving buffers gaps and applies each delta exactly once', () => {
  const events = [event(1, 'turn.started', { turnId: 't' }),
    event(2, 'message.delta', { text: 'Hello', turnId: 't' }, { normalizedType: 'assistant.delta' }),
    event(3, 'message.delta', { text: ' world', turnId: 't' }, { normalizedType: 'assistant.delta' }),
    event(4, 'turn.completed', { turnId: 't' })];
  let update = apply(empty(), events[2], events[3]);
  assert.equal(update.state.appliedSequence, 0);
  assert.deepEqual(update.missingSequences, [1, 2]);
  update = apply(update.state, events[0], events[1]);
  assert.equal(update.appliedEvents.length, 4);
  assert.equal(update.state.appliedSequence, 4);
  assert.equal(update.state.timeline.length, 1);
  assert.equal(update.state.timeline[0].subtitle, 'Hello world');
  const duplicate = apply(update.state, ...events);
  assert.equal(duplicate.appliedEvents.length, 0);
  assert.deepEqual(duplicate.state.timeline, apply(empty(), ...events).state.timeline);
  assert.equal(duplicate.state.status, 'completed');
});

test('assistant narration splits into segments around intervening steps', () => {
  const state = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'message.delta', { text: 'First. ', turnId: 't' }),
    event(3, 'tool.started', { turnId: 't', toolCallId: 'x', toolName: 'ls' }),
    event(4, 'message.delta', { text: 'Second.', turnId: 't' }),
    event(5, 'message.delta', { text: ' more', turnId: 't' }),
    event(6, 'turn.completed', { turnId: 't' })).state;
  const incoming = state.timeline.filter(e => e.kind === 'incoming');
  assert.equal(incoming.length, 2);
  assert.equal(incoming[0].subtitle, 'Second. more');
  assert.equal(incoming[1].subtitle, 'First. ');
  assert.equal(state.status, 'completed');
});

test('contiguous narration without intervening steps stays one entry', () => {
  const state = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'message.delta', { text: 'Hello', turnId: 't' }),
    event(3, 'message.delta', { text: ' world', turnId: 't' }),
    event(4, 'turn.completed', { turnId: 't' })).state;
  assert.equal(state.timeline.filter(e => e.kind === 'incoming').length, 1);
  assert.equal(state.timeline[0].subtitle, 'Hello world');
});

/** Full replay versus a lazy window seeded at `floor` whose older history
 * pages in `pageSize` events at a time. */
function lazyProjection(events, floor, pageSize) {
  let state = apply(runtime.createConversationRuntime('c', 'w', floor), ...events.filter(item => item.sequence > floor)).state;
  for (let top = floor; top > 0; top -= pageSize) {
    state = runtime.prependConversationRuntimeEvents(state, events.filter(item => item.sequence <= top && item.sequence > top - pageSize));
  }
  return state;
}
function rows(state) {
  return state.timeline.slice().sort((left, right) => left.sequence - right.sequence || left.id.localeCompare(right.id))
    .map(({ id, kind, title, subtitle, category, phase, sequence, firstSequence }) => ({ id, kind, title, subtitle, category, phase, sequence, firstSequence }));
}
function assertLazyMatchesFullReplay(events) {
  const full = rows(apply(empty(), ...events).state);
  const last = events[events.length - 1].sequence;
  for (let floor = 1; floor < last; floor++) {
    for (const pageSize of [1, 2, 3, 300]) {
      assert.deepEqual(rows(lazyProjection(events, floor, pageSize)), full, `floor ${floor}, page ${pageSize}`);
    }
  }
  return full;
}

test('paging history under a lazy window rebuilds interleaved assistant segments', () => {
  const full = assertLazyMatchesFullReplay([event(1, 'turn.started', { turnId: 't' }),
    event(2, 'message.delta', { text: 'First', turnId: 't' }),
    event(3, 'message.delta', { text: ' part. ', turnId: 't' }),
    event(4, 'tool.started', { turnId: 't', toolCallId: 'x', toolName: 'ls' }),
    event(5, 'tool.completed', { turnId: 't', toolCallId: 'x', result: 'a.txt' }),
    event(6, 'message.delta', { text: 'Second', turnId: 't' }),
    event(7, 'message.delta', { text: ' part.', turnId: 't' }),
    event(8, 'tool.started', { turnId: 't', toolCallId: 'y', toolName: 'cat' }),
    event(9, 'message.delta', { text: 'Third.', turnId: 't' }),
    event(10, 'tool.completed', { turnId: 't', toolCallId: 'y', result: 'body' }),
    event(11, 'message.delta', { text: 'Done.', turnId: 't' }),
    event(12, 'turn.completed', { turnId: 't' })]);
  assert.deepEqual(full.filter(row => row.kind === 'incoming').map(row => [row.id, row.subtitle]), [
    ['v2-assistant-c-t#s2', 'First part. '], ['v2-assistant-c-t#s6', 'Second part.'],
    ['v2-assistant-c-t#s9', 'Third.'], ['v2-assistant-c-t#s11', 'Done.']]);
});

test('paging history rebuilds reasoning streams and tool calls spanning the floor', () => {
  const reasoning = (sequence, thinking) => event(sequence, 'provider.event', { turnId: 't', thinking,
    block: { id: 'r1', category: 'reasoning', phase: 'delta', turnId: 't' } });
  const tool = (sequence, phase, extra) => event(sequence, 'provider.event', { turnId: 't', toolCallId: 'b1', toolName: 'shell',
    block: { id: 'b1', category: 'tool', phase, turnId: 't' }, ...extra });
  const full = assertLazyMatchesFullReplay([event(1, 'turn.started', { turnId: 't' }),
    event(2, 'thought.delta', { turnId: 't', thinking: 'plan ' }),
    event(3, 'thought.delta', { turnId: 't', thinking: 'more ' }),
    event(4, 'thought.delta', { turnId: 't', thinking: 'done' }),
    reasoning(5, 'r2 '), reasoning(6, 'r3 '), reasoning(7, 'r4'),
    event(8, 'tool.started', { turnId: 't', toolCallId: 'z', toolName: 'grep', arguments: { q: 'x' } }),
    event(9, 'message.delta', { text: 'Searching', turnId: 't' }),
    event(10, 'tool.completed', { turnId: 't', toolCallId: 'z', result: 'hit' }),
    tool(11, 'started', { arguments: { cmd: 'ls' } }),
    tool(12, 'completed', { result: 'files' }),
    event(13, 'turn.completed', { turnId: 't' })]);
  assert.equal(full.find(row => row.id === 'v2-thought-c-t').subtitle, 'plan more done');
  assert.equal(full.find(row => row.category === 'reasoning').subtitle, 'r2 r3 r4');
  assert.ok(full.find(row => row.id === 'v2-tool-c-t-z').subtitle.includes('hit'));
  assert.ok(full.find(row => row.category === 'tool').subtitle.includes('files'));
});

test('a live stream continues the assistant segment joined from older history', () => {
  const events = [event(1, 'turn.started', { turnId: 't' }),
    event(2, 'message.delta', { text: 'Hel', turnId: 't' }),
    event(3, 'message.delta', { text: 'lo', turnId: 't' })];
  const lazy = apply(lazyProjection(events, 2, 1), event(4, 'message.delta', { text: '!', turnId: 't' })).state;
  assert.deepEqual(lazy.timeline.map(row => [row.id, row.subtitle]), [['v2-assistant-c-t#s2', 'Hello!']]);
  const quiet = apply(lazyProjection([...events, event(4, 'usage.updated', { turnId: 't' })], 3, 300),
    event(5, 'message.delta', { text: '?', turnId: 't' })).state;
  assert.deepEqual(quiet.timeline.map(row => [row.id, row.subtitle]), [['v2-assistant-c-t#s2', 'Hello?']]);
});

test('historical mislabelled message completion cannot end a running turn', () => {
  const update = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'message.completed', { turnId: 't', role: 'assistant', text: 'Answer' }, { normalizedType: 'turn.completed' }));
  assert.equal(update.state.activeTurnId, 't');
  assert.equal(update.state.status, 'running');
  assert.equal(update.state.timeline[0].subtitle, 'Answer');
});

test('old turn failure cannot clear a newer active turn or its permission', () => {
  const update = apply(empty(), event(1, 'turn.started', { turnId: 'new' }),
    event(2, 'permission.requested', { turnId: 'new', permissionId: 'p' }),
    event(3, 'turn.failed', { turnId: 'old' }));
  assert.equal(update.state.activeTurnId, 'new');
  assert.equal(update.state.status, 'waitingPermission');
  assert.equal(update.state.pendingPermissions.length, 1);
});

test('permission projection restores only unresolved requests and closes them on terminal event', () => {
  const update = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'permission.requested', { turnId: 't', permissionId: 'p', options: ['allow', 'deny'] }),
    event(3, 'permission.resolved', { permissionId: 'p' }),
    event(4, 'permission.requested', { turnId: 't', permissionId: 'q' }));
  assert.deepEqual(update.state.pendingPermissions.map(p => p.id), ['q']);
  const completed = apply(update.state, event(5, 'turn.cancelled', { turnId: 't' }));
  assert.deepEqual(completed.state.pendingPermissions, []);
});

test('a prompt asked from an agent tool call outlives its turn until resolved', () => {
  const update = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'permission.requested', { turnId: 't', permissionId: 'grant', kind: 'ssh_host', lifetime: 'call' }),
    event(3, 'permission.requested', { turnId: 't', permissionId: 'tool' }),
    event(4, 'turn.completed', { turnId: 't' }));
  assert.deepEqual(update.state.pendingPermissions.map(p => p.id), ['grant']);
  assert.equal(update.state.status, 'completed');
  const resolved = apply(update.state, event(5, 'permission.resolved', { permissionId: 'grant' }));
  assert.deepEqual(resolved.state.pendingPermissions, []);
});

test('auto-approved permission events never open pending requests or alter waiting status', () => {
  const autoReq = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'permission.requested', { turnId: 't', permissionId: 'auto-1', autoApproved: true, title: 'Allow ACP tool call?' }));
  assert.deepEqual(autoReq.state.pendingPermissions, []);
  assert.equal(autoReq.state.status, 'running');
  assert.equal(autoReq.state.timeline.length, 0);

  const withReal = apply(autoReq.state,
    event(3, 'permission.requested', { turnId: 't', permissionId: 'real-1', title: 'Run command?' }),
    event(4, 'permission.resolved', { turnId: 't', permissionId: 'auto-2', autoApproved: true, outcome: 'allow_once' }));
  assert.deepEqual(withReal.state.pendingPermissions.map(p => p.id), ['real-1']);
  assert.equal(withReal.state.status, 'waitingPermission');
});

function usage(sequence, turnId, cumulative, last = cumulative) {
  return event(sequence, 'usage.updated', { provider: 'codex', turnId, usage: { cumulative, last }, contextWindow: 100 });
}
test('cumulative usage uses turn attribution and repeated snapshots never double count cache', () => {
  const first = { input: 40, output: 10, cacheRead: 20, total: 50 };
  let update = apply(empty(), event(1, 'turn.started', { turnId: 'a' }), usage(2, 'a', first), usage(3, 'a', first),
    event(4, 'turn.completed', { turnId: 'a' }), event(5, 'turn.started', { turnId: 'b' }),
    usage(6, 'b', { input: 100, output: 30, cacheRead: 60, total: 130 }));
  const a = update.state.usageRecords.find(r => r.turnId === 'a');
  const b = update.state.usageRecords.find(r => r.turnId === 'b');
  assert.equal(a.totalTokens, 50);
  assert.equal(b.totalTokens, 80);
  assert.equal(runtime.usageTotalTokens(a), 50);
  assert.equal(runtime.usageTotalTokens(b), 80);
  assert.equal(a.cachedInputTokens, 20);
  assert.equal(b.cachedInputTokens, 40);
  assert.deepEqual(parity.normalizeUsageRecords(update.state.usageRecords), update.state.usageRecords);
});

test('usage updates do not erase running or failed compaction, auxiliary replay retains identity', () => {
  const events = [event(1, 'compaction.started'), usage(2, '', { input: 80, output: 10, total: 90 }),
    event(3, 'subagent.started', { subagentId: 's', title: 'Worker', task: 'Review' }),
    event(4, 'subagent.completed', { subagentId: 's', result: 'Done' }),
    event(5, 'memory.created', { memoryId: 'm', content: 'Fact' })];
  let update = apply(empty(), ...events);
  assert.equal(update.state.compaction.status, 'running');
  assert.equal(update.state.compaction.recommended, true);
  assert.equal(update.state.subagents.length, 1);
  assert.equal(update.state.subagents[0].title, 'Worker');
  assert.equal(update.state.subagents[0].status, 'completed');
  update = apply(update.state, event(6, 'compaction.failed', { message: 'failed' }), usage(7, '', { input: 90, output: 10, total: 100 }), event(8, 'memory.deleted', { memoryId: 'm' }));
  assert.equal(update.state.compaction.status, 'failed');
  assert.equal(update.state.memoryEntries.length, 0);
});

test('subagent metadata and usage persist across events that omit them', () => {
  const state = apply(empty(),
    event(1, 'subagent.started', { subagentId: 's', title: 'Worker', task: 'Review' }),
    event(2, 'subagent.updated', { subagentId: 's', status: 'running',
      metadata: { taskId: 'a3077749', description: 'Running vitest', usage: { total_tokens: 2400 } } }),
    event(3, 'subagent.completed', { subagentId: 's', result: 'Done' })).state;
  const run = state.subagents[0];
  assert.equal(run.status, 'completed');
  assert.equal(run.result, 'Done');
  assert.deepEqual(run.usage, { total_tokens: 2400 });
  assert.equal(run.metadata.taskId, 'a3077749');
});

test('a subagent run whose start pages in below the lazy window fills its placeholders', () => {
  const events = [
    event(1, 'turn.started', { turnId: 't' }),
    event(2, 'subagent.started', { subagentId: 'toolu_1', title: 'Restore Package.resolved',
      task: 'run the envelope test', agentKind: 'general-purpose', turnId: 't' }, { time: '2026-09-06T00:00:02.000Z' }),
    event(3, 'subagent.completed', { subagentId: 'toolu_0', title: 'Earlier run', task: 'old task', result: 'ok' }),
    event(4, 'subagent.updated', { subagentId: 'toolu_1', status: 'running',
      metadata: { taskId: 'a3077749', description: 'Running vitest', toolName: 'Bash', usage: { total_tokens: 2400 } } }),
  ];
  // The lazy window opens at floor 3 with only the progress frame loaded.
  let state = apply(runtime.createConversationRuntime('c', 'w', 3), events[3]).state;
  assert.equal(state.subagents.length, 1);
  const orphan = state.subagents[0];
  assert.equal(orphan.status, 'running');
  assert.deepEqual(orphan.usage, { total_tokens: 2400 });
  // Paging in the page holding `subagent.started` heals the placeholder.
  state = runtime.prependConversationRuntimeEvents(state, events.filter(item => item.sequence <= 3));
  assert.equal(state.subagents.length, 2);
  const run = state.subagents.find(item => item.id === 'toolu_1');
  assert.equal(run.title, 'Restore Package.resolved');
  assert.equal(run.task, 'run the envelope test');
  assert.equal(run.agentKind, 'general-purpose');
  assert.equal(run.status, 'running');
  assert.equal(run.startedAt, events[1].time);
  assert.equal(run.metadata.description, 'Running vitest');
  const settled = state.subagents.find(item => item.id === 'toolu_0');
  assert.equal(settled.status, 'completed');
  assert.equal(settled.result, 'ok');
});

test('events from another conversation never enter the projection', () => {
  const update = apply(empty(), event(1, 'turn.started', { turnId: 'x' }, { conversationId: 'other' }));
  assert.equal(update.state.appliedSequence, 0);
  assert.deepEqual(update.appliedEvents, []);
});


test('semantic deltas preserve whitespace and share stable block identity with completion', () => {
  const block = { id: 'item', category: 'assistant_final', phase: 'delta', turnId: 't' };
  const update = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'message.delta', { text: 'Hello', block }),
    event(3, 'message.delta', { text: ' ', block }),
    event(4, 'message.delta', { text: 'world', block }));
  assert.equal(update.state.timeline[0].subtitle, 'Hello world');
  const completed = apply(update.state, event(5, 'message.completed', {
    message: { role: 'assistant', content: 'Hello world' }, block: { ...block, phase: 'completed' },
  }, { normalizedType: 'turn.completed' }));
  assert.equal(completed.state.timeline.length, 1);
  assert.equal(completed.state.timeline[0].subtitle, 'Hello world');
  assert.equal(completed.state.activeTurnId, 't');
});

test('event IDs resembling object properties are treated as ordinary IDs', () => {
  const update = apply(empty(), event(1, 'turn.started', { turnId: 't' }, { eventId: 'toString' }));
  assert.equal(update.state.activeTurnId, 't');
});


test('interrupted lifecycle remains distinct from cancellation and closes its permissions', () => {
  const update = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'permission.requested', { turnId: 't', permissionId: 'p' }),
    event(3, 'conversation.interrupted', { turnId: 't' }));
  assert.equal(update.state.activeTurnId, '');
  assert.equal(update.state.status, 'interrupted');
  assert.deepEqual(update.state.pendingPermissions, []);
});


test('abort-turn permission round-trips only when advertised by the server', () => {
  const todex = require(path.join(__dirname, '../../dist/unit/lib/todex.js'));
  const request = (options) => todex.classifyPendingRequest({ type: 'conversation.permission.request',
    payload: { requestId: 'p', permissionId: 'p', ...(options ? { options } : {}) } });
  const options = [{ optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
    { optionId: 'abort_turn', name: 'Reject and stop', kind: 'abort_turn' }];
  const actions = todex.permissionActions(request(options));
  assert.equal(actions.length, 2);
  assert.deepEqual(todex.permissionDecision(actions[1]), { outcome: 'abort_turn', optionId: 'abort_turn' });
  assert.deepEqual(todex.permissionActions(request()), [true, false]);
  assert.deepEqual(todex.permissionActions(request(options.slice(0, 1))), options.slice(0, 1));
});


test('configuration separates local validation from provider confirmation and resets each turn', () => {
  let update = apply(empty(), event(1, 'turn.started', { turnId: 'a',
    requestedPermissions: { sandboxMode: 'read-only' }, effectivePermissions: { sandboxMode: 'read-only' },
    configurationStatus: 'validated' }));
  assert.equal(update.state.configurationStatus, 'validated');
  assert.equal(update.state.effectiveConfig.source, 'locally-validated');
  update = apply(update.state, event(2, 'turn.configuration', { turnId: 'a', requested: { sandboxMode: 'read-only' },
    effective: { sandboxMode: 'read-only', source: 'provider-confirmed' } }));
  assert.equal(update.state.configurationStatus, 'provider-confirmed');
  assert.equal(update.state.requestedConfig.sandboxMode, 'read-only');
  update = apply(update.state, event(3, 'turn.completed', { turnId: 'a' }), event(4, 'turn.started', { turnId: 'b' }),
    event(5, 'turn.configuration', { turnId: 'a', effective: { sandboxMode: 'danger-full-access', source: 'provider-confirmed' } }));
  assert.equal(update.state.configurationStatus, 'unknown');
  assert.equal(update.state.effectiveConfig, null);
});


test('automatic compaction completion never ends the parent turn', () => {
  const update = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'compaction.started', { turnId: 't', source: 'provider' }),
    event(3, 'compaction.completed', { turnId: 't', source: 'provider' }));
  assert.equal(update.state.activeTurnId, 't');
  assert.equal(update.state.status, 'running');
  assert.equal(update.state.compaction.status, 'completed');
});

test('flat Claude turn usage includes separate cache input and replaces snapshots', () => {
  const update = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'usage.updated', { provider: 'claude-code', scope: 'turn', turnId: 't',
      usage: { input_tokens: 40, output_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 } }),
    event(3, 'usage.updated', { provider: 'claude-code', scope: 'turn', turnId: 't',
      usage: { input_tokens: 40, output_tokens: 15, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 } }));
  assert.equal(update.state.usageRecords.length, 1);
  assert.equal(update.state.usageRecords[0].cachedInputTokens, 20);
  assert.equal(runtime.usageTotalTokens(update.state.usageRecords[0]), 80);
});

test('Pi usage tracks distinct messages and final completion replaces its matching snapshot', () => {
  const usage = { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, totalTokens: 20 };
  const update = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'usage.updated', { provider: 'pi', scope: 'message', turnId: 't', messageId: 'm1', usage }),
    event(3, 'usage.updated', { provider: 'pi', scope: 'message', turnId: 't', messageId: 'm2', usage }),
    event(4, 'message.completed', { provider: 'pi', role: 'assistant',
      message: { role: 'assistant', content: 'Done', usage },
      block: { id: 'm2', turnId: 't', category: 'assistant_final', phase: 'completed' } }));
  assert.equal(update.state.usageRecords.length, 2);
  assert.equal(update.state.usageRecords.reduce((sum, record) => sum + runtime.usageTotalTokens(record), 0), 40);
  assert.ok(update.state.usageRecords.every(record => record.turnId === 't'));
});

test('repeated delivery after a long journal is a projection no-op', () => {
  let state = empty();
  const events = Array.from({ length: 8000 }, (_, index) => event(index + 1, 'provider.event'));
  for (const item of events) state = apply(state, item).state;
  const replay = apply(state, ...events);
  assert.equal(replay.state, state);
  assert.deepEqual(replay.appliedEvents, []);
  assert.equal(replay.state.appliedSequence, 8000);
});

test('final turn usage replaces all early request snapshots without losing prior turns', () => {
  const events = [event(1, 'turn.started', { turnId: 't' }),
    event(2, 'usage.updated', { provider: 'grok-build', turnId: 'old', usage: { last: { input: 4, output: 1 } } }),
    event(3, 'usage.updated', { provider: 'grok-build', turnId: 't', requestId: 'r1', usage: { last: { input: 10, output: 2 } } }),
    event(4, 'usage.updated', { provider: 'grok-build', turnId: 't', requestId: 'r2', usage: { last: { input: 20, output: 3 } } }),
    event(5, 'usage.updated', { provider: 'grok-build', turnId: 't', scope: 'turn', aggregation: 'snapshot', final: true,
      usage: { cacheSemantics: 'included', last: { input: 30, output: 5, cacheRead: 10, total: 35 } } })];
  const state = apply(empty(), ...events).state;
  assert.equal(state.usageRecords.length, 2);
  assert.equal(state.usageRecords.reduce((sum, record) => sum + runtime.usageTotalTokens(record), 0), 40);
  assert.deepEqual(apply(state, ...events).state.usageRecords, state.usageRecords);
});

test('claude context follows the last main-thread call, not the turn sum or a subagent', () => {
  const call = (input, cacheRead, cacheWrite, output) => ({ input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite, output_tokens: output });
  const assistant = (sequence, id, usage, extra = {}) => event(sequence, 'message.completed', { provider: 'claude-code', turnId: 't',
    message: { id, role: 'assistant', model: 'claude-opus-5-5', content: [], usage }, ...extra });
  const state = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    assistant(2, 'm1', call(2, 10443, 11684, 17)),
    assistant(3, 'm2', call(2, 22127, 5583, 1)),
    assistant(4, 'sub', call(5, 900000, 0, 3), { subagentId: 'agent-1' }),
    event(5, 'usage.updated', { provider: 'claude-code', turnId: 't', scope: 'turn', aggregation: 'sum',
      usage: call(4, 32570, 17267, 80), contextWindow: 1000000 })).state;
  assert.equal(state.contextUsage.usedTokens, 2 + 22127 + 5583 + 1);
  assert.equal(state.contextUsage.cachedInputTokens, 22127);
  assert.equal(state.contextUsage.contextWindow, 1000000);
  assert.equal(state.compaction.usedTokens, 27713);
  // Journals written before the flag still keep the last call as context.
  const legacy = apply(empty(), assistant(1, 'm2', call(2, 22127, 5583, 1)),
    event(2, 'usage.updated', { provider: 'claude-code', turnId: 't', scope: 'turn', usage: call(4, 32570, 17267, 80) })).state;
  assert.equal(legacy.contextUsage.usedTokens, 27713);
  // The window carries over to the next call of the same model.
  const next = apply(state, assistant(6, 'm3', call(3, 27710, 40, 9))).state;
  assert.equal(next.contextUsage.contextWindow, 1000000);
  assert.equal(next.contextUsage.usedTokens, 27762);
});

test('claude turn sums replace the per-call records of that turn only', () => {
  const call = (input, cacheRead, cacheWrite, output) => ({ input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite, output_tokens: output });
  const assistant = (sequence, turnId, id, usage) => event(sequence, 'message.completed', { provider: 'claude-code', turnId,
    message: { id, role: 'assistant', model: 'claude-haiku-5-5', content: [], usage } });
  const sum = (sequence, turnId, usage) => event(sequence, 'usage.updated', { provider: 'claude-code', turnId, scope: 'turn', aggregation: 'sum', usage });
  const state = apply(empty(), event(1, 'turn.started', { turnId: 'a' }),
    assistant(2, 'a', 'm1', call(2, 0, 21380, 4)), sum(3, 'a', call(2, 0, 21380, 4)),
    event(4, 'turn.started', { turnId: 'b' }),
    assistant(5, 'b', 'm2', call(2, 10443, 11711, 16)), assistant(6, 'b', 'm3', call(2, 22154, 5961, 5)),
    sum(7, 'b', call(6, 32597, 34135, 369)), sum(8, 'b', call(8, 60712, 34850, 492))).state;
  assert.deepEqual(state.usageRecords.map(record => [record.turnId, runtime.usageTotalTokens(record)]).sort(),
    [['a', 21386], ['b', 8 + 60712 + 34850 + 492]]);
});

test('commentary deltas preserve their started phase and stay visible in progress', () => {
  const state = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'message.started', { turnId: 't', block: { id: 'm', category: 'assistant_progress', phase: 'started', text: '' } }),
    event(3, 'message.delta', { turnId: 't', block: { id: 'm', category: 'assistant_final', phase: 'delta', text: 'Checking files' }, text: 'Checking files' })).state;
  const progress = state.timeline.find(entry => entry.category === 'assistant_progress');
  assert.ok(progress);
  assert.equal(parity.isStepProgressEntry(progress), true);
  assert.equal(state.timeline.some(entry => entry.kind === 'assistant'), false);
});

test('configuration requires provider readback and failures preserve last effective value', () => {
  let state = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'turn.configuration', { turnId: 't', effective: { model: 'old', source: 'provider-confirmed' } }),
    event(3, 'control.requested', { turnId: 't', requestId: 'r', control: { action: 'configure', model: 'new' } }),
    event(4, 'control.completed', { turnId: 't', requestId: 'r', result: {} })).state;
  assert.equal(state.effectiveConfig.model, 'old'); assert.equal(state.configurationStatus, 'unknown');
  state = apply(state, event(5, 'control.unknown', { turnId: 't', requestId: 'r', message: 'ACK lost' })).state;
  assert.equal(state.effectiveConfig.model, 'old'); assert.equal(state.configurationStatus, 'unknown');
  state = apply(state, event(6, 'turn.configuration', { turnId: 't', effective: { model: 'new', source: 'provider-confirmed' } })).state;
  assert.equal(state.effectiveConfig.model, 'new'); assert.equal(state.configurationStatus, 'provider-confirmed');
});

test('native queue snapshots replay deterministically and failures pause pending entries', () => {
  const events = [event(1, 'turn.started', { turnId: 't' }),
    event(2, 'queue.updated', { turnId: 't', items: [{ id: 'q', text: 'Next', status: 'delivering' }] }),
    event(3, 'turn.failed', { turnId: 't' })];
  const state = apply(empty(), ...events).state;
  assert.equal(state.queueItems[0].status, 'delivering'); assert.equal(state.queuePaused, true);
  assert.deepEqual(apply(state, ...events).state.queueItems, state.queueItems);
});

test('backend follow-up queue snapshots replace the queue without touching the native one', () => {
  let state = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'followups.updated', { items: [{ id: 'a', text: 'Next', status: 'queued', queuedAt: '2026-10-06T00:00:00Z', contentCount: 2, skills: ['review', 3] }, { text: 'no id' }], paused: false })).state;
  assert.deepEqual(state.followUps.items, [{ id: 'a', text: 'Next', status: 'queued', queuedAt: '2026-10-06T00:00:00Z', contentCount: 2, skills: ['review'] }]);
  assert.equal(state.followUps.paused, false);
  assert.deepEqual(state.queueItems, []);
  // Turn endings do not guess the backend pause; the daemon reports it.
  state = apply(state, event(3, 'turn.failed', { turnId: 't' })).state;
  assert.equal(state.followUps.paused, false);
  state = apply(state, event(4, 'followups.updated', { items: [{ id: 'a', text: 'Next' }], paused: true, pauseReason: 'turn_failed', pauseMessage: 'boom' })).state;
  assert.equal(state.followUps.paused, true); assert.equal(state.followUps.pauseReason, 'turn_failed');
  assert.equal(state.followUps.pauseMessage, 'boom');
  assert.equal(state.followUps.resumeAt, '');
  state = apply(state, event(5, 'followups.updated', { items: [{ id: 'rate-limit-continue-t1', text: 'Continue' }], paused: true, pauseReason: 'rate_limited', pauseMessage: null, resumeAt: '2026-10-06T09:30:00Z' })).state;
  assert.equal(state.followUps.pauseReason, 'rate_limited');
  assert.equal(state.followUps.resumeAt, '2026-10-06T09:30:00Z');
  state = apply(state, event(6, 'followups.updated', { items: [], paused: true, pauseReason: 'stale' })).state;
  assert.deepEqual(state.followUps, runtime.EMPTY_FOLLOW_UP_QUEUE);
  assert.deepEqual(runtime.parseFollowUpQueue(null), runtime.EMPTY_FOLLOW_UP_QUEUE);
  assert.deepEqual(runtime.parseTakenFollowUp({ id: 'q1', text: 'hi', content: [{ type: 'text', text: 'x' }, 3], skills: [{ resourceId: 'r', name: '' }, {}] }),
    { id: 'q1', text: 'hi', content: [{ type: 'text', text: 'x' }], skills: [{ resourceId: 'r', name: 'r' }] });
  assert.equal(runtime.parseTakenFollowUp({}), undefined);
});

test('summary stubs keep folded entries and hydrate fills content by id', () => {
  const stubbed = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'provider.event', { turnId: 't', detailStub: true,
      block: { id: 'call-1', category: 'tool', phase: 'completed', turnId: 't' },
      toolCallId: 'call-1', toolName: 'shell' }),
    event(3, 'provider.event', { turnId: 't', detailStub: true,
      block: { id: 'think-1', category: 'reasoning', phase: 'completed', turnId: 't' } }),
    event(4, 'message.delta', { turnId: 't', text: 'Answer' }),
    event(5, 'turn.completed', { turnId: 't' })).state;
  const toolStub = stubbed.timeline.find(entry => entry.category === 'tool');
  const thinkStub = stubbed.timeline.find(entry => entry.category === 'reasoning');
  assert.ok(toolStub?.detailStub && thinkStub?.detailStub);
  assert.equal(stubbed.appliedSequence, 5);
  const hydrated = runtime.hydrateConversationRuntimeEvents(stubbed, [
    event(3, 'provider.event', { turnId: 't', thinking: 'deep thought',
      block: { id: 'think-1', category: 'reasoning', phase: 'completed', turnId: 't' } }),
    event(2, 'provider.event', { turnId: 't',
      block: { id: 'call-1', category: 'tool', phase: 'completed', turnId: 't' },
      toolCallId: 'call-1', result: 'file list' }),
  ]);
  const tool = hydrated.timeline.find(entry => entry.id === toolStub.id);
  const think = hydrated.timeline.find(entry => entry.id === thinkStub.id);
  assert.equal(tool.detailStub, undefined);
  assert.ok(tool.subtitle.includes('file list'));
  assert.equal(think.detailStub, undefined);
  assert.equal(think.subtitle, 'deep thought');
  assert.equal(hydrated.appliedSequence, 5);
  assert.equal(hydrated.timeline.find(entry => entry.kind === 'incoming').subtitle, 'Answer');
});

test('a folded row built from several summary stubs spans their whole range', () => {
  const reasoning = (sequence, thinking, stub) => event(sequence, 'provider.event', { turnId: 't',
    ...(stub ? { detailStub: true } : { thinking }), block: { id: 'r1', category: 'reasoning', phase: 'delta', turnId: 't' } });
  const stubbed = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    reasoning(2, '', true), reasoning(3, '', true), reasoning(4, '', true),
    event(5, 'message.delta', { turnId: 't', text: 'Answer' })).state;
  const stub = stubbed.timeline.find(entry => entry.category === 'reasoning');
  assert.equal(stub.detailStub, true);
  assert.equal(stub.firstSequence, 2);
  assert.equal(stub.sequence, 4);
  const range = [reasoning(2, 'r2 '), reasoning(3, 'r3 '), reasoning(4, 'r4 ')]
    .filter(item => item.sequence >= stub.firstSequence && item.sequence <= stub.sequence);
  const hydrated = runtime.hydrateConversationRuntimeEvents(stubbed, range);
  const row = hydrated.timeline.find(entry => entry.category === 'reasoning');
  assert.equal(row.detailStub, undefined);
  assert.equal(row.subtitle, 'r2 r3 r4 ');
  assert.deepEqual([row.firstSequence, row.sequence], [2, 4]);
});

test('heuristic stubs reuse the full event entry id', () => {
  const stubTool = parity.classifyV2ConversationEvent(event(7, 'provider.event',
    { turnId: 't', detailStub: true, toolCallId: 'c1', toolCall: { id: 'c1', name: 'ls' } }), 'w');
  const fullTool = parity.classifyV2ConversationEvent(event(7, 'provider.event',
    { turnId: 't', toolCallId: 'c1', toolCall: { id: 'c1', name: 'ls' }, result: 'ok' }), 'w');
  assert.equal(stubTool.category, 'tool');
  assert.equal(stubTool.detailStub, true);
  assert.equal(stubTool.id, fullTool.id);
  const stubThought = parity.classifyV2ConversationEvent(event(8, 'provider.event',
    { turnId: 't', detailStub: true }), 'w');
  const fullThought = parity.classifyV2ConversationEvent(event(8, 'provider.event',
    { turnId: 't', reasoning: 'chain' }), 'w');
  assert.equal(stubThought.id, fullThought.id);
});

test('hydrate merges stubs whose ids depend on replay-time turn context', () => {
  // Heuristic events without an explicit turnId bind their entry id to the
  // active turn; a partial detail range has no turn.started to rebuild it.
  const stubbed = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'tool.completed', { detailStub: true, toolCallId: 'c1', toolCall: { id: 'c1', name: 'shell' } }),
    event(3, 'reasoning.delta', { detailStub: true }),
    event(4, 'message.delta', { turnId: 't', text: 'Answer' }),
    event(5, 'turn.completed', { turnId: 't' })).state;
  const toolStub = stubbed.timeline.find(entry => entry.id === 'v2-tool-c-t-c1');
  const thinkStub = stubbed.timeline.find(entry => entry.id === 'v2-thought-c-t');
  assert.ok(toolStub?.detailStub && thinkStub?.detailStub);
  const hydrated = runtime.hydrateConversationRuntimeEvents(stubbed, [
    event(2, 'tool.completed', { toolCallId: 'c1', toolCall: { id: 'c1', name: 'shell' }, result: 'ok' }),
    event(3, 'reasoning.delta', { thinking: 'hmm' }),
  ]);
  assert.equal(hydrated.timeline.some(entry => entry.detailStub), false);
  assert.equal(hydrated.timeline.filter(entry => entry.title === '工具调用').length, 1);
  assert.equal(hydrated.timeline.filter(entry => entry.title === '思考中').length, 1);
  const tool = hydrated.timeline.find(entry => entry.title === '工具调用');
  assert.equal(tool.detailStub, undefined);
  assert.ok(tool.subtitle.includes('shell'));
  const think = hydrated.timeline.find(entry => entry.title === '思考中');
  assert.equal(think.subtitle, 'hmm');
});

test('hydrate drops covered stubs that project to no content row', () => {
  const stubbed = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'provider.event', { turnId: 't', detailStub: true,
      block: { id: 'think-1', category: 'reasoning', phase: 'started', turnId: 't' } }),
    event(3, 'turn.completed', { turnId: 't' })).state;
  assert.equal(stubbed.timeline.filter(entry => entry.detailStub).length, 1);
  const hydrated = runtime.hydrateConversationRuntimeEvents(stubbed, [
    event(2, 'provider.event', { turnId: 't', delta: { type: 'thinking_start' },
      block: { id: 'think-1', category: 'reasoning', phase: 'started', turnId: 't' } }),
  ]);
  assert.notEqual(hydrated, stubbed);
  assert.equal(hydrated.timeline.some(entry => entry.detailStub), false);
});

test('hydrate never downgrades a row the full stream already advanced', () => {
  const stubbed = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'provider.event', { turnId: 't', detailStub: true,
      block: { id: 'call-1', category: 'tool', phase: 'started', turnId: 't' },
      toolCallId: 'call-1', toolName: 'shell' }),
    event(3, 'provider.event', { turnId: 't',
      block: { id: 'call-1', category: 'tool', phase: 'completed', turnId: 't' },
      toolCallId: 'call-1', result: 'RESULT' }),
    event(4, 'turn.completed', { turnId: 't' })).state;
  const entry = stubbed.timeline.find(item => item.category === 'tool');
  assert.equal(entry.detailStub, undefined);
  assert.ok(entry.subtitle.includes('RESULT'));
  // The non-stubbed completed phase sits outside the fetched stub cluster.
  const hydrated = runtime.hydrateConversationRuntimeEvents(stubbed, [
    event(2, 'provider.event', { turnId: 't',
      block: { id: 'call-1', category: 'tool', phase: 'started', turnId: 't' },
      toolCallId: 'call-1', toolName: 'shell', arguments: { cmd: 'ls' } }),
  ]);
  const kept = hydrated.timeline.find(item => item.category === 'tool');
  assert.ok(kept.subtitle.includes('RESULT'));
});

test('hydrate returns the same state when the range covers nothing', () => {
  const stubbed = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'provider.event', { turnId: 't', detailStub: true,
      block: { id: 'call-1', category: 'tool', phase: 'completed', turnId: 't' }, toolCallId: 'call-1' }),
    event(3, 'turn.completed', { turnId: 't' })).state;
  const hydrated = runtime.hydrateConversationRuntimeEvents(stubbed, [
    event(3, 'turn.completed', { turnId: 't' }),
  ]);
  assert.equal(hydrated, stubbed);
});

function piProgress(sequence, text) {
  return event(sequence, 'message.delta', { provider: 'pi', turnId: 't',
    delta: { type: 'text_delta', contentIndex: 1, delta: text },
    block: { category: 'assistant_progress', id: 'm-1-assistant_progress-1', turnId: 't', phase: 'delta', contentIndex: 1 } });
}
function piFinal(sequence, supersedes) {
  return event(sequence, 'message.completed', { provider: 'pi', turnId: 't', role: 'assistant',
    message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Answer' }] },
    block: { category: 'assistant_final', id: 'native-1', turnId: 't', phase: 'completed',
      ...(supersedes ? { supersedes } : {}) } });
}

test('final answer replaces the progress rows it was streamed under', () => {
  const streamed = apply(empty(), event(1, 'turn.started', { turnId: 't' }), piProgress(2, 'Ans'), piProgress(3, 'wer'));
  assert.deepEqual(streamed.state.timeline.map((entry) => [entry.category, entry.subtitle]), [['assistant_progress', 'Answer']]);
  const final = apply(streamed.state, piFinal(4, ['m-1-assistant_progress-1']));
  assert.deepEqual(final.state.timeline.map((entry) => [entry.category, entry.subtitle]), [['assistant_final', 'Answer']]);
  // Journals written before `supersedes` existed keep both rows.
  const legacy = apply(streamed.state, piFinal(4));
  assert.equal(legacy.state.timeline.length, 2);
});

test('older pages and hydrated stubs cannot bring superseded progress back', () => {
  const events = [event(1, 'turn.started', { turnId: 't' }), piProgress(2, 'Answer'), piFinal(3, ['m-1-assistant_progress-1'])];
  const seeded = runtime.createConversationRuntime('c', 'w', 2);
  const tail = apply(seeded, events[2]).state;
  const merged = runtime.prependConversationRuntimeEvents(tail, events.slice(0, 2));
  assert.deepEqual(merged.timeline.map((entry) => entry.category), ['assistant_final']);
  const hydrated = runtime.hydrateConversationRuntimeEvents(merged, events.slice(0, 2));
  assert.deepEqual(hydrated.timeline.map((entry) => entry.category), ['assistant_final']);
});

test('supersedes only removes progress rows of the named blocks in the same turn', () => {
  const narration = event(2, 'message.delta', { provider: 'pi', turnId: 't',
    delta: { type: 'text_delta', contentIndex: 0, delta: 'Checking files' },
    block: { category: 'assistant_progress', id: 'm-0-assistant_progress-0', turnId: 't', phase: 'delta' } });
  const state = apply(empty(), event(1, 'turn.started', { turnId: 't' }), narration, piProgress(3, 'Answer'),
    piFinal(4, ['m-1-assistant_progress-1'])).state;
  assert.deepEqual(state.timeline.map((entry) => [entry.category, entry.subtitle]),
    [['assistant_final', 'Answer'], ['assistant_progress', 'Checking files']]);
});

// claude.rs: text streams as untyped text_delta, then one message.completed per content block.
function claudeCompleted(sequence, part) {
  return event(sequence, 'message.completed', { provider: 'claude-code', turnId: 't',
    message: { id: 'msg_1', type: 'message', role: 'assistant', content: [part] } });
}

test('Claude thinking and tool_use completions never become answer bubbles', () => {
  const state = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'thought.delta', { provider: 'claude-code', role: 'assistant', turnId: 't', delta: { type: 'thinking_delta', thinking: 'Plan the fix' } }),
    claudeCompleted(3, { type: 'thinking', thinking: 'Plan the fix', signature: 's' }),
    event(4, 'message.delta', { provider: 'claude-code', role: 'assistant', turnId: 't', delta: { type: 'text_delta', text: 'Hel' } }),
    event(5, 'message.delta', { provider: 'claude-code', role: 'assistant', turnId: 't', delta: { type: 'text_delta', text: 'lo' } }),
    claudeCompleted(6, { type: 'text', text: 'Hello' }),
    claudeCompleted(7, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } })).state;
  assert.deepEqual(state.timeline.filter((entry) => entry.kind === 'incoming').map((entry) => entry.subtitle), ['Hello']);
  assert.ok(state.timeline.some((entry) => entry.title === '思考中' && entry.subtitle === 'Plan the fix'));
  const mixed = parity.classifyV2ConversationEvent(event(8, 'message.completed', { turnId: 't', message: { role: 'assistant',
    content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'Shown' }] } }), 'w', 't');
  assert.equal(mixed.subtitle, 'Shown');
});

// claude.rs tags every event emitted for a `parent_tool_use_id` frame with the
// spawning Task call's id: inner tools, streamed text, thinking and message
// envelopes all fold under the run instead of reaching the main stream.
function subTool(sequence, id, phase) {
  return event(sequence, `tool.${phase}`, { provider: 'claude-code', turnId: 't', toolCallId: id,
    subagentId: 'toolu_task', toolName: 'Read', result: 'data',
    block: { category: 'tool', id, turnId: 't', phase } });
}
function subDelta(sequence, text) {
  return event(sequence, 'message.delta', { provider: 'claude-code', role: 'assistant', turnId: 't',
    delta: { type: 'text_delta', text }, subagentId: 'toolu_task' });
}
function mainDelta(sequence, text) {
  return event(sequence, 'message.delta', { provider: 'claude-code', role: 'assistant', turnId: 't',
    delta: { type: 'text_delta', text } });
}
function mainCompleted(sequence, text) {
  return event(sequence, 'message.completed', { provider: 'claude-code', turnId: 't',
    message: { id: `msg_${sequence}`, type: 'message', role: 'assistant', content: [{ type: 'text', text }] } });
}

test('subagent activity between narration chunks never splits the assistant stream', () => {
  const state = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    mainDelta(2, 'All in '),
    subTool(3, 'toolu_inner1', 'started'), subDelta(4, 'exploring'), subTool(5, 'toolu_inner1', 'completed'),
    event(6, 'thought.delta', { provider: 'claude-code', turnId: 't', delta: { type: 'thinking_delta', thinking: 'inner plan' }, subagentId: 'toolu_task' }),
    mainDelta(7, 'one bubble.'),
    subTool(8, 'toolu_inner2', 'started'),
    event(9, 'turn.completed', { turnId: 't' })).state;
  const incoming = state.timeline.filter((entry) => entry.kind === 'incoming');
  assert.deepEqual(incoming.map((entry) => entry.subtitle), ['All in one bubble.']);
  // Subagent narration folds into the trace as its own step; tool rows keep
  // their entries but carry the run marker.
  const narration = state.timeline.find((entry) => entry.id === 'v2-subagent-c-toolu_task-text');
  assert.equal(narration.kind, 'system');
  assert.equal(narration.subtitle, 'exploring');
  assert.ok(parity.isStepProgressEntry(narration));
  const thinking = state.timeline.find((entry) => entry.id === 'v2-subagent-c-toolu_task-thought');
  assert.equal(thinking.subtitle, 'inner plan');
  const tools = state.timeline.filter((entry) => entry.subagentId === 'toolu_task' && entry.title === '工具调用');
  assert.equal(tools.length, 2);
});

test('a subagent message envelope cannot become a main-stream bubble', () => {
  const state = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'message.completed', { provider: 'claude-code', turnId: 't', subagentId: 'toolu_task',
      message: { role: 'assistant', content: [{ type: 'text', text: "I'll start by exploring" }] } }),
    mainDelta(3, 'Parent answer'),
    event(4, 'turn.completed', { turnId: 't' })).state;
  assert.deepEqual(state.timeline.filter((entry) => entry.kind === 'incoming').map((entry) => entry.subtitle), ['Parent answer']);
});

test('a completed assistant message supersedes the segments its deltas streamed', () => {
  const text = 'First part. Second part. Done.';
  const state = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    mainDelta(2, 'First part. '),
    event(3, 'tool.started', { turnId: 't', toolCallId: 'x', toolName: 'ls' }),
    mainDelta(4, 'Second part. '),
    event(5, 'tool.completed', { turnId: 't', toolCallId: 'x', result: 'a.txt' }),
    mainDelta(6, 'Done.'),
    mainCompleted(7, text),
    event(8, 'turn.completed', { turnId: 't' })).state;
  const incoming = state.timeline.filter((entry) => entry.kind === 'incoming');
  assert.deepEqual(incoming.map((entry) => entry.subtitle), [text]);
  // Replay through reduceConversationEvents collapses the same stream.
  const replayed = parity.reduceConversationEvents([
    event(1, 'turn.started', { turnId: 't' }), mainDelta(2, 'First part. '),
    event(3, 'tool.started', { turnId: 't', toolCallId: 'x', toolName: 'ls' }),
    mainDelta(4, 'Second part. '), event(5, 'tool.completed', { turnId: 't', toolCallId: 'x', result: 'a' }),
    mainDelta(6, 'Done.'), mainCompleted(7, text), event(8, 'turn.completed', { turnId: 't' })], 'w');
  assert.deepEqual(replayed.timeline.filter((entry) => entry.kind === 'incoming').map((entry) => entry.subtitle), [text]);
});

test('a completed message covers only the segments of its own message', () => {
  const state = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    mainDelta(2, 'Checking files'), mainCompleted(3, 'Checking files'),
    event(4, 'tool.started', { turnId: 't', toolCallId: 'x', toolName: 'grep' }),
    mainDelta(5, 'All '), mainDelta(6, 'done'),
    mainCompleted(7, 'All done'),
    event(8, 'turn.completed', { turnId: 't' })).state;
  assert.deepEqual(state.timeline.filter((entry) => entry.kind === 'incoming').map((entry) => entry.subtitle),
    ['All done', 'Checking files']);
});

test('an interrupted segment whose text the completion lacks stays beside it', () => {
  // Journal gaps or provider quirks can leave a segment the final text does
  // not contain; coverage must keep it rather than silently drop real output.
  const state = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    mainDelta(2, 'Stray note. '),
    event(3, 'tool.started', { turnId: 't', toolCallId: 'x', toolName: 'ls' }),
    mainDelta(4, 'Done.'),
    mainCompleted(5, 'Done.'),
    event(6, 'turn.completed', { turnId: 't' })).state;
  assert.deepEqual(state.timeline.filter((entry) => entry.kind === 'incoming').map((entry) => entry.subtitle),
    ['Done.', 'Stray note. ']);
});

test('fragments paged in below a completed message collapse under it', () => {
  const events = [event(1, 'turn.started', { turnId: 't' }),
    mainDelta(2, 'One '), subTool(3, 'toolu_inner', 'completed'), mainDelta(4, 'two '),
    subDelta(5, 'inner work'), mainDelta(6, 'three'), mainCompleted(7, 'One two three'),
    event(8, 'turn.completed', { turnId: 't' })];
  const full = assertLazyMatchesFullReplay(events);
  assert.deepEqual(full.filter((row) => row.kind === 'incoming').map((row) => row.subtitle), ['One two three']);
});

test('a turn started below a lazy window is adopted without its history rows', () => {
  const started = event(2, 'turn.started', { turnId: 't', effectivePermissions: { sandbox: 'workspace-write' } });
  let state = runtime.createConversationRuntime('c', 'w', 40);
  state = runtime.adoptConversationRuntimeTurn(state, started);
  assert.equal(state.activeTurnId, 't');
  assert.equal(state.status, 'running');
  assert.equal(state.appliedSequence, 40);
  assert.deepEqual(state.timeline, []);
  assert.equal(state.effectiveConfig.sandbox, 'workspace-write');
  state = apply(state, event(41, 'message.delta', { text: 'Hi', turnId: 't' }), event(42, 'turn.completed', { turnId: 't' })).state;
  assert.equal(state.activeTurnId, '');
  assert.equal(state.status, 'completed');
  // A newer turn already tracked by the projection is never replaced.
  const tracked = apply(runtime.createConversationRuntime('c', 'w', 40), event(41, 'turn.started', { turnId: 'u' })).state;
  assert.equal(runtime.adoptConversationRuntimeTurn(tracked, started), tracked);
  assert.equal(runtime.adoptConversationRuntimeTurn(empty(), event(2, 'turn.completed', { turnId: 't' })).activeTurnId, '');
});

test('agent ssh_exec calls collect per execId without touching the timeline', () => {
  const events = [
    event(1, 'ssh.exec.started', { execId: 'a', host: 'web', command: 'uname -a', cwd: '/srv' }),
    event(2, 'ssh.exec.started', { execId: 'b', host: 'db', command: 'ls' }),
    event(3, 'ssh.exec.output', { execId: 'a', stream: 'stdout', data: 'Lin' }),
    event(4, 'ssh.exec.output', { execId: 'b', stream: 'stderr', data: 'denied\n' }),
    event(5, 'ssh.exec.output', { execId: 'a', stream: 'stdout', data: 'ux\n' }),
    event(6, 'ssh.exec.output', { execId: 'a', stream: 'stderr', data: 'warn\n' }),
    event(7, 'ssh.exec.completed', { execId: 'a', host: 'web', exitCode: 0, durationMs: 12, truncated: false, outputTruncated: false, redactions: { credential: 2, privateKey: 1, bankCard: 0, bogus: 4 }, redactedValues: [{ stream: 'stdout', category: 'credential', label: 'credential', text: 's3cr3t' }, { stream: 'tty', text: 'x' }, 'junk'] }),
    event(8, 'ssh.exec.completed', { execId: 'b', host: 'db', exitCode: 255, durationMs: 3, failure: 'authenticationFailed', truncated: false, outputTruncated: true }),
  ];
  const state = apply(empty(), ...events).state;
  assert.equal(state.timeline.length, 0);
  assert.deepEqual(state.sshExecs.map(run => [run.id, run.host, run.status]), [['a', 'web', 'completed'], ['b', 'db', 'failed']]);
  const [a, b] = state.sshExecs;
  assert.equal(a.command, 'uname -a');
  assert.equal(a.cwd, '/srv');
  assert.deepEqual(a.output, [{ stream: 'stdout', data: 'Linux\n' }, { stream: 'stderr', data: 'warn\n' }]);
  assert.equal(a.exitCode, 0);
  assert.equal(b.failure, 'authenticationFailed');
  assert.equal(b.outputTruncated, true);
  assert.deepEqual(a.redactions, { privateKey: 1, credential: 2 });
  assert.deepEqual(a.redactedValues, [{ stream: 'stdout', category: 'credential', label: 'credential', text: 's3cr3t' }]);
  assert.equal('redactedValues' in b, false);
  assert.equal('redactions' in b, false);

  // Paging the start in below a window that only saw later frames.
  let paged = apply(runtime.createConversationRuntime('c', 'w', 4), ...events.slice(4)).state;
  assert.equal(paged.sshExecs.find(run => run.id === 'a').command, '');
  paged = runtime.prependConversationRuntimeEvents(paged, events.slice(0, 4));
  const merged = paged.sshExecs.find(run => run.id === 'a');
  assert.equal(merged.command, 'uname -a');
  assert.deepEqual(merged.output, a.output);
  assert.deepEqual(paged.sshExecs.map(run => run.id), ['a', 'b']);
});

test('agent file transfers ride ssh.exec runs with their paths, size and hashes', () => {
  const hash = 'ab'.repeat(32);
  const events = [
    event(1, 'ssh.exec.started', { execId: 'u', host: 'web', command: 'upload app → web:/opt/app', transfer: { direction: 'upload', localPath: '/w/app', remotePath: '/opt/app' } }),
    event(2, 'ssh.exec.started', { execId: 'd', host: 'web', command: 'download web:/x → x', transfer: { direction: 'download', localPath: '/w/x', remotePath: '/x' } }),
    event(3, 'ssh.exec.output', { execId: 'd', stream: 'stderr', data: '/x does not exist\n' }),
    event(4, 'ssh.exec.completed', { execId: 'u', host: 'web', durationMs: 900, truncated: false, outputTruncated: false, transfer: { direction: 'upload', localPath: '/w/app', remotePath: '/opt/app', sizeBytes: 24398200, sha256: hash, remoteSha256: hash, verified: 'sha256', replaced: true } }),
    event(5, 'ssh.exec.completed', { execId: 'd', host: 'web', durationMs: 5, failure: 'other', transfer: { direction: 'download', localPath: '/w/x', remotePath: '/x' } }),
    event(6, 'ssh.exec.started', { execId: 'e', host: 'web', command: 'ls', transfer: { direction: 'sideways' } }),
  ];
  const state = apply(empty(), ...events).state;
  const [upload, download, exec] = state.sshExecs;
  assert.deepEqual(upload.transfer, { direction: 'upload', localPath: '/w/app', remotePath: '/opt/app', sizeBytes: 24398200, sha256: hash, remoteSha256: hash, replaced: true });
  assert.equal(upload.status, 'completed');
  assert.equal(upload.exitCode, undefined);
  assert.equal(download.status, 'failed');
  assert.deepEqual(download.transfer, { direction: 'download', localPath: '/w/x', remotePath: '/x' });
  assert.equal('transfer' in exec, false, 'an unknown direction is no transfer');

  // The completion alone (start paged out) still has the paths; paging the
  // start in keeps the completion's size and hashes.
  let paged = apply(runtime.createConversationRuntime('c', 'w', 3), ...events.slice(3, 4)).state;
  assert.equal(paged.sshExecs[0].transfer.sizeBytes, 24398200);
  paged = runtime.prependConversationRuntimeEvents(paged, events.slice(0, 1));
  assert.deepEqual(paged.sshExecs[0].transfer, upload.transfer);
  assert.equal(paged.sshExecs[0].command, 'upload app → web:/opt/app');
});

test('an agent login request attaches to the call that asked for it', () => {
  const ssh = require(path.join(__dirname, '../../dist/unit/lib/ssh.js'));
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const requested = apply(empty(),
    event(1, 'ssh.exec.started', { execId: 'a', host: 'pw', command: 'ls' }),
    event(2, 'ssh.exec.started', { execId: 'b', host: 'pw', command: 'df' }),
    event(3, 'ssh.login.requested', { requestId: 'sshl_1', host: 'pw', execId: 'a', expiresAt }),
  ).state;
  const [a, b] = requested.sshExecs;
  assert.deepEqual(a.login, { requestId: 'sshl_1', status: 'pending', expiresAt });
  assert.equal(b.login, undefined);
  assert.equal(ssh.isSshLoginPending(a.login), true);
  assert.equal(ssh.isSshLoginPending(a.login, Date.parse(expiresAt) + 1), false, 'expired');
  const resolved = apply(requested, event(4, 'ssh.login.resolved', { requestId: 'sshl_1', host: 'pw', outcome: 'connected', remembered: true })).state;
  assert.deepEqual(resolved.sshExecs[0].login, { requestId: 'sshl_1', status: 'connected', expiresAt, remembered: true });
  assert.equal(ssh.isSshLoginPending(resolved.sshExecs[0].login), false);
  const odd = apply(requested, event(4, 'ssh.login.resolved', { requestId: 'sshl_1', outcome: 'weird' })).state;
  assert.equal(odd.sshExecs[0].login.status, 'cancelled');
});

test('ssh_exec runs are capped and cancellation is its own status', () => {
  const events = [];
  for (let index = 1; index <= 60; index += 1) {
    events.push(event(index, 'ssh.exec.started', { execId: `x${index}`, host: 'h', command: 'true' }));
  }
  events.push(event(61, 'ssh.exec.completed', { execId: 'x60', host: 'h', durationMs: 1, failure: 'cancelled' }));
  const state = apply(empty(), ...events).state;
  assert.equal(state.sshExecs.length, 50);
  assert.equal(state.sshExecs[0].id, 'x11');
  assert.equal(state.sshExecs.at(-1).status, 'cancelled');
});

test('desktop browser grants and actions collect without touching the timeline', () => {
  const action = (sequence, actionId, extra = {}) => event(sequence, 'desktop.browser.action', {
    actionId, tool: 'browser_snapshot', ok: true, summary: 'snapshot', deviceId: 'dev_desk', deviceName: 'Desk', ...extra,
  });
  const state = apply(empty(),
    event(1, 'desktop.browser.grant', { status: 'granted', deviceId: 'dev_desk', deviceName: 'Desk' }),
    action(2, 'a', { url: 'http://localhost:5173/', shotId: 'shot_1' }),
    action(3, 'a'),
    action(4, 'b', { ok: false, error: { code: 'NO_TAB', message: 'x' } }),
  ).state;
  assert.equal(state.timeline.length, 0);
  assert.equal(state.desktopBrowser.granted, true);
  assert.equal(state.desktopBrowser.deviceName, 'Desk');
  assert.deepEqual(state.desktopBrowser.actions.map(item => [item.actionId, item.ok, item.shotId]), [['a', true, 'shot_1'], ['b', false, undefined]]);
  // A failed call for want of a tab means none is open.
  assert.equal(state.desktopBrowser.tabOpen, false);
  const opened = apply(state, action(5, 'c', { tool: 'browser_open', url: 'http://localhost:5173/' })).state;
  assert.equal(opened.desktopBrowser.tabOpen, true);
  assert.equal(apply(opened, action(6, 'd', { tool: 'browser_close' })).state.desktopBrowser.tabOpen, false);
  const revoked = apply(opened, event(6, 'desktop.browser.grant', { status: 'revoked', reason: 'user' })).state;
  assert.equal(revoked.desktopBrowser.granted, false);
  assert.equal(revoked.desktopBrowser.tabOpen, false);
  assert.equal(revoked.desktopBrowser.actions.length, 3);
  const many = apply(empty(), ...Array.from({ length: runtime.DESKTOP_BROWSER_ACTION_LIMIT + 5 }, (_, i) => action(i + 1, `x${i}`))).state;
  assert.equal(many.desktopBrowser.actions.length, runtime.DESKTOP_BROWSER_ACTION_LIMIT);
  assert.equal(many.desktopBrowser.actions[0].actionId, 'x5');
});

test('desktop browser tab lifetimes: closed events end them and only a fresh start sets tabSince', () => {
  const action = (sequence, actionId, extra = {}) => event(sequence, 'desktop.browser.action', {
    actionId, tool: 'browser_snapshot', ok: true, summary: 's', deviceId: 'dev_desk', deviceName: 'Desk', ...extra,
  });
  const open = (sequence, actionId) => action(sequence, actionId, { tool: 'browser_open' });
  const opened = apply(empty(), open(1, 'a')).state;
  assert.equal(opened.desktopBrowser.tabOpen, true);
  assert.equal(opened.desktopBrowser.tabSince, 'a');
  // Repeating open, acting, and failing keep the lifetime.
  const same = apply(opened, open(2, 'b'), action(3, 'c'), action(4, 'd', { ok: false, error: { code: 'REF_NOT_FOUND', message: 'x' } })).state;
  assert.equal(same.desktopBrowser.tabSince, 'a');
  const closed = apply(same, event(5, 'desktop.browser.tab', { status: 'closed', reason: 'idle' })).state;
  assert.equal(closed.desktopBrowser.tabOpen, false);
  assert.equal(closed.desktopBrowser.tabSince, undefined);
  assert.equal(closed.desktopBrowser.granted, true);
  // Acting after a closed event starts a new lifetime; so does open.
  assert.equal(apply(closed, action(6, 'e')).state.desktopBrowser.tabSince, 'e');
  assert.equal(apply(closed, open(6, 'f')).state.desktopBrowser.tabSince, 'f');
  // A failed action never starts one, and an unknown state is not a start.
  assert.equal(apply(closed, action(6, 'g', { ok: false, error: { code: 'REF_NOT_FOUND', message: 'x' } })).state.desktopBrowser.tabSince, undefined);
  assert.equal(apply(empty(), action(1, 'h')).state.desktopBrowser.tabSince, undefined);
  assert.equal(apply(closed, event(6, 'desktop.browser.tab', { status: 'closed', reason: 'crash' })).state.desktopBrowser.tabOpen, false);
  // Unknown statuses are ignored; closing and revoking clear the lifetime.
  assert.equal(apply(opened, event(2, 'desktop.browser.tab', { status: 'weird' })).state.desktopBrowser.tabSince, 'a');
  assert.equal(apply(opened, action(2, 'x', { tool: 'browser_close' })).state.desktopBrowser.tabSince, undefined);
  assert.equal(apply(opened, event(2, 'desktop.browser.grant', { status: 'revoked' })).state.desktopBrowser.tabSince, undefined);
  assert.equal(apply(opened, event(2, 'desktop.browser.grant', { status: 'granted', deviceName: 'Desk' })).state.desktopBrowser.tabSince, 'a');
});

test('computer use sessions and actions collect without touching the timeline', () => {
  const action = (sequence, actionId, extra = {}) => event(sequence, 'desktop.computer.action', {
    actionId, tool: 'computer_act', ok: true, summary: 'click e3', deviceId: 'dev_mac', deviceName: 'Mac', ...extra,
  });
  const asking = apply(empty(), event(1, 'desktop.computer.grant', { status: 'requested', deviceId: 'host', deviceName: 'Mac' })).state;
  assert.equal(asking.desktopComputer.awaitingHost, true);
  assert.equal(asking.desktopComputer.deviceName, 'Mac');
  const started = apply(asking,
    event(2, 'desktop.computer.grant', { status: 'granted', deviceId: 'host', deviceName: 'Mac' }),
    event(3, 'desktop.computer.session', { status: 'started', deviceId: 'dev_mac', deviceName: 'Mac' }),
    action(4, 'a', { app: 'TextEdit', path: 'background', shotId: 'shot_1' }),
    action(4, 'a'),
  ).state;
  assert.equal(started.timeline.length, 0);
  assert.equal(started.desktopComputer.active, true);
  assert.equal(started.desktopComputer.awaitingHost, false);
  assert.equal(started.desktopComputer.deviceName, 'Mac');
  assert.deepEqual(started.desktopComputer.actions.map(item => [item.actionId, item.path, item.shotId]), [['a', 'background', 'shot_1']]);
  const ended = apply(started, event(5, 'desktop.computer.session', { status: 'ended', reason: 'done' })).state;
  assert.equal(ended.desktopComputer.active, false);
  assert.equal(ended.desktopComputer.actions.length, 1);
});

test('camera sessions project without touching the timeline', () => {
  const started = (sequence, sessionId) => event(sequence, 'desktop.camera.session', {
    status: 'started', sessionId, deviceId: 'cam-desk', deviceName: 'Desk camera',
    capture: { mode: 'fixed', fps: 2, sensitivity: 50 }, maxSeconds: 600, maxFrames: 600, directory: '/tmp/todex/file/x',
  });
  const ended = (sequence, sessionId, extra = {}) => event(sequence, 'desktop.camera.session', {
    status: 'ended', sessionId, reason: 'agent', frames: 12, durationMs: 9000, directory: '/tmp/todex/file/x', ...extra,
  });
  const recording = apply(empty(), event(1, 'desktop.camera.grant', { status: 'granted', scope: 'once' }), started(2, 'cam_a')).state;
  assert.equal(recording.timeline.length, 0);
  assert.equal(recording.desktopCamera.active, true);
  assert.equal(recording.desktopCamera.sessionId, 'cam_a');
  assert.equal(recording.desktopCamera.deviceName, 'Desk camera');
  assert.deepEqual(recording.desktopCamera.capture, { mode: 'fixed', fps: 2, sensitivity: 50 });
  const stopped = apply(recording, ended(3, 'cam_a')).state;
  assert.equal(stopped.desktopCamera.active, false);
  assert.deepEqual(
    { ...stopped.desktopCamera.lastEnded, time: undefined },
    { sessionId: 'cam_a', reason: 'agent', frames: 12, durationMs: 9000, time: undefined },
  );
  // A late end of an older session leaves a newer recording alone.
  const newer = apply(stopped, started(4, 'cam_b'), ended(5, 'cam_a', { reason: 'turn_ended' })).state;
  assert.equal(newer.desktopCamera.active, true);
  assert.equal(newer.desktopCamera.sessionId, 'cam_b');
  // Events without a session id are ignored.
  assert.equal(apply(empty(), event(1, 'desktop.camera.session', { status: 'started' })).state.desktopCamera.active, false);
});

test('capping keeps the newest rows and raises the floor below every kept row', () => {
  const events = [event(1, 'turn.started', { turnId: 't' }),
    event(2, 'message.delta', { text: 'First', turnId: 't' }),
    event(3, 'message.delta', { text: ' part. ', turnId: 't' }),
    event(4, 'tool.started', { turnId: 't', toolCallId: 'x', toolName: 'ls' }),
    event(5, 'tool.completed', { turnId: 't', toolCallId: 'x', result: 'a.txt' }),
    event(6, 'message.delta', { text: 'Second', turnId: 't' }),
    event(7, 'message.delta', { text: ' part.', turnId: 't' }),
    event(8, 'tool.started', { turnId: 't', toolCallId: 'y', toolName: 'cat' }),
    event(9, 'message.delta', { text: 'Third.', turnId: 't' }),
    event(10, 'tool.completed', { turnId: 't', toolCallId: 'y', result: 'body' }),
    event(11, 'message.delta', { text: 'Done.', turnId: 't' }),
    event(12, 'turn.completed', { turnId: 't' })];
  const full = apply(empty(), ...events).state;
  const unchanged = runtime.capConversationRuntimeTimeline(full, full.timeline.length, 0);
  assert.equal(unchanged.state, full);
  assert.equal(unchanged.floor, 0);
  for (let limit = 1; limit < full.timeline.length; limit++) {
    const capped = runtime.capConversationRuntimeTimeline(full, limit, 0);
    assert.deepEqual(capped.state.timeline, full.timeline.slice(0, limit), `limit ${limit}`);
    assert.ok(capped.floor > 0);
    assert.ok(capped.state.timeline.every(row => (row.firstSequence ?? row.sequence) > capped.floor), `limit ${limit}`);
    assert.equal(capped.state.floorAssistantSegment, null);
    // A floor already above the kept rows' start never moves down.
    assert.equal(runtime.capConversationRuntimeTimeline(full, limit, 11).floor, 11);
    // History at or below the floor pages back in: no kept row merges twice
    // and every dropped row returns.
    let paged = capped.state;
    for (let top = capped.floor; top > 0; top -= 2) {
      paged = runtime.prependConversationRuntimeEvents(paged, events.filter(item => item.sequence <= top && item.sequence > top - 2));
    }
    for (const row of capped.state.timeline) assert.deepEqual(paged.timeline.find(item => item.id === row.id), row, `limit ${limit}`);
    assert.deepEqual(paged.timeline.map(row => row.id).sort(), full.timeline.map(row => row.id).sort(), `limit ${limit}`);
  }
  // Cutting between rows whose events do not interleave rebuilds the full projection.
  const clean = runtime.capConversationRuntimeTimeline(full, 3, 0);
  assert.equal(clean.floor, 7);
  assert.deepEqual(rows(lazyProjectionFrom(clean.state, events, clean.floor, 3)), rows(full));
});
function lazyProjectionFrom(state, events, floor, pageSize) {
  for (let top = floor; top > 0; top -= pageSize) {
    state = runtime.prependConversationRuntimeEvents(state, events.filter(item => item.sequence <= top && item.sequence > top - pageSize));
  }
  return state;
}

test('background tasks keep the turn open until the model resumes or the turn ends', () => {
  const pending = (sequence, taskIds) => event(sequence, 'provider.event',
    { provider: 'claude-code', providerMethod: 'background_tasks_pending', metadata: { taskIds } });
  const notified = (sequence, taskId) => event(sequence, 'provider.event',
    { provider: 'claude-code', providerMethod: 'task_notification', metadata: { taskId } });
  const waiting = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'message.delta', { text: 'CI is running.', turnId: 't' }), pending(3, ['a', 'b'])).state;
  assert.deepEqual(waiting.backgroundTasks, [{ taskId: 'a' }, { taskId: 'b' }]);
  assert.equal(waiting.activeTurnId, 't');

  // Each notification removes only its own task; usage frames are not model activity.
  const partly = apply(waiting, event(4, 'usage.updated', { turnId: 't' }), notified(5, 'a')).state;
  assert.deepEqual(partly.backgroundTasks, [{ taskId: 'b' }]);

  // A follow-up turn of the model ends the wait; a later result re-announces it.
  const resumed = apply(partly, event(6, 'message.delta', { text: 'CI passed.', turnId: 't' })).state;
  assert.deepEqual(resumed.backgroundTasks, []);
  assert.deepEqual(apply(resumed, pending(7, ['b'])).state.backgroundTasks, [{ taskId: 'b' }]);

  // A completed turn keeps waiting: the provider reports back in a turn of its own.
  const done = apply(waiting, event(4, 'turn.completed', { turnId: 't' })).state;
  assert.deepEqual(done.backgroundTasks, [{ taskId: 'a' }, { taskId: 'b' }]);
  assert.equal(done.activeTurnId, '');
  assert.deepEqual(apply(done, event(5, 'turn.started', { turnId: 'u', trigger: 'provider' })).state.backgroundTasks, []);
  assert.deepEqual(apply(done, event(5, 'turn.started', { turnId: 'u' })).state.backgroundTasks, []);
  // Work lost with its process ends the wait, in or outside a turn.
  const lost = event(5, 'provider.event', { provider: 'claude-code', providerMethod: 'background_tasks_ended',
    metadata: { taskIds: [], reason: 'daemon_restarted' } });
  assert.deepEqual(apply(done, lost).state.backgroundTasks, []);
  // Any other ending drops the tasks with the turn.
  assert.deepEqual(apply(waiting, event(4, 'turn.failed', { turnId: 't' })).state.backgroundTasks, []);

  // One of two tasks finishes: the provider's follow-up turn re-announces the
  // other before it completes, so the conversation keeps waiting on it.
  const followUp = apply(done, notified(5, 'a'),
    event(6, 'turn.started', { turnId: 'u', trigger: 'provider', triggerDetail: { kind: 'background_task', taskIds: ['a'] } }),
    event(7, 'message.delta', { text: 'a passed.', turnId: 'u' }), pending(8, ['b']),
    event(9, 'turn.completed', { turnId: 'u' })).state;
  assert.deepEqual(followUp.backgroundTasks, [{ taskId: 'b' }]);
  assert.equal(followUp.activeTurnId, '');
});

test('background tasks older than the provider hold are no longer awaited', () => {
  const now = Date.parse('2026-10-19T12:00:00Z');
  const tasks = [{ taskId: 'old', startedAt: '2026-10-19T04:00:00Z' }, { taskId: 'new', startedAt: '2026-10-19T11:00:00Z' }, { taskId: 'undated' }];
  assert.deepEqual(runtime.awaitedBackgroundTasks(tasks, now).map(task => task.taskId), ['new', 'undated']);
});

test('background task details come from the pending snapshot and progress frames', () => {
  const pending = event(1, 'provider.event', {
    provider: 'claude-code', providerMethod: 'background_tasks_pending',
    metadata: {
      taskIds: ['sh'],
      tasks: [{ taskId: 'sh', description: 'Watch CI', taskType: 'local_bash', toolUseId: 'toolu_1', startedAt: '2026-10-09T00:00:00Z', extra: 1 }, { description: 'no id' }],
    },
  });
  const waiting = apply(empty(), event(0, 'turn.started', { turnId: 't' }), pending).state;
  assert.deepEqual(waiting.backgroundTasks, [{ taskId: 'sh', description: 'Watch CI', taskType: 'local_bash', toolUseId: 'toolu_1', startedAt: '2026-10-09T00:00:00Z' }]);

  const progressed = apply(waiting, event(2, 'provider.event', {
    provider: 'claude-code', providerMethod: 'task_progress', metadata: { taskId: 'sh', description: 'CI build step 3' },
  })).state;
  assert.equal(progressed.backgroundTasks[0].description, 'CI build step 3');
  assert.equal(progressed.backgroundTasks[0].toolUseId, 'toolu_1');
});

test('a tool row keeps the time of its first event while later updates advance at', () => {
  const at = (seconds) => `2026-09-06T00:00:${String(seconds).padStart(2, '0')}.000Z`;
  const tool = (sequence, seconds, phase, extra = {}) => event(sequence, `tool.${phase === 'started' ? 'started' : phase === 'delta' ? 'updated' : 'completed'}`,
    { turnId: 't', toolCallId: 'call-1', toolName: 'bash', block: { id: 'call-1', category: 'tool', phase, turnId: 't' }, ...extra },
    { time: at(seconds) });
  const events = [event(1, 'turn.started', { turnId: 't' }, { time: at(0) }),
    tool(2, 5, 'started'), tool(3, 7, 'delta', { partialResult: 'a' }), tool(4, 40, 'completed', { result: 'done' })];
  const live = apply(empty(), ...events).state.timeline.find(entry => entry.category === 'tool');
  assert.deepEqual([live.firstAt, live.at], [Date.parse(at(5)), Date.parse(at(40))]);

  // Paging older history in after the newest events keeps the start time.
  const paged = lazyProjection(events, 3, 1).timeline.find(entry => entry.category === 'tool');
  assert.equal(paged.firstAt, Date.parse(at(5)));

  // Hydrating a range that starts after the first event keeps the start time.
  const stubbed = apply(empty(), events[0], tool(2, 5, 'started', { detailStub: true }),
    tool(3, 7, 'delta', { detailStub: true })).state;
  const hydrated = runtime.hydrateConversationRuntimeEvents(stubbed, [events[2]])
    .timeline.find(entry => entry.category === 'tool');
  assert.equal(hydrated.detailStub, undefined);
  assert.equal(hydrated.firstAt, Date.parse(at(5)));
});

test('plan.updated keeps the latest plan of the current turn out of the timeline', () => {
  let update = apply(empty(), event(1, 'turn.started', { turnId: 't1' }),
    event(2, 'plan.updated', { provider: 'codex', turnId: 't1', explanation: ' Fix it ', steps: [
      { text: 'Read', status: 'completed' }, { text: 'Patch', status: 'in_progress' }, { text: '', status: 'pending' }, { text: 'Test', status: 'weird' }] }));
  assert.deepEqual(update.state.plan, { turnId: 't1', explanation: 'Fix it', updatedAt: '2026-09-06T00:00:00.000Z', steps: [
    { text: 'Read', status: 'completed' }, { text: 'Patch', status: 'in_progress' }, { text: 'Test', status: 'pending' }] });
  assert.equal(update.state.timeline.length, 0);
  update = apply(update.state, event(3, 'plan.updated', { provider: 'claude-code', turnId: 't1', steps: [{ text: 'Read', status: 'completed' }] }));
  assert.deepEqual(update.state.plan.steps, [{ text: 'Read', status: 'completed' }]);
  assert.equal(update.state.plan.explanation, undefined);
  // The plan outlives its turn until another turn starts.
  update = apply(update.state, event(4, 'turn.completed', { turnId: 't1' }));
  assert.equal(update.state.plan.turnId, 't1');
  update = apply(update.state, event(5, 'turn.started', { turnId: 't2' }));
  assert.equal(update.state.plan, null);
  update = apply(update.state, event(6, 'plan.updated', { turnId: 't2', steps: [] }));
  assert.equal(update.state.plan, null);
});

test('Pi tasks still open carry into the next turn through its re-reported plan', () => {
  const steps = [{ text: 'Start the server', status: 'in_progress' }, { text: 'Run the matrix', status: 'pending' }];
  let update = apply(empty(), event(1, 'turn.started', { turnId: 't1' }),
    event(2, 'plan.updated', { provider: 'pi', turnId: 't1', steps, plan: [] }),
    event(3, 'turn.completed', { turnId: 't1' }),
    event(4, 'turn.started', { turnId: 't2' }),
    event(5, 'plan.updated', { provider: 'pi', turnId: 't2', steps, plan: [] }));
  assert.equal(update.state.plan.turnId, 't2');
  assert.deepEqual(update.state.plan.steps, steps);
  // A finished list is not re-reported, so the next turn shows none.
  update = apply(update.state, event(6, 'turn.completed', { turnId: 't2' }), event(7, 'turn.started', { turnId: 't3' }));
  assert.equal(update.state.plan, null);
});

test('plan.updated from older backends reads the raw Codex and ACP plan', () => {
  let state = apply(empty(), event(1, 'turn.started', { turnId: 't' }),
    event(2, 'plan.updated', { provider: 'codex', plan: [{ step: 'One', status: 'inProgress' }, { step: 'Two', status: 'pending' }] })).state;
  assert.deepEqual(state.plan.steps, [{ text: 'One', status: 'in_progress' }, { text: 'Two', status: 'pending' }]);
  assert.equal(state.plan.turnId, 't');
  state = apply(state, event(3, 'plan.updated', { provider: 'opencode', plan: { sessionUpdate: 'plan', entries: [{ content: 'Scan', status: 'completed', priority: 'high' }] } })).state;
  assert.deepEqual(state.plan.steps, [{ text: 'Scan', status: 'completed' }]);
});

test('goal.updated sets and clears the conversation goal', () => {
  let update = apply(empty(), event(1, 'goal.updated', { provider: 'codex', goal: { objective: 'ship it', status: 'active', tokensUsed: 12, timeUsedSeconds: 3, tokenBudget: null } }));
  assert.deepEqual(update.state.goal, { objective: 'ship it', status: 'active', tokensUsed: 12, timeUsedSeconds: 3, tokenBudget: null, updatedAt: '2026-09-06T00:00:00.000Z' });
  update = apply(update.state, event(2, 'goal.updated', { provider: 'codex', goal: { objective: 'ship it', status: 'paused' } }));
  assert.equal(update.state.goal.status, 'paused');
  update = apply(update.state, event(3, 'goal.updated', { provider: 'codex', goal: null }));
  assert.equal(update.state.goal, null);
});

test('a subscribe result\'s control state parses, and an older daemon\'s reads as none', () => {
  assert.deepEqual(runtime.parseSubscribeControlState({
    pendingPermissions: [{ permissionId: 'p1', sequence: 80, scope: 'session', answerable: true }, { permissionId: 'p2', answerable: false }, { sequence: 3 }],
    goalSequence: 90,
  }), {
    pendingPermissions: [{ permissionId: 'p1', sequence: 80, scope: 'session', answerable: true }, { permissionId: 'p2', answerable: false }],
    goalSequence: 90,
  });
  assert.deepEqual(runtime.parseSubscribeControlState({ pendingPermissions: [] }), { pendingPermissions: [] });
  assert.equal(runtime.parseSubscribeControlState({ subscribed: true }), null);
});

test('permissions and the goal below a lazily loaded window are adopted, and nothing else', () => {
  // The window starts at 150, inside a running turn.
  let state = runtime.createConversationRuntime('c', 'w', 150);
  state = apply(state, event(151, 'turn.started', { turnId: 't2' }), event(152, 'message.delta', { text: 'working', turnId: 't2' })).state;
  assert.equal(state.status, 'running');
  const call = event(80, 'permission.requested', { permissionId: 'p-call', turnId: 't1', lifetime: 'call', options: [] });
  const goal = event(90, 'goal.updated', { goal: { objective: 'ship it', status: 'active' } });
  const unrelated = event(85, 'message.delta', { text: 'old', turnId: 't1' });
  const adopted = runtime.adoptConversationRuntimeControlEvents(state, [call, goal, unrelated]);
  assert.deepEqual(adopted.pendingPermissions.map(item => item.id), ['p-call']);
  assert.equal(adopted.pendingPermissions[0].payload.lifetime, 'call');
  assert.equal(adopted.goal.objective, 'ship it');
  assert.equal(adopted.timeline.length, state.timeline.length, 'no rows from below the window');
  assert.equal(adopted.appliedSequence, state.appliedSequence);
  // An earlier turn's call does not hold up the running one.
  assert.equal(adopted.status, 'running');
  // Adopted again: nothing changes, the same object comes back.
  assert.equal(runtime.adoptConversationRuntimeControlEvents(adopted, [call, goal]), adopted);
  // A request for the running turn puts it back to waiting.
  const current = event(120, 'permission.requested', { permissionId: 'p-now', turnId: 't2', options: [] });
  assert.equal(runtime.adoptConversationRuntimeControlEvents(state, [current]).status, 'waitingPermission');
  // The answer arrives live and removes the adopted dialog.
  const answered = apply(adopted, event(153, 'permission.resolved', { permissionId: 'p-call' })).state;
  assert.deepEqual(answered.pendingPermissions, []);
});

test('a goal the window already holds wins, and a stopped runtime\'s dialog is not adopted', () => {
  let state = runtime.createConversationRuntime('c', 'w', 150);
  state = apply(state, event(151, 'goal.updated', { goal: { objective: 'newer', status: 'paused' } })).state;
  const older = event(90, 'goal.updated', { goal: { objective: 'older', status: 'active' } });
  assert.equal(runtime.adoptConversationRuntimeControlEvents(state, [older]), state);
  const retired = { ...runtime.createConversationRuntime('c', 'w', 150), retiredRuntimeIds: ['r-old'] };
  const dialog = event(70, 'permission.requested', { permissionId: 'p-old', runtimeId: 'r-old', scope: 'session', options: [] });
  assert.equal(runtime.adoptConversationRuntimeControlEvents(retired, [dialog]), retired);
});
