import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { categories, categoryBits, isPr0Flags } from '../site/pr0-flags.mjs';
import { cropRowBytes, format, rowBytes } from '../site/fingerprint.mjs';
import { validateVideoCatalog } from '../site/video-format.mjs';
import { packTransportUrl, readIndexBytes } from '../site/pack-transport.mjs';
import { decodeVideoDelta } from '../site/video-delta.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const branch = 'main';
const source = ['.github', '.gitignore', 'README.md', 'package.json', 'package-lock.json', 'site', 'test', 'tools'];
const apiVersion = 'X-GitHub-Api-Version: 2026-03-10';
const sessionSecret = 'BILDSPUR_PR0_SESSION';

function execute(command, args, { input, interactive = false, timeout = 90000 } = {}) {
  const result = spawnSync(command, args, {
    cwd: root, encoding: 'utf8', input, timeout, stdio: interactive ? 'inherit' : 'pipe', windowsHide: true,
  });
  if (result.error) throw new Error(`${command} konnte nicht ausgeführt werden. ${result.error.message}`);
  return { ok: result.status === 0, output: result.stdout?.trim() ?? '', error: result.stderr?.trim() ?? '' };
}

function checked(result, operation) {
  if (!result.ok) throw new Error(`${operation} fehlgeschlagen.${result.error ? `\n${result.error}` : ''}`);
  return result.output;
}

function api(endpoint, { method = 'GET', body } = {}) {
  const args = ['api', '--hostname', 'github.com', '-H', apiVersion, '--method', method, endpoint];
  if (body) args.push('--input', '-');
  const result = execute('gh', args, { input: body ? JSON.stringify(body) : undefined });
  if (!result.ok && /HTTP 404\b/.test(result.error)) return null;
  const response = checked(result, `GitHub ${method} ${endpoint}`);
  return response ? JSON.parse(response) : undefined;
}

function authenticatedUser(owner) {
  const result = execute('gh', ['api', '--hostname', 'github.com', 'user']);
  if (!result.ok && /HTTP 401\b|auth login|authentication token/i.test(result.error)) {
    console.log('GitHub braucht eine Anmeldung. Schließe sie im Browser ab.');
    checked(execute('gh', ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--scopes', 'workflow', '--web'], {
      interactive: true, timeout: 10 * 60 * 1000,
    }), 'GitHub-Anmeldung');
    return assertOwner(api('user'), owner);
  }
  return assertOwner(JSON.parse(checked(result, 'Prüfung der GitHub-Anmeldung')), owner);
}

function assertOwner(user, owner) {
  if (user?.login.toLowerCase() !== owner.toLowerCase()) {
    throw new Error(`Aktiv ist ${user?.login ?? 'kein GitHub-Konto'}. Melde dich in GitHub CLI als ${owner} an und starte den Befehl erneut.`);
  }
  return user;
}

function prepareCommit(user) {
  const git = (...args) => checked(execute('git', args), `Git ${args[0]}`);
  if (!existsSync(join(root, '.git'))) git('init', '-b', branch);
  const gitRoot = realpathSync(git('rev-parse', '--show-toplevel'));
  if (gitRoot !== realpathSync(root) || git('branch', '--show-current') !== branch) {
    throw new Error('Das Veröffentlichungsverzeichnis muss das eigenständige Bildspur-Repository auf main sein.');
  }
  const files = git('ls-files', '-z').split('\0').filter(Boolean);
  if (files.some(file => !source.some(item => file === item || file.startsWith(`${item}/`)))) {
    throw new Error('Im Repository sind Dateien außerhalb des Bildspur-Quellcodes erfasst. Verwende für die Veröffentlichung das separate Bildspur-Verzeichnis.');
  }
  git('add', '--', ...source.filter(name => existsSync(join(root, name))));
  if (git('diff', '--cached', '--name-only')) {
    git('-c', `user.name=${user.login}`, '-c', `user.email=${user.id}+${user.login}@users.noreply.github.com`, 'commit', '-m', 'Bildspur für GitHub Pages vorbereiten');
  }
  return git('rev-parse', 'HEAD');
}

