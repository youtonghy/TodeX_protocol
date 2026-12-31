import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { ConnectionError } from './connectionError';
import { fitAgentOutputFilter, type AgentOutputFilter, type ManagedHost, type SshKey } from './ssh';
import {
  AGENT_PROVIDER_TRANSFER_FORMAT,
  agentPresetsStoreAvatars,
  MANAGED_PROVIDER_AGENTS,
  type AgentPreset,
  type AgentPresetInput,
  type CliSettingsProvider,
  type InstructionPreset,
  type ManagedProviderAgent,
  type ProviderKind,
  type SkillBundleFile,
  type SkillCatalogDescriptor,
  type V2ApiClient,
} from './v2';

/**
 * One-way, incremental configuration sync between two paired backends.
 *
 * The client reads the source backend, reads the target backend, and writes
 * only items whose content differs. Items are matched by portable keys (agent +
 * provider id, CLI + MCP name, skill source + name, SSH alias, ...), never by
 * backend resource ids, which hash host paths. A per-pair baseline of content
 * hashes from the last sync tells "only the source changed" apart from "the
 * target was edited too", so target-side edits are never overwritten silently.
 * Nothing is ever deleted on the target. SSH sync carries managed key-auth
 * hosts only; private keys never leave a backend, so the target must already
 * hold a key with the same fingerprint.
 */

export const CONFIG_SYNC_CATEGORIES = ['accounts', 'settings', 'mcp', 'skills', 'ssh'] as const;

export type ConfigSyncCategory = (typeof CONFIG_SYNC_CATEGORIES)[number];

export type ConfigSyncItemKind =
  | 'agentProvider'
  | 'sshSettings'
  | 'outputFilter'
  | 'agentLocal'
  | 'historyCleanup'
  | 'instructionPreset'
  | 'agentPreset'
  | 'cliInstructions'
  | 'cliSetting'
  | 'mcpServer'
  | 'skill'
  | 'sshHost';

export type ConfigSyncWarning =
  /** The config names a path under a user's home directory, which may not exist on the target. */
  | 'absolutePath'
  /** Symlinks or special files in the skill directory are not synced. */
  | 'skillFilesSkipped'
  /** The source daemon predates skill bundles; only `SKILL.md` is synced. */
  | 'skillContentOnly';

export type ConfigSyncBlockCode =
  /** Password-auth hosts are never synced. */
  | 'passwordAuth'
  /** The source host's identity file is not a key the source backend lists. */
  | 'unknownIdentity'
  /** The target has no private key with the host key's fingerprint. */
  | 'missingKey'
  /** Reading the target's existing item or catalog failed, so its state is unknown. */
  | 'targetUnreadable';

export type ConfigSyncBlock = { code: ConfigSyncBlockCode; detail?: string };

export type ConfigSyncItem = {
  /** Portable identity, stable across backends. */
  key: string;
  category: ConfigSyncCategory;
  kind: ConfigSyncItemKind;
  /** Agent, CLI or provider the item belongs to; empty for backend-wide items. */
  group: string;
  /** User-visible name: provider, preset, MCP server, skill or host name, or a settings key. */
  label: string;
  /** Content hash; secrets are only ever hashed, never stored. */
  hash: string;
  /** What `applyConfigSync` writes. Holds secrets in clear: keep in memory only. */
  payload: unknown;
  warnings: ConfigSyncWarning[];
  blocked?: ConfigSyncBlock;
};

export type ConfigSyncError = {
  category: ConfigSyncCategory;
  scope: string;
  message: string;
  /** Set when a single item failed to load; omitted for whole-scope failures. */
  itemKey?: string;
};

export type ConfigSyncSnapshot = {
  categories: ConfigSyncCategory[];
  items: ConfigSyncItem[];
  errors: ConfigSyncError[];
  /** Keys on this backend, used to check that a synced host's key exists. */
  sshKeys?: SshKey[];
};

export type ConfigSyncApi = Pick<
  V2ApiClient,
  | 'exportAgentProviders'
  | 'importAgentProviders'
  | 'getSshSettings'
  | 'setSshSettings'
  | 'getAgentOutputFilter'
  | 'setAgentOutputFilter'
  | 'getAgentLocal'
  | 'setAgentLocal'
  | 'getHistoryCleanupPolicy'
  | 'updateHistoryCleanupPolicy'
  | 'listInstructionPresets'
  | 'createInstructionPreset'
  | 'updateInstructionPreset'
  | 'listAgentPresets'
  | 'createAgentPreset'
  | 'updateAgentPreset'
  | 'getCliInstructions'
  | 'writeCliInstructions'
  | 'setCliInstructionsSource'
  | 'getCliSettings'
  | 'patchCliSettings'
  | 'listMcpCatalog'
  | 'getMcpServerConfig'
  | 'createMcpServer'
  | 'updateMcpServer'
  | 'listSkillCatalog'
  | 'getSkillResource'
  | 'getSkillBundle'
  | 'replaceSkillBundle'
  | 'createSkillBundle'
  | 'createSkill'
  | 'updateSkill'
  | 'listSshHosts'
  | 'listSshKeys'
  | 'createSshHost'
  | 'updateSshHost'
> & Partial<Pick<V2ApiClient, 'listAgentProviders' | 'activateAgentProvider'>>;

/**
 * Narrows a collection to what conversations with `agents` use: their accounts,
 * CLI settings and instructions, user MCP servers and user skills (shared ones
 * included), plus instruction and agent presets. Backend-wide settings (SSH,
 * output filter, agent-local, history cleanup) and other agents' items are left
 * out. Collect both sides with the same scope, or `planConfigSync` compares
 * unlike sets.
 */
export type ConfigSyncScope = { agents: readonly ProviderKind[] };

export type ConfigSyncBackend = {
  api: ConfigSyncApi;
  /** A workspace path that exists on this backend; catalog routes require one even for user scope. */
  workspace: string;
};

