import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { gzipSync } from 'node:zlib';
import { transportName } from '../site/pack-transport.mjs';
import { encodeVideoDelta } from '../site/video-delta.mjs';

export function compressIndexPack({ index, path, pack, video }) {
  const rawPath = resolve(path, pack.file);
  const source = readFileSync(rawPath);
  let compressed = gzipSync(source);
  const delta = video && gzipSync(encodeVideoDelta(source));
  const useDelta = Boolean(delta && delta.length < Math.min(source.length, compressed.length) * .98);
  if (useDelta) compressed = delta;
  if (compressed.length >= source.length * .98) return { index, transport: {} };

  const transport = { ...(useDelta ? { delta: true } : {}), gzipBytes: compressed.length };
  writeFileSync(resolve(path, transportName({ ...pack, ...transport })), compressed);
  rmSync(rawPath);
  return { index, transport };
}

if (parentPort && Array.isArray(workerData)) parentPort.postMessage(workerData.map(compressIndexPack));
