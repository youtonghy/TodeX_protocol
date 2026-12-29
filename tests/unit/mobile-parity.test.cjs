const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const compiledDir = path.join(__dirname, '..', '..', 'dist', 'unit');
const parity = require(path.join(compiledDir, 'lib', 'mobileParity.js'));
const runtime = require(path.join(compiledDir, 'lib', 'conversationRuntime.js'));
const todex = require(path.join(compiledDir, 'lib', 'todex.js'));
const v2 = require(path.join(compiledDir, 'lib', 'v2.js'));

function event(overrides = {}) {
  return {
    schemaVersion: 2,
    eventId: 'evt-1',
    conversationId: 'conversation-1',
    sequence: 1,
    time: '2026-01-01T00:00:00.000Z',
    type: 'message.delta',
    payload: {},
    ...overrides,
  };
}

test('normalizes backend profiles and legacy field aliases', () => {
  const profile = parity.normalizeBackendConnectionProfile({
    id: ' profile-1 ',
    display_name: 'Team backend',
    server_url: 'ws://localhost:7345/',
    auth_token: 'secret',
    tenant_id: 'team',
    encryption_protocol: 'ML-KEM-768',
    encryption_public_key: 'pk',
    created_at: '1700000000000',
    updated_at: 1700000000100,
  }, { now: 42 });

  assert.deepEqual(profile, {
    id: 'profile-1',
    name: 'Team backend',
    serverUrl: 'http://127.0.0.1:7345',
    authToken: 'secret',
    deviceSecret: '',
    tenantId: 'team',
    encryptionProtocol: 'ml-kem-768',
    encryptionPublicKey: 'pk',
    transportVerified: false,
    createdAt: 1700000000000,
    updatedAt: 1700000000100,
  });
  assert.equal(parity.normalizeBackendConnectionProfile({ id: 'missing-url' }, { now: 42 }), null);
  // Only a literal `true` marks the pin as verified by device pairing.
  for (const [raw, expected] of [[{ transportVerified: true }, true], [{ transport_verified: true }, true], [{ transportVerified: 'true' }, false], [{ transportVerified: 1 }, false]]) {
    assert.equal(parity.normalizeBackendConnectionProfile({ id: 'v', serverUrl: 'http://10.0.0.5:7345', ...raw }).transportVerified, expected);
  }
  const settings = () => ({
    serverUrl: 'http://10.0.0.5:7345', deviceSecret: 'seed', tenantId: 'local', encryptionProtocol: 'x25519',
    encryptionPublicKey: 'pk', transportVerified: false, defaultWorkspacePath: '', defaultModel: '', approvalPolicy: '', sandboxMode: '',
  });
  const verified = parity.profileFromSettings({ ...settings(), transportVerified: true });
  assert.equal(verified.transportVerified, true);
  assert.equal(parity.settingsFromProfile(verified, settings()).transportVerified, true);
  assert.equal(parity.settingsFromProfile({ ...verified, transportVerified: undefined }, { ...settings(), transportVerified: true }).transportVerified, false);
  assert.equal(
    parity.normalizeBackendConnectionProfile({ id: 'ipv6', serverUrl: 'http://[::1]:7345' }, { now: 42 }).serverUrl,
    'http://127.0.0.1:7345',
  );
  assert.equal(parity.normalizeBackendConnectionProfiles({ profiles: [profile, profile] }).length, 1);
  assert.equal(todex.normalizeBackendConnectionProfile({ id: 'barrel', serverUrl: 'localhost:7345' }, { now: 42 }).id, 'barrel');
});

test('normalizes conversation records and manifests into the shared shape', () => {
  const record = parity.normalizeConversationRecord({
    id: 'c1',
    workspace_id: 'workspace-1',
    provider: 'pi',
    reasoning_effort: 'extra-high',
    status: 'running',
    last_sequence: '7',
    updated_at: '2026-01-02T00:00:00Z',
  }, { now: 100 });

  assert.equal(record.id, 'c1');
  assert.equal(record.workspaceId, 'workspace-1');
  assert.equal(record.title, 'Pi');
  assert.equal(record.reasoningEffort, 'xhigh');
  assert.equal(record.v2ConversationId, 'c1');
  assert.equal(record.lastSequence, 7);
  assert.equal(record.sessionId, 'v2_c1');
  assert.equal(record.updatedAt, Date.parse('2026-01-02T00:00:00Z'));

  const manifest = parity.conversationFromManifest({
    schemaVersion: 2,
    id: 'm1',
    provider: 'claude-code',
    ownerId: 'owner',
    workspace: '/workspace/project',
    status: 'idle',
    lastSequence: 3,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T01:00:00Z',
  }, 'workspace-1');
  assert.equal(manifest.title, 'Claude Code');
  assert.equal(manifest.v2ConversationId, 'm1');
  assert.equal(manifest.sessionId, 'v2_m1');
  assert.equal(manifest.workspaceId, 'workspace-1');
  assert.equal('legacyPlaintext' in manifest, false);

  const legacy = parity.conversationFromManifest({
    schemaVersion: 2, id: 'm2', provider: 'codex', ownerId: 'owner', workspace: '/w', status: 'idle',
    lastSequence: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', legacyPlaintext: true,
  }, 'workspace-1');
  assert.equal(legacy.legacyPlaintext, true);
});

