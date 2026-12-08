import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { cropRowBytes, format, rowBytes } from '../site/fingerprint.mjs';
import { packTransportUrl, readIndexBytes, transportName, validGzipSize } from '../site/pack-transport.mjs';
import { decodeVideoDelta } from '../site/video-delta.mjs';
import { validateVideoCatalog } from '../site/video-format.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const storageFile = 'storage-state.json';
const storageFormat = 'bildspur-raw-index-1';
const catalogBranch = 'bildspur-data-catalog';
const stagedCatalogBranch = `${catalogBranch}-staged`;
const catalogFile = 'catalog.json';
const catalogFormat = 'bildspur-published-index-1';
const shardLimit = 320 * 1024 ** 2;
const publishConcurrency = 3;
const pageLimit = 1_000_000_000;
const branchPrefix = 'refs/heads/';
const mountPattern = /^bildspur-data-(?:image|video)-[0-7]$/;
const revisionPattern = /^[a-f0-9]{40}$/;
const repositoryPattern = /^([a-z\d][a-z\d-]{0,38})\/((?!\.{1,2}$)[a-z\d_.-]{1,100})$/i;
const exec = promisify(execFile);

const catalogs = [
  { directory: 'index-data', kind: 'image', filePattern: /^p-([a-f0-9]{20})\.bin$/ },
  { directory: 'video-index-data', kind: 'video', filePattern: /^v-([a-f0-9]{20})\.bin$/ },
];

function readPreviewFiles(dist) {
  const directory = resolve(dist, 'result-previews');
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(directory).filter(name => /^\d{1,6}\.json$/.test(name)).map(name => {
    const file = resolve(directory, name);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 4 * 1024 ** 2) throw new Error('Ungültige Vorschaudatei.');
    return { file, path: `result-previews/${name}` };
  });
}

function assertRepository(repository) {
  const parsed = repositoryPattern.exec(repository);
  if (!parsed) throw new Error('Das GitHub-Repository für die Indexpakete ist ungültig.');
  return parsed;
}

