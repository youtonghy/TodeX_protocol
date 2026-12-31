const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const compiledDir = path.join(__dirname, '..', '..', 'dist', 'unit', 'lib');
const sync = require(path.join(compiledDir, 'configSync.js'));
const { ConnectionError } = require(path.join(compiledDir, 'connectionError.js'));

const notFound = () => ConnectionError.apiRequestFailed(404, 'NOT_FOUND', 'not found');
const b64 = text => Buffer.from(text).toString('base64');

/** An in-memory backend answering the routes config sync uses. */
function fakeBackend(seed = {}) {
  const state = {
    providers: { codex: [], 'claude-code': [] },
    providerMeta: {},
    sshSettings: { serverAliveEnabled: true, serverAliveInterval: 30, serverAliveCountMax: 3 },
    outputFilter: { enabled: false, categories: {} },
    agentLocal: { enabled: false },
    cleanup: { enabled: false, maxAgeDays: null, maxTotalBytes: null },
    presets: [],
    agentPresets: [],
    instructions: {},
    cliSettings: {},
    mcp: {},
    skills: {},
    bundles: true,
    hosts: [],
    keys: [],
    calls: [],
    ...seed,
  };
  let nextId = 1;
  const log = (name, ...args) => state.calls.push([name, ...args]);
  const api = {
    async listAgentProviders(agent) {
      const names = agent ? [agent] : Object.keys(state.providers);
      const agents = {};
      for (const name of names) {
        if (!state.providers[name]) continue;
        const meta = state.providerMeta[name] ?? {};
        agents[name] = {
          agent: name,
          mode: meta.mode ?? 'exclusive',
          currentProviderId: meta.currentProviderId ?? null,
          providers: structuredClone(state.providers[name]),
          live: structuredClone(meta.live ?? (meta.mode === 'additive'
            ? { kind: 'additive', providers: {}, selection: null, unmanagedProviders: [] }
            : { kind: 'exclusive', configured: false, config: null, matchesCurrent: false })),
        };
      }
      return { agents, updatedAt: 0 };
    },
    async activateAgentProvider(agent, id, modelId) {
      log('activateAgentProvider', agent, id, modelId);
      const meta = state.providerMeta[agent] ?? (state.providerMeta[agent] = {});
      meta.currentProviderId = id;
      if (meta.mode === 'additive') {
        meta.live = { kind: 'additive', providers: {}, selection: { providerId: id, ...(modelId ? { modelId } : {}) }, unmanagedProviders: [] };
      } else {
        meta.live = { kind: 'exclusive', configured: true, config: {}, matchesCurrent: true };
      }
      return (await api.listAgentProviders(agent)).agents[agent];
    },
    async exportAgentProviders(agent) {
      if (!state.providers[agent]) throw notFound();
      return { format: 'todex.agent-providers', version: 1, agent, exportedAt: 0, providers: structuredClone(state.providers[agent]) };
    },
    async importAgentProviders(agent, transfer) {
      log('importAgentProviders', agent, transfer.providers.map(p => p.id));
      const list = state.providers[agent] ?? (state.providers[agent] = []);
      for (const provider of transfer.providers) {
        const at = list.findIndex(p => p.id === provider.id);
        if (at >= 0) list[at] = structuredClone(provider); else list.push(structuredClone(provider));
      }
      return (await api.listAgentProviders(agent)).agents[agent] ?? {};
    },
    async getSshSettings() { return structuredClone(state.sshSettings); },
    async setSshSettings(value) { log('setSshSettings'); state.sshSettings = structuredClone(value); return value; },
    async getAgentOutputFilter() { return structuredClone(state.outputFilter); },
    async setAgentOutputFilter(value) { state.outputFilter = structuredClone(value); return value; },
    async getAgentLocal() { return structuredClone(state.agentLocal); },
    async setAgentLocal(value) { state.agentLocal = structuredClone(value); return value; },
    async getHistoryCleanupPolicy() { return { policy: structuredClone(state.cleanup), lastRun: null, nextRunAt: null }; },
    async updateHistoryCleanupPolicy(policy) { state.cleanup = structuredClone(policy); return {}; },
    async listInstructionPresets() { return { presets: structuredClone(state.presets) }; },
    async createInstructionPreset(name, text) {
      log('createInstructionPreset', name);
      const preset = { id: `p${nextId++}`, name, text, revision: 1, updatedAt: 0, usedBy: [] };
      state.presets.push(preset);
      return preset;
    },
    async updateInstructionPreset(id, revision, name, text) {
      const preset = state.presets.find(p => p.id === id);
      Object.assign(preset, { name, text, revision: revision + 1 });
      return { preset, sync: [] };
    },
    async listAgentPresets() {
      if (!state.agentPresets) throw notFound();
      return { presets: structuredClone(state.agentPresets) };
    },
    async createAgentPreset(input) {
      log('createAgentPreset', input.name);
      const preset = { id: `ap${nextId++}`, ...structuredClone(input), revision: 1, updatedAt: 0 };
      state.agentPresets.push(preset);
      return preset;
    },
    async updateAgentPreset(id, revision, input) {
      log('updateAgentPreset', id, input.name);
      const preset = state.agentPresets.find(p => p.id === id);
      if (preset.revision !== revision) throw ConnectionError.apiRequestFailed(409, 'CONFLICT', 'stale');
      Object.assign(preset, structuredClone(input), { revision: revision + 1 });
      return preset;
    },
    async getCliInstructions(provider) {
      const doc = state.instructions[provider];
      return doc ? { path: provider, exists: true, revision: `r-${doc.text}`, text: doc.text, presetId: doc.presetId, drifted: false }
        : { path: provider, exists: false, revision: 'missing', text: '', drifted: false };
    },
    async writeCliInstructions(provider, revision, text) {
      log('writeCliInstructions', provider);
      state.instructions[provider] = { text };
      return {};
    },
    async setCliInstructionsSource(provider, revision, presetId) {
      log('setCliInstructionsSource', provider, presetId);
      state.instructions[provider] = { text: state.presets.find(p => p.id === presetId).text, presetId };
      return {};
    },
    async getCliSettings(provider) {
      const settings = state.cliSettings[provider];
      return settings ? { path: provider, format: 'json', exists: true, revision: 'rev', text: '', settings: structuredClone(settings) }
        : { path: provider, format: 'json', exists: false, revision: 'missing', text: '', settings: {} };
    },
    async patchCliSettings(provider, revision, patch) {
      log('patchCliSettings', provider, patch);
      const apply = (target, p) => {
        for (const [k, v] of Object.entries(p)) {
          if (v === null) delete target[k];
          else if (v && typeof v === 'object' && !Array.isArray(v) && target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) apply(target[k], v);
          else target[k] = structuredClone(v);
        }
      };
      state.cliSettings[provider] ??= {};
      apply(state.cliSettings[provider], patch);
      return {};
    },
    async listMcpCatalog(provider) {
      const servers = Object.entries(state.mcp[provider] ?? {}).map(([name, config]) => ({
        resourceId: `res-${provider}-${name}`, name, provider, scope: 'user', source: 'provider', transport: 'stdio', enabled: true, active: true,
      }));
      return { provider, servers, editable: true };
    },
    async getMcpServerConfig(provider, workspace, resourceId) {
      const name = resourceId.slice(`res-${provider}-`.length);
      return { descriptor: {}, path: '', format: 'json', config: structuredClone(state.mcp[provider][name]) };
    },
    async createMcpServer(provider, workspace, input) {
      log('createMcpServer', provider, input.name, input.scope);
      (state.mcp[provider] ??= {})[input.name] = structuredClone(input.config);
      return {};
    },
    async updateMcpServer(provider, workspace, resourceId, input) {
      log('updateMcpServer', provider, input.name);
      state.mcp[provider][input.name] = structuredClone(input.config);
      return {};
    },
    async listSkillCatalog(provider) {
      const skills = Object.values(state.skills)
        .filter(skill => skill.source === 'shared-user' || skill.provider === provider)
        .map(skill => ({ resourceId: `res-${skill.source}-${skill.name}`, name: skill.name, description: '', scope: 'user', source: skill.source, active: true, valid: true, ...(skill.builtIn ? { builtIn: true } : {}) }));
      return { provider, skills, editable: true, creatableSources: ['shared-user', 'provider-user'] };
    },
    async getSkillResource(provider, workspace, resourceId) {
      const skill = Object.values(state.skills).find(s => `res-${s.source}-${s.name}` === resourceId);
      return { resourceId, content: Buffer.from(skill.files.find(f => f.path === 'SKILL.md').contentBase64, 'base64').toString() };
    },
    async getSkillBundle(provider, workspace, resourceId) {
      if (!state.bundles) throw notFound();
      const skill = Object.values(state.skills).find(s => `res-${s.source}-${s.name}` === resourceId);
      return { resourceId, name: skill.name, source: skill.source, files: structuredClone(skill.files), skipped: [] };
    },
    async replaceSkillBundle(provider, workspace, resourceId, files) {
      if (!state.bundles) throw notFound();
      log('replaceSkillBundle', resourceId);
      const skill = Object.values(state.skills).find(s => `res-${s.source}-${s.name}` === resourceId);
      skill.files = structuredClone(files);
      return {};
    },
    async createSkillBundle(provider, workspace, input) {
      if (!state.bundles) throw notFound();
      log('createSkillBundle', provider, input.source, input.name);
      state.skills[`${input.source}:${input.name}`] = { provider, source: input.source, name: input.name, files: structuredClone(input.files) };
      return {};
    },
    async createSkill(provider, workspace, input) {
      log('createSkill', input.name);
      state.skills[`${input.source}:${input.name}`] = { provider, source: input.source, name: input.name, files: [{ path: 'SKILL.md', contentBase64: b64(input.content), executable: false }] };
      return {};
    },
    async updateSkill() { throw new Error('unused'); },
    async listSshHosts() { return { hosts: structuredClone(state.hosts), ftpSites: [] }; },
    async listSshKeys() { return { sshDirectory: '/home/u/.ssh', agentAvailable: false, keys: structuredClone(state.keys) }; },
    async createSshHost(host) {
      log('createSshHost', structuredClone(host));
      state.hosts.push({ alias: host.alias, source: 'managed', agentAccess: false, managed: structuredClone(host) });
      return { host };
    },
    async updateSshHost(alias, host) {
      log('updateSshHost', structuredClone(host));
      state.hosts.find(h => h.alias === alias).managed = structuredClone(host);
      return { host };
    },
  };
  return { api, workspace: '/scratch', state };
}

