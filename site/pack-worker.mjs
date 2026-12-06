import { loadPack, packStride } from './catalog.mjs';
import { rankRows } from './fingerprint.mjs';
import { loadVideoPack } from './video-format.mjs';
import { rankVideoContainment } from './video-match.mjs';

function prepareSearch({ medium, queries, query, broad, excluded }) {
  if (medium === 'video') {
    return async (pack, limit) => rankVideoContainment(await loadVideoPack(pack), query, [], { excluded, flags: pack.flags, limit });
  }
  const keys = queries.map(key => key.cropVerification ? {
    ...key, verifyCrop: () => key.cropVerification,
  } : key);
  return async (pack, limit) => rankRows(await loadPack(pack), keys, [], { broad, excluded, flags: pack.flags, stride: packStride(pack), limit });
}

let searchPack;
self.addEventListener('message', async ({ data: { configuration, pack, limit } }) => {
  if (configuration) {
    searchPack = prepareSearch(configuration);
    return;
  }
  try {
    self.postMessage({ matches: await searchPack(pack, limit) });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
});
