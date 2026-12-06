export const rawOrigin = 'https://raw.githubusercontent.com';
const repositoryName = /^([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/((?!\.{1,2}$)[a-z0-9_.-]{1,100})$/i;
const commitHash = /^[a-f0-9]{40}$/;
const indexDirectory = /\/(index-data|video-index-data)\/$/;
const packFilename = /^[pv]-[a-f0-9]{20}\.bin$/;
const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

export function validGzipSize(pack, unpackedBytes) {
  return pack.gzipBytes === undefined || (Number.isInteger(pack.gzipBytes) && pack.gzipBytes > 0 && pack.gzipBytes < unpackedBytes);
}

export function transportName(pack) {
  if (pack.delta === true) return `${pack.file}.dx.gz`;
  return pack.gzipBytes === undefined ? pack.file : `${pack.file}.gz`;
}

export function pagesRepository(site) {
  const root = new URL('.', site);
  const suffix = '.github.io';
  if (root.protocol !== 'https:' || root.port || root.username || root.password || !root.hostname.endsWith(suffix)) return;
  const owner = root.hostname.slice(0, -suffix.length);
  const project = root.pathname === '/' ? root.hostname : root.pathname.slice(1, -1);
  const repository = `${owner}/${project}`;
  if (repositoryName.test(repository)) return repository.toLowerCase();
}

export function validPackRemote(pack, localRoot) {
  const remote = pack?.remote;
  if (remote === undefined) return true;
  if (typeof remote?.repository !== 'string' || typeof remote.revision !== 'string' || !commitHash.test(remote.revision)) return false;
  if (!repositoryName.test(remote.repository)) return false;

  const root = new URL('.', localRoot);
  if (!indexDirectory.test(root.pathname) || root.username || root.password) return false;
  if (root.protocol === 'file:' || ((root.protocol === 'http:' || root.protocol === 'https:') && localHosts.has(root.hostname))) {
    return true;
  }
  return pagesRepository(new URL('../', root)) === remote.repository.toLowerCase();
}

export function packTransportUrl(pack, localRoot) {
  if (!packFilename.test(pack?.file) || !validPackRemote(pack, localRoot)) {
    throw new Error('Das Indexpaket hat einen ungültigen Speicherort.');
  }
  const name = transportName(pack);
  if (!pack.remote) return new URL(name, localRoot);
  const directory = indexDirectory.exec(new URL('.', localRoot).pathname)[1];
  return new URL(`${pack.remote.repository}/${pack.remote.revision}/${directory}/${name}`, `${rawOrigin}/`);
}

function retryDelay(response) {
  const header = response.headers.get('retry-after');
  if (!header) return 300;
  const milliseconds = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(milliseconds) ? Math.max(300, milliseconds) : 300;
}

export async function fetchIndexPack(url, cache, decode) {
  const remote = url.origin === rawOrigin;
  for (let retries = remote ? 1 : 0; ; retries--) {
    let response;
    try {
      const options = { cache, signal: AbortSignal.timeout(remote ? 180000 : 20000) };
      if (remote) Object.assign(options, { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
      response = await fetch(url, options);
      if (response.ok) return await decode(response);
    } catch (error) {
      if (!retries || !(error instanceof TypeError || error.name === 'TimeoutError' || error.name === 'AbortError')) throw error;
      await new Promise(resolve => setTimeout(resolve, 300));
      continue;
    }

    const delay = retryDelay(response);
    if (!retries || (response.status !== 429 && response.status < 500) || delay > 3000) {
      throw new Error(`Indexpaket fehlt (HTTP ${response.status}).`);
    }
    await response.body?.cancel().catch(() => {});
    await new Promise(resolve => setTimeout(resolve, delay));
  }
}

async function readUpTo(stream, size, allowShort = false) {
  const reader = stream.getReader();
  const result = new Uint8Array(size);
  let written = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (written + value.byteLength > size) throw new Error('Indexdatei ist größer als im Manifest angegeben.');
      result.set(value, written);
      written += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (!allowShort && written !== size) throw new Error('Indexdatei ist unvollständig.');
  return result.subarray(0, written);
}

export async function readIndexBytes(response, size, compressed = false) {
  if (!compressed) {
    if (response.body) return (await readUpTo(response.body, size)).buffer;
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength !== size) throw new Error('Indexdatei ist unvollständig.');
    return bytes;
  }
  let stream = response.body;
  if (!stream) throw new Error('Komprimierte Indexdatei ist leer.');
  // Fetch removes HTTP content coding. A gzip file may still be the HTTP payload.
  if (response.headers.get('content-encoding')?.toLowerCase() === 'gzip') {
    const bytes = await readUpTo(stream, size, true);
    if (bytes.length === size) return bytes.buffer;
    stream = new Blob([bytes]).stream();
  }
  return (await readUpTo(stream.pipeThrough(new DecompressionStream('gzip')), size)).buffer;
}
