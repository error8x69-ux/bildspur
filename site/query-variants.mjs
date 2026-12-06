import { hashGrid, luminanceGrid, size } from './fingerprint.mjs';

const cropped = { transform: 'Zuschnitt angepasst', penalty: 4, maxSum: 23, maxEach: 16 };
const padded = { transform: 'Ausschnitt erweitert', penalty: 5, maxSum: 23, maxEach: 16 };
const rotated = { transform: 'Gedreht', penalty: 3, maxSum: 24, maxEach: 17 };
const extent = .835;
const center = (1 - extent) / 2;
const cropOffset = .038;
const cropWindows = [[center, center], [center - cropOffset, center - cropOffset], [center + cropOffset, center - cropOffset],
  [center - cropOffset, center + cropOffset], [center + cropOffset, center + cropOffset]]
  .map(([left, top]) => [left, top, left + extent, top + extent]);
const halfOffset = cropOffset / 2;
const intermediateCropWindows = [[-cropOffset, 0], [cropOffset, 0], [0, -cropOffset], [0, cropOffset],
  [-halfOffset, -halfOffset], [halfOffset, -halfOffset], [-halfOffset, halfOffset], [halfOffset, halfOffset]]
  .map(([dx, dy]) => [center + dx, center + dy, 1 - center + dx, 1 - center + dy]);
const alignmentOffset = .028;
const alignmentWindows = [];
for (const dx of [-alignmentOffset, 0, alignmentOffset]) {
  for (const dy of [-alignmentOffset, 0, alignmentOffset]) {
    if (dx || dy) alignmentWindows.push([dx, dy, 1 + dx, 1 + dy]);
  }
}

function pixelChannel(rgba, offset, channel) {
  const alpha = rgba[offset + 3] / 255;
  return alpha * rgba[offset + channel] + (1 - alpha) * 255;
}

function edgeMargin(rgba, width, height, acrossRows, reverse, start = 0, end = acrossRows ? width : height) {
  const length = acrossRows ? height : width;
  const across = end - start;
  const sampleCount = Math.min(64, across);
  const channelOffsets = Array.from({ length: sampleCount }, (_, index) => {
    const position = start + Math.floor((index + .5) * across / sampleCount);
    return 4 * (acrossRows ? position : position * width);
  });
  const stride = 4 * (acrossRows ? width : 1);
  const rowOffset = depth => (reverse ? length - 1 - depth : depth) * stride;
  const reference = [0, 1, 2].map(channel => {
    const samples = channelOffsets.map(offset => pixelChannel(rgba, rowOffset(0) + offset, channel));
    return samples.sort((a, b) => a - b)[Math.floor(sampleCount / 2)];
  });
  const ratioAt = depth => {
    const start = rowOffset(depth);
    let matches = 0;
    for (const offset of channelOffsets) {
      if (reference.every((value, channel) => Math.abs(pixelChannel(rgba, start + offset, channel) - value) <= 8)) matches++;
    }
    return matches / sampleCount;
  };

  if (ratioAt(0) < .94) return 0;
  const allowLetters = acrossRows && (Math.max(...reference) <= 40 || Math.min(...reference) >= 218);
  const maxMargin = Math.floor(length * (allowLetters ? .32 : .24));
  const minMargin = Math.max(2, Math.ceil(length * .018));
  const minMatches = allowLetters ? .62 : .9;
  const textStroke = Math.max(4, Math.min(12, Math.ceil(length * .017)));
  for (let depth = 1; depth <= maxMargin; depth++) {
    if (ratioAt(depth) >= minMatches) continue;
    if (depth < minMargin) return 0;
    if (!allowLetters) return depth;
    let next = depth + 1;
    while (next <= depth + textStroke && ratioAt(next) < minMatches) next++;
    if (next > depth + textStroke) return depth;
    depth = next;
  }
  return 0;
}

function trimmedArea(rgba, width, height) {
  const left = edgeMargin(rgba, width, height, false, false);
  const right = edgeMargin(rgba, width, height, false, true);
  const top = edgeMargin(rgba, width, height, true, false, left, width - right);
  const bottom = edgeMargin(rgba, width, height, true, true, left, width - right);
  if (!(left || right || top || bottom)) return;
  const innerWidth = width - left - right;
  const innerHeight = height - top - bottom;
  if (innerWidth >= width * .58 && innerHeight >= height * .58) {
    return { left, top, width: innerWidth, height: innerHeight };
  }
}

function rotatedGrid(grid, quarterTurns) {
  const result = new Float64Array(grid.length);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const end = size - 1;
      const source = quarterTurns === 1 ? (end - x) * size + y
        : quarterTurns === 2 ? (end - y) * size + end - x : x * size + end - y;
      result[y * size + x] = grid[source];
    }
  }
  return result;
}

