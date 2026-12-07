import { loadVideoPack } from './video-format.mjs';
import { compareMatches, prepareVideoQuery, rankVideoContainment, selectVideoPacks } from './video-match.mjs';
import { scanIndexPacks } from './pack-search.mjs';
import { packSearchLanes } from './parallel-search.mjs';
import { serverSearch as runServerSearch } from './server-search.mjs';

self.addEventListener('message', async ({ data: { query, packs, excluded = 0, serverSearch } }) => {
  let results = [];
  let scanned = 0;
  let skipped = 0;
  try {
    const prepared = prepareVideoQuery(query);
    if (!prepared) throw new Error('Der Clip braucht mindestens vier nutzbare Einzelbilder mit unterscheidbaren Bildinhalten.');
    if (serverSearch && await runServerSearch({ medium: 'video', excluded, files: packs.map(pack => pack.file),
      query: { durationMs: query.durationMs, hashes: Array.from(query.hashes) } }, message => self.postMessage(message))) return;
    const { packs: selected, filtered } = selectVideoPacks(packs, prepared);
    const searchPack = async (pack, limit) =>
      rankVideoContainment(await loadVideoPack(pack), prepared, [], { excluded, flags: pack.flags, limit });
    const coverage = await scanIndexPacks(selected, {
      searchPack,
      maxDownloads: 8,
      openLane: packSearchLanes(selected, { medium: 'video', query: prepared, excluded }, searchPack),
      compare: compareMatches,
      onProgress: update => {
        ({ skipped, results } = update);
        scanned = update.scanned + filtered;
        self.postMessage({ type: 'progress', processed: scanned + skipped, results });
      },
    });
    ({ skipped, results } = coverage);
    scanned = coverage.scanned + filtered;
    if (!scanned || (selected.length && !coverage.scanned)) throw new Error('Kein Video-Indexpaket konnte gelesen werden.');
    self.postMessage({ type: 'done', scanned, skipped, missing: skipped > 0, results });
  } catch (error) {
    self.postMessage({ type: 'error', message: error.message, scanned, results });
  }
});
