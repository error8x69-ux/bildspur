import { publicFlags } from './pr0-flags.mjs';

const origin = 'https://thumb.pr0.app/';
const thumbnailPath = /^\d{4}\/\d{2}\/\d{2}\/[a-z\d_-]+(?:\.[a-z\d_-]+)*\.(?:jpe?g|png|webp|avif|gif)$/i;
const cache = new Map();
let queue = Promise.resolve();
let nextStart = 0;
let pausedUntil = 0;

function delay(milliseconds, signal) {
  if (milliseconds <= 0) return;
  return new Promise(resolve => {
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener('abort', finish, { once: true });
  });
}

function retryTime(header, now) {
  if (!header) return now + 60_000;
  const until = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
  return Number.isFinite(until) ? Math.max(now + 1000, until) : now + 60_000;
}

export function resultThumbnail(id, signal) {
  if (!Number.isInteger(id) || id < 1 || id > 0xffffffff) return Promise.resolve();
  const request = queue.then(async () => {
    if (signal.aborted) return;
    if (cache.has(id)) return cache.get(id);
    if (Date.now() < pausedUntil) return;
    await delay(nextStart - Date.now(), signal);
    if (signal.aborted) return;
    nextStart = Date.now() + 500;
    try {
      const url = new URL('https://pr0.app/api/items/get');
      url.search = new URLSearchParams({ flags: publicFlags, id });
      const response = await fetch(url, { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        signal: AbortSignal.any([signal, AbortSignal.timeout(6500)]) });
      if (response.status === 429) pausedUntil = retryTime(response.headers.get('retry-after'), Date.now());
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return;
      }
      const data = await response.json();
      const item = Array.isArray(data?.items) && data.items.find(item => item?.id === id && item.flags === publicFlags);
      const thumbnail = typeof item?.thumb === 'string' && thumbnailPath.test(item.thumb) ? new URL(item.thumb, origin).href : undefined;
      cache.set(id, thumbnail);
      if (cache.size > 256) cache.delete(cache.keys().next().value);
      return thumbnail;
    } catch (error) {
      if (!signal.aborted && error instanceof TypeError) pausedUntil = Date.now() + 30_000;
    }
  });
  queue = request.catch(() => {});
  return request;
}

export function watchResultThumbnails(targets, display) {
  const controller = new AbortController();
  async function load(target) {
    const thumbnail = await resultThumbnail(targets.get(target), controller.signal);
    if (!controller.signal.aborted) display(target, thumbnail);
  }
  let observer;
  if (globalThis.IntersectionObserver) {
    observer = new IntersectionObserver(entries => {
      for (const { isIntersecting, target } of entries) {
        if (!isIntersecting) continue;
        observer.unobserve(target);
        void load(target);
      }
    }, { rootMargin: '120px' });
    for (const target of targets.keys()) observer.observe(target);
  } else {
    for (const target of targets.keys()) void load(target);
  }
  return () => {
    observer?.disconnect();
    controller.abort();
  };
}
