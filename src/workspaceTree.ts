import { groupWorkspaceEntries, suggestWorkspaceGroupName, type WorkspaceRecord } from './todex';

export const WORKSPACE_TREE_NAME_MAX = 64;
export const DEFAULT_BIG_WORKSPACE_ID = 'bigws_default';

export type WorkspaceTreeNode = {
  id: string;
  kind: 'workspace' | 'folder';
  name: string;
  /** Bound WorkspaceRecord.id (or per-backend None row id). Required on `workspace`; optional on `folder` when a workspace is set as a workspace folder. */
  workspaceId?: string;
  children?: WorkspaceTreeNode[];
};

export type BigWorkspace = {
  id: string;
  name: string;
  color?: string;
  items: WorkspaceTreeNode[];
};

export type WorkspaceTreeDropTarget =
  | { kind: 'bigws-root'; bigWorkspaceId: string }
  | { kind: 'node'; bigWorkspaceId: string; nodeId: string; position: 'before' | 'after' | 'into' | 'merge' };

export type WorkspaceTreeLocation = {
  bigWorkspace: BigWorkspace;
  node: WorkspaceTreeNode;
  parent: WorkspaceTreeNode | null;
};

export function normalizeWorkspaceTreeName(value: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  return Array.from(clean).slice(0, WORKSPACE_TREE_NAME_MAX).join('').trimEnd();
}

export function newBigWorkspaceId(): string {
  return `bigws_${globalThis.crypto.randomUUID()}`;
}

export function newWorkspaceFolderId(): string {
  return `wsf_${globalThis.crypto.randomUUID()}`;
}

function workspaceNodeFor(workspace: Pick<WorkspaceRecord, 'id' | 'name'>): WorkspaceTreeNode {
  return {
    id: `wn_${workspace.id}`,
    kind: 'workspace',
    name: workspace.name,
    workspaceId: workspace.id,
  };
}

/** Converts flat/legacy-grouped `WorkspaceRecord[]` into the initial default BigWorkspace tree. */
export function migrateLegacyWorkspacesToBigWorkspaces(
  ordered: readonly WorkspaceRecord[],
  defaultName: string,
): BigWorkspace[] {
  const entries = groupWorkspaceEntries([...ordered]);
  const items: WorkspaceTreeNode[] = entries.map((entry) => {
    if (entry.kind === 'workspace') return workspaceNodeFor(entry.workspace);
    return {
      id: `wf_${entry.id}`,
      kind: 'folder',
      name: normalizeWorkspaceTreeName(entry.name) || entry.id,
      children: entry.workspaces.map(workspaceNodeFor),
    };
  });
  return [{
    id: DEFAULT_BIG_WORKSPACE_ID,
    name: normalizeWorkspaceTreeName(defaultName) || 'Workspaces',
    items,
  }];
}

export function findWorkspaceTreeNode(
  bigWorkspaces: readonly BigWorkspace[],
  nodeId: string,
): WorkspaceTreeLocation | null {
  const walk = (nodes: readonly WorkspaceTreeNode[], parent: WorkspaceTreeNode | null, bigWorkspace: BigWorkspace): WorkspaceTreeLocation | null => {
    for (const node of nodes) {
      if (node.id === nodeId) return { bigWorkspace, node, parent };
      if (node.children) {
        const hit = walk(node.children, node, bigWorkspace);
        if (hit) return hit;
      }
    }
    return null;
  };
  for (const bigWorkspace of bigWorkspaces) {
    const hit = walk(bigWorkspace.items, null, bigWorkspace);
    if (hit) return hit;
  }
  return null;
}

export function isWorkspaceNodeDescendant(
  nodes: readonly WorkspaceTreeNode[],
  ancestorId: string,
  targetId: string,
): boolean {
  const find = (list: readonly WorkspaceTreeNode[], id: string): WorkspaceTreeNode | null => {
    for (const node of list) {
      if (node.id === id) return node;
      if (node.children) {
        const hit = find(node.children, id);
        if (hit) return hit;
      }
    }
    return null;
  };
  const ancestor = find(nodes, ancestorId);
  return Boolean(ancestor?.children && find(ancestor.children, targetId));
}