function resampleGrid(grid, [left, top, right, bottom]) {
  const sourceSize = Math.sqrt(grid.length);
  const result = new Float64Array(size * size);
  const coordinates = (start, end) => Array.from({ length: size }, (_, index) => {
    const first = (start + index * (end - start) / size) * sourceSize;
    const last = (start + (index + 1) * (end - start) / size) * sourceSize;
    const overlaps = [];
    for (let cell = Math.floor(first); cell < Math.ceil(last); cell++) {
      const overlap = Math.min(last, cell + 1) - Math.max(first, cell);
      overlaps.push([Math.min(sourceSize - 1, Math.max(0, cell)), overlap / (last - first)]);
    }
    return overlaps;
  });
  const xCoordinates = coordinates(left, right);
  const yCoordinates = coordinates(top, bottom);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let light = 0;
      for (const [sourceY, verticalWeight] of yCoordinates[y]) {
        for (const [sourceX, horizontalWeight] of xCoordinates[x]) {
          light += grid[sourceY * sourceSize + sourceX] * verticalWeight * horizontalWeight;
        }
      }
      result[y * size + x] = light;
    }
  }
  return result;
}

export function fingerprintsForIndexCrops(rgba, width, height) {
  if (Math.min(width, height) < 16) return null;
  const grid = luminanceGrid(rgba, width, height, undefined, 64);
  if (Math.max(...grid) - Math.min(...grid) < 24) return null;
  const hashes = new Uint32Array(20);
  for (const [index, window] of cropWindows.entries()) {
    hashes.set(hashGrid(resampleGrid(grid, window)), 4 * index);
  }
  return hashes;
}

function reverseCrop([left, top, right, bottom]) {
  const width = right - left;
  const height = bottom - top;
  return [-left / width, -top / height, (1 - left) / width, (1 - top) / height];
}

function cropVerification(grid, [left, top, right, bottom], mirrored) {
  let hashes;
  return () => {
    hashes ??= cropWindows.map(([x0, y0, x1, y1]) => {
      if (mirrored) [x0, x1] = [1 - x1, 1 - x0];
      const area = [left + (right - left) * x0, top + (bottom - top) * y0,
        left + (right - left) * x1, top + (bottom - top) * y1];
      return hashGrid(resampleGrid(grid, area), mirrored);
    });
    return hashes;
  };
}

export function fingerprintsForSearch(rgba, width, height, { broad = false } = {}) {
  const grid = luminanceGrid(rgba, width, height);
  const queries = new Map();
  function add(view, options = {}, mirror = true, verify) {
    for (const mirrored of mirror ? [false, true] : [false]) {
      const hash = hashGrid(view, mirrored);
      const signature = options.cropAlignment ? `alignment:${hash.join(',')}` : hash.join(',');
      const previous = queries.get(signature);
      if (!previous || (options.penalty ?? 0) < (previous.penalty ?? 0)) {
        const key = { hash, ...options, mirrored };
        if (verify) key.verifyCrop = cropVerification(detailedGrid, verify, mirrored);
        queries.set(signature, key);
      }
    }
  }

  add(grid);
  if (Math.min(width, height) < 16 || Math.max(...grid) - Math.min(...grid) < 24) return [...queries.values()];
  const area = trimmedArea(rgba, width, height);
  if (area) {
    const trimmed = luminanceGrid(rgba, width, height, area);
    add(trimmed, { transform: 'Rand oder Textleiste entfernt', penalty: 2, maxSum: 26, maxEach: 18 });
  }
  for (const turns of [1, 2, 3]) add(rotatedGrid(grid, turns), rotated, broad);
  const detailedGrid = luminanceGrid(rgba, width, height, undefined, 64);
  const searchWindows = broad ? [...cropWindows, ...intermediateCropWindows] : cropWindows;
  for (const window of searchWindows) {
    add(resampleGrid(detailedGrid, window), { transform: 'Ausschnitt verglichen', indexedCrop: true, penalty: 4 }, true, window);
  }
  if (broad) {
    for (const window of alignmentWindows) {
      add(resampleGrid(detailedGrid, window), { transform: 'Ausschnitt verglichen', cropAlignment: true, penalty: 5 });
    }
  }
  const inset = .0625;
  const cropGuesses = [[inset, inset, 1 - inset, 1 - inset]];
  if (broad) {
    const outside = .125;
    const centered = .09375;
    cropGuesses.push(
      [centered, centered, 1 - centered, 1 - centered],
      [outside, inset, 1 - inset, 1 - outside], [inset, outside, 1 - outside, 1 - inset],
      [outside, 0, 1, 1], [0, 0, 1 - outside, 1], [0, outside, 1, 1], [0, 0, 1, 1 - outside],
    );
  }
  for (const guess of cropGuesses) {
    add(resampleGrid(detailedGrid, guess), cropped, true, guess);
    add(resampleGrid(detailedGrid, reverseCrop(guess)), padded);
  }
  return [...queries.values()];
}
