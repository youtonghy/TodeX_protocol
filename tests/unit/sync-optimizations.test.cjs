const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');

const { parseMarkdownBlocks, parseMarkdownBlocksIncremental } = require('../../dist/unit/lib/markdown.js');
const {
  HistoryDecryptor,
  historyCommands,
  historyWrapsBatchFetcher,
} = require('../../dist/unit/lib/historyEncryption.js');
const {
  historyRecipientKeyPairFromSeed,
  historyRecipientId,
  wrapHistoryKey,
  encodeHistoryWrappedKey,
  openHistoryContent,
  sealHistoryContent,
  HistoryContentStream,
} = require('../../dist/unit/lib/historyCrypto.js');
const { encodeBase64Url } = require('../../dist/unit/lib/transportCrypto.js');
const {
  CONVERSATION_LIST_UPDATED,
  parseConversationListUpdate,
  V2ApiClient,
} = require('../../dist/unit/lib/v2.js');

test('parseMarkdownBlocksIncremental matches parseMarkdownBlocks across streaming growth', () => {
  const full = [
    '# Heading 1',
    '',
    'Paragraph one with | pipe | characters that are not a table.',
    'Second line of paragraph one.',
    '',
    '| Col A | Col B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '| 3 | 4 |',
    '',
    '- item 1',
    '  - nested 1a',
    '  - [x] nested task',
    '- item 2',
    '',
    '```ts',
    'const x = 1;',
    'const y = 2;',
    '```',
    '',
    '> quoted line',
    '',
    'Final trailing paragraph.',
  ].join('\n');

  let state;
  for (let len = 1; len <= full.length; len += 7) {
    const slice = full.slice(0, len);
    state = parseMarkdownBlocksIncremental(slice, state);
    assert.deepEqual(state.blocks, parseMarkdownBlocks(slice), `mismatch at length ${len}`);
  }
  state = parseMarkdownBlocksIncremental(full, state);
  assert.deepEqual(state.blocks, parseMarkdownBlocks(full));
  assert.ok(state.prefix.length > 0);
  assert.ok(state.prefixBlocks.length > 0);
});

test('HistoryDecryptor.prefetchConversationKeys batches wraps across conversations with yieldTurn', async () => {
  const seed = new Uint8Array(32).fill(7);
  const kp = historyRecipientKeyPairFromSeed(seed);
  const rid = encodeBase64Url(historyRecipientId(kp.publicKey));
  const kid1 = encodeBase64Url(new Uint8Array(16).fill(1));
  const kid2 = encodeBase64Url(new Uint8Array(16).fill(2));
  const dek1 = new Uint8Array(32).fill(11);
  const dek2 = new Uint8Array(32).fill(22);
  const wrapped1 = encodeHistoryWrappedKey(wrapHistoryKey({ kid: new Uint8Array(16).fill(1), dek: dek1 }, kp.publicKey));
  const wrapped2 = encodeHistoryWrappedKey(wrapHistoryKey({ kid: new Uint8Array(16).fill(2), dek: dek2 }, kp.publicKey));

  const title1 = encodeBase64Url(sealHistoryContent({ kid: new Uint8Array(16).fill(1), dek: dek1 }, 'conv-1', HistoryContentStream.EventFull, 0, new TextEncoder().encode('First Title')));
  const title2 = encodeBase64Url(sealHistoryContent({ kid: new Uint8Array(16).fill(2), dek: dek2 }, 'conv-2', HistoryContentStream.EventFull, 0, new TextEncoder().encode('Second Title')));

  let batchCalls = 0;
  let singleCalls = 0;
  const send = async (frame) => {
    if (frame.type === 'history.keys.wrapsBatch') {
      batchCalls += 1;
      assert.equal(frame.payload.rid, rid);
      return {
        wraps: {
          'conv-1': { [kid1]: wrapped1 },
          'conv-2': { [kid2]: wrapped2 },
        },
      };
    }
    throw new Error(`unexpected frame ${frame.type}`);
  };
  const decryptor = new HistoryDecryptor({
    seeds: [seed],
    fetchWraps: async () => { singleCalls += 1; return {}; },
    fetchWrapsBatch: historyWrapsBatchFetcher(send),
  });

  let yields = 0;
  await decryptor.prefetchConversationKeys(
    [
      { conversationId: 'conv-1', kids: [kid1] },
      { conversationId: 'conv-2', kids: [kid2] },
    ],
    { yieldTurn: async () => { yields += 1; } },
  );
  assert.equal(batchCalls, 1);
  assert.equal(singleCalls, 0);
  assert.equal(yields, 2);
  assert.equal(await decryptor.decryptTitle('conv-1', { kid: kid1, ct: title1 }), 'First Title');
  assert.equal(await decryptor.decryptTitle('conv-2', { kid: kid2, ct: title2 }), 'Second Title');
  assert.equal(singleCalls, 0);
  assert.equal(historyCommands.wrapsBatch([{ conversationId: 'c', kids: [kid1] }]).type, 'history.keys.wrapsBatch');
  decryptor.clear();
});

test('V2ApiClient.listConversationsConditional handles ETag and 304 Not Modified', async () => {
  const seenHeaders = [];
  const transport = {
    mode: 'plaintext',
    fetch: async (req) => {
      seenHeaders.push(req.headers ?? {});
      if (req.headers?.['if-none-match'] === '"v1-abc"') {
        return { status: 304, headers: { etag: '"v1-abc"' }, body: new Uint8Array() };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json', etag: '"v1-abc"' },
        body: new TextEncoder().encode(JSON.stringify({ conversations: [] })),
      };
    },
    fetchStream: async () => { throw new Error('unused'); },
    openSocket: () => { throw new Error('unused'); },
  };
  const api = new V2ApiClient({ serverUrl: 'http://127.0.0.1:7345', transport });
  const first = await api.listConversationsConditional({ includeChildren: true });
  assert.equal(first.notModified, false);
  assert.equal(first.etag, '"v1-abc"');
  assert.deepEqual(first.data, { conversations: [] });

  const second = await api.listConversationsConditional({ includeChildren: true, ifNoneMatch: first.etag });
  assert.equal(second.notModified, true);
  assert.equal(second.etag, '"v1-abc"');
  assert.equal(seenHeaders[1]['if-none-match'], '"v1-abc"');

  assert.equal(CONVERSATION_LIST_UPDATED, 'conversation.list.updated');
  assert.deepEqual(
    parseConversationListUpdate({ reason: 'status', conversationId: 'c1', status: 'running', updatedAt: '2026-12-19T00:00:00Z' }),
    { reason: 'status', conversationId: 'c1', status: 'running', updatedAt: '2026-12-19T00:00:00Z' },
  );
  assert.equal(parseConversationListUpdate({}), null);
  assert.ok(zlib.gzipSync(Buffer.from('ok')).length > 0);
});
