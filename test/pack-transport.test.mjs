import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { test } from 'node:test';
import { loadManifest, loadPack } from '../site/catalog.mjs';
import { format, rowBytes } from '../site/fingerprint.mjs';
import { packTransportUrl, readIndexBytes, transportName, validGzipSize, validPackRemote } from '../site/pack-transport.mjs';
import { encodeVideoDelta } from '../site/video-delta.mjs';
import {
  encodeVideoPack, iterateVideoPack, loadVideoPack, maxVideoFrames, sampleMs, validateVideoCatalog, videoFormat,
} from '../site/video-format.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 20);
const remote = { repository: 'Owner/bildspur', revision: 'ab'.repeat(20) };
const rawRoot = `https://raw.githubusercontent.com/${remote.repository}/${remote.revision}/`;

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

test('only commit-pinned remotes in the Pages owner and project can serve packs', () => {
  const file = 'p-1234567890abcdef1234.bin';
  const root = new URL('https://owner.github.io/bildspur/index-data/');
  assert.equal(packTransportUrl({ file }, root).href, `${root.href}${file}`);
  assert.equal(packTransportUrl({ file, remote }, root).href, `${rawRoot}index-data/${file}`);
  for (const other of [
    { ...remote, repository: 'Other/bildspur' },
    { ...remote, repository: 'Owner/other-repository' },
    { ...remote, repository: 'Owner/../bildspur' },
    { ...remote, repository: 'Owner/bildspur?query=1' },
    { ...remote, revision: 'main' },
    'https://other.example/index/',
    null,
  ]) {
    assert.equal(validPackRemote({ remote: other }, root), false);
    assert.throws(() => packTransportUrl({ file, remote: other }, root), /Speicherort/);
  }
  assert.equal(validPackRemote({ remote }, new URL('https://example.com/bildspur/index-data/')), false);
  assert.equal(validPackRemote({ remote }, new URL('file:///test/index-data/')), true);
  assert.throws(() => packTransportUrl({ file: '../manifest.json', remote }, root), /Speicherort/);
});

test('remote image and XOR-gzip video packs return original content and use no credentials', async t => {
  const image = new Uint8Array(rowBytes);
  image[0] = 18;
  const clip = encodeVideoPack([{ id: 21, durationMs: 12000, hashes: new Uint32Array(2 * 24).fill(0x1234) }]);
  const compressed = gzipSync(encodeVideoDelta(clip));
  const imagePack = { count: 1, file: `p-${hash(image)}.bin`, remote };
  const videoPack = { count: 1, bytes: clip.byteLength, file: `v-${hash(clip)}.bin`, gzipBytes: compressed.byteLength, delta: true, remote };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    calls.push(url.href);
    if (url.pathname.endsWith(imagePack.file)) return new Response(image);
    if (calls.length === 2) return new Response(null, { status: 503 });
    // Fetch removed gzip from HTTP, while the independent pack payload remains gzip-compressed.
    return new Response(compressed, { headers: { 'content-encoding': 'gzip' } });
  });
  assert.deepEqual(new Uint8Array((await loadPack(imagePack)).buffer), image);
  const [record] = iterateVideoPack(await loadVideoPack(videoPack));
  assert.deepEqual(record.hashes, new Uint32Array(2 * 24).fill(0x1234));
  assert.deepEqual(calls, [
    `${rawRoot}index-data/${imagePack.file}`,
    `${rawRoot}video-index-data/${videoPack.file}.dx.gz`,
    `${rawRoot}video-index-data/${videoPack.file}.dx.gz`,
  ]);
});

test('a CDN-decoded gzip package is sized after decoding and raw downloads are bounded', async () => {
  const image = new Uint8Array(rowBytes);
  const response = new Response(image, { headers: { 'content-encoding': 'gzip' } });
  assert.deepEqual(new Uint8Array(await readIndexBytes(response, rowBytes, true)), image);
  await assert.rejects(readIndexBytes(new Response(image), rowBytes - 1), /größer/);
  await assert.rejects(readIndexBytes(new Response(image), rowBytes + 1), /unvollständig/);
});

test('404s do not loop and the cache identity is shared across locations', async t => {
  const image = new Uint8Array(rowBytes);
  const pack = { count: 1, file: `p-${hash(image)}.bin` };
  const active = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: { open: async () => ({
      match: async path => active.has(path) ? new Response(active.get(path)) : undefined,
      put: async (path, response) => active.set(path, await response.arrayBuffer()),
    }) },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'caches', previous);
    else Reflect.deleteProperty(globalThis, 'caches');
  });
  const urls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url.href);
    return url.protocol === 'file:' ? new Response(image) : new Response(null, { status: 404 });
  });
  await loadPack(pack);
  assert.deepEqual(new Uint8Array((await loadPack({ ...pack, remote })).buffer), image);
  assert.equal(urls.length, 1);
  active.clear();
  await assert.rejects(loadPack({ ...pack, remote }), /HTTP 404/);
  assert.equal(urls.length, 2);
});

test('delta transport is rejected for image packs and requires a compressed video pack', async t => {
  const image = new Uint8Array(rowBytes);
  const imagePack = { count: 1, file: `p-${hash(image)}.bin`, delta: true };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ format, count: 1, packs: [imagePack] }));
  await assert.rejects(loadManifest(), /unbekanntes Format/);
  const videoPack = { count: 1, flags: 1, bytes: 24, file: 'v-1234567890abcdef1234.bin' };
  const videoCatalog = { format: videoFormat, sampleMs, count: 1, packs: [{ ...videoPack, delta: true, gzipBytes: 20 }] };
  assert.equal(validateVideoCatalog(videoCatalog), videoCatalog);
  assert.throws(() => validateVideoCatalog({ ...videoCatalog, packs: [{ ...videoPack, delta: true }] }), /ungültiges Format/);
  assert.throws(() => validateVideoCatalog({ ...videoCatalog, packs: [{ ...videoPack, delta: false, gzipBytes: 20 }] }), /ungültiges Format/);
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