test('extracts token usage from protocol and provider completion events', () => {
  const normalizedEvent = event({
    type: 'usage.updated',
    payload: {
      provider: 'codex',
      contextWindow: 200000,
      usage: {
        cumulative: { total: 300, input: 180, output: 80, cacheRead: 40, cacheWrite: 0 },
        last: { total: 90, input: 50, output: 30, cacheRead: 10, cacheWrite: 0 },
      },
    },
  });
  assert.deepEqual(parity.contextUsageFromV2Event(normalizedEvent, 42), {
    usedTokens: 90,
    contextWindow: 200000,
    inputTokens: 50,
    outputTokens: 30,
    cachedInputTokens: 10,
    cacheWriteTokens: 0,
    updatedAt: Date.parse(normalizedEvent.time),
  });

  const tokenEvent = event({
    type: 'provider.event',
    payload: {
      providerMethod: 'thread/tokenUsage/updated',
      metadata: {
        tokenUsage: {
          modelContextWindow: 128000,
          last: {
            totalTokens: 120,
            inputTokens: 80,
            outputTokens: 30,
            cachedInputTokens: 5,
            cacheWriteInputTokens: 5,
          },
        },
      },
    },
  });
  assert.deepEqual(parity.contextUsageFromV2Event(tokenEvent, 42), {
    usedTokens: 120,
    contextWindow: 128000,
    inputTokens: 80,
    outputTokens: 30,
    cachedInputTokens: 5,
    cacheWriteTokens: 5,
    updatedAt: Date.parse(tokenEvent.time),
  });

  const completion = event({
    eventId: 'evt-2',
    type: 'message.completed',
    payload: {
      provider: 'pi',
      message: {
        role: 'assistant',
        model: 'pi-model',
        usage: { input: 10, output: 20, cacheRead: 3, cacheWrite: 1 },
      },
    },
  });
  const usage = parity.usageRecordFromV2Event(completion);
  assert.deepEqual(usage, {
    id: 'conversation-1:evt-2',
    conversationId: 'conversation-1',
    provider: 'pi',
    model: 'pi-model',
    inputTokens: 10,
    outputTokens: 20,
    cachedInputTokens: 3,
    cacheWriteTokens: 1,
    updatedAt: Date.parse(completion.time),
  });

  const normalized = parity.normalizeUsageRecords({ records: [usage, usage, { id: 'other', conversation_id: 'c2' }] }, { now: 99 });
  assert.equal(normalized.length, 2);
  assert.equal(normalized[1].updatedAt, 99);
});

test('classifies nested Pi thought, tool, and assistant events', () => {
  const thought = parity.classifyV2ConversationEvent(event({
    type: 'thought.delta',
    payload: { delta: { type: 'thinking_delta', thinking: 'checking the workspace' } },
  }), 'workspace-1', 'turn-1', 42);
  assert.equal(thought.kind, 'system');
  assert.equal(thought.title, '思考中');
  assert.equal(thought.subtitle, 'checking the workspace');
  assert.equal(thought.at, Date.parse('2026-01-01T00:00:00.000Z'));

  const nextThought = parity.classifyV2ConversationEvent(event({
    eventId: 'thought-2',
    type: 'thought.delta',
    payload: { delta: { type: 'thinking_delta', contentIndex: 0, delta: ' next' } },
  }), 'workspace-1');
  const firstThought = parity.classifyV2ConversationEvent(event({
    eventId: 'thought-1',
    type: 'thought.delta',
    payload: { delta: { type: 'thinking_delta', contentIndex: 0, delta: 'first' } },
  }), 'workspace-1');
  assert.equal(nextThought.id, firstThought.id);

  const tool = parity.classifyV2ConversationEvent(event({
    eventId: 'tool-1',
    type: 'tool.updated',
    payload: {
      provider: 'pi',
      delta: { type: 'toolcall_delta', content: [{ text: 'partial args' }] },
    },
  }), 'workspace-1', 'turn-1');
  assert.equal(tool.kind, 'system');
  assert.equal(tool.title, '工具调用');
  assert.equal(tool.subtitle, 'partial args');

  const nextTool = parity.classifyV2ConversationEvent(event({
    eventId: 'tool-2',
    type: 'tool.updated',
    payload: { delta: { type: 'toolcall_end', contentIndex: 2, content: 'done' } },
  }), 'workspace-1');
  const firstTool = parity.classifyV2ConversationEvent(event({
    eventId: 'tool-1',
    type: 'tool.updated',
    payload: { delta: { type: 'toolcall_delta', contentIndex: 2, content: 'partial' } },
  }), 'workspace-1');
  assert.equal(nextTool.id, firstTool.id);

  const rawProviderTool = parity.classifyV2ConversationEvent(event({
    type: 'provider.event',
    payload: { providerMethod: 'tool_execution_start', metadata: { toolName: 'bash' } },
  }), 'workspace-1', 'turn-1');
  assert.equal(rawProviderTool.title, '工具调用');

  // Pi streams `toolcall_start` (id + toolName only), then execution events on
  // the same toolCallId. They must collapse into one card whose arguments are
  // still present when `tool_execution_end` (which drops `args`) completes.
  const piStart = parity.classifyV2ConversationEvent(event({
    eventId: 'pi-tool-start',
    type: 'tool.updated',
    payload: {
      provider: 'pi',
      toolCallId: 'call-1',
      toolName: 'bash',
      delta: { type: 'toolcall_start', contentIndex: 0, id: 'call-1', toolName: 'bash' },
      block: { category: 'tool', id: 'call-1', turnId: 'turn-1', phase: 'started' },
    },
  }), 'workspace-1', 'turn-1');
  assert.equal(piStart.subtitle, '{"toolName":"bash"}');

  const piExecuting = parity.classifyV2ConversationEvent(event({
    eventId: 'pi-tool-exec',
    type: 'tool.started',
    payload: {
      provider: 'pi',
      toolCallId: 'call-1',
      toolName: 'bash',
      arguments: { command: 'ls' },
      block: { category: 'tool', id: 'call-1', turnId: 'turn-1', phase: 'started' },
    },
  }), 'workspace-1', 'turn-1');
  const piDone = parity.classifyV2ConversationEvent(event({
    eventId: 'pi-tool-end',
    type: 'tool.completed',
    payload: {
      provider: 'pi',
      toolCallId: 'call-1',
      toolName: 'bash',
      arguments: { command: 'ls' },
      result: { content: [{ type: 'text', text: 'file.txt' }] },
      isError: false,
      block: { category: 'tool', id: 'call-1', turnId: 'turn-1', phase: 'completed' },
    },
  }), 'workspace-1', 'turn-1');
  assert.equal(piStart.id, piExecuting.id);
  assert.equal(piExecuting.id, piDone.id);
  assert.equal(piDone.subtitle.includes('"command":"ls"'), true);
  assert.equal(piDone.subtitle.includes('file.txt'), true);

  const assistant = parity.classifyV2ConversationEvent(event({
    type: 'message.delta',
    payload: {
      message: { role: 'assistant', content: [{ type: 'text', text: 'hello ' }, { content: 'world' }] },
    },
  }), 'workspace-1', 'turn-1');
  assert.equal(assistant.kind, 'incoming');
  assert.equal(assistant.subtitle, 'hello world');
  assert.equal(assistant.raw, '');

  const user = parity.classifyV2ConversationEvent(event({
    type: 'message.created',
    payload: { message: { role: 'user', content: [{ text: 'prompt' }] } },
  }), 'workspace-1');
  assert.equal(user.kind, 'outgoing');
  assert.equal(user.subtitle, 'prompt');
});

