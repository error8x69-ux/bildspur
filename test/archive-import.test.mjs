import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catalogImportResumeAt, exportSharedCatalog, openCatalog, runArchiveImport } from '../tools/catalog.mjs';

test('one verified, paced session indexes both archive ends and videos without a duplicate feed', { timeout: 12000 }, async () => {
  const db = openCatalog(':memory:', { shared: true });
  try {
    const item = { id: 101, image: '2026/12/06/new.jpg', flags: 1, created: 101 };
    const video = { ...item, id: 102, image: '2026/12/06/new.mp4' };
    const oldItems = [1, 4].map(id => ({ ...item, id, image: `2007/01/01/old-${id}.jpg`, created: id }));
    const media = Buffer.from([8, 3, 5]);
    const both = Promise.withResolvers();
    const verification = [];
    const requestStarts = [];
    const reports = [];
    let feeds = 0;
    let ascendingFeeds = 0;
    await runArchiveImport(db, {
      session: 'archive-test', pages: 1, seconds: 8, report: line => reports.push(line),
      decode(bytes) {
        assert.deepEqual(bytes, media);
        return { data: Buffer.from([12, 31, 99, 255]), info: { width: 1, height: 1 } };
      },
      async videoDecode(reply, extension) {
        assert.equal(extension, 'mp4');
        assert.deepEqual(Buffer.from(await reply.arrayBuffer()), media);
        return { durationMs: 2000, hashes: Uint32Array.of(12, 31) };
      },
      async request(value, { signal }) {
        requestStarts.push(performance.now());
        const url = new URL(value);
        switch (url.pathname) {
          case '/api/user/ageVerified':
            verification.push('age');
            return Response.json({ verified: true });
          case '/api/user/getExcludedFlags':
            verification.push('categories');
            return Response.json({ excludedFlags: [] });
          case '/api/items/get':
            if (url.searchParams.get('older') === '4') return Response.json({ items: [oldItems[0]], atEnd: true });
            assert.equal(url.searchParams.has('id'), false);
            if (++feeds === 2) both.resolve();
            await Promise.race([both.promise, new Promise((_, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            })]);
            if (url.searchParams.get('newer') === '0') {
              ascendingFeeds++;
              return Response.json({ items: oldItems, atStart: false });
            }
            return Response.json({ items: [video, item], atEnd: false });
          default:
            if (url.pathname === `/${video.image}`) return new Response(media);
            assert.equal(url.host, 'img.pr0.app');
            assert.ok([item, ...oldItems].some(post => url.pathname === `/${post.image}`));
            return new Response(media);
        }
      },
    });

    assert.deepEqual(verification, ['age', 'categories']);
    assert.ok(reports.some(line => line.includes('12 Videocrawler')));
    assert.ok(requestStarts.slice(1).every((start, index) => start - requestStarts[index] >= 490));
    assert.equal(feeds, 2);
    assert.equal(ascendingFeeds, 1);
    assert.deepEqual(db.prepare('SELECT id FROM features ORDER BY id').all().map(row => row.id), [1, 4, item.id]);
    const progress = Object.fromEntries(db.prepare('SELECT name, value FROM state').all().map(row => [row.name, JSON.parse(row.value)]));
    assert.equal(progress.scan.oldest, item.id);
    assert.equal(progress.scan_from_oldest.newest, 4);
    assert.equal(progress.video_feed, undefined);
    assert.equal(db.prepare('SELECT id FROM videos').get()?.id, video.id);
  } finally { db.close(); }
});

