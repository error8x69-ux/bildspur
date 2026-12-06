import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { openCatalog, scanArchiveFromOldest, scanArchivePages, scanPage } from '../tools/catalog.mjs';

const decode = () => ({ data: new Uint8Array([5, 83, 171, 255]), info: { width: 1, height: 1 } });
const rows = db => db.prepare('SELECT id FROM features ORDER BY id').all().map(row => row.id);
const checkpoint = (db, name = 'scan_from_oldest') =>
  JSON.parse(db.prepare('SELECT value FROM state WHERE name = ?').get(name)?.value ?? '{}');

function source(routes, calls = []) {
  return {
    async feed(url) {
      assert.equal(url.origin, 'https://pr0.app');
      assert.equal(url.pathname, '/api/items/get');
      const direction = ['newer', 'older'].find(name => url.searchParams.has(name));
      const key = direction ? `${direction}=${url.searchParams.get(direction)}` : 'current';
      calls.push(key);
      assert.ok(Object.hasOwn(routes, key), `Unexpected feed request: ${key}`);
      const { ids, ...flags } = routes[key];
      return Response.json({ ...flags, items: ids.map(id => ({
        id, image: `2008/06/01/${id}.jpg`, flags: 1, created: id,
      })) });
    },
    async image(url) {
      assert.equal(url.origin, 'https://img.pr0.app');
      return new Response(Uint8Array.of(17, 91));
    },
  };
}

