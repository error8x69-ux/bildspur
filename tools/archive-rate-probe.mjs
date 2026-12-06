const phases = [
  { requestsPerSecond: 2, until: 360_000 },
  { requestsPerSecond: 3, until: 840_000 },
];

const duration = phases.at(-1).until;
export const archiveRateProbeSeconds = duration / 1000;

function phaseIndex(elapsed) {
  const index = phases.findIndex(phase => elapsed < phase.until);
  return index < 0 ? phases.length - 1 : index;
}

function medium(input) {
  const { hostname } = URL.parse(input instanceof Request ? input.url : input) ?? {};
  if (hostname === 'pr0.app') return 'api';
  if (hostname === 'img.pr0.app') return 'images';
  if (hostname === 'vid.pr0.app' || (hostname?.startsWith('vid-') && hostname.endsWith('.pr0.app'))) return 'videos';
  return 'other';
}

export function createArchiveRateProbe({ request = fetch, clock = () => performance.now(), report = console.log } = {}) {
  let startedAt;
  let limitedAt;
  let summary;
  const counts = phases.map(() => ({
    starts: 0, pending: 0, timeouts: 0, canceled: 0, errors: 0,
    media: { api: 0, images: 0, videos: 0, other: 0 }, statuses: new Map(), headerDelays: [],
  }));

  return {
    start() { startedAt ??= clock(); },
    intervalMs() {
      const elapsed = startedAt === undefined ? 0 : clock() - startedAt;
      return 1000 / phases[phaseIndex(elapsed)].requestsPerSecond;
    },
    async request(input, options) {
      if (startedAt === undefined || limitedAt !== undefined || summary) return request(input, options);
      const dispatchTime = clock();
      const elapsed = dispatchTime - startedAt;
      if (elapsed >= duration) return request(input, options);

      const count = counts[phaseIndex(elapsed)];
      count.starts++;
      count.pending++;
      count.media[medium(input)]++;

      try {
        const response = await request(input, options);
        const headersAt = clock();
        count.statuses.set(response.status, (count.statuses.get(response.status) ?? 0) + 1);
        count.headerDelays.push(headersAt - dispatchTime);
        if (response.status === 429) limitedAt ??= headersAt;
        return response;
      } catch (error) {
        if (error?.name === 'TimeoutError' || error?.cause?.code === 'UND_ERR_CONNECT_TIMEOUT') count.timeouts++;
        else if (options?.signal?.aborted || error?.name === 'AbortError') count.canceled++;
        else count.errors++;
        throw error;
      } finally {
        count.pending--;
      }
    },
    finish() {
      if (summary) return summary;
      const elapsed = startedAt === undefined ? 0 : Math.min(limitedAt ?? clock(), startedAt + duration) - startedAt;
      const results = phases.map(({ requestsPerSecond, until }, index) => {
        const from = phases[index - 1]?.until ?? 0;
        const seconds = Math.max(0, Math.min(elapsed, until) - from) / 1000;
        const { starts, pending, timeouts, canceled, errors, media, statuses, headerDelays } = counts[index];
        const delays = headerDelays.toSorted((a, b) => a - b);
        return {
          requestsPerSecond, seconds, complete: elapsed >= until, starts,
          measuredRate: seconds > 0 ? starts / seconds : null,
          pending, timeouts, canceled, errors, media: { ...media }, statuses: Object.fromEntries(statuses),
          headerP95Ms: delays[Math.ceil(delays.length * 0.95) - 1] ?? null,
        };
      });
      summary = { started: startedAt !== undefined, rateLimited: limitedAt !== undefined, phases: results };
      if (!summary.started) {
        report('Die Messung der Archivabrufrate wurde nicht gestartet.');
        return summary;
      }

      report('Gemessene Archivabrufe im aktuellen Lauf');
      for (const phase of results) {
        if (!phase.seconds && !phase.starts) continue;
        const statuses = Object.entries(phase.statuses).map(([code, count]) => `HTTP ${code}: ${count}`).join(', ');
        const rate = phase.measuredRate?.toFixed(2) ?? '–';
        report(`Ziel ${phase.requestsPerSecond}/s · ${phase.seconds.toFixed(1)} s · ${phase.starts} Starts · gemessen ${rate}/s${phase.complete ? '' : ' · Phase verkürzt'}`);
        const { api, images, videos, other } = phase.media;
        report(`API ${api}, Bilder ${images}, Videos ${videos}, sonstige ${other}. ${statuses || 'Keine HTTP-Antworten'}. Zeitlimit ${phase.timeouts}, Abbruch ${phase.canceled}, Fehler ${phase.errors}, offen ${phase.pending}.`);
        if (phase.headerP95Ms !== null) report(`95. Perzentil bis zu den HTTP-Headern: ${Math.round(phase.headerP95Ms)} ms.`);
      }
      if (summary.rateLimited) report('Die Messung endete bei HTTP 429.');
      return summary;
    },
  };
}
