import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { availableCategories, loadManifest, loadPack, packByteLength, packsForPost, pr0PostId, selectPacks, validateImageCatalog } from '../site/catalog.mjs';
import { archiveCoverageStatus } from '../site/coverage.mjs';
import { cropRowBytes, encodeRows, fingerprint, format, rankRows, rowBytes } from '../site/fingerprint.mjs';
import { sampleMs, validateVideoCatalog, videoFormat } from '../site/video-format.mjs';

const rgba = Uint8Array.of(0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255);
const hash = fingerprint(rgba, 2, 2);

function makePack(id, baseHash = hash) {
  const buffer = encodeRows([{ id, date: 0, hash: baseHash }]).buffer;
  const digest = createHash('sha256').update(new Uint8Array(buffer)).digest('hex');
  return { file: `p-${digest.slice(0, 20)}.bin`, count: 1, buffer };
}

function makeCropPack(id) {
  const expandedHash = hash.map(word => word ^ 0x55555555);
  const croppedHash = hash.map(word => ~word);
  const cropSet = words => Uint32Array.from({ length: 20 }, (_, i) => words[i % words.length]);
  const rows = [
    { id: id + 1, date: 0, hash: expandedHash, cropHashes: cropSet(hash) },
    { id, date: 0, hash, cropHashes: cropSet(croppedHash) },
  ];
  const buffer = encodeRows(rows, { stride: cropRowBytes }).buffer;
  const digest = createHash('sha256').update(new Uint8Array(buffer)).digest('hex');
  return { file: `p-${digest.slice(0, 20)}.bin`, count: rows.length, rowBytes: cropRowBytes, buffer };
}

function setGlobal(t, name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else Reflect.deleteProperty(globalThis, name);
  });
}

test('recent scope picks a contiguous prefix within its download budget', () => {
  const packs = Array.from({ length: 4 }, (_, n) => ({ file: `${n}`, count: 125000 }));
  const index = { count: 500000, packs };
  assert.deepEqual(selectPacks(index), { count: 500000, packs });
  assert.deepEqual(selectPacks(index, true), { count: 250000, packs: packs.slice(0, 2) });
  assert.deepEqual(selectPacks({ count: 0, packs: [] }, true), { count: 0, packs: [] });
  const extended = [{ count: 50000, rowBytes: cropRowBytes }, { count: 125000 }, { count: 80000 }];
  const latest = selectPacks({ count: 255000, packs: extended }, true);
  assert.deepEqual(latest, { count: 175000, packs: extended.slice(0, 2) });
  assert.equal(latest.packs.reduce((bytes, pack) => bytes + packByteLength(pack), 0), 8200000);
});

test('a shared manifest accepts documented categories while a legacy manifest remains SFW', async t => {
  const first = makePack(10);
  const combined = makePack(20);
  const legacy = { format, count: 1, packs: [{ file: first.file, count: 1 }] };
  const packs = [{ ...legacy.packs[0], flags: 1 }, { file: combined.file, count: 1, flags: 18 }];
  const responses = [legacy, { ...legacy, packs: [packs[1]] }, { format, audience: 'shared', count: 2, packs }];
  t.mock.method(globalThis, 'fetch', async () => Response.json(responses.shift()));
  assert.equal(availableCategories(await loadManifest()), 1);
  await assert.rejects(loadManifest(), /unbekanntes Format/);
  const manifest = await loadManifest();
  assert.equal(availableCategories(manifest), 19);
  assert.deepEqual(selectPacks(manifest, false, 16), { count: 0, packs: [] });
  assert.deepEqual(selectPacks(manifest, true, 18), { count: 1, packs: [packs[1]] });
});

test('only shared manifests can carry extended rows and the extended count is bounded', async t => {
  const { file, count, rowBytes } = makeCropPack(17);
  const manifest = { format, count, packs: [{ file, count, rowBytes, flags: 1 }] };
  const shared = { ...manifest, audience: 'shared' };
  const responses = [manifest, { ...shared, count: 50001, packs: [{ ...manifest.packs[0], count: 50001 }] }, shared];
  t.mock.method(globalThis, 'fetch', async () => Response.json(responses.shift()));
  await assert.rejects(loadManifest(), /unbekanntes Format/);
  await assert.rejects(loadManifest(), /unbekanntes Format/);
  assert.deepEqual(await loadManifest(), shared);
});

