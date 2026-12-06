import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadPack, selectPersonalPacks } from '../site/catalog.mjs';
import { encodeRows, fingerprint } from '../site/fingerprint.mjs';

const rgba = Uint8Array.of(0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255);
const hash = fingerprint(rgba, 2, 2);

function makePack(id, flags) {
  const buffer = encodeRows([{ id, date: 0, hash }]).buffer;
  const digest = createHash('sha256').update(new Uint8Array(buffer)).digest('hex');
  return { file: `p-${digest.slice(0, 20)}.bin`, count: 1, flags, blob: new Blob([buffer]) };
}

function setGlobal(t, name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else Reflect.deleteProperty(globalThis, name);
  });
}

test('a personal political selection does not include mixed posts with an excluded category', () => {
  const packs = [1, 16, 18, 8, 4].map(flags => ({ flags, count: 2 }));
  assert.deepEqual(selectPersonalPacks({ packs }, 16), { count: 2, packs: [packs[1]] });
  assert.deepEqual(selectPersonalPacks({ packs }, 18), { count: 4, packs: packs.slice(1, 3) });
  assert.deepEqual(selectPersonalPacks({ packs }, 31), { count: 10, packs });
});

test('personal packs skip network and Cache Storage and report the matched post categories', async t => {
  let handler;
  let cached = false;
  let network = false;
  const messages = [];
  setGlobal(t, 'caches', { async open() { cached = true; throw new Error('unexpected cache access'); } });
  t.mock.method(globalThis, 'fetch', async () => { network = true; throw new Error('unexpected network access'); });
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
  const good = makePack(35, 18);
  const broken = { ...makePack(40, 4), blob: new Blob([0]) };
  await import('../site/search-worker.mjs');
  await handler({ data: { file: new Blob([1]), packs: [broken, good] } });

  assert.equal(network, false);
  assert.equal(cached, false);
  assert.equal(messages[0].processed, 2);
  const final = messages.at(-1);
  assert.equal(final.type, 'done');
  assert.equal(final.scanned, 1);
  assert.equal(final.skipped, 1);
  assert.equal(final.missing, true);
  assert.deepEqual(final.results.map(({ id, flags }) => [id, flags]), [[35, 18]]);
  await assert.rejects(loadPack({ ...good, blob: null }), /persönliche Indexpaket fehlt/);
});
