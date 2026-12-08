import { isPr0Flags, publicFlags } from '../site/pr0-flags.mjs';
import { previewId, thumbOrigin, validPreviewPath } from '../site/preview-paths.mjs';
import { createArchiveFetch } from './archive-pacer.mjs';
import { createPersonalAccess } from './catalog.mjs';

const imageType = /^image\/(?:jpeg|png|gif|webp|avif)$/i;
const maxBytes = 1024 ** 2;

export function createPreviewService(session, request = fetch, intervalMs = 500) {
  let resumeAt = 0;
  const pace = createArchiveFetch({ request, intervalMs, getResumeAt: () => resumeAt, onRateLimit(header) {
    const now = Date.now();
    const retry = header && (/^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header));
    resumeAt = Number.isSafeInteger(retry) && retry > now ? retry : now + 60_000;
  } });
  const accounts = new Map();
  return async (query, incoming, reply) => {
    const host = incoming.headers.host;
    if (incoming.method !== 'GET' || incoming.headers['sec-fetch-site'] !== 'same-origin' ||
        !/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(host ?? '')) { reply.writeHead(403).end(); return; }
    const id = Number(query.get('id'));
    const flags = Number(query.get('flags'));
    if (!previewId(id) || !isPr0Flags(flags)) { reply.writeHead(400).end(); return; }
    const cancel = new AbortController();
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(25_000)]);
    reply.once('close', () => cancel.abort());
    try {
      let state = accounts.get(flags);
      if (!state) {
        state = { access: createPersonalAccess(session, pace), verifiedUntil: 0 };
        accounts.set(flags, state);
      }
      const { access } = state;
      if (state.verifiedUntil <= Date.now()) {
        state.verifying ??= access.verify(AbortSignal.timeout(12_000), flags).then(() => {
          state.verifiedUntil = Date.now() + 60_000;
        }).finally(() => { state.verifying = undefined; });
        await state.verifying;
      }
      const url = new URL('https://pr0.app/api/items/get');
      url.search = new URLSearchParams({ id, flags: publicFlags | flags });
      const feed = await access.feed(url, signal);
      if (!feed.ok) { await feed.body?.cancel(); reply.writeHead(404).end(); return; }
      const { items } = await feed.json();
      const item = Array.isArray(items) && items.find(item => item?.id === id && item.flags === flags);
      if (!validPreviewPath(item?.thumb)) { reply.writeHead(404).end(); return; }
      const image = await access.image(new URL(item.thumb, thumbOrigin), flags, signal, 'image/*', true);
      const type = image.headers.get('content-type')?.split(';', 1)[0];
      if (!image.ok || !image.body || !imageType.test(type ?? '') || Number(image.headers.get('content-length')) > maxBytes) {
        await image.body?.cancel(); reply.writeHead(404).end(); return;
      }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of image.body) {
        bytes += chunk.byteLength;
        if (bytes > maxBytes) break;
        chunks.push(chunk);
      }
      if (!bytes || bytes > maxBytes) { reply.writeHead(404).end(); return; }
      reply.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' }).end(Buffer.concat(chunks));
    } catch { if (!reply.destroyed) reply.writeHead(404).end(); }
  };
}
