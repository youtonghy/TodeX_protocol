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
