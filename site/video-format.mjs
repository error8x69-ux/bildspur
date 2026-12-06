import { fingerprint } from './fingerprint.mjs';
import { isPr0Flags } from './pr0-flags.mjs';
import { validGzipSize, readIndexBytes, transportName } from './pack-transport.mjs';

export const videoFormat = 'bildspur-video-1';
export const sampleMs = 500;
export const videoFrameSize = 32;
export const maxVideoPackBytes = 8 * 1024 ** 2;

const root = new URL('./video-index-data/', import.meta.url);
const packName = /^v-([0-9a-f]{20})\.bin$/;
const recordBytes = 12;
const frameBytes = 8;
export const maxVideoFrames = Math.floor((maxVideoPackBytes - recordBytes) / frameBytes);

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

function validVideo(id, durationMs, frames) {
  return Number.isInteger(id) && id > 0 && id <= 0xffffffff && Number.isInteger(durationMs) && durationMs > 0 &&
    durationMs <= sampleMs * (maxVideoFrames + 1) && Number.isInteger(frames) && frames >= 1 && frames <= maxVideoFrames;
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

export function* iterateVideoPack(view) {
  for (let offset = 0; offset < view.byteLength;) {
    if (offset + recordBytes > view.byteLength) throw new Error('Unvollständiges Video-Indexpaket.');
    const id = view.getUint32(offset, true);
    const durationMs = view.getUint32(offset + 4, true);
    const frames = view.getUint32(offset + 8, true);
    offset += recordBytes;
    if (!validVideo(id, durationMs, frames) || offset + frames * frameBytes > view.byteLength) {
      throw new Error('Ungültiger Video-Indexeintrag.');
    }
    const hashes = new Uint32Array(frames * 2);
    for (let word = 0; word < hashes.length; word++) {
      hashes[word] = view.getUint32(offset, true);
      offset += 4;
    }
    yield { id, durationMs, hashes };
  }
}

export function validateVideoCatalog(data) {
  if (data?.format !== videoFormat || data.sampleMs !== sampleMs || !Array.isArray(data.packs) || data.packs.length > 4096 ||
      !data.packs.every(pack => packName.test(pack?.file) && isPr0Flags(pack.flags) && Number.isInteger(pack.count) &&
        pack.count > 0 && Number.isInteger(pack.bytes) && pack.bytes >= pack.count * (recordBytes + frameBytes) &&
        pack.bytes <= maxVideoPackBytes && validGzipSize(pack, pack.bytes)) ||
      new Set(data.packs.map(pack => pack.file)).size !== data.packs.length ||
      data.packs.reduce((count, pack) => count + pack.count, 0) !== data.count) {
    throw new Error('Der Videoindex hat ein ungültiges Format.');
  }
  return data;
}

export async function loadVideoCatalog() {
  const response = await fetch(new URL('manifest.json', root), { cache: 'no-cache', signal: AbortSignal.timeout(8000) });
  if (response.status === 404) return { format: videoFormat, sampleMs, count: 0, packs: [] };
  if (!response.ok) throw new Error(`Videoindex nicht erreichbar (HTTP ${response.status}).`);
  return validateVideoCatalog(await response.json());
}

async function decodePack(response, pack, compressed = false) {
  const bytes = await readIndexBytes(response, pack.bytes, compressed);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const prefix = Array.from(digest.subarray(0, 10), byte => byte.toString(16).padStart(2, '0')).join('');
  if (prefix !== packName.exec(pack.file)?.[1]) throw new Error('Beschädigtes Video-Indexpaket.');
  return new DataView(bytes);
}

export async function loadVideoPack(pack) {
  if (!packName.test(pack?.file)) throw new Error('Ungültiges Video-Indexpaket.');
  const url = new URL(pack.file, root).href;
  let cache;
  let cacheMode = 'default';
  try {
    cache = await globalThis.caches?.open(`bildspur-video-v1:${root.pathname}`);
    const cached = await cache?.match(url);
    if (cached) return await decodePack(cached, pack);
  } catch { cacheMode = 'reload'; }
  const response = await fetch(new URL(transportName(pack), root), { cache: cacheMode, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`Video-Indexpaket fehlt (HTTP ${response.status}).`);
  const view = await decodePack(response, pack, pack.gzipBytes !== undefined);
  try { await cache?.put(url, new Response(view.buffer)); }
  catch { /* Continue without persistent storage. */ }
  return view;
}

export async function findVideoByPostId(id, manifest) {
  if (!Number.isInteger(id) || id < 1 || id > 0xffffffff) return null;
  for (const pack of manifest.packs) {
    if ((Number.isInteger(pack.minId) && id < pack.minId) || (Number.isInteger(pack.maxId) && id > pack.maxId)) continue;
    const view = await loadVideoPack(pack);
    for (const video of iterateVideoPack(view)) {
      if (video.id === id) return video;
    }
  }
  return null;
}