/** Providers whose user-scope MCP servers and skills are synced. */
export const CONFIG_SYNC_CATALOG_PROVIDERS: ProviderKind[] = [
  'claude-code',
  'codex',
  'pi',
  'devin',
  'antigravity',
  'deepseek-harness',
  'omp',
];

/** CLIs whose settings file and global instructions are synced. DeepSeek Harness's
 * settings are a YAML patch layer owned by its accounts and MCP rows, so only its
 * instructions sync. */
const INSTRUCTION_PROVIDERS: CliSettingsProvider[] = ['claude-code', 'codex', 'pi', 'deepseek-harness'];
const SETTINGS_FILE_PROVIDERS: CliSettingsProvider[] = ['claude-code', 'codex', 'pi'];

/**
 * Settings-file keys left alone: account fields (owned by CLI account profiles)
 * and MCP tables (synced as MCP servers), plus host-specific state.
 */
export const CLI_SETTINGS_EXCLUDED_KEYS: Record<CliSettingsProvider, readonly string[]> = {
  'claude-code': ['env', 'model', 'apiKeyHelper', 'mcpServers', 'enabledMcpjsonServers', 'disabledMcpjsonServers'],
  codex: ['model', 'model_provider', 'model_providers', 'profile', 'profiles', 'mcp_servers', 'projects'],
  pi: ['defaultProvider', 'defaultModel', 'packages'],
  'deepseek-harness': [],
};

// --- Hashing ---------------------------------------------------------------

/** JSON with object keys sorted and `undefined` dropped, so equal content hashes equally. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .filter(key => record[key] !== undefined)
    .sort()
    .map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${entries.join(',')}}`;
}

export function configSyncHash(value: unknown): string {
  return bytesToHex(sha256(utf8ToBytes(`todex.config-sync.v1\0${canonicalJson(value)}`)));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * RFC 7386 merge patch turning `from` into `to`: removed keys become `null`,
 * nested objects are diffed, anything else is replaced.
 */
export function mergePatchBetween(from: unknown, to: unknown): unknown {
  if (!isPlainObject(from) || !isPlainObject(to)) return to;
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(from)) {
    if (!(key in to)) patch[key] = null;
  }
  for (const [key, value] of Object.entries(to)) {
    if (canonicalJson(from[key]) === canonicalJson(value)) continue;
    patch[key] = key in from ? mergePatchBetween(from[key], value) : value;
  }
  return patch;
}

const HOME_PATH = /^(?:\/home\/|\/Users\/|\/root(?:\/|$)|[A-Za-z]:[\\/]Users[\\/])/;

/** True when any string in `value` is an absolute path under a user's home directory. */
export function mentionsHomePath(value: unknown): boolean {
  if (typeof value === 'string') return HOME_PATH.test(value);
  if (Array.isArray(value)) return value.some(mentionsHomePath);
  if (isPlainObject(value)) return Object.values(value).some(mentionsHomePath);
  return false;
}

function errorMessage(error: unknown): string {
  if (error instanceof ConnectionError) return error.userMessage || error.message;
  return error instanceof Error ? error.message : String(error);
}

function isNotFound(error: unknown): boolean {
  return error instanceof ConnectionError && (error.httpStatus === 404 || error.httpStatus === 405);
}

