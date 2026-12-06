import { cropRowBytes, encodeRows, fingerprint, rankRows } from '../site/fingerprint.mjs';
import { fingerprintsForIndexCrops, fingerprintsForSearch } from '../site/query-variants.mjs';

const broad = process.argv.includes('--broad');
const seedOption = process.argv.find(argument => argument.startsWith('--seed='));
const corpusSeed = seedOption ? Number(seedOption.slice('--seed='.length)) : 0;
if (!Number.isInteger(corpusSeed) || corpusSeed < 0 || corpusSeed > 10000) throw new Error('Der Benchmark erwartet für --seed eine ganze Zahl zwischen 0 und 10000.');
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const fract = value => value - Math.floor(value);
const noise = (x, y, seed) => fract(Math.sin(127.1 * x + 311.7 * y + 74.7 * seed) * 43758.5453);

function raster(width, height, paint) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rgba.set(paint(x, y), 4 * (y * width + x));
  }
  return { rgba, width, height };
}

function pixel(image, x, y) {
  const i = 4 * (clamp(y, 0, image.height - 1) * image.width + clamp(x, 0, image.width - 1));
  return image.rgba.subarray(i, i + 4);
}

const palettes = [
  [[126, 181, 205], [58, 103, 88], [206, 166, 112], [41, 52, 65]],
  [[220, 181, 131], [119, 89, 73], [235, 204, 139], [50, 58, 57]],
  [[169, 196, 186], [62, 94, 125], [215, 227, 206], [97, 60, 69]],
  [[117, 132, 189], [74, 74, 100], [217, 134, 72], [43, 45, 59]],
  [[204, 210, 218], [99, 114, 110], [176, 183, 166], [45, 62, 73]],
  [[196, 163, 165], [104, 79, 107], [225, 203, 160], [64, 59, 62]],
];

function sceneAt(family, u, v, seed, position, tilt, size) {
  const x = u - position;
  const y = v - 0.5;
  const wave = Math.sin((u * 6 + seed * 0.31)) * 0.05 + Math.sin(u * 18 + tilt) * 0.03;
  switch (family) {
    case 0: { // Terrain and clouds.
      const horizon = 0.5 + tilt * 0.08 + wave + Math.sin(u * 10 + seed) * size * 0.23;
      if (v > horizon + 0.14 - x * 0.09) return 3;
      if (v > horizon) return 1;
      return v < 0.36 && Math.abs(y + 0.28 + x * 0.2) + Math.abs(x * 0.15) < size * 0.11 ? 2 : 0;
    }
    case 1: { // Skyline with windows and a moving foreground.
      const block = Math.floor(u * (9 + Math.round(size * 6)));
      const roof = 0.27 + noise(block, 0, seed) * 0.39;
      if (v < roof) return u > position + 0.20 && v < 0.18 + size * 0.1 ? 2 : 0;
      if (v > 0.83 - x * tilt * 0.09) return 3;
      return fract(u * 34) < 0.24 && fract(v * 27) < 0.25 && noise(Math.floor(u * 34), Math.floor(v * 27), seed) > 0.4 ? 2 : 1;
    }
    case 2: { // Still life on a table.
      const radius = Math.hypot(x, (y + tilt * 0.06) * 0.85);
      if (radius < size * 0.42) return Math.sin(x * 45 + y * seed) * Math.cos(y * 32 - tilt) > 0.34 ? 3 : 2;
      if (radius < size * 0.62) return 1;
      return v > 0.7 - x * tilt * 0.32 ? 3 : 0;
    }
    case 3: { // Interior perspective with furniture and openings.
      if (v > 0.54 + Math.abs(x) * 0.53 + tilt * x * 0.16) return fract(Math.atan2(x, v - 0.47) * 5 + seed) > 0.69 ? 1 : 3;
      if (Math.abs(x + 0.16) < size * 0.22 && v < 0.52 && v > 0.14 + tilt * 0.05) return fract(v * 20) < 0.24 ? 3 : 2;
      if (v > 0.35 && v < 0.62 && x > 0.03 && x < size * 0.84) return 1;
      return 0;
    }
    case 4: { // Screenshot-like panels, glyph rows and chart.
      if (v < 0.15 || u < 0.12 + tilt * 0.04) return 3;
      if (v < 0.65 && v > 0.23 && u > 0.28 && u < 0.89) {
        const height = 0.3 + noise(Math.floor(u * 22), 0, seed) * 0.28;
        return v > height && fract(u * 22) < 0.70 ? 2 : 0;
      }
      return fract(v * 26) < 0.27 && u < 0.24 + position * 0.5 ? 1 : 0;
    }
    default: { // Detailed geometric illustration.
      const distance = Math.abs(x * (0.8 + tilt * 0.1) + y) + Math.abs(x - y * seed * 0.06);
      if (distance < size * 0.56) return Math.hypot(x, y + wave) * 3 > size * (0.7 + wave) ? 2 : 3;
      return Math.sin(u * 18 + v * 20 + seed) > 0.32 ? 1 : 0;
    }
  }
}

