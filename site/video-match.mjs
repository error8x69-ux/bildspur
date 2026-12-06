import { videoRecords, sampleMs } from './video-delta.mjs';
import { readVideoHashes } from './video-format.mjs';

const anchorDistance = 11;
const frameDistance = 12;
const diversityDistance = 8;
const minDistinctFrames = 3;
const maxVerificationFrames = 160;
const maxProposals = 16;
const minRate = .84;
const maxRate = 1.16;

function bitCount(value) {
  value -= (value >>> 1) & 0x55555555;
  value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
  return Math.imul((value + (value >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

function difference(first, second, low, high, threshold = 64) {
  const firstWord = bitCount(first ^ low);
  if (firstWord > threshold) return firstWord;
  return firstWord + bitCount(second ^ high);
}

export function prepareVideoQuery(query) {
  const { hashes, durationMs } = query ?? {};
  if (!(hashes instanceof Uint32Array) || hashes.length % 2 || !Number.isFinite(durationMs) || durationMs <= 0) return;
  const frames = [];
  for (let index = 0; index < hashes.length / 2; index++) {
    const low = hashes[index * 2];
    const high = hashes[index * 2 + 1];
    if (low | high) frames.push({ index, low, high });
  }
  if (frames.length < 4 || frames.at(-1).index - frames[0].index < 3) return;

  const anchors = [];
  for (const fraction of [.5, .2, .8, .05, .95]) {
    const target = frames[Math.round((frames.length - 1) * fraction)].index;
    let best;
    for (const frame of frames) {
      const gap = Math.abs(frame.index - target);
      if (best && gap >= Math.abs(best.index - target)) continue;
      if (anchors.every(anchor => anchor.index !== frame.index &&
          difference(frame.low, frame.high, anchor.low, anchor.high) >= diversityDistance)) best = frame;
    }
    if (best) anchors.push(best);
  }
  if (anchors.length < minDistinctFrames) return;
  const sampled = frames.length <= maxVerificationFrames ? frames :
    Array.from({ length: maxVerificationFrames }, (_, index) => frames[Math.round(index * (frames.length - 1) / (maxVerificationFrames - 1))]);
  const scouts = anchors.slice(0, 2).map(anchor => ({
    anchor,
    // Wide separation makes a playback-rate estimate less sensitive to half-second sampling.
    guides: anchors.filter(guide => Math.abs(guide.index - anchor.index) >= 8)
      .sort((first, second) => Math.abs(second.index - anchor.index) - Math.abs(first.index - anchor.index))
      .slice(0, 2),
  }));
  return { anchors: [...anchors].sort((first, second) => first.index - second.index), scouts,
    frames: sampled, frameCount: hashes.length / 2, durationMs };
}

function closestFrame(hashes, frame, expected, threshold, after = -1) {
  let bestIndex = -1;
  let bestDistance = threshold + 1;
  const end = Math.min(hashes.length / 2 - 1, expected + 1);
  for (let index = Math.max(0, expected - 1, after + 1); index <= end; index++) {
    const low = hashes[index * 2];
    const high = hashes[index * 2 + 1];
    if (!(low | high)) continue;
    const distance = difference(frame.low, frame.high, low, high, threshold);
    if (distance < bestDistance || (bestIndex >= 0 && distance === bestDistance && index === expected)) {
      bestIndex = index;
      bestDistance = distance;
    }
  }
  return bestIndex < 0 ? undefined : { index: bestIndex, distance: bestDistance };
}

function possibleAlignments(hashes, pattern, durationMs) {
  const seen = new Set();
  const options = [];
  const targetFrames = hashes.length / 2;
  const compare = (first, second) => second.support - first.support || first.distance - second.distance ||
    Math.abs(first.rate - 1) - Math.abs(second.rate - 1) || first.offset - second.offset;

  function propose(offset, rate) {
    if (offset < -1.25 || (offset + (pattern.frameCount - 1) * rate) > targetFrames ||
        (offset * sampleMs + rate * pattern.durationMs) > durationMs + sampleMs) return;
    const key = `${Math.round(offset * 2)}:${Math.round(rate * 1000)}`;
    if (seen.has(key)) return;
    seen.add(key);
    let support = 0;
    let distance = 0;
    let previous = -1;
    for (const anchor of pattern.anchors) {
      const expected = Math.round(offset + anchor.index * rate);
      const match = closestFrame(hashes, anchor, expected, anchorDistance, previous);
      if (match) {
        previous = match.index;
        support++;
        distance += match.distance;
      }
    }
    if (support < (rate === 1 ? 2 : minDistinctFrames)) return;
    const proposal = { offset, rate, support, distance };
    if (options.length === maxProposals && compare(proposal, options.at(-1)) >= 0) return;
    options.push(proposal);
    options.sort(compare);
    if (options.length > maxProposals) options.pop();
  }

  for (const { anchor, guides } of pattern.scouts) {
    const start = Math.max(0, Math.floor(anchor.index * minRate) - 1);
    const end = Math.min(targetFrames - 1, Math.ceil(targetFrames - (pattern.frameCount - 1 - anchor.index) * minRate));
    for (let index = start; index <= end; index++) {
      const low = hashes[index * 2];
      const high = hashes[index * 2 + 1];
      if (!(low | high) || difference(anchor.low, anchor.high, low, high, anchorDistance) > anchorDistance) continue;
      propose(index - anchor.index, 1);
      for (const guide of guides) {
        const distance = guide.index - anchor.index;
        const from = Math.max(0, Math.ceil(index + Math.min(distance * minRate, distance * maxRate)));
        const to = Math.min(targetFrames - 1, Math.floor(index + Math.max(distance * minRate, distance * maxRate)));
        for (let other = from; other <= to; other++) {
          const first = hashes[other * 2];
          const second = hashes[other * 2 + 1];
          if (!(first | second) || difference(guide.low, guide.high, first, second, anchorDistance) > anchorDistance) continue;
          const rate = (other - index) / distance;
          if (rate !== 1) propose(index - anchor.index * rate, rate);
        }
      }
    }
  }
  return options;
}

function preferredChain(first, second) {
  if (!first) return second;
  if (!second) return first;
  return (second.count > first.count || (second.count === first.count && second.distance < first.distance)) ? second : first;
}

function evaluateAlignment(hashes, frames, { offset, rate }) {
  const minimum = Math.max(3, Math.ceil(frames.length * .67));
  const active = new Map();
  let settled;
  let best;
  for (const [position, frame] of frames.entries()) {
    const expected = Math.round(offset + frame.index * rate);
    const start = Math.max(0, expected - 1);
    const end = Math.min(hashes.length / 2 - 1, expected + 1);
    // Once a target frame is outside this moving window it can precede every later match.
    for (const [index, chain] of active) {
      if (index >= start) continue;
      settled = preferredChain(settled, chain);
      active.delete(index);
    }

    const next = [];
    for (let index = start; index <= end; index++) {
      const low = hashes[index * 2];
      const high = hashes[index * 2 + 1];
      if (!(low | high)) continue;
      const distance = difference(frame.low, frame.high, low, high, frameDistance);
      if (distance > frameDistance) continue;
      let previous = settled;
      for (const [earlier, chain] of active) {
        if (earlier < index) previous = preferredChain(previous, chain);
      }
      next.push({ index, frame, count: (previous?.count ?? 0) + 1, distance: (previous?.distance ?? 0) + distance, previous });
    }
    // Commit together so one query frame cannot be counted twice.
    for (const chain of next) {
      active.set(chain.index, preferredChain(active.get(chain.index), chain));
      best = preferredChain(best, chain);
    }
    if ((best?.count ?? 0) + frames.length - position - 1 < minimum) return;
  }
  if (!best || best.count < minimum) return;

  let first = best.frame.index;
  let startSum = 0;
  const distinctive = [];
  for (let match = best; match; match = match.previous) {
    first = match.frame.index;
    startSum += match.index - match.frame.index * rate;
    if (distinctive.length < minDistinctFrames) {
      const low = hashes[match.index * 2];
      const high = hashes[match.index * 2 + 1];
      if (distinctive.every(item => difference(match.frame.low, match.frame.high, item.frame.low, item.frame.high) >= diversityDistance &&
          difference(low, high, item.low, item.high) >= diversityDistance)) distinctive.push({ frame: match.frame, low, high });
    }
  }
  if (distinctive.length < minDistinctFrames) return;
  const last = best.frame.index;
  const extent = frames.at(-1).index - frames[0].index;
  if (last - first < extent * .67 || first - frames[0].index > extent * .25 || frames.at(-1).index - last > extent * .25) return;
  const averageDistance = best.distance / best.count;
  if (averageDistance > 9) return;
  return {
    matchedFrames: best.count,
    queryFrames: frames.length,
    averageDistance,
    startMs: Math.max(0, Math.round(startSum / best.count) * sampleMs),
    confidence: best.count >= frames.length * .85 && averageDistance <= 6 ? 'high' : 'likely',
  };
}

export function compareMatches(first, second) {
  return Number(first.confidence === 'likely') - Number(second.confidence === 'likely') ||
    second.matchedFrames - first.matchedFrames || first.averageDistance - second.averageDistance ||
    first.startMs - second.startMs || (first.id ?? 0) - (second.id ?? 0);
}

function tooShortForQuery(durationMs, queryMs) {
  return durationMs + sampleMs < queryMs * minRate;
}

export function selectVideoPacks(packs, query) {
  const selected = [];
  let filtered = 0;
  for (const pack of packs) {
    if (pack.maxDurationMs !== undefined && tooShortForQuery(pack.maxDurationMs, query.durationMs)) filtered += pack.count;
    else selected.push(pack);
  }
  return { packs: selected, filtered };
}

export function rankVideoContainment(view, query, results, { limit = 36, excluded = 0, flags } = {}) {
  const pattern = query?.anchors ? query : prepareVideoQuery(query);
  if (!pattern || limit < 1) return results;
  for (const record of videoRecords(view)) {
    const { id, durationMs } = record;
    if (id === excluded || tooShortForQuery(durationMs, pattern.durationMs)) continue;
    const hashes = readVideoHashes(view, record);
    let best;
    for (const alignment of possibleAlignments(hashes, pattern, durationMs)) {
      const match = evaluateAlignment(hashes, pattern.frames, alignment);
      if (match && (!best || compareMatches(match, best) < 0)) best = match;
    }
    if (!best) continue;
    const result = { id, durationMs, ...best };
    if (flags !== undefined) result.flags = flags;
    if (results.length >= limit && compareMatches(result, results.at(-1)) >= 0) continue;
    const duplicate = results.findIndex(item => item.id === id);
    if (duplicate >= 0) {
      if (compareMatches(result, results[duplicate]) >= 0) continue;
      results.splice(duplicate, 1);
    }
    results.push(result);
    results.sort(compareMatches);
    if (results.length > limit) results.pop();
  }
  return results;
}
