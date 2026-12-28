const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const menu = require(path.join(__dirname, '../../dist/unit/lib/referenceMenu.js'));

test('parses the menu stage from the text after @', () => {
  assert.deepEqual(menu.referenceMenuState(''), { stage: 'type', prefix: '' });
  assert.deepEqual(menu.referenceMenuState('sk'), { stage: 'type', prefix: 'sk' });
  assert.deepEqual(menu.referenceMenuState('Skill:git'), { stage: 'item', type: 'skill', query: 'git' });
  assert.deepEqual(menu.referenceMenuState('folder:'), { stage: 'item', type: 'folder', query: '' });
  assert.deepEqual(menu.referenceMenuState('chat:a:b'), { stage: 'item', type: 'chat', query: 'a:b' });
  // Unknown prefixes and paths with colons stay in the type stage (no type matches).
  assert.deepEqual(menu.referenceMenuState('foo:bar'), { stage: 'type', prefix: 'foo:bar' });
  assert.deepEqual(menu.referenceMenuState('src/a:b'), { stage: 'type', prefix: 'src/a:b' });
  assert.deepEqual(menu.referenceMenuState(':x'), { stage: 'type', prefix: ':x' });
});

test('lists types in a fixed order, narrowed by prefix', () => {
  const describe = (type) => `d-${type}`;
  assert.deepEqual(menu.buildReferenceTypeSuggestions('', describe).map((item) => item.label),
    ['@file:', '@folder:', '@chat:', '@skill:', '@mcp:', '@ssh:', '@app:', '@agent:']);
  assert.deepEqual(menu.buildReferenceTypeSuggestions('F', describe).map((item) => item.action.text), ['@file:', '@folder:']);
  assert.deepEqual(menu.buildReferenceTypeSuggestions('src/', describe), []);
  assert.equal(menu.buildReferenceTypeSuggestions('sk', describe)[0].description, 'd-skill');
});

test('entry suggestions insert the provider-facing @path per mode', () => {
  const entries = [
    { name: 'src', path: 'src', kind: 'directory' },
    { name: 'a.ts', path: 'src/a.ts', kind: 'file' },
  ];
  const texts = (mode) => menu.buildEntryReferenceSuggestions(entries, mode).map((item) => item.action.text);
  assert.deepEqual(texts('file'), ['@file:src/', '@src/a.ts ']);
  assert.deepEqual(texts('folder'), ['@src/ ']);
  assert.deepEqual(menu.buildEntryReferenceSuggestions(entries, 'folder').map((item) => item.label), ['@src/']);
});

test('chat suggestions list other unarchived conversations of the workspace', () => {
  const conversations = [
    { id: 'current', workspaceId: 'w', title: 'Fix build' },
    { id: 'a', workspaceId: 'w', title: 'Fix the Build', preview: 'line one\nline two' },
    { id: 'b', workspaceId: 'w', title: '' },
    { id: 'c', workspaceId: 'other', title: 'Fix build' },
    { id: 'd', workspaceId: 'w', title: 'Fix build', archived: true },
  ];
  assert.deepEqual(menu.buildChatReferenceSuggestions('thebuild', conversations, 'w', 'current', 'New'), [
    { id: 'chat:a', label: 'Fix the Build', description: 'line one line two', action: { kind: 'conversation', conversationId: 'a', title: 'Fix the Build' } },
  ]);
  assert.deepEqual(menu.buildChatReferenceSuggestions('', conversations, 'w', 'current', 'New').map((item) => item.label), ['Fix the Build', 'New']);
});

