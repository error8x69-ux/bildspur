function openWorker(configuration, searchPack, WorkerClass) {
  let worker;
  let pending;
  function close() {
    worker?.terminate();
    worker = undefined;
    pending?.reject(new Error('Suchworker ist nicht verfügbar.'));
  }
  try {
    worker = new WorkerClass(new URL('pack-worker.mjs', import.meta.url), { type: 'module' });
    worker.addEventListener('message', ({ data }) => {
      if (Array.isArray(data?.matches)) pending?.resolve(data.matches);
      else if (typeof data?.error === 'string') pending?.reject(new Error(data.error));
      else close();
    });
    worker.addEventListener('messageerror', close);
    worker.addEventListener('error', event => {
      event.preventDefault();
      close();
    });
    worker.postMessage({ configuration });
  } catch {
    close();
    return undefined;
  }
  return {
    close,
    async search(pack, limit) {
      if (worker) {
        const response = new Promise((resolve, reject) => { pending = { resolve, reject }; });
        try {
          try { worker.postMessage({ pack, limit }); }
          catch { close(); }
          return await response;
        } catch (error) {
          if (worker) throw error;
        } finally {
          pending = undefined;
        }
      }
      return searchPack(pack, limit);
    },
  };
}

export function packSearchLanes(packs, configuration, searchPack, {
  device = globalThis.navigator, WorkerClass = globalThis.Worker,
} = {}) {
  let remaining = Math.min(4, (device?.hardwareConcurrency ?? 1) - 1);
  if (!WorkerClass || remaining < 2 || packs.length < 2 || device?.connection?.saveData ||
      (device?.deviceMemory ?? Infinity) <= 2) return undefined;
  const minimum = configuration.medium === 'image' ? 100_000 : 10_000;
  if (packs.reduce((total, pack) => total + pack.count, 0) < minimum) return undefined;
  const setup = configuration.medium === 'image' ? {
    ...configuration,
    queries: configuration.queries.map(query => {
      if (!query.verifyCrop) return query;
      const { verifyCrop, ...key } = query;
      return { ...key, cropVerification: verifyCrop() };
    }),
  } : configuration;
  return () => remaining-- > 0 ? openWorker(setup, searchPack, WorkerClass) : undefined;
}
