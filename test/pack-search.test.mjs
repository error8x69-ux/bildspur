import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { loadPack } from '../site/catalog.mjs';
import { compareMatches, encodeRows, rankRows } from '../site/fingerprint.mjs';
import { scanIndexPacks } from '../site/pack-search.mjs';
import { packSearchLanes } from '../site/parallel-search.mjs';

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
    async searchPack(pack) {
      started.push(pack.id);
      peak = Math.max(peak, ++active);
      try {
        if (pack.id === 0) await slow.promise;
        if (pack.id === 5) throw missing;
        return [{ id: pack.id, distance: pack.id }];
      } finally {
        --active;
      }
    },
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
    async searchPack(pack, limit) {
      started.push(pack.file);
      if (pack === packs[0]) await wait(12);
      return rankRows(pack.view, [hash], [], { broad: true, limit });
    },
    compare: compareMatches,
    onProgress() {},
  });

  assert.equal(started[0], packs[2].file);
  assert.equal(result.scanned, 139);
  assert.equal(result.skipped, 0);
  assert.equal(result.results.length, 36);
  assert.deepEqual(result.results, expected);
});

test('real pack workers preserve image results and an unavailable worker retries locally', { timeout: 5000 }, async () => {
  const hash = Uint32Array.of(0x84a45d6, 0xbb2368aa, 0x7249066d, 0x26c98b46);
  const queries = [{ hash, verifyCrop: () => [hash] }];
  const packs = Array.from({ length: 3 }, (_, pack) => {
    const count = 40_000;
    const rows = Array.from({ length: count }, (_, row) => ({ id: pack * count + row + 1, date: 1, hash }));
    const data = encodeRows(rows).buffer;
    const checksum = createHash('sha256').update(new Uint8Array(data)).digest('hex').slice(0, 20);
    return { file: `p-${checksum}.bin`, count, blob: new Blob([data]) };
  });
  let opened = 0;
  let closed = 0;
  class BrowserWorker {
    constructor(url) {
      opened++;
      this.thread = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        globalThis.self = {
          addEventListener(_, handler) { parentPort.on('message', data => handler({ data })); },
          postMessage(data) { parentPort.postMessage(data); },
        };
        import(workerData);
      `, { eval: true, workerData: url.href });
    }
    addEventListener(name, callback) {
      this.thread.on(name, name === 'message' ? data => callback({ data }) : () => callback({ preventDefault() {} }));
    }
    postMessage(data) { this.thread.postMessage(data); }
    terminate() { closed++; this.thread.terminate(); }
  }
  const device = { hardwareConcurrency: 8 };
  const configuration = { medium: 'image', queries, broad: true };
  const searchPack = async (pack, limit) => rankRows(await loadPack(pack), queries, [], { broad: true, limit });
  const options = { searchPack, compare: compareMatches, onProgress() {} };
  const expected = await scanIndexPacks(packs, options);
  const openLane = packSearchLanes(packs, configuration, searchPack, { device, WorkerClass: BrowserWorker });
  const actual = await scanIndexPacks(packs, { ...options, openLane });
  assert.equal(opened, 3);
  assert.equal(closed, 3);
  assert.deepEqual(actual, expected);

  class InterruptedWorker {
    addEventListener(name, callback) { if (name === 'error') this.fail = callback; }
    postMessage({ pack }) { if (pack) this.fail({ preventDefault() {} }); }
    terminate() {}
  }
  const interrupted = packSearchLanes(packs, configuration, searchPack, { device, WorkerClass: InterruptedWorker });
  assert.deepEqual(await scanIndexPacks(packs, { ...options, openLane: interrupted }), expected);
});