export function collectWorkspaceIds(nodes: readonly WorkspaceTreeNode[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const visit = (list: readonly WorkspaceTreeNode[]) => {
    for (const node of list) {
      if (node.workspaceId && !seen.has(node.workspaceId)) {
        seen.add(node.workspaceId);
        ids.push(node.workspaceId);
      }
      if (node.children) visit(node.children);
    }
  };
  visit(nodes);
  return ids;
}

function removeTreeNode(nodes: readonly WorkspaceTreeNode[], nodeId: string): { nodes: WorkspaceTreeNode[]; removed: WorkspaceTreeNode | null } {
  let removed: WorkspaceTreeNode | null = null;
  const walk = (list: readonly WorkspaceTreeNode[]): WorkspaceTreeNode[] => {
    const out: WorkspaceTreeNode[] = [];
    for (const node of list) {
      if (node.id === nodeId) {
        removed = node;
        continue;
      }
      if (node.children) {
        out.push({ ...node, children: walk(node.children) });
      } else {
        out.push(node);
      }
    }
    return out;
  };
  return { nodes: walk(nodes), removed };
}

function insertTreeNode(
  nodes: readonly WorkspaceTreeNode[],
  targetId: string,
  position: 'before' | 'after' | 'into',
  item: WorkspaceTreeNode,
): { nodes: WorkspaceTreeNode[]; inserted: boolean } {
  let inserted = false;
  const walk = (list: readonly WorkspaceTreeNode[]): WorkspaceTreeNode[] => {
    const out: WorkspaceTreeNode[] = [];
    for (const node of list) {
      if (node.id === targetId) {
        if (position === 'before') {
          inserted = true;
          out.push(item, node);
          continue;
        }
        if (position === 'after') {
          inserted = true;
          out.push(node, item);
          continue;
        }
        if (position === 'into' && node.kind === 'folder') {
          inserted = true;
          out.push({ ...node, children: [...(node.children ?? []), item] });
          continue;
        }
      }
      if (node.children) {
        out.push({ ...node, children: walk(node.children) });
      } else {
        out.push(node);
      }
    }
    return out;
  };
  return { nodes: walk(nodes), inserted };
}

function replaceTreeNode(
  nodes: readonly WorkspaceTreeNode[],
  targetId: string,
  replacer: (node: WorkspaceTreeNode) => WorkspaceTreeNode | WorkspaceTreeNode[],
): WorkspaceTreeNode[] {
  const out: WorkspaceTreeNode[] = [];
  for (const node of nodes) {
    if (node.id === targetId) {
      const next = replacer(node);
      if (Array.isArray(next)) out.push(...next);
      else out.push(next);
      continue;
    }
    if (node.children) {
      out.push({ ...node, children: replaceTreeNode(node.children, targetId, replacer) });
    } else {
      out.push(node);
    }
  }
  return out;
}

/** Parses untrusted JSON into valid `BigWorkspace[]` (or null when invalid/empty). */
export function normalizeBigWorkspaces(raw: unknown): BigWorkspace[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const seenBigIds = new Set<string>();
  const seenNodeIds = new Set<string>();
  const parseNode = (value: unknown): WorkspaceTreeNode | null => {
    if (!value || typeof value !== 'object') return null;
    const rec = value as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const kind = rec.kind === 'folder' ? 'folder' : rec.kind === 'workspace' ? 'workspace' : null;
    if (!id || !kind || seenNodeIds.has(id)) return null;
    const workspaceId = typeof rec.workspaceId === 'string' && rec.workspaceId.trim() ? rec.workspaceId.trim() : undefined;
    if (kind === 'workspace' && !workspaceId) return null;
    seenNodeIds.add(id);
    const name = typeof rec.name === 'string' ? normalizeWorkspaceTreeName(rec.name) : '';
    if (kind === 'folder') {
      const children = Array.isArray(rec.children)
        ? rec.children.map(parseNode).filter((child): child is WorkspaceTreeNode => child !== null)
        : [];
      return { id, kind: 'folder', name, ...(workspaceId ? { workspaceId } : {}), children };
    }
    return { id, kind: 'workspace', name, workspaceId };
  };
  const result: BigWorkspace[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id || seenBigIds.has(id)) continue;
    seenBigIds.add(id);
    const name = typeof rec.name === 'string' ? normalizeWorkspaceTreeName(rec.name) : '';
    const color = typeof rec.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(rec.color.trim()) ? rec.color.trim() : undefined;
    const items = Array.isArray(rec.items)
      ? rec.items.map(parseNode).filter((node): node is WorkspaceTreeNode => node !== null)
      : [];
    result.push({ id, name: name || 'Workspaces', ...(color ? { color } : {}), items });
  }
  return result.length > 0 ? result : null;
}

