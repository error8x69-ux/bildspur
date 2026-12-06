import { loadVideoPack } from './video-format.mjs';
import { prepareVideoQuery, rankVideoContainment } from './video-match.mjs';

self.addEventListener('message', async ({ data: { query, packs, excluded = 0 } }) => {
  const results = [];
  let scanned = 0;
  let skipped = 0;
  try {
    const prepared = prepareVideoQuery(query);
    if (!prepared) throw new Error('Der Clip braucht mindestens vier nutzbare Einzelbilder mit unterscheidbaren Bildinhalten.');
    for (let position = 0; position < packs.length; position += 2) {
      const group = packs.slice(position, position + 2);
      const loaded = await Promise.allSettled(group.map(loadVideoPack));
      for (const [index, item] of loaded.entries()) {
        const pack = group[index];
        if (item.status === 'fulfilled') {
          rankVideoContainment(item.value, prepared, results, { excluded, flags: pack.flags });
          scanned += pack.count;
        } else skipped += pack.count;
      }
      self.postMessage({ type: 'progress', processed: scanned + skipped, results });
    }
    if (!scanned) throw new Error('Kein Video-Indexpaket konnte gelesen werden.');
    self.postMessage({ type: 'done', scanned, skipped, missing: skipped > 0, results });
  } catch (error) {
    self.postMessage({ type: 'error', message: error.message, scanned, results });
  }
});
