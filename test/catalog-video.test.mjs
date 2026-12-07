import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { iterateVideoPack, sampleMs, videoFormat } from '../site/video-format.mjs';
import { selectVideoPacks } from '../site/video-match.mjs';
import { ArchivePausedError } from '../tools/archive-pacer.mjs';
import { createPersonalAccess, createPublicAccess, discoverVideoPage, drainVideoJob, drainVideoQueue, exportSharedCatalog, exportSharedVideoCatalog, openCatalog, runVideoWorker, scanPage, verifyCatalog } from '../tools/catalog.mjs';
import { RetryableVideoError } from '../tools/video-import.mjs';

const decodeImage = async () => ({ data: new Uint8Array(64), info: { width: 4, height: 4 } });
function post(id, flags, extension, ageInMonths = 0) {
  const now = new Date();
  const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - ageInMonths, 1));
  return { id, flags, image: `${date.toISOString().slice(0, 10).replaceAll('-', '/')}/source-${id}.${extension}`, created: id };
}
const frames = Uint32Array.of(3, 5, 0, 0, 7, 9, 11, 13);
const sample = { durationMs: 2000, hashes: frames };

test('duration bands skip only too-short packs and retain their video records', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bildspur-video-duration-'));
  const db = openCatalog(':memory:', { shared: true });
  try {
    const insert = db.prepare('INSERT INTO videos (id, duration_ms, flags, hashes) VALUES (?, ?, 1, ?)');
    for (const [id, duration] of [[11, 5000], [50123, 12000], [100124, 20000], [300123, 48000], [300124, 12000]]) {
      insert.run(id, duration, Buffer.alloc((duration / sampleMs) * 8, 1));
    }
    const manifest = exportSharedVideoCatalog(db, dir);
    assert.equal(manifest.count, 5);
    assert.deepEqual(manifest.packs.map(pack => [pack.count, pack.maxDurationMs]), [[3, 12000], [1, 48000], [1, 20000]]);
    const result = selectVideoPacks(manifest.packs, { durationMs: 20000 });
    assert.equal(result.filtered, 3);
    const ids = result.packs.flatMap(({ file }) => {
      const bytes = readFileSync(join(dir, file));
      return [...iterateVideoPack(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength))].map(record => record.id);
    });
    assert.deepEqual(ids, [300123, 100124]);
    assert.equal(selectVideoPacks(manifest.packs, { durationMs: 2000 }).packs.length, 3);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shared collection keeps image and video rows separate and exports category video packs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bildspur-video-catalog-'));
  const db = openCatalog(':memory:', { shared: true });
  const acceptedExtensions = [];
  try {
    const list = [post(200, 1, 'jpg'), post(199, 2, 'WEBM'), post(198, 16, 'mp4'), post(197, 8, 'mp4')];
    const access = {
      async feed(url) {
        assert.equal(url.searchParams.get('flags'), '31');
        return Response.json({ items: list, atEnd: true });
      },
      async image(url, flags, _deadline, accept) {
        const id = Number(url.pathname.match(/source-(\d+)\./)[1]);
        assert.equal(url.origin, id === 200 ? 'https://img.pr0.app' : 'https://vid-hot.pr0.app');
        assert.equal(flags, list.find(post => post.id === id).flags);
        assert.equal(accept, id === 200 ? 'image/*' : 'video/*');
        return new Response(Uint8Array.of(id));
      },
    };
    const videoDecode = async (reply, extension) => {
      acceptedExtensions.push(extension);
      return new Uint8Array(await reply.arrayBuffer())[0] === 197 ? null : sample;
    };
    const result = await scanPage(db, { decode: decodeImage, access, delay: 0 });
    assert.deepEqual(result, { done: true, added: 1, queuedVideos: 3, skipped: 0, oldest: 197 });
    assert.deepEqual(acceptedExtensions, []);
    assert.deepEqual(await discoverVideoPage(db, { access, delay: 0 }), { done: true, queued: 0 });
    assert.deepEqual(await drainVideoJob(db, { access, delay: 0, videoDecode }), { id: 199, indexed: true });
    assert.deepEqual(await drainVideoJob(db, { access, delay: 0, videoDecode }), { id: 198, indexed: true });
    assert.deepEqual(await drainVideoJob(db, { access, delay: 0, videoDecode }), { id: 197, unavailable: true, retry: false, reason: 'decode' });
    assert.deepEqual(await drainVideoJob(db, { access, delay: 0, videoDecode }), { idle: true });
    assert.deepEqual(acceptedExtensions, ['webm', 'mp4', 'mp4']);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM features').get().count, 1);
    assert.deepEqual(db.prepare('PRAGMA table_info(videos)').all().map(row => row.name), ['id', 'duration_ms', 'flags', 'hashes']);

    const index = exportSharedVideoCatalog(db, dir);
    assert.equal(index.format, videoFormat);
    assert.equal(index.sampleMs, sampleMs);
    assert.equal(index.audience, 'shared');
    assert.equal(index.count, 2);
    assert.deepEqual(index.packs.map(pack => [pack.flags, pack.minId, pack.maxId]), [[2, 199, 199], [16, 198, 198]]);
    assert.deepEqual(index.coverage, { newestId: 200, oldestId: 197, historyComplete: true, refreshPending: false,
      backfillPending: false, discoveredVideos: 3, indexedVideos: 2, pendingVideos: 0, retryVideos: 0, unavailableVideos: 1 });
    for (const pack of index.packs) {
      const buffer = readFileSync(join(dir, pack.file));
      assert.equal(buffer.length, pack.bytes);
      assert.equal(pack.maxDurationMs, sample.durationMs);
      assert.equal(pack.file, `v-${createHash('sha256').update(buffer).digest('hex').slice(0, 20)}.bin`);
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      assert.deepEqual([...iterateVideoPack(view)], [{ id: pack.maxId, durationMs: sample.durationMs, hashes: frames }]);
    }
  } finally {
    db.close();
    assert.ok(dir.startsWith(join(tmpdir(), 'bildspur-video-catalog-')));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('video rate limiting preserves image progress and resumes the shared queue after Retry-After', async () => {
  const db = openCatalog(':memory:', { shared: true });
  try {
    const called = [];
    const items = [post(201, 1, 'jpg'), post(200, 1, 'mp4'), post(199, 4, 'webm')];
    let clock = Date.now();
    let rateLimited = true;
    const access = {
      async feed(url) {
        assert.equal(url.searchParams.get('flags'), '31');
        const id = Number(url.searchParams.get('id'));
        return Response.json({ items: id ? items.filter(item => item.id === id) : items, atEnd: true });
      },
      async image(url) {
        called.push(url.host);
        if (rateLimited && url.pathname.endsWith('source-200.mp4')) return new Response(null, { status: 429, headers: { 'Retry-After': '37' } });
        return new Response(Uint8Array.of(1));
      },
    };
    await scanPage(db, { decode: decodeImage, access, delay: 0 });
    assert.deepEqual(called, ['img.pr0.app']);
    const options = { access, delay: 0, videoDecode: async () => sample, now: () => clock };
    const resumeAt = clock + 37_000;
    assert.deepEqual(await drainVideoJob(db, options), { id: 200, paused: true, resumeAt, unavailable: false, retry: true, reason: 'rate-limit' });
    assert.deepEqual(await discoverVideoPage(db, options), { paused: true, resumeAt });
    assert.deepEqual(await drainVideoJob(db, options), { paused: true, resumeAt });
    assert.deepEqual(called, ['img.pr0.app', 'vid-hot.pr0.app']);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM features').get().count, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM video_jobs').get().count, 2);
    clock = resumeAt;
    rateLimited = false;
    assert.deepEqual(await drainVideoJob(db, options), { id: 200, indexed: true });
    assert.deepEqual(await drainVideoJob(db, options), { id: 199, indexed: true });
    assert.deepEqual(await drainVideoJob(db, options), { idle: true });
  } finally { db.close(); }
});

