import { validArchiveFrontier } from './coverage.mjs';
import { fingerprint } from './fingerprint.mjs';
import { isPr0Flags } from './pr0-flags.mjs';
import { fetchIndexPack, packTransportUrl, readIndexBytes, validGzipSize, validPackRemote } from './pack-transport.mjs';
import { decodeVideoDelta, maxVideoFrames, maxVideoPackBytes, sampleMs, validVideo,
  videoFrameBytes as frameBytes, videoRecordBytes as recordBytes, videoRecords } from './video-delta.mjs';

export const videoFormat = 'bildspur-video-1';
export const videoFrameSize = 32;
export { maxVideoFrames, maxVideoPackBytes, sampleMs };

const root = new URL('./video-index-data/', import.meta.url);
const packName = /^v-([0-9a-f]{20})\.bin$/;
const nativeLittleEndian = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;

export function videoFrameHash(rgba) {
  if (rgba.length !== videoFrameSize ** 2 * 4) throw new Error('Das Videoframe ist unvollständig.');
  let sum = 0;
  let squares = 0;
  for (let offset = 0; offset < rgba.length; offset += 4) {
    const light = .2126 * rgba[offset] + .7152 * rgba[offset + 1] + .0722 * rgba[offset + 2];
    sum += light;
    squares += light * light;
  }
  const pixels = videoFrameSize ** 2;
  if (squares / pixels - (sum / pixels) ** 2 < 64) return new Uint32Array(2);
  return fingerprint(rgba, videoFrameSize, videoFrameSize).subarray(0, 2);
}

export function encodeVideoPack(rows) {
  let size = 0;
  for (const { id, durationMs, hashes } of rows) {
    if (!validVideo(id, durationMs, hashes.length / 2)) throw new Error('Ungültiger Video-Indexeintrag.');
    size += recordBytes + hashes.length * 4;
  }
  if (size > maxVideoPackBytes) throw new Error('Video-Indexpaket zu groß.');
  const view = new DataView(new ArrayBuffer(size));
  let offset = 0;
  for (const { id, durationMs, hashes } of rows) {
    view.setUint32(offset, id, true);
    view.setUint32(offset + 4, durationMs, true);
    view.setUint32(offset + 8, hashes.length / 2, true);
    offset += recordBytes;
    for (const value of hashes) {
      view.setUint32(offset, value, true);
      offset += 4;
    }
  }
  return new Uint8Array(view.buffer);
}

export function readVideoHashes(view, { frames, offset }, copy = false) {
  const start = view.byteOffset + offset;
  if (nativeLittleEndian && start % Uint32Array.BYTES_PER_ELEMENT === 0) {
    const hashes = new Uint32Array(view.buffer, start, frames * 2);
    return copy ? hashes.slice() : hashes;
  }
  const hashes = new Uint32Array(frames * 2);
  for (let word = 0; word < hashes.length; word++) {
    hashes[word] = view.getUint32(offset + word * 4, true);
  }
  return hashes;
}

export function* iterateVideoPack(view) {
  for (const record of videoRecords(view)) {
    const { id, durationMs } = record;
    yield { id, durationMs, hashes: readVideoHashes(view, record, true) };
  }
}

function validVideoTransport(pack, indexRoot = root) {
  return validGzipSize(pack, pack.bytes) && validPackRemote(pack, indexRoot) &&
    (pack.delta === undefined || (pack.delta === true && pack.gzipBytes !== undefined));
}

export function validateVideoCatalog(data, indexRoot = root) {
  if (data?.format !== videoFormat || data.sampleMs !== sampleMs || !validArchiveFrontier(data.coverage) ||
      !validArchiveFrontier(data.sfwCoverage) ||
      !Array.isArray(data.packs) || data.packs.length > 4096 ||
      !data.packs.every(pack => packName.test(pack?.file) && isPr0Flags(pack.flags) && Number.isInteger(pack.count) &&
        pack.count > 0 && Number.isInteger(pack.bytes) && pack.bytes >= pack.count * (recordBytes + frameBytes) &&
        pack.bytes <= maxVideoPackBytes && validVideoTransport(pack, indexRoot) &&
        (pack.maxDurationMs === undefined || validVideo(1, pack.maxDurationMs, 1))) ||
      new Set(data.packs.map(pack => pack.file)).size !== data.packs.length ||
      data.packs.reduce((count, pack) => count + pack.count, 0) !== data.count) {
    throw new Error('Der Videoindex hat ein ungültiges Format.');
  }
  return data;
}

export async function loadVideoCatalog({ request = fetch, indexRoot = root } = {}) {
  const response = await request(new URL('manifest.json', indexRoot), { cache: 'no-cache', signal: AbortSignal.timeout(8000) });
  if (response.status === 404) return { format: videoFormat, sampleMs, count: 0, packs: [] };
  if (!response.ok) throw new Error(`Videoindex nicht erreichbar (HTTP ${response.status}).`);
  const manifest = validateVideoCatalog(await response.json(), indexRoot);
  return { ...manifest, ...(response.headers.get('x-bildspur-search') === '1' ? { serverSearch: true } : {}),
    ...(response.headers.get('x-bildspur-local-previews') === '1' ? { localPreviews: true } : {}) };
}

async function decodePack(response, pack, compressed = false) {
  const raw = await readIndexBytes(response, pack.bytes, compressed);
  const bytes = compressed && pack.delta ? decodeVideoDelta(raw) : new Uint8Array(raw);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const prefix = Array.from(digest.subarray(0, 10), byte => byte.toString(16).padStart(2, '0')).join('');
  if (prefix !== packName.exec(pack.file)?.[1]) throw new Error('Beschädigtes Video-Indexpaket.');
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export async function loadVideoPack(pack) {
  if (!packName.test(pack?.file) || !validVideoTransport(pack)) throw new Error('Ungültiges Video-Indexpaket.');
  const source = packTransportUrl(pack, root);
  const url = new URL(pack.file, root).href;
  let cache;
  let cacheMode = 'default';
  try {
    cache = await globalThis.caches?.open(`bildspur-video-v1:${root.pathname}`);
    const cached = await cache?.match(url);
    if (cached) return await decodePack(cached, pack);
  } catch { cacheMode = 'reload'; }
  const view = await fetchIndexPack(source, cacheMode, response => decodePack(response, pack, pack.gzipBytes !== undefined));
  try { await cache?.put(url, new Response(view.buffer)); }
  catch { /* Continue without persistent storage. */ }
  return view;
}

export async function findVideoByPostId(id, manifest) {
  if (!Number.isInteger(id) || id < 1 || id > 0xffffffff) return null;
  for (const pack of manifest.packs) {
    if ((Number.isInteger(pack.minId) && id < pack.minId) || (Number.isInteger(pack.maxId) && id > pack.maxId)) continue;
    const view = await loadVideoPack(pack);
    for (const record of videoRecords(view)) {
      if (record.id === id) return { id, durationMs: record.durationMs, hashes: readVideoHashes(view, record, true) };
    }
  }
  return null;
}