test('both manifests accept an optional committed oldest-first frontier, including after the cursors meet', async t => {
  const image = { format, audience: 'shared', packs: [], count: 0 };
  const video = { format: videoFormat, sampleMs, audience: 'shared', packs: [], count: 0 };
  const legacy = { historyComplete: false, oldestId: 90 };
  const partial = { ...legacy, oldestFirstThroughId: 10 };
  const coverages = [undefined, legacy, { ...legacy, oldestFirstThroughId: null }, partial,
    { ...partial, historyComplete: true, oldestFirstThroughId: 90 },
    { ...partial, historyComplete: true, oldestFirstThroughId: 91 }];
  const invalid = [0, -1, 0x100000000, 1.5, '10'];
  const responses = [...coverages, ...invalid.map(oldestFirstThroughId => ({ ...legacy, oldestFirstThroughId }))];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ...image, coverage: responses.shift() }));
  for (const coverage of coverages) {
    assert.equal((await loadManifest()).coverage?.oldestFirstThroughId, coverage?.oldestFirstThroughId);
    assert.deepEqual(validateVideoCatalog({ ...video, coverage }).coverage, coverage);
  }
  for (const oldestFirstThroughId of invalid) {
    await assert.rejects(loadManifest(), /unbekanntes Format/);
    assert.throws(() => validateVideoCatalog({ ...video, coverage: { ...legacy, oldestFirstThroughId } }), /ungültiges Format/);
  }
});

test('SFW progress remains separate from all-category coverage in both manifests', () => {
  const coverage = { historyComplete: false, oldestId: 90 };
  const sfwCoverage = { historyComplete: true, oldestFirstThroughId: 90, oldestId: 91 };
  const image = { format, audience: 'shared', packs: [], count: 0 };
  const video = { format: videoFormat, sampleMs, audience: 'shared', packs: [], count: 0 };
  for (const [validate, base] of [[validateImageCatalog, image], [validateVideoCatalog, video]]) {
    const manifest = validate({ ...base, coverage, sfwCoverage });
    assert.deepEqual(manifest.coverage, coverage);
    assert.deepEqual(manifest.sfwCoverage, sfwCoverage);
    assert.equal(validate(base).sfwCoverage, undefined);
    assert.throws(() => validate({ ...base, sfwCoverage: { ...sfwCoverage, oldestFirstThroughId: -1 } }), /Format/);
  }
});

test('two unfinished archive cursors hide a date span that would imply continuous index coverage', () => {
  const coverage = { historyComplete: false, oldestFirstThroughId: 10, oldestId: 90 };
  assert.deepEqual(archiveCoverageStatus(coverage), {
    notes: ['Historischer Index im Aufbau', 'Alt nach neu bis #10 geprüft', 'Neu nach alt bis #90 geprüft'],
    showIndexedDates: false,
  });
  assert.deepEqual(archiveCoverageStatus({ ...coverage, oldestFirstThroughId: null }), {
    notes: ['Historischer Index im Aufbau'], showIndexedDates: true,
  });
  assert.deepEqual(archiveCoverageStatus({ ...coverage, historyComplete: true, oldestFirstThroughId: 90 }), {
    notes: [], showIndexedDates: true,
  });
});

test('image and video manifests preserve 62 interior sections alongside the two archive edges', async t => {
  const coverage = { historyComplete: false, oldestId: 90, activeArchiveSections: 62 };
  const image = { format, audience: 'shared', packs: [], count: 0, coverage };
  const video = { format: videoFormat, sampleMs, audience: 'shared', packs: [], count: 0, coverage };
  t.mock.method(globalThis, 'fetch', async () => Response.json(image));
  assert.deepEqual((await loadManifest()).coverage, coverage);
  assert.deepEqual(validateVideoCatalog(video).coverage, coverage);
});

test('62 interior archive sections hide overall dates even before the oldest-first cursor exists', () => {
  const coverage = { historyComplete: false, oldestId: 90, activeArchiveSections: 62 };
  assert.deepEqual(archiveCoverageStatus(coverage), {
    notes: ['Historischer Index im Aufbau', 'Weitere Archivabschnitte im Aufbau'],
    showIndexedDates: false,
  });
  assert.deepEqual(archiveCoverageStatus({ ...coverage, historyComplete: true }), {
    notes: [], showIndexedDates: true,
  });
});

test('pr0 links are resolved only against relevant index ranges', () => {
  const packs = [{ minId: 301, maxId: 400 }, { minId: 201, maxId: 300 }, { maxId: 999 }];
  const indexed = pr0PostId('https://pr0.app/top/fahrrad/256');
  assert.equal(indexed, 256);
  assert.deepEqual(packsForPost({ packs }, indexed), [packs[1]]);
  assert.equal(pr0PostId('https://pr0.app.example/new/256'), 0);
  assert.equal(pr0PostId('https://name@pr0.app/new/256'), 0);
});

