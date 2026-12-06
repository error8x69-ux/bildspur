import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { exportSharedCatalog, openCatalog, scanArchiveFromOldest, scanArchivePages } from '../tools/catalog.mjs';

const items = [10, 20].map(id => ({ id, flags: 1, image: `2016/01/01/example-${id}.jpg`, created: id }));

for (const [direction, scan, bounds, checkpoint] of [
  ['descending', scanArchivePages, { floor: 9 }, 'scan'],
  ['ascending', scanArchiveFromOldest, { section: { name: 'scan_from_oldest', after: 0, through: 20 } }, 'scan_from_oldest'],
]) {
  test(`a failed ${direction} archive page reuses staged fingerprints after reopening`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'bildspur-staging-'));
    const path = join(root, 'catalog.sqlite');
    let db = openCatalog(path, { shared: true });
    try {
      const downloads = [];
      const decoded = Promise.withResolvers();
      const options = {
        ...bounds, pages: 1,
        decode() {
          decoded.resolve();
          return { data: Buffer.from([8, 24, 96, 255]), info: { width: 1, height: 1 } };
        },
      };
      function access(interrupted) {
        return {
          async feed(url) {
            if (url.searchParams.get('older') === '20') return Response.json({ items: [items[0]], atEnd: true });
            return Response.json({ items, atEnd: true, atStart: true });
          },
          async image(url) {
            downloads.push(url.pathname);
            if (interrupted && url.pathname === `/${items[1].image}`) {
              await decoded.promise;
              await setImmediate();
              return new Response(null, { status: 503 });
            }
            return new Response(Uint8Array.of(1));
          },
        };
      }

      await assert.rejects(scan(db, { ...options, access: access(true) }), /HTTP 503/);
      assert.equal(db.prepare('SELECT value FROM state WHERE name = ?').get(checkpoint), undefined);
      assert.deepEqual(db.prepare('SELECT id FROM image_staging').all().map(row => row.id), [10]);
      assert.equal(exportSharedCatalog(db, join(root, 'index')).count, 0);

      db.close();
      db = openCatalog(path, { shared: true });
      const result = await scan(db, { ...options, access: access(false) });
      assert.equal(result.added, 2);
      assert.deepEqual(downloads, [`/${items[0].image}`, `/${items[1].image}`, `/${items[1].image}`]);
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM image_staging').get().count, 0);
      assert.equal(exportSharedCatalog(db, join(root, 'index')).count, 2);
    } finally {
      db.close();
      assert.equal(dirname(realpathSync(root)), realpathSync(tmpdir()));
      rmSync(root, { recursive: true, force: true });
    }
  });
}
