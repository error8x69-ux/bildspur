import { format, rowBytes } from './fingerprint.mjs';
import { isPr0Flags } from './pr0-flags.mjs';

const encoder = new TextEncoder();
const signature = encoder.encode('BILDSPUR-MIX-01\n');
const prefixBytes = signature.length + 4;
const maxManifestBytes = 1024 * 1024;
const maxPacks = 4096;
const packName = /^p-[0-9a-f]{20}\.bin$/;

function validateManifest(manifest) {
  const packs = manifest?.packs;
  if (manifest?.format !== format || !Array.isArray(packs) || packs.length === 0 || packs.length > maxPacks ||
      !packs.every(pack => packName.test(pack?.file) && isPr0Flags(pack.flags) &&
        Number.isInteger(pack.count) && pack.count >= 1 && pack.count <= 250000) ||
      new Set(packs.map(pack => pack.file)).size !== packs.length ||
      packs.reduce((sum, pack) => sum + pack.count, 0) !== manifest.count) {
    throw new Error('Das Verzeichnis des persönlichen Index ist ungültig.');
  }
}

export function encodePersonalHeader(manifest) {
  validateManifest(manifest);
  const body = encoder.encode(JSON.stringify(manifest));
  if (body.length > maxManifestBytes) throw new Error('Das Verzeichnis des persönlichen Index ist zu groß.');
  const header = new Uint8Array(prefixBytes + body.length);
  header.set(signature);
  new DataView(header.buffer).setUint32(signature.length, body.length, true);
  header.set(body, prefixBytes);
  return header;
}

export async function readPersonalIndex(file) {
  if (file.size < prefixBytes) throw new Error('Die Datei ist kein persönlicher Bildspur-Index.');
  const head = await file.slice(0, prefixBytes).arrayBuffer();
  const bytes = new Uint8Array(head);
  if (!signature.every((byte, index) => bytes[index] === byte)) {
    throw new Error('Die Datei ist kein persönlicher Bildspur-Index.');
  }
  const length = new DataView(head).getUint32(signature.length, true);
  if (!length || length > maxManifestBytes || prefixBytes + length > file.size) {
    throw new Error('Das Verzeichnis des persönlichen Index ist unvollständig.');
  }
  let manifest;
  let offset = prefixBytes + length;
  try {
    const body = await file.slice(prefixBytes, offset).arrayBuffer();
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw new Error('Das Verzeichnis des persönlichen Index ist ungültig.');
  }
  validateManifest(manifest);
  if (offset + manifest.count * rowBytes !== file.size) throw new Error('Der persönliche Index ist unvollständig oder beschädigt.');
  const packs = manifest.packs.map(pack => {
    const end = offset + pack.count * rowBytes;
    const blob = file.slice(offset, end);
    offset = end;
    return { ...pack, blob };
  });
  return { ...manifest, packs };
}