function scene(family, palette, seed) {
  const colors = palettes[palette];
  const position = 0.30 + noise(0, 0, seed) * 0.40;
  const tilt = noise(0, 1, seed) * 2 - 1;
  const size = 0.25 + noise(0, 2, seed) * 0.30;
  const width = 114 + 6 * (family % 3);
  const height = 84 + 6 * (family % 2);
  return raster(width, height, (x, y) => {
    const u = (x + 0.5) / width;
    const v = (y + 0.5) / height;
    const part = sceneAt(family, u, v, seed, position, tilt, size);
    const lighting = 0.86 + u * tilt * 0.12 + v * 0.17 + Math.cos(u * 6 + v * 3 + part) * 0.05;
    const texture = (noise(x, y, seed) - 0.5) * 16 + Math.sin(x * 0.37 + y * 0.21 + part) * 4;
    return [...colors[part].map(component => component * lighting + texture), 255];
  });
}

function frame(image, top, bottom, left, right, color, decoration = false) {
  return raster(image.width + left + right, image.height + top + bottom, (x, y) => {
    if (x >= left && x < left + image.width && y >= top && y < top + image.height) return pixel(image, x - left, y - top);
    if (decoration && y > 3 && y < top - 4 && x > left + 6 && x < left + image.width * 0.7 && (x % 18) < 12 && (y % 7) < 3) return [64, 72, 81, 255];
    return color;
  });
}

function crop(image, id) {
  return raster(image.width - 20, image.height - 14, (x, y) => pixel(image, x + 5 + id % 9, y + 3 + id % 7));
}

const alternate = id => Math.floor(id / 2) % 2 === 1;

const edits = [
  ['Original', image => image],
  ['Horizontal gespiegelt', image => raster(image.width, image.height, (x, y) => pixel(image, image.width - 1 - x, y))],
  ['90° gedreht', (image, id) => raster(image.height, image.width, (x, y) => alternate(id) ?
    pixel(image, y, image.height - 1 - x) : pixel(image, image.width - 1 - y, x))],
  ['Heller oder dunkler Rahmen', (image, id) => frame(image, 6 + id % 8, 8 + id % 5, 6 + id % 12, 8 + id % 10, alternate(id) ? [15, 15, 15, 255] : [248, 246, 245, 255])],
  ['Screenshot mit Kopf- und Fußzeile', (image, id) => frame(image, 21 + corpusSeed * id % 7, 14 - corpusSeed * id % 5,
    8 + corpusSeed * id % 4, 8 + corpusSeed * id % 6, [236, 239, 244, 255], true)],
  ['Kleiner und quantisiert', image => raster(Math.floor(image.width * 0.48), Math.floor(image.height * 0.48), (x, y) => {
    const sx = Math.floor(x / 0.48);
    const sy = Math.floor(y / 0.48);
    const samples = [pixel(image, sx, sy), pixel(image, sx + 1, sy), pixel(image, sx, sy + 1), pixel(image, sx + 1, sy + 1)];
    return [0, 1, 2].map(channel => 9 * Math.round(samples.reduce((sum, item) => sum + item[channel], 0) / 36)).concat(255);
  })],
  ['Helligkeit und Farbstich', (image, id) => raster(image.width, image.height, (x, y) => {
    const [red, green, blue] = pixel(image, x, y);
    const gain = alternate(id) ? 0.79 : 1.16;
    return [red * gain + 12, green * gain + 6, blue * gain - 9, 255];
  })],
  ['Textaufkleber am Rand', image => raster(image.width, image.height, (x, y) => {
    if (x > image.width * 0.60 && y > image.height * 0.80 && y < image.height * 0.95) {
      return x % 10 < 6 && y % 8 < 3 ? [250, 250, 250, 255] : [22, 24, 25, 255];
    }
    return pixel(image, x, y);
  })],
  ['Abgeschnittenes Suchbild', crop],
];

// Reproduce rep0st's 6×6 area-resampled HSV descriptor over opaque RGB fixtures.
// This models its exact Euclidean ordering. OpenCV rounding and HNSW are not simulated.
function rep0stVector(image) {
  const { rgba, width, height } = image;
  const features = new Float64Array(108);
  for (let j = 0; j < 6; j++) {
    const top = j * height / 6;
    const bottom = (j + 1) * height / 6;
    for (let i = 0; i < 6; i++) {
      const left = i * width / 6;
      const right = (i + 1) * width / 6;
      const rgb = [0, 0, 0];
      for (let y = Math.floor(top); y < Math.ceil(bottom); y++) {
        for (let x = Math.floor(left); x < Math.ceil(right); x++) {
          const weight = (Math.min(bottom, y + 1) - Math.max(top, y)) * (Math.min(right, x + 1) - Math.max(left, x));
          for (let channel = 0; channel < 3; channel++) rgb[channel] += weight * rgba[4 * (y * width + x) + channel];
        }
      }
      const [red, green, blue] = rgb.map(value => value / (255 * (right - left) * (bottom - top)));
      const maximum = Math.max(red, green, blue);
      const chroma = maximum - Math.min(red, green, blue);
      let hue = 0;
      if (chroma > 0) {
        if (maximum === red) hue = (green - blue) / chroma;
        else if (maximum === green) hue = 2 + (blue - red) / chroma;
        else hue = 4 + (red - green) / chroma;
      }
      const position = j * 6 + i;
      features[position] = ((hue + 6) % 6) * (60 / 1020);
      features[position + 36] = maximum > 0 ? chroma / maximum : 0;
      features[position + 72] = maximum;
    }
  }
  return features;
}