/** Reconciles stored BigWorkspaces against live `WorkspaceRecord[]`:
 * - Updates names of workspace-backed nodes to match live records.
 * - Drops vanished workspace nodes (a workspace-backed folder with children turns into a virtual folder so children are never lost).
 * - Places newly added live workspaces into their matching migrated folder (if any) or the default/first BigWorkspace.
 */
export function reconcileBigWorkspaces(
  stored: readonly BigWorkspace[] | null,
  liveOrdered: readonly WorkspaceRecord[],
  defaultName: string,
  options?: { isPinnedTop?: (workspaceId: string) => boolean },
): BigWorkspace[] {
  if (!stored || stored.length === 0) {
    return migrateLegacyWorkspacesToBigWorkspaces(liveOrdered, defaultName);
  }
  const liveById = new Map(liveOrdered.map((workspace) => [workspace.id, workspace]));
  const seenWorkspaceIds = new Set<string>();
  const cleanNodes = (nodes: readonly WorkspaceTreeNode[]): WorkspaceTreeNode[] => {
    const out: WorkspaceTreeNode[] = [];
    for (const node of nodes) {
      if (node.kind === 'workspace') {
        if (!node.workspaceId || seenWorkspaceIds.has(node.workspaceId)) continue;
        const live = liveById.get(node.workspaceId);
        if (!live) continue;
        seenWorkspaceIds.add(node.workspaceId);
        out.push({ ...node, name: live.name });
        continue;
      }
      // Folder node (virtual or workspace-backed)
      const children = cleanNodes(node.children ?? []);
      if (node.workspaceId) {
        const live = !seenWorkspaceIds.has(node.workspaceId) ? liveById.get(node.workspaceId) : undefined;
        if (live) {
          seenWorkspaceIds.add(node.workspaceId);
          out.push({ ...node, name: live.name, children });
        } else if (children.length > 0) {
          // Underlying workspace vanished, but folder still holds nested children: preserve as virtual folder.
          out.push({ id: node.id, kind: 'folder', name: node.name || 'Folder', children });
        }
      } else {
        out.push({ ...node, children });
      }
    }
    return out;
  };

  let next: BigWorkspace[] = stored.map((bw) => ({ ...bw, items: cleanNodes(bw.items) }));
  const missing = liveOrdered.filter((workspace) => !seenWorkspaceIds.has(workspace.id));
  if (missing.length === 0) return next;

  const targetBigIdx = Math.max(0, next.findIndex((bw) => bw.id === DEFAULT_BIG_WORKSPACE_ID));
  const leadNodes: WorkspaceTreeNode[] = [];
  const trailNodes: WorkspaceTreeNode[] = [];
  const remaining: WorkspaceRecord[] = [];

  for (const workspace of missing) {
    if (workspace.groupId) {
      const legacyFolderId = `wf_${workspace.groupId}`;
      const loc = findWorkspaceTreeNode(next, legacyFolderId);
      if (loc && loc.node.kind === 'folder') {
        next = next.map((bw) => (bw.id === loc.bigWorkspace.id
          ? { ...bw, items: insertTreeNode(bw.items, legacyFolderId, 'into', workspaceNodeFor(workspace)).nodes }
          : bw));
        seenWorkspaceIds.add(workspace.id);
        continue;
      }
    }
    remaining.push(workspace);
  }

  for (const workspace of remaining) {
    const node = workspaceNodeFor(workspace);
    if (options?.isPinnedTop?.(workspace.id)) leadNodes.push(node);
    else trailNodes.push(node);
  }

  if (leadNodes.length > 0 || trailNodes.length > 0) {
    next = next.map((bw, index) => (index === targetBigIdx
      ? { ...bw, items: [...leadNodes, ...bw.items, ...trailNodes] }
      : bw));
  }
  return next;
}