function utf8ToBase64(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToUtf8(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new TextDecoder().decode(bytes);
}

function item(
  category: ConfigSyncCategory,
  kind: ConfigSyncItemKind,
  key: string,
  group: string,
  label: string,
  hashed: unknown,
  payload: unknown,
  warnings: ConfigSyncWarning[] = [],
  blocked?: ConfigSyncBlock,
): ConfigSyncItem {
  return { key, category, kind, group, label, hash: configSyncHash(hashed), payload, warnings, ...(blocked ? { blocked } : {}) };
}

// --- Payloads ----------------------------------------------------------------

type ProviderPayload = {
  agent: ManagedProviderAgent;
  provider: Record<string, unknown> & { id: string };
  /** True when this profile is currently active on the source backend (excluded from the item hash). */
  activeOnSource?: boolean;
  /** Selected model id on the source backend for additive agents, when active. */
  activeModelId?: string;
};
type ValuePayload = { value: unknown };
type PresetPayload = { name: string; text: string };
type AgentPresetPayload = AgentPresetInput;
type InstructionsPayload = { provider: CliSettingsProvider; text: string; presetName: string | null };
type CliSettingPayload = { provider: CliSettingsProvider; key: string; value: unknown };
type McpPayload = { provider: ProviderKind; name: string; config: unknown };
type SkillPayload = { provider: ProviderKind; source: string; name: string; files: SkillBundleFile[]; contentOnly: boolean };
type SshHostPayload = { host: ManagedHost; fingerprint: string | null };

// --- Collect ------------------------------------------------------------------

type Collector = (backend: ConfigSyncBackend, snapshot: ConfigSyncSnapshot, scope?: ConfigSyncScope) => Promise<void>;

function scoped<T extends string>(all: readonly T[], scope: ConfigSyncScope | undefined): T[] {
  return scope ? all.filter(agent => (scope.agents as readonly string[]).includes(agent)) : [...all];
}

async function attempt(
  snapshot: ConfigSyncSnapshot,
  category: ConfigSyncCategory,
  scope: string,
  work: () => Promise<void>,
): Promise<void> {
  try {
    await work();
  } catch (error) {
    // A route the daemon does not have is a category it cannot sync, not a failure.
    if (isNotFound(error)) return;
    snapshot.errors.push({ category, scope, message: errorMessage(error) });
  }
}

const collectAccounts: Collector = async ({ api }, snapshot, scope) => {
  const agents = scoped(MANAGED_PROVIDER_AGENTS, scope);
  let activeByAgent: Partial<Record<ManagedProviderAgent, { id: string; modelId?: string }>> = {};
  if (agents.length && api.listAgentProviders) {
    try {
      const response = await api.listAgentProviders(agents.length === 1 ? agents[0] : undefined);
      for (const agent of agents) {
        const bucket = response.agents?.[agent];
        if (!bucket?.currentProviderId) continue;
        const modelId = bucket.live?.kind === 'additive'
          && bucket.live.selection?.providerId === bucket.currentProviderId
          ? bucket.live.selection.modelId || undefined
          : undefined;
        activeByAgent[agent] = { id: bucket.currentProviderId, ...(modelId ? { modelId } : {}) };
      }
    } catch (error) {
      if (!isNotFound(error)) {
        // Active-selection metadata is advisory: account export still proceeds.
      }
    }
  }
  for (const agent of agents) {
    await attempt(snapshot, 'accounts', agent, async () => {
      const transfer = await api.exportAgentProviders(agent);
      const active = activeByAgent[agent];
      for (const provider of transfer.providers) {
        const isActive = active?.id === provider.id;
        snapshot.items.push(item(
          'accounts', 'agentProvider', `accounts:${agent}:${provider.id}`, agent, provider.name,
          provider, {
            agent,
            provider,
            ...(isActive ? { activeOnSource: true, ...(active.modelId ? { activeModelId: active.modelId } : {}) } : {}),
          } satisfies ProviderPayload,
        ));
      }
    });
  }
};

/**
 * Default-valued fields (`acceptNewHostKeys: true`, `pqKexPolicy: 'prefer'`)
 * are the default on backends that know them and behaviour-free absences on
 * those that do not, so they are left out: the two then compare equal, and a
 * write never sends an older backend a field its strict settings body would
 * reject.
 */
function withoutDefaultSshSettings<T extends { acceptNewHostKeys?: boolean; pqKexPolicy?: string }>(settings: T): T {
  const copy = { ...settings };
  if (copy.acceptNewHostKeys === true) delete copy.acceptNewHostKeys;
  if (copy.pqKexPolicy === 'prefer') delete copy.pqKexPolicy;
  return copy;
}

const collectSettings: Collector = async ({ api }, snapshot, scope) => {
  const backendWide: Array<[ConfigSyncItemKind, () => Promise<unknown>]> = scope ? [] : [
    ['sshSettings', async () => withoutDefaultSshSettings(await api.getSshSettings())],
    ['outputFilter', () => api.getAgentOutputFilter()],
    ['agentLocal', () => api.getAgentLocal()],
    ['historyCleanup', async () => (await api.getHistoryCleanupPolicy()).policy],
  ];
  for (const [kind, read] of backendWide) {
    await attempt(snapshot, 'settings', kind, async () => {
      const value = await read();
      snapshot.items.push(item('settings', kind, `settings:${kind}`, '', kind, value, { value } satisfies ValuePayload));
    });
  }

  let presets: InstructionPreset[] = [];
  await attempt(snapshot, 'settings', 'instructionPresets', async () => {
    presets = (await api.listInstructionPresets()).presets;
    const seen = new Set<string>();
    for (const preset of presets) {
      if (seen.has(preset.name)) continue;
      seen.add(preset.name);
      const payload: PresetPayload = { name: preset.name, text: preset.text };
      snapshot.items.push(item('settings', 'instructionPreset', `settings:preset:${preset.name}`, '', preset.name, payload, payload));
    }
  });

  await attempt(snapshot, 'settings', 'agentPresets', async () => {
    const seen = new Set<string>();
    for (const preset of (await api.listAgentPresets()).presets) {
      // Names are unique case-insensitively on a backend, so they match that way across backends.
      const name = agentPresetKey(preset.name);
      if (seen.has(name)) continue;
      seen.add(name);
      const payload = agentPresetPayload(preset);
      snapshot.items.push(item('settings', 'agentPreset', `settings:agentPreset:${name}`, '', preset.name, payload, payload));
    }
  });

  for (const provider of scoped(INSTRUCTION_PROVIDERS, scope)) {
    await attempt(snapshot, 'settings', `${provider} instructions`, async () => {
      const document = await api.getCliInstructions(provider);
      if (!document.exists) return;
      const preset = document.presetId && !document.drifted
        ? presets.find(candidate => candidate.id === document.presetId)
        : undefined;
      const payload: InstructionsPayload = { provider, text: document.text, presetName: preset?.name ?? null };
      snapshot.items.push(item(
        'settings', 'cliInstructions', `settings:instructions:${provider}`, provider, provider,
        { text: payload.text, presetName: payload.presetName }, payload,
      ));
    });
  }

  for (const provider of scoped(SETTINGS_FILE_PROVIDERS, scope)) {
    await attempt(snapshot, 'settings', `${provider} settings`, async () => {
      const document = await api.getCliSettings(provider);
      if (!document.exists) return;
      if (!document.settings) throw new Error(document.parseError ?? `${document.path} does not parse`);
      const excluded = new Set(CLI_SETTINGS_EXCLUDED_KEYS[provider]);
      for (const [key, value] of Object.entries(document.settings)) {
        if (excluded.has(key)) continue;
        const payload: CliSettingPayload = { provider, key, value };
        snapshot.items.push(item(
          'settings', 'cliSetting', `settings:cli:${provider}:${key}`, provider, key, value, payload,
          mentionsHomePath(value) ? ['absolutePath'] : [],
        ));
      }
    });
  }
};

function agentPresetKey(name: string): string {
  return name.trim().toLowerCase();
}

function agentPresetPayload(preset: AgentPreset): AgentPresetPayload {
  return {
    name: preset.name,
    description: preset.description,
    systemPrompt: preset.systemPrompt,
    agent: preset.agent,
    model: preset.model,
    reasoningEffort: preset.reasoningEffort,
    ...(preset.avatar ? { avatar: preset.avatar } : {}),
  };
}

const CONFIG_SYNC_CONCURRENCY = 4;

type SettledResult<R> = { ok: true; value: R } | { ok: false; error: unknown };

/** Shared lightweight semaphore capping concurrent MCP/skill detail fetches
 * across parallel `collectConfigSync` calls (e.g. source + target). */
let detailInFlight = 0;
const detailWaiters: Array<() => void> = [];

async function withDetailSlot<R>(task: () => Promise<R>): Promise<R> {
  if (detailInFlight < CONFIG_SYNC_CONCURRENCY) {
    detailInFlight += 1;
  } else {
    await new Promise<void>((resolve) => detailWaiters.push(resolve));
  }
  try {
    return await task();
  } finally {
    const next = detailWaiters.shift();
    if (next) next();
    else detailInFlight -= 1;
  }
}

/** Runs `worker` over `items` with at most `concurrency` in flight (and bounded
 * globally by `withDetailSlot`), always waiting for every worker to settle and
 * capturing errors per item so one failure never drops sibling results or
 * overlaps with the next batch. */
async function settleWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<SettledResult<R>[]> {
  if (items.length === 0) return [];
  const results = new Array<SettledResult<R>>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;
  const run = async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      try {
        results[index] = { ok: true, value: await withDetailSlot(() => worker(items[index], index)) };
      } catch (error) {
        results[index] = { ok: false, error };
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, run));
  return results;
}