test('ssh suggestions list only agent-access hosts and insert an @ssh: mention', () => {
  const hosts = [
    { alias: 'prod', source: 'sshConfig', agentAccess: false, resolved: { hostName: 'prod.internal', user: 'deploy', identityFiles: [] } },
    { alias: 'dev-vm', source: 'managed', agentAccess: true, resolved: { hostName: '10.0.0.2', user: 'me', port: 2222, identityFiles: [] } },
  ];
  assert.deepEqual(menu.buildSshReferenceSuggestions('', hosts).map((item) => [item.label, item.description]), [
    ['dev-vm', 'me@10.0.0.2:2222'],
  ]);
  assert.deepEqual(menu.buildSshReferenceSuggestions('10.0', hosts).map((item) => item.label), ['dev-vm']);
  const dev = menu.buildSshReferenceSuggestions('dev', hosts)[0];
  assert.deepEqual(dev.action, { kind: 'insert', text: '@ssh:dev-vm ' });
  assert.deepEqual(menu.buildSshReferenceSuggestions('prod', hosts), []);
  assert.deepEqual(menu.buildSshReferenceSuggestions('none', hosts), []);
  const many = Array.from({ length: menu.REFERENCE_SUGGESTION_LIMIT + 4 }, (_, index) => (
    { alias: `h${index}`, source: 'managed', agentAccess: true, resolved: { hostName: `10.0.1.${index}`, identityFiles: [] } }));
  assert.equal(menu.buildSshReferenceSuggestions('', many).length, many.length);
});

test('capability suggestions keep one kind', () => {
  const items = [
    { kind: 'skill', id: 'skill:1', name: 'review', description: 'Review', provider: 'codex', skill: {}, attached: false },
    { kind: 'mcp', id: 'mcp:1', name: 'github', description: 'stdio', provider: 'codex', server: {} },
  ];
  assert.deepEqual(menu.buildCapabilityReferenceSuggestions(items, 'mcp').map((item) => [item.label, item.action.item.id]), [['github', 'mcp:1']]);
  assert.deepEqual(menu.buildCapabilityReferenceSuggestions(items, 'skill').map((item) => item.label), ['review']);
});

test('app suggestions match name or id and insert an @app: id mention', () => {
  const apps = [
    { id: 'com.google.Chrome', name: 'Google Chrome', running: true },
    { id: 'com.apple.TextEdit', name: 'TextEdit', running: false },
  ];
  assert.deepEqual(menu.buildAppReferenceSuggestions('googlech', apps).map((item) => [item.label, item.description, item.action.text]), [
    ['Google Chrome', 'com.google.Chrome', '@app:com.google.Chrome '],
  ]);
  assert.deepEqual(menu.buildAppReferenceSuggestions('APPLE', apps).map((item) => item.id), ['app:com.apple.TextEdit']);
  assert.deepEqual(menu.buildAppReferenceSuggestions('', apps, (app) => (app.running ? 'on' : 'off')).map((item) => item.description), ['on', 'off']);
  assert.equal(menu.referenceMenuState('app:text').type, 'app');
  const many = Array.from({ length: 20 }, (_, index) => ({ id: `a${index}`, name: `A${index}`, running: false }));
  assert.equal(menu.buildAppReferenceSuggestions('', many).length, menu.REFERENCE_SUGGESTION_LIMIT);
});

test('agent suggestions match name or description and insert an @agent: preset mention', () => {
  const presets = [
    { id: 'p1', name: '审查员', description: 'Reviews\nchanges' },
    { id: 'p2', name: 'Code Writer', description: 'Writes code' },
  ];
  assert.deepEqual(menu.buildAgentReferenceSuggestions('', presets).map((item) => [item.id, item.label, item.description, item.action.text]), [
    ['agent:p1', '审查员', 'Reviews changes', '@agent:审查员 '],
    ['agent:p2', 'Code Writer', 'Writes code', '@agent:"Code Writer" '],
  ]);
  assert.deepEqual(menu.buildAgentReferenceSuggestions('codew', presets).map((item) => item.id), ['agent:p2']);
  assert.deepEqual(menu.buildAgentReferenceSuggestions('REVIEW', presets).map((item) => item.id), ['agent:p1']);
  assert.equal(menu.referenceMenuState('agent:rev').type, 'agent');
});

