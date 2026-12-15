const test = require('node:test');
const assert = require('node:assert/strict');
const { encodeVoiceWav, VOICE_SAMPLE_RATE } = require('../../dist/unit/lib/transcription.js');

test('a voice clip is 16-bit mono PCM WAV, clamped and cut at the limit', () => {
  const wav = Buffer.from(encodeVoiceWav(Float32Array.from([0, 1, -1, 2, -2]), 60_000));
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.deepEqual([wav.readUInt16LE(20), wav.readUInt16LE(22), wav.readUInt32LE(24), wav.readUInt16LE(34)], [1, 1, VOICE_SAMPLE_RATE, 16]);
  assert.equal(wav.readUInt32LE(40), 10);
  assert.deepEqual([0, 1, 2, 3, 4].map((index) => wav.readInt16LE(44 + index * 2)), [0, 32767, -32768, 32767, -32768]);
  // Never longer than the service takes, however long the recorder ran on.
  assert.equal(encodeVoiceWav(new Float32Array(VOICE_SAMPLE_RATE * 3), 2_000).length, 44 + VOICE_SAMPLE_RATE * 2 * 2);
});