test('uses normalized block semantics before misleading payload fields', () => {
  const normalized = (category, id, phase, extra = {}) => event({
    type: category === 'tool' ? 'tool.updated' : 'message.completed',
    payload: {
      block: { category, id, turnId: 'turn-1', phase },
      ...extra,
    },
  });

  const firstTool = parity.classifyV2ConversationEvent(normalized('tool', 'tool-1', 'started', {
    arguments: { command: 'pwd' },
    thinking: 'must not become reasoning',
  }), 'workspace-1');
  const secondTool = parity.classifyV2ConversationEvent(normalized('tool', 'tool-2', 'completed', {
    result: { ok: true },
  }), 'workspace-1');
  assert.equal(firstTool.category, 'tool');
  assert.equal(firstTool.title, '工具调用');
  assert.notEqual(firstTool.id, secondTool.id);
  assert.equal(parity.shouldAppendV2ConversationEvent(normalized('tool', 'tool-1', 'started')), false);
  // Tool blocks carry structured snapshots; appending them corrupts the JSON
  // subtitle. Updates always replace the previous state.
  assert.equal(parity.shouldAppendV2ConversationEvent(normalized('tool', 'tool-1', 'delta')), false);
  assert.equal(parity.shouldAppendV2ConversationEvent(normalized('tool', 'tool-1', 'completed')), false);

  const final = parity.classifyV2ConversationEvent(normalized('assistant_final', 'answer-1', 'completed', {
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'hidden' },
        { type: 'text', text: 'final answer' },
        { type: 'toolCall', name: 'read' },
      ],
    },
    tool: { name: 'misleading' },
  }), 'workspace-1');
  assert.equal(final.category, 'assistant_final');
  assert.equal(final.kind, 'incoming');
  assert.equal(final.subtitle, 'final answer');

  const progress = parity.classifyV2ConversationEvent(normalized('assistant_progress', 'progress-1', 'delta', {
    delta: { text: 'intermediate' },
  }), 'workspace-1');
  // Preserve progress semantics for runtime projection, but keep it out of final answers.
  assert.equal(progress.category, 'assistant_progress');
  assert.equal(progress.kind, 'system');
  assert.equal(progress.title, '进展');
  assert.equal(progress.subtitle, 'intermediate');
  assert.equal(parity.isStepProgressEntry(progress), true);
  assert.equal(parity.isVisibleConversationEntry(progress), false);
});

test('does not promote unknown context content into an assistant answer', () => {
  const unknown = parity.classifyV2ConversationEvent(event({
    type: 'context.updated',
    payload: { content: 'internal context, not a response' },
  }), 'workspace-1');
  assert.equal(unknown, null);
});