test('eight sections cover sparse archive IDs exactly once and only then declare coverage complete', { timeout: 34000 }, async () => {
  const db = openCatalog(':memory:', { shared: true });
  const out = mkdtempSync(join(tmpdir(), 'bildspur-sections-'));
  const items = [1, 1000, 1001, 2000, 2001, 3000, 3001, 4000, 4001, 5000,
    5001, 6000, 6001, 7000, 7001, 7500, 8001, 10000].map(id => ({
    id, image: `2016/01/01/archive-${id}.jpg`, flags: 1, created: id,
  }));
  const downloads = [];
  const starts = [];
  const feed = { newest: 10000, oldest: 8001 };
  db.prepare('INSERT INTO state(name, value) VALUES (?,?)').run('scan', JSON.stringify(feed));
  try {
    await runArchiveImport(db, {
      session: 'archive-test', pages: 1, videoPages: 0, archiveWorkers: 8, seconds: 28, report() {},
      decode: () => ({ data: Buffer.from([12, 31, 99, 255]), info: { width: 1, height: 1 } }),
      async request(value) {
        const url = new URL(value);
        if (url.pathname === '/api/user/ageVerified') return Response.json({ verified: true });
        if (url.pathname === '/api/user/getExcludedFlags') return Response.json({ excludedFlags: [] });
        if (url.pathname !== '/api/items/get') {
          downloads.push(Number(/archive-(\d+)\.jpg$/.exec(url.pathname)?.[1]));
          return new Response(Uint8Array.of(1));
        }
        if (url.searchParams.has('newer')) {
          const cursor = Number(url.searchParams.get('newer'));
          starts.push(cursor);
          const eligible = items.filter(item => item.id > cursor);
          return Response.json({ items: eligible.slice(0, 3), atStart: eligible.length <= 3 });
        }
        const cursor = Number(url.searchParams.get('older') ?? Infinity);
        const eligible = items.filter(item => item.id < cursor).reverse();
        return Response.json({ items: eligible.slice(0, 3), atEnd: eligible.length <= 3 });
      },
    });
    assert.deepEqual(starts.sort((a, b) => a - b), [0, 1000, 2000, 3000, 4000, 5000, 6000]);
    const expected = items.filter(item => item.id < 8001).map(item => item.id);
    assert.deepEqual(downloads.sort((a, b) => a - b), expected);
    assert.deepEqual(db.prepare('SELECT id FROM features ORDER BY id').all().map(row => row.id), expected);
    const complete = exportSharedCatalog(db, out).coverage;
    assert.equal(complete.historyComplete, true);
    assert.equal(complete.oldestId, 7001);
    assert.equal(complete.oldestFirstThroughId, 7000);

    // Losing an earlier checkpoint must not join the finished sections behind it.
    db.prepare('DELETE FROM state WHERE name = ?').run('scan_section_2');
    const partial = exportSharedCatalog(db, out).coverage;
    assert.equal(partial.historyComplete, false);
    assert.equal(partial.oldestFirstThroughId, 2000);
    assert.equal(partial.activeArchiveSections, 1);
  } finally {
    db.close();
    assert.ok(out.startsWith(join(tmpdir(), 'bildspur-sections-')));
    rmSync(out, { recursive: true, force: true });
  }
});

test('one upstream rate limit releases waiting archive slots across all 64 workers', { timeout: 8000 }, async () => {
  const db = openCatalog(':memory:', { shared: true });
  const reports = [];
  const feed = { newest: 100000, oldest: 98001 };
  db.prepare('INSERT INTO state(name, value) VALUES (?,?)').run('scan', JSON.stringify(feed));
  let archiveRequests = 0;
  try {
    await runArchiveImport(db, {
      session: 'archive-test', pages: 2, seconds: 5, report: line => reports.push(line),
      async request(value) {
        const url = new URL(value);
        if (url.pathname === '/api/user/ageVerified') return Response.json({ verified: true });
        if (url.pathname === '/api/user/getExcludedFlags') return Response.json({ excludedFlags: [] });
        archiveRequests++;
        return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
      },
    });
    assert.equal(archiveRequests, 1);
    assert.ok(reports.some(line => line.startsWith('64 Archivcrawler')));
    assert.ok(catalogImportResumeAt(db) > Date.now());
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM state WHERE name LIKE 'scan_section_%'").get().count, 0);
  } finally { db.close(); }
});
