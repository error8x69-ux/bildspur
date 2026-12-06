import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { test } from 'node:test';
import { downloadVideo, isVideoFile, isVideoUrl, videoQuery, videoSamplePlan } from '../site/video-input.mjs';

test('clips and direct video URLs are recognized without a manual analyser setting', () => {
  assert.equal(isVideoFile({ type: 'video/webm', name: '' }), true);
  assert.equal(isVideoFile({ type: 'application/octet-stream', name: 'clip.M4V' }), true);
  assert.equal(isVideoFile({ type: 'image/gif', name: 'image.gif' }), false);
  assert.equal(isVideoUrl('https://example.test/clip.mp4?token=1'), true);
  assert.equal(isVideoUrl('https://name@example.test/clip.mp4'), false);
  assert.equal(isVideoUrl('https://pr0.app/new/30'), false);
  assert.equal(isVideoUrl('http://example.test/clip.mp4'), false);
});

test('video samples use the same half-second clock as the index', () => {
  assert.deepEqual(videoSamplePlan(1.751), { durationMs: 1751, count: 4 });
  assert.deepEqual(videoSamplePlan(120), { durationMs: 120000, count: 240 });
  assert.throws(() => videoSamplePlan(0.5), /zwei Sekunden/);
  assert.throws(() => videoSamplePlan(120.01), /höchstens zwei Minuten/);
  assert.throws(() => videoSamplePlan(Infinity), /lesbare Dauer/);
});

test('direct video download omits cookies and limits streamed data to video', async t => {
  const link = 'https://example.test/clip.webm';
  let response = new Response(Uint8Array.of(1, 2), { headers: { 'Content-Type': 'application/octet-stream' } });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, link);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.referrerPolicy, 'no-referrer');
    return response;
  });
  const file = await downloadVideo(link);
  assert.equal(file.type, 'video/webm');
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), Uint8Array.of(1, 2));

  response = new Response('', { headers: { 'Content-Type': 'text/html' } });
  await assert.rejects(downloadVideo(link), /Videodatei/);
  response = new Response('', { headers: { 'Content-Length': '75000000', 'Content-Type': 'video/webm' } });
  await assert.rejects(downloadVideo(link), /zu groß/);
});

test('the browser decoder seeks, hashes frames locally and releases the source URL', async t => {
  const times = [];
  const completed = [];
  let sourceUrl;
  let unloaded = false;
  class Video extends EventTarget {
    duration = 1.751;
    videoWidth = 64;
    videoHeight = 32;
    readyState = 2;
    time = 0;
    set src(url) {
      sourceUrl = url;
      queueMicrotask(() => this.dispatchEvent(new Event('loadedmetadata')));
    }
    get currentTime() { return this.time; }
    set currentTime(time) {
      this.time = time;
      queueMicrotask(() => this.dispatchEvent(new Event('seeked')));
    }
    removeAttribute(name) { assert.equal(name, 'src'); }
    load() { unloaded = true; }
  }
  const frames = Uint8ClampedArray.from({ length: 32 * 32 * 4 }, (_, i) =>
    i % 4 === 3 ? 255 : (i % 128 < 40 || Math.floor(i / 128) > 24) ? 212 : 35);
  const context = {
    drawImage(video, x, y, width, height) {
      assert.deepEqual([x, y, width, height], [0, 0, 32, 32]);
      times.push(video.currentTime);
    },
    getImageData() { return { data: frames }; },
  };
  const document = { createElement: tag => tag === 'video' ? new Video() : { getContext: () => context } };
  Object.defineProperty(globalThis, 'document', { value: document, configurable: true });
  t.after(() => Reflect.deleteProperty(globalThis, 'document'));

  const file = new Blob([1, 2], { type: 'video/mp4' });
  const query = await videoQuery(file, { onProgress: (done, total) => completed.push([done, total]) });
  assert.equal(query.durationMs, 1751);
  assert.equal(query.hashes.length, 8);
  assert.ok(query.hashes.some(Boolean));
  assert.deepEqual(times, [0, 0.5, 1, 1.5]);
  assert.deepEqual(completed, [[1, 4], [2, 4], [3, 4], [4, 4]]);
  assert.equal(unloaded, true);
  assert.equal(resolveObjectURL(sourceUrl), undefined);
});