test('ignores legacy Pi tool-use and tool-result message completions', () => {
  const toolUse = parity.classifyV2ConversationEvent(event({
    type: 'message.completed',
    payload: { message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: 'draft' }] } },
  }), 'workspace-1');
  const toolResult = parity.classifyV2ConversationEvent(event({
    type: 'message.completed',
    payload: { message: { role: 'toolResult', content: [{ type: 'text', text: 'internal output' }] } },
  }), 'workspace-1');
  assert.equal(toolUse, null);
  assert.equal(toolResult, null);
  assert.equal(parity.isVisibleConversationEntry({
    id: 'legacy-pi-tool-result',
    kind: 'incoming',
    title: 'Agent',
    subtitle: 'internal output',
    raw: JSON.stringify({ payload: { provider: 'pi', message: { role: 'toolResult', content: 'internal output' } } }),
    at: 1,
  }), false);
});

test('usage fallback does not double count cached input tokens', () => {
  const usage = parity.contextUsageFromV2Event(event({
    type: 'provider.event',
    payload: {
      block: { category: 'usage', id: 'usage-1', turnId: 'turn-1', phase: 'completed' },
      usage: { last: { input: 100, output: 20, cacheRead: 80, cacheWrite: 5 } },
      model: 'model-1',
    },
  }));
  assert.equal(usage.usedTokens, 120);
  assert.equal(usage.model, 'model-1');
});

test('appends normalized Grok Build streams and hides provider lifecycle noise', () => {
  const firstChunk = event({
    type: 'message.delta',
    payload: { provider: 'grok-build', role: 'assistant', content: { type: 'text', text: '预览' } },
  });
  const finalChunk = event({
    type: 'message.delta',
    payload: { provider: 'grok-build', role: 'assistant', content: { type: 'text', text: '完成。' } },
  });
  assert.equal(parity.shouldAppendV2ConversationEvent(firstChunk), true);
  assert.equal(parity.shouldAppendV2ConversationEvent(finalChunk), true);
  assert.equal(parity.classifyV2ConversationEvent(firstChunk, 'workspace-1', 'turn-1').subtitle, '预览');
  const projected = runtime.applyConversationRuntimeEvents(
    runtime.createConversationRuntime('conversation-1', 'workspace-1'),
    [firstChunk, { ...finalChunk, eventId: 'evt-2', sequence: 2 }],
  ).state;
  assert.deepEqual(projected.timeline.map((entry) => entry.subtitle), ['预览完成。']);

  for (const providerMethod of ['_x.ai/mcp/server_status', '_x.ai/mcp_initialized']) {
    const lifecycle = parity.classifyV2ConversationEvent(event({
      type: 'provider.event',
      payload: { provider: 'grok-build', providerMethod, metadata: { sessionId: 'session-1' } },
    }), 'workspace-1', 'turn-1');
    assert.equal(lifecycle, null);
  }

  const tool = parity.classifyV2ConversationEvent(event({
    type: 'provider.event',
    payload: { provider: 'grok-build', providerMethod: '_x.ai/mcp/tool_call', metadata: { name: 'build' } },
  }), 'workspace-1', 'turn-1');
  assert.equal(tool.title, '工具调用');
});

test('filters startup reminders and groups progress entries', () => {
  const reminder = {
    id: 'r', kind: 'system', title: '启动', subtitle: '本地会话启动超时', raw: '{}', at: 1,
  };
  assert.equal(parity.isChatReminderEntry(reminder), true);
  assert.equal(parity.isVisibleConversationEntry(reminder), false);
  assert.equal(parity.isVisibleConversationEntry({ ...reminder, subtitle: 'codex.local.turn' }), false);
  assert.equal(parity.isVisibleConversationEntry({ ...reminder, subtitle: '普通消息' }), true);

  const steps = [
    { id: 'thought', kind: 'system', title: '思考中', subtitle: 'hmm', raw: '{}', at: 1 },
    { id: 'tool', kind: 'system', title: '工具调用', subtitle: '{}', raw: '{}', at: 2 },
    { id: 'message', kind: 'incoming', title: 'Agent', subtitle: 'done', raw: '{}', at: 3 },
  ];
  assert.equal(parity.isStepProgressEntry(steps[0]), true);
  assert.equal(parity.isStepProgressEntry(steps[1]), true);
  const items = parity.buildConversationRenderItems(steps);
  assert.equal(items[0].type, 'executionGroup');
  assert.equal(items[0].entries.length, 2);
  assert.equal(items[1].type, 'entry');
});

test('keeps process group ids stable and separates adjacent turns', () => {
  const step = (id, turnId, at) => ({
    id,
    kind: 'system',
    title: '工具调用',
    subtitle: id,
    raw: '',
    at,
    conversationId: 'conversation-1',
    category: 'tool',
    phase: 'completed',
    turnId,
  });
  const first = parity.buildConversationRenderItems([step('a', 'turn-1', 1)]);
  const extended = parity.buildConversationRenderItems([step('a', 'turn-1', 1), step('b', 'turn-1', 2)]);
  assert.equal(first[0].id, extended[0].id);

  const split = parity.buildConversationRenderItems([
    step('a', 'turn-1', 1),
    step('b', 'turn-2', 2),
  ]);
  assert.equal(split.length, 2);
  assert.notEqual(split[0].id, split[1].id);
});

