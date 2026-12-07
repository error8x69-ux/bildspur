import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { availableParallelism } from 'node:os';
import { compareMatches as compareImageMatches } from '../site/fingerprint.mjs';
import { compareMatches as compareVideoMatches } from '../site/video-match.mjs';
import { createSearchEngine } from './search-engine.mjs';

const maxBody = 256 * 1024;
const validId = id => Number.isInteger(id) && id >= 0 && id <= 0xffffffff;
const hashWords = (value, length) => Array.isArray(value) && value.length === length && value.every(validId);
const bounded = (value, max) => Number.isInteger(value) && value >= 0 && value <= max;

function parseSearch(value) {
  const { medium, files, excluded = 0 } = value ?? {};
  const prefix = medium === 'image' ? /^p-[0-9a-f]{20}\.bin$/ : /^v-[0-9a-f]{20}\.bin$/;
  if (!['image', 'video'].includes(medium) || !validId(excluded) || !Array.isArray(files) || files.length > 4096 ||
      !files.every(file => typeof file === 'string' && prefix.test(file))) throw new Error('Ungültige Suchanfrage.');
  if (medium === 'video') {
    const { hashes, durationMs } = value.query ?? {};
    if (!Array.isArray(hashes) || hashes.length < 8 || hashes.length > 480 || hashes.length % 2 || !hashes.every(validId) ||
        !bounded(durationMs, 120000) || !durationMs) throw new Error('Ungültige Videofingerabdrücke.');
    return { medium, files, excluded, query: { hashes: Uint32Array.from(hashes), durationMs } };
  }
  if (!Array.isArray(value.queries) || !value.queries.length || value.queries.length > 256) throw new Error('Ungültige Bildfingerabdrücke.');
  const queries = value.queries.map(key => {
    const { hash, mirrored, indexedCrop, cropAlignment, transform, penalty, maxEach, maxSum, verification } = key ?? {};
    if (!hashWords(hash, 4) || [mirrored, indexedCrop, cropAlignment].some(flag => flag !== undefined && typeof flag !== 'boolean') ||
        (transform !== undefined && (typeof transform !== 'string' || transform.length > 80)) ||
        [penalty, maxEach, maxSum].some(number => number !== undefined && !bounded(number, 128)) ||
        (verification !== undefined && (!Array.isArray(verification) || verification.length !== 5 ||
          !verification.every(item => hashWords(item, 4))))) throw new Error('Ungültige Bildvariante.');
    return { hash, mirrored, indexedCrop, cropAlignment, transform, penalty, maxEach, maxSum, verification };
  });
  return { medium, files, excluded, queries };
}

async function readSearch(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBody) break;
    chunks.push(chunk);
  }
  if (bytes > maxBody) throw new Error('Suchanfrage zu groß.');
  return parseSearch(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

function localRequest(request) {
  const host = request.headers.host;
  return typeof host === 'string' && /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) &&
    (!request.headers.origin || request.headers.origin === `http://${host}`);
}

export function createSearchService(root, parts = Math.max(1, Math.min(4, availableParallelism() - 1))) {
  const workers = new Array(parts);
  let active;
  let sequence = 0;

  function write(message, final = false) {
    const { response } = active;
    if (!response.destroyed && (response.writableLength < 64 * 1024 || final)) response.write(`${JSON.stringify(message)}\n`);
  }

  function combinedResults(job) {
    const compare = job.medium === 'image' ? compareImageMatches : compareVideoMatches;
    const sorted = job.updates.flatMap(update => update?.results ?? []).sort(compare);
    const seen = new Set();
    const results = [];
    for (const result of sorted) {
      if (seen.has(result.id)) continue;
      seen.add(result.id);
      results.push(result);
      if (results.length === 36) break;
    }
    return results;
  }

  function completePart(part, message) {
    const job = active;
    if (!job.remaining.delete(part)) return;
    if (message?.type !== 'done') job.failed = true;
    else job.updates[part] = message;
    if (job.remaining.size) return;
    const scanned = job.updates.reduce((sum, update) => sum + (update?.scanned ?? 0), 0);
    const skipped = job.updates.reduce((sum, update) => sum + (update?.skipped ?? 0), 0);
    write(job.failed || !scanned ? { type: 'fallback' } :
      { type: 'done', scanned, skipped, missing: skipped > 0, results: combinedResults(job) }, true);
    job.response.end();
    active = undefined;
  }

  function getWorker(part) {
    if (workers[part]) return workers[part];
    const current = new Worker(new URL(import.meta.url), { workerData: { root, part, parts } });
    current.on('error', () => { /* The exit handler releases the request. */ });
    current.on('exit', () => {
      workers[part] = undefined;
      if (active) completePart(part);
    });
    current.on('message', ({ id, message, finished }) => {
      if (active?.id !== id) return;
      if (finished) completePart(part, message);
      else if (message?.type === 'progress') {
        active.updates[part] = message;
        const processed = active.updates.reduce((sum, update) => sum +
          (update?.processed ?? ((update?.scanned ?? 0) + (update?.skipped ?? 0))), 0);
        write({ type: 'progress', processed, results: combinedResults(active) });
      }
    });
    workers[part] = current;
    return current;
  }

  return {
    async handle(request, response) {
      if (request.method !== 'POST' || !localRequest(request) || request.headers['content-type'] !== 'application/json') {
        response.writeHead(403).end();
        return;
      }
      if (active) { response.writeHead(503).end(); return; }
      let payload;
      try { payload = await readSearch(request); }
      catch { response.writeHead(400, { Connection: 'close' }).end(); return; }
      if (active) { response.writeHead(503).end(); return; }
      if (response.destroyed) return;
      const current = Array.from({ length: parts }, (_, part) => getWorker(part));
      const id = ++sequence;
      active = { id, response, medium: payload.medium, updates: new Array(parts), remaining: new Set(current.keys()) };
      response.on('close', () => {
        if (!response.writableFinished && active?.id === id) {
          for (const part of active.remaining) current[part].postMessage({ cancel: id });
        }
      });
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      response.flushHeaders();
      for (const worker of current) worker.postMessage({ id, payload });
    },
    close() { return Promise.all(workers.filter(Boolean).map(worker => worker.terminate())); },
  };
}

if (!isMainThread) {
  const { root, part, parts } = workerData;
  const search = createSearchEngine(root, { part, parts });
  let running;
  parentPort.on('message', async ({ id, payload, cancel }) => {
    if (cancel !== undefined) {
      if (running?.id === cancel) running.controller.abort();
      return;
    }
    const controller = new AbortController();
    running = { id, controller };
    let last;
    try {
      for (const key of payload.queries ?? []) {
        if (key.verification) key.verifyCrop = () => key.verification;
      }
      await search(payload, message => {
        if (message.type === 'progress') parentPort.postMessage({ id, message });
        else last = message;
      }, controller.signal);
    } catch { last = { type: 'fallback' }; }
    finally {
      running = undefined;
      parentPort.postMessage({ id, message: controller.signal.aborted ? undefined : last, finished: true });
    }
  });
}
