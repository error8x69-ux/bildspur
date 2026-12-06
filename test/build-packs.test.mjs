import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { format, rowBytes } from '../site/fingerprint.mjs';
import { transportName } from '../site/pack-transport.mjs';
import { encodeVideoPack, sampleMs, videoFormat } from '../site/video-format.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 20);
const sourceSite = fileURLToPath(new URL('../site', import.meta.url));

test('media packs build independently and assemble without changing their transport', t => {
  const tmp = resolve(tmpdir());
  const project = mkdtempSync(join(tmp, 'bildspur-build-packs-'));
  t.after(() => {
    if (dirname(resolve(project)) === tmp) rmSync(project, { recursive: true, force: true });
  });
  const site = join(project, 'site');
  const dist = join(project, 'dist');
  const images = 'index-data';
  const videos = 'video-index-data';
  const buildScript = join(project, 'tools', 'build.mjs');
  mkdirSync(dirname(buildScript));
  mkdirSync(join(site, images), { recursive: true });
  mkdirSync(join(site, videos));
  cpSync(fileURLToPath(new URL('../tools/build.mjs', import.meta.url)), buildScript);
  cpSync(fileURLToPath(new URL('../tools/compress-index-pack.mjs', import.meta.url)), join(dirname(buildScript), 'compress-index-pack.mjs'));
  for (const file of readdirSync(sourceSite)) {
    if (file.endsWith('.mjs')) cpSync(join(sourceSite, file), join(site, file));
  }
  writeFileSync(join(site, 'index.html'), '<title>Bildspur</title>');

  function writeManifest(directory, data) {
    writeFileSync(join(site, directory, 'manifest.json'), JSON.stringify(data));
  }
  function build(...args) {
    return spawnSync(process.execPath, [buildScript, ...args], { encoding: 'utf8', windowsHide: true });
  }
  function stage(...args) {
    const result = build(...args);
    assert.equal(result.status, 0, result.stderr);
  }

  const image = new Uint8Array(60 * rowBytes);
  const imageFile = `p-${digest(image)}.bin`;
  const frames = 800;
  const hashes = new Uint32Array(2 * frames);
  for (let frame = 1; frame < frames; frame++) {
    hashes[2 * frame] = hashes[2 * (frame - 1)] ^ (1 << (frame % 23));
    hashes[2 * frame + 1] = hashes[2 * (frame - 1) + 1] ^ (1 << (frame % 29));
  }
  const clip = encodeVideoPack([{ id: 1, durationMs: frames * sampleMs, hashes }]);
  const videoFile = `v-${digest(clip)}.bin`;

  writeManifest(videos, { format: videoFormat, sampleMs, count: 1, packs: [{ file: videoFile, count: 1, flags: 4, bytes: clip.byteLength }] });
  writeFileSync(join(site, videos, videoFile), clip);
  const largeImages = [37, 85].map(value => new Uint8Array(100_000 * rowBytes).fill(value));
  const largePacks = largeImages.map(bytes => ({ file: `p-${digest(bytes)}.bin`, count: 100_000, flags: 1 }));
  writeManifest(images, { format, audience: 'shared', count: 200_000, packs: largePacks });
  for (const [index, pack] of largePacks.entries()) writeFileSync(join(site, images, pack.file), largeImages[index]);
  const parallel = build('--distributed');
  assert.equal(parallel.status, 0, parallel.stderr);
  if (availableParallelism() > 1) assert.match(parallel.stdout, /Komprimierungsworkern/);
  const packedImages = JSON.parse(readFileSync(join(dist, images, 'manifest.json'))).packs;
  assert.deepEqual(packedImages.map(pack => pack.file), largePacks.map(pack => pack.file));
  for (const [index, pack] of packedImages.entries()) {
    assert.deepEqual(readFileSync(join(dist, images, transportName(pack))), gzipSync(largeImages[index]));
    rmSync(join(site, images, pack.file));
  }
  rmSync(join(dist, images), { recursive: true, force: true });
  rmSync(join(dist, 'index.html'));

  writeManifest(images, { format, count: 0, packs: [] });
  stage('--packs-only', 'videos');
  assert.equal(existsSync(join(dist, images)), false);
  assert.equal(existsSync(join(dist, 'index.html')), false);

  writeFileSync(join(site, videos, 'manifest.json'), '{');
  writeManifest(images, { format, audience: 'shared', count: 60, packs: [{ file: imageFile, count: 60, flags: 1 }] });
  writeFileSync(join(site, images, imageFile), image);
  stage('--packs-only', 'images');

  const transports = [[images, imageFile], [videos, videoFile]].map(([directory, rawFile]) => {
    const staged = join(dist, directory);
    const manifestBytes = readFileSync(join(staged, 'manifest.json'));
    const { packs: [pack] } = JSON.parse(manifestBytes);
    assert.ok(pack.gzipBytes > 0);
    if (directory === videos) assert.equal(pack.delta, true);
    const name = transportName(pack);
    const payload = readFileSync(join(staged, name));
    assert.equal(payload.length, pack.gzipBytes);
    rmSync(join(site, directory, rawFile));
    cpSync(staged, join(site, directory), { recursive: true });
    return { directory, name, payload, manifestBytes };
  });

  stage('--distributed', '--prepared');
  assert.ok(existsSync(join(dist, 'index.html')));
  for (const { directory, name, payload, manifestBytes } of transports) {
    assert.deepEqual(readFileSync(join(dist, directory, name)), payload);
    assert.deepEqual(readFileSync(join(dist, directory, 'manifest.json')), manifestBytes);
  }

  const [{ directory, name, payload }] = transports;
  writeFileSync(join(site, directory, name), payload.subarray(1));
  const invalid = build('--distributed', '--prepared');
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Indexpaket .* ist unvollständig/);
  assert.deepEqual(readFileSync(join(dist, directory, name)), payload);
});
