import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { test } from 'node:test';
import { loadPack } from '../site/catalog.mjs';
import { rowBytes } from '../site/fingerprint.mjs';
import { readIndexBytes, transportName, validGzipSize } from '../site/pack-transport.mjs';
import { encodeVideoPack, iterateVideoPack, loadVideoPack, maxVideoFrames, sampleMs } from '../site/video-format.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 20);

test('compressed image and video packs retain the same checked binary records', async t => {
  const image = new Uint8Array(rowBytes * 24);
  image[0] = 18;
  const clip = encodeVideoPack([{ id: 21, durationMs: 12000, hashes: new Uint32Array(2 * 24).fill(0x1234) }]);
  const imagePack = { count: 24, file: `p-${hash(image)}.bin`, gzipBytes: gzipSync(image).byteLength };
  const videoPack = { count: 1, bytes: clip.byteLength, file: `v-${hash(clip)}.bin`, gzipBytes: gzipSync(clip).byteLength };
  const responses = new Map([
    [transportName(imagePack), gzipSync(image)],
    [transportName(videoPack), gzipSync(clip)],
  ]);
  t.mock.method(globalThis, 'fetch', async url => new Response(responses.get(new URL(url).pathname.split('/').at(-1))));
  assert.deepEqual(new Uint8Array((await loadPack(imagePack)).buffer), image);
  const [record] = iterateVideoPack(await loadVideoPack(videoPack));
  assert.equal(record.id, 21);
  assert.deepEqual(record.hashes, new Uint32Array(2 * 24).fill(0x1234));
});

test('a compressed pack cannot expand beyond its manifest size', async () => {
  const bytes = gzipSync(new Uint8Array(8192));
  await assert.rejects(readIndexBytes(new Response(bytes), 1024, true), /größer/);
  await assert.rejects(readIndexBytes(new Response(bytes), 8193, true), /unvollständig/);
  await assert.rejects(readIndexBytes(new Response(bytes.subarray(0, -4)), 8192, true));
  assert.equal(validGzipSize({ gzipBytes: 8192 }, 8192), false);
});

test('full video records can exceed the old ten-minute limit', () => {
  const frames = 24 * 60 * 60 * 1000 / sampleMs;
  assert.ok(frames <= maxVideoFrames);
  const hashes = new Uint32Array(2 * frames);
  hashes[hashes.length - 1] = 42;
  const encoded = encodeVideoPack([{ id: 123, durationMs: frames * sampleMs, hashes }]);
  const [record] = iterateVideoPack(new DataView(encoded.buffer));
  assert.equal(record.durationMs, 86400000);
  assert.equal(record.hashes.at(-1), 42);
});