test('oldest-first starts at zero and resumes from the committed cursor after reopening the database', async t => {
  const parent = resolve(tmpdir());
  const directory = mkdtempSync(join(parent, 'bildspur-archive-reverse-'));
  t.after(() => {
    if (dirname(resolve(directory)) === parent && basename(directory).startsWith('bildspur-archive-reverse-')) {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  const path = join(directory, 'index.sqlite');
  const calls = [];
  let db = openCatalog(path, { shared: true });
  try {
    await scanArchiveFromOldest(db, { pages: 1, decode, access: source({
      'newer=0': { ids: [13, 7, 1] },
      'older=13': { ids: [7, 1], atEnd: true },
    }, calls) });
    assert.deepEqual(rows(db), [1, 7, 13]);
    assert.equal(checkpoint(db).oldest, 1);
    assert.equal(checkpoint(db).newest, 13);
  } finally { db.close(); }

  db = openCatalog(path, { shared: true });
  try {
    await scanArchiveFromOldest(db, { pages: 1, decode, access: source({
      'newer=13': { ids: [29, 21] },
      'older=29': { ids: [21, 13, 7], atEnd: false },
    }, calls) });
    assert.deepEqual(rows(db), [1, 7, 13, 21, 29]);
    assert.equal(checkpoint(db).oldest, 1);
    assert.equal(checkpoint(db).newest, 29);
    assert.deepEqual(calls, ['newer=0', 'older=13', 'newer=13', 'older=29']);
  } finally { db.close(); }
});

test('an ascending page must agree with the reciprocal nearest predecessor IDs', async () => {
  const db = openCatalog(':memory:', { shared: true });
  try {
    await scanArchiveFromOldest(db, { pages: 1, decode, access: source({
      'newer=0': { ids: [13, 7, 2] },
      'older=13': { ids: [7, 2], atEnd: true },
    }) });
    const before = checkpoint(db);
    await assert.rejects(scanArchiveFromOldest(db, { pages: 1, decode, access: source({
      'newer=13': { ids: [39, 23] },
      'older=39': { ids: [27, 23, 13] },
    }) }), /bestätigt die lückenlose aufsteigende Archivseite nicht/);
    assert.deepEqual(rows(db), [2, 7, 13]);
    assert.deepEqual(checkpoint(db), before);

    await scanArchiveFromOldest(db, { pages: 1, decode, access: source({
      'newer=13': { ids: [39, 27, 23] },
      'older=39': { ids: [27, 23, 13] },
    }) });
    assert.deepEqual(rows(db), [2, 7, 13, 23, 27, 39]);
    assert.equal(checkpoint(db).newest, 39);
  } finally { db.close(); }
});

test('meeting the descending cursor at the same post closes the gap without duplicate image rows', async () => {
  const db = openCatalog(':memory:', { shared: true });
  try {
    await scanPage(db, { access: source({ current: { ids: [22, 18, 16] } }), decode, delay: 0 });
    assert.equal(checkpoint(db, 'scan').oldest, 16);
    assert.equal(checkpoint(db, 'scan').historyDone, false);

    const calls = [];
    const result = await scanArchiveFromOldest(db, { pages: 4, decode, access: source({
      'newer=0': { ids: [12, 7, 3] },
      'older=12': { ids: [7, 3], atEnd: true },
      'newer=12': { ids: [16, 14] },
      'older=16': { ids: [14, 12, 7] },
    }, calls) });
    assert.deepEqual(rows(db), [3, 7, 12, 14, 16, 18, 22]);
    assert.equal(checkpoint(db).newest, 16);
    assert.equal(checkpoint(db, 'scan').oldest, 16);
    assert.equal(result.done, true);
    assert.equal((await scanArchivePages(db, { pages: 1, decode, access: source({}, calls) })).done, true);
    assert.deepEqual(calls, ['newer=0', 'older=12', 'newer=12', 'older=16']);
  } finally { db.close(); }
});

test('matching in-page IDs alone cannot prove the first ascending page starts at the oldest edge', async () => {
  const db = openCatalog(':memory:', { shared: true });
  try {
    const calls = [];
    await assert.rejects(scanArchiveFromOldest(db, { pages: 1, decode, access: source({
      'newer=0': { ids: [900, 800, 700] },
      'older=900': { ids: [800, 700], atEnd: false },
    }, calls) }), /bestätigt die lückenlose aufsteigende Archivseite nicht/);
    assert.deepEqual(rows(db), []);
    assert.deepEqual(checkpoint(db), {});

    await scanArchiveFromOldest(db, { pages: 1, decode, access: source({
      'newer=0': { ids: [9, 3] },
      'older=9': { ids: [3], atEnd: true },
    }, calls) });
    assert.deepEqual(calls, ['newer=0', 'older=900', 'newer=0', 'older=9']);
    assert.deepEqual(rows(db), [3, 9]);
    assert.equal(checkpoint(db).oldest, 3);
    assert.equal(checkpoint(db).newest, 9);
  } finally { db.close(); }
});

test('a later reverse page can decode early without committing across an unprocessed first page', async () => {
  const db = openCatalog(':memory:', { shared: true });
  try {
    const first = Promise.withResolvers();
    const laterDecoded = Promise.withResolvers();
    const access = source({
      'newer=0': { ids: [1] },
      'older=1': { ids: [], atEnd: true },
      'newer=1': { ids: [4] },
      'older=4': { ids: [1] },
    });
    access.image = async url => url.pathname.endsWith('/1.jpg') ? first.promise : new Response(Uint8Array.of(4));
    const result = scanArchiveFromOldest(db, {
      pages: 2,
      access,
      decode(bytes) {
        if (bytes[0] === 4) laterDecoded.resolve(true);
        return decode();
      },
    }).then(() => null, error => error);
    const timer = setTimeout(() => laterDecoded.resolve(false), 1500);
    try {
      assert.equal(await laterDecoded.promise, true);
      assert.deepEqual(checkpoint(db), {});
      assert.deepEqual(rows(db), []);
    } finally {
      clearTimeout(timer);
      first.resolve(new Response(null, { status: 503 }));
      await result;
    }
    assert.match((await result)?.message ?? '', /HTTP 503/);
    assert.deepEqual(checkpoint(db), {});
    assert.deepEqual(rows(db), []);
  } finally { db.close(); }
});
