import { validArchiveFrontier } from './coverage.mjs';
import { cropRowBytes, format, rowBytes } from './fingerprint.mjs';
import { categoryBits, isPr0Flags, matchesCategories, publicFlags } from './pr0-flags.mjs';
import { fetchIndexPack, packTransportUrl, readIndexBytes, validGzipSize, validPackRemote } from './pack-transport.mjs';

const root = new URL('./index-data/', import.meta.url);
const packName = /^p-([0-9a-f]{20})\.bin$/;
const cacheName = `bildspur-packs-v1:${root.pathname}`;
const recentBytes = 8 * 1024 ** 2;
const pr0Hosts = new Set(['pr0.app', 'www.pr0.app', 'pr0gramm.com', 'www.pr0gramm.com']);

export const isSharedCatalog = manifest => manifest?.audience === 'shared';
export const isPr0PostHost = url => pr0Hosts.has(url.hostname);
export const packStride = pack => pack.rowBytes === undefined ? rowBytes : pack.rowBytes;
export const packByteLength = pack => pack.count * packStride(pack);

export function pr0PostId(link) {
  try {
    const url = new URL(link);
    if (url.protocol !== 'https:' || url.username || url.password || !isPr0PostHost(url)) return 0;
    const id = Number(url.pathname.match(/^\/(?:new|top)(?:\/[^/]+)?\/(\d+)\/?$/)?.[1]);
    return id > 0 && id <= 0xffffffff ? id : 0;
  } catch {
    return 0;
  }
}

export function packsForPost(manifest, id) {
  return id ? manifest.packs.filter(pack => Number.isInteger(pack.minId) && Number.isInteger(pack.maxId) &&
    pack.minId <= id && id <= pack.maxId) : [];
}

export function availableCategories(manifest) {
  return manifest?.packs.reduce((mask, pack) => mask | categoryBits(pack.flags ?? publicFlags), 0) ?? 0;
}

export function selectPacks(manifest, recent = false, selection) {
  const packs = selection === undefined ? manifest.packs : manifest.packs.filter(pack =>
    matchesCategories(pack.flags ?? publicFlags, selection));
  if (!recent) {
    const count = selection === undefined ? manifest.count : packs.reduce((total, pack) => total + pack.count, 0);
    return { count, packs };
  }
  let count = 0;
  let bytes = 0;
  let length = 0;
  for (const pack of packs) {
    const size = packByteLength(pack);
    if (length && bytes + size > recentBytes) break;
    count += pack.count;
    bytes += size;
    length++;
  }
  return { count, packs: packs.slice(0, length) };
}

export function selectPersonalPacks(manifest, selection) {
  return selectPacks(manifest, false, selection);
}

export function validateImageCatalog(manifest, indexRoot = root) {
  const shared = isSharedCatalog(manifest);
  if (manifest?.format !== format || !validArchiveFrontier(manifest.coverage) || !validArchiveFrontier(manifest.sfwCoverage) ||
      !Array.isArray(manifest.packs) || manifest.packs.length > (shared ? 4096 : 1200) ||
      !manifest.packs.every(pack => packName.test(pack?.file) &&
        (packStride(pack) === rowBytes || (shared && packStride(pack) === cropRowBytes)) &&
        Number.isInteger(pack.count) && pack.count > 0 && pack.count <= (packStride(pack) === cropRowBytes ? 50000 : 250000) &&
        pack.delta === undefined && validGzipSize(pack, packByteLength(pack)) && validPackRemote(pack, indexRoot) &&
        (shared ? isPr0Flags(pack.flags) : (pack.flags ?? publicFlags) === publicFlags)) ||
      new Set(manifest.packs.map(pack => pack.file)).size !== manifest.packs.length ||
      manifest.packs.reduce((total, pack) => total + pack.count, 0) !== manifest.count) {
    throw new Error('Der Index hat ein unbekanntes Format.');
  }
  return manifest;
}

export async function loadManifest({ request = fetch, indexRoot = root } = {}) {
  const response = await request(new URL('manifest.json', indexRoot), { cache: 'no-cache', signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`Index nicht erreichbar (HTTP ${response.status}).`);
  const manifest = validateImageCatalog(await response.json(), indexRoot);
  return { ...manifest, ...(response.headers.get('x-bildspur-search') === '1' ? { serverSearch: true } : {}),
    ...(response.headers.get('x-bildspur-local-previews') === '1' ? { localPreviews: true } : {}) };
}

async function openPackCache() {
  try {
    return await globalThis.caches?.open(cacheName);
  } catch {
    // Private mode and storage settings can disable Cache Storage.
  }
}

async function readPack(response, pack, compressed = false) {
  const bytes = await readIndexBytes(response, packByteLength(pack), compressed);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const prefix = Array.from(hash.subarray(0, 10), byte => byte.toString(16).padStart(2, '0')).join('');
  if (prefix !== packName.exec(pack.file)?.[1]) throw new Error('Indexdatei ist beschädigt.');
  return new DataView(bytes);
}

export async function loadPack(pack) {
  if (!packName.test(pack.file) || pack.delta !== undefined) throw new Error('Das Indexpaket hat ein unbekanntes Format.');
  const stride = packStride(pack);
  if (stride !== rowBytes && (stride !== cropRowBytes || 'blob' in pack)) {
    throw new Error('Das Indexpaket hat ein unbekanntes Zeilenformat.');
  }
  if ('blob' in pack) {
    if (!(pack.blob instanceof Blob)) throw new Error('Das persönliche Indexpaket fehlt.');
    return readPack(pack.blob, pack);
  }
  const source = packTransportUrl(pack, root);
  const url = new URL(pack.file, root).href;
  const cache = await openPackCache();
  let fetchCache = 'default';
  if (cache) {
    try {
      const cachedResponse = await cache.match(url);
      if (cachedResponse) return await readPack(cachedResponse, pack);
    } catch {
      // Fetch another copy of a damaged or unreadable cache entry.
      fetchCache = 'reload';
    }
  }
  const view = await fetchIndexPack(source, fetchCache, response => readPack(response, pack, pack.gzipBytes !== undefined));
  if (cache) {
    try { await cache.put(url, new Response(view.buffer)); }
    catch { /* The search also works without persistent storage. */ }
  }
  return view;
}

export async function prunePackCache(manifest) {
  const cache = await openPackCache();
  if (!cache) return;
  try {
    const active = new Set(manifest.packs.map(pack => new URL(pack.file, root).href));
    const requests = await cache.keys();
    await Promise.all(requests.filter(request => !active.has(request.url)).map(request => cache.delete(request)));
  } catch { /* Cache maintenance must not interrupt a search. */ }
}