test('four video workers decode distinct jobs from recent listings without exact-ID requests', { timeout: 2000 }, async () => {
  const db = openCatalog(':memory:', { shared: true });
  const items = [post(215, 1, 'mp4'), post(214, 2, 'webm'), post(213, 4, 'mp4'), post(212, 8, 'webm')];
  const lookedUp = [];
  const active = new Set();
  const resultIds = [];
  let peak = 0;
  const overlap = Promise.withResolvers();
  const access = {
    async feed(url) {
      const id = Number(url.searchParams.get('id'));
      if (id) lookedUp.push(id);
      return Response.json({ items: id ? items.filter(item => item.id === id) : items, atEnd: true });
    },
    async image(url) { return new Response(url.pathname.match(/source-(\d+)\./)[1]); },
  };
  try {
    await discoverVideoPage(db, { access, delay: 0 });
    await drainVideoQueue(db, { access, delay: 0, workers: 4, async videoDecode(reply) {
      const id = Number(await reply.text());
      assert.equal(active.has(id), false);
      active.add(id);
      peak = Math.max(peak, active.size);
      if (active.size === 4) overlap.resolve();
      await overlap.promise;
      active.delete(id);
      return sample;
    }, onResult(result) {
      if (result.indexed) resultIds.push(result.id);
    } });
    assert.equal(peak, 4);
    assert.deepEqual(lookedUp, []);
    assert.deepEqual(resultIds.toSorted((a, b) => b - a), [215, 214, 213, 212]);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM videos').get().count, 4);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM video_jobs').get().count, 0);
  } finally { db.close(); }
});

test('parallel Retry-After stops undispatched work and preserves the other claimed job', { timeout: 2000 }, async () => {
  const db = openCatalog(':memory:', { shared: true });
  const items = [post(215, 1, 'mp4'), post(214, 2, 'webm'), post(213, 4, 'mp4')];
  const lookedUp = [];
  const secondLookup = Promise.withResolvers();
  const limiterSaved = Promise.withResolvers();
  const clock = Date.now();
  const access = {
    async feed(url) {
      const id = Number(url.searchParams.get('id'));
      if (!id) return Response.json({ items, atEnd: true });
      lookedUp.push(id);
      if (id === 215) {
        await secondLookup.promise;
        return new Response(null, { status: 429, headers: { 'Retry-After': '37' } });
      }
      secondLookup.resolve();
      await limiterSaved.promise;
      return Response.json({ items: items.filter(item => item.id === id), atEnd: true });
    },
    async image() { assert.fail('No new media request should reach a paused source'); },
  };
  try {
    await discoverVideoPage(db, { access: { ...access }, delay: 0 });
    const options = { access, delay: 0, now: () => clock, async videoDecode() { assert.fail('No video should be decoded'); } };
    await drainVideoQueue(db, { ...options, onResult(result) {
      if (result.reason === 'rate-limit') limiterSaved.resolve();
    } });
    assert.deepEqual(lookedUp, [215, 214]);
    const rows = db.prepare('SELECT id, attempts, failure FROM video_jobs ORDER BY id DESC').all();
    assert.deepEqual(rows.map(row => [row.id, row.attempts, row.failure]), [[215, 1, 'rate-limit'], [214, 0, null], [213, 0, null]]);
    assert.deepEqual(await drainVideoJob(db, options), { paused: true, resumeAt: clock + 37_000 });

    const resumeAt = clock + 60_000;
    db.prepare('INSERT INTO state (name,value) VALUES (?,?)').run('image_worker', JSON.stringify({ resumeAt }));
    assert.deepEqual(await discoverVideoPage(db, { ...options, refresh: true }), { paused: true, resumeAt });
    assert.deepEqual(await drainVideoJob(db, options), { paused: true, resumeAt });
    assert.deepEqual(lookedUp, [215, 214]);
  } finally { db.close(); }
});

