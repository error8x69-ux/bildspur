import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSearchService } from './search-service.mjs';
import { syncSearchSnapshot } from './search-snapshot.mjs';

const root = resolve(fileURLToPath(new URL('../site', import.meta.url)));
const args = process.argv.slice(2);
const port = Number(args.find(arg => /^\d+$/.test(arg)) ?? 4173);
const published = args.find(arg => arg.startsWith('--published='))?.slice('--published='.length);
const indexRoot = published ? resolve(root, '../data/search-snapshot') : root;
if (published) await syncSearchSnapshot(published, indexRoot);
const search = args.includes('--search') || published ? createSearchService(indexRoot) : undefined;
const types = { '.html': 'text/html', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };
createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    if (search && url.pathname === '/api/search') return await search.handle(request, response);
    const publicPath = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    const isIndex = /^\/(?:index-data|video-index-data)\/(?:manifest\.json|[pv]-[0-9a-f]{20}\.bin(?:\.(?:dx\.)?gz)?)$/.test(publicPath);
    const base = isIndex ? indexRoot : root;
    const path = resolve(base, `.${publicPath}`);
    if (!path.startsWith(base + sep) || !(await stat(path)).isFile()) throw new Error('Not found');
    const headers = { 'Content-Type': types[extname(path)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' };
    if (search && /^\/(?:index-data|video-index-data)\/manifest\.json$/.test(url.pathname)) headers['X-Bildspur-Search'] = '1';
    response.writeHead(200, headers);
    createReadStream(path).pipe(response);
  } catch {
    if (!response.headersSent) response.writeHead(404);
    response.end('Not found');
  }
}).listen(port, '127.0.0.1', () => console.log(`Bildspur: http://127.0.0.1:${port}/`));
