import { execFile, spawn } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { sampleMs, videoFrameHash, videoFrameSize } from '../site/video-format.mjs';

const runExecutable = promisify(execFile);
const frameBytes = videoFrameSize ** 2 * 4;
const frameRate = 1000 / sampleMs;
const resourceError = /out of memory|allocat(?:e|ion)|temporarily unavailable|no space left|input\/output error|permission denied/i;
const decodeConcurrency = Math.min(4, availableParallelism());
const decodeQueue = [];
let activeDecodes = 0;

function releaseDecodeSlot() {
  const next = decodeQueue.shift();
  if (!next) {
    activeDecodes--;
    return;
  }
  next.listener?.[Symbol.dispose]();
  next.resolve(releaseDecodeSlot);
}

function reserveDecodeSlot(signal) {
  signal?.throwIfAborted();
  if (activeDecodes < decodeConcurrency) {
    activeDecodes++;
    return Promise.resolve(releaseDecodeSlot);
  }
  return new Promise((resolve, reject) => {
    const waiting = { resolve };
    waiting.listener = signal && addAbortListener(signal, () => {
      const position = decodeQueue.indexOf(waiting);
      if (position !== -1) decodeQueue.splice(position, 1);
      reject(signal.reason);
    });
    decodeQueue.push(waiting);
  });
}

export class RetryableVideoError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'RetryableVideoError';
    this.retryable = true;
  }
}

export async function requireVideoTools(run = runExecutable) {
  try {
    await Promise.all(['ffmpeg', 'ffprobe'].map(tool => run(tool, ['-version'], { timeout: 5000, maxBuffer: 65536 })));
  } catch (error) {
    throw new Error('Der gemeinsame Videoimport benötigt ffmpeg und ffprobe im PATH.', { cause: error });
  }
}

async function probeVideo(path, inputOptions, run, deadline) {
  let result;
  try {
    result = await run('ffprobe', ['-v', 'error', ...inputOptions, '-select_streams', 'V:0',
      '-show_entries', 'stream=index,duration:format=duration', '-of', 'json', '-i', path],
    { signal: deadline, maxBuffer: 16384, encoding: 'utf8' });
  } catch (error) {
    deadline?.throwIfAborted();
    if (Number.isInteger(error.code) && error.code > 0 && error.code < 256 && !error.signal && !resourceError.test(error.stderr ?? '')) {
      return null;
    }
    throw new RetryableVideoError('FFprobe konnte die Datei nicht prüfen. Versuch wird wiederholt.', { cause: error });
  }
  const info = JSON.parse(result.stdout);
  const stream = info.streams?.[0];
  if (!stream) return null;
  for (const duration of [stream.duration, info.format?.duration]) {
    const durationMs = Math.round(Number(duration) * 1000);
    if (Number.isSafeInteger(durationMs) && durationMs > 0) return { durationMs };
  }
  return { durationMs: 0 };
}

async function decodeVideo(path, inputOptions, start, deadline) {
  const args = ['-v', 'error', '-nostdin', ...inputOptions, '-threads', '1', '-i', path,
    '-map', '0:V:0', '-an', '-sn', '-dn', '-filter_threads', '1',
    '-vf', `fps=${frameRate}:start_time=0:round=near:eof_action=pass,scale=${videoFrameSize}:${videoFrameSize}:flags=area,format=rgba`,
    '-pix_fmt', 'rgba', '-threads', '1', '-f', 'rawvideo', 'pipe:1'];
  const child = start('ffmpeg', args, { signal: deadline, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let processError;
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  child.once('error', error => { processError = error; });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));

  const frame = Buffer.allocUnsafe(frameBytes);
  let filled = 0;
  let words = 0;
  let hashes = new Uint32Array(512);
  function collect(pixels) {
    if (words === hashes.length) {
      const larger = new Uint32Array(hashes.length * 2);
      larger.set(hashes);
      hashes = larger;
    }
    hashes.set(videoFrameHash(pixels), words);
    words += 2;
  }

  try {
    for await (const chunk of child.stdout) {
      let offset = 0;
      if (filled) {
        const bytes = Math.min(frameBytes - filled, chunk.length);
        frame.set(chunk.subarray(0, bytes), filled);
        filled += bytes;
        if (filled < frameBytes) continue;
        collect(frame);
        offset = bytes;
        filled = 0;
      }
      for (; offset + frameBytes <= chunk.length; offset += frameBytes) {
        collect(chunk.subarray(offset, offset + frameBytes));
      }
      filled = chunk.length - offset;
      if (filled) frame.set(chunk.subarray(offset));
    }
  } catch (error) {
    child.kill();
    await closed;
    deadline?.throwIfAborted();
    throw new RetryableVideoError('Der FFmpeg-Datenstrom wurde unterbrochen. Versuch wird wiederholt.', { cause: error });
  }

  const { code, signal } = await closed;
  deadline?.throwIfAborted();
  if (processError || signal || code === null || code < 0 || code > 255 || resourceError.test(stderr)) {
    throw new RetryableVideoError('FFmpeg wurde unterbrochen. Versuch wird wiederholt.', { cause: processError });
  }
  if (code !== 0 || filled || words === 0) return null;
  return hashes.slice(0, words);
}

export async function sampleVideo(response, extension, { deadline, run = runExecutable, start = spawn } = {}) {
  deadline?.throwIfAborted();
  if (response.status === 404 || response.status === 410) return null;
  if (!response.ok) throw new RetryableVideoError(`Videoquelle meldet HTTP ${response.status}. Versuch wird wiederholt.`);
  if (!response.body || !['mp4', 'webm'].includes(extension)) return null;

  let directory;
  let path;
  try {
    directory = await mkdtemp(join(tmpdir(), 'bildspur-video-'));
    path = join(directory, `input.${extension}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal: deadline });
    const inputOptions = ['-protocol_whitelist', 'file,pipe', '-f', extension === 'mp4' ? 'mov' : 'matroska'];
    if (extension === 'mp4') inputOptions.push('-enable_drefs', '0');
    const release = await reserveDecodeSlot(deadline);
    try {
      deadline?.throwIfAborted();
      const video = await probeVideo(path, inputOptions, run, deadline);
      if (!video) return null;
      const hashes = await decodeVideo(path, inputOptions, start, deadline);
      return hashes ? { durationMs: video.durationMs || hashes.length / 2 * sampleMs, hashes } : null;
    } finally { release(); }
  } catch (error) {
    deadline?.throwIfAborted();
    if (error instanceof RetryableVideoError) throw error;
    throw new RetryableVideoError('Der Videoimport ist vorübergehend fehlgeschlagen.', { cause: error });
  } finally {
    if (path) {
      try { await unlink(path); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (directory) await rmdir(directory);
  }
}