test('routes workspace links and validates loopback browser targets', () => {
  assert.deepEqual(
    parity.workspaceLinkTarget('docs/index.html?raw=1', '/workspace/project'),
    { kind: 'browser-file', filePath: '/workspace/project/docs/index.html' },
  );
  assert.deepEqual(
    parity.workspaceLinkTarget('notes/readme.md', '/workspace/project'),
    { kind: 'file', filePath: '/workspace/project/notes/readme.md' },
  );
  assert.equal(parity.workspaceLinkTarget('../outside.txt', '/workspace/project'), null);
  assert.equal(parity.workspaceLinkTarget('//example.com/path', '/workspace/project'), null);
  assert.deepEqual(
    parity.workspaceLinkTarget('http://localhost:7345/health', '/workspace/project', { requireLoopback: true }),
    { kind: 'browser-url', url: 'http://localhost:7345/health' },
  );
  assert.equal(parity.workspaceLinkTarget('https://example.com', '/workspace/project', { requireLoopback: true }), null);
  assert.equal(parity.isLoopbackUrl('http://127.0.0.42:7345'), true);
  assert.equal(parity.isLoopbackUrl('http://localhost.evil.test'), false);
  assert.deepEqual(parity.validateLoopbackUrl('http://[::1]:7345/path'), { ok: true, url: 'http://[::1]:7345/path' });
  assert.equal(parity.validateLoopbackUrl('file:///tmp/test').ok, false);
});

test('loopback hostnames accept canonical dotted decimal only', () => {
  for (const host of ['localhost', 'LOCALHOST.', '127.0.0.1', '127.255.0.10', '127.0.0.0', '::1', '[::1]',
    '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '[::ffff:7f00:1]']) {
    assert.equal(parity.isLoopbackHostname(host), true, host);
    assert.equal(todex.isLoopbackHostname(host), true, `barrel ${host}`);
  }
  for (const host of ['127.0.0.08', '127.0.0.010', '0127.0.0.1', '127.1', '127.0.1', '127.0.0.256', '127.00.0.1',
    '::ffff:127.0.0.08', '::ffff:7f00:01x', '128.0.0.1', '::ffff:8000:1', 'localhost.evil.test', '', null, undefined]) {
    assert.equal(parity.isLoopbackHostname(host), false, String(host));
  }
  // The URL parser canonicalizes before classification.
  assert.equal(parity.isLoopbackUrl('http://127.1:7345'), true);
  assert.equal(parity.isLoopbackUrl('http://0127.0.0.1:7345'), false);
});

test('returns stable provider icon metadata for known and unknown agents', () => {
  assert.equal(parity.providerIconMetadata('claude-code').id, 'claude-code');
  assert.deepEqual(
    parity.providerIconMetadata('grok'),
    parity.PROVIDER_ICON_METADATA['grok-build'],
  );
  assert.equal(parity.providerIconMetadata('my-codex-wrapper').label, 'Codex CLI');
  assert.deepEqual(
    parity.providerIconMetadata('agy'),
    parity.PROVIDER_ICON_METADATA.antigravity,
  );
  assert.deepEqual(
    parity.providerIconMetadata('dsh'),
    parity.PROVIDER_ICON_METADATA['deepseek-harness'],
  );
  assert.deepEqual(
    parity.providerIconMetadata('oh-my-pi'),
    parity.PROVIDER_ICON_METADATA.omp,
  );
  const unknown = parity.providerIconMetadata('custom-agent');
  assert.equal(unknown.id, 'custom-agent');
  assert.equal(unknown.icon, 'cube-outline');
  assert.equal(parity.providerIconMetadata(null).accessibilityLabel, 'Agent');
});

test('includes reasoning effort in v2 HTTP prompt payloads', async () => {
  const requests = [];
  const client = new v2.V2ApiClient({
    serverUrl: 'http://127.0.0.1:7345',
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({ conversationId: 'c1', turnId: 't1' }), { status: 200 });
    },
  });
  await client.prompt('c1', 'hello', 'gpt-5.5', undefined, ' high ');
  assert.deepEqual(JSON.parse(new TextDecoder().decode(requests[0].init.body)), {
    text: 'hello', model: 'gpt-5.5', reasoningEffort: 'high',
  });
});

test('lost journal records render one notice per run of placeholders', () => {
  const lost = (sequence, runStart, runLength) => event({
    eventId: `evt-${sequence}`, sequence, type: 'journal.recordLost',
    payload: { reason: 'corrupt', runStart, runLength, backup: 'events.jsonl.corrupt-1' },
  });
  const entry = parity.classifyV2ConversationEvent(lost(3, 3, 2), 'workspace-1');
  assert.equal(entry.id, 'v2-record-lost-conversation-1-3');
  assert.equal(entry.kind, 'system');
  assert.equal(entry.subtitle, '2 条记录损坏，已跳过');
  assert.equal(parity.isVisibleConversationEntry(entry), true);
  assert.equal(parity.isStepProgressEntry(entry), false);

  const events = [
    event({ eventId: 'evt-1', sequence: 1, type: 'turn.started', payload: { turnId: 't' } }),
    event({ eventId: 'evt-2', sequence: 2, type: 'message.delta', payload: { turnId: 't', text: 'Hi' } }),
    lost(3, 3, 2), lost(4, 3, 2),
    event({ eventId: 'evt-5', sequence: 5, type: 'message.delta', payload: { turnId: 't', text: ' there' } }),
    lost(6, 6, 1),
  ];
  const state = runtime.applyConversationRuntimeEvents(
    runtime.createConversationRuntime('conversation-1', 'workspace-1'), events).state;
  const notices = state.timeline.filter((item) => item.id.startsWith('v2-record-lost-'));
  assert.deepEqual(notices.map((item) => [item.id, item.subtitle]), [
    ['v2-record-lost-conversation-1-6', '1 条记录损坏，已跳过'],
    ['v2-record-lost-conversation-1-3', '2 条记录损坏，已跳过'],
  ]);
  // The same placeholders delivered again (replay after live) add nothing.
  const replayed = runtime.applyConversationRuntimeEvents(
    runtime.createConversationRuntime('conversation-1', 'workspace-1', 2), events.slice(2, 4)).state;
  assert.equal(replayed.timeline.length, 1);
  assert.equal(parity.reduceConversationEvents(events.slice(2, 4), 'workspace-1').timeline.length, 1);
});

