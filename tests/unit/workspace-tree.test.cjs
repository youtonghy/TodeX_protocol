const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const compiledDir = path.join(__dirname, '..', '..', 'dist', 'unit');
const wt = require(path.join(compiledDir, 'lib', 'workspaceTree.js'));

function ws(id, name, extra = {}) {
  return {
    id,
    name,
    path: `/repo/${id}`,
    sessionId: `cdxs_${id}`,
    tenantId: 'local',
    threadId: '',
    model: 'gpt-5.5',
    approvalPolicy: 'on-request',
    sandboxMode: 'workspace-write',
    createdAt: 10,
    updatedAt: 20,
    ...extra,
  };
}

function summarizeNodes(nodes) {
  return nodes.map((n) => (n.kind === 'workspace'
    ? n.workspaceId
    : `${n.name}${n.workspaceId ? `(${n.workspaceId})` : ''}[${summarizeNodes(n.children || []).join(',')}]`));
}

function summarize(bws) {
  return bws.map((bw) => `${bw.name}:{${summarizeNodes(bw.items).join(',')}}`);
}

test('migrateLegacyWorkspacesToBigWorkspaces wraps legacy groups as folders inside default big workspace', () => {
  const bws = wt.migrateLegacyWorkspacesToBigWorkspaces([
    ws('a', 'TodeX_desktop', { groupId: 'g1', groupName: 'TodeX', sortOrder: 0 }),
    ws('b', 'TodeX_web', { groupId: 'g1', groupName: 'TodeX', sortOrder: 1 }),
    ws('c', 'squirrel', { sortOrder: 2 }),
  ], '工作区');
  assert.deepEqual(summarize(bws), ['工作区:{TodeX[a,b],c}']);
});

test('toggleWorkspaceNodeAsFolder converts workspace to folder and reverts with child promotion', () => {
  let bws = wt.migrateLegacyWorkspacesToBigWorkspaces([ws('a', 'TodeX_native'), ws('b', 'plugins')], '工作区');
  bws = wt.toggleWorkspaceNodeAsFolder(bws, 'wn_a');
  assert.deepEqual(summarize(bws), ['工作区:{TodeX_native(a)[],b}']);

  // Move b into workspace-backed folder wn_a
  bws = wt.moveWorkspaceTreeNode(
    bws,
    'wn_b',
    { kind: 'node', bigWorkspaceId: wt.DEFAULT_BIG_WORKSPACE_ID, nodeId: 'wn_a', position: 'into' },
    { id: 'f_unused', fallbackName: 'Folder' },
  );
  assert.deepEqual(summarize(bws), ['工作区:{TodeX_native(a)[b]}']);

  // Revert wn_a back to plain workspace: b is promoted to sibling without data loss
  bws = wt.toggleWorkspaceNodeAsFolder(bws, 'wn_a');
  assert.deepEqual(summarize(bws), ['工作区:{a,b}']);
});

test('nested folders, cycle prevention, cross-big-workspace moves and promotion', () => {
  let bws = wt.migrateLegacyWorkspacesToBigWorkspaces([ws('a', 'desktop'), ws('b', 'web'), ws('c', 'moss')], '默认');
  bws = wt.createWorkspaceFolder(bws, wt.DEFAULT_BIG_WORKSPACE_ID, { id: 'f1', name: 'Clients' });
  bws = wt.createWorkspaceFolder(bws, wt.DEFAULT_BIG_WORKSPACE_ID, { id: 'f2', name: 'Inner', parentNodeId: 'f1' });
  bws = wt.moveWorkspaceTreeNode(
    bws, 'wn_a',
    { kind: 'node', bigWorkspaceId: wt.DEFAULT_BIG_WORKSPACE_ID, nodeId: 'f2', position: 'into' },
    { id: 'fx', fallbackName: 'New' },
  );
  assert.deepEqual(summarize(bws), ['默认:{Clients[Inner[a]],b,c}']);

  // Cycle attempt: f1 into its own descendant f2 must be rejected
  const cycleAttempt = wt.moveWorkspaceTreeNode(
    bws, 'f1',
    { kind: 'node', bigWorkspaceId: wt.DEFAULT_BIG_WORKSPACE_ID, nodeId: 'f2', position: 'into' },
    { id: 'fx', fallbackName: 'New' },
  );
  assert.deepEqual(summarize(cycleAttempt), summarize(bws));

  // Promote f1 into its own top-level BigWorkspace
  bws = wt.promoteNodeToBigWorkspace(bws, 'f1', { id: 'big_clients' });
  assert.deepEqual(summarize(bws), ['默认:{b,c}', 'Clients:{Inner[a]}']);

  // Move wn_b across BigWorkspaces into Clients/Inner
  bws = wt.moveWorkspaceTreeNode(
    bws, 'wn_b',
    { kind: 'node', bigWorkspaceId: 'big_clients', nodeId: 'f2', position: 'into' },
    { id: 'fx', fallbackName: 'New' },
  );
  assert.deepEqual(summarize(bws), ['默认:{c}', 'Clients:{Inner[a,b]}']);

  // Reorder and merge BigWorkspaces
  bws = wt.reorderOrMergeBigWorkspace(bws, 'big_clients', wt.DEFAULT_BIG_WORKSPACE_ID, 'before');
  assert.deepEqual(summarize(bws), ['Clients:{Inner[a,b]}', '默认:{c}']);

  bws = wt.dissolveBigWorkspace(bws, 'big_clients');
  assert.deepEqual(summarize(bws), ['默认:{c,Inner[a,b]}']);
});