async function planBetween(source, target, categories, baseline) {
  const [from, to] = await Promise.all([
    sync.collectConfigSync(source, categories),
    sync.collectConfigSync(target, categories),
  ]);
  return { from, to, entries: sync.planConfigSync(from, to, baseline) };
}

/** Plans, applies every selectable entry, and returns the next baseline. */
async function syncAll(source, target, categories, baseline = {}) {
  const { entries } = await planBetween(source, target, categories, baseline);
  const chosen = entries.filter(entry => sync.isConfigSyncSelectable(entry.status));
  const results = await sync.applyConfigSync(target, chosen);
  const after = await sync.collectConfigSync(target, categories);
  return { entries, results, baseline: sync.nextConfigSyncBaseline(baseline, entries, results, after) };
}

test('canonical hashing ignores key order and undefined fields', () => {
  assert.equal(sync.configSyncHash({ a: 1, b: { c: 2, d: undefined } }), sync.configSyncHash({ b: { c: 2 }, a: 1 }));
  assert.notEqual(sync.configSyncHash({ a: 1 }), sync.configSyncHash({ a: 2 }));
});

test('mergePatchBetween nulls removed keys and diffs nested objects', () => {
  assert.deepEqual(
    sync.mergePatchBetween({ allow: ['a'], keep: 1, nested: { x: 1, y: 2 } }, { allow: ['a', 'b'], keep: 1, nested: { x: 1 } }),
    { allow: ['a', 'b'], nested: { y: null } },
  );
  assert.equal(sync.mergePatchBetween({ a: 1 }, 'text'), 'text');
});