test('a provider-initiated turn opens with one notice row, a user turn with none', () => {
  const started = (payload, sequence = 1) => event({
    eventId: `evt-${sequence}`, sequence, type: 'turn.started', payload: { turnId: `turn-${sequence}`, ...payload },
  });
  assert.equal(parity.classifyV2ConversationEvent(started({}), 'ws'), null);
  assert.equal(parity.classifyV2ConversationEvent(started({ trigger: 'user' }), 'ws'), null);

  const background = parity.classifyV2ConversationEvent(started({
    trigger: 'provider',
    triggerDetail: { kind: 'background_task', taskIds: ['b74'], taskType: 'local_bash',
      summary: 'Background command done (exit code 0)' },
  }), 'ws');
  assert.equal(background.kind, 'system');
  assert.equal(background.providerTrigger, 'background_task');
  assert.equal(background.subtitle, 'Background command done (exit code 0)');
  assert.equal(background.turnId, 'turn-1');

  const wakeup = parity.classifyV2ConversationEvent(started({ trigger: 'provider', triggerDetail: { kind: 'wakeup' } }), 'ws');
  assert.equal(wakeup.providerTrigger, 'wakeup');
  assert.equal(wakeup.subtitle, '');
  for (const triggerDetail of [undefined, { kind: 'something-new' }, 'not an object']) {
    const entry = parity.classifyV2ConversationEvent(started({ trigger: 'provider', triggerDetail }), 'ws');
    assert.equal(entry.providerTrigger, 'unknown');
  }
});

test('the live runtime and the replay both show the provider-turn notice before its reply', () => {
  const events = [
    event({ eventId: 'e1', sequence: 1, type: 'turn.started',
      payload: { turnId: 't-own', trigger: 'provider', triggerDetail: { kind: 'wakeup' } } }),
    event({ eventId: 'e2', sequence: 2, type: 'message.delta',
      payload: { turnId: 't-own', delta: { type: 'text', text: 'woke' } } }),
    event({ eventId: 'e3', sequence: 3, type: 'turn.completed', payload: { turnId: 't-own' } }),
  ];
  const replay = parity.reduceConversationEvents(events, 'ws').timeline;
  const live = runtime.applyConversationRuntimeEvents(
    runtime.createConversationRuntime('conversation-1', 'ws'), events).state.timeline;
  // Timelines are newest first; clients order rows by journal sequence.
  for (const timeline of [replay, live]) {
    const notice = timeline.find((entry) => entry.providerTrigger);
    const reply = timeline.find((entry) => entry.kind === 'incoming');
    assert.equal(notice.providerTrigger, 'wakeup');
    assert.equal(notice.turnId, 't-own');
    assert.equal(reply.subtitle, 'woke');
    assert.ok(notice.sequence < reply.firstSequence);
  }
});

test('auto mode being unavailable shows one provider notice per turn', () => {
  const notice = (sequence, extra = {}) => event({
    eventId: `evt-${sequence}`, sequence, type: 'provider.event',
    payload: { turnId: 'turn-1', provider: 'claude-code', providerMethod: 'auto_mode_unavailable', metadata: { reason: 'model' }, ...extra },
  });
  const entry = parity.classifyV2ConversationEvent(notice(1), 'ws');
  assert.equal(entry.kind, 'system');
  assert.equal(entry.providerNotice, 'auto_mode_unavailable');
  assert.equal(entry.subtitle, 'model');
  assert.equal(entry.turnId, 'turn-1');
  assert.equal(parity.reduceConversationEvents([notice(1), notice(2)], 'ws').timeline.length, 1);

  const other = parity.classifyV2ConversationEvent(event({
    eventId: 'evt-9', sequence: 9, type: 'provider.event', payload: { turnId: 'turn-1', providerMethod: 'something_else' },
  }), 'ws');
  assert.equal(other?.providerNotice, undefined);
});

