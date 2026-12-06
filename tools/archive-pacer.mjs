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
  if (!Number.isFinite(intervalMs) || intervalMs < 0) throw new RangeError('Ungültiger Anfrageabstand.');
  let nextStart = -Infinity;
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
        const remaining = nextStart - clock();
        if (remaining <= 0) break;
        await sleep(Math.ceil(remaining), signal);
      }

      stopListening();
      nextStart = clock() + intervalMs;
      // Only request starts are serialized. The next slot does not wait for this response.
      Promise.resolve(start()).then(response => {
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
