import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { packStride, validateImageCatalog } from '../site/catalog.mjs';
import { cropRowBytes, rankRows } from '../site/fingerprint.mjs';
import { transportName } from '../site/pack-transport.mjs';
import { decodeVideoDelta } from '../site/video-delta.mjs';
import { validateVideoCatalog } from '../site/video-format.mjs';
import { prepareVideoQuery, rankVideoContainment, selectVideoPacks } from '../site/video-match.mjs';

const rowBits = 18;
const rowMask = (1 << rowBits) - 1;
const projectionBits = 14;
const previewLimit = 4096;
const previewPerPack = 128;
const MiB = 1024 ** 2;

function projection(a, b, c, d) {
  return ((a >>> 3) & 15) | (((b >>> 15) & 15) << 4) | (((c >>> 7) & 7) << 8) | (((d >>> 24) & 7) << 11);
}

function indexImagePack(view, stride) {
  const rows = view.byteLength / stride;
  const entries = new Uint32Array(rows * (stride === cropRowBytes ? 6 : 1));
  let count = 0;
  for (let row = 0; row < rows; row++) {
    const start = row * stride + 8;
    for (let offset = start; offset < (row + 1) * stride; offset += 16) {
      const a = view.getUint32(offset, true);
      const b = view.getUint32(offset + 4, true);
      const c = view.getUint32(offset + 8, true);
      const d = view.getUint32(offset + 12, true);
      if (offset !== start && !(a | b | c | d)) continue;
      entries[count++] = (projection(a, b, c, d) << rowBits) | row;
    }
  }
  return entries.subarray(0, count).sort();
}

function firstMatch(entries, key) {
  let lower = 0;
  let upper = entries.length;
  while (lower < upper) {
    const middle = (lower + upper) >>> 1;
    if ((entries[middle] >>> rowBits) < key) lower = middle + 1;
    else upper = middle;
  }
  return lower;
}

function candidateKeys(queries) {
  const exact = new Set(queries.map(query => projection(...query.hash)));
  const keys = new Set(exact);
  for (const key of exact) {
    for (let bit = 0; bit < projectionBits; bit++) keys.add(key ^ (1 << bit));
  }
  return keys;
}

function candidateRows(entries, keys, limit) {
  const rows = new Set();
  for (const key of keys) {
    for (let index = firstMatch(entries, key); index < entries.length && entries[index] >>> rowBits === key; index++) {
      rows.add(entries[index] & rowMask);
      if (rows.size >= limit) return rows;
    }
  }
  return rows;
}

function byteCache(limit) {
  const entries = new Map();
  let bytes = 0;
  return {
    get(key) { return entries.get(key); },
    hasRoom(size) { return bytes + size <= limit; },
    set(key, data) {
      if (!entries.has(key) && bytes + data.buffer.byteLength <= limit) {
        entries.set(key, data);
        bytes += data.buffer.byteLength;
      }
    },
    retain(keys) {
      for (const [key, data] of entries) {
        if (keys.has(key)) continue;
        entries.delete(key);
        bytes -= data.buffer.byteLength;
      }
    },
  };
}

export function createSearchEngine(root, { part = 0, parts = 1 } = {}) {
  const images = byteCache(768 * MiB / parts);
  const videos = byteCache(128 * MiB / parts);
  const projections = byteCache(192 * MiB / parts);

  async function loadPack(directory, pack, cache, video) {
    const found = cache.get(pack.file);
    if (found) return found;
    const size = video ? pack.bytes : pack.count * packStride(pack);
    let bytes = await readFile(join(root, directory, transportName(pack)));
    if (pack.gzipBytes !== undefined) bytes = gunzipSync(bytes, { maxOutputLength: size });
    if (video && pack.delta) bytes = decodeVideoDelta(bytes);
    const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 20);
    if (bytes.byteLength !== size || pack.file.slice(2, 22) !== digest) throw new Error('Beschädigtes Suchpaket.');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    cache.set(pack.file, view);
    return view;
  }

  return async function search({ medium, files, queries, query, excluded }, emit, signal) {
    const video = medium === 'video';
    const directory = video ? 'video-index-data' : 'index-data';
    const manifest = (video ? validateVideoCatalog : validateImageCatalog)(JSON.parse(await readFile(join(root, directory, 'manifest.json'), 'utf8')));
    if (manifest.packs.length !== files.length || manifest.packs.some((pack, i) => pack.file !== files[i] || pack.remote)) {
      emit({ type: 'fallback' });
      return;
    }
    const assigned = manifest.packs.filter((_, position) => position % parts === part);
    const cache = video ? videos : images;
    const available = new Set(assigned.map(pack => pack.file));
    cache.retain(available);
    if (!video) projections.retain(available);
    const pattern = video ? prepareVideoQuery(query) : undefined;
    if (video && !pattern) throw new Error('Der Clip hat zu wenige unterscheidbare Einzelbilder.');
    const { packs, filtered } = video ? selectVideoPacks(assigned, pattern) : { packs: assigned, filtered: 0 };
    let results = [];
    if (!video) {
      const keys = candidateKeys(queries);
      const preview = [];
      let candidates = 0;
      for (const pack of packs) {
        signal.throwIfAborted();
        if (candidates >= previewLimit) break;
        const index = projections.get(pack.file);
        const view = cache.get(pack.file);
        if (!index || !view) continue;
        const rows = candidateRows(index, keys, Math.min(previewPerPack, previewLimit - candidates));
        if (!rows.size) continue;
        const stride = packStride(pack);
        const subset = new Uint8Array(rows.size * stride);
        for (const [index, row] of [...rows].entries()) {
          subset.set(new Uint8Array(view.buffer, view.byteOffset + row * stride, stride), index * stride);
        }
        rankRows(new DataView(subset.buffer), queries, preview, { broad: true, excluded, flags: pack.flags, stride });
        candidates += rows.size;
        await setImmediate();
      }
      if (preview.length) emit({ type: 'progress', processed: 0, results: preview });
    }

    let scanned = filtered;
    let skipped = 0;
    let progressAt = 0;
    for (const pack of packs) {
      signal.throwIfAborted();
      try {
        const view = await loadPack(directory, pack, cache, video);
        signal.throwIfAborted();
        const ranked = results.slice();
        if (video) rankVideoContainment(view, pattern, ranked, { excluded, flags: pack.flags });
        else {
          const stride = packStride(pack);
          rankRows(view, queries, ranked, { broad: true, excluded, flags: pack.flags, stride });
          const routeBytes = pack.count * (stride === cropRowBytes ? 24 : 4);
          if (cache.get(pack.file) && !projections.get(pack.file) && projections.hasRoom(routeBytes)) {
            projections.set(pack.file, indexImagePack(view, stride));
          }
        }
        results = ranked;
        scanned += pack.count;
      } catch (error) {
        if (signal.aborted) throw error;
        skipped += pack.count;
      }
      if (performance.now() - progressAt >= 100) {
        progressAt = performance.now();
        emit({ type: 'progress', processed: scanned + skipped, results });
      }
      await setImmediate();
    }
    emit({ type: 'done', scanned, skipped, missing: skipped > 0, results });
  };
}