function push(repository) {
  const args = ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', 'push',
    `https://github.com/${repository}.git`, `HEAD:refs/heads/${branch}`];
  let result = execute('git', args);
  if (!result.ok && /without .workflow. scope|workflow scope/i.test(result.error)) {
    console.log('GitHub braucht eine Freigabe für die Pages-Workflowdatei.');
    checked(execute('gh', ['auth', 'refresh', '--hostname', 'github.com', '--scopes', 'workflow'], {
      interactive: true, timeout: 10 * 60 * 1000,
    }), 'Workflow-Freigabe');
    result = execute('git', args);
  }
  checked(result, 'GitHub-Push');
}

function configureImport(repository, refreshSession) {
  const result = execute('gh', ['secret', 'list', '--app', 'actions', '--repo', repository, '--json', 'name']);
  const secrets = JSON.parse(checked(result, 'Prüfung des pr0gramm-Importzugangs'));
  if (!refreshSession && secrets.some(secret => secret.name === sessionSecret)) return;
  if (!process.stdin.isTTY) throw new Error('Richte das Actions-Secret BILDSPUR_PR0_SESSION in einem interaktiven Terminal ein.');
  console.log('Füge im folgenden GitHub-CLI-Dialog den Wert des me-Cookies einer altersverifizierten pr0.app-Sitzung ein.');
  console.log(`GitHub speichert den Wert als verschlüsseltes Actions-Secret in ${repository}.`);
  checked(execute('gh', ['secret', 'set', sessionSecret, '--app', 'actions', '--repo', repository], {
    interactive: true, timeout: 10 * 60 * 1000,
  }), 'Einrichtung des pr0gramm-Importzugangs');
}

async function dispatch(endpoint) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const run = api(`${endpoint}/actions/workflows/pages.yml/dispatches`, { method: 'POST', body: { ref: branch } });
    if (run?.workflow_run_id && run.html_url) return run;
    if (run !== null) throw new Error('GitHub hat keine Kennung für den Pages-Lauf zurückgegeben.');
    if (attempt < 11) await wait(5000);
  }
  throw new Error('GitHub hat pages.yml nach dem Push noch nicht erkannt. Starte den Befehl erneut, sobald der Workflow im Repository sichtbar ist.');
}

async function verifyPack(response, pack, size) {
  const buffer = await readIndexBytes(response, size, pack.gzipBytes !== undefined);
  const bytes = pack.delta ? decodeVideoDelta(buffer) : new Uint8Array(buffer);
  const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 20);
  if (pack.file.slice(2, 22) !== digest) throw new Error('Das veröffentlichte Indexpaket ist beschädigt.');
}

async function verifyPages(url) {
  const base = new URL(url.endsWith('/') ? url : `${url}/`);
  const manifestUrl = new URL('index-data/manifest.json', base);
  const videoManifestUrl = new URL('video-index-data/manifest.json', base);
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      const options = { cache: 'no-store', signal: AbortSignal.timeout(5000) };
      const [home, manifest, videoManifest] = await Promise.all([
        fetch(base, options), fetch(manifestUrl, options), fetch(videoManifestUrl, options),
      ]);
      const data = manifest.ok ? await manifest.json() : null;
      if (!Array.isArray(data?.packs)) throw new Error('Das Indexmanifest fehlt.');
      const videos = videoManifest.ok ? validateVideoCatalog(await videoManifest.json()) : null;
      const pack = data.packs.find(item => item.rowBytes === cropRowBytes) ?? data.packs[0];
      const validImages = Number.isInteger(data.count) && (data.count === 0 ? !pack :
        data.count > 0 && Number.isInteger(pack?.count) && /^p-[0-9a-f]{20}\.bin$/.test(pack?.file));
      if (videos && home.ok && (await home.text()).includes('<title>hurens0hn rep0st') && data?.format === format && data.audience === 'shared' &&
          validImages && (data.count || videos.count) && data.packs.every(item => isPr0Flags(item.flags))) {
        const [worker, videoWorker, index, clipPack] = await Promise.all([
          fetch(new URL('search-worker.mjs', base), { ...options, method: 'HEAD' }),
          fetch(new URL('video-worker.mjs', base), { ...options, method: 'HEAD' }),
          pack ? fetch(packTransportUrl(pack, manifestUrl), options) : null,
          videos.count ? fetch(packTransportUrl(videos.packs[0], videoManifestUrl), options) : null,
        ]);
        const scriptsReady = [worker, videoWorker].every(response => response.ok &&
          /(?:java|ecma)script/i.test(response.headers.get('content-type') ?? ''));
        if (scriptsReady && (!index || index.ok) && (!clipPack || clipPack.ok)) {
          if (index) await verifyPack(index, pack, pack.count * (pack.rowBytes ?? rowBytes));
          if (clipPack) await verifyPack(clipPack, videos.packs[0], videos.packs[0].bytes);
          return { catalog: data, videoCount: videos.count };
        }
      }
    } catch { /* Pages may still be propagating. */ }
    if (attempt < 14) await wait(5000);
  }
  throw new Error(`Der Pages-Lauf ist abgeschlossen, aber unter ${url} war noch kein gemeinsamer Index abrufbar.`);
}

