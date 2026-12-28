import type { HostApp } from './agentDesktop';
import type { CapabilitySuggestion } from './capabilityCatalog';
import { sshHostEndpoint, type SshHost } from './ssh';

/**
 * The composer `@` menu is two-level: `@` lists reference types, `@type:query`
 * searches one type. A type must be chosen first: text after a bare `@`
 * (`@src`) only narrows the type rows and never searches, so `@folder:` lists
 * folders alone. The type prefix is only menu navigation; picking an item
 * inserts the same text or chip as before (`@path`, a skill chip, `#mcp`, a
 * conversation export), so prompts sent to agents keep their format.
 */
export const REFERENCE_TYPES = ['file', 'folder', 'chat', 'skill', 'mcp', 'ssh', 'app', 'agent'] as const;
export type ReferenceType = (typeof REFERENCE_TYPES)[number];

/** Reference types in clients with a sidebar Workbench (desktop & web). */
export const WORKBENCH_REFERENCE_TYPES = ['file', 'folder', 'chat', 'terminal', 'skill', 'mcp', 'ssh', 'app', 'agent'] as const;
export type WorkbenchReferenceType = (typeof WORKBENCH_REFERENCE_TYPES)[number];

export const REFERENCE_SUGGESTION_LIMIT = 8;
/** Entries requested when only one kind is shown; the backend has no kind filter. */
export const TYPED_ENTRY_FETCH_LIMIT = 100;

export type ReferenceMenuState<T extends string = ReferenceType> =
  /** No type chosen yet: only the type rows, narrowed by the prefix. */
  | { stage: 'type'; prefix: string }
  | { stage: 'item'; type: T; query: string };

export type WorkspaceEntryLike = { name: string; path: string; kind: 'directory' | 'file' };

export type ReferenceConversationLike = {
  id: string;
  workspaceId: string;
  title: string;
  archived?: boolean;
  preview?: string;
};

/** A sidebar terminal tab that `@terminal:` can snapshot as a Markdown file. */
export type TerminalReferenceLike = {
  terminalId: string;
  /** Tab label shown in the Workbench (e.g. `Terminal 1`, `prod`). */
  title: string;
  /** Live shell or program title (OSC 0/2), when set. */
  shellTitle?: string;
  /** SSH host alias for an SSH terminal tab. */
  sshHost?: string;
  /** Working directory (live OSC 7 or initial cwd). */
  cwd?: string;
  /** Human-readable lifecycle label (e.g. `Running`, `Exited`). */
  statusLabel?: string;
};

export type ReferenceSuggestion = {
  id: string;
  /** Shown as typed in the popup, e.g. `@file:`, `@src/app.ts`, `#github`. */
  label: string;
  description: string;
  action:
    /** Replace the trigger with this text (type rows, files, folders). */
    | { kind: 'insert'; text: string }
    | { kind: 'conversation'; conversationId: string; title: string }
    | { kind: 'capability'; item: CapabilitySuggestion };
};

export type TerminalReferenceSuggestion = {
  id: string;
  label: string;
  description: string;
  action: { kind: 'terminal'; terminalId: string; title: string };
};

export type WorkbenchReferenceSuggestion = ReferenceSuggestion | TerminalReferenceSuggestion;

/** Unknown prefixes (`@foo:bar`, `@C:/x`) stay in the type stage and match no type. */
export function referenceMenuState<T extends string = ReferenceType>(
  query: string,
  types: readonly T[] = REFERENCE_TYPES as unknown as readonly T[],
): ReferenceMenuState<T> {
  const colon = query.indexOf(':');
  const type = colon > 0 ? query.slice(0, colon).toLowerCase() : '';
  if ((types as readonly string[]).includes(type)) {
    return { stage: 'item', type: type as T, query: query.slice(colon + 1) };
  }
  return { stage: 'type', prefix: query };
}

export function buildReferenceTypeSuggestions<T extends string = ReferenceType>(
  prefix: string,
  describe: (type: T) => string,
  types: readonly T[] = REFERENCE_TYPES as unknown as readonly T[],
): ReferenceSuggestion[] {
  const lowered = prefix.toLowerCase();
  return types.filter((type) => type.startsWith(lowered)).map((type) => ({
    id: `type:${type}`,
    label: `@${type}:`,
    description: describe(type),
    action: { kind: 'insert', text: `@${type}:` },
  }));
}

