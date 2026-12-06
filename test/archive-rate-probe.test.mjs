import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArchivePausedError, createArchiveFetch } from '../tools/archive-pacer.mjs';
import { archiveRateProbeSeconds, createArchiveRateProbe } from '../tools/archive-rate-probe.mjs';

test('the archive pace probe measures the two fixed real dispatch windows', async () => {
  let time = 0;
  const starts = [];
  const lines = [];
  const original = new Response(null);
  const image = new URL('https://img.pr0.app/image.png?credential=sensitive');
  const video = new Request('https://vid-cool.pr0.app/video.webm?credential=sensitive');
  const probe = createArchiveRateProbe({
    clock: () => time,
    report: line => lines.push(line),
    request(input) {
      starts.push([input, time]);
      return original;
    },
  });
  const paced = createArchiveFetch({
    request: probe.request,
    intervalMs: probe.intervalMs,
    getResumeAt: () => 0,
    onRateLimit: assert.fail,
    clock: () => time,
    sleep: async ms => { time += ms; },
  });

  assert.equal(archiveRateProbeSeconds, 840);
  assert.equal(probe.intervalMs(), 500);
  assert.equal(await paced(new URL('https://pr0.app/api/verify')), original);
  probe.start();
  assert.equal(await paced(image), original);
  await paced(image);
  time = 360_000;
  assert.equal(probe.intervalMs(), 1000 / 3);
  await paced(video);
  await paced(video);
  assert.deepEqual(starts.map(([, at]) => at), [0, 500, 1000, 360_000, 360_334]);
  time = 840_000;
  const summary = probe.finish();
  assert.equal(probe.finish(), summary);
  assert.deepEqual(summary.phases.map(phase => [phase.requestsPerSecond, phase.seconds, phase.complete, phase.starts]), [
    [2, 360, true, 2],
    [3, 480, true, 2],
  ]);
  assert.equal(summary.phases[0].measuredRate, 2 / 360);
  assert.deepEqual(summary.phases[1].media, { api: 0, images: 0, videos: 2, other: 0 });
  assert.deepEqual(summary.phases[0].statuses, { 200: 2 });
  assert.doesNotMatch(lines.join('\n'), /http[s]?:\/\/|credential|sensitive/);
});

test('the first 429 ends the measurement and the shared pause blocks waiting requests', async () => {
  const original = Promise.withResolvers();
  const advance = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  let time = 0;
  let resumeAt = 0;
  let starts = 0;
  const probe = createArchiveRateProbe({
    clock: () => time,
    report() {},
    request() { starts++; return original.promise; },
  });
  const pace = createArchiveFetch({
    request: probe.request,
    intervalMs: probe.intervalMs,
    getResumeAt: () => resumeAt,
    onRateLimit(value) { resumeAt = time + Number(value) * 1000; },
    now: () => time,
    clock: () => time,
    async sleep() { waiting.resolve(); await advance.promise; },
  });
  probe.start();
  const limited = pace(new URL('https://pr0.app/api/items'));
  const queued = assert.rejects(pace(new URL('https://img.pr0.app/image.png')), ArchivePausedError);
  await waiting.promise;
  time = 400;
  original.resolve(new Response(null, { status: 429, headers: { 'Retry-After': '3600' } }));
  await limited;
  time = 2000;
  advance.resolve();
  await queued;
  const outcome = probe.finish();
  assert.equal(starts, 1);
  assert.equal(resumeAt, 3_600_400);
  assert.equal(outcome.rateLimited, true);
  assert.equal(outcome.phases[0].seconds, 0.4);
  assert.equal(outcome.phases[0].headerP95Ms, 400);
  assert.deepEqual(outcome.phases[0].statuses, { 429: 1 });
  assert.equal(outcome.phases[1].starts, 0);
});

test('probe counts timeouts, canceled requests, failures and pending requests separately', async () => {
  const pending = Promise.withResolvers();
  const errors = [new DOMException('timeout', 'TimeoutError'), new DOMException('canceled', 'AbortError'), new Error('connection lost')];
  let time = 0;
  const probe = createArchiveRateProbe({
    clock: () => time, report() {},
    request() {
      const error = errors.shift();
      if (error) throw error;
      return pending.promise;
    },
  });
  probe.start();
  const source = new URL('https://pr0.app/');
  await assert.rejects(probe.request(source), { name: 'TimeoutError' });
  await assert.rejects(probe.request(source), { name: 'AbortError' });
  await assert.rejects(probe.request(source), /connection lost/);
  const open = probe.request(source);
  time = 1000;
  const { phases: [initial] } = probe.finish();
  assert.deepEqual([initial.starts, initial.timeouts, initial.canceled, initial.errors, initial.pending], [4, 1, 1, 1, 1]);
  pending.resolve(new Response(null));
  await open;
});