test('plan statuses follow the three-way baseline', () => {
  const item = (key, hash) => ({ key, category: 'settings', kind: 'sshSettings', group: '', label: key, hash, payload: null, warnings: [] });
  const source = { categories: ['settings'], errors: [], items: [item('new', 's'), item('same', 'x'), item('first', 's'), item('srcOnly', 's2'), item('tgtOnly', 's'), item('both', 's2'), item('gone', 's')] };
  const target = { categories: ['settings'], errors: [], items: [item('same', 'x'), item('first', 't'), item('srcOnly', 't'), item('tgtOnly', 't2'), item('both', 't2'), item('extra', 'e')] };
  const baseline = { srcOnly: { source: 's', target: 't' }, tgtOnly: { source: 's', target: 't' }, both: { source: 's', target: 't' }, gone: { source: 's', target: 's' } };
  const entries = sync.planConfigSync(source, target, baseline);
  assert.deepEqual(
    Object.fromEntries(entries.map(entry => [entry.key, [entry.status, entry.selected]])),
    {
      new: ['new', true],
      same: ['same', false],
      first: ['update', true],
      srcOnly: ['update', true],
      tgtOnly: ['targetChanged', false],
      both: ['conflict', false],
      gone: ['targetChanged', false],
    },
  );
});

test('settings sync writes changed values, keeps excluded keys, and is a no-op the second time', async () => {
  const source = fakeBackend({
    sshSettings: { serverAliveEnabled: true, serverAliveInterval: 60, serverAliveCountMax: 3 },
    presets: [{ id: 'src1', name: 'Team', text: 'be brief', revision: 3, updatedAt: 0, usedBy: [] }],
    instructions: { 'claude-code': { text: 'be brief', presetId: 'src1' }, codex: { text: 'own text' } },
    cliSettings: { 'claude-code': { env: { ANTHROPIC_AUTH_TOKEN: 'secret' }, permissions: { allow: ['Bash'] }, theme: 'dark' } },
  });
  const target = fakeBackend({
    cliSettings: { 'claude-code': { env: { ANTHROPIC_AUTH_TOKEN: 'other' }, permissions: { allow: ['Read'], deny: ['x'] } } },
  });

  const first = await syncAll(source, target, ['settings']);
  assert.ok(first.results.every(result => result.ok), JSON.stringify(first.results));
  assert.equal(target.state.sshSettings.serverAliveInterval, 60);
  assert.deepEqual(target.state.cliSettings['claude-code'], {
    env: { ANTHROPIC_AUTH_TOKEN: 'other' },
    permissions: { allow: ['Bash'] },
    theme: 'dark',
  });
  // The preset is created before the instructions follow it by name.
  const preset = target.state.presets.find(p => p.name === 'Team');
  assert.ok(preset);
  assert.equal(target.state.instructions['claude-code'].presetId, preset.id);
  assert.equal(target.state.instructions.codex.text, 'own text');
  assert.ok(!first.entries.some(entry => entry.key === 'settings:cli:claude-code:env'));

  target.state.calls.length = 0;
  const second = await planBetween(source, target, ['settings'], first.baseline);
  assert.deepEqual(second.entries.filter(entry => entry.status !== 'same').map(entry => entry.key), []);
});

test('agent presets upsert by case-insensitive name and skip daemons without presets', async () => {
  const designer = { id: 's1', name: 'Designer', description: 'UI work', systemPrompt: 'You design.', agent: 'claude-code', model: 'opus', reasoningEffort: null, revision: 2, updatedAt: 0 };
  const reviewer = { id: 's2', name: 'Reviewer', description: '', systemPrompt: 'You review.', agent: null, model: null, reasoningEffort: null, revision: 1, updatedAt: 0 };
  const source = fakeBackend({ agentPresets: [designer, reviewer] });
  const target = fakeBackend({ agentPresets: [{ ...designer, id: 't1', name: 'designer', systemPrompt: 'old', revision: 5 }] });

  const first = await syncAll(source, target, ['settings']);
  assert.ok(first.results.every(result => result.ok), JSON.stringify(first.results));
  const presetCalls = target.state.calls.filter(call => /AgentPreset$/.test(call[0]));
  assert.deepEqual(presetCalls, [['updateAgentPreset', 't1', 'Designer'], ['createAgentPreset', 'Reviewer']]);
  assert.equal(target.state.agentPresets.length, 2);
  assert.equal(target.state.agentPresets[0].systemPrompt, 'You design.');
  assert.equal(target.state.agentPresets[0].model, 'opus');

  const second = await planBetween(source, target, ['settings'], first.baseline);
  assert.deepEqual(second.entries.filter(entry => entry.status !== 'same').map(entry => entry.key), []);

  const old = fakeBackend({ agentPresets: null });
  const snapshot = await sync.collectConfigSync(old, ['settings']);
  assert.ok(!snapshot.items.some(i => i.kind === 'agentPreset'));
  assert.deepEqual(snapshot.errors, []);
});

test('a preset avatar reaches only a backend that stores avatars', async () => {
  const avatar = { hue: 215, eyes: 'happy' };
  const designer = { id: 's1', name: 'Designer', description: '', systemPrompt: 'You design.', agent: null, model: null, reasoningEffort: null, avatar, revision: 1, updatedAt: 0 };
  const stale = { ...designer, id: 't1', systemPrompt: 'old' };
  const source = fakeBackend({ agentPresets: [designer] });

  const current = fakeBackend({ agentPresets: [{ ...stale, avatar: null }] });
  assert.ok((await syncAll(source, current, ['settings'])).results.every(result => result.ok));
  assert.deepEqual(current.state.agentPresets[0].avatar, avatar);

  const { avatar: _, ...withoutAvatar } = stale;
  const older = fakeBackend({ agentPresets: [withoutAvatar] });
  assert.ok((await syncAll(source, older, ['settings'])).results.every(result => result.ok));
  assert.equal(older.state.agentPresets[0].systemPrompt, 'You design.');
  assert.ok(!('avatar' in older.state.agentPresets[0]));
});

