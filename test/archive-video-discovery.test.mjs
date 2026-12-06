import assert from 'node:assert/strict';
import { test } from 'node:test';
import { drainVideoJob, openCatalog, scanArchiveFromOldest, scanPage } from '../tools/catalog.mjs';

const post = (id, flags, extension = 'mp4') => ({ id, flags, image: `2016/01/01/example-${id}.${extension}`, created: id });
const decode = () => ({ data: Buffer.from([8, 24, 96, 255]), info: { width: 1, height: 1 } });
const media = () => new Response(Uint8Array.of(1));

test('a verified archive page queues videos within its section before an interrupted image download', async () => {
  const db = openCatalog(':memory:', { shared: true });
  try {
    const items = [post(105, 1, 'jpg'), post(110, 2), post(112, 0), post(125, 16)];
    const notifications = [];
    const lookups = [];
    let interrupted = true;
    const access = {
      async feed(url) {
        if (url.searchParams.has('id')) lookups.push(url.searchParams.get('id'));
        if (url.searchParams.get('older') === '125') return Response.json({ items: [post(100, 1), ...items.slice(0, -1)] });
        return Response.json({ items, atStart: false });
      },
      async image(url, flags, _signal, accept) {
        if (accept === 'video/*') {
          assert.equal(url.pathname, `/${items[1].image}`);
          assert.equal(flags, 2);
          return media();
        }
        if (interrupted) {
          assert.deepEqual(notifications, [1]);
          assert.deepEqual(db.prepare('SELECT id FROM video_jobs').all().map(row => row.id), [110]);
          const video = await drainVideoJob(db, { access, delay: 0,
            videoDecode: async () => ({ durationMs: 500, hashes: Uint32Array.of(1, 2) }),
          });
          assert.deepEqual(video, { id: 110, indexed: true });
          return new Response(null, { status: 503 });
        }
        return media();
      },
    };
    const options = { access, decode, pages: 1, section: { name: 'scan_section_test', after: 100, through: 120 },
      onQueuedVideos: queued => notifications.push(queued),
    };

    await assert.rejects(scanArchiveFromOldest(db, options), /HTTP 503/);
    assert.deepEqual(lookups, []);
    assert.equal(db.prepare("SELECT value FROM state WHERE name = 'scan_section_test'").get(), undefined);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM features').get().count, 0);

    interrupted = false;
    const result = await scanArchiveFromOldest(db, options);
    assert.equal(result.queuedVideos, 0);
    assert.equal(result.added, 1);
    assert.equal(result.newest, 120);
    assert.deepEqual(notifications, [1]);
  } finally { db.close(); }
});

test('shared refresh only queues videos above its previous upper frontier', async () => {
  const db = openCatalog(':memory:', { shared: true });
  try {
    db.prepare('INSERT INTO state(name,value) VALUES (?,?)').run('scan', JSON.stringify({ newest: 100, oldest: 80 }));
    const notifications = [];
    const access = {
      async feed() { return Response.json({ items: [post(110, 4), post(105, 1, 'jpg'), post(100, 1), post(98, 1)] }); },
      async image() {
        assert.deepEqual(notifications, [1]);
        return media();
      },
    };
    const result = await scanPage(db, { refresh: true, delay: 0, access, decode, onQueuedVideos: queued => notifications.push(queued) });
    assert.equal(result.added, 1);
    assert.equal(result.queuedVideos, 0);
    assert.deepEqual(db.prepare('SELECT id FROM video_jobs').all().map(row => row.id), [110]);
  } finally { db.close(); }
});
