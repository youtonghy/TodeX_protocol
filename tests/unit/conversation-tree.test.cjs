const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const compiledDir = path.join(__dirname, '..', '..', 'dist', 'unit');
const ct = require(path.join(compiledDir, 'lib', 'conversationTree.js'));

function summarize(nodes) {
  return nodes.map((n) => (n.kind === 'conversation' ? n.conversationId : `${n.name}[${summarize(n.children).join(',')}]`));
}

test('conversation tree supports nested folders, drag moves, cycle prevention, and safe folder deletion', () => {
  let tree = ct.reconcileConversationTree([], ['c1', 'c2', 'c3']);
  assert.deepEqual(summarize(tree), ['c1', 'c2', 'c3']);

  tree = ct.createConversationFolder(tree, { id: 'f1', name: '重点' });
  tree = ct.createConversationFolder(tree, { id: 'f2', name: '子目录', parentFolderId: 'f1' });
  tree = ct.moveConversationTreeNode(tree, ct.conversationNodeId('c1'), { kind: 'node', nodeId: 'f2', position: 'into' }, { newFolderId: 'fx', fallbackName: '新文件夹' });
  assert.deepEqual(summarize(tree), ['重点[子目录[c1]]', 'c2', 'c3']);

  // Cycle protection
  const cycle = ct.moveConversationTreeNode(tree, 'f1', { kind: 'node', nodeId: 'f2', position: 'into' }, { newFolderId: 'fx', fallbackName: '新文件夹' });
  assert.deepEqual(summarize(cycle), summarize(tree));

  // Merge two conversations into a new folder
  tree = ct.moveConversationTreeNode(
    tree,
    ct.conversationNodeId('c3'),
    { kind: 'node', nodeId: ct.conversationNodeId('c2'), position: 'merge' },
    { newFolderId: 'f3', fallbackName: '新对话夹', titleOf: (id) => (id === 'c2' ? 'MOSS 推理' : 'MOSS 评测') },
  );
  assert.deepEqual(summarize(tree), ['重点[子目录[c1]]', 'MOSS[c2,c3]']);

  // Delete folder safely promotes children
  tree = ct.deleteConversationFolder(tree, 'f1');
  assert.deepEqual(summarize(tree), ['子目录[c1]', 'MOSS[c2,c3]']);

  // Reconcile drops removed c2 and appends new c4
  tree = ct.reconcileConversationTree(tree, ['c1', 'c3', 'c4']);
  assert.deepEqual(summarize(tree), ['子目录[c1]', 'MOSS[c3]', 'c4']);
});