test('the default host key trust neither differs from nor reaches an older backend', async () => {
  const source = fakeBackend({
    sshSettings: { serverAliveEnabled: true, serverAliveInterval: 30, serverAliveCountMax: 3, acceptNewHostKeys: true },
  });
  const target = fakeBackend();
  const plan = await planBetween(source, target, ['settings']);
  assert.equal(plan.entries.find(entry => entry.key === 'settings:sshSettings').status, 'same');

  source.state.sshSettings.serverAliveInterval = 60;
  const writes = [];
  const set = target.api.setSshSettings;
  target.api.setSshSettings = async (value) => { writes.push(structuredClone(value)); return set(value); };
  const first = await syncAll(source, target, ['settings']);
  assert.ok(first.results.every(result => result.ok), JSON.stringify(first.results));
  assert.deepEqual(writes, [{ serverAliveEnabled: true, serverAliveInterval: 60, serverAliveCountMax: 3 }]);

  // Turning it off is a real difference and is written.
  source.state.sshSettings.acceptNewHostKeys = false;
  writes.length = 0;
  await syncAll(source, target, ['settings']);
  assert.equal(writes[0].acceptNewHostKeys, false);
});

test('the output filter syncs only what an older target knows', async () => {
  const oldShape = { privateKey: true, publicKey: true, credential: true, bankCard: true, idCard: true };
  const source = fakeBackend({
    outputFilter: { enabled: true, categories: { ...oldShape, publicKey: false, proxyCredential: true, uuid: true }, customKeys: ['pin'] },
  });
  const target = fakeBackend({ outputFilter: { enabled: true, categories: { ...oldShape } } });
  const writes = [];
  const set = target.api.setAgentOutputFilter;
  target.api.setAgentOutputFilter = async (value) => { writes.push(structuredClone(value)); return set(value); };

  const first = await syncAll(source, target, ['settings']);
  assert.ok(first.results.every(result => result.ok), JSON.stringify(first.results));
  assert.deepEqual(writes, [{ enabled: true, categories: { ...oldShape, publicKey: false } }]);
  // The target kept what it could; the baseline remembers the difference.
  const second = await planBetween(source, target, ['settings'], first.baseline);
  assert.equal(second.entries.find(entry => entry.key === 'settings:outputFilter').status, 'same');
});

test('target-side edits are reported, not overwritten', async () => {
  const source = fakeBackend();
  const target = fakeBackend();
  const { baseline } = await syncAll(source, target, ['settings']);
  target.state.agentLocal = { enabled: true };
  const { entries } = await planBetween(source, target, ['settings'], baseline);
  const entry = entries.find(e => e.key === 'settings:agentLocal');
  assert.equal(entry.status, 'targetChanged');
  assert.equal(entry.selected, false);
  source.state.agentLocal = { enabled: false, extra: 1 };
  const again = await planBetween(source, target, ['settings'], baseline);
  assert.equal(again.entries.find(e => e.key === 'settings:agentLocal').status, 'conflict');
});

test('accounts import per agent in one request, carrying secrets', async () => {
  const source = fakeBackend({
    providers: {
      codex: [{ id: 'openai', name: 'OpenAI', settingsConfig: { auth: { OPENAI_API_KEY: 'sk-1' } } }, { id: 'proxy', name: 'Proxy', settingsConfig: {} }],
      'claude-code': [{ id: 'anthropic', name: 'Anthropic', settingsConfig: { env: { ANTHROPIC_AUTH_TOKEN: 't' } } }],
    },
  });
  const target = fakeBackend({ providers: { codex: [{ id: 'proxy', name: 'Proxy', settingsConfig: {} }, { id: 'mine', name: 'Mine', settingsConfig: {} }], 'claude-code': [] } });
  const { entries, results } = await syncAll(source, target, ['accounts']);
  assert.equal(entries.find(e => e.key === 'accounts:codex:proxy').status, 'same');
  assert.ok(results.every(r => r.ok));
  assert.deepEqual(target.state.calls.filter(c => c[0] === 'importAgentProviders'), [
    ['importAgentProviders', 'codex', ['openai']],
    ['importAgentProviders', 'claude-code', ['anthropic']],
  ]);
  assert.equal(target.state.providers.codex.find(p => p.id === 'openai').settingsConfig.auth.OPENAI_API_KEY, 'sk-1');
  assert.ok(target.state.providers.codex.some(p => p.id === 'mine'), 'target-only providers stay');
});

test('MCP servers upsert by provider and name, and warn on home paths', async () => {
  const source = fakeBackend({ mcp: { codex: { github: { command: 'npx', args: ['gh'] }, local: { command: '/home/a/bin/srv' } } } });
  const target = fakeBackend({ mcp: { codex: { github: { command: 'old' } } } });
  const { entries } = await syncAll(source, target, ['mcp']);
  assert.deepEqual(entries.find(e => e.key === 'mcp:codex:local').warnings, ['absolutePath']);
  assert.deepEqual(target.state.calls.map(c => c.slice(0, 3)), [['updateMcpServer', 'codex', 'github'], ['createMcpServer', 'codex', 'local']]);
  assert.deepEqual(target.state.mcp.codex.github, { command: 'npx', args: ['gh'] });
});