test('permission notices carry the settings layer that caused them', () => {
  const classify = (providerMethod, metadata) => parity.classifyV2ConversationEvent(event({
    eventId: `evt-${providerMethod}`, sequence: 4, type: 'provider.event',
    payload: { turnId: 'turn-2', provider: 'claude-code', providerMethod, metadata },
  }), 'ws');
  const auto = classify('auto_mode_unavailable', { reason: 'settings', cause: 'settings', settingsSource: 'projectSettings' });
  assert.equal(auto.providerNotice, 'auto_mode_unavailable');
  assert.equal(auto.providerNoticeCause, 'settings');
  assert.equal(auto.providerNoticeSettingsSource, 'projectSettings');

  const legacy = classify('auto_mode_unavailable', { reason: 'model' });
  assert.equal(legacy.providerNoticeCause, undefined);
  assert.equal(legacy.providerNoticeSettingsSource, undefined);

  const bypass = classify('bypass_mode_disabled', {
    requestedMode: 'full-access', reportedMode: 'default', settingsSource: null, reason: 'disableBypassPermissionsMode',
  });
  assert.equal(bypass.providerNotice, 'bypass_mode_disabled');
  assert.equal(bypass.providerNoticeSettingsSource, undefined);
  assert.equal(bypass.subtitle, 'disableBypassPermissionsMode');
});

test('Claude re-entering planning shows one notice carrying the plan model', () => {
  const entry = parity.classifyV2ConversationEvent(event({
    eventId: 'evt-r1', sequence: 4, type: 'provider.event',
    payload: { turnId: 'turn-3', provider: 'claude-code', providerMethod: 'plan_reentered', metadata: { workMode: 'plan', model: 'claude-fable-5-2', reasoningEffort: 'high' } },
  }), 'ws');
  assert.equal(entry.kind, 'system');
  assert.equal(entry.providerNotice, 'plan_reentered');
  assert.equal(entry.providerNoticeModel, 'claude-fable-5-2');
  assert.equal(entry.providerNoticeApplied, undefined);
  assert.equal(entry.turnId, 'turn-3');
});

test('an approved plan handoff shows one notice carrying the execute model', () => {
  const handoff = (sequence, metadata) => event({
    eventId: `evt-h${sequence}`, sequence, type: 'provider.event',
    payload: { turnId: 'turn-3', provider: 'claude-code', providerMethod: 'plan_handoff', metadata },
  });
  const metadata = { workMode: 'implement', model: 'claude-opus-5-5', reasoningEffort: 'medium', permissionMode: 'auto', applied: 'now', reason: 'plan_approved' };
  const entry = parity.classifyV2ConversationEvent(handoff(5, metadata), 'ws');
  assert.equal(entry.kind, 'system');
  assert.equal(entry.providerNotice, 'plan_handoff');
  assert.equal(entry.providerNoticeModel, 'claude-opus-5-5');
  assert.equal(entry.providerNoticeApplied, 'now');
  assert.equal(entry.turnId, 'turn-3');

  const next = parity.classifyV2ConversationEvent(handoff(6, { ...metadata, applied: 'next_turn' }), 'ws');
  assert.equal(next.providerNoticeApplied, 'next_turn');
  const bare = parity.classifyV2ConversationEvent(handoff(7, { applied: 'later' }), 'ws');
  assert.equal(bare.providerNotice, 'plan_handoff');
  assert.equal(bare.providerNoticeModel, undefined);
  assert.equal(bare.providerNoticeApplied, undefined);
  // Other notices never carry the handoff fields.
  const auto = parity.classifyV2ConversationEvent(event({
    eventId: 'evt-a', sequence: 8, type: 'provider.event',
    payload: { turnId: 'turn-4', providerMethod: 'auto_mode_unavailable', metadata: { model: 'x', applied: 'now' } },
  }), 'ws');
  assert.equal(auto.providerNoticeModel, undefined);
  assert.equal(auto.providerNoticeApplied, undefined);
});

test('background work lost with its process shows a notice carrying the reason', () => {
  const entry = parity.classifyV2ConversationEvent(event({
    eventId: 'evt-3', sequence: 3, type: 'provider.event',
    payload: { provider: 'claude-code', providerMethod: 'background_tasks_ended', metadata: { taskIds: ['b1'], reason: 'settings_changed' } },
  }), 'ws');
  assert.equal(entry.providerNotice, 'background_tasks_ended');
  assert.equal(entry.subtitle, 'settings_changed');
});

test('a plan review stands on its own row with the plan text', () => {
  const review = (payload) => parity.classifyV2ConversationEvent(event({
    eventId: 'evt-plan', type: 'permission.requested', payload: { turnId: 't', permissionId: 'perm-plan', ...payload },
  }));
  const plan = '# 计划\n1. 拆分\n2. 测试';
  const current = review({ kind: 'plan', title: "Approve Claude's plan?", details: { tool_name: 'ExitPlanMode', plan, input: { plan } } });
  assert.equal(current.plan, plan);
  assert.equal(current.requestId, 'perm-plan');
  assert.equal(parity.isStepProgressEntry(current), false);
  // Older backends sent ExitPlanMode as a plain tool approval.
  const legacy = review({ kind: 'tool', details: { tool_name: 'ExitPlanMode', input: { plan } } });
  assert.equal(legacy.plan, plan);
  const tool = review({ kind: 'tool', details: { tool_name: 'Bash', input: { command: 'ls' } } });
  assert.equal(tool.plan, undefined);
  assert.equal(parity.isStepProgressEntry(tool), true);
  assert.equal(review({ kind: 'tool', autoApproved: true, title: 'Allow ACP tool call?' }), null);
  assert.equal(parity.classifyV2ConversationEvent(event({
    eventId: 'evt-auto-resolved', type: 'permission.resolved',
    payload: { turnId: 't', permissionId: 'perm-auto', outcome: 'allow_once', autoApproved: true },
  })), null);

  const step = (id) => ({ id, kind: 'system', title: '工具调用', subtitle: '', raw: '', at: 0, category: 'tool', turnId: 't' });
  const items = parity.buildConversationRenderItems([step('a'), current, step('b')]);
  assert.deepEqual(items.map((item) => item.type), ['executionGroup', 'entry', 'executionGroup']);

  const request = (data) => ({ requestId: 'p', requestType: 'permission', title: '', event: {}, data });
  assert.equal(todex.permissionPlanText(request({ kind: 'plan', details: { plan: 'p' } })), 'p');
  assert.equal(todex.permissionPlanText(request({ kind: 'plan', details: { plan: '  ' } })), undefined);
  assert.equal(todex.permissionPlanText(request({ kind: 'tool', details: { tool_name: 'Read', input: { plan: 'p' } } })), undefined);
});