test('discovery wakes an idle lane while a previously queued video is still decoding', { timeout: 2000 }, async () => {
  const db = openCatalog(':memory:', { shared: true });
  const longClip = post(215, 1, 'mp4');
  const shortClip = post(214, 2, 'webm');
  const longDecoding = Promise.withResolvers();
  const shortDecoding = Promise.withResolvers();
  const decoded = [];
  const access = {
    async verify() { assert.fail('The shared session has already been verified'); },
    async feed(url) {
      const id = Number(url.searchParams.get('id'));
      if (!id) await longDecoding.promise;
      return Response.json({ items: [id === longClip.id ? longClip : shortClip], atEnd: true });
    },
    async image(url) { return new Response(url.pathname.match(/source-(\d+)\./)[1]); },
  };
  try {
    db.prepare('INSERT INTO video_jobs(id,flags) VALUES (?,?)').run(longClip.id, longClip.flags);
    await runVideoWorker(db, { access, verified: true, pages: 1, delay: 0, async videoDecode(reply) {
      const id = Number(await reply.text());
      if (id === longClip.id) {
        longDecoding.resolve();
        await shortDecoding.promise;
      } else {
        shortDecoding.resolve();
      }
      decoded.push(id);
      return sample;
    } });
    assert.deepEqual(decoded, [shortClip.id, longClip.id]);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM videos').get().count, 2);
  } finally { db.close(); }
});

test('a late video job wakes a worker while the external producer is still running', { timeout: 2000 }, async () => {
  const db = openCatalog(':memory:', { shared: true });
  const item = post(215, 1, 'mp4');
  const discovered = Promise.withResolvers();
  const externalProducer = Promise.withResolvers();
  const decoded = Promise.withResolvers();
  const videoJobs = new EventTarget();
  const deadline = AbortSignal.timeout(1500);
  let verifications = 0;
  const access = {
    async verify() { verifications++; },
    async feed(url) {
      const id = Number(url.searchParams.get('id'));
      if (!id) discovered.resolve();
      return Response.json({ items: id ? [item] : [post(214, 1, 'jpg')], atEnd: true });
    },
    async image() { return new Response(Uint8Array.of(1)); },
  };
  try {
    const worker = runVideoWorker(db, { access, pages: 1, delay: 0, deadline, videoJobs, externalProducer: externalProducer.promise, async videoDecode() {
      decoded.resolve(true);
      return sample;
    } });
    await discovered.promise;
    await nextTurn();
    db.prepare('INSERT INTO video_jobs(id,flags) VALUES (?,?)').run(item.id, item.flags);
    videoJobs.dispatchEvent(new Event('queued'));
    const woke = await Promise.race([decoded.promise, worker.then(() => false)]);
    externalProducer.resolve();
    await worker;
    assert.equal(woke, true);
    assert.equal(verifications, 1);
    assert.equal(db.prepare('SELECT id FROM videos').get().id, item.id);
  } finally { db.close(); }
});

test('a shared archive pause leaves a claimed but undispatched video attempt unchanged', async () => {
  const db = openCatalog(':memory:', { shared: true });
  const item = post(215, 1, 'mp4');
  const resumeAt = Date.now() + 50_000;
  const access = {
    async feed() { return Response.json({ items: [item], atEnd: true }); },
    async image() { throw new ArchivePausedError(resumeAt); },
  };
  try {
    await discoverVideoPage(db, { access, delay: 0 });
    assert.deepEqual(await drainVideoJob(db, { access, delay: 0 }), { paused: true, resumeAt });
    assert.equal(db.prepare('SELECT attempts FROM video_jobs WHERE id = ?').get(item.id).attempts, 0);
    assert.equal(db.prepare("SELECT 1 FROM state WHERE name = 'video_worker'").get(), undefined);
  } finally { db.close(); }
});

