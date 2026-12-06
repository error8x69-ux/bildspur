import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cropRowBytes, encodeRows, fingerprint, queryHashesForRecord, rankRows, rowBytes } from '../site/fingerprint.mjs';
import { fingerprintsForIndexCrops, fingerprintsForSearch } from '../site/query-variants.mjs';

function raster(width, height, paint) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rgba.set(paint(x, y), (y * width + x) * 4);
  }
  return { rgba, width, height };
}

function pixel(image, x, y) {
  const start = (y * image.width + x) * 4;
  return image.rgba.subarray(start, start + 4);
}

function scene(seed) {
  return raster(128, 96, (x, y) => {
    const horizon = 32 + Math.sin(x / (8 + seed) + seed) * 12 + seed * 5;
    const island = Math.hypot((x - 46 - seed * 7) / 22, (y - 51 + seed * 5) / 16) < 1;
    const water = y > horizon;
    const shade = Math.sin(x * .21 + y * .11) * 8 + Math.cos(x * .06 - y * .39) * 8;
    const light = (island ? 92 : water ? 172 : 45) + shade;
    return [light + seed * 4, light + 28, light + (water ? 2 : 32), 255];
  });
}

const query = ({ rgba, width, height }) => fingerprintsForSearch(rgba, width, height, { broad: true });
function indexRow(id, { rgba, width, height }, expanded = false) {
  return { id, date: 0, hash: fingerprint(rgba, width, height), cropHashes: expanded ? fingerprintsForIndexCrops(rgba, width, height) : null };
}

test('matches an asymmetric padded canvas with a caption and a 90 degree rotation on the legacy index', () => {
  const original = scene(0);
  const index = encodeRows([indexRow(1, scene(4)), indexRow(12, original), indexRow(14, scene(8))]);
  const padded = raster(original.width + 19, original.height + 35, (x, y) => {
    if (x >= 12 && x < 12 + original.width && y >= 23 && y < 23 + original.height) return pixel(original, x - 12, y - 23);
    if (y > 5 && y < 18 && x > 17 && x < 92 && x % 13 < 9 && y % 6 < 3) return [65, 66, 75, 255];
    return [241, 238, 246, 255];
  });
  const rotated = raster(original.height, original.width, (x, y) => pixel(original, y, original.height - x - 1));
  assert.equal(rankRows(index, query(padded), [], { broad: true })[0]?.id, 12);
  assert.equal(rankRows(index, query(padded), [], { broad: true })[0]?.transform, 'Rand oder Textleiste entfernt');
  assert.equal(rankRows(index, query(rotated), [], { broad: true })[0]?.id, 12);
  assert.equal(rankRows(index, query(rotated), [], { broad: true })[0]?.transform, 'Gedreht');
});

test('shared partial views match an off-center crop in either direction', () => {
  const full = scene(1);
  const crop = raster(107, 80, (x, y) => pixel(full, x + 6, y + 12));
  const distractor = indexRow(40, scene(6), true);
  const fullIndex = encodeRows([distractor, indexRow(10, full, true)], { stride: cropRowBytes });
  const croppedIndex = encodeRows([distractor, indexRow(20, crop, true)], { stride: cropRowBytes });
  const options = { broad: true, stride: cropRowBytes };
  for (const [image, index, id] of [[crop, fullIndex, 10], [full, croppedIndex, 20]]) {
    const [match] = rankRows(index, query(image), [], options);
    assert.equal(match?.id, id);
    assert.equal(match?.transform, 'Ausschnitt verglichen');
  }
  const queriesFromOriginalPost = queryHashesForRecord(fullIndex, cropRowBytes, cropRowBytes);
  assert.equal(rankRows(croppedIndex, queriesFromOriginalPost, [], options)[0]?.id, 20);
});

test('recovers a crop between the index windows and aligns its mirrored copy', () => {
  const full = scene(0);
  const crop = raster(106, 80, (x, y) => pixel(full, x + 9, y + 14));
  const mirrored = raster(crop.width, crop.height, (x, y) => pixel(crop, crop.width - 1 - x, y));
  const distractor = indexRow(40, scene(6), true);
  const options = { broad: true, stride: cropRowBytes };
  const fullIndex = encodeRows([distractor, indexRow(10, full, true)], options);
  const cropIndex = encodeRows([distractor, indexRow(20, crop, true)], options);

  const [matchCrop] = rankRows(cropIndex, query(full), [], options);
  const [matchFull] = rankRows(fullIndex, query(mirrored), [], options);
  assert.equal(matchCrop?.id, 20);
  assert.equal(matchCrop?.transform, 'Ausschnitt verglichen');
  assert.equal(matchFull?.id, 10);
  assert.equal(matchFull?.mirrored, true);
});

test('keeps unextended rows and direct-match ordering compatible', () => {
  const image = scene(2);
  const legacy = indexRow(12, image);
  const upgraded = indexRow(12, image, true);
  const original = encodeRows([legacy]);
  const extended = encodeRows([upgraded], { stride: cropRowBytes });
  assert.deepEqual(new Uint8Array(extended.buffer, 0, rowBytes), new Uint8Array(original.buffer));
  const unextended = encodeRows([legacy], { stride: cropRowBytes });
  assert.equal(queryHashesForRecord(unextended, 0, cropRowBytes).length, 1);
  assert.deepEqual(rankRows(original, query(image), []), rankRows(extended, query(image), [], { stride: cropRowBytes }));
  assert.equal(rankRows(extended, query(image), [], { stride: cropRowBytes })[0]?.distance, 0);
});
