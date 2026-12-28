import { suggestWorkspaceGroupName } from './todex';

export const CONVERSATION_FOLDER_NAME_MAX = 64;

export type ConversationTreeNode =
  | { id: string; kind: 'folder'; name: string; children: ConversationTreeNode[] }
  | { id: string; kind: 'conversation'; conversationId: string };

export type ConversationTreeDropTarget =
  | { kind: 'root' }
  | { kind: 'node'; nodeId: string; position: 'before' | 'after' | 'into' | 'merge' };

export function normalizeConversationFolderName(value: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  return Array.from(clean).slice(0, CONVERSATION_FOLDER_NAME_MAX).join('').trimEnd();
}

export function newConversationFolderId(): string {
  return `cf_${globalThis.crypto.randomUUID()}`;
}

export function conversationNodeId(conversationId: string): string {
  return `cn_${conversationId}`;
}

export function findConversationTreeNode(
  nodes: readonly ConversationTreeNode[],
  nodeId: string,
): { node: ConversationTreeNode; parent: Extract<ConversationTreeNode, { kind: 'folder' }> | null } | null {
  const walk = (
    list: readonly ConversationTreeNode[],
    parent: Extract<ConversationTreeNode, { kind: 'folder' }> | null,
  ): { node: ConversationTreeNode; parent: Extract<ConversationTreeNode, { kind: 'folder' }> | null } | null => {
    for (const node of list) {
      if (node.id === nodeId) return { node, parent };
      if (node.kind === 'folder') {
        const hit = walk(node.children, node);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(nodes, null);
}

export function isConversationNodeDescendant(
  nodes: readonly ConversationTreeNode[],
  ancestorId: string,
  targetId: string,
): boolean {
  const hit = findConversationTreeNode(nodes, ancestorId);
  return Boolean(hit && hit.node.kind === 'folder' && findConversationTreeNode(hit.node.children, targetId));
}

export function normalizeConversationTree(raw: unknown): ConversationTreeNode[] {
  if (!Array.isArray(raw)) return [];
  const seenIds = new Set<string>();
  const seenConvs = new Set<string>();
  const parse = (value: unknown): ConversationTreeNode | null => {
    if (!value || typeof value !== 'object') return null;
    const rec = value as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id || seenIds.has(id)) return null;
    if (rec.kind === 'folder') {
      seenIds.add(id);
      const name = typeof rec.name === 'string' ? normalizeConversationFolderName(rec.name) : '';
      const children = Array.isArray(rec.children)
        ? rec.children.map(parse).filter((item): item is ConversationTreeNode => item !== null)
        : [];
      return { id, kind: 'folder', name: name || 'Folder', children };
    }
    if (rec.kind === 'conversation') {
      const conversationId = typeof rec.conversationId === 'string' ? rec.conversationId.trim() : '';
      if (!conversationId || seenConvs.has(conversationId)) return null;
      seenIds.add(id);
      seenConvs.add(conversationId);
      return { id, kind: 'conversation', conversationId };
    }
    return null;
  };
  return raw.map(parse).filter((item): item is ConversationTreeNode => item !== null);
}

/** Keeps user's folders intact, drops vanished conversations, and inserts new live conversations at the root. */
export function reconcileConversationTree(
  stored: readonly ConversationTreeNode[],
  liveOrderedIds: readonly string[],
): ConversationTreeNode[] {
  const liveSet = new Set(liveOrderedIds);
  const seen = new Set<string>();
  const clean = (nodes: readonly ConversationTreeNode[]): ConversationTreeNode[] => {
    const out: ConversationTreeNode[] = [];
    for (const node of nodes) {
      if (node.kind === 'folder') {
        out.push({ ...node, children: clean(node.children) });
        continue;
      }
      if (!liveSet.has(node.conversationId) || seen.has(node.conversationId)) continue;
      seen.add(node.conversationId);
      out.push(node);
    }
    return out;
  };
  const kept = clean(stored);
  const additions: ConversationTreeNode[] = liveOrderedIds
    .filter((id) => !seen.has(id))
    .map((conversationId) => ({ id: conversationNodeId(conversationId), kind: 'conversation', conversationId }));
  // Keep user folders at the top, followed by existing root items and new conversations.
  return [...kept, ...additions];
}

function removeNode(nodes: readonly ConversationTreeNode[], nodeId: string): { nodes: ConversationTreeNode[]; removed: ConversationTreeNode | null } {
  let removed: ConversationTreeNode | null = null;
  const walk = (list: readonly ConversationTreeNode[]): ConversationTreeNode[] => {
    const out: ConversationTreeNode[] = [];
    for (const node of list) {
      if (node.id === nodeId) {
        removed = node;
        continue;
      }
      if (node.kind === 'folder') out.push({ ...node, children: walk(node.children) });
      else out.push(node);
    }
    return out;
  };
  return { nodes: walk(nodes), removed };
}

function insertNode(
  nodes: readonly ConversationTreeNode[],
  targetId: string,
  position: 'before' | 'after' | 'into',
  item: ConversationTreeNode,
): { nodes: ConversationTreeNode[]; inserted: boolean } {
  let inserted = false;
  const walk = (list: readonly ConversationTreeNode[]): ConversationTreeNode[] => {
    const out: ConversationTreeNode[] = [];
    for (const node of list) {
      if (node.id === targetId) {
        if (position === 'before') { inserted = true; out.push(item, node); continue; }
        if (position === 'after') { inserted = true; out.push(node, item); continue; }
        if (position === 'into' && node.kind === 'folder') {
          inserted = true;
          out.push({ ...node, children: [...node.children, item] });
          continue;
        }
      }
      if (node.kind === 'folder') out.push({ ...node, children: walk(node.children) });
      else out.push(node);
    }
    return out;
  };
  return { nodes: walk(nodes), inserted };
}

function replaceNode(
  nodes: readonly ConversationTreeNode[],
  targetId: string,
  replacer: (node: ConversationTreeNode) => ConversationTreeNode | ConversationTreeNode[],
): ConversationTreeNode[] {
  const out: ConversationTreeNode[] = [];
  for (const node of nodes) {
    if (node.id === targetId) {
      const next = replacer(node);
      if (Array.isArray(next)) out.push(...next);
      else out.push(next);
      continue;
    }
    if (node.kind === 'folder') out.push({ ...node, children: replaceNode(node.children, targetId, replacer) });
    else out.push(node);
  }
  return out;
}

export function createConversationFolder(
  nodes: readonly ConversationTreeNode[],
  input: { id: string; name: string; parentFolderId?: string | null },
): ConversationTreeNode[] {
  const name = normalizeConversationFolderName(input.name);
  if (!name) return [...nodes];
  const folder: ConversationTreeNode = { id: input.id, kind: 'folder', name, children: [] };
  if (input.parentFolderId) {
    const res = insertNode(nodes, input.parentFolderId, 'into', folder);
    return res.inserted ? res.nodes : [...nodes];
  }
  return [folder, ...nodes];
}

export function renameConversationFolder(
  nodes: readonly ConversationTreeNode[],
  folderId: string,
  name: string,
): ConversationTreeNode[] {
  const trimmed = normalizeConversationFolderName(name);
  if (!trimmed) return [...nodes];
  return replaceNode(nodes, folderId, (node) => (node.kind === 'folder' ? { ...node, name: trimmed } : node));
}

/** Deletes a conversation folder and safely promotes its children to the parent level. */
export function deleteConversationFolder(
  nodes: readonly ConversationTreeNode[],
  folderId: string,
): ConversationTreeNode[] {
  return replaceNode(nodes, folderId, (node) => (node.kind === 'folder' ? node.children : node));
}

export function moveConversationTreeNode(
  nodes: readonly ConversationTreeNode[],
  sourceNodeId: string,
  target: ConversationTreeDropTarget,
  options: { newFolderId: string; fallbackName: string; titleOf?: (conversationId: string) => string },
): ConversationTreeNode[] {
  const srcHit = findConversationTreeNode(nodes, sourceNodeId);
  if (!srcHit) return [...nodes];

  if (target.kind === 'node') {
    if (sourceNodeId === target.nodeId) return [...nodes];
    if (isConversationNodeDescendant(nodes, sourceNodeId, target.nodeId)) return [...nodes];
    const dstHit = findConversationTreeNode(nodes, target.nodeId);
    if (!dstHit) return [...nodes];
    if (target.position === 'into' && dstHit.node.kind !== 'folder') return [...nodes];
    if (target.position === 'merge' && (dstHit.node.kind !== 'conversation' || srcHit.node.kind !== 'conversation')) {
      return [...nodes];
    }
  }

  const { nodes: withoutSrc, removed } = removeNode(nodes, sourceNodeId);
  if (!removed) return [...nodes];
  if (target.kind === 'root') return [...withoutSrc, removed];

  if (target.position === 'merge') {
    return replaceNode(withoutSrc, target.nodeId, (dst) => {
      if (dst.kind !== 'conversation' || removed.kind !== 'conversation') return dst;
      const dstTitle = options.titleOf?.(dst.conversationId) ?? '';
      const srcTitle = options.titleOf?.(removed.conversationId) ?? '';
      return {
        id: options.newFolderId,
        kind: 'folder',
        name: suggestWorkspaceGroupName(dstTitle, srcTitle, options.fallbackName),
        children: [dst, removed],
      };
    });
  }
  const res = insertNode(withoutSrc, target.nodeId, target.position, removed);
  return res.inserted ? res.nodes : [...nodes];
}

export function listConversationFolders(
  nodes: readonly ConversationTreeNode[],
  excludeNodeId?: string,
): Array<{ id: string; name: string; depth: number }> {
  const loc = excludeNodeId ? findConversationTreeNode(nodes, excludeNodeId) : null;
  const out: Array<{ id: string; name: string; depth: number }> = [];
  const walk = (list: readonly ConversationTreeNode[], depth: number) => {
    for (const node of list) {
      if (node.id === excludeNodeId) continue;
      if (node.kind === 'folder') {
        if (node.id !== loc?.parent?.id) out.push({ id: node.id, name: node.name, depth });
        walk(node.children, depth + 1);
      }
    }
  };
  walk(nodes, 0);
  return out;
}

export function countConversationsInTree(nodes: readonly ConversationTreeNode[]): number {
  let count = 0;
  for (const node of nodes) {
    if (node.kind === 'folder') count += countConversationsInTree(node.children);
    else count += 1;
  }
  return count;
}
