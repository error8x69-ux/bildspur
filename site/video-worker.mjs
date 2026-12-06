import { loadVideoPack } from './video-format.mjs';
import { compareMatches, prepareVideoQuery, rankVideoContainment } from './video-match.mjs';
import { scanIndexPacks } from './pack-search.mjs';

self.addEventListener('message', async ({ data: { query, packs, excluded = 0 } }) => {
  let results = [];
  let scanned = 0;
  let skipped = 0;
  try {
    const prepared = prepareVideoQuery(query);
    if (!prepared) throw new Error('Der Clip braucht mindestens vier nutzbare Einzelbilder mit unterscheidbaren Bildinhalten.');
    const coverage = await scanIndexPacks(packs, {
      load: loadVideoPack,
      rank: (view, pack, limit) => rankVideoContainment(view, prepared, [], { excluded, flags: pack.flags, limit }),
      compare: compareMatches,
      onProgress: update => {
        ({ scanned, skipped, results } = update);
        self.postMessage({ type: 'progress', processed: scanned + skipped, results });
      },
    });
    ({ scanned, skipped, results } = coverage);
    if (!scanned) throw new Error('Kein Video-Indexpaket konnte gelesen werden.');
    self.postMessage({ type: 'done', scanned, skipped, missing: skipped > 0, results });
  } catch (error) {
    self.postMessage({ type: 'error', message: error.message, scanned, results });
  }
});