async function publish(repository, options) {
  const match = /^([a-z\d][a-z\d-]{0,38})\/([a-z\d][a-z\d._-]{0,74})$/i.exec(repository ?? '');
  if (!match || match[2].endsWith('.git') || options.length > 1 || options.some(option => option !== '--refresh-session')) {
    throw new Error('Aufruf: node tools/publish.mjs EIGENTÜMER/REPOSITORY [--refresh-session]');
  }
  const [, owner, name] = match;
  checked(execute(process.execPath, ['tools/build.mjs']), 'Prüfung der öffentlichen Dateien');
  checked(execute('git', ['--version']), 'Prüfung von Git');
  const user = authenticatedUser(owner);
  const endpoint = `repos/${repository}`;
  const existing = api(endpoint);
  if (existing && (existing.private || existing.default_branch !== branch || !existing.permissions?.admin)) {
    throw new Error('Das vorhandene Ziel-Repository ist privat, hat einen anderen Standardbranch oder du hast dort keine Admin-Rechte. Verwende ein eigenes öffentliches Bildspur-Repository auf main.');
  }
  const head = prepareCommit(user);
  if (!existing) {
    const created = api('user/repos', { method: 'POST', body: {
      name, private: false, description: 'Unabhängige Repost-Suche für pr0gramm',
    } });
    if (created?.full_name?.toLowerCase() !== repository.toLowerCase() || created.private) {
      throw new Error('Das öffentliche Bildspur-Repository konnte nicht verifiziert werden.');
    }
  }
  console.log(`Veröffentliche ${repository} (${head.slice(0, 7)}) …`);
  push(repository);
  if (!existing && api(endpoint)?.default_branch !== branch) {
    api(endpoint, { method: 'PATCH', body: { default_branch: branch } });
  }
  configureImport(repository, options.includes('--refresh-session'));
  let pages = api(`${endpoint}/pages`);
  if (!pages) pages = api(`${endpoint}/pages`, { method: 'POST', body: { build_type: 'workflow' } });
  else if (pages.build_type !== 'workflow') {
    api(`${endpoint}/pages`, { method: 'PUT', body: { build_type: 'workflow' } });
    pages = api(`${endpoint}/pages`);
  }
  if (!pages?.html_url) throw new Error(`GitHub Pages konnte für ${repository} nicht aktiviert werden.`);
  const run = await dispatch(endpoint);
  console.log(`GitHub Actions erstellt den Suchindex und veröffentlicht die Website.\n${run.html_url}`);
  checked(execute('gh', ['run', 'watch', String(run.workflow_run_id), '--repo', repository, '--exit-status'], {
    interactive: true, timeout: 75 * 60 * 1000,
  }), 'Indeximport oder Pages-Deployment');
  const { catalog, videoCount } = await verifyPages(pages.html_url);
  const active = catalog.packs.reduce((mask, pack) => mask | categoryBits(pack.flags), 0);
  const present = categories.filter(({ bit }) => active & bit).map(({ label }) => label);
  const missing = categories.filter(({ bit }) => !(active & bit)).map(({ label }) => label);
  console.log(`\nBildspur ist online. ${catalog.count.toLocaleString('de-DE')} Bilder und ${videoCount.toLocaleString('de-DE')} Videos im Suchindex.\n${pages.html_url}`);
  console.log(`Indexierte Bildkategorien: ${present.join(', ')}.`);
  if (missing.length) console.log(`Bisher ohne indexierte Bilder: ${missing.join(', ')}.`);
  if (!catalog.packs.some(pack => pack.rowBytes === cropRowBytes)) {
    console.log('Die veröffentlichte Ausgabe verwendet den bisherigen Index. Indizierte Bildausschnitte fehlen darin noch.');
  }
}

publish(process.argv[2], process.argv.slice(3)).catch(error => { console.error(error.message); process.exitCode = 1; });
