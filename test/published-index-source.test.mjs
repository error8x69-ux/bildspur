import assert from 'node:assert/strict';
import { test } from 'node:test';
import { format } from '../site/fingerprint.mjs';
import { pagesRepository } from '../site/pack-transport.mjs';
import { createIndexSource, publishedIndexFormat } from '../site/published-index.mjs';
import { sampleMs, videoFormat } from '../site/video-format.mjs';

const repository = 'owner/bildspur';
const site = 'https://owner.github.io/bildspur/';
const moduleUrl = new URL('published-index.mjs', site);
const imageManifestUrl = new URL('index-data/manifest.json', site).href;
const videoManifestUrl = new URL('video-index-data/manifest.json', site).href;
const catalogUrl = `https://raw.githubusercontent.com/${repository}/refs/heads/bildspur-data-catalog/catalog.json`;
const revision = 'a'.repeat(40);
const remote = { repository, revision };
const image = { format, audience: 'shared', count: 1, packs: [{ file: `p-${'0'.repeat(20)}.bin`, flags: 1, count: 1 }] };
const video = { format: videoFormat, sampleMs, count: 1, packs: [{ file: `v-${'0'.repeat(20)}.bin`, flags: 3, count: 1, bytes: 20 }] };
const withRemote = (manifest, remote) => ({ ...manifest, packs: manifest.packs.map(pack => ({ ...pack, remote })) });
const catalog = {
  format: publishedIndexFormat,
  images: withRemote(image, remote),
  videos: withRemote(video, remote),
  storage: { format: 'bildspur-raw-index-1', repository, mounts: { 'bildspur-data-image-0': revision, 'bildspur-data-video-0': revision } },
};

test('one hosted request provides both fully validated manifests for the page', async () => {
  let requests = 0;
  const source = createIndexSource({ moduleUrl, request: async (url, options) => {
    requests++;
    assert.equal(url.href, catalogUrl);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.cache, 'no-cache');
    assert.ok(options.signal instanceof AbortSignal);
    return Response.json(catalog);
  } });
  const [images, videos] = await Promise.all([source.images(), source.videos()]);
  assert.deepEqual(images, catalog.images);
  assert.deepEqual(videos, catalog.videos);
  assert.deepEqual(await source.videos(), videos);
  assert.equal(requests, 1);
});

const unavailable = () => new Response(null, { status: 404 });
const wrongRepo = () => Response.json({ ...catalog, videos: withRemote(video, { ...remote, repository: 'owner/other' }) });
const mutableRef = () => Response.json({ ...catalog, images: withRemote(image, { ...remote, revision: 'main' }) });
const missingRef = () => Response.json({ ...catalog, videos: video });

test('an absent or invalid hosted publication falls back for both media', async () => {
  for (const rawResponse of [unavailable, wrongRepo, mutableRef, missingRef]) {
    const calls = [];
    const source = createIndexSource({ moduleUrl, request: async url => {
      calls.push(url.href);
      if (url.href === catalogUrl) return rawResponse();
      if (url.href === imageManifestUrl) return Response.json(image);
      if (url.href === videoManifestUrl) return Response.json(video);
      throw new Error(`Unexpected request: ${url}`);
    } });
    assert.deepEqual(await Promise.all([source.images(), source.videos()]), [image, video]);
    assert.deepEqual(calls, [catalogUrl, imageManifestUrl, videoManifestUrl]);
  }
});

test('only canonical HTTPS GitHub Pages paths select a hosted index', async () => {
  assert.equal(pagesRepository('https://owner.github.io/'), 'owner/owner.github.io');
  assert.equal(pagesRepository('https://owner.github.io/Bildspur/'), repository);
  assert.equal(pagesRepository('https://owner.github.io/bildspur/extra/'), undefined);
  assert.equal(pagesRepository('https://owner.github.io.evil.example/bildspur/'), undefined);
  assert.equal(pagesRepository('http://owner.github.io/bildspur/'), undefined);
  const source = createIndexSource({ moduleUrl: 'http://localhost:4173/published-index.mjs', request: async url => {
    assert.equal(url.href, 'http://localhost:4173/index-data/manifest.json');
    return Response.json(image);
  } });
  assert.deepEqual(await source.images(), image);
});