/**
 * `file` lists files and offers folders as rows that browse into them;
 * `folder` lists folders as the final reference.
 */
export function buildEntryReferenceSuggestions(
  entries: readonly WorkspaceEntryLike[],
  mode: 'file' | 'folder',
): ReferenceSuggestion[] {
  const shown = mode === 'folder' ? entries.filter((entry) => entry.kind === 'directory') : entries;
  return shown.slice(0, REFERENCE_SUGGESTION_LIMIT).map((entry) => {
    const directory = entry.kind === 'directory';
    const text = !directory ? `@${entry.path} `
      : mode === 'folder' ? `@${entry.path.replace(/\/+$/, '')}/ `
        : `@file:${entry.path.replace(/\/+$/, '')}/`;
    return {
      id: `${entry.kind}:${entry.path}`,
      label: `@${directory ? `${entry.path.replace(/\/+$/, '')}/` : entry.path}`,
      description: entry.name,
      action: { kind: 'insert', text },
    };
  });
}

/** The trigger ends at whitespace, so titles match with their spaces removed. */
export function buildChatReferenceSuggestions(
  query: string,
  conversations: readonly ReferenceConversationLike[],
  workspaceId: string,
  currentConversationId: string,
  untitled: string,
): ReferenceSuggestion[] {
  const needle = query.toLowerCase();
  return conversations
    .filter((item) => item.workspaceId === workspaceId && item.id !== currentConversationId && !item.archived)
    .filter((item) => !needle || (item.title || untitled).toLowerCase().replace(/\s+/g, '').includes(needle))
    .slice(0, REFERENCE_SUGGESTION_LIMIT)
    .map((item) => {
      const title = item.title || untitled;
      return {
        id: `chat:${item.id}`,
        label: title,
        description: (item.preview ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
        action: { kind: 'conversation', conversationId: item.id, title },
      };
    });
}

/** `@ssh:` lists the backend SSH hosts the user allowed agents to call
 * (`agentAccess`); hosts without it are never offered. Picking one inserts an
 * `@ssh:<alias>` mention, and the agent drives the host through its `ssh_exec`
 * tool — the resulting `ssh.exec.*` activity shows in read-only tabs. Matches
 * on the alias or the resolved `user@host:port` endpoint. Every matching host
 * is listed (the menu scrolls): the list is the user's own, so a bare `@ssh:`
 * shows all of them instead of only the first few. */
export function buildSshReferenceSuggestions(query: string, hosts: readonly SshHost[]): ReferenceSuggestion[] {
  const needle = query.toLowerCase();
  return hosts
    .filter((host) => host.agentAccess)
    .filter((host) => !needle || host.alias.toLowerCase().includes(needle) || sshHostEndpoint(host).toLowerCase().includes(needle))
    .map((host) => ({
      id: `ssh:${host.alias}`,
      label: host.alias,
      description: sshHostEndpoint(host),
      action: { kind: 'insert' as const, text: `@ssh:${host.alias} ` },
    }));
}

/** `@app:` lists apps on the backend host (`GET /v2/agent-desktop/computer/apps`),
 * matched on name or id. Picking one inserts `@app:<id>`; the agent passes the
 * id to Computer Use (`open_app`), whose per-app approval still applies. */
export function buildAppReferenceSuggestions(
  query: string,
  apps: readonly HostApp[],
  describe: (app: HostApp) => string = (app) => app.id,
): ReferenceSuggestion[] {
  const needle = query.toLowerCase();
  return apps
    .filter((app) => !needle || app.name.toLowerCase().replace(/\s+/g, '').includes(needle) || app.id.toLowerCase().includes(needle))
    .slice(0, REFERENCE_SUGGESTION_LIMIT)
    .map((app) => ({
      id: `app:${app.id}`,
      label: app.name || app.id,
      description: describe(app),
      action: { kind: 'insert' as const, text: `@app:${app.id} ` },
    }));
}

/** What `@agent:` needs of an agent preset (`AgentPreset` in v2). */
export type AgentPresetLike = { id: string; name: string; description: string };

/** `@agent:` lists the user's agent presets, matched on the name (spaces
 * removed, as the trigger ends at whitespace) or the description. Picking one
 * inserts an `@agent:<name>` mention; a name with whitespace is quoted so the
 * agent sees where it ends. The `todex_agents` MCP server tells the agent to
 * start that preset with `agent_run` `preset`. */
export function buildAgentReferenceSuggestions(query: string, presets: readonly AgentPresetLike[]): ReferenceSuggestion[] {
  const needle = query.toLowerCase();
  return presets
    .filter((preset) => !needle || preset.name.toLowerCase().replace(/\s+/g, '').includes(needle)
      || preset.description.toLowerCase().includes(needle))
    .slice(0, REFERENCE_SUGGESTION_LIMIT)
    .map((preset) => ({
      id: `agent:${preset.id}`,
      label: preset.name,
      description: preset.description.replace(/\s+/g, ' ').trim().slice(0, 80),
      action: { kind: 'insert' as const, text: `@agent:${/\s/.test(preset.name) ? `"${preset.name}"` : preset.name} ` },
    }));
}

/** An agent put together in the composer instead of a preset. An unset model
 * or effort is left to the calling agent. */
export type CustomAgentMention = { agent: string; model?: string | null; reasoningEffort?: string | null };

/** Whether `model` can be written in a quoted mention. */
export const isMentionableModel = (model: string): boolean => !/["\r\n]/.test(model);

/** The `@agent:"agent=codex model=gpt-6-astra reasoningEffort=high"` mention.
 * The keys are the `agent_run` arguments the `todex_agents` MCP server tells
 * the agent to pass; always quoted, so it ends where the quote does. */
export function formatCustomAgentMention({ agent, model, reasoningEffort }: CustomAgentMention): string {
  return `@agent:"agent=${agent}${model ? ` model=${model}` : ''}${reasoningEffort ? ` reasoningEffort=${reasoningEffort}` : ''}"`;
}

/** The parts of a custom agent mention, or null for any other text (a preset mention). */
export function parseCustomAgentMention(text: string): CustomAgentMention | null {
  // A model id may hold spaces; the agent and the effort never do.
  const match = /^@agent:"agent=([^\s"]+)(?: model=([^"\r\n]+?))?(?: reasoningEffort=([^\s"]+))?"$/.exec(text.trim());
  return match ? { agent: match[1], model: match[2] ?? null, reasoningEffort: match[3] ?? null } : null;
}