test('Codex warnings and auto-review outcomes show one notice per event', () => {
  const notice = (sequence, providerMethod, metadata) => event({
    eventId: `evt-${sequence}`, sequence, type: 'provider.event',
    payload: { turnId: 'turn-1', provider: 'codex', providerMethod, metadata },
  });
  const warning = parity.classifyV2ConversationEvent(notice(1, 'provider_warning', {
    kind: 'config', reason: '`mcp_servers.x.type` is ignored.', path: '/home/u/.codex/config.toml',
  }), 'ws');
  assert.equal(warning.kind, 'system');
  assert.equal(warning.providerNotice, 'provider_warning');
  assert.equal(warning.providerNoticeWarningKind, 'config');
  assert.equal(warning.subtitle, '`mcp_servers.x.type` is ignored.');
  assert.equal(warning.providerNoticeDetail, '/home/u/.codex/config.toml');
  const unknownKind = parity.classifyV2ConversationEvent(notice(2, 'provider_warning', { kind: 'new', reason: 'x' }), 'ws');
  assert.equal(unknownKind.providerNoticeWarningKind, 'warning');

  const denied = parity.classifyV2ConversationEvent(notice(3, 'auto_review', {
    status: 'denied', reason: 'rm -rf build', riskLevel: 'high', rationale: 'deletes files',
  }), 'ws');
  assert.equal(denied.providerNotice, 'auto_review');
  assert.equal(denied.providerNoticeReviewStatus, 'denied');
  assert.equal(denied.subtitle, 'rm -rf build');
  assert.equal(denied.providerNoticeDetail, 'deletes files');
  assert.equal(parity.classifyV2ConversationEvent(notice(4, 'auto_review', { status: 'inProgress' }), 'ws'), null);

  // Several reviews (and warnings) in one turn each keep their row.
  const timeline = parity.reduceConversationEvents([
    notice(5, 'auto_review', { status: 'approved', reason: 'ls' }),
    notice(6, 'auto_review', { status: 'approved', reason: 'pwd' }),
    notice(7, 'provider_warning', { kind: 'warning', reason: 'a' }),
    notice(8, 'provider_warning', { kind: 'warning', reason: 'b' }),
  ], 'ws').timeline;
  assert.equal(timeline.length, 4);
});

test('a rollback is one quiet notice outside the checkpoint turn; a new checkpoint shows nothing', () => {
  const restored = parity.classifyV2ConversationEvent(event({
    type: 'checkpoint.restored',
    payload: { checkpointId: 'turn_1', turnId: 'turn_1', mode: 'fork', changedFiles: 3, undoCheckpointId: 'undo_1', sourceConversationId: 'c0' },
  }), 'workspace-1');
  assert.equal(restored.kind, 'system');
  assert.equal(restored.turnId, '');
  assert.deepEqual(restored.checkpointRestore, { mode: 'fork', changedFiles: 3, inFork: true });
  assert.equal(parity.isVisibleConversationEntry(restored), true);
  const inPlace = parity.classifyV2ConversationEvent(event({
    type: 'checkpoint.restored', payload: { checkpointId: 'undo_1', mode: 'filesOnly', changedFiles: 1 },
  }), 'workspace-1');
  assert.deepEqual(inPlace.checkpointRestore, { mode: 'filesOnly', changedFiles: 1, inFork: false });
  assert.equal(parity.classifyV2ConversationEvent(event({
    type: 'checkpoint.created', payload: { turnId: 'turn_1', checkpointId: 'turn_1', skippedCount: 0 },
  }), 'workspace-1'), null);
});

test('progressGroupLabel falls back to working once all tools in an active group completed', () => {
  const tool = (id, phase) => ({ id, kind: 'system', title: '工具调用', subtitle: '', raw: '', at: 0, category: 'tool', phase });
  assert.equal(parity.progressGroupLabel([tool('a', 'started')], true), '正在执行');
  assert.equal(parity.progressGroupLabel([tool('a', 'completed')], true), '正在工作');
  assert.equal(parity.progressGroupLabel([tool('a', 'started'), tool('b', 'completed')], true), '正在执行');
  assert.equal(parity.progressGroupLabel([tool('a', 'completed')], false), '工作过程');
});
