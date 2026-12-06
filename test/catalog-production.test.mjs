import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catalogImportResumeAt, exportCatalog, openCatalog, scanPage } from '../tools/catalog.mjs';

const feed = (items, atEnd = false) => Response.json({ items, atEnd });
const post = (id, flags, image = `2026/12/05/corpus${id}.jpg`) => ({ id, flags, image, created: id });
const decode = async () => ({ data: new Uint8Array(64), info: { width: 4, height: 4 } });

test('empty startup cannot permanently finish the historical scan', async () => {
  const db = openCatalog(':memory:');
  try {
    await assert.rejects(scanPage(db, { request: async () => feed([], true), delay: 0 }), /Import nicht weiter/);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM state').get().count, 0);
  } finally { db.close(); }
});

test('public coverage distinguishes scanned post IDs from the images actually indexed', async () => {
  const db = openCatalog(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'bildspur-coverage-'));
  try {
    const request = async url => {
      if (url.pathname === '/api/items/get') {
        assert.equal(url.searchParams.get('flags'), '1');
        assert.equal(url.searchParams.has('promoted'), false);
        return feed([post(200, 1), post(190, 1), post(185, 3), post(180, 1, 'video.mp4')], true);
      }
      assert.equal(url.hostname, 'img.pr0.app');
      if (url.pathname.endsWith('corpus200.jpg')) return new Response(new Uint8Array(1));
      assert.ok(url.pathname.endsWith('corpus190.jpg'));
      return new Response(null, { status: 404 });
    };
    await scanPage(db, { request, decode, delay: 0 });
    const manifest = exportCatalog(db, dir);
    assert.equal(manifest.count, 1);
    assert.deepEqual(manifest.coverage, { newestId: 200, oldestId: 180, historyComplete: true, refreshPending: false, skippedImages: 1 });
    assert.equal(manifest.indexedNewestAt, new Date(200_000).toISOString());
    assert.equal(manifest.packs[0].minId, 200);
    assert.equal(manifest.packs[0].maxId, 200);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the time budget covers the whole uncommitted page', async () => {
  const db = openCatalog(':memory:');
  try {
    const stop = new AbortController();
    const request = async url => {
      if (url.pathname === '/api/items/get') return feed([post(2, 1), post(1, 1)], true);
      stop.abort();
      return new Response(new Uint8Array(1));
    };
    await assert.rejects(scanPage(db, { request, decode, delay: 0, deadline: stop.signal }), { name: 'AbortError' });
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM features').get().count, 0);
  } finally { db.close(); }
});

test('image downloads overlap but share one request spacing limit and a three-task bound', { timeout: 2_000 }, async () => {
  const db = openCatalog(':memory:');
  try {
    const delay = 15;
    const times = [];
    const reached = Promise.withResolvers();
    const release = Promise.withResolvers();
    let active = 0;
    let maximum = 0;
    const request = async url => {
      if (url.pathname === '/api/items/get') return feed([8, 7, 6, 5, 4, 3].map(id => post(id, 1)), true);
      times.push(performance.now());
      maximum = Math.max(maximum, ++active);
      if (active === 3) reached.resolve();
      await release.promise;
      active--;
      return new Response(new Uint8Array(1));
    };
    const importing = scanPage(db, { request, decode, delay });
    await reached.promise;
    release.resolve();
    assert.equal((await importing).added, 6);
    assert.equal(maximum, 3);
    assert.ok(times.slice(1).every((time, i) => time - times[i] >= delay - 1), times.join(', '));
  } finally { db.close(); }
});

test('Retry-After stops queued requests and persists without publishing a partial page', { timeout: 2_000 }, async () => {
  const db = openCatalog(':memory:');
  try {
    const time = Date.UTC(2026, 11, 6);
    const now = () => time;
    const reached = Promise.withResolvers();
    const requested = [];
    const request = async (url, { signal }) => {
      if (url.pathname === '/api/items/get') return feed([8, 7, 6, 5, 4, 3].map(id => post(id, 1)), true);
      requested.push(url.pathname);
      if (requested.length === 3) reached.resolve();
      await reached.promise;
      if (url.pathname.endsWith('corpus8.jpg')) {
        return new Response(null, { status: 429, headers: { 'Retry-After': '37' } });
      }
      signal.throwIfAborted();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    };
    await assert.rejects(scanPage(db, { request, decode, delay: 0, now }), /HTTP 429/);
    assert.equal(requested.length, 3);
    assert.equal(catalogImportResumeAt(db), time + 37_000);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM state WHERE name = 'scan'").get().count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM features').get().count, 0);
  } finally { db.close(); }
});
