import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { access, readFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { videoFrameHash, videoFrameSize } from '../site/video-format.mjs';
import { RetryableVideoError, requireVideoTools, sampleVideo } from '../tools/video-import.mjs';

function makeFrame(shift) {
  const rgba = Buffer.alloc(videoFrameSize ** 2 * 4);
  for (let y = 0; y < videoFrameSize; y++) {
    for (let x = 0; x < videoFrameSize; x++) {
      const shade = (x + shift < 12 ? 210 : (y < x ? 60 : 130)) + y;
      rgba.set([shade, shade, shade, 255], (y * videoFrameSize + x) * 4);
    }
  }
  return rgba;
}

function childProcess(chunks, { code = 0, signal = null, stderr = '' } = {}) {
  const child = new EventEmitter();
  child.stdout = Readable.from(chunks);
  child.stderr = Readable.from([stderr]);
  child.stdout.once('end', () => child.emit('close', code, signal));
  child.kill = () => child.emit('close', null, 'SIGTERM');
  return child;
}

test('video sampling caps probe and decoder work and removes aborted waiters', { timeout: 5000 }, async () => {
  const limit = Math.min(4, availableParallelism());
  const full = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  const abort = new AbortController();
  const stopped = new Error('Das wartende Video wurde abgebrochen.');
  let active = 0;
  let peak = 0;
  let probes = 0;
  const options = {
    async run() {
      probes++;
      active++;
      peak = Math.max(peak, active);
      if (active === limit) full.resolve();
      await unblock.promise;
      return { stdout: JSON.stringify({ streams: [{ duration: 1 }] }) };
    },
    start() {
      const child = childProcess([makeFrame(0)]);
      child.once('close', () => { active--; });
      return child;
    },
  };
  const sample = (deadline) => sampleVideo(new Response(Uint8Array.of(1)), 'mp4', { ...options, deadline });
  const tasks = Array.from({ length: limit }, () => sample());
  try {
    await full.promise;
    tasks.push(sample(), sample());
    const discarded = assert.rejects(sample(abort.signal), error => error === stopped);
    await nextTurn();
    abort.abort(stopped);
    await discarded;
    assert.equal(probes, limit);
  } finally {
    unblock.resolve();
    await Promise.all(tasks);
  }
  assert.equal(peak, limit);
  assert.equal(probes, limit + 2);
  assert.equal(active, 0);
});

test('streamed video sampling uses local FFmpeg input, a stable phase and no stored media', async () => {
  const blank = Buffer.alloc(videoFrameSize ** 2 * 4);
  const frames = [makeFrame(0), blank, makeFrame(2), makeFrame(6)];
  let temporaryFile;
  const run = async (tool, args) => {
    temporaryFile = args[args.indexOf('-i') + 1];
    assert.deepEqual(await readFile(temporaryFile), Buffer.of(1, 2, 3));
    assert.equal(args[args.indexOf('-protocol_whitelist') + 1], 'file,pipe');
    assert.equal(args[args.indexOf('-f') + 1], 'matroska');
    assert.equal(args[args.indexOf('-select_streams') + 1], 'V:0');
    assert.equal(tool, 'ffprobe');
    return { stdout: '{"streams":[{"index":0}],"format":{"duration":"2"}}' };
  };
  const start = (tool, args) => {
    assert.equal(tool, 'ffmpeg');
    assert.equal(args[args.indexOf('-map') + 1], '0:V:0');
    assert.match(args[args.indexOf('-vf') + 1], /^fps=2:start_time=0:round=near:eof_action=pass,scale=32:32:/);
    assert.ok(!args.includes('-frames:v'));
    const bytes = Buffer.concat(frames);
    return childProcess([bytes.subarray(0, 100), bytes.subarray(100, 145), bytes.subarray(145, 4200), bytes.subarray(4200)]);
  };
  const result = await sampleVideo(new Response(Uint8Array.of(1, 2, 3)), 'webm', { run, start });
  assert.equal(result.durationMs, 2000);
  assert.deepEqual([...result.hashes], frames.flatMap(frame => [...videoFrameHash(frame)]));
  assert.deepEqual([...result.hashes.slice(2, 4)], [0, 0]);
  await assert.rejects(access(dirname(temporaryFile)), { code: 'ENOENT' });
});

test('large-source metadata and timelines longer than ten minutes are retained through EOF', async () => {
  const response = new Response(Uint8Array.of(1), { headers: { 'content-length': String(70 * 1024 ** 2) } });
  const run = async () => ({ stdout: '{"streams":[{"index":0,"duration":"601"}]}' });
  const original = makeFrame(4);
  const late = makeFrame(9);
  function* frames() {
    for (let frame = 0; frame < 1202; frame++) yield frame === 1201 ? late : original;
  }
  const result = await sampleVideo(response, 'mp4', { run, start: () => childProcess(frames()) });
  assert.equal(result.durationMs, 601000);
  assert.equal(result.hashes.length, 1202 * 2);
  assert.deepEqual(result.hashes.slice(-2), videoFrameHash(late));
});

test('very short clips retain their sole sampled frame even if it is visually uninformative', async () => {
  const run = async () => ({ stdout: '{"streams":[{"index":0,"duration":"0.08"}]}' });
  const blank = Buffer.alloc(videoFrameSize ** 2 * 4);
  const video = await sampleVideo(new Response(Uint8Array.of(1)), 'mp4', { run, start: () => childProcess([blank]) });
  assert.equal(video.durationMs, 80);
  assert.deepEqual(video.hashes, Uint32Array.of(0, 0));
});

test('genuinely malformed or missing videos are skipped and network or decode interruptions are retryable', async () => {
  let temporaryFile;
  const run = async (_tool, args) => {
    temporaryFile = args.at(-1);
    throw Object.assign(new Error('Bad container data'), { code: 1 });
  };
  assert.equal(await sampleVideo(new Response(Uint8Array.of(1)), 'mp4', { run }), null);
  await assert.rejects(access(dirname(temporaryFile)), { code: 'ENOENT' });
  assert.equal(await sampleVideo(new Response(null, { status: 404 }), 'mp4'), null);
  await assert.rejects(sampleVideo(new Response(null, { status: 503 }), 'mp4'), RetryableVideoError);
  const prepare = async () => ({ stdout: '{"streams":[{"index":0}]}' });
  const stopped = { run: prepare, start: () => childProcess([makeFrame(4)], { code: null, signal: 'SIGTERM' }) };
  await assert.rejects(sampleVideo(new Response(Uint8Array.of(1)), 'mp4', stopped), RetryableVideoError);
  await assert.rejects(requireVideoTools(async () => { throw new Error('Not found'); }), /ffmpeg und ffprobe/);
});
