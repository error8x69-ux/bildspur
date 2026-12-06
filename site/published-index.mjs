import { isSharedCatalog, loadManifest, validateImageCatalog } from './catalog.mjs';
import { pagesRepository, rawOrigin } from './pack-transport.mjs';
import { loadVideoCatalog, validateVideoCatalog } from './video-format.mjs';

export const publishedIndexFormat = 'bildspur-published-index-1';

async function loadPublishedIndex(url, imageRoot, videoRoot, request) {
  const response = await request(url, {
    cache: 'no-cache', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) return null;
  const index = await response.json();
  if (index?.format !== publishedIndexFormat) return null;
  const images = validateImageCatalog(index.images, imageRoot);
  const videos = validateVideoCatalog(index.videos, videoRoot);
  if ((videos.count && !isSharedCatalog(images)) || images.packs.some(pack => !pack.remote) || videos.packs.some(pack => !pack.remote)) {
    return null;
  }
  return { images, videos };
}

export function createIndexSource({ moduleUrl = import.meta.url, request = fetch } = {}) {
  const site = new URL('.', moduleUrl);
  const imageRoot = new URL('index-data/', site);
  const videoRoot = new URL('video-index-data/', site);
  const repository = pagesRepository(site);
  const url = repository && new URL(`${repository}/refs/heads/bildspur-data-catalog/catalog.json`, `${rawOrigin}/`);
  let published;
  function snapshot() {
    if (url) published ??= loadPublishedIndex(url, imageRoot, videoRoot, request).catch(() => null);
    return published;
  }
  return {
    async images() {
      return (await snapshot())?.images ?? loadManifest({ request, indexRoot: imageRoot });
    },
    async videos() {
      return (await snapshot())?.videos ?? loadVideoCatalog({ request, indexRoot: videoRoot });
    },
  };
}