const collectMcp: Collector = async ({ api, workspace }, snapshot, scope) => {
  for (const provider of scoped(CONFIG_SYNC_CATALOG_PROVIDERS, scope)) {
    await attempt(snapshot, 'mcp', provider, async () => {
      const catalog = await api.listMcpCatalog(provider, workspace);
      if (catalog.editable === false) return;
      const seen = new Set<string>();
      const targets = catalog.servers.filter((server) => {
        if (server.scope !== 'user' || seen.has(server.name)) return false;
        seen.add(server.name);
        return true;
      });
      const settled = await settleWithConcurrency(targets, CONFIG_SYNC_CONCURRENCY, async (server) => {
        const { config } = await api.getMcpServerConfig(provider, workspace, server.resourceId);
        const payload: McpPayload = { provider, name: server.name, config };
        return item(
          'mcp', 'mcpServer', `mcp:${provider}:${server.name}`, provider, server.name, config, payload,
          mentionsHomePath(config) ? ['absolutePath'] : [],
        );
      });
      for (let i = 0; i < settled.length; i++) {
        const result = settled[i];
        if (result.ok) {
          snapshot.items.push(result.value);
        } else {
          // The catalog already listed this server; any detail read failure
          // (including 404/405) makes the target item unreadable rather than
          // absent, so planning must never classify it as a writable `new` item.
          const server = targets[i];
          snapshot.errors.push({
            category: 'mcp',
            scope: `${provider}:${server.name}`,
            itemKey: `mcp:${provider}:${server.name}`,
            message: errorMessage(result.error),
          });
        }
      }
    });
  }
};

const SYNCED_SKILL_SOURCES = new Set(['shared-user', 'provider-user']);

function skillKey(provider: ProviderKind, skill: { source: string; name: string }): string {
  // Shared skills live in one directory every provider lists.
  return skill.source === 'shared-user' ? `skills:shared:${skill.name}` : `skills:${provider}:${skill.name}`;
}