function readCatalog(dist, { directory, kind, filePattern }) {
  const path = resolve(dist, directory);
  if (!lstatSync(path).isDirectory()) throw new Error(`Ungültiger Indexordner: ${directory}.`);
  const manifestPath = resolve(path, 'manifest.json');
  if (!lstatSync(manifestPath).isFile()) throw new Error(`Das Manifest für ${directory} fehlt.`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (kind === 'video') validateVideoCatalog(manifest);
  else if (manifest.format !== format || !Array.isArray(manifest.packs) ||
      manifest.packs.reduce((sum, pack) => sum + pack.count, 0) !== manifest.count) {
    throw new Error('Das Bildmanifest ist ungültig.');
  }
  const names = new Set(['manifest.json']);
  const files = manifest.packs.map(pack => {
    const digest = filePattern.exec(pack.file)?.[1];
    const stride = pack.rowBytes ?? rowBytes;
    const size = kind === 'video' ? pack.bytes : pack.count * stride;
    if (!digest || pack.remote !== undefined || !Number.isInteger(pack.count) || pack.count < 1 ||
        ![rowBytes, cropRowBytes].includes(stride) || !validGzipSize(pack, size) ||
        !Number.isInteger(size) || size <= 0 || size > 8 * 1024 ** 2 ||
        (pack.delta !== undefined && (pack.delta !== true || kind !== 'video' || !pack.gzipBytes))) {
      throw new Error(`Ungültiges Paket im Export für ${directory}.`);
    }
    const name = transportName(pack);
    if (names.has(name)) throw new Error(`Doppeltes Indexpaket: ${name}.`);
    names.add(name);
    const file = resolve(path, name);
    const stats = lstatSync(file);
    const bytes = pack.gzipBytes ?? size;
    if (!stats.isFile() || stats.size !== bytes) throw new Error(`Ungültige Dateigröße für ${name}.`);
    const shard = `bildspur-data-${kind}-${Number.parseInt(digest[0], 16) % 8}`;
    return { file, path: `${directory}/${name}`, shard, digest, size, bytes, pack };
  });
  if (readdirSync(path).some(name => !names.has(name))) throw new Error(`Unerwartete Datei im Indexordner ${directory}.`);
  return { manifest, manifestPath, files };
}

async function checkPack(response, { digest, size, pack }) {
  const decoded = await readIndexBytes(response, size, pack.gzipBytes !== undefined);
  const original = pack.delta ? decodeVideoDelta(decoded) : new Uint8Array(decoded);
  if (createHash('sha256').update(original).digest('hex').slice(0, 20) !== digest) {
    throw new Error(`Prüfsumme für ${pack.file} stimmt nicht.`);
  }
}

function collectShards(files) {
  const shards = new Map();
  for (const file of files) {
    const shard = shards.get(file.shard) ?? { bytes: 0, files: [] };
    shard.files.push(file);
    shard.bytes += file.bytes;
    if (shard.bytes > shardLimit) throw new Error(`Der Indexzweig ${file.shard} überschreitet das Limit von 320 MiB.`);
    shards.set(file.shard, shard);
  }
  return shards;
}

function removeTemporaryDirectory(path, parent, prefix) {
  if (dirname(resolve(path)) === parent && basename(path).startsWith(prefix)) {
    rmSync(path, { recursive: true, force: true });
  }
}

export function gitStore(path, remote) {
  const identity = {
    GIT_AUTHOR_NAME: 'Bildspur',
    GIT_AUTHOR_EMAIL: 'bildspur@users.noreply.github.com',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
    GIT_COMMITTER_NAME: 'Bildspur',
    GIT_COMMITTER_EMAIL: 'bildspur@users.noreply.github.com',
    GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
    GIT_TERMINAL_PROMPT: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
  };
  const settings = [`--git-dir=${path}`, '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential'];
  const options = { encoding: 'utf8', windowsHide: true, timeout: 5 * 60 * 1000, maxBuffer: 8 * 1024 ** 2 };
  function run(args, action, { input, index, configure = true } = {}) {
    const result = spawnSync('git', [...(configure ? settings : []), ...args], {
      ...options,
      env: { ...process.env, ...identity, ...(index ? { GIT_INDEX_FILE: index } : {}) },
      input,
    });
    if (result.status !== 0) throw new Error(`Git ist fehlgeschlagen: ${action}.`);
    return result.stdout.trim();
  }
  async function network(args, action) {
    try {
      const { stdout } = await exec('git', [...settings, ...args], { ...options, env: { ...process.env, ...identity } });
      return stdout.trim();
    } catch {
      throw new Error(`Git ist fehlgeschlagen: ${action}.`);
    }
  }
  run(['init', '--bare', '--object-format=sha1', path], 'temporäres Paket-Repository anlegen', { configure: false });
  return {
    async refs() {
      const output = await network(['ls-remote', '--heads', remote, `${branchPrefix}bildspur-data-*`], 'Indexzweige lesen');
      return new Map(output ? output.split(/\r?\n/).map(line => {
        const [revision, ref] = line.split('\t');
        return [ref.slice(branchPrefix.length), revision];
      }) : []);
    },
    prepare(name, entries) {
      const index = resolve(path, `index-${name}`);
      const hashes = run(['hash-object', '-w', '--no-filters', '--stdin-paths'], 'Indexdateien erfassen',
        { input: entries.map(entry => entry.file.replaceAll('\\', '/')).join('\n') + '\n' }).split(/\r?\n/);
      if (hashes.length !== entries.length || hashes.some(hash => !revisionPattern.test(hash))) {
        throw new Error('Git liefert unvollständige Prüfsummen für die Indexdateien.');
      }
      run(['update-index', '--index-info'], 'Indexbaum erzeugen',
        { index, input: entries.map((entry, i) => `100644 ${hashes[i]}\t${entry.path}\n`).join('') });
      const tree = run(['write-tree'], 'Indexbaum speichern', { index });
      // Reusing the same tree also reuses its commit and raw URLs.
      return run(['commit-tree', tree, '-m', 'Bildspur-Indexpakete'], 'Indexrevision erzeugen');
    },
    async read(name, revision, file) {
      await network(['fetch', '--depth=1', '--no-tags', remote, `${branchPrefix}${name}`], 'veröffentlichten Indexstand laden');
      return run(['show', `${revision}:${file}`], 'veröffentlichten Indexstand lesen');
    },
    async retain(source, target, revision, previous) {
      await network(['fetch', '--depth=1', '--no-tags', remote, `${branchPrefix}${source}`], 'aktuelle Revision zur Sicherung lesen');
      await this.push(target, revision, previous);
    },
    async push(name, revision, previous) {
      const ref = `${branchPrefix}${name}`;
      await network(['push', `--force-with-lease=${ref}:${previous ?? ''}`, remote, `${revision}:${ref}`], `Indexzweig ${name} schreiben`);
    },
  };
}

async function deployedMounts(site, repository, request) {
  const freshness = randomUUID();
  const publishedFile = (name) => {
    const url = new URL(name, site);
    url.searchParams.set('publication-check', freshness);
    return request(url, {
      cache: 'no-store', credentials: 'omit', redirect: 'error',
      headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(15000),
    });
  };
  const response = await publishedFile(storageFile);
  if (response.status === 404) {
    const published = await Promise.all(catalogs.map(async ({ directory }) => {
      const catalog = await publishedFile(`${directory}/manifest.json`);
      if (catalog.status === 404) return null;
      if (!catalog.ok) throw new Error(`Das aktuell veröffentlichte Manifest ist nicht erreichbar (HTTP ${catalog.status}).`);
      return catalog.json();
    }));
    if (published.some(manifest => manifest && (!Array.isArray(manifest.packs) || manifest.packs.some(pack => pack.remote)))) {
      throw new Error('Die aktiven Indexrevisionen konnten nicht ermittelt werden.');
    }
    return {};
  }
  if (!response.ok) throw new Error(`Der aktuell veröffentlichte Indexzustand ist nicht erreichbar (HTTP ${response.status}).`);
  return storageMounts(await response.json(), repository);
}

function storageMounts(state, repository) {
  if (state?.format !== storageFormat || typeof state.repository !== 'string' ||
      state.repository.toLowerCase() !== repository.toLowerCase() ||
      !state.mounts || Array.isArray(state.mounts) || typeof state.mounts !== 'object' ||
      !Object.entries(state.mounts).every(([name, revision]) => mountPattern.test(name) && revisionPattern.test(revision))) {
    throw new Error('Der aktuell veröffentlichte Indexzustand ist ungültig.');
  }
  return state.mounts;
}

function revisionRef(refs, name, revision) {
  return [name, `${name}-pages`, `${name}-previous`, `${name}-last`].find(ref => refs.get(ref) === revision);
}

async function retainPagesRevision(git, refs, name, revision) {
  const fallback = `${name}-pages`;
  const previous = refs.get(fallback);
  if (revision && revision !== previous) await git.retain(revisionRef(refs, name, revision), fallback, revision, previous);
}

async function retainRollingRevisions(git, refs, name, live) {
  const previous = `${name}-previous`;
  const last = `${name}-last`;
  const backup = refs.get(previous);
  if (!live || live === backup) return;
  const source = revisionRef(refs, name, live);
  const recent = refs.get(last);
  // Keep the prior live revision for browsers that loaded the preceding directory.
  if (backup && source !== last && recent !== backup) {
    await git.retain(previous, last, backup, recent);
  }
  await git.retain(source, previous, live, backup);
}

async function verifyRemote(url, site, request, wait, check, description) {
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const response = await request(url, {
        cache: 'no-store', credentials: 'omit', redirect: 'error', headers: { Origin: site.origin },
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const allowed = response.headers.get('access-control-allow-origin');
      if (allowed !== '*' && allowed !== site.origin) throw new Error('Browserzugriff vom Pages-Ursprung fehlt');
      await check(response);
      return;
    } catch (error) {
      if (attempt === 7) throw new Error(`Rohdaten für ${description} sind nicht abrufbar: ${error.message}.`);
      await wait(3000);
    }
  }
}

function verifyShard(file, repository, revision, site, request, wait) {
  const root = new URL(`${file.path.split('/')[0]}/`, site);
  const url = packTransportUrl({ ...file.pack, remote: { repository, revision } }, root);
  return verifyRemote(url, site, request, wait, response => checkPack(response, file), file.shard);
}

async function publishCatalog(git, refs, scratch, state, images, videos, previews, site, request, wait) {
  const file = resolve(scratch, catalogFile);
  const content = `${JSON.stringify({ format: catalogFormat, images, videos, storage: state })}\n`;
  writeFileSync(file, content);
  const revision = git.prepare(catalogBranch, [{ file, path: catalogFile }, ...previews]);
  const previous = refs.get(catalogBranch);
  if (revision !== previous) {
    const url = new URL(`https://raw.githubusercontent.com/${state.repository}/${revision}/${catalogFile}`);
    const staged = refs.get(stagedCatalogBranch);
    if (revision !== staged) await git.push(stagedCatalogBranch, revision, staged);
    await verifyRemote(url, site, request, wait, async response => {
      if (await response.text() !== content) throw new Error('Das öffentliche Indexverzeichnis hat sich verändert');
    }, catalogBranch);
    if (previews.length) {
      const sample = previews[0];
      const previewUrl = new URL(`https://raw.githubusercontent.com/${state.repository}/${revision}/${sample.path}`);
      await verifyRemote(previewUrl, site, request, wait, async response => {
        if (await response.text() !== readFileSync(sample.file, 'utf8')) throw new Error('Vorschaudatei ist unvollständig.');
      }, sample.path);
    }
    await git.push(catalogBranch, revision, previous);
  }
  return revision;
}

export async function publishIndex({
  dist, repository, site, request = fetch, wait = delay, makeStore = gitStore,
}) {
  const [, owner, repo] = assertRepository(repository);
  const host = `${owner.toLowerCase()}.github.io`;
  const defaultSite = repo.toLowerCase() === host ? `https://${host}/` : `https://${host}/${repo}/`;
  const pages = new URL(site?.trim() || defaultSite);
  if (pages.protocol !== 'https:' || pages.username || pages.password || pages.search || pages.hash) {
    throw new Error('Die Pages-Adresse für die Indexveröffentlichung ist ungültig.');
  }
  if (!pages.pathname.endsWith('/')) pages.pathname += '/';
  if (!lstatSync(dist).isDirectory()) throw new Error('Das statische Ausgabeverzeichnis ist ungültig.');
  const built = catalogs.map(catalog => readCatalog(dist, catalog));
  const files = built.flatMap(catalog => catalog.files);
  const shards = collectShards(files);
  const mounts = {};
  const base = resolve(tmpdir());
  const scratch = shards.size ? mkdtempSync(join(base, 'bildspur-index-')) : undefined;
  let git;
  let refs;
  let catalogRevision;

  try {
    if (scratch) {
      for (const file of files) await checkPack(new Response(readFileSync(file.file)), file);
      const active = await deployedMounts(pages, repository, request);
      const remote = `https://github.com/${repository}.git`;
      git = makeStore(resolve(scratch, 'refs.git'), remote);
      refs = await git.refs();
      const previousCatalog = refs.get(catalogBranch);
      let live = active;
      if (previousCatalog) {
        const snapshot = JSON.parse(await git.read(catalogBranch, previousCatalog, catalogFile));
        if (snapshot?.format !== catalogFormat) throw new Error('Das veröffentlichte Indexverzeichnis ist ungültig.');
        live = storageMounts(snapshot.storage, repository);
      }
      for (const [name, revision] of [...Object.entries(active), ...Object.entries(live)]) {
        if (!revisionRef(refs, name, revision)) {
          throw new Error(`Die veröffentlichte Indexrevision ${name} ist im Daten-Repository nicht gesichert.`);
        }
      }
      async function publishShard([name, shard]) {
        const path = resolve(scratch, `${name}.git`);
        try {
          const git = makeStore(path, remote);
          const revision = git.prepare(name, shard.files);
          const head = refs.get(name);
          if (head !== revision) {
            await retainPagesRevision(git, refs, name, active[name]);
            await retainRollingRevisions(git, refs, name, live[name]);
            await git.push(name, revision, head);
          }
          return revision;
        } finally {
          removeTemporaryDirectory(path, scratch, name);
        }
      }
      const entries = [...shards];
      for (let offset = 0; offset < entries.length; offset += publishConcurrency) {
        const batch = entries.slice(offset, offset + publishConcurrency);
        // Finish in-flight operations before cleaning up the staging directory on error.
        const results = await Promise.allSettled(batch.map(publishShard));
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
        for (const [index, [name]] of batch.entries()) mounts[name] = results[index].value;
      }
      await Promise.all([...shards.values()].map(({ files: shardFiles }) => {
        const smallest = shardFiles.reduce((first, second) => first.bytes <= second.bytes ? first : second);
        return verifyShard(smallest, repository, mounts[smallest.shard], pages, request, wait);
      }));
    }

    const state = { format: storageFormat, repository, mounts };
    for (const file of files) file.pack.remote = { repository, revision: mounts[file.shard] };
    const writes = [
      ...built.map(({ manifestPath, manifest }) => [manifestPath, manifest]),
      [resolve(dist, storageFile), state],
    ];
    const packagePaths = new Set(files.map(file => relative(dist, file.file)));
    const bytes = readdirSync(dist, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .reduce((total, entry) => {
        const path = resolve(entry.parentPath, entry.name);
        return packagePaths.has(relative(dist, path)) ? total : total + lstatSync(path).size;
      }, 0) + writes.reduce((total, [, content]) => total + Buffer.byteLength(JSON.stringify(content)) + 1, 0);
    if (bytes > pageLimit) throw new Error('Die statische Ausgabe überschreitet das 1-GB-Limit von GitHub Pages.');
    if (git) {
      catalogRevision = await publishCatalog(git, refs, scratch, state,
        built[0].manifest, built[1].manifest, readPreviewFiles(dist), pages, request, wait);
    }
    for (const [path, content] of writes) writeFileSync(path, `${JSON.stringify(content)}\n`);
    for (const file of files) unlinkSync(file.file);
    return { ...state, catalogRevision, count: files.length, bytes: files.reduce((total, file) => total + file.bytes, 0) };
  } finally {
    if (scratch) removeTemporaryDirectory(scratch, base, 'bildspur-index-');
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    if (!process.env.GH_TOKEN) throw new Error('GH_TOKEN fehlt für die Veröffentlichung der Indexdateien.');
    const result = await publishIndex({
      dist: resolve(project, 'dist'),
      repository: process.env.GITHUB_REPOSITORY,
      site: process.env.BILDSPUR_PAGES_URL,
    });
    console.log(`${result.count} Indexpakete (${result.bytes} Bytes) in ${Object.keys(result.mounts).length} Datenzweigen geprüft.`);
    if (result.catalogRevision) console.log(`Veröffentlichtes Indexverzeichnis: ${result.catalogRevision}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
