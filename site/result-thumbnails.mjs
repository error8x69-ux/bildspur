import { pagesRepository, rawOrigin } from './pack-transport.mjs';
import { previewBucket, previewId, thumbOrigin, validPreviewPath } from './preview-paths.mjs';
import { isPr0Flags, publicFlags } from './pr0-flags.mjs';

const repository = pagesRepository(import.meta.url);
const cache = new Map();

async function previewPage(url) {
  const response = await fetch(url, { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(8000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('Vorschaudaten fehlen.');
  return response.json();
}

function previewsForBucket(bucket) {
  if (cache.has(bucket)) return cache.get(bucket);
  const path = 'result-previews/' + bucket + '.json';
  const local = new URL(path, import.meta.url);
  const request = (async () => {
    if (repository) {
      const remote = new URL(repository + '/refs/heads/bildspur-data-catalog/' + path, rawOrigin + '/');
      const published = await previewPage(remote).catch(() => null);
      if (published) return published;
    }
    return previewPage(local);
  })().catch(() => { cache.delete(bucket); });
  cache.set(bucket, request);
  if (cache.size > 16) cache.delete(cache.keys().next().value);
  return request;
}

export async function resultThumbnail(id, signal) {
  if (!previewId(id) || signal.aborted) return;
  const records = await previewsForBucket(previewBucket(id));
  const path = records?.[id];
  if (!signal.aborted && validPreviewPath(path)) return new URL(path, thumbOrigin).href;
}

export function watchResultThumbnails(targets, display) {
  const controller = new AbortController();
  async function load(target) {
    const { id, flags, local } = targets.get(target);
    let thumbnail = flags === publicFlags ? await resultThumbnail(id, controller.signal) : undefined;
    if (!thumbnail && local && previewId(id) && isPr0Flags(flags)) {
      const url = new URL('./api/preview', import.meta.url);
      url.search = new URLSearchParams({ id, flags });
      thumbnail = url.href;
    }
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
