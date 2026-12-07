import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { cropRowBytes, encodeRows, format, rankRows } from '../site/fingerprint.mjs';
import { encodeVideoPack, sampleMs, videoFormat } from '../site/video-format.mjs';
import { createSearchService } from '../tools/search-service.mjs';
import { syncSearchSnapshot } from '../tools/search-snapshot.mjs';

async function writePack(root, directory, prefix, bytes) {
  const file = `${prefix}-${createHash('sha256').update(bytes).digest('hex').slice(0, 20)}.bin`;
  await writeFile(join(root, directory, file), bytes);
  return file;
}

test('parallel search service streams previews, preserves crops and finds a clip inside a longer video', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bildspur-search-'));
  const imageDir = 'index-data';
  const videoDir = 'video-index-data';
  const service = createSearchService(root, 3);
  const server = createServer(service.handle);
  try {
    await mkdir(join(root, imageDir));
    await mkdir(join(root, videoDir));
    const hash = Uint32Array.of(0x84a45d6, 0xbb2368aa, 0x7249066d, 0x26c98b46);
    const different = hash.map(word => ~word);
    const cropHashes = new Uint32Array(20);
    cropHashes.set(hash, 8);
    const batches = [
      [{ id: 12, date: 1, hash }, { id: 5, date: 0, hash }],
      [{ id: 9, date: 2, hash: different, cropHashes }],
      [{ id: 3, date: 2, hash: different }],
    ];
    const imagePacks = [];
    const expected = [];
    for (const [position, rows] of batches.entries()) {
      const flags = position + 1;
      const view = encodeRows(rows, { stride: cropRowBytes });
      const file = await writePack(root, imageDir, 'p', new Uint8Array(view.buffer));
      imagePacks.push({ file, count: rows.length, flags, rowBytes: cropRowBytes });
      rankRows(view, [{ hash }], expected, { broad: true, excluded: 5, flags, stride: cropRowBytes });
    }
    await writeFile(join(root, imageDir, 'manifest.json'), JSON.stringify({ format, audience: 'shared', count: 4, packs: imagePacks }));

    let seed = 51;
    const frames = Uint32Array.from({ length: 16 }, () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed;
    });
    const longer = new Uint32Array(100);
    longer.set(frames, 24);
    const bytes = encodeVideoPack([{ id: 81, hashes: longer, durationMs: longer.length / 2 * sampleMs }]);
    const file = await writePack(root, videoDir, 'v', bytes);
    await writeFile(join(root, videoDir, 'manifest.json'), JSON.stringify({ format: videoFormat, sampleMs,
      count: 1, packs: [{ file, count: 1, bytes: bytes.byteLength, flags: 4 }] }));

    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/search`;
    const post = (body, headers) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body) });
    async function query(body) {
      const response = await post(body);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type'), /ndjson/);
      return (await response.text()).trim().split('\n').map(line => JSON.parse(line));
    }
    const imageQuery = { medium: 'image', excluded: 5, queries: [{ hash: Array.from(hash) }], files: imagePacks.map(pack => pack.file) };
    const cold = await query(imageQuery);
    assert.deepEqual(cold.at(-1), { type: 'done', scanned: 4, skipped: 0, missing: false, results: expected });
    const warm = await query(imageQuery);
    assert.deepEqual(warm.at(-1), cold.at(-1));
    assert.ok(warm.some(message => message.type === 'progress' && message.results.length));
    assert.deepEqual((await query({ ...imageQuery, files: [] })).at(-1), { type: 'fallback' });
    assert.equal((await post(imageQuery, { Origin: 'https://other.invalid' })).status, 403);
    assert.equal((await post({ ...imageQuery, queries: [{ hash: [-1, 0, 0, 0] }] })).status, 400);

    const clip = await query({ medium: 'video', files: [file], query: { hashes: Array.from(frames), durationMs: frames.length / 2 * sampleMs } });
    assert.equal(clip.at(-1).type, 'done');
    assert.deepEqual(clip.at(-1).results.map(hit => [hit.id, hit.startMs, hit.flags]), [[81, 6000, 4]]);
  } finally {
    await service.close();
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
    await rm(root, { recursive: true, force: true });
  }
});

test('snapshot mirror verifies, unpacks and reuses a published fingerprint pack', async ({ mock }) => {
  const root = await mkdtemp(join(tmpdir(), 'bildspur-search-mirror-'));
  try {
    const rows = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, date: 0, hash: [1, 2, 3, 4] }));
    const bytes = new Uint8Array(encodeRows(rows, { stride: cropRowBytes }).buffer);
    const gzip = gzipSync(bytes);
    const file = `p-${createHash('sha256').update(bytes).digest('hex').slice(0, 20)}.bin`;
    const remote = { repository: 'owner/bildspur', revision: 'a'.repeat(40) };
    const images = { format, audience: 'shared', count: rows.length, packs: [{ file, count: rows.length,
      rowBytes: cropRowBytes, flags: 1, gzipBytes: gzip.length, remote }] };
    const videos = { format: videoFormat, sampleMs, count: 0, packs: [] };
    let downloads = 0;
    mock.method(globalThis, 'fetch', async url => {
      if (url.pathname === '/owner/bildspur/refs/heads/bildspur-data-catalog/catalog.json') {
        return Response.json({ format: 'bildspur-published-index-1', images, videos });
      }
      if (url.pathname === `/owner/bildspur/${remote.revision}/index-data/${file}.gz`) {
        downloads++;
        return new Response(gzip);
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    await syncSearchSnapshot('https://owner.github.io/bildspur/', root, () => {});
    await syncSearchSnapshot('https://owner.github.io/bildspur/', root, () => {});
    const local = JSON.parse(await readFile(join(root, 'index-data', 'manifest.json'), 'utf8'));
    assert.deepEqual(local.packs, [{ file, count: rows.length, rowBytes: cropRowBytes, flags: 1 }]);
    assert.deepEqual(new Uint8Array(await readFile(join(root, 'index-data', file))), bytes);
    assert.equal(downloads, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
