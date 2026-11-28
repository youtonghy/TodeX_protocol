const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const outline = require(path.join(__dirname, '../../dist/unit/lib/turnOutline.js'));

function prompt(sequence, content, extra = {}) {
  return { schemaVersion: 2, eventId: `event-${sequence}`, conversationId: 'c', sequence,
    time: '2026-11-29T00:00:00.000Z', type: 'message.created', payload: { role: 'user', content, turnId: `t${sequence}`, ...extra } };
}

test('a turns page labels its prompts and keeps the backend sequence list', () => {
  const first = outline.mergeTurnOutline(undefined, { sequences: [3, 9, 20], events: [prompt(9, '  fix the build '), prompt(20, 'ship it')] });
  assert.deepEqual(first.sequences, [3, 9, 20]);
  assert.deepEqual(first.previews, { 9: 'fix the build', 20: 'ship it' });
  assert.equal(outline.newestUnlabeledTurn(first), 3);
  assert.equal(outline.newestLabeledTurn(first), 20);

  const older = outline.mergeTurnOutline(first, { sequences: [3, 9, 20, 31], events: [prompt(3, 'start')] });
  assert.deepEqual(older.previews, { 3: 'start', 9: 'fix the build', 20: 'ship it' });
  assert.equal(outline.newestUnlabeledTurn(older), 31);
  // A prompt the backend could not read stays unlabelled; paging goes on below it.
  assert.equal(outline.newestUnlabeledTurn(older, 31), 0);
  assert.equal(outline.newestUnlabeledTurn(first, 9), 3);

  // A prompt the backend no longer lists (salvaged record) loses its label.
  const shrunk = outline.mergeTurnOutline(older, { sequences: [9, 20, 31], events: [] });
  assert.deepEqual(shrunk.previews, { 9: 'fix the build', 20: 'ship it' });
});

test('events that are not user prompts never label a turn', () => {
  const merged = outline.mergeTurnOutline(undefined, { sequences: [4], events: [
    { ...prompt(4, 'reply'), payload: { role: 'assistant', content: 'reply' } },
  ] });
  assert.deepEqual(merged.previews, {});
  assert.equal(outline.turnOutlinePreview({ ...prompt(5, 'x'), type: 'tool.started' }), undefined);
});

test('navigator turns merge loaded rows over the outline in journal order', () => {
  const merged = outline.mergeTurnOutline(undefined, { sequences: [3, 9, 20], events: [prompt(3, 'old'), prompt(9, 'middle')] });
  const turns = outline.outlineTurns({ ...merged, previews: { ...merged.previews, 20: null } }, [
    { id: 'row-9', sequence: 9, preview: 'middle (loaded)' },
    { id: 'row-30', sequence: 30, preview: 'newest' },
    { id: 'pending', preview: 'sending' },
  ]);
  assert.deepEqual(turns, [
    { sequence: 3, preview: 'old' },
    { sequence: 9, id: 'row-9', preview: 'middle (loaded)' },
    { sequence: 30, id: 'row-30', preview: 'newest' },
    { id: 'pending', preview: 'sending' },
  ]);
  assert.deepEqual(outline.outlineTurns(undefined, [{ id: 'a', sequence: 2, preview: 'a' }]), [{ sequence: 2, id: 'a', preview: 'a' }]);
});
