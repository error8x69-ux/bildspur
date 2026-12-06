import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { decodeVideoDelta, encodeVideoDelta, maxVideoPackBytes, videoRecordBytes } from '../site/video-delta.mjs';
import { encodeVideoPack, iterateVideoPack } from '../site/video-format.mjs';

const rows = [
  { id: 8, durationMs: 1500, hashes: Uint32Array.of(0xffffffff, 7, 0x87654321, 14, 0, 0) },
  { id: 7, durationMs: 50, hashes: Uint32Array.of(0x12345678, 14) },
  { id: 5, durationMs: 1000, hashes: Uint32Array.of(0x22222222, 7, 0x22222222, 7) },
];

test('video delta leaves record headers and first frames intact and XORs adjacent original frames', () => {
  const original = encodeVideoPack(rows);
  const padded = new Uint8Array(original.length + 13);
  padded.set(original, 7);
  const subarray = padded.subarray(7, 7 + original.length);
  const delta = encodeVideoDelta(subarray);
  assert.deepEqual(subarray, original);
  const deltaRows = [...iterateVideoPack(new DataView(delta.buffer))];
  assert.deepEqual(deltaRows, [
    { ...rows[0], hashes: Uint32Array.of(0xffffffff, 7, 0x789abcde, 9, 0x87654321, 14) },
    rows[1],
    { ...rows[2], hashes: Uint32Array.of(0x22222222, 7, 0, 0) },
  ]);
  assert.deepEqual(decodeVideoDelta(delta.buffer), original);
});

test('gzip delta transport reconstructs every byte and the original SHA digest', () => {
  const original = encodeVideoPack(rows);
  const transmitted = gzipSync(encodeVideoDelta(original));
  const decoded = decodeVideoDelta(gunzipSync(transmitted));
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  assert.deepEqual(decoded, original);
  assert.equal(digest(decoded), digest(original));
});

test('video delta rejects malformed records and oversized inputs before returning data', () => {
  const original = encodeVideoPack(rows);
  assert.throws(() => encodeVideoDelta(original.subarray(0, videoRecordBytes - 1)), /Unvollständiges/);
  assert.throws(() => decodeVideoDelta(original.subarray(0, -1)), /Ungültiger/);
  const malformed = new DataView(original.buffer);
  malformed.setUint32(8, 0xffffffff, true);
  assert.throws(() => decodeVideoDelta(malformed), /Ungültiger/);
  assert.throws(() => encodeVideoDelta(new Uint8Array(maxVideoPackBytes + 1)), /zu groß/);
});
