import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { format } from '../site/fingerprint.mjs';
import { encodeVideoPack, sampleMs, videoFormat } from '../site/video-format.mjs';

function setGlobal(t, name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true });
  t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : Reflect.deleteProperty(globalThis, name));
}

function element(tag) {
  const handlers = new Map();
  return {
    dataset: {},
    tag,
    value: '',
    children: [],
    addEventListener(event, handler) { handlers.set(event, handler); },
    emit(event, data = {}) { return handlers.get(event)?.({ preventDefault() {}, ...data }); },
    querySelector() { return element(); },
    setAttribute(name, value) { this[name] = value; },
    removeAttribute(name) { delete this[name]; },
    replaceChildren(...children) { this.children = children; },
    append(...children) {
      for (const child of children) child.parentElement = this;
      this.children.push(...children);
    },
  };
}

test('the only search form sends every published pack of the detected media type to its worker', { timeout: 3500 }, async t => {
  const html = await readFile(new URL('../site/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /Suchbereich|Eigene Bilder vergleichen|type="checkbox"|<select\b/);
  const nodes = new Map(Array.from(html.matchAll(/\bid="([^"]+)"/g), ([, id]) => [id, element()]));
  let thumbnailReady;
  setGlobal(t, 'document', {
    ...element(),
    getElementById(id) { return nodes.get(id); },
    createElement(tag) {
      const node = element(tag);
      if (tag === 'img') Object.defineProperty(node, 'src', { set(value) { thumbnailReady?.resolve({ node, value }); } });
      return node;
    },
    createDocumentFragment: element,
  });
  const thumbnailRequests = [];
  setGlobal(t, 'location', { hash: '' });
  const clipboard = [];
  let clipboardDenied = false;
  setGlobal(t, 'navigator', { clipboard: {
    async writeText(value) {
      if (clipboardDenied) throw new Error('clipboard denied');
      clipboard.push(value);
    },
  } });

  const flags = [1, 2, 4, 8, 16, 18];
  const images = flags.map((flags, index) => ({ file: `p-${String(index).padStart(20, '0')}.bin`, flags, count: 1 }));
  const assets = new Map();
  const hashes = Uint32Array.of(1, 3, 5, 7, 9, 11, 13, 15);
  const videos = flags.map((flags, index) => {
    const id = 100 + index;
    const bytes = encodeVideoPack([{ id, durationMs: 2000, hashes }]);
    const name = `v-${createHash('sha256').update(bytes).digest('hex').slice(0, 20)}.bin`;
    assets.set(name, bytes);
    return { file: name, flags, count: 1, bytes: bytes.byteLength, minId: id, maxId: id };
  });
  t.mock.method(globalThis, 'fetch', async url => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    if (path === '/api/items/get') {
      const id = Number(parsed.searchParams.get('id'));
      assert.equal(parsed.searchParams.get('flags'), '1');
      thumbnailRequests.push(id);
      return Response.json({ items: [{ id, flags: 1, thumb: `2026/12/06/thumbnail-${id}.jpg` }] });
    }
    if (path.endsWith('/index-data/manifest.json')) {
      return Response.json({ format, audience: 'shared', count: images.length, packs: images,
        coverage: { historyComplete: false, oldestId: 41 },
        sfwCoverage: { historyComplete: false, oldestFirstThroughId: 23, oldestId: 40 },
        indexedOldestAt: '2021-01-01T00:00:00Z', indexedNewestAt: '2026-01-01T00:00:00Z' });
    }
    if (path.endsWith('/video-index-data/manifest.json')) {
      return Response.json({ format: videoFormat, sampleMs, count: videos.length, packs: videos,
        coverage: { historyComplete: false }, sfwCoverage: { historyComplete: true } });
    }
    const pack = assets.get(path.split('/').at(-1));
    assert.ok(pack, path);
    return new Response(pack);
  });

  let dispatch;
  const workerUrls = [];
  setGlobal(t, 'Worker', class {
    constructor(url) { this.url = url.pathname; workerUrls.push(this.url); }
    events = element();
    addEventListener(...args) { this.events.addEventListener(...args); }
    terminate() {}
    postMessage(data) { dispatch.resolve({ url: this.url, data, events: this.events }); }
  });

  await import('../site/app.mjs');
  const input = nodes.get('image-url');
  const submit = link => {
    dispatch = Promise.withResolvers();
    input.value = link;
    input.emit('input');
    nodes.get('search-form').emit('submit');
    return dispatch.promise;
  };

  const image = await submit('https://img.pr0.app/2026/12/06/example.jpg');
  assert.match(image.url, /\/search-worker\.mjs$/);
  assert.deepEqual(image.data.packs, images);
  assert.match(nodes.get('index-note').textContent, /Historischer Index im Aufbau.*SFW-Archiv im Aufbau \(Alt nach neu bis #23 geprüft/);
  assert.doesNotMatch(nodes.get('index-note').textContent, /Uploads/);
  assert.equal(nodes.get('progress').max, flags.length);
  thumbnailReady = Promise.withResolvers();
  image.events.emit('message', { data: { type: 'done', scanned: flags.length,
    results: [{ id: 33, distance: 0, flags: 1 }, { id: 34, distance: 0, flags: 2 }] } });
  const [imageLink, imageCopy] = nodes.get('result-items').children[0].children[0].children;
  assert.equal(imageLink.tag, 'a');
  assert.equal(imageLink.href, 'https://pr0.app/new/33');
  const firstPreview = await thumbnailReady.promise;
  assert.equal(firstPreview.value, 'https://thumb.pr0.app/2026/12/06/thumbnail-33.jpg');
  firstPreview.node.emit('load');
  assert.equal(firstPreview.node.hidden, false);
  assert.deepEqual(thumbnailRequests, [33]);
  assert.equal(imageCopy.tag, 'button');
  assert.equal(imageCopy.textContent, 'Text kopieren');
  assert.deepEqual(clipboard, []);
  await imageCopy.emit('click');
  assert.deepEqual(clipboard, ['rep0st du Hurensohn\nhttps://pr0.app/new/33']);
  assert.match(nodes.get('copy-status').textContent, /Post #33 kopiert/);

  const video = await submit('https://pr0.app/new/104');
  assert.match(video.url, /\/video-worker\.mjs$/);
  assert.deepEqual(video.data.packs, videos);
  assert.equal(video.data.excluded, 104);
  assert.deepEqual(video.data.query.hashes, hashes);
  assert.match(nodes.get('index-note').textContent, /Historischer Index im Aufbau.*Historisches SFW-Archiv geprüft/);
  assert.equal(nodes.get('progress').max, flags.length);
  thumbnailReady = Promise.withResolvers();
  video.events.emit('message', { data: {
    type: 'done',
    scanned: flags.length,
    results: [{ id: 105, startMs: 12500, matchedFrames: 4, queryFrames: 4, flags: 1 }],
  } });
  const [videoLink, videoCopy] = nodes.get('result-items').children[0].children[0].children;
  assert.equal(videoLink.href, 'https://pr0.app/new/105?t=12.5');
  assert.equal((await thumbnailReady.promise).value, 'https://thumb.pr0.app/2026/12/06/thumbnail-105.jpg');
  assert.deepEqual(thumbnailRequests, [33, 105]);
  await videoCopy.emit('click');
  assert.equal(clipboard.at(-1), 'rep0st du Hurensohn\nhttps://pr0.app/new/105');
  clipboardDenied = true;
  await videoCopy.emit('click');
  assert.equal(nodes.get('copy-status').dataset.error, true);

  void submit('https://img.pr0.app.example.org/image.jpg');
  assert.equal(workerUrls.length, 2);
  assert.match(nodes.get('input-feedback').textContent, /pr0gramm-Postlink/);
});