test('pack cache replaces corrupt data and avoids a second network request', async t => {
  const pack = makePack(50);
  let cached = new Uint8Array(rowBytes).buffer;
  let downloads = 0;
  setGlobal(t, 'caches', {
    open: async () => ({
      match: async () => new Response(cached),
      put: async (_, response) => { cached = await response.arrayBuffer(); }
    })
  });
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    assert.equal(options.cache, 'reload');
    downloads++;
    return new Response(pack.buffer);
  });
  assert.equal((await loadPack(pack)).getUint32(0, true), 50);
  assert.equal((await loadPack(pack)).getUint32(0, true), 50);
  assert.equal(downloads, 1);
});

test('worker reports coverage when it can search only some packs', async t => {
  let handler;
  const messages = [];
  setGlobal(t, 'self', {
    addEventListener(event, callback) { if (event === 'message') handler = callback; },
    postMessage(data) { messages.push(structuredClone(data)); }
  });
  setGlobal(t, 'createImageBitmap', async () => ({ width: 2, height: 2, close() {} }));
  setGlobal(t, 'OffscreenCanvas', class {
    getContext() {
      return { drawImage() {}, getImageData: () => ({ data: rgba, width: 2, height: 2 }) };
    }
  });
  const good = { ...makePack(35), flags: 18 };
  const missing = makePack(40);
  t.mock.method(globalThis, 'fetch', async url => new URL(url).pathname.endsWith(good.file)
    ? new Response(good.buffer) : new Response(null, { status: 404 }));
  await import('../site/search-worker.mjs');
  await handler({ data: { file: new Blob([1]), packs: [missing, good] } });
  assert.equal(messages[0].processed, 2);
  const final = messages.at(-1);
  assert.equal(final.type, 'done');
  assert.equal(final.scanned, 1);
  assert.equal(final.skipped, 1);
  assert.equal(final.missing, true);
  assert.deepEqual(final.results.map(hit => [hit.id, hit.flags]), [[35, 18]]);

  const source = { ...makeCropPack(45), flags: 4 };
  const cropped = { ...makePack(65, hash.map(word => ~word)), flags: 8 };
  const queryPacks = [source, good, cropped];
  const data = new Map(queryPacks.map(pack => [pack.file, pack.buffer]));
  const manifestPacks = queryPacks.map(({ buffer, ...pack }, index) => ({
    ...pack, remote: { repository: 'owner/bildspur', revision: String(index + 1).repeat(40) },
  }));
  const packUrls = manifestPacks.map(({ file, remote }) =>
    `https://raw.githubusercontent.com/${remote.repository}/${remote.revision}/index-data/${file}`);
  const fetched = [];
  globalThis.fetch.mock.mockImplementation(async url => {
    const file = String(url).split('/').at(-1);
    fetched.push(String(url));
    return new Response(data.get(file));
  });
  const before = messages.length;
  await handler({ data: { link: 'https://pr0.app/new/45', packs: manifestPacks, sourcePacks: [manifestPacks[0]] } });
  assert.deepEqual(fetched, packUrls);
  assert.deepEqual(messages[before], { type: 'indexed-source', id: 45 });
  assert.equal(messages.at(-1).scanned, 4);
  assert.equal(messages.at(-1).missing, false);
  assert.deepEqual(messages.at(-1).results.map(hit => [hit.id, hit.flags, hit.transform]), [
    [35, 18, undefined], [46, 4, 'Ausschnitt verglichen'], [65, 8, 'Ausschnitt verglichen'],
  ]);

  const shifted = new Uint32Array(hash);
  shifted[0] ^= 0x3ffff;
  const possible = makePack(70, shifted);
  globalThis.fetch.mock.mockImplementation(async () => new Response(possible.buffer));
  await handler({ data: { file: new Blob([1]), packs: [possible] } });
  assert.deepEqual(messages.at(-1).results.map(hit => [hit.id, hit.distance]), [[70, 18]]);
});

test('a later duplicate index row can improve an earlier match', () => {
  const weak = new Uint32Array(hash);
  weak[0] ^= 2;
  const results = [];
  rankRows(encodeRows([{ id: 21, date: 0, hash: weak }]), [hash], results);
  rankRows(encodeRows([{ id: 21, date: 0, hash }]), [hash], results);
  assert.deepEqual(results.map(({ id, distance }) => [id, distance]), [[21, 0]]);
});