test('skills sync whole bundles and fall back to SKILL.md on old daemons', async () => {
  const files = [{ path: 'SKILL.md', contentBase64: b64('---\nname: a\n---\n'), executable: false }, { path: 'run.sh', contentBase64: b64('echo'), executable: true }];
  const source = fakeBackend({ skills: {
    'shared-user:a': { provider: 'codex', source: 'shared-user', name: 'a', files },
    'provider-user:imagegen': { provider: 'codex', source: 'provider-user', name: 'imagegen', files, builtIn: true },
  } });
  const target = fakeBackend();
  const { entries, results } = await syncAll(source, target, ['skills']);
  // A shared skill is listed by every provider but synced once; built-in ones never.
  assert.deepEqual(entries.map(e => e.key), ['skills:shared:a']);
  assert.ok(results.every(r => r.ok));
  assert.deepEqual(target.state.skills['shared-user:a'].files, files);

  const oldTarget = fakeBackend({ bundles: false });
  const failed = await syncAll(source, oldTarget, ['skills']);
  assert.equal(failed.results[0].ok, false, 'a multi-file skill cannot be squeezed into SKILL.md');

  const oneFile = fakeBackend({ skills: { 'shared-user:b': { provider: 'codex', source: 'shared-user', name: 'b', files: [files[0]] } } });
  const fallback = await syncAll(oneFile, oldTarget, ['skills']);
  assert.ok(fallback.results.every(r => r.ok));
  assert.ok(oldTarget.state.calls.some(c => c[0] === 'createSkill'));
});

