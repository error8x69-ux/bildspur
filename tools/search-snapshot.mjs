import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { packByteLength } from '../site/catalog.mjs';
import { fetchIndexPack, packTransportUrl, pagesRepository, readIndexBytes } from '../site/pack-transport.mjs';
import { createIndexSource } from '../site/published-index.mjs';
import { decodeVideoDelta } from '../site/video-delta.mjs';

async function writeAtomic(file, body) {
  const pending = `${file}.${randomUUID()}.pending`;
  try {
    await writeFile(pending, body, { flag: 'wx' });
    await rename(pending, file);
  } finally { await rm(pending, { force: true }); }
}

function correctBytes(bytes, size, file) {
  return bytes.byteLength === size && createHash('sha256').update(bytes).digest('hex').slice(0, 20) === file.slice(2, 22);
}

async function existingPack(file, size, name) {
  try { return (await stat(file)).size === size && correctBytes(await readFile(file), size, name); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

export async function syncSearchSnapshot(pages, root, report = console.log) {
  const site = new URL(pages.endsWith('/') ? pages : `${pages}/`);
  if (!pagesRepository(site) || site.search || site.hash) throw new Error('Verwende die kanonische HTTPS-Adresse des Bildspur-Projekts auf GitHub Pages.');
  const source = createIndexSource({ moduleUrl: new URL('published-index.mjs', site) });
  const [images, videos] = await Promise.all([source.images(), source.videos()]);
  if (!images.count && !videos.count) throw new Error('Das Projekt hat keinen erreichbaren veröffentlichten Suchindex.');
  const catalogs = [{ directory: 'index-data', manifest: images }, { directory: 'video-index-data', manifest: videos, video: true }];
  const staged = [];
  for (const { directory, manifest, video } of catalogs) {
    const path = join(root, directory);
    const localRoot = new URL(`${directory}/`, site);
    await mkdir(path, { recursive: true });
    let next = 0;
    let copied = 0;
    const packs = new Array(manifest.packs.length);
    async function lane() {
      while (next < packs.length) {
        const index = next++;
        const { remote, gzipBytes, delta, ...pack } = manifest.packs[index];
        const file = join(path, pack.file);
        const size = video ? pack.bytes : packByteLength(pack);
        if (!(await existingPack(file, size, pack.file))) {
          const url = packTransportUrl(manifest.packs[index], localRoot);
          const bytes = await fetchIndexPack(url, 'default', async response => {
            const decoded = await readIndexBytes(response, size, gzipBytes !== undefined);
            return delta ? decodeVideoDelta(decoded) : new Uint8Array(decoded);
          });
          if (!correctBytes(bytes, size, pack.file)) throw new Error(`Beschädigtes Suchpaket ${pack.file}.`);
          await writeAtomic(file, bytes);
        }
        packs[index] = pack;
        copied++;
        if (copied % 25 === 0 || copied === packs.length) report(`${directory}: ${copied}/${packs.length} Pakete geprüft.`);
      }
    }
    const outcomes = await Promise.allSettled(Array.from({ length: Math.min(4, packs.length) }, lane));
    const failure = outcomes.find(outcome => outcome.status === 'rejected');
    if (failure) throw failure.reason;
    staged.push({ path, data: { ...manifest, packs } });
  }
  for (const { path, data } of staged) await writeAtomic(join(path, 'manifest.json'), `${JSON.stringify(data)}\n`);
}
