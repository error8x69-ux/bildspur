import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catalogImportResumeAt, exportSharedCatalog, exportSharedVideoCatalog, openCatalog, runArchiveImport, verifyCatalog } from '../tools/catalog.mjs';

test('public images and videos fan out without credentials or advancing all-category cursors', { timeout: 15000 }, async t => {
  const out = mkdtempSync(join(tmpdir(), 'bildspur-public-'));
  const database = join(out, 'catalog.sqlite');
  const db = openCatalog(database, { shared: true });
  t.after(() => {
    db.close();
    rmSync(out, { recursive: true, force: true });
  });
  const items = [[1, 1], [250, 1], [600, 2], [620, 1], [800, 1], [821, 3], [1100, 1]].map(([id, flags]) => ({
    id, flags, created: id, image: `2026/12/05/post-${id}.${id >= 821 ? 'mp4' : 'jpg'}`,
  }));
  const full = { newest: 900, oldest: 895 };
  db.prepare('INSERT INTO state(name,value) VALUES (?,?)').run('scan', JSON.stringify(full));
  db.prepare('INSERT INTO features(id,created,a,b,c,d,flags) VALUES (800,800,1,2,3,4,1)').run();
  db.prepare('INSERT INTO video_jobs(id,flags) VALUES (2000,2)').run();
  db.prepare('INSERT INTO image_staging(id,source_hash,created,a,b,c,d,flags) VALUES (904,?,1,1,2,3,4,2)').run(Buffer.alloc(32));
  const requests = [];
  const reports = [];
  await runArchiveImport(db, {
    publicOnly: true, pages: 1, seconds: 12, archiveWorkers: 4, report: line => reports.push(line),
    decode: () => ({ data: Buffer.from([12, 31, 99, 255]), info: { width: 1, height: 1 } }),
    videoDecode: async () => ({ durationMs: 2000, hashes: Uint32Array.of(12, 31) }),
    async request(value, { headers }) {
      const start = performance.now();
      const url = new URL(value);
      assert.equal(new Headers(headers).has('cookie'), false);
      requests.push({ url, start });
      if (url.pathname === '/api/items/get') {
        assert.equal(url.searchParams.get('flags'), '1');
        assert.equal(url.searchParams.has('id'), false);
        if (url.searchParams.has('newer')) {
          const eligible = items.filter(item => item.id > Number(url.searchParams.get('newer')));
          return Response.json({ items: eligible.slice(0, 3), atStart: eligible.length <= 3 });
        }
        const eligible = items.filter(item => item.id < Number(url.searchParams.get('older') ?? Infinity)).reverse();
        return Response.json({ items: eligible.slice(0, 3), atEnd: eligible.length <= 3 });
      }
      assert.match(url.pathname, /^\/2026\/12\/05\/post-(1|250|620|1100)\.(jpg|mp4)$/);
      return new Response(Uint8Array.of(1));
    },
  });
  assert.ok(reports.some(line => line.startsWith('4 Archivcrawler')));
  assert.ok(requests.slice(1).every(({ start }, index) => start - requests[index].start >= 490));
  assert.equal(requests.filter(({ url }) => url.searchParams.has('newer')).length, 3);
  assert.deepEqual(db.prepare('SELECT id FROM features ORDER BY id').all().map(row => row.id), [1, 250, 620, 800]);
  assert.equal(db.prepare('SELECT id FROM videos').get()?.id, 1100);
  assert.equal(db.prepare('SELECT attempts FROM video_jobs WHERE id = 2000').get()?.attempts, 0);
  assert.equal(db.prepare('SELECT flags FROM image_staging WHERE id = 904').get()?.flags, 2);
  assert.deepEqual(JSON.parse(db.prepare("SELECT value FROM state WHERE name = 'scan'").get().value), full);
  assert.equal(db.prepare("SELECT value FROM state WHERE name = 'archive_sections'").get(), undefined);

  const image = exportSharedCatalog(db, join(out, 'images'));
  const video = exportSharedVideoCatalog(db, join(out, 'videos'));
  assert.equal(image.coverage.historyComplete, false);
  assert.equal(video.coverage.historyComplete, false);
  assert.equal(image.sfwCoverage.historyComplete, true);
  assert.equal(video.sfwCoverage.historyComplete, true);
  assert.equal(video.sfwCoverage.pendingVideos, 0);
  assert.equal(video.coverage.pendingVideos, 1);
  db.prepare("DELETE FROM state WHERE name = 'scan'").run();
  assert.deepEqual(verifyCatalog(database, { shared: true }), { imageCount: 4, videoCount: 1 });
});

test('the public 64-crawler archive and authenticated import honor the same persisted Retry-After', { timeout: 8000 }, async t => {
  const db = openCatalog(':memory:', { shared: true });
  t.after(() => db.close());
  db.prepare('INSERT INTO state(name,value) VALUES (?,?)').run('sfw_scan', JSON.stringify({ newest: 100000, oldest: 98001 }));
  const reports = [];
  let calls = 0;
  await runArchiveImport(db, {
    publicOnly: true, pages: 2, seconds: 5, report: line => reports.push(line),
    async request() {
      calls++;
      return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    },
  });
  assert.equal(calls, 1);
  assert.ok(reports.some(line => line.startsWith('64 Archivcrawler')));
  assert.ok(catalogImportResumeAt(db) > Date.now());
  await runArchiveImport(db, { session: 'archive-test', pages: 1, seconds: 1, report() {},
    request() { assert.fail('an authenticated import would ignore the public pause'); } });
});