test('dated videos try colder delivery tiers only after a missing response, with a video-scoped credential', async () => {
  const db = openCatalog(':memory:', { shared: true });
  const called = [];
  const access = createPersonalAccess('test-session', async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (url.hostname === 'pr0.app') {
      assert.equal(options.headers.Cookie, 'me=test-session');
      if (url.pathname === '/api/user/ageVerified') return Response.json({ verified: true });
      if (url.pathname === '/api/user/getExcludedFlags') return Response.json({ excludedFlags: [] });
      if (url.pathname === '/api/user/avToken') {
        return Response.json({ token: 'test-video-token', validUntil: Math.floor(Date.now() / 1000) + 600 });
      }
      return Response.json({ items: [post(190, 2, 'webm', 18)], atEnd: true });
    }
    called.push(url.hostname);
    assert.equal(options.headers.Accept, 'video/*');
    assert.equal(options.headers.Cookie, 'av=test-video-token');
    assert.equal(url.search, '');
    if (url.hostname === 'vid-cool.pr0.app') return new Response(null, { status: 404 });
    if (url.hostname === 'vid-cold.pr0.app') return new Response(null, { status: 410 });
    return new Response(Uint8Array.of(1));
  });
  try {
    await access.verify();
    await assert.rejects(access.image(new URL('https://vid-unknown.pr0.app/malformed.webm'), 2, undefined, 'video/*'), /Herkunft/);
    assert.equal((await discoverVideoPage(db, { access, delay: 0 })).queued, 1);
    assert.equal((await drainVideoJob(db, { videoDecode: async () => sample, access, delay: 0 })).indexed, true);
    assert.deepEqual(called, ['vid-cool.pr0.app', 'vid-cold.pr0.app', 'vid-freeze.pr0.app']);
  } finally { db.close(); }
});

