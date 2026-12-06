import { cpSync, lstatSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { isPr0Flags, publicFlags } from '../site/pr0-flags.mjs';
import { cropRowBytes, format, rowBytes } from '../site/fingerprint.mjs';
import { validateVideoCatalog } from '../site/video-format.mjs';
import { transportName } from '../site/pack-transport.mjs';
import { encodeVideoDelta } from '../site/video-delta.mjs';

const project = fileURLToPath(new URL('..', import.meta.url));
const site = resolve(project, 'site');
const output = resolve(project, 'dist');
const args = process.argv.slice(2);
const distributed = args.length === 1 && args[0] === '--distributed';
if (args.length && !distributed) throw new Error('Verwendung: node tools/build.mjs [--distributed]');
if (dirname(output) !== resolve(project) || lstatSync(output, { throwIfNoEntry: false })?.isSymbolicLink()) {
  throw new Error('Ungültiges Ausgabeverzeichnis.');
}
for (const entry of readdirSync(site, { recursive: true, withFileTypes: true })) {
  if (entry.isSymbolicLink() || /\.(?:bildspur|sqlite(?:3)?|db)(?:$|[.-])/i.test(entry.name)) {
    throw new Error(`Datei ${entry.name} gehört nicht in das öffentliche Ausgabeverzeichnis.`);
  }
}
const index = resolve(site, 'index-data');
const manifest = JSON.parse(readFileSync(resolve(index, 'manifest.json'), 'utf8'));
const shared = manifest.audience === 'shared';
if (manifest.format !== format || (manifest.audience !== undefined && !shared) || !Array.isArray(manifest.packs) ||
    manifest.packs.some(pack => !/^p-[0-9a-f]{20}\.bin$/.test(pack?.file) || !Number.isInteger(pack.count) ||
      pack.count < 1 || pack.count > (pack.rowBytes === cropRowBytes ? 50000 : 250000) ||
      (shared ? !isPr0Flags(pack.flags) : (pack.flags ?? publicFlags) !== publicFlags) ||
      ((pack.rowBytes ?? rowBytes) !== rowBytes && (!shared || pack.rowBytes !== cropRowBytes))) ||
    new Set(manifest.packs.map(pack => pack.file)).size !== manifest.packs.length ||
    manifest.packs.reduce((sum, pack) => sum + pack.count, 0) !== manifest.count) {
  throw new Error('Das öffentliche Indexverzeichnis hat ein ungültiges Format.');
}
const indexFiles = new Set(['manifest.json', ...manifest.packs.map(pack => pack.file)]);
if (readdirSync(index).some(file => !indexFiles.has(file))) throw new Error('Das öffentliche Indexverzeichnis enthält eine unerwartete Datei.');
for (const pack of manifest.packs) {
  const file = statSync(resolve(index, pack.file), { throwIfNoEntry: false });
  if (!file?.isFile() || file.size !== pack.count * (pack.rowBytes ?? rowBytes)) {
    throw new Error(`Indexpaket ${pack.file} ist unvollständig.`);
  }
}
const videoIndex = resolve(site, 'video-index-data');
const videos = validateVideoCatalog(JSON.parse(readFileSync(resolve(videoIndex, 'manifest.json'), 'utf8')));
if (videos.count && !shared) throw new Error('Der Videoindex benötigt einen gemeinsamen Index.');
const videoFiles = new Set(['manifest.json', ...videos.packs.map(pack => pack.file)]);
if (readdirSync(videoIndex).some(file => !videoFiles.has(file))) throw new Error('Das Video-Indexverzeichnis enthält eine unerwartete Datei.');
for (const pack of videos.packs) {
  const file = statSync(resolve(videoIndex, pack.file), { throwIfNoEntry: false });
  if (!file?.isFile() || file.size !== pack.bytes) throw new Error(`Video-Indexpaket ${pack.file} ist unvollständig.`);
}
rmSync(output, { recursive: true, force: true });
cpSync(site, output, { recursive: true });

function compressPacks(folder, data, encodeDelta) {
  const path = resolve(output, folder);
  for (const pack of data.packs) {
    const rawPath = resolve(path, pack.file);
    const source = readFileSync(rawPath);
    let compressed = gzipSync(source);
    const delta = encodeDelta && gzipSync(encodeDelta(source));
    if (delta && delta.length < Math.min(source.length, compressed.length) * .98) {
      pack.delta = true;
      compressed = delta;
    }
    if (compressed.length >= source.length * .98) continue;
    pack.gzipBytes = compressed.length;
    writeFileSync(resolve(path, transportName(pack)), compressed);
    rmSync(rawPath);
  }
  writeFileSync(resolve(path, 'manifest.json'), `${JSON.stringify(data)}\n`);
}

compressPacks('index-data', manifest);
compressPacks('video-index-data', videos, encodeVideoDelta);
const bytes = readdirSync(output, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .reduce((total, entry) => total + statSync(resolve(entry.parentPath, entry.name)).size, 0);
if (!distributed && bytes > 1_000_000_000) {
  throw new Error('Der vollständige Suchindex überschreitet das 1-GB-Limit von GitHub Pages. Der gesicherte Import bleibt erhalten.');
}
const status = distributed ? 'Website und gepackter Index zum Veröffentlichen vorbereitet' : 'Statische Website in dist erstellt';
console.log(`${status} (${Math.ceil(bytes / 1024 ** 2)} MiB).`);
