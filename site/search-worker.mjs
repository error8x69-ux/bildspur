import { compareMatches, encodeRows, fingerprint, queryHashesForRecord, rankRows } from './fingerprint.mjs';
import { isPr0PostHost, loadPack, packStride, pr0PostId } from './catalog.mjs';
import { scanIndexPacks } from './pack-search.mjs';
import { packSearchLanes } from './parallel-search.mjs';
import { fingerprintsForSearch } from './query-variants.mjs';
import { imageSearchPayload, serverSearch } from './server-search.mjs';

const maxBytes = 16 * 1024 ** 2;
const maxPixels = 25_000_000;

async function download(url) {
  const response = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(12000) });
  if (response.status === 401 || response.status === 403) {
    throw new Error('Der Link ist für Bildspur nicht direkt verfügbar. Wähle das Bild als Datei aus.');
  }
  if (!response.ok) throw new Error(`Bildquelle nicht erreichbar (HTTP ${response.status}).`);
  return response;
}

async function resolveSource(link) {
  let url = new URL(link);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Verwende einen HTTPS-Bildlink.');
  let excluded = 0;
  if (isPr0PostHost(url)) {
    const id = pr0PostId(link);
    if (!id) throw new Error('Verwende einen pr0gramm-Postlink oder einen direkten Bildlink.');
    const response = await download(`https://pr0.app/api/items/get?flags=1&id=${id}`);
    const data = await response.json();
    const item = Array.isArray(data.items) && data.items.find(item => Number(item.id) === id && item.flags === 1);
    if (!item || !/^\d{4}\/\d{2}\/\d{2}\/[a-zA-Z0-9_-]+\.(?:jpe?g|png|webp|avif|bmp)$/i.test(item.image)) {
      throw new Error('Der Beitrag ist nicht im Index oder direkt als Standbild erreichbar. Wähle das Bild als Datei aus.');
    }
    excluded = id;
    url = new URL(item.image, 'https://img.pr0.app/');
  }
  const response = await download(url);
  const type = response.headers.get('content-type')?.split(';', 1)[0];
  if (!/^image\/(?:jpeg|png|webp|gif|avif|bmp|x-ms-bmp)$/i.test(type ?? '')) {
    throw new Error('Der Link führt zu keinem unterstützten Bild.');
  }
  if (Number(response.headers.get('content-length')) > maxBytes) throw new Error('Das Bild ist größer als 16 MB.');
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel();
      throw new Error('Das Bild ist größer als 16 MB.');
    }
    chunks.push(value);
  }
  return { file: new Blob(chunks, { type }), excluded };
}

async function fileHash(file, searchOptions) {
  if (!file.size || file.size > maxBytes) throw new Error('Das Bild muss zwischen 1 Byte und 16 MB groß sein.');
  let bitmap;
  try {
    // Workers can decode raster images. Rasterize our own SVG examples on the main canvas first.
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('Das Bildformat konnte nicht gelesen werden. JPEG, PNG und WebP werden unterstützt.');
  }
  try {
    if (bitmap.width * bitmap.height > maxPixels) throw new Error('Das Bild hat mehr als 25 Megapixel.');
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    const image = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    if (searchOptions) return fingerprintsForSearch(image.data, image.width, image.height, searchOptions);
    return fingerprint(image.data, image.width, image.height);
  } finally {
    bitmap.close();
  }
}

async function findIndexedQuery(link, sourcePacks) {
  const id = pr0PostId(link);
  if (!id || !sourcePacks?.length) return;
  for (const pack of sourcePacks) {
    let view;
    try { view = await loadPack(pack); }
    catch { continue; }
    const stride = packStride(pack);
    for (let offset = 0; offset < view.byteLength; offset += stride) {
      if (view.getUint32(offset, true) !== id) continue;
      return { id, queries: queryHashesForRecord(view, offset, stride), view, file: pack.file };
    }
  }
}

self.addEventListener('message', async ({ data: request }) => {
  const { packs } = request;
  const broad = true;
  let results = [];
  let scanned = 0;
  let skipped = 0;
  let firstPackError;
  try {
    let excluded = 0;
    let file = request.file;
    const indexed = !file && await findIndexedQuery(request.link, request.sourcePacks);
    if (indexed) {
      excluded = indexed.id;
      self.postMessage({ type: 'indexed-source', id: excluded });
    } else if (!file) {
      try {
        ({ file, excluded } = await resolveSource(request.link));
        self.postMessage({ type: 'source', file });
      } catch (error) {
        if (error instanceof TypeError || error.name === 'TimeoutError') {
          throw new Error('Der Browser kann diesen Link nicht direkt lesen. Speichere das Bild und wähle die Datei aus.');
        }
        throw error;
      }
    }
    const queries = indexed ? indexed.queries : await fileHash(file, { broad });
    if (packs) {
      if (request.serverSearch && await serverSearch({ medium: 'image', excluded, files: packs.map(pack => pack.file),
        queries: imageSearchPayload(queries) }, message => self.postMessage(message))) return;
      const searchPack = async (pack, limit) => {
        const view = pack.file === indexed?.file ? indexed.view : await loadPack(pack);
        return rankRows(view, queries, [], { broad, excluded, flags: pack.flags, stride: packStride(pack), limit });
      };
      const coverage = await scanIndexPacks(packs, {
        priorityFile: indexed?.file,
        searchPack,
        openLane: packSearchLanes(packs, { medium: 'image', queries, broad, excluded }, searchPack),
        compare: compareMatches,
        onProgress: update => {
          ({ scanned, skipped, results } = update);
          self.postMessage({ type: 'progress', processed: scanned + skipped, results });
        },
      });
      ({ scanned, skipped, firstPackError, results } = coverage);
      if (!scanned && firstPackError) throw firstPackError;
    } else {
      const rows = [];
      for (const [index, reference] of request.references.entries()) {
        try {
          rows.push({ id: index + 1, date: 0, hash: await fileHash(reference) });
        } catch {
          skipped++;
        }
        if (index % 5 === 0) self.postMessage({ type: 'progress', processed: index + 1, results });
      }
      scanned = rows.length;
      rankRows(encodeRows(rows), queries, results, { broad });
      if (!scanned) throw new Error('Keines deiner Vergleichsbilder konnte gelesen werden.');
    }
    self.postMessage({ type: 'done', scanned, skipped, missing: Boolean(firstPackError), results });
  } catch (error) {
    self.postMessage({ type: 'error', message: error.message, scanned, results });
  }
});
