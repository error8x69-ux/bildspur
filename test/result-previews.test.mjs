import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { previewBucket } from '../site/preview-paths.mjs';
import { openCatalog } from '../tools/catalog.mjs';
import { createPreviewService } from '../tools/preview-service.mjs';
import { exportPublicPreviews, fillPublicPreviews, rememberPublicPreviews } from '../tools/public-previews.mjs';

test('public preview export includes recovered images and backfills public posts only', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bildspur-preview-'));
  const db = openCatalog(':memory:', { shared: true });
  try {
    const insert = db.prepare('INSERT INTO features(id,created,a,b,c,d,flags) VALUES (?,0,1,1,1,1,?)');
    insert.run(901, 1);
    insert.run(902, 2);
    const calls = [];
    const thumb = '2026/12/08/test.jpg';
    assert.equal(await fillPublicPreviews(db, async id => {
      calls.push(id);
      return [{ id, flags: 1, thumb }, { id: 902, flags: 2, thumb }];
    }, new AbortController().signal), 1);
    assert.deepEqual(calls, [901]);
    exportPublicPreviews(db, directory);
    const readBucket = id => JSON.parse(readFileSync(join(directory, `${previewBucket(id)}.json`), 'utf8'));
    assert.equal(readBucket(901)[901], thumb);
    assert.equal(readBucket(902)[902], undefined);
    assert.equal(readBucket(2599998)[2599998], '2018/06/13/618ec064b1af2c40.jpg');
    rememberPublicPreviews(db, [{ id: 901, flags: 2, thumb }]);
    assert.equal(db.prepare('SELECT path FROM public_previews WHERE id = 901').get().path, null);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('local preview uses the account entitlement and sends age proof only to the thumbnail host', async () => {
  const calls = [];
  const handler = createPreviewService('test-session', async (url, options) => {
    calls.push(`${url.origin}${url.pathname}`);
    if (url.pathname === '/api/user/ageVerified') return Response.json({ verified: true });
    if (url.pathname === '/api/user/getExcludedFlags') return Response.json({ excludedFlags: [
      { flag: 4, validUntil: Math.ceil(Date.now() / 1000) + 3600 },
    ] });
    if (url.pathname === '/api/items/get') {
      assert.equal(options.headers.Cookie, 'me=test-session');
      return Response.json({ items: [{ id: 77, flags: 2, thumb: '2026/12/08/example.jpg' }] });
    }
    if (url.pathname === '/api/user/avToken') return Response.json({ token: 'test-proof', validUntil: Math.ceil(Date.now() / 1000) + 3600 });
    assert.equal(url.origin, 'https://thumb.pr0.app');
    assert.equal(options.headers.Cookie, 'av=test-proof');
    return new Response(Uint8Array.of(255, 216, 255), { headers: { 'Content-Type': 'image/jpeg' } });
  }, 0);
  const server = createServer((request, response) => handler(new URL(request.url, 'http://localhost').searchParams, request, response));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/api/preview?id=77`;
    assert.equal((await fetch(`${url}&flags=2`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal(calls.length, 0);
    const headers = { 'Sec-Fetch-Site': 'same-origin' };
    const allowed = await fetch(`${url}&flags=2`, { headers });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(new Uint8Array(await allowed.arrayBuffer()), Uint8Array.of(255, 216, 255));
    assert.equal((await fetch(`${url}&flags=4`, { headers })).status, 404);
    assert.equal(calls.filter(url => url.includes('thumb.pr0.app')).length, 1);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
