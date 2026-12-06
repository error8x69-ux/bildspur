export const size = 32;
const dct = Array.from({ length: 8 }, (_, frequency) =>
  Array.from({ length: size }, (_, position) =>
    Math.cos((2 * position + 1) * frequency * Math.PI / (2 * size))));

// Share the sampling between the collector and the browser. Composite transparency on white.
export function luminanceGrid(rgba, width, height, area = { left: 0, top: 0, width, height }, outputSize = size) {
  if (rgba.length !== width * height * 4 || width < 1 || height < 1) {
    throw new Error('Bilddaten sind unvollständig.');
  }
  const grid = new Float64Array(outputSize * outputSize);
  for (let y = 0; y < outputSize; y++) {
    const top = area.top + y * area.height / outputSize;
    const bottom = area.top + (y + 1) * area.height / outputSize;
    for (let x = 0; x < outputSize; x++) {
      const left = area.left + x * area.width / outputSize;
      const right = area.left + (x + 1) * area.width / outputSize;
      let sum = 0;
      for (let sy = Math.floor(top); sy < Math.ceil(bottom); sy++) {
        const vertical = Math.min(bottom, sy + 1) - Math.max(top, sy);
        for (let sx = Math.floor(left); sx < Math.ceil(right); sx++) {
          const horizontal = Math.min(right, sx + 1) - Math.max(left, sx);
          const i = (sy * width + sx) * 4;
          const light = .2126 * rgba[i] + .7152 * rgba[i + 1] + .0722 * rgba[i + 2];
          const alpha = rgba[i + 3] / 255;
          sum += (light * alpha + 255 * (1 - alpha)) * vertical * horizontal;
        }
      }
      grid[y * outputSize + x] = Math.round(sum / ((right - left) * (bottom - top)) * 100) / 100;
    }
  }
  return grid;
}

export function hashGrid(grid, mirrored = false) {
  const rows = new Float64Array(size * 8);
  for (let y = 0; y < size; y++) {
    for (let f = 0; f < 8; f++) {
      for (let x = 0; x < size; x++) {
        rows[y * 8 + f] += grid[y * size + (mirrored ? size - 1 - x : x)] * dct[f][x];
      }
    }
  }
  const coefficients = new Float64Array(64);
  for (let fy = 0; fy < 8; fy++) {
    for (let fx = 0; fx < 8; fx++) {
      for (let y = 0; y < size; y++) coefficients[fy * 8 + fx] += rows[y * 8 + fx] * dct[fy][y];
    }
  }
  const median = coefficients.slice(1).sort()[31];
  const words = new Uint32Array(4);
  for (let bit = 1; bit < 64; bit++) {
    if (coefficients[bit] > median + 0.001) words[bit >>> 5] |= 1 << (bit & 31);
  }
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const bit = y * 8 + x;
      const center = (4 * y + 2) * size;
      const left = Math.round(size * x / 9);
      const right = Math.round(size * (x + 1) / 9);
      const a = grid[center + (mirrored ? size - 1 - left : left)];
      const b = grid[center + (mirrored ? size - 1 - right : right)];
      if (a > b + 0.01) words[2 + (bit >>> 5)] |= 1 << (bit & 31);
    }
  }
  return words;
}

export function fingerprint(rgba, width, height, includeMirror = false) {
  const grid = luminanceGrid(rgba, width, height);
  const normal = hashGrid(grid);
  return includeMirror ? [normal, hashGrid(grid, true)] : normal;
}