function sortedFiles(files: SkillBundleFile[]): SkillBundleFile[] {
  return [...files]
    .map(file => ({ path: file.path, contentBase64: file.contentBase64, executable: Boolean(file.executable) }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

const collectSkills: Collector = async ({ api, workspace }, snapshot, scope) => {
  // Only keys whose bundle/content was actually read are marked seen, so a
  // failed shared-skill read on one provider can still succeed on another.
  const seen = new Set<string>();
  for (const provider of scoped(CONFIG_SYNC_CATALOG_PROVIDERS, scope)) {
    await attempt(snapshot, 'skills', provider, async () => {
      const catalog = await api.listSkillCatalog(provider, workspace);
      if (catalog.editable === false) return;
      const providerSeen = new Set<string>();
      const targets: Array<{ key: string; skill: typeof catalog.skills[number] }> = [];
      for (const skill of catalog.skills) {
        // Built-in skills are reinstalled by their CLI; copying them would fork its copy.
        if (skill.scope !== 'user' || skill.builtIn || !SYNCED_SKILL_SOURCES.has(skill.source)) continue;
        const key = skillKey(provider, skill);
        if (seen.has(key) || providerSeen.has(key)) continue;
        providerSeen.add(key);
        targets.push({ key, skill });
      }
      const settled = await settleWithConcurrency(targets, CONFIG_SYNC_CONCURRENCY, async ({ key, skill }) => {
        const warnings: ConfigSyncWarning[] = [];
        let files: SkillBundleFile[];
        let contentOnly = false;
        try {
          const bundle = await api.getSkillBundle(provider, workspace, skill.resourceId);
          files = bundle.files;
          if (bundle.skipped?.length) warnings.push('skillFilesSkipped');
        } catch (error) {
          if (!isNotFound(error)) throw error;
          const { content } = await api.getSkillResource(provider, workspace, skill.resourceId);
          files = [{ path: 'SKILL.md', contentBase64: utf8ToBase64(content) }];
          contentOnly = true;
          warnings.push('skillContentOnly');
        }
        files = sortedFiles(files);
        const payload: SkillPayload = { provider, source: skill.source, name: skill.name, files, contentOnly };
        return item(
          'skills', 'skill', key, skill.source === 'shared-user' ? 'shared' : provider, skill.name,
          files, payload, warnings,
        );
      });
      for (let i = 0; i < settled.length; i++) {
        const result = settled[i];
        const { key, skill } = targets[i];
        if (result.ok) {
          seen.add(key);
          // A shared skill recovered via a later provider clears any prior failure for that key.
          for (let j = snapshot.errors.length - 1; j >= 0; j--) {
            if (snapshot.errors[j].itemKey === key) snapshot.errors.splice(j, 1);
          }
          snapshot.items.push(result.value);
        } else {
          // The catalog already listed this skill (and bundle 404 already fell
          // back to `getSkillResource`); any final detail failure, including
          // 404/405, marks the item unreadable so planning will not overwrite it.
          snapshot.errors.push({
            category: 'skills',
            scope: `${provider}:${skill.name}`,
            itemKey: key,
            message: errorMessage(result.error),
          });
        }
      }
    });
  }
};

function keyForHost(alias: string, identityFile: string | undefined, keys: SshKey[]): SshKey | undefined {
  const withPrivate = keys.filter(key => key.privateKeyPath);
  const byUse = withPrivate.find(key => key.usedBy.includes(alias));
  if (byUse) return byUse;
  if (!identityFile) return undefined;
  const base = identityFile.split(/[\\/]/).pop();
  return withPrivate.find(key => key.privateKeyPath === identityFile || key.name === base);
}

const collectSsh: Collector = async ({ api }, snapshot, scope) => {
  // SSH hosts belong to the backend, not to an agent.
  if (scope) return;
  await attempt(snapshot, 'ssh', 'hosts', async () => {
    const [{ hosts }, { keys }] = await Promise.all([api.listSshHosts(), api.listSshKeys()]);
    snapshot.sshKeys = keys;
    for (const host of hosts) {
      const managed = host.managed;
      if (host.source !== 'managed' || !managed) continue;
      const key = `ssh:${managed.alias}`;
      if (managed.authMethod === 'password') {
        snapshot.items.push(item('ssh', 'sshHost', key, '', managed.alias, null, null, [], { code: 'passwordAuth' }));
        continue;
      }
      const { identityFile, ...portable } = managed;
      const identity = identityFile ? keyForHost(managed.alias, identityFile, keys) : undefined;
      const fingerprint = identity?.fingerprint ?? null;
      const payload: SshHostPayload = { host: managed, fingerprint };
      // Hosts compare by key fingerprint, not by path: each backend has its own `~/.ssh`.
      snapshot.items.push(item(
        'ssh', 'sshHost', key, '', managed.alias, { ...portable, authMethod: 'key', identity: fingerprint }, payload, [],
        identityFile && !identity ? { code: 'unknownIdentity', detail: identityFile } : undefined,
      ));
    }
  });
};

const COLLECTORS: Record<ConfigSyncCategory, Collector> = {
  accounts: collectAccounts,
  settings: collectSettings,
  mcp: collectMcp,
  skills: collectSkills,
  ssh: collectSsh,
};

/** Reads every syncable item of `categories` from one backend, narrowed to `scope` when given. */
export async function collectConfigSync(
  backend: ConfigSyncBackend,
  categories: readonly ConfigSyncCategory[],
  scope?: ConfigSyncScope,
): Promise<ConfigSyncSnapshot> {
  const snapshot: ConfigSyncSnapshot = { categories: [...categories], items: [], errors: [] };
  for (const category of CONFIG_SYNC_CATEGORIES) {
    if (categories.includes(category)) await COLLECTORS[category](backend, snapshot, scope);
  }
  return snapshot;
}

/** Whether a collection error prevents knowing the true state of `entry`. */
function errorCoversItem(error: ConfigSyncError, entry: Pick<ConfigSyncItem, 'key' | 'category' | 'kind' | 'group'>): boolean {
  if (error.category !== entry.category) return false;
  if (error.itemKey !== undefined) return error.itemKey === entry.key;
  if (!error.scope) return true;
  if (error.category === 'ssh' && error.scope === 'hosts') return true;
  if (error.category === 'accounts' && error.scope === entry.group) return true;
  if (error.category === 'mcp' && error.scope === entry.group) return true;
  if (error.category === 'skills') {
    // A failed provider catalog also leaves shared-user skills ambiguous if not loaded elsewhere.
    return error.scope === entry.group || entry.group === 'shared';
  }
  if (error.category === 'settings') {
    if (error.scope === entry.kind) return true;
    if (entry.kind === 'instructionPreset' && error.scope === 'instructionPresets') return true;
    if (entry.kind === 'agentPreset' && error.scope === 'agentPresets') return true;
    if (entry.kind === 'cliInstructions' && error.scope === `${entry.group} instructions`) return true;
    if (entry.kind === 'cliSetting' && error.scope === `${entry.group} settings`) return true;
  }
  return false;
}

function readErrorFor(
  entry: Pick<ConfigSyncItem, 'key' | 'category' | 'kind' | 'group'>,
  errors: readonly ConfigSyncError[],
): ConfigSyncError | undefined {
  for (let i = 0; i < errors.length; i++) {
    if (errorCoversItem(errors[i], entry)) return errors[i];
  }
  return undefined;
}

/** Replaces the categories present in `updated` while preserving untouched
 * categories from `previous` (used after partial post-write refreshes). When a
 * refreshed category had partial read errors, unconfirmed items keep their
 * prior snapshot entry alongside the recorded error so they are neither
 * silently dropped nor treated as deleted. */
export function mergeConfigSyncSnapshot(
  previous: ConfigSyncSnapshot,
  updated: ConfigSyncSnapshot,
): ConfigSyncSnapshot {
  const refreshed = new Set<ConfigSyncCategory>(updated.categories);
  const categories = CONFIG_SYNC_CATEGORIES.filter(
    (category) => previous.categories.includes(category) || refreshed.has(category),
  );
  const items: ConfigSyncItem[] = [];
  for (const category of categories) {
    if (!refreshed.has(category)) {
      for (const entry of previous.items) {
        if (entry.category === category) items.push(entry);
      }
      continue;
    }
    const updatedCategoryItems = updated.items.filter((entry) => entry.category === category);
    const updatedKeys = new Set(updatedCategoryItems.map((entry) => entry.key));
    const categoryErrors = updated.errors.filter((error) => error.category === category);
    for (const entry of updatedCategoryItems) items.push(entry);
    if (categoryErrors.length > 0) {
      for (const prevEntry of previous.items) {
        if (prevEntry.category !== category || updatedKeys.has(prevEntry.key)) continue;
        if (readErrorFor(prevEntry, categoryErrors)) items.push(prevEntry);
      }
    }
  }
  const errors = [
    ...previous.errors.filter((error) => !refreshed.has(error.category)),
    ...updated.errors,
  ];
  const sshKeys = refreshed.has('ssh')
    ? (updated.errors.some((error) => error.category === 'ssh') && updated.sshKeys === undefined ? previous.sshKeys : updated.sshKeys)
    : previous.sshKeys;
  return {
    categories,
    items,
    errors,
    ...(sshKeys !== undefined ? { sshKeys } : {}),
  };
}

// --- Plan ---------------------------------------------------------------------

/**
 * - `new`: missing on the target.
 * - `update`: only the source changed since the last sync (or there was none).
 * - `same`: nothing to write.
 * - `targetChanged`: only the target changed (or was deleted there) since the last sync.
 * - `conflict`: both changed since the last sync.
 * - `blocked`: cannot be synced (`blocked` says why).
 */
export type ConfigSyncStatus = 'new' | 'update' | 'same' | 'targetChanged' | 'conflict' | 'blocked';

export type ConfigSyncEntry = {
  key: string;
  category: ConfigSyncCategory;
  kind: ConfigSyncItemKind;
  group: string;
  label: string;
  status: ConfigSyncStatus;
  source: ConfigSyncItem;
  targetHash?: string;
  warnings: ConfigSyncWarning[];
  blocked?: ConfigSyncBlock;
  /** Whether the entry starts selected: only `new` and `update`. */
  selected: boolean;
};

/** Content hashes of each key on both sides right after its last sync. */
export type ConfigSyncBaseline = Record<string, { source: string; target: string }>;

export function isConfigSyncSelectable(status: ConfigSyncStatus): boolean {
  return status !== 'same' && status !== 'blocked';
}

function targetBlock(
  source: ConfigSyncItem,
  target: ConfigSyncSnapshot,
): ConfigSyncBlock | undefined {
  if (source.blocked) return source.blocked;
  // A target read error means we do not know whether the item exists or what
  // it currently holds: block it instead of misclassifying it as `new` or
  // acting on a stale cached snapshot.
  const targetErr = readErrorFor(source, target.errors);
  if (targetErr) {
    return { code: 'targetUnreadable', detail: targetErr.message };
  }
  if (source.kind === 'sshHost') {
    const { fingerprint } = source.payload as SshHostPayload;
    if (fingerprint && !target.sshKeys?.some(key => key.fingerprint === fingerprint && key.privateKeyPath)) {
      return { code: 'missingKey', detail: fingerprint };
    }
  }
  return undefined;
}

function statusOf(
  source: ConfigSyncItem,
  targetHash: string | undefined,
  base: { source: string; target: string } | undefined,
): ConfigSyncStatus {
  if (targetHash === source.hash) return 'same';
  if (targetHash === undefined) return base ? 'targetChanged' : 'new';
  if (!base) return 'update';
  const sourceChanged = source.hash !== base.source;
  const targetChanged = targetHash !== base.target;
  if (sourceChanged && targetChanged) return 'conflict';
  if (targetChanged) return 'targetChanged';
  if (sourceChanged) return 'update';
  // Neither side changed since the sync that left them unequal (the target
  // normalized what it was given): nothing new to write.
  return 'same';
}

/** Compares the two sides, in source order. Target-only items are left out: sync never deletes. */
export function planConfigSync(
  source: ConfigSyncSnapshot,
  target: ConfigSyncSnapshot,
  baseline: ConfigSyncBaseline = {},
): ConfigSyncEntry[] {
  const targetHashes = new Map(target.items.map(entry => [entry.key, entry.hash]));
  return source.items.map((sourceItem) => {
    const targetHash = targetHashes.get(sourceItem.key);
    const blocked = targetBlock(sourceItem, target);
    const status = blocked ? 'blocked' : statusOf(sourceItem, targetHash, baseline[sourceItem.key]);
    return {
      key: sourceItem.key,
      category: sourceItem.category,
      kind: sourceItem.kind,
      group: sourceItem.group,
      label: sourceItem.label,
      status,
      source: sourceItem,
      ...(targetHash === undefined ? {} : { targetHash }),
      warnings: sourceItem.warnings,
      ...(blocked ? { blocked } : {}),
      selected: status === 'new' || status === 'update',
    };
  });
}

// --- Apply --------------------------------------------------------------------

export type ConfigSyncResult = { key: string; ok: boolean; error?: string };

/** Lazily read target state shared by the writes of one apply run. */
class TargetState {
  private presets?: Promise<InstructionPreset[]>;
  private agentPresets?: Promise<AgentPreset[]>;
  private mcp = new Map<ProviderKind, ReturnType<ConfigSyncApi['listMcpCatalog']>>();
  private skills = new Map<ProviderKind, ReturnType<ConfigSyncApi['listSkillCatalog']>>();
  private hosts?: ReturnType<ConfigSyncApi['listSshHosts']>;
  private keys?: ReturnType<ConfigSyncApi['listSshKeys']>;

  constructor(private readonly backend: ConfigSyncBackend) {}

  listPresets(refresh = false) {
    if (refresh || !this.presets) this.presets = this.backend.api.listInstructionPresets().then(response => response.presets);
    return this.presets;
  }

  listAgentPresets() {
    this.agentPresets ??= this.backend.api.listAgentPresets().then(response => response.presets);
    return this.agentPresets;
  }

  mcpCatalog(provider: ProviderKind) {
    let catalog = this.mcp.get(provider);
    if (!catalog) {
      catalog = this.backend.api.listMcpCatalog(provider, this.backend.workspace);
      this.mcp.set(provider, catalog);
    }
    return catalog;
  }

  skillCatalog(provider: ProviderKind) {
    let catalog = this.skills.get(provider);
    if (!catalog) {
      catalog = this.backend.api.listSkillCatalog(provider, this.backend.workspace);
      this.skills.set(provider, catalog);
    }
    return catalog;
  }

  sshHosts() {
    this.hosts ??= this.backend.api.listSshHosts();
    return this.hosts;
  }

  sshKeys() {
    this.keys ??= this.backend.api.listSshKeys();
    return this.keys;
  }
}

async function applyValue(api: ConfigSyncApi, kind: ConfigSyncItemKind, value: unknown): Promise<void> {
  switch (kind) {
    case 'sshSettings': await api.setSshSettings(value as Parameters<ConfigSyncApi['setSshSettings']>[0]); return;
    case 'outputFilter': {
      // An older target rejects categories and fields it does not know.
      const target = await api.getAgentOutputFilter();
      await api.setAgentOutputFilter(fitAgentOutputFilter(value as AgentOutputFilter, target));
      return;
    }
    case 'agentLocal': await api.setAgentLocal(value as Parameters<ConfigSyncApi['setAgentLocal']>[0]); return;
    case 'historyCleanup': await api.updateHistoryCleanupPolicy(value as Parameters<ConfigSyncApi['updateHistoryCleanupPolicy']>[0]); return;
    default: throw new Error(`unsupported settings item ${kind}`);
  }
}

async function applyPreset(api: ConfigSyncApi, state: TargetState, payload: PresetPayload): Promise<void> {
  const existing = (await state.listPresets()).find(preset => preset.name === payload.name);
  if (existing) await api.updateInstructionPreset(existing.id, existing.revision, payload.name, payload.text);
  else await api.createInstructionPreset(payload.name, payload.text);
}

async function applyAgentPreset(api: ConfigSyncApi, state: TargetState, payload: AgentPresetPayload): Promise<void> {
  const key = agentPresetKey(payload.name);
  const presets = await state.listAgentPresets();
  const existing = presets.find(preset => agentPresetKey(preset.name) === key);
  // A target that does not store avatars would reject the whole preset.
  const { avatar, ...rest } = payload;
  const input = avatar && agentPresetsStoreAvatars(presets) !== false ? payload : rest;
  if (existing) await api.updateAgentPreset(existing.id, existing.revision, input);
  else await api.createAgentPreset(input);
}

async function applyInstructions(api: ConfigSyncApi, state: TargetState, payload: InstructionsPayload): Promise<void> {
  const document = await api.getCliInstructions(payload.provider);
  // Presets are applied first, so a preset synced in this run is found here.
  const preset = payload.presetName
    ? (await state.listPresets(true)).find(candidate => candidate.name === payload.presetName)
    : undefined;
  if (preset && preset.text === payload.text) {
    await api.setCliInstructionsSource(payload.provider, document.revision, preset.id);
  } else {
    await api.writeCliInstructions(payload.provider, document.revision, payload.text);
  }
}

async function applyCliSetting(api: ConfigSyncApi, payload: CliSettingPayload): Promise<void> {
  const document = await api.getCliSettings(payload.provider);
  if (document.exists && !document.settings) {
    throw new Error(document.parseError ?? `${document.path} does not parse`);
  }
  const current = document.settings?.[payload.key];
  const patch = current === undefined ? payload.value : mergePatchBetween(current, payload.value);
  await api.patchCliSettings(payload.provider, document.revision, { [payload.key]: patch });
}

async function applyMcp(backend: ConfigSyncBackend, state: TargetState, payload: McpPayload): Promise<void> {
  const { api, workspace } = backend;
  const catalog = await state.mcpCatalog(payload.provider);
  const existing = catalog.servers.find(server => server.scope === 'user' && server.name === payload.name);
  if (existing) {
    await api.updateMcpServer(payload.provider, workspace, existing.resourceId, { name: payload.name, config: payload.config });
  } else {
    await api.createMcpServer(payload.provider, workspace, { scope: 'user', name: payload.name, config: payload.config });
  }
}

function skillMarkdown(files: SkillBundleFile[]): string | undefined {
  const file = files.find(candidate => candidate.path === 'SKILL.md');
  return file ? base64ToUtf8(file.contentBase64) : undefined;
}

export class ConfigSyncTargetOutdatedError extends Error {
  constructor() {
    super('The target backend cannot store skill files besides SKILL.md; update it to sync this skill.');
    this.name = 'ConfigSyncTargetOutdatedError';
  }
}

async function applySkill(backend: ConfigSyncBackend, state: TargetState, payload: SkillPayload): Promise<void> {
  const { api, workspace } = backend;
  const catalog = await state.skillCatalog(payload.provider);
  const existing: SkillCatalogDescriptor | undefined = catalog.skills.find(
    skill => skill.scope === 'user' && skill.source === payload.source && skill.name === payload.name,
  );
  const markdownOnly = () => {
    const content = skillMarkdown(payload.files);
    if (content === undefined || payload.files.length !== 1) throw new ConfigSyncTargetOutdatedError();
    return content;
  };
  try {
    if (existing) await api.replaceSkillBundle(payload.provider, workspace, existing.resourceId, payload.files);
    else await api.createSkillBundle(payload.provider, workspace, { source: payload.source, name: payload.name, files: payload.files });
  } catch (error) {
    if (!isNotFound(error)) throw error;
    if (existing) await api.updateSkill(payload.provider, workspace, existing.resourceId, markdownOnly());
    else await api.createSkill(payload.provider, workspace, { source: payload.source, name: payload.name, content: markdownOnly() });
  }
}

async function applySshHost(api: ConfigSyncApi, state: TargetState, payload: SshHostPayload): Promise<void> {
  const host: ManagedHost = { ...payload.host, authMethod: 'key' };
  delete host.identityFile;
  if (payload.fingerprint) {
    const { keys } = await state.sshKeys();
    const key = keys.find(candidate => candidate.fingerprint === payload.fingerprint && candidate.privateKeyPath);
    if (!key?.privateKeyPath) throw new Error(`No key with fingerprint ${payload.fingerprint} on the target`);
    host.identityFile = key.privateKeyPath;
  }
  const { hosts } = await state.sshHosts();
  const existing = hosts.find(candidate => candidate.alias === host.alias);
  if (existing && existing.source !== 'managed') {
    throw new Error(`"${host.alias}" is defined in the target's ~/.ssh/config`);
  }
  if (existing) await api.updateSshHost(host.alias, host);
  else await api.createSshHost(host);
}

/** Write order: presets before the instructions that follow them. */
const KIND_ORDER: ConfigSyncItemKind[] = [
  'agentProvider', 'sshSettings', 'outputFilter', 'agentLocal', 'historyCleanup',
  'instructionPreset', 'agentPreset', 'cliInstructions', 'cliSetting', 'mcpServer', 'skill', 'sshHost',
];

/**
 * Writes `entries` to the target, one at a time; a failure is reported per
 * entry and never stops the rest. Account profiles are imported per agent in
 * one request (upsert by id, current selection kept).
 */
export async function applyConfigSync(
  target: ConfigSyncBackend,
  entries: readonly ConfigSyncEntry[],
  onProgress?: (done: number, total: number) => void,
): Promise<ConfigSyncResult[]> {
  const { api } = target;
  const state = new TargetState(target);
  const ordered = [...entries]
    .filter(entry => isConfigSyncSelectable(entry.status))
    .sort((left, right) => KIND_ORDER.indexOf(left.kind) - KIND_ORDER.indexOf(right.kind));
  const results: ConfigSyncResult[] = [];
  let done = 0;
  const report = (keys: string[], error?: unknown) => {
    for (const key of keys) {
      results.push(error === undefined ? { key, ok: true } : { key, ok: false, error: errorMessage(error) });
    }
    done += keys.length;
    onProgress?.(done, ordered.length);
  };

  const providerGroups = new Map<ManagedProviderAgent, ConfigSyncEntry[]>();
  for (const entry of ordered) {
    if (entry.kind !== 'agentProvider') continue;
    const { agent } = entry.source.payload as ProviderPayload;
    providerGroups.set(agent, [...(providerGroups.get(agent) ?? []), entry]);
  }
  for (const [agent, group] of providerGroups) {
    try {
      const imported = await api.importAgentProviders(agent, {
        format: AGENT_PROVIDER_TRANSFER_FORMAT,
        version: 1,
        agent,
        exportedAt: Date.now(),
        providers: group.map(entry => (entry.source.payload as ProviderPayload).provider) as never,
      });
      const activeEntry = group.find(entry => (entry.source.payload as ProviderPayload).activeOnSource);
      let activationError: unknown = undefined;
      if (activeEntry && api.activateAgentProvider) {
        const bucket = imported && 'currentProviderId' in imported
          ? imported
          : await api.listAgentProviders?.(agent).then(res => res.agents?.[agent]).catch(() => undefined);
        const targetHasLive = bucket?.live?.kind === 'exclusive'
          ? bucket.live.configured
          : bucket?.live?.kind === 'additive'
            ? Boolean(bucket.live.selection?.providerId)
            : false;
        if (bucket && !bucket.currentProviderId && !targetHasLive) {
          const payload = activeEntry.source.payload as ProviderPayload;
          try {
            await api.activateAgentProvider(agent, payload.provider.id, payload.activeModelId);
          } catch (error) {
            if (!isNotFound(error)) activationError = error;
          }
        }
      }
      if (activationError !== undefined && activeEntry) {
        const rest = group.filter(entry => entry.key !== activeEntry.key).map(entry => entry.key);
        if (rest.length) report(rest);
        report([activeEntry.key], activationError);
      } else {
        report(group.map(entry => entry.key));
      }
    } catch (error) {
      report(group.map(entry => entry.key), error);
    }
  }

  for (const entry of ordered) {
    if (entry.kind === 'agentProvider') continue;
    const payload = entry.source.payload;
    try {
      switch (entry.kind) {
        case 'sshSettings':
        case 'outputFilter':
        case 'agentLocal':
        case 'historyCleanup':
          await applyValue(api, entry.kind, (payload as ValuePayload).value);
          break;
        case 'instructionPreset': await applyPreset(api, state, payload as PresetPayload); break;
        case 'agentPreset': await applyAgentPreset(api, state, payload as AgentPresetPayload); break;
        case 'cliInstructions': await applyInstructions(api, state, payload as InstructionsPayload); break;
        case 'cliSetting': await applyCliSetting(api, payload as CliSettingPayload); break;
        case 'mcpServer': await applyMcp(target, state, payload as McpPayload); break;
        case 'skill': await applySkill(target, state, payload as SkillPayload); break;
        case 'sshHost': await applySshHost(api, state, payload as SshHostPayload); break;
      }
      report([entry.key]);
    } catch (error) {
      report([entry.key], error);
    }
  }
  return results;
}

/**
 * The baseline after a sync: written and already-equal keys record both
 * sides' hashes (the target's as re-read after writing); every other key keeps
 * its previous record.
 */
export function nextConfigSyncBaseline(
  previous: ConfigSyncBaseline,
  entries: readonly ConfigSyncEntry[],
  results: readonly ConfigSyncResult[],
  targetAfter: ConfigSyncSnapshot,
): ConfigSyncBaseline {
  const next: ConfigSyncBaseline = { ...previous };
  const written = new Set(results.filter(result => result.ok).map(result => result.key));
  const targetHashes = new Map(targetAfter.items.map(entry => [entry.key, entry.hash]));
  for (const entry of entries) {
    if (entry.status !== 'same' && !written.has(entry.key)) continue;
    // Never advance the baseline for an item whose post-write read failed.
    if (readErrorFor(entry, targetAfter.errors)) continue;
    const targetHash = targetHashes.get(entry.key);
    if (targetHash === undefined) continue;
    next[entry.key] = { source: entry.source.hash, target: targetHash };
  }
  return next;
}