/** `items` should come from `buildCapabilitySuggestions` with a limit large
 * enough that filtering one kind still fills the list. */
export function buildCapabilityReferenceSuggestions(
  items: readonly CapabilitySuggestion[],
  kind: 'skill' | 'mcp',
): ReferenceSuggestion[] {
  return items
    .filter((item) => item.kind === kind)
    .slice(0, REFERENCE_SUGGESTION_LIMIT)
    .map((item) => ({ id: item.id, label: item.name, description: item.description, action: { kind: 'capability', item } }));
}

/** `@terminal:` lists open terminal tabs in the current sidebar Workbench.
 * Every matching tab is listed (the menu scrolls) so no open tab is hidden;
 * picking one snapshots its current output as a Markdown file attachment. */
export function buildTerminalReferenceSuggestions(
  query: string,
  terminals: readonly TerminalReferenceLike[],
): TerminalReferenceSuggestion[] {
  const needle = query.toLowerCase();
  return terminals
    .filter((item) => {
      if (!needle) return true;
      const haystack = [item.title, item.shellTitle, item.sshHost, item.cwd]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(needle) || haystack.replace(/\s+/g, '').includes(needle);
    })
    .map((item) => {
      const baseTitle = item.sshHost ? `ssh ${item.sshHost}` : item.title;
      const shellTitle = item.shellTitle?.trim();
      const label = shellTitle && shellTitle !== baseTitle ? `${baseTitle} · ${shellTitle}` : baseTitle;
      const detail = item.sshHost ? '' : (item.cwd?.trim() ?? '');
      const description = [item.statusLabel?.trim(), detail].filter(Boolean).join(' · ');
      return {
        id: `terminal:${item.terminalId}`,
        label,
        description,
        action: {
          kind: 'terminal' as const,
          terminalId: item.terminalId,
          title: item.sshHost ? `ssh-${item.sshHost}` : item.title,
        },
      };
    });
}
