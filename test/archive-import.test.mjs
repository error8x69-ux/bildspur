import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openCatalog, runArchiveImport, verifyCatalog } from '../tools/catalog.mjs';

test('one verified archive session starts both image and video crawlers', { timeout: 8000 }, async () => {
  const db = openCatalog(':memory:', { shared: true });
  try {
    const item = { id: 101, image: '2026/12/06/example.jpg', flags: 1, created: 1 };
    const media = Buffer.from([8, 3, 5]);
    const both = Promise.withResolvers();
    const verification = [];
    let feeds = 0;
    await runArchiveImport(db, {
      session: 'archive-test', pages: 1, videoPages: 1, seconds: 5, report() {},
      decode(bytes) {
        assert.deepEqual(bytes, media);
        return { data: Buffer.from([12, 31, 99, 255]), info: { width: 1, height: 1 } };
      },
      async request(value, { signal }) {
        const url = new URL(value);
        switch (url.pathname) {
          case '/api/user/ageVerified':
            verification.push('age');
            return Response.json({ verified: true });
          case '/api/user/getExcludedFlags':
            verification.push('categories');
            return Response.json({ excludedFlags: [] });
          case '/api/items/get':
            if (++feeds === 2) both.resolve();
            await Promise.race([both.promise, new Promise((_, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            })]);
            return Response.json({ items: [item], atEnd: true });
          default:
            assert.equal(url.href, 'https://img.pr0.app/2026/12/06/example.jpg');
            return new Response(media);
        }
      },
    });

    assert.deepEqual(verification, ['age', 'categories']);
    assert.equal(feeds, 2);
    assert.equal(db.prepare('SELECT id FROM features').get()?.id, item.id);
    const progress = Object.fromEntries(db.prepare('SELECT name, value FROM state').all().map(row => [row.name, JSON.parse(row.value)]));
    assert.equal(progress.scan.historyDone, true);
    assert.equal(progress.video_feed.historyDone, true);
  } finally { db.close(); }
});