test('the v3 upgrade preserves existing fingerprints and independently finds older videos', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bildspur-video-catalog-'));
  const path = join(dir, 'old.sqlite');
  let db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA user_version = 3;
      CREATE TABLE state(name TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE features(id INTEGER PRIMARY KEY,created INTEGER,a INTEGER,b INTEGER,c INTEGER,d INTEGER,flags INTEGER);
      CREATE TABLE videos(id INTEGER PRIMARY KEY, duration_ms INTEGER CHECK(duration_ms > 1000 AND duration_ms <= 600000),
        flags INTEGER, hashes BLOB CHECK(length(hashes) BETWEEN 24 AND 9600));
      CREATE INDEX videos_flags_id ON videos(flags, id DESC);
      INSERT INTO features VALUES(99,1,2,3,4,5,1);
      INSERT INTO videos VALUES(97,2000,16,zeroblob(32));`);
    db.prepare('INSERT INTO state VALUES (?,?)').run('scan', JSON.stringify({ newest: 100, oldest: 96, historyDone: true, skippedVideos: 2 }));
    db.close();
    const original = readFileSync(path);
    assert.deepEqual(verifyCatalog(path, { shared: true }), { imageCount: 1, videoCount: 1 });
    assert.deepEqual(readFileSync(path), original);
    db = openCatalog(path, { shared: true });
    const source = post(96, 8, 'mp4');
    const calls = [];
    const items = [[post(100, 1, 'jpg'), post(97, 16, 'webm')], [source, post(60, 2, 'webm')]];
    const access = {
      async feed(url) {
        const older = url.searchParams.get('older');
        const id = Number(url.searchParams.get('id'));
        calls.push(id ? `id:${id}` : `older:${older}`);
        return Response.json({ items: id ? [source] : older ? items[1] : items[0], atEnd: Boolean(older) });
      },
      async image() { return new Response(Uint8Array.of(1), { headers: { 'Content-Length': String(128 * 1024 ** 2) } }); },
    };
    assert.deepEqual(await discoverVideoPage(db, { access, delay: 0 }), { done: false, queued: 0 });
    assert.deepEqual(await discoverVideoPage(db, { access, delay: 0 }), { done: true, queued: 2 });
    assert.equal(db.prepare('SELECT a FROM features WHERE id = 99').get().a, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM videos WHERE id = 97').get().count, 1);
    assert.deepEqual(db.prepare('SELECT id FROM video_jobs ORDER BY id').all().map(row => row.id), [60, 96]);
    const largeSample = { durationMs: 650_000, hashes: new Uint32Array(2_600).fill(7) };
    assert.deepEqual(await drainVideoJob(db, { access, delay: 0, videoDecode: async () => largeSample }), { id: 96, indexed: true });
    assert.deepEqual(calls, ['older:null', 'older:97']);
    assert.equal(db.prepare('SELECT duration_ms FROM videos WHERE id = 96').get().duration_ms, 650_000);
    const index = exportSharedVideoCatalog(db, dir);
    assert.equal(index.coverage.oldestId, 60);
    assert.equal(index.coverage.pendingVideos, 1);
    assert.equal(index.count, 2);
    assert.equal(index.packs.find(pack => pack.minId <= 96 && pack.maxId >= 96).maxDurationMs, largeSample.durationMs);
    db.close();
    db = openCatalog(path, { shared: true });
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM videos').get().count, 2);
  } finally {
    db.close();
    assert.ok(dir.startsWith(join(tmpdir(), 'bildspur-video-catalog-')));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('metadata recovery and retries use the exact post and preserve a transiently inaccessible rendition', async () => {
  const db = openCatalog(':memory:', { shared: true });
  let clock = Date.now();
  let fail = true;
  const listItem = post(90, 1, 'mp4');
  const item = { ...listItem, flags: 4, variants: [
    { path: post(91, 4, 'WEBM').image, mimeType: 'video/webm', fileSize: 1 },
    { path: '//example.net/bad.mp4', mimeType: 'video/mp4', fileSize: 1 },
  ] };
  const used = [];
  const cachedAttempts = [];
  const lookups = [];
  const access = {
    async feed(url) {
      const id = url.searchParams.get('id');
      assert.ok(!id || id === '90');
      if (id) lookups.push(id);
      return Response.json({ items: id ? [post(89, 8, 'mp4'), item] : [listItem], atEnd: true });
    },
    async image(url, flags) {
      if (flags === 1) {
        cachedAttempts.push(url.pathname);
        return new Response(null, { status: 403 });
      }
      assert.equal(flags, 4);
      assert.equal(url.host, 'vid-hot.pr0.app');
      used.push(url.pathname);
      return new Response(Uint8Array.of(1));
    },
  };
  const options = { access, delay: 0, now: () => clock, videoDecode: async () => {
    if (fail) throw new RetryableVideoError('interrupted');
    return sample;
  } };
  try {
    assert.deepEqual(await discoverVideoPage(db, options), { done: true, queued: 1 });
    assert.deepEqual(await drainVideoJob(db, options), { id: 90, unavailable: false, retry: true, reason: 'processing' });
    assert.deepEqual(await drainVideoJob(db, options), { idle: true });
    clock += 2 * 60_000;
    fail = false;
    assert.deepEqual(await drainVideoJob(db, options), { id: 90, indexed: true });
    assert.deepEqual(cachedAttempts, [`/${listItem.image}`]);
    assert.deepEqual(lookups, ['90', '90']);
    assert.deepEqual(used, [`/${item.variants[0].path}`, `/${item.image}`, `/${item.variants[0].path}`]);
    assert.equal(db.prepare('SELECT flags FROM videos WHERE id = 90').get().flags, 4);
    assert.deepEqual(db.prepare('PRAGMA table_info(video_jobs)').all().map(row => row.name),
      ['id', 'flags', 'attempts', 'next_attempt_ms', 'failure', 'unavailable']);
  } finally { db.close(); }
});

test('an unchanged exact-video lookup does not download the failed cached rendition again', async () => {
  const db = openCatalog(':memory:', { shared: true });
  const item = post(215, 2, 'mp4');
  const requests = [];
  const access = {
    async feed(url) {
      requests.push(url.searchParams.get('id') ? 'post' : 'feed');
      return Response.json({ items: [item], atEnd: true });
    },
    async image() {
      requests.push('media');
      return new Response(Uint8Array.of(1));
    },
  };
  try {
    await discoverVideoPage(db, { access, delay: 0 });
    assert.ok(!JSON.stringify(db.prepare('SELECT value FROM state').all()).includes(item.image));
    assert.deepEqual(await drainVideoJob(db, { access, delay: 0, videoDecode: async () => null }),
      { id: item.id, unavailable: true, retry: false, reason: 'decode' });
    assert.deepEqual(requests, ['feed', 'media', 'post']);
  } finally { db.close(); }
});

test('archival video claims reuse fresh listings while serving retries and uncached posts', async () => {
  const db = openCatalog(':memory:', { shared: true });
  let now = Date.now();
  const listed = Array.from({ length: 8 }, (_, index) => post(101 + index, 1, 'mp4'));
  const backlog = [post(300, 1, 'mp4'), post(210, 1, 'mp4')];
  const lookups = [];
  const access = {
    async feed(url) {
      const id = Number(url.searchParams.get('id'));
      if (id) lookups.push(id);
      return Response.json({ items: id ? backlog.filter(item => item.id === id) : listed, atEnd: true });
    },
    async image() { return new Response(Uint8Array.of(1)); },
  };
  const options = { access, now: () => now, preferMetadata: true, delay: 0, videoDecode: async () => sample };
  try {
    const insert = db.prepare('INSERT INTO video_jobs(id,flags,attempts,next_attempt_ms) VALUES (?,?,?,?)');
    insert.run(300, 1, 0, 0);
    insert.run(210, 1, 1, now - 1);
    assert.equal((await discoverVideoPage(db, options)).queued, 8);
    db.prepare('UPDATE video_jobs SET next_attempt_ms = ? WHERE id = 108').run(now + 1000);
    const indexed = [];
    for (let count = 0; count < 9; count++) {
      const result = await drainVideoJob(db, options);
      assert.equal(result.indexed, true);
      indexed.push(result.id);
    }
    assert.deepEqual(indexed, [101, 102, 103, 210, 104, 105, 106, 300, 107]);
    assert.deepEqual(await drainVideoJob(db, options), { idle: true });
    now += 1000;
    assert.deepEqual(await drainVideoJob(db, options), { id: 108, indexed: true });
    assert.deepEqual(lookups, [210, 300]);
    assert.ok(!JSON.stringify(db.prepare('SELECT value FROM state').all()).includes(listed[0].image));
  } finally { db.close(); }
});

test('twelve public video workers share one archival lookup for a dense region', async () => {
  const db = openCatalog(':memory:', { shared: true });
  const items = Array.from({ length: 12 }, (_, index) => post(101 + index, 1, 'mp4'));
  const privateItem = post(150, 2, 'mp4');
  const requested = [];
  const access = createPublicAccess(async (url, options) => {
    assert.equal(new Headers(options.headers).has('cookie'), false);
    if (url.pathname === '/api/items/get') {
      assert.equal(url.searchParams.get('flags'), '1');
      assert.equal(url.searchParams.get('older'), '201');
      assert.equal(url.searchParams.has('id'), false);
      requested.push('batch');
      await nextTurn();
      return Response.json({ items: [privateItem, ...items] });
    }
    assert.ok(items.some(item => url.pathname === `/${item.image}`));
    requested.push(url.pathname);
    return new Response(Uint8Array.of(1));
  });
  try {
    const insert = db.prepare('INSERT INTO video_jobs(id,flags) VALUES (?,?)');
    for (const { id, flags } of [...items, privateItem]) insert.run(id, flags);
    await drainVideoQueue(db, { access, delay: 0, preferMetadata: true, workers: 12, videoDecode: async () => sample });
    assert.equal(requested.length, 13);
    assert.equal(new Set(requested).size, 13);
    assert.equal(requested.filter(request => request === 'batch').length, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM videos').get().count, 12);
    const jobs = db.prepare('SELECT id, attempts FROM video_jobs').all();
    assert.deepEqual(jobs.map(({ id, attempts }) => [id, attempts]), [[privateItem.id, 0]]);
    assert.ok(!JSON.stringify(db.prepare('SELECT value FROM state').all()).includes(items[0].image));
  } finally { db.close(); }
});

test('incomplete batch falls back once and preserves adjacent exact-response metadata', async () => {
  const db = openCatalog(':memory:', { shared: true });
  const items = Array.from({ length: 12 }, (_, index) => post(101 + index, 1, 'mp4'));
  const lookups = [];
  const access = {
    async feed(url) {
      const id = url.searchParams.get('id');
      lookups.push(id ?? `older:${url.searchParams.get('older')}`);
      return Response.json({ items: id ? items.slice(0, 2) : items.slice(2) });
    },
    async image() { return new Response(Uint8Array.of(1)); },
  };
  try {
    const insert = db.prepare('INSERT INTO video_jobs(id,flags) VALUES (?,1)');
    for (const { id } of items) insert.run(id);
    await drainVideoQueue(db, { access, delay: 0, preferMetadata: true, workers: 1, videoDecode: async () => sample });
    assert.deepEqual(lookups, ['older:201', '101']);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM videos').get().count, 12);
  } finally { db.close(); }
});

test('one batch Retry-After pauses all joined jobs without marking undispatched attempts', async () => {
  const db = openCatalog(':memory:', { shared: true });
  let now = Date.now();
  let throttled = true;
  const lookups = [];
  const access = createPublicAccess(async (url, options) => {
    assert.equal(new Headers(options.headers).has('cookie'), false);
    if (url.pathname === '/api/items/get') {
      const id = url.searchParams.get('id');
      lookups.push(id ?? `older:${url.searchParams.get('older')}`);
      if (throttled) return new Response(null, { status: 429, headers: { 'Retry-After': '37' } });
      return Response.json({ items: [post(Number(id), 1, 'mp4')] });
    }
    return new Response(Uint8Array.of(1));
  });
  try {
    const insert = db.prepare('INSERT INTO video_jobs(id,flags) VALUES (?,1)');
    for (let id = 101; id <= 112; id++) insert.run(id);
    const options = { access, delay: 0, now: () => now, preferMetadata: true, videoDecode: async () => sample };
    await drainVideoQueue(db, { ...options, workers: 12 });
    const resumeAt = now + 37_000;
    assert.deepEqual(lookups, ['older:201']);
    assert.deepEqual(await drainVideoJob(db, options), { paused: true, resumeAt });
    assert.equal(db.prepare('SELECT SUM(attempts) AS attempts FROM video_jobs').get().attempts, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM video_jobs').get().count, 12);

    throttled = false;
    now = resumeAt + 1;
    assert.deepEqual(await drainVideoJob(db, options), { id: 101, indexed: true });
    assert.deepEqual(lookups, ['older:201', '101']);
  } finally { db.close(); }
});

test('an expired video listing uses current metadata and honors media Retry-After', async () => {
  const db = openCatalog(':memory:', { shared: true });
  const items = [post(215, 1, 'mp4'), post(214, 2, 'webm')];
  const lookedUp = [];
  let clock = Date.now();
  const access = {
    async feed(url) {
      const id = Number(url.searchParams.get('id'));
      if (id) lookedUp.push(id);
      return Response.json({ items: id ? items.filter(item => item.id === id) : items, atEnd: true });
    },
    async image(url) {
      if (url.pathname.endsWith('source-215.mp4')) return new Response(null, { status: 429, headers: { 'Retry-After': '37' } });
      return new Response(Uint8Array.of(1));
    },
  };
  const options = { access, delay: 0, now: () => clock, videoDecode: async () => sample };
  try {
    await discoverVideoPage(db, options);
    assert.deepEqual(await drainVideoJob(db, options), { id: 215, paused: true, resumeAt: clock + 37_000,
      unavailable: false, retry: true, reason: 'rate-limit' });
    assert.deepEqual(lookedUp, []);
    clock += 5 * 60_000;
    items[0] = post(215, 8, 'webm');
    assert.deepEqual(await drainVideoJob(db, options), { id: 215, indexed: true });
    assert.deepEqual(await drainVideoJob(db, options), { id: 214, indexed: true });
    assert.deepEqual(lookedUp, [215, 214]);
    assert.equal(db.prepare('SELECT flags FROM videos WHERE id = 215').get().flags, 8);
  } finally { db.close(); }
});

test('independent discovery refreshes the head and continues its archival cursor', async () => {
  const db = openCatalog(':memory:', { shared: true });
  const first = [post(110, 1, 'jpg'), post(105, 2, 'mp4')];
  const second = [post(100, 4, 'webm')];
  const head = [post(120, 8, 'mp4'), post(119, 1, 'jpg')];
  const subsequentHead = [post(112, 16, 'mp4'), post(110, 1, 'jpg')];
  const pages = [[null, first], [null, head], ['105', second], ['119', subsequentHead]];
  const access = { async feed(url) {
    const [older, items] = pages.shift();
    assert.equal(url.searchParams.get('older'), older);
    return Response.json({ items, atEnd: items === second });
  } };
  try {
    assert.deepEqual(await discoverVideoPage(db, { access, delay: 0 }), { done: false, queued: 1 });
    assert.deepEqual(await discoverVideoPage(db, { access, delay: 0, refresh: true }), { done: false, queued: 1 });
    assert.deepEqual(await discoverVideoPage(db, { access, delay: 0 }), { done: true, queued: 1 });
    assert.deepEqual(await discoverVideoPage(db, { access, delay: 0, refresh: true }), { done: true, queued: 1 });
    assert.deepEqual(db.prepare('SELECT id FROM video_jobs ORDER BY id').all().map(row => row.id), [100, 105, 112, 120]);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM features').get().count, 0);
  } finally { db.close(); }
});

test('a fresh shared catalog can verify and export with video coverage before any image succeeds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bildspur-video-catalog-'));
  const path = join(dir, 'shared.sqlite');
  const db = openCatalog(path, { shared: true });
  try {
    assert.throws(() => verifyCatalog(path, { shared: true }), /keine Posts/);
    const access = {
      async feed() { return Response.json({ items: [post(120, 2, 'mp4')], atEnd: true }); },
      async image() { return new Response(Uint8Array.of(1)); },
    };
    await discoverVideoPage(db, { access, delay: 0 });
    await drainVideoJob(db, { access, delay: 0, videoDecode: async () => sample });
    assert.deepEqual(verifyCatalog(path, { shared: true }), { imageCount: 0, videoCount: 1 });
    assert.equal(exportSharedCatalog(db, join(dir, 'images')).count, 0);
    assert.equal(exportSharedVideoCatalog(db, join(dir, 'videos')).count, 1);
  } finally {
    db.close();
    assert.ok(dir.startsWith(join(tmpdir(), 'bildspur-video-catalog-')));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the common scan verifies a video-only database and exports its head refresh', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bildspur-video-catalog-'));
  const path = join(dir, 'shared.sqlite');
  const db = openCatalog(path, { shared: true });
  let items = [post(120, 2, 'mp4')];
  const access = {
    async feed() { return Response.json({ items, atEnd: true }); },
    async image() { return new Response(Uint8Array.of(1)); },
  };
  try {
    await scanPage(db, { access, delay: 0 });
    await drainVideoJob(db, { access, delay: 0, videoDecode: async () => sample });
    assert.deepEqual(verifyCatalog(path, { shared: true }), { imageCount: 0, videoCount: 1 });

    items = [post(125, 4, 'webm'), post(120, 2, 'mp4')];
    assert.equal((await scanPage(db, { access, refresh: true, delay: 0 })).queuedVideos, 1);
    const { coverage } = exportSharedVideoCatalog(db, join(dir, 'index'));
    assert.deepEqual(coverage, { newestId: 125, oldestId: 120, historyComplete: true, refreshPending: false,
      backfillPending: false, discoveredVideos: 2, indexedVideos: 1, pendingVideos: 1, retryVideos: 0, unavailableVideos: 0 });
    assert.equal(db.prepare("SELECT name FROM state WHERE name = 'video_feed'").get(), undefined);
  } finally {
    db.close();
    assert.ok(dir.startsWith(join(tmpdir(), 'bildspur-video-catalog-')));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('video coverage joins common and legacy checkpoints only across verified post IDs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bildspur-video-catalog-'));
  const db = openCatalog(':memory:', { shared: true });
  const save = db.prepare('INSERT OR REPLACE INTO state (name,value) VALUES (?,?)');
  try {
    save.run('scan', JSON.stringify({ newest: 1000, oldest: 900 }));
    save.run('video_feed', JSON.stringify({ newest: 898, oldest: 100, historyDone: true }));
    const disjoint = exportSharedVideoCatalog(db, dir).coverage;
    assert.deepEqual([disjoint.newestId, disjoint.oldestId, disjoint.oldestFirstThroughId], [1000, 900, 898]);
    assert.equal(disjoint.historyComplete, false);
    assert.equal(disjoint.backfillPending, true);

    save.run('archive_sections', JSON.stringify({ sections: [{ name: 'scan_section_1', after: 898, through: 899 }] }));
    save.run('scan_section_1', JSON.stringify({ newest: 899, sectionDone: true }));
    const bridged = exportSharedVideoCatalog(db, dir).coverage;
    assert.equal(bridged.oldestFirstThroughId, 899);
    assert.equal(bridged.historyComplete, true);

    save.run('video_feed', JSON.stringify({ newest: 899, oldest: 100, historyDone: true }));
    const joined = exportSharedVideoCatalog(db, dir).coverage;
    assert.deepEqual([joined.newestId, joined.oldestId], [1000, 100]);
    assert.equal(joined.historyComplete, true);

    save.run('video_feed', JSON.stringify({ newest: 950, oldest: 500 }));
    save.run('scan_from_oldest', JSON.stringify({ newest: 498, historyDone: true }));
    const missing = exportSharedVideoCatalog(db, dir).coverage;
    assert.equal(missing.oldestId, 500);
    assert.equal(missing.historyComplete, false);

    save.run('archive_sections', JSON.stringify({ sections: [{ name: 'scan_section_1', after: 498, through: 499 }] }));
    save.run('scan_section_1', JSON.stringify({ newest: 499, sectionDone: true }));
    const complete = exportSharedVideoCatalog(db, dir).coverage;
    assert.equal(complete.oldestFirstThroughId, 499);
    assert.equal(complete.historyComplete, true);
  } finally {
    db.close();
    assert.ok(dir.startsWith(join(tmpdir(), 'bildspur-video-catalog-')));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('canonical video delivery follows only allowlisted redirects preserving the video path', async () => {
  const file = post(210, 2, 'mp4', 100);
  const called = [];
  let forbidden = false;
  const access = createPersonalAccess('test-session', async (url, options) => {
    if (url.pathname === '/api/user/ageVerified') return Response.json({ verified: true });
    if (url.pathname === '/api/user/getExcludedFlags') return Response.json({ excludedFlags: [] });
    if (url.pathname === '/api/user/avToken') {
      return Response.json({ token: 'test-video-token', validUntil: Math.floor(Date.now() / 1000) + 600 });
    }
    called.push(url.host);
    assert.equal(options.headers.Cookie, 'av=test-video-token');
    if (url.host === 'vid.pr0.app') {
      assert.equal(options.redirect, 'manual');
      const location = `https://${forbidden ? 'example.net' : 'vid-hot.pr0.app'}/${file.image}`;
      return new Response(null, { status: 302, headers: { location } });
    }
    assert.equal(url.host, 'vid-hot.pr0.app');
    assert.equal(options.redirect, 'error');
    return new Response(Uint8Array.of(1));
  });
  await access.verify();
  const url = new URL(file.image, 'https://vid.pr0.app');
  assert.equal((await access.image(url, file.flags, undefined, 'video/*')).status, 200);
  forbidden = true;
  await assert.rejects(access.image(url, file.flags, undefined, 'video/*'), /pr0gramm/);
  assert.deepEqual(called, ['vid.pr0.app', 'vid-hot.pr0.app', 'vid.pr0.app']);
});

