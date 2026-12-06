import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodePersonalHeader, readPersonalIndex } from '../site/personal-index.mjs';
import { categories, matchesCategories } from '../site/pr0-flags.mjs';
import { encodeRows, format, rowBytes } from '../site/fingerprint.mjs';

const pack = (flags, number) => ({ file: `p-${String(number).padStart(20, '0')}.bin`, count: 1, flags });
const row = id => encodeRows([{ id, date: 0, hash: [1, 2, 3, 4] }]).buffer;

test('all five pr0gramm category bits survive export and import with the original post IDs', async () => {
  const packs = categories.map(({ bit }, index) => pack(bit, index));
  const manifest = { format, count: packs.length, packs };
  const file = new Blob([encodePersonalHeader(manifest), ...packs.map((_, index) => row(100 - index))]);
  const loaded = await readPersonalIndex(file);
  assert.equal(loaded.count, 5);
  assert.deepEqual(loaded.packs.map(item => item.flags), [1, 2, 4, 8, 16]);
  for (const [index, item] of loaded.packs.entries()) {
    assert.equal(item.blob.size, rowBytes);
    assert.equal(new DataView(await item.blob.arrayBuffer()).getUint32(0, true), 100 - index);
  }
});

test('a combined POL and NSFW post requires both toggles, even when SFW is also present', () => {
  assert.equal(matchesCategories(1 | 2 | 16, 1 | 16), false);
  assert.equal(matchesCategories(1 | 2 | 16, 2), false);
  assert.equal(matchesCategories(1 | 2 | 16, 2 | 16), true);
  assert.equal(matchesCategories(1 | 16, 16), true);
  assert.equal(matchesCategories(8, 8), true);
  assert.equal(matchesCategories(32, 31), false);
});

test('personal loading refuses truncated data and mismatched counts', async () => {
  const packs = [pack(4, 4), pack(16, 16)];
  assert.throws(() => encodePersonalHeader({ format, count: 8, packs }), /ungültig/);
  const header = encodePersonalHeader({ format, count: 2, packs });
  await assert.rejects(readPersonalIndex(new Blob([header, row(4)])), /unvollständig/);
});
