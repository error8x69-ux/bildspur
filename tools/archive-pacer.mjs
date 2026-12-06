import { addAbortListener } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';

const archiveDispatchers = new WeakMap();

export class ArchivePausedError extends Error {
  constructor(resumeAt) {
    super('Der Archivimport ist vorübergehend pausiert.');
    this.name = 'ArchivePausedError';
    this.resumeAt = resumeAt;
  }
}

export function atArchiveDispatch(request, signal, start) {
  const dispatch = archiveDispatchers.get(request);
  return dispatch ? dispatch(signal, start) : start(request);
}

export function createArchiveFetch({
  request = fetch, getResumeAt, onRateLimit, intervalMs = 250, now = Date.now,
  clock = () => performance.now(), sleep = (ms, signal) => wait(ms, undefined, { signal }),
}) {
  const getInterval = typeof intervalMs === 'function' ? intervalMs : () => intervalMs;
  function interval() {
    const ms = getInterval();
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError('Ungültiger Anfrageabstand.');
    return ms;
  }
  interval();
  let lastStart = -Infinity;
  let tail = Promise.resolve();

  const enqueue = (signal, start) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const listening = signal && addAbortListener(signal, () => reject(signal.reason));
    const stopListening = () => listening?.[Symbol.dispose]();

    tail = tail.then(async () => {
      for (;;) {
        signal?.throwIfAborted();
        const resumeAt = getResumeAt();
        if (resumeAt > now()) throw new ArchivePausedError(resumeAt);
        const remaining = lastStart + interval() - clock();
        if (remaining <= 0) break;
        await sleep(Math.ceil(remaining), signal);
      }

      stopListening();
      let dispatched;
      try { dispatched = start(); }
      finally { lastStart = clock(); }
      // Measure from after synchronous network setup without waiting for the response.
      Promise.resolve(dispatched).then(response => {
        if (response.status === 429) onRateLimit(response.headers.get('retry-after'));
        return response;
      }).then(resolve, reject);
    }).catch(error => {
      stopListening();
      reject(error);
    });
  });

  const paced = (input, options) => enqueue(
    options?.signal === undefined ? input?.signal : options.signal,
    () => request(input, options),
  );
  archiveDispatchers.set(paced, (signal, start) => enqueue(signal, () => start(request)));
  return paced;
}