export function createBigWorkspace(
  bigWorkspaces: readonly BigWorkspace[],
  input: { id: string; name: string; color?: string; memberNodeIds?: readonly string[] },
): BigWorkspace[] {
  const name = normalizeWorkspaceTreeName(input.name);
  if (!name) return [...bigWorkspaces];
  const memberIds = [...new Set(input.memberNodeIds ?? [])];
  let next = bigWorkspaces.map((bw) => ({ ...bw, items: [...bw.items] }));
  const members: WorkspaceTreeNode[] = [];
  for (const nodeId of memberIds) {
    const loc = findWorkspaceTreeNode(next, nodeId);
    if (!loc) continue;
    next = next.map((bw) => {
      if (bw.id !== loc.bigWorkspace.id) return bw;
      const res = removeTreeNode(bw.items, nodeId);
      if (res.removed) members.push(res.removed);
      return { ...bw, items: res.nodes };
    });
  }
  return [...next, { id: input.id, name, ...(input.color ? { color: input.color } : {}), items: members }];
}

export function renameBigWorkspace(
  bigWorkspaces: readonly BigWorkspace[],
  bigWorkspaceId: string,
  name: string,
): BigWorkspace[] {
  const trimmed = normalizeWorkspaceTreeName(name);
  if (!trimmed) return [...bigWorkspaces];
  return bigWorkspaces.map((bw) => (bw.id === bigWorkspaceId ? { ...bw, name: trimmed } : bw));
}

export function dissolveBigWorkspace(
  bigWorkspaces: readonly BigWorkspace[],
  bigWorkspaceId: string,
): BigWorkspace[] {
  if (bigWorkspaces.length <= 1) return [...bigWorkspaces];
  const target = bigWorkspaces.find((bw) => bw.id === bigWorkspaceId);
  if (!target) return [...bigWorkspaces];
  const rest = bigWorkspaces.filter((bw) => bw.id !== bigWorkspaceId);
  const fallbackIndex = Math.max(0, rest.findIndex((bw) => bw.id === DEFAULT_BIG_WORKSPACE_ID));
  return rest.map((bw, index) => (index === fallbackIndex
    ? { ...bw, items: [...bw.items, ...target.items] }
    : bw));
}

export function reorderOrMergeBigWorkspace(
  bigWorkspaces: readonly BigWorkspace[],
  sourceId: string,
  targetId: string,
  position: 'before' | 'after' | 'into',
  mergedFolderId?: string,
): BigWorkspace[] {
  if (sourceId === targetId) return [...bigWorkspaces];
  const from = bigWorkspaces.findIndex((bw) => bw.id === sourceId);
  const to = bigWorkspaces.findIndex((bw) => bw.id === targetId);
  if (from < 0 || to < 0) return [...bigWorkspaces];
  const rest = bigWorkspaces.filter((bw) => bw.id !== sourceId);
  const moving = bigWorkspaces[from];
  const nextTo = rest.findIndex((bw) => bw.id === targetId);
  if (nextTo < 0) return [...bigWorkspaces];
  if (position === 'into') {
    const folder: WorkspaceTreeNode = {
      id: mergedFolderId || newWorkspaceFolderId(),
      kind: 'folder',
      name: moving.name,
      children: moving.items,
    };
    return rest.map((bw, index) => (index === nextTo ? { ...bw, items: [...bw.items, folder] } : bw));
  }
  const out = [...rest];
  out.splice(nextTo + (position === 'after' ? 1 : 0), 0, moving);
  return out;
}