test('SSH syncs key hosts by fingerprint, never password hosts or keys', async () => {
  const key = (name, fingerprint, usedBy = []) => ({ name, privateKeyPath: `/home/u/.ssh/${name}`, algorithm: 'ssh-ed25519', fingerprint, loadedInAgent: false, usedBy });
  const host = (managed) => ({ alias: managed.alias, source: 'managed', agentAccess: true, managed });
  const source = fakeBackend({
    hosts: [
      host({ alias: 'web', hostName: 'web.example', user: 'deploy', identityFile: '/home/a/.ssh/id_web' }),
      host({ alias: 'db', hostName: 'db.example', authMethod: 'password' }),
      host({ alias: 'ci', hostName: 'ci.example', identityFile: '/home/a/.ssh/id_ci' }),
      { alias: 'cfg', source: 'sshConfig', agentAccess: false },
    ],
    keys: [key('id_web', 'SHA256:web', ['web']), key('id_ci', 'SHA256:ci', ['ci'])],
  });
  const target = fakeBackend({ keys: [key('work_key', 'SHA256:web')] });
  const { entries, results } = await syncAll(source, target, ['ssh']);
  const byKey = Object.fromEntries(entries.map(e => [e.key, e]));
  assert.equal(byKey['ssh:db'].status, 'blocked');
  assert.equal(byKey['ssh:db'].blocked.code, 'passwordAuth');
  assert.equal(byKey['ssh:ci'].blocked.code, 'missingKey');
  assert.equal(byKey['ssh:cfg'], undefined);
  assert.deepEqual(results, [{ key: 'ssh:web', ok: true }]);
  // The host points at the target's own key file with that fingerprint.
  assert.deepEqual(target.state.calls, [['createSshHost', { alias: 'web', hostName: 'web.example', user: 'deploy', authMethod: 'key', identityFile: '/home/u/.ssh/work_key' }]]);
  assert.equal(target.state.hosts[0].agentAccess, false, 'agent access is not synced');
  const payloadText = JSON.stringify(entries.map(e => e.source.payload));
  assert.ok(!/privateKey"/.test(payloadText));

  const again = await planBetween(source, target, ['ssh']);
  assert.equal(again.entries.find(e => e.key === 'ssh:web').status, 'same');
});

test('a route the daemon lacks drops the category silently; other failures are reported', async () => {
  const backend = fakeBackend();
  backend.api.getAgentLocal = async () => { throw notFound(); };
  backend.api.getAgentOutputFilter = async () => { throw new Error('boom'); };
  const snapshot = await sync.collectConfigSync(backend, ['settings']);
  assert.ok(!snapshot.items.some(i => i.kind === 'agentLocal'));
  assert.deepEqual(snapshot.errors, [{ category: 'settings', scope: 'outputFilter', message: 'boom' }]);
});

test('an agent scope collects only that agent and shared items, never backend-wide settings', async () => {
  const files = [{ path: 'SKILL.md', contentBase64: b64('---\nname: s\n---\n'), executable: false }];
  const source = fakeBackend({
    providers: {
      codex: [{ id: 'openai', name: 'OpenAI', settingsConfig: {} }],
      'claude-code': [{ id: 'anthropic', name: 'Anthropic', settingsConfig: {} }],
    },
    sshSettings: { serverAliveEnabled: false, serverAliveInterval: 10, serverAliveCountMax: 1 },
    presets: [{ id: 'p1', name: 'Terse', text: 'Be terse.', revision: 1, updatedAt: 0, usedBy: [] }],
    instructions: { 'claude-code': { text: 'claude rules' }, codex: { text: 'codex rules' } },
    cliSettings: { 'claude-code': { theme: 'dark' }, codex: { approval_policy: 'never' } },
    mcp: { 'claude-code': { github: { command: 'npx' } }, codex: { other: { command: 'x' } } },
    skills: {
      'shared-user:s': { provider: 'codex', source: 'shared-user', name: 's', files },
      'provider-user:c': { provider: 'claude-code', source: 'provider-user', name: 'c', files },
      'provider-user:x': { provider: 'codex', source: 'provider-user', name: 'x', files },
    },
    hosts: [{ alias: 'h', source: 'managed', agentAccess: false, managed: { alias: 'h', hostName: 'h', authMethod: 'key' } }],
  });
  const target = fakeBackend();
  const all = ['accounts', 'settings', 'mcp', 'skills', 'ssh'];
  const scope = { agents: ['claude-code'] };
  const [from, to] = await Promise.all([sync.collectConfigSync(source, all, scope), sync.collectConfigSync(target, all, scope)]);
  assert.deepEqual(from.items.map(i => i.key).sort(), [
    'accounts:claude-code:anthropic',
    'mcp:claude-code:github',
    'settings:cli:claude-code:theme',
    'settings:instructions:claude-code',
    'settings:preset:Terse',
    'skills:claude-code:c',
    'skills:shared:s',
  ]);
  assert.ok(!source.state.calls.length && !target.state.calls.length);
  const entries = sync.planConfigSync(from, to);
  const results = await sync.applyConfigSync(target, entries.filter(e => e.selected));
  assert.ok(results.every(r => r.ok));
  assert.deepEqual(target.state.providers.codex, [], 'another agent\'s accounts stay put');
  assert.deepEqual(target.state.mcp.codex, undefined);
  assert.equal(target.state.sshSettings.serverAliveInterval, 30, 'backend-wide settings stay put');

  // The same scope again finds nothing left to write.
  const again = sync.planConfigSync(
    await sync.collectConfigSync(source, all, scope),
    await sync.collectConfigSync(target, all, scope),
  );
  assert.deepEqual(again.filter(e => e.selected), []);
});

test('syncing accounts activates the source active provider on a fresh target, without overwriting existing selections', async () => {
  const source = fakeBackend({
    providers: {
      'claude-code': [
        { id: 'backup', name: 'Backup', settingsConfig: { env: { ANTHROPIC_AUTH_TOKEN: 'b' } } },
        { id: 'primary', name: 'Primary', settingsConfig: { env: { ANTHROPIC_AUTH_TOKEN: 'p' } } },
      ],
      pi: [
        { id: 'openrouter', name: 'OpenRouter', settingsConfig: { baseUrl: 'https://openrouter.ai/api/v1' } },
      ],
    },
    providerMeta: {
      'claude-code': { mode: 'exclusive', currentProviderId: 'primary', live: { kind: 'exclusive', configured: true, config: {}, matchesCurrent: true } },
      pi: {
        mode: 'additive',
        currentProviderId: 'openrouter',
        live: { kind: 'additive', providers: {}, selection: { providerId: 'openrouter', modelId: 'gpt-5' }, unmanagedProviders: [] },
      },
    },
  });

  // Fresh target: both exclusive and additive active providers are activated.
  const freshTarget = fakeBackend({
    providers: { 'claude-code': [], pi: [] },
    providerMeta: {
      'claude-code': { mode: 'exclusive', currentProviderId: null, live: { kind: 'exclusive', configured: false, config: null, matchesCurrent: false } },
      pi: { mode: 'additive', currentProviderId: null, live: { kind: 'additive', providers: {}, selection: null, unmanagedProviders: [] } },
    },
  });
  const { results } = await syncAll(source, freshTarget, ['accounts']);
  assert.ok(results.every(r => r.ok));
  assert.equal(freshTarget.state.providerMeta['claude-code'].currentProviderId, 'primary');
  assert.equal(freshTarget.state.providerMeta.pi.currentProviderId, 'openrouter');
  assert.deepEqual(
    freshTarget.state.calls.filter(([fn]) => fn === 'activateAgentProvider'),
    [
      ['activateAgentProvider', 'claude-code', 'primary', undefined],
      ['activateAgentProvider', 'pi', 'openrouter', 'gpt-5'],
    ],
  );

  // Target with an unmanaged live login (exclusive) or existing selection (additive): never overwritten.
  const configuredTarget = fakeBackend({
    providers: { 'claude-code': [], pi: [] },
    providerMeta: {
      'claude-code': { mode: 'exclusive', currentProviderId: null, live: { kind: 'exclusive', configured: true, config: { manual: true }, matchesCurrent: false } },
      pi: { mode: 'additive', currentProviderId: 'existing', live: { kind: 'additive', providers: {}, selection: { providerId: 'existing', modelId: 'm1' }, unmanagedProviders: [] } },
    },
  });
  const second = await syncAll(source, configuredTarget, ['accounts']);
  assert.ok(second.results.every(r => r.ok));
  assert.deepEqual(configuredTarget.state.calls.filter(([fn]) => fn === 'activateAgentProvider'), []);
});

test('SYNC-04: collectConfigSync fetches MCP and skills with bounded concurrency and mergeConfigSyncSnapshot preserves untouched categories', async () => {
  let activeMcp = 0;
  let peakMcp = 0;
  let activeSkills = 0;
  let peakSkills = 0;
  const backend = fakeBackend({
    mcp: {
      codex: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [
        `srv-${i}`,
        { command: `cmd-${i}` },
      ])),
    },
    skills: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [
      `${i < 2 ? 'shared-user' : 'provider-user'}:skill-${i}`,
      {
        provider: 'codex',
        name: `skill-${i}`,
        source: i < 2 ? 'shared-user' : 'provider-user',
        files: [{ path: 'SKILL.md', contentBase64: b64(`# skill ${i}`), executable: false }],
      },
    ])),
  });
  const origGetMcp = backend.api.getMcpServerConfig;
  backend.api.getMcpServerConfig = async (...args) => {
    activeMcp += 1;
    peakMcp = Math.max(peakMcp, activeMcp);
    await new Promise((r) => setTimeout(r, 10));
    try {
      return await origGetMcp(...args);
    } finally {
      activeMcp -= 1;
    }
  };
  const origGetBundle = backend.api.getSkillBundle;
  backend.api.getSkillBundle = async (...args) => {
    activeSkills += 1;
    peakSkills = Math.max(peakSkills, activeSkills);
    await new Promise((r) => setTimeout(r, 10));
    try {
      return await origGetBundle(...args);
    } finally {
      activeSkills -= 1;
    }
  };

  const full = await sync.collectConfigSync(backend, sync.CONFIG_SYNC_CATEGORIES);
  assert.ok(peakMcp > 1 && peakMcp <= 4, `expected bounded MCP concurrency (2..4), got ${peakMcp}`);
  assert.ok(peakSkills > 1 && peakSkills <= 4, `expected bounded skill concurrency (2..4), got ${peakSkills}`);
  // Shared skill-0 was deduplicated across codex and claude-code.
  const skillKeys = full.items.filter(i => i.category === 'skills').map(i => i.key);
  assert.equal(skillKeys.filter(k => k === 'skills:shared:skill-0').length, 1);

  // Partial refresh of settings merges cleanly while preserving skills & MCP untouched.
  backend.state.sshSettings = { ...backend.state.sshSettings, serverAliveInterval: 45 };
  const partial = await sync.collectConfigSync(backend, ['settings']);
  const merged = sync.mergeConfigSyncSnapshot(full, partial);
  assert.equal(merged.items.filter(i => i.category === 'skills').length, full.items.filter(i => i.category === 'skills').length);
  assert.equal(merged.items.filter(i => i.category === 'mcp').length, full.items.filter(i => i.category === 'mcp').length);
  const sshItem = merged.items.find(i => i.key === 'settings:sshSettings');
  assert.equal(sshItem.payload.value.serverAliveInterval, 45);
});

