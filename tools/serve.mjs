import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSearchService } from './search-service.mjs';
import { syncSearchSnapshot } from './search-snapshot.mjs';
import { createPreviewService } from './preview-service.mjs';
import { pagesRepository, rawOrigin } from '../site/pack-transport.mjs';

const root = resolve(fileURLToPath(new URL('../site', import.meta.url)));
const args = process.argv.slice(2);
const port = Number(args.find(arg => /^\d+$/.test(arg)) ?? 4173);
const published = args.find(arg => arg.startsWith('--published='))?.slice('--published='.length);
const indexRoot = published ? resolve(root, '../data/search-snapshot') : root;
if (published) await syncSearchSnapshot(published, indexRoot);
const publishedRepository = published && pagesRepository(new URL(published.endsWith('/') ? published : `${published}/`));
const search = args.includes('--search') || published ? createSearchService(indexRoot) : undefined;
const previewSession = process.env.BILDSPUR_PREVIEW_SESSION;
delete process.env.BILDSPUR_PREVIEW_SESSION;
const preview = previewSession ? createPreviewService(previewSession) : undefined;
const types = { '.html': 'text/html', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };
createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    if (search && url.pathname === '/api/search') return await search.handle(request, response);
    if (preview && url.pathname === '/api/preview') return await preview(url.searchParams, request, response);
    const publicPath = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    if (publishedRepository && /^\/result-previews\/\d{1,6}\.json$/.test(publicPath)) {
      const source = new URL(`${publishedRepository}/refs/heads/bildspur-data-catalog${publicPath}`, `${rawOrigin}/`);
      const previews = await fetch(source, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000) });
      if (!previews.ok) { await previews.body?.cancel(); response.writeHead(404).end(); return; }
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
      response.end(await previews.text());
      return;
    }
    const isIndex = /^\/(?:index-data|video-index-data)\/(?:manifest\.json|[pv]-[0-9a-f]{20}\.bin(?:\.(?:dx\.)?gz)?)$/.test(publicPath);
    const base = isIndex ? indexRoot : root;
    const path = resolve(base, `.${publicPath}`);
    if (!path.startsWith(base + sep) || !(await stat(path)).isFile()) throw new Error('Not found');
    const headers = { 'Content-Type': types[extname(path)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' };
    if (search && /^\/(?:index-data|video-index-data)\/manifest\.json$/.test(url.pathname)) headers['X-Bildspur-Search'] = '1';
    if (preview && /^\/(?:index-data|video-index-data)\/manifest\.json$/.test(url.pathname)) headers['X-Bildspur-Local-Previews'] = '1';
    response.writeHead(200, headers);
    createReadStream(path).pipe(response);
  } catch {
    if (!response.headersSent) response.writeHead(404);
    response.end('Not found');
  }
}).listen(port, '127.0.0.1', () => console.log(`Bildspur: http://127.0.0.1:${port}/`));