export function createWorkspaceFolder(
  bigWorkspaces: readonly BigWorkspace[],
  bigWorkspaceId: string,
  input: { id: string; name: string; parentNodeId?: string | null },
): BigWorkspace[] {
  const name = normalizeWorkspaceTreeName(input.name);
  if (!name) return [...bigWorkspaces];
  const folder: WorkspaceTreeNode = { id: input.id, kind: 'folder', name, children: [] };
  return bigWorkspaces.map((bw) => {
    if (bw.id !== bigWorkspaceId) return bw;
    if (input.parentNodeId) {
      const res = insertTreeNode(bw.items, input.parentNodeId, 'into', folder);
      return res.inserted ? { ...bw, items: res.nodes } : bw;
    }
    return { ...bw, items: [folder, ...bw.items] };
  });
}

export function renameWorkspaceTreeNode(
  bigWorkspaces: readonly BigWorkspace[],
  nodeId: string,
  name: string,
): BigWorkspace[] {
  const trimmed = normalizeWorkspaceTreeName(name);
  if (!trimmed) return [...bigWorkspaces];
  return bigWorkspaces.map((bw) => ({
    ...bw,
    items: replaceTreeNode(bw.items, nodeId, (node) => ({ ...node, name: trimmed })),
  }));
}

/** Deletes a virtual folder and promotes its children to the parent level. */
export function deleteWorkspaceFolder(
  bigWorkspaces: readonly BigWorkspace[],
  nodeId: string,
): BigWorkspace[] {
  const loc = findWorkspaceTreeNode(bigWorkspaces, nodeId);
  if (!loc || loc.node.kind !== 'folder' || loc.node.workspaceId) return [...bigWorkspaces];
  return bigWorkspaces.map((bw) => (bw.id === loc.bigWorkspace.id
    ? { ...bw, items: replaceTreeNode(bw.items, nodeId, (node) => node.children ?? []) }
    : bw));
}

/** Toggles a workspace node between `workspace` and workspace-backed `folder` (preserving its `workspaceId`).
 * Reverting a workspace-backed folder to a plain workspace promotes any nested children to siblings. */
export function toggleWorkspaceNodeAsFolder(
  bigWorkspaces: readonly BigWorkspace[],
  nodeId: string,
): BigWorkspace[] {
  const loc = findWorkspaceTreeNode(bigWorkspaces, nodeId);
  if (!loc || !loc.node.workspaceId) return [...bigWorkspaces];
  return bigWorkspaces.map((bw) => {
    if (bw.id !== loc.bigWorkspace.id) return bw;
    return {
      ...bw,
      items: replaceTreeNode(bw.items, nodeId, (node) => {
        if (node.kind === 'workspace') {
          return { ...node, kind: 'folder', children: node.children ?? [] };
        }
        const plain: WorkspaceTreeNode = {
          id: node.id,
          kind: 'workspace',
          name: node.name,
          workspaceId: node.workspaceId,
        };
        return [plain, ...(node.children ?? [])];
      }),
    };
  });
}

/** Promotes a workspace or folder node into its own top-level BigWorkspace. */
export function promoteNodeToBigWorkspace(
  bigWorkspaces: readonly BigWorkspace[],
  nodeId: string,
  input: { id: string; color?: string },
): BigWorkspace[] {
  const loc = findWorkspaceTreeNode(bigWorkspaces, nodeId);
  if (!loc) return [...bigWorkspaces];
  let removed: WorkspaceTreeNode | null = null;
  const next = bigWorkspaces.map((bw) => {
    if (bw.id !== loc.bigWorkspace.id) return bw;
    const res = removeTreeNode(bw.items, nodeId);
    removed = res.removed;
    return { ...bw, items: res.nodes };
  });
  if (!removed) return [...bigWorkspaces];
  const node = removed as WorkspaceTreeNode;
  const items = node.kind === 'folder' && !node.workspaceId ? (node.children ?? []) : [node];
  return [...next, { id: input.id, name: node.name || 'Workspace', ...(input.color ? { color: input.color } : {}), items }];
}

