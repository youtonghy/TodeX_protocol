const test = require('node:test');
const assert = require('node:assert/strict');
const {
  liveTranscriptFileName, liveTranscriptNotice, liveTranscriptPromptContent, liveTranscriptStale, parseLiveTranscriptLinks,
} = require('../../dist/unit/lib/liveTranscript.js');

const upload = { backendId: 'b1', uploadId: 'u1', path: '/tmp/todex/file/u1/Main (live).md', name: 'Main (live).md' };

test('file names drop path separators and leading dots', () => {
  assert.equal(liveTranscriptFileName('Refactor checkout'), 'Refactor checkout (live).md');
  assert.equal(liveTranscriptFileName('../a/b: c'), 'a b c (live).md');
  assert.equal(liveTranscriptFileName('   '), 'conversation (live).md');
  assert.ok(liveTranscriptFileName('x'.repeat(300)).length <= 80 + ' (live).md'.length);
});

test('the transcript is announced once per path', () => {
  assert.deepEqual(liveTranscriptPromptContent(undefined), []);
  const link = { sourceConversationId: 'main', sourceTitle: 'Main' };
  assert.deepEqual(liveTranscriptPromptContent(link), [], 'nothing uploaded yet');
  const linked = { ...link, upload };
  assert.deepEqual(liveTranscriptPromptContent(linked), [
    { type: 'text', text: liveTranscriptNotice(upload.path, 'Main') },
    { type: 'file', path: upload.path, name: upload.name },
  ]);
  assert.match(liveTranscriptNotice(upload.path, 'Main'), /read it again/);
  assert.deepEqual(liveTranscriptPromptContent({ ...linked, announcedPath: upload.path }), []);
  assert.equal(liveTranscriptPromptContent({ ...linked, announcedPath: '/tmp/todex/file/old/x.md' }).length, 2);
});

test('a link is stale until the file holds the source\'s last event', () => {
  const link = { sourceConversationId: 'main', sourceTitle: 'Main' };
  assert.equal(liveTranscriptStale(link, 4), true);
  assert.equal(liveTranscriptStale({ ...link, upload, syncedSequence: 4 }, 4), false);
  assert.equal(liveTranscriptStale({ ...link, upload, syncedSequence: 4 }, 6), true);
  assert.equal(liveTranscriptStale({ ...link, upload, syncedSequence: 0 }, undefined), false);
});

test('persisted links are validated', () => {
  assert.deepEqual(parseLiveTranscriptLinks(null), {});
  assert.deepEqual(parseLiveTranscriptLinks([]), {});
  const parsed = parseLiveTranscriptLinks({
    side: { sourceConversationId: 'main', sourceTitle: 'Main', upload, syncedSequence: 3, announcedPath: upload.path },
    bare: { sourceConversationId: 'main' },
    self: { sourceConversationId: 'self' },
    broken: { sourceConversationId: 4 },
    badUpload: { sourceConversationId: 'main', sourceTitle: 'Main', upload: { path: 1 }, syncedSequence: 3 },
  });
  assert.deepEqual(Object.keys(parsed).sort(), ['badUpload', 'bare', 'side']);
  assert.deepEqual(parsed.side, { sourceConversationId: 'main', sourceTitle: 'Main', upload, syncedSequence: 3, announcedPath: upload.path });
  assert.deepEqual(parsed.bare, { sourceConversationId: 'main', sourceTitle: '' });
  assert.deepEqual(parsed.badUpload, { sourceConversationId: 'main', sourceTitle: 'Main' });
});