test('SYNC-04: item read failure preserves sibling items, keeps concurrency <= 4 across providers, retries shared skill on next provider, blocks unreadable target items from becoming new, and preserves baseline', async () => {
  let active = 0;
  let peak = 0;
  const source = fakeBackend({
    mcp: {
      codex: { a: { command: 'a' }, b: { command: 'b' }, c: { command: 'c' } },
      'claude-code': { d: { command: 'd' }, e: { command: 'e' } },
    },
    skills: {
      'shared-user:shared-1': {
        provider: 'codex',
        name: 'shared-1',
        source: 'shared-user',
        files: [{ path: 'SKILL.md', contentBase64: b64('# shared'), executable: false }],
      },
      'provider-user:p1': {
        provider: 'codex',
        name: 'p1',
        source: 'provider-user',
        files: [{ path: 'SKILL.md', contentBase64: b64('# p1'), executable: false }],
      },
    },
  });

  // Target has the exact same items, except codex MCP `b` fails and codex's
  // read of shared-1 fails (while claude-code succeeds reading shared-1).
  const target = fakeBackend({
    mcp: {
      codex: { a: { command: 'a' }, b: { command: 'b-existing' }, c: { command: 'c' } },
      'claude-code': { d: { command: 'd' }, e: { command: 'e' } },
    },
    skills: {
      'shared-user:shared-1': {
        provider: 'codex',
        name: 'shared-1',
        source: 'shared-user',
        files: [{ path: 'SKILL.md', contentBase64: b64('# shared'), executable: false }],
      },
      'provider-user:p1': {
        provider: 'codex',
        name: 'p1',
        source: 'provider-user',
        files: [{ path: 'SKILL.md', contentBase64: b64('# p1'), executable: false }],
      },
    },
  });

  const origGetMcp = target.api.getMcpServerConfig;
  target.api.getMcpServerConfig = async (provider, ws, resourceId) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise(r => setTimeout(r, resourceId.endsWith('-b') ? 5 : 15));
    try {
      if (provider === 'codex' && resourceId.endsWith('-b')) {
        throw new Error('mcp b unreadable');
      }
      return await origGetMcp(provider, ws, resourceId);
    } finally {
      active -= 1;
    }
  };
  const origGetBundle = target.api.getSkillBundle;
  target.api.getSkillBundle = async (provider, ws, resourceId) => {
    // claude-code runs before codex: fail shared-1 on claude-code so codex must retry & recover it.
    if (provider === 'claude-code' && resourceId.includes('shared-1')) {
      throw new Error('transient claude-code error on shared skill');
    }
    return origGetBundle(provider, ws, resourceId);
  };

  const [sourceSnap, targetSnap] = await Promise.all([
    sync.collectConfigSync(source, ['mcp', 'skills']),
    sync.collectConfigSync(target, ['mcp', 'skills']),
  ]);

  // Global concurrency stayed <= 4 even when `b` rejected early while siblings were running.
  assert.ok(peak <= 4, `expected concurrency <= 4 across failure, got ${peak}`);
  // Sibling MCP items `d`, `e`, `a`, `c` were preserved in provider+input order despite `b` failing.
  assert.deepEqual(
    targetSnap.items.filter(i => i.category === 'mcp').map(i => i.key),
    ['mcp:claude-code:d', 'mcp:claude-code:e', 'mcp:codex:a', 'mcp:codex:c'],
  );
  // Shared skill failed on claude-code but recovered via codex and cleared its transient error.
  assert.ok(targetSnap.items.some(i => i.key === 'skills:shared:shared-1'));
  assert.equal(targetSnap.errors.some(e => e.itemKey === 'skills:shared:shared-1'), false);

  // Plan must mark unreadable target MCP `b` as `blocked` (`targetUnreadable`), NOT `new` / selected!
  const plan = sync.planConfigSync(sourceSnap, targetSnap, {});
  const entryB = plan.find(e => e.key === 'mcp:codex:b');
  assert.equal(entryB.status, 'blocked');
  assert.equal(entryB.blocked?.code, 'targetUnreadable');
  assert.equal(entryB.selected, false);
  assert.equal(plan.find(e => e.key === 'mcp:codex:a').status, 'same');
  assert.equal(plan.find(e => e.key === 'skills:shared:shared-1').status, 'same');

  // Partial refresh with failure preserves prior snapshot for the unreadable item,
  // still blocks it in the plan, and does NOT advance baseline.
  const prevTargetSnap = await sync.collectConfigSync(source, ['mcp', 'skills']);
  const merged = sync.mergeConfigSyncSnapshot(prevTargetSnap, targetSnap);
  assert.ok(merged.items.some(i => i.key === 'mcp:codex:b'), 'prior snapshot for unreadable item preserved');
  assert.ok(merged.errors.some(e => e.itemKey === 'mcp:codex:b'), 'read error retained');
  const mergedPlan = sync.planConfigSync(sourceSnap, merged, {});
  assert.equal(mergedPlan.find(e => e.key === 'mcp:codex:b').status, 'blocked');

  const oldBaseline = { 'mcp:codex:b': { source: 'old-s', target: 'old-t' } };
  const nextBaseline = sync.nextConfigSyncBaseline(
    oldBaseline,
    [{ ...entryB, status: 'update' }],
    [{ key: 'mcp:codex:b', ok: true }],
    merged,
  );
  assert.deepEqual(nextBaseline['mcp:codex:b'], oldBaseline['mcp:codex:b']);
});

