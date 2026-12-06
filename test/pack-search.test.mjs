import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { compareMatches, encodeRows, rankRows } from '../site/fingerprint.mjs';
import { scanIndexPacks } from '../site/pack-search.mjs';

test('a slow pack does not block downloads or partial results from later packs', { timeout: 3000 }, async () => {
  const slow = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const missing = new Error('missing');
  const packs = Array.from({ length: 10 }, (_, id) => ({ id, count: 1 }));
  const started = [];
  const updates = [];
  let active = 0;
  let peak = 0;
  const search = scanIndexPacks(packs, {
    async load(pack) {
      started.push(pack.id);
      peak = Math.max(peak, ++active);
      try {
        if (pack.id === 0) await slow.promise;
        if (pack.id === 5) throw missing;
        return pack.id;
      } finally {
        --active;
      }
    },
    rank: id => [{ id, distance: id }],
    compare: compareMatches,
    onProgress(update) {
      updates.push(update);
      ready.resolve(update);
    },
  });

  const interim = await ready.promise;
  assert.deepEqual(started, packs.map(({ id }) => id));
  assert.ok(peak >= 2 && peak <= 4);
  assert.equal(interim.scanned, 8);
  assert.equal(interim.skipped, 1);
  assert.deepEqual(interim.results.map(({ id }) => id), [1, 2, 3, 4, 6, 7, 8, 9]);
  slow.resolve();

  const result = await search;
  assert.equal(result.scanned, 9);
  assert.equal(result.skipped, 1);
  assert.equal(result.firstPackError, missing);
  assert.deepEqual(result.results.map(({ id }) => id), [0, 1, 2, 3, 4, 6, 7, 8, 9]);
  assert.deepEqual(updates.map(({ scanned, skipped }) => scanned + skipped), [9, 10]);
});

test('parallel ranking preserves the sequential top 36, including same-score duplicates', async () => {
  const hash = Uint32Array.of(0x84a45d6, 0xbb2368aa, 0x7249066d, 0x26c98b46);
  const farther = Uint32Array.from(hash);
  farther[0] ^= 0b111;
  const groups = [
    Array.from({ length: 44 }, (_, index) => ({ id: index + 20, date: 1, hash })),
    Array.from({ length: 45 }, (_, index) => ({ id: index + 1, date: 2, hash: index % 3 ? hash : farther })),
    Array.from({ length: 50 }, (_, index) => ({ id: index + 2, date: 3, hash: index % 3 ? farther : hash })),
  ];
  const packs = groups.map((rows, position) => ({
    file: `pack-${position}`,
    count: rows.length,
    view: encodeRows(rows),
  }));
  const expected = [];
  for (const pack of packs) rankRows(pack.view, [hash], expected, { broad: true });

  const started = [];
  const result = await scanIndexPacks(packs, {
    priorityFile: packs[2].file,
    async load(pack) {
      started.push(pack.file);
      if (pack === packs[0]) await wait(12);
      return pack.view;
    },
    rank: (view, _pack, limit) => rankRows(view, [hash], [], { broad: true, limit }),
    compare: compareMatches,
    onProgress() {},
  });

  assert.equal(started[0], packs[2].file);
  assert.equal(result.scanned, 139);
  assert.equal(result.skipped, 0);
  assert.equal(result.results.length, 36);
  assert.deepEqual(result.results, expected);
});