function distance(first, second) {
  let squared = 0;
  for (let i = 0; i < first.length; i++) squared += (first[i] - second[i]) ** 2;
  return squared;
}

const database = [];
const originals = [];
const negatives = [];
for (let family = 0; family < 6; family++) {
  for (let palette = 0; palette < palettes.length; palette++) {
    const seed = 11 + family * 31 + palette * 13 + corpusSeed * 3571;
    const indexed = { id: database.length + 1, image: scene(family, palette, seed) };
    originals.push(indexed);
    database.push(indexed, { id: indexed.id + 1, image: scene(family, palette, seed + 1009) });
    negatives.push(scene(family, palette, seed + 2003));
  }
}

function prepareCorpus(items) {
  const rep0st = items.map(({ id, image }) => ({ id, vector: rep0stVector(image) }));
  const hashes = items.map(({ id, image }) => ({
    id, date: 0, hash: fingerprint(image.rgba, image.width, image.height),
    cropHashes: fingerprintsForIndexCrops(image.rgba, image.width, image.height),
  }));
  return { rep0st, rows: encodeRows(hashes), cropRows: encodeRows(hashes, { stride: cropRowBytes }) };
}

const fullCorpus = prepareCorpus(database);
const croppedCorpus = prepareCorpus(database.map(({ id, image }) => ({ id, image: crop(image, id) })));
const cases = edits.map(([label, query]) => ({ label, query, corpus: fullCorpus }));
cases.push({ label: 'Original zu indexiertem Ausschnitt', query: image => image, corpus: croppedCorpus });

const methods = {
  rep0st(image, corpus) {
    const query = rep0stVector(image);
    return corpus.rep0st.map(({ id, vector }) => ({ id, distance: distance(query, vector) }))
      .sort((a, b) => a.distance - b.distance || a.id - b.id);
  },
  before(image, corpus) {
    return rankRows(corpus.rows, fingerprint(image.rgba, image.width, image.height, true), [], { broad });
  },
  queryOnly(image, corpus) {
    return rankRows(corpus.rows, fingerprintsForSearch(image.rgba, image.width, image.height, { broad }), [], { broad });
  },
  shared(image, corpus) {
    return rankRows(corpus.cropRows, fingerprintsForSearch(image.rgba, image.width, image.height, { broad }), [], { broad, stride: cropRowBytes });
  },
};

const total = Object.fromEntries(Object.keys(methods).map(name => [name, [0, 0]]));
const statistics = cases.map(({ label, query, corpus }) => {
  const counts = Object.fromEntries(Object.keys(methods).map(method => [method, [0, 0]]));
  for (const { id, image } of originals) {
    const edited = query(image, id);
    for (const [method, search] of Object.entries(methods)) {
      const rank = search(edited, corpus).findIndex(result => result.id === id);
      if (rank === 0) counts[method][0]++;
      if (rank >= 0 && rank < 5) counts[method][1]++;
    }
  }
  for (const [method, values] of Object.entries(counts)) values.forEach((value, i) => { total[method][i] += value; });
  const summary = method => `${counts[method][0]}/${counts[method][1]}`;
  return {
    Änderung: label,
    'rep0st-Modell': summary('rep0st'),
    'Bildspur bisher': summary('before'),
    'Suchbild-Varianten': summary('queryOnly'),
    'Bildspur mit Teilansichten': summary('shared'),
  };
});

const formattedTotal = method => `${total[method][0]}/${total[method][1]}`;
statistics.push({
  Änderung: 'Alle Abfragen',
  'rep0st-Modell': formattedTotal('rep0st'),
  'Bildspur bisher': formattedTotal('before'),
  'Suchbild-Varianten': formattedTotal('queryOnly'),
  'Bildspur mit Teilansichten': formattedTotal('shared'),
});
console.log(`Top 1 / Top 5. ${originals.length} synthetische Vorlagen pro Änderung, ${database.length} Bilder pro Index, insgesamt ${originals.length * cases.length} Suchanfragen. Seed ${corpusSeed}.`);
console.log(broad ? 'Bildspur im weiteren Suchmodus.' : 'Bildspur im Standardsuchmodus.');
console.table(statistics);
const accepted = method => negatives.filter(image => methods[method](image, fullCorpus).length > 0).length;
console.log(`Suchanfragen ohne Indexvorlage mit mindestens einem Kandidaten. Bisher ${accepted('before')}/${negatives.length}, mit Suchbild-Varianten ${accepted('queryOnly')}/${negatives.length}, mit Teilansichten ${accepted('shared')}/${negatives.length}.`);
console.log('Das rep0st-Modell verwendet JavaScript-Flächenabtastung, die HSV-Metrik aus dem Quellcode und exakte euklidische Rangfolge auf diesem synthetischen Bestand.');
