import { cpSync, lstatSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { isPr0Flags, publicFlags } from '../site/pr0-flags.mjs';
import { cropRowBytes, format, rowBytes } from '../site/fingerprint.mjs';
import { validateVideoCatalog } from '../site/video-format.mjs';
import { transportName, validGzipSize } from '../site/pack-transport.mjs';
import { encodeVideoDelta } from '../site/video-delta.mjs';

const project = fileURLToPath(new URL('..', import.meta.url));
const site = resolve(project, 'site');
const output = resolve(project, 'dist');
const args = process.argv.slice(2);
const catalogs = {
  images: { directory: 'index-data', validate: validateImageCatalog, size: pack => pack.count * (pack.rowBytes ?? rowBytes) },
  videos: { directory: 'video-index-data', validate: validateVideoCatalog, size: pack => pack.bytes, encodeDelta: encodeVideoDelta },
};
const packOnly = args.length === 2 && args[0] === '--packs-only' && Object.hasOwn(catalogs, args[1]) ? catalogs[args[1]] : null;
const prepared = args.length === 2 && args.includes('--distributed') && args.includes('--prepared');
const distributed = prepared || (args.length === 1 && args[0] === '--distributed');
if (args.length && !distributed && !packOnly) {
  throw new Error('Aufruf: node tools/build.mjs [--distributed [--prepared] | --packs-only images|videos]');
}

function assertOutput(target, parent) {
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (dirname(target) !== parent || (existing && !existing.isDirectory())) {
    throw new Error('Ungültiges Ausgabeverzeichnis.');
  }
}

function assertPublicTree(path) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Ungültiges Quellverzeichnis.');
  for (const entry of readdirSync(path, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink() || /\.(?:bildspur|sqlite(?:3)?|db)(?:$|[.-])/i.test(entry.name)) {
      throw new Error(`Datei ${entry.name} gehört nicht in das öffentliche Ausgabeverzeichnis.`);
    }
  }
}

function validateImageCatalog(manifest) {
  const shared = manifest?.audience === 'shared';
  if (manifest?.format !== format || (manifest.audience !== undefined && !shared) || !Array.isArray(manifest.packs) ||
      manifest.packs.some(pack => !/^p-[0-9a-f]{20}\.bin$/.test(pack?.file) || !Number.isInteger(pack.count) ||
        pack.count < 1 || pack.count > (pack.rowBytes === cropRowBytes ? 50000 : 250000) ||
        (shared ? !isPr0Flags(pack.flags) : (pack.flags ?? publicFlags) !== publicFlags) ||
        ((pack.rowBytes ?? rowBytes) !== rowBytes && (!shared || pack.rowBytes !== cropRowBytes))) ||
      new Set(manifest.packs.map(pack => pack.file)).size !== manifest.packs.length ||
      manifest.packs.reduce((sum, pack) => sum + pack.count, 0) !== manifest.count) {
    throw new Error('Das öffentliche Indexverzeichnis hat ein ungültiges Format.');
  }
  return manifest;
}

function readCatalog({ directory, validate, size, encodeDelta }) {
  const path = resolve(site, directory);
  const manifestPath = resolve(path, 'manifest.json');
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ||
      !lstatSync(manifestPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Das Manifest für ${directory} fehlt.`);
  }
  const manifest = validate(JSON.parse(readFileSync(manifestPath, 'utf8')));
  const files = new Set(['manifest.json']);
  for (const pack of manifest.packs) {
    const rawSize = size(pack);
    if (pack.remote !== undefined || !validGzipSize(pack, rawSize) || (!prepared && pack.gzipBytes !== undefined) ||
        (pack.delta !== undefined && (!encodeDelta || pack.delta !== true || pack.gzipBytes === undefined))) {
      throw new Error(`Ungültiger Transport für ${pack.file}.`);
    }
    const name = transportName(pack);
    const file = lstatSync(resolve(path, name), { throwIfNoEntry: false });
    if (!file?.isFile() || file.size !== (pack.gzipBytes ?? rawSize)) {
      throw new Error(`Indexpaket ${name} ist unvollständig.`);
    }
    files.add(name);
  }
  if (readdirSync(path).some(name => !files.has(name))) {
    throw new Error(`Indexordner ${directory} enthält eine unerwartete Datei.`);
  }
  return manifest;
}

function compressPacks(path, data, encodeDelta) {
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

assertOutput(output, resolve(project));
if (packOnly) {
  const source = resolve(site, packOnly.directory);
  const target = resolve(output, packOnly.directory);
  if (!lstatSync(site, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Ungültiges Quellverzeichnis.');
  assertPublicTree(source);
  const manifest = readCatalog(packOnly);
  assertOutput(target, output);
  rmSync(target, { recursive: true, force: true });
  cpSync(source, target, { recursive: true });
  compressPacks(target, manifest, packOnly.encodeDelta);
  console.log(`Indexpakete in dist/${packOnly.directory} vorbereitet.`);
} else {
  assertPublicTree(site);
  const imageManifest = readCatalog(catalogs.images);
  const videoManifest = readCatalog(catalogs.videos);
  if (videoManifest.count && imageManifest.audience !== 'shared') throw new Error('Der Videoindex benötigt einen gemeinsamen Index.');
  rmSync(output, { recursive: true, force: true });
  cpSync(site, output, { recursive: true });
  if (!prepared) {
    compressPacks(resolve(output, catalogs.images.directory), imageManifest);
    compressPacks(resolve(output, catalogs.videos.directory), videoManifest, encodeVideoDelta);
  }
  const bytes = readdirSync(output, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .reduce((total, entry) => total + statSync(resolve(entry.parentPath, entry.name)).size, 0);
  if (!distributed && bytes > 1_000_000_000) {
    throw new Error('Der vollständige Suchindex überschreitet das 1-GB-Limit von GitHub Pages. Der gesicherte Import bleibt erhalten.');
  }
  const status = distributed ? 'Website und gepackter Index zum Veröffentlichen vorbereitet' : 'Statische Website in dist erstellt';
  console.log(`${status} (${Math.ceil(bytes / 1024 ** 2)} MiB).`);
}