test('public access requests only cookie-free SFW metadata and allowlisted media', async () => {
  const called = [];
  const access = createPublicAccess(async (url, options) => {
    called.push(url.href);
    assert.equal(new Headers(options.headers).has('cookie'), false);
    assert.equal(options.redirect, 'error');
    return new Response();
  });
  const image = new URL(post(180, 1, 'jpg').image, 'https://img.pr0.app');
  const listing = 'https://pr0.app/api/items/get?flags=1';
  await access.verify();
  await access.feed(new URL(listing));
  await access.image(image, 1);
  await assert.rejects(access.feed(new URL(`${listing}&flags=31`)), /SFW/);
  await assert.rejects(access.feed(new URL('https://pr0.app/api/user/avToken?flags=1')), /SFW/);
  await assert.rejects(access.image(image, 3), /SFW/);
  await assert.rejects(access.image(new URL(image.pathname, 'https://example.net'), 1), /SFW/);
  assert.deepEqual(called, [listing, image.href]);
});

test('public video worker leaves restricted jobs and category changes available for a shared retry', async () => {
  const db = openCatalog(':memory:', { shared: true });
  const calls = [];
  const access = createPublicAccess(async (url, options) => {
    assert.equal(new Headers(options.headers).has('cookie'), false);
    if (url.pathname === '/api/items/get') {
      assert.equal(url.searchParams.get('flags'), '1');
      const id = Number(url.searchParams.get('id'));
      calls.push(id);
      if (id === 238) return new Response(null, { status: 404 });
      return Response.json({ items: [post(id, id === 239 ? 16 : 1, 'mp4')] });
    }
    calls.push(url.pathname);
    return new Response(Uint8Array.of(1));
  });
  try {
    db.exec(`INSERT INTO video_jobs(id, flags) VALUES (241, 3), (240, 1), (239, 1);
      INSERT INTO video_jobs(id, flags, attempts, failure) VALUES (238, 1, 2, 'missing');`);
    const options = { access, delay: 0, videoDecode: async () => sample };
    await assert.rejects(discoverVideoPage(db, options), /pr0gramm-Sitzung/);
    assert.deepEqual(await drainVideoJob(db, options), { id: 240, indexed: true });
    assert.deepEqual(await drainVideoJob(db, options),
      { id: 239, unavailable: false, retry: true, reason: 'http' });
    assert.deepEqual(await drainVideoJob(db, { ...options, preferMetadata: true }),
      { id: 238, unavailable: false, retry: true, reason: 'http' });
    assert.deepEqual(await drainVideoJob(db, options), { idle: true });
    assert.deepEqual(calls, [240, new URL(post(240, 1, 'mp4').image, 'https://vid-hot.pr0.app').pathname, 239, 238]);
    assert.equal(db.prepare('SELECT flags FROM videos WHERE id = 240').get().flags, 1);
    const jobs = db.prepare('SELECT id, attempts, unavailable FROM video_jobs ORDER BY id').all();
    assert.deepEqual(jobs.map(({ id, attempts, unavailable }) => [id, attempts, unavailable]), [[238, 3, 0], [239, 1, 0], [241, 0, 0]]);
  } finally {
    db.close();
  }
});