function bitCount(value) {
  value -= (value >>> 1) & 0x55555555;
  value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
  return Math.imul((value + (value >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

export const format = 'bildspur-1';
export const rowBytes = 24;
export const cropRowBytes = 104;

const rankDistance = hit => hit.rankDistance ?? hit.distance;
const cropTransform = 'Ausschnitt verglichen';
export const compareMatches = (first, second) => rankDistance(first) - rankDistance(second) || first.id - second.id;

function cropLimit(broad) {
  return broad ? { maxEach: 17, maxSum: 27 } : { maxEach: 13, maxSum: 19 };
}

function readHash(view, offset) {
  return Uint32Array.of(view.getUint32(offset, true), view.getUint32(offset + 4, true),
    view.getUint32(offset + 8, true), view.getUint32(offset + 12, true));
}

function cropDisagreement(view, offset, expected, distance) {
  let samples = 0;
  let total = 0;
  for (const [index, hash] of expected.entries()) {
    const position = offset + rowBytes + 16 * index;
    const a = view.getUint32(position, true);
    const b = view.getUint32(position + 4, true);
    const c = view.getUint32(position + 8, true);
    const d = view.getUint32(position + 12, true);
    if (!(a | b | c | d)) continue;
    total += bitCount(a ^ hash[0]) + bitCount(b ^ hash[1]) + bitCount(c ^ hash[2]) + bitCount(d ^ hash[3]);
    samples++;
  }
  // Use matching interior regions to rank plausible crops, keeping the primary acceptance threshold.
  return samples ? Math.max(0, total / samples - distance - 2) * .65 : 0;
}

export function queryHashesForRecord(view, offset, stride = rowBytes) {
  if ((stride !== rowBytes && stride !== cropRowBytes) || offset < 0 || offset + stride > view.byteLength) {
    throw new Error('Beschädigter Index.');
  }
  const hashes = [{ hash: readHash(view, offset + 8) }];
  for (let position = offset + rowBytes; position < offset + stride; position += 16) {
    const hash = readHash(view, position);
    if (hash.some(Boolean)) hashes.push({ hash, indexedCrop: true, transform: cropTransform, penalty: 4 });
  }
  return hashes;
}

export function rankRows(view, queries, results, { broad = false, excluded = 0, limit = 36, flags, stride = rowBytes } = {}) {
  if ((stride !== rowBytes && stride !== cropRowBytes) || view.byteLength % stride) throw new Error('Beschädigter Index.');
  const maxSum = broad ? 29 : 15;
  const maxEach = broad ? 22 : 12;
  const keys = queries.filter(query => !query.cropAlignment).map((query, index) => {
    if (!query.hash) return { hash: query, mirrored: index === 1, penalty: 0, maxEach, maxSum };
    if (query.indexedCrop) return { ...query, ...cropLimit(broad) };
    return {
      ...query,
      penalty: query.penalty ?? 0,
      maxEach: Math.min(maxEach, query.maxEach ?? maxEach),
      maxSum: Math.min(maxSum, query.maxSum ?? maxSum),
    };
  });
  const cropKeys = stride === cropRowBytes ? keys.filter(key => !key.transform).map(key => ({
    ...key, ...cropLimit(broad), transform: cropTransform, penalty: 4,
  })) : [];
  const alignment = broad && cropKeys.length ? queries.filter(query => query.cropAlignment)
    .map(query => ({ ...query, ...cropLimit(broad) })) : [];
  // Keep the hash and thresholds close together for the scan through each downloaded pack.
  const variants = [...keys, ...cropKeys, ...alignment];
  const wordsPerVariant = 8;
  const scanKeys = new Int32Array(variants.length * wordsPerVariant);
  for (const [index, { hash, penalty, maxEach, maxSum }] of variants.entries()) {
    const position = index * wordsPerVariant;
    scanKeys.set(hash, position);
    scanKeys[position + 4] = penalty;
    scanKeys[position + 5] = maxEach;
    scanKeys[position + 6] = maxSum;
  }
  const mainEnd = keys.length * wordsPerVariant;
  const cropEnd = (keys.length + cropKeys.length) * wordsPerVariant;
  for (let offset = 0; offset < view.byteLength; offset += stride) {
    const id = view.getUint32(offset, true);
    if (id === excluded) continue;
    let bestScore = Infinity;
    let bestDistance;
    let bestQuery;
    const end = offset + (cropKeys.length ? stride : rowBytes);
    for (let position = offset + 8; position < end; position += 16) {
      const indexCrop = position !== offset + 8;
      if (indexCrop && bestScore <= 4) break;
      const a = view.getUint32(position, true);
      const b = view.getUint32(position + 4, true);
      const c = view.getUint32(position + 8, true);
      const d = view.getUint32(position + 12, true);
      if (indexCrop && !(a | b | c | d)) continue;
      let eligibleEnd = indexCrop ? cropEnd : mainEnd;
      for (let index = indexCrop ? mainEnd : 0; index < eligibleEnd; index += wordsPerVariant) {
        const visual = bitCount(a ^ scanKeys[index]) + bitCount(b ^ scanKeys[index + 1]);
        const penalty = scanKeys[index + 4];
        const maxEach = scanKeys[index + 5];
        // Check a few small translations only on an already similar indexed subview.
        const canAlign = indexCrop && index < cropEnd && alignment.length &&
          eligibleEnd === cropEnd && bestScore > 5 && visual <= 20;
        const eligibleMatch = visual <= maxEach && visual + penalty < bestScore;
        if (!canAlign && !eligibleMatch) continue;
        const edges = bitCount(c ^ scanKeys[index + 2]) + bitCount(d ^ scanKeys[index + 3]);
        if (canAlign && edges <= 26) eligibleEnd = scanKeys.length;
        if (!eligibleMatch) continue;
        const distance = visual + edges;
        let score = distance + penalty;
        if (edges > maxEach || score > scanKeys[index + 6] || score >= bestScore) continue;
        const key = variants[index / wordsPerVariant];
        if (!indexCrop && stride === cropRowBytes && key.verifyCrop) {
          score += cropDisagreement(view, offset, key.verifyCrop(), distance);
          if (score >= bestScore) continue;
        }
        bestScore = score;
        bestDistance = distance;
        bestQuery = key;
      }
    }
    if (!bestQuery) continue;
    const result = { id, date: view.getUint32(offset + 4, true), distance: bestDistance, mirrored: Boolean(bestQuery.mirrored) };
    if (bestQuery.transform) result.transform = bestQuery.transform;
    if (bestQuery.penalty) result.rankDistance = bestScore;
    if (flags !== undefined) result.flags = flags;
    if (results.length === limit && compareMatches(result, results.at(-1)) >= 0) continue;
    const duplicate = results.findIndex(hit => hit.id === id);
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

export function encodeRows(rows, { stride = rowBytes } = {}) {
  if (stride !== rowBytes && stride !== cropRowBytes) throw new Error('Ungültiges Indexformat.');
  const view = new DataView(new ArrayBuffer(rows.length * stride));
  for (const [index, { id, date, hash, cropHashes }] of rows.entries()) {
    const offset = index * stride;
    view.setUint32(offset, id, true);
    view.setUint32(offset + 4, date, true);
    for (let i = 0; i < 4; i++) view.setUint32(offset + 8 + i * 4, hash[i], true);
    if (stride === cropRowBytes && cropHashes) {
      if (cropHashes.length !== 20) throw new Error('Ungültige Bildausschnitte.');
      for (let i = 0; i < 20; i++) view.setUint32(offset + rowBytes + i * 4, cropHashes[i], true);
    }
  }
  return view;
}
