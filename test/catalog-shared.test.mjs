import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cropRowBytes, rowBytes } from '../site/fingerprint.mjs';
import { exportCatalog, exportPersonalCatalog, exportSharedCatalog, openCatalog, scanPage } from '../tools/catalog.mjs';

const decode = async () => ({ data: new Uint8Array(64), info: { width: 4, height: 4 } });
const post = (id, flags) => ({ id, flags, image: `2026/12/05/source-${id}.jpg`, created: id });
const image = () => new Response(new Uint8Array(1));

test('shared scanner exports all five flag categories as normal browser packs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bildspur-shared-'));
  const db = openCatalog(join(dir, 'shared.sqlite'), { shared: true });
  const flags = [2, 1, 4, 8, 16, 18, 2];
  try {
    await assert.rejects(scanPage(db, { decode, delay: 0 }), /pr0gramm-Sitzung/);
    const access = {
      async feed(url) {
        assert.equal(url.searchParams.get('flags'), '31');
        return Response.json({ items: flags.map((flags, index) => post(210 - index, flags)), atEnd: true });
      },
      async image(url, flagsForPost) {
        assert.equal(url.origin, 'https://img.pr0.app');
        const id = Number(url.pathname.match(/source-(\d+)\.jpg$/)[1]);
        assert.equal(flagsForPost, flags[210 - id]);
        return image();
      },
    };
    const result = await scanPage(db, { access, decode, delay: 0 });
    assert.equal(result.added, flags.length);
    assert.equal(db.prepare('SELECT created FROM features WHERE id = 210').get().created, 0);

    const output = join(dir, 'index');
    const manifest = exportSharedCatalog(db, output);
    assert.equal(manifest.audience, 'shared');
    assert.equal(manifest.count, flags.length);
    assert.ok(manifest.coverage.historyComplete);
    assert.deepEqual(manifest.packs.map(pack => pack.flags), [2, 1, 4, 8, 16, 18]);
    const { count, minId, maxId } = manifest.packs[0];
    assert.deepEqual({ count, minId, maxId }, { count: 2, minId: 204, maxId: 210 });
    assert.deepEqual(JSON.parse(readFileSync(join(output, 'manifest.json'), 'utf8')), manifest);
    assert.deepEqual(readdirSync(output).sort(), ['manifest.json', ...manifest.packs.map(pack => pack.file)].sort());
    for (const pack of manifest.packs) {
      const bytes = readFileSync(join(output, pack.file));
      assert.equal(bytes.length, pack.count * (pack.rowBytes ?? rowBytes));
      const expectedName = `p-${createHash('sha256').update(bytes).digest('hex').slice(0, 20)}.bin`;
      assert.equal(pack.file, expectedName);
      assert.equal(bytes.readUInt32LE(0), pack.maxId);
      assert.equal(bytes.readUInt32LE(4), pack.flags & 6 ? 0 : pack.maxId);
    }
  } finally {
    db.close();
    assert.ok(dir.startsWith(join(tmpdir(), 'bildspur-shared-')));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shared schema 3 keeps legacy rows and publishes computed crops only in extended packs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bildspur-shared-crops-'));
  const file = join(dir, 'shared.sqlite');
  const old = new DatabaseSync(file);
  try {
    old.exec(`CREATE TABLE features (id INTEGER PRIMARY KEY, created INTEGER, a INTEGER, b INTEGER, c INTEGER, d INTEGER,
      flags INTEGER NOT NULL CHECK (flags BETWEEN 1 AND 31));
      CREATE TABLE state (name TEXT PRIMARY KEY, value TEXT);
      INSERT INTO features VALUES (101,20,1,2,3,4,1), (100,19,5,6,7,8,8);
      PRAGMA user_version = 3;`);
  } finally { old.close(); }

  const db = openCatalog(file, { shared: true });
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);
    assert.equal(db.prepare('SELECT crop_views FROM features WHERE id = 101').get().crop_views, null);
    const width = 96;
    const height = 72;
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const shade = ((x * 3) ^ (y * 17)) & 255;
        data.set([shade, (shade + x) & 255, (shade * y) & 255, 255], (y * width + x) * 4);
      }
    }
    const access = {
      feed: async () => Response.json({ items: [post(103, 1)], atEnd: true }),
      image: async () => image(),
    };
    assert.equal((await scanPage(db, { decode: async () => ({ data, info: { width, height } }), delay: 0, access })).added, 1);
    const stored = Buffer.from(db.prepare('SELECT crop_views FROM features WHERE id = 103').get().crop_views);
    assert.equal(stored.length, cropRowBytes - rowBytes);
    assert.ok(stored.some(byte => byte !== 0));

    const output = join(dir, 'index');
    const manifest = exportSharedCatalog(db, output);
    const extended = manifest.packs.find(pack => pack.flags === 1);
    const legacy = manifest.packs.find(pack => pack.flags === 8);
    assert.equal(manifest.count, 3);
    assert.equal(extended.rowBytes, cropRowBytes);
    assert.equal(extended.count, 2);
    const binary = readFileSync(join(output, extended.file));
    assert.equal(binary.length, 2 * cropRowBytes);
    assert.equal(binary.readUInt32LE(0), 103);
    assert.deepEqual(binary.subarray(rowBytes, cropRowBytes), stored);
    assert.equal(binary.readUInt32LE(cropRowBytes), 101);
    assert.ok(binary.subarray(cropRowBytes + rowBytes).every(byte => byte === 0));
    assert.equal(legacy.rowBytes, undefined);
    assert.equal(readFileSync(join(output, legacy.file)).length, rowBytes);
  } finally {
    db.close();
    assert.ok(dir.startsWith(join(tmpdir(), 'bildspur-shared-crops-')));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shared export combines sparse neighboring ranges and caps dense image packs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bildspur-shared-packs-'));
  const db = openCatalog(':memory:', { shared: true });
  try {
    db.exec(`WITH RECURSIVE seq(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM seq WHERE id < 50001)
      INSERT INTO features (id, created, a, b, c, d, flags) SELECT id, 1, 1, 2, 3, 4, 1 FROM seq;
      INSERT INTO features (id, created, a, b, c, d, flags)
      VALUES (100001, 1, 1, 2, 3, 4, 2), (150001, 1, 1, 2, 3, 4, 2), (250001, 1, 1, 2, 3, 4, 2);`);
    const manifest = exportSharedCatalog(db, dir);
    assert.equal(manifest.count, 50004);
    assert.deepEqual(manifest.packs.map(({ flags, count, minId, maxId }) => [flags, count, minId, maxId]), [
      [2, 1, 250001, 250001], [2, 2, 100001, 150001], [1, 2, 50000, 50001], [1, 49999, 1, 49999],
    ]);
    assert.deepEqual(manifest.packs.map(pack => readFileSync(join(dir, pack.file)).length),
      manifest.packs.map(pack => pack.count * rowBytes));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shared and personal schemas cannot enter the public SFW export or exchange databases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bildspur-isolation-'));
  const sharedFile = join(dir, 'shared.sqlite');
  const personalFile = join(dir, 'personal.sqlite');
  const shared = openCatalog(sharedFile, { shared: true });
  const personal = openCatalog(personalFile, { personal: true });
  try {
    assert.throws(() => openCatalog(sharedFile), /Indexformat/);
    assert.throws(() => openCatalog(personalFile, { shared: true }), /Indexformat/);
    assert.throws(() => exportCatalog(shared, dir), /SFW-Index/);
    assert.throws(() => exportSharedCatalog(personal, dir), /gemeinsamer Index/);
    assert.throws(() => exportPersonalCatalog(shared, join(dir, 'test.bildspur')), /persönlichen Export/);
  } finally {
    shared.close();
    personal.close();
    assert.ok(dir.startsWith(join(tmpdir(), 'bildspur-isolation-')));
    rmSync(dir, { recursive: true, force: true });
  }
});