/** Moves a workspace or folder node within or across BigWorkspaces, supporting
 * reordering (`before`/`after`), nesting inside folders (`into`), and merging two
 * workspaces into a new folder (`merge`), with cycle protection. */
export function moveWorkspaceTreeNode(
  bigWorkspaces: readonly BigWorkspace[],
  sourceNodeId: string,
  target: WorkspaceTreeDropTarget,
  newFolder: { id: string; fallbackName: string },
): BigWorkspace[] {
  const srcLoc = findWorkspaceTreeNode(bigWorkspaces, sourceNodeId);
  if (!srcLoc) return [...bigWorkspaces];

  if (target.kind === 'node') {
    if (sourceNodeId === target.nodeId) return [...bigWorkspaces];
    const dstBw = bigWorkspaces.find((bw) => bw.id === target.bigWorkspaceId);
    if (!dstBw) return [...bigWorkspaces];
    if (srcLoc.bigWorkspace.id === dstBw.id && isWorkspaceNodeDescendant(dstBw.items, sourceNodeId, target.nodeId)) {
      return [...bigWorkspaces];
    }
    const dstNode = findWorkspaceTreeNode([dstBw], target.nodeId)?.node;
    if (!dstNode) return [...bigWorkspaces];
    if (target.position === 'into' && dstNode.kind !== 'folder') return [...bigWorkspaces];
    if (target.position === 'merge' && dstNode.kind !== 'workspace') return [...bigWorkspaces];
  } else {
    if (!bigWorkspaces.some((bw) => bw.id === target.bigWorkspaceId)) return [...bigWorkspaces];
  }

  let removed: WorkspaceTreeNode | null = null;
  const withoutSrc = bigWorkspaces.map((bw) => {
    if (bw.id !== srcLoc.bigWorkspace.id) return bw;
    const res = removeTreeNode(bw.items, sourceNodeId);
    removed = res.removed;
    return { ...bw, items: res.nodes };
  });
  if (!removed) return [...bigWorkspaces];
  const moving = removed as WorkspaceTreeNode;

  if (target.kind === 'bigws-root') {
    return withoutSrc.map((bw) => (bw.id === target.bigWorkspaceId ? { ...bw, items: [...bw.items, moving] } : bw));
  }

  return withoutSrc.map((bw) => {
    if (bw.id !== target.bigWorkspaceId) return bw;
    if (target.position === 'merge') {
      return {
        ...bw,
        items: replaceTreeNode(bw.items, target.nodeId, (dst) => ({
          id: newFolder.id,
          kind: 'folder',
          name: suggestWorkspaceGroupName(dst.name, moving.name, newFolder.fallbackName),
          children: [dst, moving],
        })),
      };
    }
    const res = insertTreeNode(bw.items, target.nodeId, target.position, moving);
    return res.inserted ? { ...bw, items: res.nodes } : bw;
  });
}

export type WorkspaceFolderTarget = {
  bigWorkspaceId: string;
  bigWorkspaceName: string;
  folderId: string;
  folderName: string;
  depth: number;
};

/** Lists all folders across all BigWorkspaces that `excludeNodeId` can safely move into. */
export function listWorkspaceFolderTargets(
  bigWorkspaces: readonly BigWorkspace[],
  excludeNodeId: string,
): WorkspaceFolderTarget[] {
  const loc = findWorkspaceTreeNode(bigWorkspaces, excludeNodeId);
  const targets: WorkspaceFolderTarget[] = [];
  for (const bw of bigWorkspaces) {
    const walk = (nodes: readonly WorkspaceTreeNode[], depth: number) => {
      for (const node of nodes) {
        if (node.id === excludeNodeId) continue;
        if (node.kind === 'folder' && node.id !== loc?.parent?.id) {
          targets.push({
            bigWorkspaceId: bw.id,
            bigWorkspaceName: bw.name,
            folderId: node.id,
            folderName: node.name,
            depth,
          });
        }
        if (node.children) walk(node.children, depth + 1);
      }
    };
    walk(bw.items, 0);
  }
  return targets;
}
