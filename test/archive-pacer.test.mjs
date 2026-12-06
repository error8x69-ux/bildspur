import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArchivePausedError, createArchiveFetch } from '../tools/archive-pacer.mjs';

test('archive request starts share one interval without waiting for earlier responses', async () => {
  const first = Promise.withResolvers();
  const secondStarted = Promise.withResolvers();
  const replies = new Map([
    ['image', first.promise],
    ['video', new Response('video')],
  ]);
  const starts = [];
  let time = 0;
  const paced = createArchiveFetch({
    request(input) {
      starts.push([input, time]);
      if (input === 'video') secondStarted.resolve();
      return replies.get(input);
    },
    getResumeAt: () => 0,
    onRateLimit: assert.fail,
    clock: () => time,
    sleep: async ms => { time += ms; },
  });

  const image = paced('image');
  const video = paced('video');
  await secondStarted.promise;
  assert.deepEqual(starts, [['image', 0], ['video', 250]]);
  assert.equal(await (await video).text(), 'video');
  const original = new Response('image');
  first.resolve(original);
  assert.equal(await image, original);
});

test('an upstream 429 parks pending slots until its cooldown ends', async () => {
  const first = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const advance = Promise.withResolvers();
  const calls = [];
  let time = 0;
  let resumeAt = 0;
  const limited = new Response(null, { status: 429, headers: { 'Retry-After': '12' } });
  const paced = createArchiveFetch({
    request(input) {
      calls.push(input);
      return input === 'image' ? first.promise : new Response('resumed');
    },
    getResumeAt: () => resumeAt,
    onRateLimit(header) {
      assert.equal(header, '12');
      resumeAt = time + Number(header) * 1000;
    },
    clock: () => time,
    now: () => time,
    async sleep(ms) {
      waiting.resolve();
      await advance.promise;
      time += ms;
    },
  });

  const image = paced('image');
  const video = paced('video');
  const parked = assert.rejects(video, error => error instanceof ArchivePausedError && error.resumeAt === 12000);
  await waiting.promise;
  first.resolve(limited);
  assert.equal(await image, limited);
  assert.equal(resumeAt, 12000);
  advance.resolve();
  await parked;
  await assert.rejects(paced('api'), ArchivePausedError);
  assert.deepEqual(calls, ['image']);
  time = resumeAt;
  assert.equal(await (await paced('video')).text(), 'resumed');
  assert.deepEqual(calls, ['image', 'video']);
});

test('aborting queued slots leaves later requests usable', async () => {
  const waiting = Promise.withResolvers();
  const advance = Promise.withResolvers();
  const calls = [];
  let time = 0;
  const paced = createArchiveFetch({
    request(input) {
      calls.push(input);
      return new Response(null);
    },
    getResumeAt: () => 0,
    onRateLimit: assert.fail,
    clock: () => time,
    async sleep(ms) {
      waiting.resolve();
      await advance.promise;
      time += ms;
    },
  });

  await paced('first');
  const second = new AbortController();
  const third = new AbortController();
  const blockedSecond = assert.rejects(paced('second', { signal: second.signal }), { name: 'AbortError' });
  const blockedThird = assert.rejects(paced('third', { signal: third.signal }), { name: 'AbortError' });
  const final = paced('fourth');
  await waiting.promise;
  second.abort();
  third.abort();
  await Promise.all([blockedSecond, blockedThird]);
  advance.resolve();
  await final;
  assert.deepEqual(calls, ['first', 'fourth']);
});
