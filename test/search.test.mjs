import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeRows, fingerprint, rankRows, rowBytes } from '../site/fingerprint.mjs';
import { catalogImportResumeAt, exportCatalog, openCatalog, scanPage } from '../tools/catalog.mjs';

function picture(width = 64, height = 48, mirror = false, variation = 0) {
  const bytes = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const nx = (mirror ? width - 1 - x : x) / width;
      const ny = y / height;
      let band = Math.floor(nx * 12 + ny * 7) % 4;
      if (nx > .17 && nx < .51 && ny > .19 && ny < .56) band = 1;
      const spot = nx > .74 && ny < .35 ? 53 : 0;
      bytes.set([48 * band + spot + variation, 47 * band + variation, 44 * band + variation, 255], 4 * (y * width + x));
    }
  }
  return bytes;
}

test('indexes copies and reflects horizontally without treating the source post as a match', () => {
  const original = fingerprint(picture(), 64, 48, true);
  const copies = encodeRows([
    { id: 16, date: 0, hash: original[0] },
    { id: 23, date: 13, hash: fingerprint(picture(128, 96, true, 12), 128, 96) },
    { id: 32, date: 8, hash: [...original[0]].map(word => ~word) }
  ]);
  const results = rankRows(copies, original, [], { excluded: 16 });
  assert.deepEqual(results.map(({ id, mirrored }) => [id, mirrored]), [[23, true]]);
  assert.ok(results[0].distance <= 12);
});

test('ranks deterministically across packs, with a limited result count and de-duplication', () => {
  const hash = fingerprint(picture(), 64, 48);
  const results = [];
  rankRows(encodeRows([9, 7, 6].map(id => ({ id, date: 0, hash }))), [hash], results, { limit: 2 });
  rankRows(encodeRows([6, 2, 3].map(id => ({ id, date: 0, hash }))), [hash], results, { limit: 2 });
  assert.deepEqual(results.map(hit => hit.id), [2, 3]);
});

const post = (id, flags = 1) => ({ id, flags, created: 1710000000, image: `2026/11/25/item${id}.png` });
const decode = async () => ({ data: picture(), info: { width: 64, height: 48 } });
const json = (items, atEnd = false) => Response.json({ items, atEnd });
const bytes = () => new Response(Uint8Array.of(0));

test('an interrupted source page does not advance the database cursor', async () => {
  const db = openCatalog(':memory:');
  try {
    let time = Date.UTC(2026, 11, 6);
    const now = () => time;
    const request = async url => url.search ? json([post(8), post(6)]) : new Response('', { status: 429 });
    await assert.rejects(scanPage(db, { request, decode, delay: 0, now }), /429/);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM state WHERE name = 'scan'").get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM features').get().n, 0);
    assert.equal(catalogImportResumeAt(db), time + 300_000);
    const blocked = () => assert.fail('requested source during 429 cooldown');
    await assert.rejects(scanPage(db, { request: blocked, decode, delay: 0, now }), /pausiert/);
    time += 300_000;
    const retry = async url => url.search ? json([post(8), post(6), post(4, 2)]) : bytes();
    assert.equal((await scanPage(db, { request: retry, decode, delay: 0, now })).added, 2);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM features').get().n, 2);
  } finally { db.close(); }
});

test('refresh and history can resume independently and export searchable data', async () => {
  const db = openCatalog(':memory:');
  const out = mkdtempSync(join(tmpdir(), 'bildspur-catalog-'));
  try {
    const scan = (request, refresh = false) => scanPage(db, { request, decode, delay: 0, refresh });
    await scan(async url => url.search ? json([post(80), post(75)]) : bytes());
    await scan(async url => url.search ? json([post(90), post(85)]) : bytes(), true);
    await scan(async url => {
      if (!url.search) return bytes();
      assert.equal(url.searchParams.get('older'), '75');
      return json([post(70)], true);
    });
    const refresh = await scan(async url => {
      if (!url.search) return bytes();
      assert.equal(url.searchParams.get('older'), '85');
      return json([post(84), post(80)]);
    }, true);
    assert.equal(refresh.done, true);
    const manifest = exportCatalog(db, out);
    assert.equal(manifest.count, 6);
    assert.equal(manifest.packs.length, 1);
    const data = readFileSync(join(out, manifest.packs[0].file));
    assert.equal(data.byteLength, 6 * rowBytes);
    assert.deepEqual(rankRows(new DataView(data.buffer, data.byteOffset, data.byteLength), [fingerprint(picture(), 64, 48)], []).map(hit => hit.id), [70, 75, 80, 84, 85, 90]);
  } finally {
    db.close();
    assert.equal(out.startsWith(join(tmpdir(), 'bildspur-catalog-')), true);
    rmSync(out, { recursive: true, force: true });
  }
});
