const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const { permissionRequestSummary } = require(path.join(__dirname, '..', '..', 'dist', 'unit', 'lib', 'todex.js'));

const summary = (details) => permissionRequestSummary({ requestId: 'p', requestType: 'permission', title: 't', event: {}, data: { kind: 'tool', details } });

test('ACP approvals show the files and arguments the daemon lifted', () => {
  const file = summary({ tool_name: 'write_file', paths: ['/repo/a.ts', '', 3], rawInput: { Content: 'x' } });
  assert.equal(file.tool, 'write_file');
  assert.deepEqual(file.paths, ['/repo/a.ts']);
  assert.equal(file.input, undefined);

  const tool = summary({ tool_name: 'mcp_docs_query', inputPreview: '{ "q": 1 }', inputTruncated: true });
  assert.equal(tool.input, '{ "q": 1 }');
  assert.equal(tool.inputTruncated, true);
});

test('approvals of other providers gain no files or arguments', () => {
  const claude = summary({ tool_name: 'Edit', input: { file_path: '/repo/a.ts' } });
  assert.equal('paths' in claude, false);
  assert.equal('input' in claude, false);
});
