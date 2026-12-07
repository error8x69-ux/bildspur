const resultLimit = 36;
const progressInterval = 60;

function concurrentDownloads(maximum) {
  const device = globalThis.navigator;
  const connection = device?.connection;
  const limitedNetwork = connection?.saveData || /^(?:slow-2g|2g|3g)$/.test(connection?.effectiveType ?? '');
  const limitedMemory = (device?.deviceMemory ?? Infinity) <= 2;
  if (limitedNetwork || limitedMemory) return 2;
  const moderateDevice = (device?.deviceMemory ?? Infinity) <= 4 || (device?.hardwareConcurrency ?? Infinity) <= 4;
  return Math.min(maximum, moderateDevice ? 4 : maximum);
}

function mergeMatches(best, incoming, position, compare) {
  if (!incoming.length) return;
  const byId = new Map(best.map(item => [item.hit.id, item]));
  for (const hit of incoming) {
    const previous = byId.get(hit.id);
    const order = previous ? compare(hit, previous.hit) : -1;
    if (order < 0 || (order === 0 && position < previous.position)) byId.set(hit.id, { hit, position });
  }
  const ranked = [...byId.values()].sort((first, second) => compare(first.hit, second.hit));
  best.splice(0, best.length, ...ranked.slice(0, resultLimit));
}

export async function scanIndexPacks(packs, { searchPack, openLane, compare, priorityFile, maxDownloads = 4, onProgress }) {
  const queue = packs.map((pack, position) => ({ pack, position }));
  const priority = priorityFile ? queue.findIndex(({ pack }) => pack.file === priorityFile) : -1;
  if (priority > 0) queue.unshift(...queue.splice(priority, 1));

  const best = [];
  let scanned = 0;
  let skipped = 0;
  let firstPackError;
  let next = 0;
  let progressTimer;
  const report = () => {
    progressTimer = undefined;
    onProgress({ scanned, skipped, results: best.map(({ hit }) => hit) });
  };

  async function lane() {
    const worker = openLane?.();
    try {
      while (next < queue.length) {
        const { pack, position } = queue[next++];
        try {
          // A pack's first 36 distinct IDs suffice: every lower row already has 36 better IDs in that pack alone.
          const search = priorityFile && pack.file === priorityFile ? searchPack : worker?.search ?? searchPack;
          const matches = await search(pack, resultLimit);
          mergeMatches(best, matches, position, compare);
          scanned += pack.count;
        } catch (error) {
          firstPackError ??= error;
          skipped += pack.count;
        }
        progressTimer ??= setTimeout(report, progressInterval);
      }
    } finally {
      worker?.close();
    }
  }

  try {
    const lanes = Math.min(queue.length, concurrentDownloads(maxDownloads));
    await Promise.all(Array.from({ length: lanes }, lane));
  } finally {
    clearTimeout(progressTimer);
  }
  if (progressTimer !== undefined) report();
  return { scanned, skipped, firstPackError, results: best.map(({ hit }) => hit) };
}