test('SYNC-04: catalog-listed target items whose detail returns 404/405 stay blocked (never new) and parallel source+target detail fetches stay <= 4', async () => {
  const methodNotAllowed = () => ConnectionError.apiRequestFailed(405, 'METHOD_NOT_ALLOWED', 'method not allowed');
  const skillFile = [{ path: 'SKILL.md', contentBase64: b64('# s'), executable: false }];
  const source = fakeBackend({
    mcp: {
      codex: {
        ghost404: { command: 'ghost-404' },
        ghost405: { command: 'ghost-405' },
        ok1: { command: 'ok1' },
        ok2: { command: 'ok2' },
        ok3: { command: 'ok3' },
      },
    },
    skills: {
      'provider-user:s404': { provider: 'codex', name: 's404', source: 'provider-user', files: skillFile },
      'provider-user:s405': { provider: 'codex', name: 's405', source: 'provider-user', files: skillFile },
    },
  });
  const target = fakeBackend({
    mcp: {
      codex: {
        ghost404: { command: 'existing-404' },
        ghost405: { command: 'existing-405' },
        ok1: { command: 'ok1' },
        ok2: { command: 'ok2' },
        ok3: { command: 'ok3' },
      },
    },
    skills: {
      'provider-user:s404': { provider: 'codex', name: 's404', source: 'provider-user', files: skillFile },
      'provider-user:s405': { provider: 'codex', name: 's405', source: 'provider-user', files: skillFile },
    },
  });

  let activeDetails = 0;
  let peakDetails = 0;
  const wrapConcurrency = (fn) => async (...args) => {
    activeDetails += 1;
    peakDetails = Math.max(peakDetails, activeDetails);
    await new Promise((r) => setTimeout(r, 10));
    try {
      return await fn(...args);
    } finally {
      activeDetails -= 1;
    }
  };
  source.api.getMcpServerConfig = wrapConcurrency(source.api.getMcpServerConfig);
  source.api.getSkillBundle = wrapConcurrency(source.api.getSkillBundle);
  source.api.getSkillResource = wrapConcurrency(source.api.getSkillResource);
  const origTargetMcp = target.api.getMcpServerConfig;
  target.api.getMcpServerConfig = wrapConcurrency(async (provider, ws, resourceId) => {
    if (resourceId.endsWith('-ghost404')) throw notFound();
    if (resourceId.endsWith('-ghost405')) throw methodNotAllowed();
    return origTargetMcp(provider, ws, resourceId);
  });
  const origTargetBundle = target.api.getSkillBundle;
  target.api.getSkillBundle = wrapConcurrency(async (provider, ws, resourceId) => {
    if (resourceId.includes('s404')) throw notFound();
    if (resourceId.includes('s405')) throw methodNotAllowed();
    return origTargetBundle(provider, ws, resourceId);
  });
  const origTargetResource = target.api.getSkillResource;
  target.api.getSkillResource = wrapConcurrency(async (provider, ws, resourceId) => {
    if (resourceId.includes('s404')) throw notFound();
    if (resourceId.includes('s405')) throw methodNotAllowed();
    return origTargetResource(provider, ws, resourceId);
  });

  const [sourceSnap, targetSnap] = await Promise.all([
    sync.collectConfigSync(source, ['mcp', 'skills']),
    sync.collectConfigSync(target, ['mcp', 'skills']),
  ]);

  assert.ok(peakDetails <= 4, `expected combined source+target detail concurrency <= 4, got ${peakDetails}`);
  const errorKeys = new Set(targetSnap.errors.map(e => e.itemKey));
  assert.ok(errorKeys.has('mcp:codex:ghost404'));
  assert.ok(errorKeys.has('mcp:codex:ghost405'));
  assert.ok(errorKeys.has('skills:codex:s404'));
  assert.ok(errorKeys.has('skills:codex:s405'));

  const plan = sync.planConfigSync(sourceSnap, targetSnap, {});
  for (const key of ['mcp:codex:ghost404', 'mcp:codex:ghost405', 'skills:codex:s404', 'skills:codex:s405']) {
    const entry = plan.find(e => e.key === key);
    assert.equal(entry?.status, 'blocked', `${key} must be blocked, not new`);
    assert.equal(entry?.blocked?.code, 'targetUnreadable', `${key} must report targetUnreadable`);
    assert.equal(entry?.selected, false, `${key} must not be selected by default`);
  }
});

test('SYNC-04: direct semaphore handoff keeps peak <= 4 even under deterministic same-microtask interleaving (A:5 + B:4)', async () => {
  const backendA = fakeBackend({
    mcp: {
      codex: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`a${i + 1}`, { command: `a${i + 1}` }])),
    },
  });
  const backendB = fakeBackend({
    mcp: {
      codex: Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`b${i + 1}`, { command: `b${i + 1}` }])),
    },
  });

  let active = 0;
  let peak = 0;
  const gates = [];
  const origA = backendA.api.getMcpServerConfig;
  const origB = backendB.api.getMcpServerConfig;
  const install = (backend, orig) => {
    backend.api.getMcpServerConfig = async (...args) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => gates.push(resolve));
      try {
        return await orig(...args);
      } finally {
        active -= 1;
      }
    };
  };
  install(backendA, origA);
  install(backendB, origB);

  const runA = sync.collectConfigSync(backendA, ['mcp']);
  for (let i = 0; i < 20 && gates.length < 4; i += 1) await Promise.resolve();
  assert.equal(active, 4, 'A fills all 4 detail slots while A5 waits');
  assert.equal(gates.length, 4);

  // Release A1 and A2 in the same turn while simultaneously starting B (which tries to acquire slots).
  const runB = sync.collectConfigSync(backendB, ['mcp']);
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  gates.shift()();
  gates.shift()();
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  assert.ok(peak <= 4, `direct slot handoff must never spike past 4; got ${peak}`);

  // Drain all remaining gates in waves so every queued item completes.
  while (gates.length > 0) {
    const batch = gates.splice(0, gates.length);
    for (const release of batch) release();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  }
  const [snapA, snapB] = await Promise.all([runA, runB]);
  assert.equal(snapA.items.length, 5);
  assert.equal(snapB.items.length, 4);
  assert.equal(peak, 4, `expected exact peak concurrency 4, got ${peak}`);
});
