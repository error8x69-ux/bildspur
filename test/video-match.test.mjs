import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { encodeVideoDelta } from '../site/video-delta.mjs';
import { encodeVideoPack, sampleMs, validateVideoCatalog, videoFormat } from '../site/video-format.mjs';
import { prepareVideoQuery, rankVideoContainment, selectVideoPacks } from '../site/video-match.mjs';

function timeline(count, seed) {
  const hashes = new Uint32Array(count * 2);
  for (let i = 0; i < hashes.length; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    hashes[i] = seed;
  }
  return hashes;
}

function video(id, hashes) {
  return { id, hashes, durationMs: hashes.length / 2 * sampleMs };
}

function pack(...videos) {
  const bytes = encodeVideoPack(videos);
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function embedded(hashes, offset, total, seed) {
  const full = timeline(total, seed);
  full.set(hashes, offset * 2);
  return full;
}

test('finds an ordered, recompressed clip thirty seconds into a longer video', () => {
  const segment = timeline(16, 29);
  const query = Uint32Array.from(segment, (word, index) => word ^ (index % 2 ? 0x04040400 : 0x11));
  // One sample lands on the preceding frame after re-encoding.
  query.set(query.subarray(8, 10), 10);
  // Blank frames are uninformative but still occupy their positions in time.
  query.fill(0, 18, 20);
  const indexed = pack(video(41, embedded(segment, 60, 110, 321)), video(42, timeline(120, 55)));
  const pattern = prepareVideoQuery(video(0, query));
  const result = rankVideoContainment(indexed, pattern, [], { flags: 4 });
  assert.deepEqual(result.map(hit => [hit.id, hit.startMs, hit.flags]), [[41, 30000, 4]]);
  assert.ok(result[0].matchedFrames >= 14);
  assert.ok(result[0].averageDistance <= 5);
  assert.equal(result[0].confidence, 'high');
});

test('recognizes a short two-second clip with enough distinctive frames', () => {
  const query = video(0, timeline(4, 51));
  const matching = video(71, embedded(query.hashes, 10, 28, 524));
  const result = rankVideoContainment(pack(matching), query, []);
  assert.deepEqual(result.map(hit => [hit.id, hit.startMs, hit.matchedFrames]), [[71, 5000, 4]]);
});

test('preserves ranking for an unaligned video pack', () => {
  const query = video(0, timeline(12, 164));
  const bytes = encodeVideoPack([video(72, timeline(2, 431)), video(73, embedded(query.hashes, 17, 48, 246))]);
  const aligned = new DataView(bytes.buffer);
  const buffer = new Uint8Array(bytes.length + 2);
  buffer.set(bytes, 1);
  const unaligned = new DataView(buffer.buffer, 1, bytes.length);
  const expected = rankVideoContainment(aligned, query, []);
  assert.deepEqual(expected.map(hit => hit.id), [73]);
  assert.deepEqual(rankVideoContainment(unaligned, query, []), expected);
});

test('validates a corrupt video record before filtering it by duration or ID', () => {
  const query = video(0, timeline(12, 164));
  const view = pack(video(72, timeline(2, 431)));
  view.setUint32(8, 3, true);
  assert.throws(() => rankVideoContainment(view, query, [], { excluded: 72 }), /Video-Indexeintrag/);
});

test('only skips video packs whose maximum duration is below the matching boundary', () => {
  const query = video(0, timeline(20, 84));
  const tooShort = { count: 8, maxDurationMs: 7899 };
  const boundary = { count: 2, maxDurationMs: 7900 };
  const longer = { count: 3, maxDurationMs: 20_000 };
  const legacy = { count: 1 };
  assert.deepEqual(selectVideoPacks([tooShort, boundary, longer, legacy], query),
    { packs: [boundary, longer, legacy], filtered: tooShort.count });
  assert.deepEqual(selectVideoPacks([tooShort], query), { packs: [], filtered: tooShort.count });
});

test('validates optional video-pack maximum duration in old and new manifests', () => {
  const pack = { file: `v-${'a'.repeat(20)}.bin`, flags: 1, bytes: 20, count: 1 };
  const catalog = value => ({ format: videoFormat, sampleMs, count: 1, packs: [value] });
  assert.doesNotThrow(() => validateVideoCatalog(catalog(pack)));
  assert.doesNotThrow(() => validateVideoCatalog(catalog({ ...pack, maxDurationMs: 500 })));
  for (const maxDurationMs of [null, 0, 1.5, '500', Infinity, 0xffffffff]) {
    assert.throws(() => validateVideoCatalog(catalog({ ...pack, maxDurationMs })), /Videoindex/);
  }
});

test('estimates modest playback changes near the end of a much longer video', () => {
  const hashes = timeline(4000, 23);
  const offset = 3740;
  const index = pack(video(51, timeline(4000, 29)), video(52, hashes), video(53, timeline(4000, 101)));
  for (const rate of [.88, .94, 1, 1.06, 1.14]) {
    const query = new Uint32Array(2 * 96);
    for (let frame = 0; frame < query.length / 2; frame++) {
      const source = Math.round(offset + rate * frame) * 2;
      query[frame * 2] = hashes[source] ^ 0x11100011;
      query[frame * 2 + 1] = hashes[source + 1] ^ 0x10010010;
    }
    const results = rankVideoContainment(index, video(0, query), []);
    assert.deepEqual(results.map(hit => hit.id), [52], `playback rate ${rate}`);
    assert.ok(Math.abs(results[0].startMs - offset * sampleMs) <= sampleMs);
    assert.ok(results[0].matchedFrames >= 84);
  }
});

test('rejects black or repeated frames, scattered snippets, and reversed material', () => {
  const clip = timeline(12, 424242);
  const reversed = new Uint32Array(clip.length);
  const sparse = timeline(60, 124);
  for (let index = 0; index < clip.length / 2; index++) {
    const pair = clip.subarray(index * 2, index * 2 + 2);
    reversed.set(pair, clip.length - (index + 1) * 2);
    sparse.set(pair, (1 + index * 4) * 2);
  }
  const still = new Uint32Array(100);
  for (let offset = 0; offset < still.length; offset += 2) still.set(clip.subarray(0, 2), offset);
  const index = pack(video(11, new Uint32Array(100)), video(12, still), video(13, sparse),
    video(14, embedded(reversed, 5, 28, 154)), video(15, timeline(80, 313)));
  assert.deepEqual(rankVideoContainment(index, video(0, clip), []), []);
  assert.equal(prepareVideoQuery(video(0, still)), undefined);
  assert.equal(prepareVideoQuery(video(0, new Uint32Array(22))), undefined);
});

test('rejects two ordered excerpts separated by an unrelated section', () => {
  const query = timeline(60, 10112);
  const target = timeline(190, 991);
  target.set(query.subarray(0, 60), 10 * 2);
  target.set(query.subarray(60), 104 * 2);
  assert.deepEqual(rankVideoContainment(pack(video(91, target)), video(0, query), []), []);
});

test('limits results across index packs, deduplicates posts, and honors excluded IDs', () => {
  const query = video(0, timeline(10, 84));
  const noisy = Uint32Array.from(query.hashes, word => word ^ 3);
  const results = [];
  const options = { limit: 1, excluded: 60 };
  rankVideoContainment(pack(video(60, embedded(query.hashes, 2, 22, 813)), video(61, embedded(noisy, 5, 22, 813))), query, results, options);
  assert.deepEqual(results.map(hit => [hit.id, hit.averageDistance]), [[61, 4]]);
  rankVideoContainment(pack(video(61, embedded(query.hashes, 8, 22, 813)), video(62, embedded(noisy, 1, 23, 813))), query, results, options);
  assert.deepEqual(results.map(hit => [hit.id, hit.startMs, hit.averageDistance]), [[61, 4000, 0]]);
});

test('distributed remote video packs retain a short matching scene deep inside a long clip', async t => {
  const query = video(0, timeline(28, 132));
  const long = new Uint32Array(2 * 4800);
  long.set(query.hashes, 2 * 4503);
  const rows = [video(80, timeline(100, 98)), video(79, long)];
  const assets = new Map();
  const packs = rows.map((row, index) => {
    const bytes = encodeVideoPack([row]);
    const file = `v-${createHash('sha256').update(bytes).digest('hex').slice(0, 20)}.bin`;
    const remote = { repository: 'owner/bildspur', revision: String(index + 1).repeat(40) };
    const compressed = index && gzipSync(encodeVideoDelta(bytes));
    const path = `/owner/bildspur/${remote.revision}/video-index-data/${file}${compressed ? '.dx.gz' : ''}`;
    assets.set(path, compressed || bytes);
    return { file, remote, count: 1, bytes: bytes.byteLength, flags: 4, ...(compressed && { delta: true, gzipBytes: compressed.byteLength }) };
  });
  let handler;
  const messages = [];
  globalThis.self = {
    addEventListener(_type, callback) { handler = callback; },
    postMessage(data) { messages.push(structuredClone(data)); },
  };
  t.after(() => { delete globalThis.self; });
  t.mock.method(globalThis, 'fetch', async url => new Response(assets.get(url.pathname)));
  await import('../site/video-worker.mjs');
  await handler({ data: { query, packs } });
  const final = messages.at(-1);
  assert.equal(final.type, 'done');
  assert.equal(final.scanned, 2);
  assert.equal(final.missing, false);
  assert.deepEqual(final.results.map(hit => [hit.id, hit.startMs]), [[79, 4503 * sampleMs]]);
});