test('custom agent mentions name the agent_run arguments and read back', () => {
  const full = { agent: 'codex', model: 'gpt-6-astra', reasoningEffort: 'high' };
  assert.equal(menu.formatCustomAgentMention(full), '@agent:"agent=codex model=gpt-6-astra reasoningEffort=high"');
  assert.equal(menu.formatCustomAgentMention({ agent: 'pi', model: null, reasoningEffort: null }), '@agent:"agent=pi"');
  for (const value of [
    full,
    { agent: 'pi', model: null, reasoningEffort: null },
    { agent: 'claude-code', model: 'opus[1m]', reasoningEffort: null },
    { agent: 'opencode', model: 'openrouter/qwen:free', reasoningEffort: 'low' },
    { agent: 'antigravity', model: 'Gemini 3 Pro (High)', reasoningEffort: 'high' },
  ]) assert.deepEqual(menu.parseCustomAgentMention(menu.formatCustomAgentMention(value)), value);
  for (const text of ['@agent:codex', '@agent:"Code Writer"', '@agent:"model=gpt-6-astra"', '@ssh:dev']) {
    assert.equal(menu.parseCustomAgentMention(text), null);
  }
  assert.equal(menu.isMentionableModel('opus[1m]'), true);
  assert.equal(menu.isMentionableModel('a"b'), false);
});

test('workbench reference types include terminal while keeping default REFERENCE_TYPES intact', () => {
  const describe = (type) => `d-${type}`;
  assert.equal(menu.REFERENCE_TYPES.includes('terminal'), false);
  assert.deepEqual(
    menu.buildReferenceTypeSuggestions('', describe, menu.WORKBENCH_REFERENCE_TYPES).map((item) => item.label),
    ['@file:', '@folder:', '@chat:', '@terminal:', '@skill:', '@mcp:', '@ssh:', '@app:', '@agent:'],
  );
  assert.deepEqual(menu.referenceMenuState('terminal:build'), { stage: 'type', prefix: 'terminal:build' });
  assert.deepEqual(menu.referenceMenuState('Terminal:build', menu.WORKBENCH_REFERENCE_TYPES), {
    stage: 'item',
    type: 'terminal',
    query: 'build',
  });
});

test('terminal suggestions list open sidebar terminals and match title, shell title, ssh host or cwd', () => {
  const terminals = [
    { terminalId: 'term_1', title: '终端 1', shellTitle: 'pnpm dev', cwd: '/repo/web', statusLabel: '运行中' },
    { terminalId: 'term_2', title: 'Terminal 2', cwd: '/repo/api', statusLabel: '已退出' },
    { terminalId: 'term_3', title: 'prod-box', sshHost: 'prod-box', shellTitle: 'htop', statusLabel: '运行中' },
  ];
  assert.deepEqual(menu.buildTerminalReferenceSuggestions('', terminals), [
    {
      id: 'terminal:term_1',
      label: '终端 1 · pnpm dev',
      description: '运行中 · /repo/web',
      action: { kind: 'terminal', terminalId: 'term_1', title: '终端 1' },
    },
    {
      id: 'terminal:term_2',
      label: 'Terminal 2',
      description: '已退出 · /repo/api',
      action: { kind: 'terminal', terminalId: 'term_2', title: 'Terminal 2' },
    },
    {
      id: 'terminal:term_3',
      label: 'ssh prod-box · htop',
      description: '运行中',
      action: { kind: 'terminal', terminalId: 'term_3', title: 'ssh-prod-box' },
    },
  ]);
  assert.deepEqual(menu.buildTerminalReferenceSuggestions('pnpmdev', terminals).map((item) => item.id), ['terminal:term_1']);
  assert.deepEqual(menu.buildTerminalReferenceSuggestions('/repo/api', terminals).map((item) => item.id), ['terminal:term_2']);
  assert.deepEqual(menu.buildTerminalReferenceSuggestions('prod', terminals).map((item) => item.id), ['terminal:term_3']);
  assert.deepEqual(menu.buildTerminalReferenceSuggestions('missing', terminals), []);
});