test('merge two workspaces into folder and reconcile preserves structure on workspace updates/deletions', () => {
  let bws = wt.migrateLegacyWorkspacesToBigWorkspaces([ws('a', 'TJXY_web'), ws('b', 'TJXY_api')], '工作区');
  bws = wt.moveWorkspaceTreeNode(
    bws, 'wn_b',
    { kind: 'node', bigWorkspaceId: wt.DEFAULT_BIG_WORKSPACE_ID, nodeId: 'wn_a', position: 'merge' },
    { id: 'f_tjxy', fallbackName: '新文件夹' },
  );
  assert.deepEqual(summarize(bws), ['工作区:{TJXY[a,b]}']);

  // Rename a, remove b, add c
  const reconciled = wt.reconcileBigWorkspaces(
    bws,
    [ws('a', 'TJXY_mobile'), ws('c', 'squirrel')],
    '工作区',
  );
  assert.deepEqual(summarize(reconciled), ['工作区:{TJXY[a],c}']);
  assert.equal(wt.findWorkspaceTreeNode(reconciled, 'wn_a').node.name, 'TJXY_mobile');
  assert.deepEqual(wt.collectWorkspaceIds(reconciled[0].items), ['a', 'c']);
});

test('parseWorkspaceTreeResponse distinguishes unsupported backends from empty trees', () => {
  assert.deepEqual(wt.parseWorkspaceTreeResponse({ workspaces: [] }), { supported: false, tree: null });
  assert.deepEqual(wt.parseWorkspaceTreeResponse({ workspaces: [], workspaceTree: null }), { supported: true, tree: null });
  const sample = {
    bigWorkspaces: wt.migrateLegacyWorkspacesToBigWorkspaces([ws('a', 'app')], 'Workspaces'),
    updatedAt: 12345,
  };
  assert.deepEqual(wt.parseWorkspaceTreeResponse({ workspaces: [], workspaceTree: sample }), {
    supported: true,
    tree: sample,
  });
  assert.deepEqual(wt.parseWorkspaceTreeResponse({ workspaces: [], workspaceTree: { bigWorkspaces: [] } }), {
    supported: true,
    tree: null,
  });
});

test('normalizeBigWorkspaces enforces id, node, big-workspace and depth limits', () => {
  let deep = { id: 'leaf', kind: 'workspace', name: 'leaf', workspaceId: 'ws_leaf' };
  for (let i = 0; i <= wt.WORKSPACE_TREE_MAX_DEPTH + 3; i += 1) {
    deep = { id: `f_${i}`, kind: 'folder', name: `F${i}`, children: [deep] };
  }
  const normalized = wt.normalizeBigWorkspaces([{ id: 'big_1', name: 'Root', items: [deep] }]);
  assert.ok(normalized);
  const depthOf = (nodes, d = 1) => nodes.reduce((max, n) => Math.max(max, d, n.children ? depthOf(n.children, d + 1) : d), 0);
  assert.equal(depthOf(normalized[0].items), wt.WORKSPACE_TREE_MAX_DEPTH);

  const tooLongId = 'x'.repeat(wt.WORKSPACE_TREE_ID_MAX + 1);
  assert.equal(wt.normalizeBigWorkspaces([{ id: tooLongId, name: 'Bad', items: [] }]), null);

  const manyBig = Array.from({ length: wt.WORKSPACE_TREE_MAX_BIG_WORKSPACES + 10 }, (_, i) => ({
    id: `big_${i}`,
    name: `B${i}`,
    items: [],
  }));
  assert.equal(wt.normalizeBigWorkspaces(manyBig).length, wt.WORKSPACE_TREE_MAX_BIG_WORKSPACES);
});

test('removeWorkspaceIdsFromBigWorkspaces drops nodes and turns occupied workspace folders into virtual folders', () => {
  let bws = wt.migrateLegacyWorkspacesToBigWorkspaces([ws('a', 'Parent'), ws('b', 'Child'), ws('c', 'Other')], '工作区');
  bws = wt.toggleWorkspaceNodeAsFolder(bws, 'wn_a');
  bws = wt.moveWorkspaceTreeNode(
    bws, 'wn_b',
    { kind: 'node', bigWorkspaceId: wt.DEFAULT_BIG_WORKSPACE_ID, nodeId: 'wn_a', position: 'into' },
    { id: 'f_unused', fallbackName: 'Folder' },
  );

  // Removing Parent demotes it to virtual folder keeping Child; Other stays untouched
  const res1 = wt.removeWorkspaceIdsFromBigWorkspaces(bws, ['a']);
  assert.equal(res1.changed, true);
  assert.deepEqual(summarize(res1.next), ['工作区:{Parent[b],c}']);

  // Removing an unknown workspace id leaves tree unchanged
  const res2 = wt.removeWorkspaceIdsFromBigWorkspaces(res1.next, ['nonexistent']);
  assert.equal(res2.changed, false);

  // Removing Child and Other keeps empty virtual folder
  const res3 = wt.removeWorkspaceIdsFromBigWorkspaces(res1.next, ['b', 'c']);
  assert.equal(res3.changed, true);
  assert.deepEqual(summarize(res3.next), ['工作区:{Parent[]}']);
});
