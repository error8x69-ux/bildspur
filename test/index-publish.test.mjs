import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { format, rowBytes } from '../site/fingerprint.mjs';
import { encodeVideoPack, sampleMs, videoFormat } from '../site/video-format.mjs';
import { gitStore, publishIndex } from '../tools/publish-index.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 20);
const noWait = async () => {};
const repository = 'demo/bildspur';
const catalogBranch = 'bildspur-data-catalog';

function fixture(t, beforePush) {
  const base = resolve(tmpdir());
  const folder = mkdtempSync(join(base, 'bildspur-index-test-'));
  t.after(() => {
    if (dirname(resolve(folder)) === base) rmSync(folder, { recursive: true, force: true });
  });
  const bare = join(folder, 'remote.git');
  const dist = join(folder, 'dist');
  function git(args) {
    const result = spawnSync('git', args, { windowsHide: true });
    if (result.status !== 0) throw new Error(result.stderr.toString('utf8'));
    return result.stdout;
  }
  git(['init', '--bare', '--object-format=sha1', bare]);
  const remote = pathToFileURL(bare).href;
  const probe = spawnSync('git', ['ls-remote', '--heads', remote], { windowsHide: true });
  const transportUnavailable = process.platform === 'win32' && /NtCreateDirectoryObject/.test(probe.stderr.toString('utf8'));
  if (probe.status !== 0 && !transportUnavailable) throw new Error(probe.stderr.toString('utf8'));
  const refs = new Map();
  const revisions = new Map();
  const show = (revision, file) => transportUnavailable ? revisions.get(revision).get(file) :
    git([`--git-dir=${bare}`, 'show', `${revision}:${file}`]);
  function makeStore(path) {
    const store = gitStore(path, remote);
    const transport = transportUnavailable ? {
      refs: () => new Map(refs),
      prepare(name, entries) {
        const revision = store.prepare(name, entries);
        revisions.set(revision, new Map(entries.map(({ path: file }) =>
          [file, git([`--git-dir=${path}`, 'show', `${revision}:${file}`])])));
        return revision;
      },
      read(name, revision, file) {
        assert.equal(refs.get(name), revision);
        return show(revision, file).toString('utf8');
      },
      push(name, revision, previous) {
        assert.equal(refs.get(name), previous);
        refs.set(name, revision);
      },
      retain(source, target, revision, previous) {
        assert.equal(refs.get(source), revision);
        return this.push(target, revision, previous);
      },
    } : store;
    if (!beforePush) return transport;
    return {
      ...transport,
      async push(name, revision, previous) {
        await beforePush(name);
        return transport.push(name, revision, previous);
      },
    };
  }
  let state;
  let cors = true;
  let catalogCors = true;
  const request = async (url, options) => {
    if (url.hostname === 'demo.github.io') {
      assert.match(url.searchParams.get('publication-check'), /^[a-f0-9-]{36}$/);
      if (url.pathname.endsWith('/storage-state.json')) {
        return state ? Response.json(state) : new Response('', { status: 404 });
      }
      return Response.json({ packs: [] });
    }
    assert.equal(url.hostname, 'raw.githubusercontent.com');
    assert.equal(options.headers.Origin, 'https://demo.github.io');
    assert.equal(options.credentials, 'omit');
    const [, owner, repo, revision, ...path] = url.pathname.split('/');
    assert.equal(`${owner}/${repo}`, repository);
    const file = path.join('/');
    return new Response(show(revision, file),
      { headers: (file === 'catalog.json' ? catalogCors : cors) ? { 'Access-Control-Allow-Origin': '*' } : {} });
  };
  return {
    dist,
    generate(image, clip) {
      const directories = [
        ['index-data', { format, count: 8, packs: [{ file: `p-${digest(image)}.bin`, count: 8, flags: 1 }] }, image],
        ['video-index-data', { format: videoFormat, sampleMs, count: 1, packs: [{ file: `v-${digest(clip)}.bin`, count: 1,
          bytes: clip.byteLength, flags: 1, gzipBytes: gzipSync(clip).byteLength }] }, gzipSync(clip)],
      ];
      return directories.map(([name, manifest, bytes], index) => {
        const path = join(dist, name);
        mkdirSync(path, { recursive: true });
        const file = join(path, manifest.packs[0].file + (index ? '.gz' : ''));
        const manifestFile = join(path, 'manifest.json');
        writeFileSync(file, bytes);
        writeFileSync(manifestFile, JSON.stringify(manifest));
        return { file, manifestFile };
      });
    },
    publish(site) {
      return publishIndex({ dist, repository, site, request, wait: noWait, makeStore });
    },
    activate(value) { state = value; },
    refuseBrowserAccess() { cors = false; },
    setCatalogBrowserAccess(value) { catalogCors = value; },
    revision(branch) { return transportUnavailable ? refs.get(branch) :
      git([`--git-dir=${bare}`, 'rev-parse', `refs/heads/${branch}`]).toString('utf8').trim(); },
    show,
  };
}

const clip = encodeVideoPack([{ id: 1, durationMs: 16_000, hashes: new Uint32Array(64).fill(0xabcdef) }]);
const group = bytes => Number.parseInt(digest(bytes)[0], 16) % 8;

function nextImage(image) {
  const changed = image.slice();
  for (let byte = image[0] + 1; byte <= 255; byte++) {
    changed[0] = byte;
    if (group(changed) === group(image)) return changed;
  }
  throw new Error('Das Testbild braucht eine weitere Variante im selben Datenzweig.');
}

test('distributed archives publish immutable pack URLs and keep the active data revision', async t => {
  const repo = fixture(t);
  const image = new Uint8Array(rowBytes * 8);
  const generated = repo.generate(image, clip);
  const previews = '{"33":"2018/06/13/example.jpg"}\n';
  mkdirSync(join(repo.dist, 'result-previews'));
  writeFileSync(join(repo.dist, 'result-previews', '0.json'), previews);
  const first = await repo.publish('https://demo.github.io/bildspur');
  repo.activate(first);
  assert.equal(first.count, 2);
  assert.equal(Object.keys(first.mounts).length, 2);
  assert.ok(generated.every(({ file }) => !existsSync(file)));
  const imagePack = JSON.parse(readFileSync(generated[0].manifestFile, 'utf8')).packs[0];
  const branch = Object.keys(first.mounts).find(name => name.startsWith('bildspur-data-image-'));
  assert.deepEqual(imagePack.remote, { repository, revision: first.mounts[branch] });
  assert.deepEqual(repo.show(imagePack.remote.revision, `index-data/${imagePack.file}`), Buffer.from(image));
  const live = JSON.parse(repo.show(repo.revision(catalogBranch), 'catalog.json').toString('utf8'));
  assert.equal(repo.show(first.catalogRevision, 'result-previews/0.json').toString('utf8'), previews);
  assert.equal(first.catalogRevision, repo.revision(catalogBranch));
  assert.equal(live.format, 'bildspur-published-index-1');
  assert.deepEqual(live.images, JSON.parse(readFileSync(generated[0].manifestFile, 'utf8')));
  assert.deepEqual(live.videos, JSON.parse(readFileSync(generated[1].manifestFile, 'utf8')));
  assert.deepEqual(live.storage.mounts, first.mounts);

  repo.generate(image, clip);
  assert.deepEqual((await repo.publish()).mounts, first.mounts);
  const changed = nextImage(image);
  repo.generate(changed, clip);
  const second = await repo.publish();
  assert.notEqual(second.mounts[branch], first.mounts[branch]);
  assert.equal(repo.revision(branch), second.mounts[branch]);
  assert.equal(repo.revision(`${branch}-previous`), first.mounts[branch]);
  assert.deepEqual(repo.show(imagePack.remote.revision, `index-data/${imagePack.file}`), Buffer.from(image));

  // The older Pages copy remains pinned while the previous two live revisions rotate.
  const next = nextImage(changed);
  repo.generate(next, clip);
  const third = await repo.publish();
  assert.equal(repo.revision(`${branch}-last`), first.mounts[branch]);
  assert.equal(repo.revision(`${branch}-previous`), second.mounts[branch]);
  assert.equal(repo.revision(`${branch}-pages`), first.mounts[branch]);
  repo.activate(second);
  repo.generate(nextImage(next), clip);
  await repo.publish();
  assert.equal(repo.revision(`${branch}-last`), second.mounts[branch]);
  assert.equal(repo.revision(`${branch}-previous`), third.mounts[branch]);
  assert.equal(repo.revision(`${branch}-pages`), second.mounts[branch]);
});

test('a failed directory check keeps the last live index and a retry rechecks the staged directory', async t => {
  const repo = fixture(t);
  const image = new Uint8Array(rowBytes * 8);
  repo.generate(image, clip);
  const first = await repo.publish();
  const next = nextImage(image);
  const files = repo.generate(next, clip);
  repo.setCatalogBrowserAccess(false);
  await assert.rejects(repo.publish(), /bildspur-data-catalog.*Browserzugriff/);
  assert.equal(repo.revision(catalogBranch), first.catalogRevision);
  const staged = repo.revision(`${catalogBranch}-staged`);
  assert.notEqual(staged, first.catalogRevision);
  assert.ok(files.every(({ file }) => existsSync(file)));
  await assert.rejects(repo.publish(), /bildspur-data-catalog.*Browserzugriff/);
  assert.equal(repo.revision(catalogBranch), first.catalogRevision);

  repo.setCatalogBrowserAccess(true);
  const second = await repo.publish();
  assert.equal(second.catalogRevision, staged);
  assert.equal(repo.revision(catalogBranch), staged);
});

test('a remote package without browser CORS leaves the local export intact', async t => {
  const repo = fixture(t);
  const files = repo.generate(new Uint8Array(rowBytes * 8), clip);
  repo.refuseBrowserAccess();
  await assert.rejects(repo.publish(), /Browserzugriff/);
  assert.ok(files.every(({ file, manifestFile }) => existsSync(file) &&
    JSON.parse(readFileSync(manifestFile, 'utf8')).packs[0].remote === undefined));
  assert.equal(existsSync(join(repo.dist, 'storage-state.json')), false);
});

test('data branches publish three at a time and the catalog waits for every branch', async t => {
  let active = 0;
  let peak = 0;
  let attempted = 0;
  let fail = true;
  const promotions = [];
  const repo = fixture(t, async name => {
    if (!/^bildspur-data-(image|video)-[0-7]$/.test(name)) {
      if (name.startsWith(catalogBranch)) promotions.push([name, active, attempted]);
      return;
    }
    const attempt = ++attempted;
    active++;
    peak = Math.max(peak, active);
    try {
      await wait(20);
      if (fail && attempt === 1) throw new Error('Datenzweig fehlgeschlagen');
    } finally { active--; }
  });
  const image = new Uint8Array(rowBytes * 8);
  const generated = repo.generate(image, clip);
  const manifest = JSON.parse(readFileSync(generated[0].manifestFile, 'utf8'));
  const groups = new Set([group(image)]);
  for (let byte = 1; groups.size < 4; byte++) {
    const bytes = image.slice();
    bytes[0] = byte;
    if (groups.has(group(bytes))) continue;
    groups.add(group(bytes));
    const file = `p-${digest(bytes)}.bin`;
    writeFileSync(join(dirname(generated[0].manifestFile), file), bytes);
    manifest.packs.push({ file, count: 8, flags: 1 });
    manifest.count += 8;
  }
  writeFileSync(generated[0].manifestFile, JSON.stringify(manifest));

  await assert.rejects(repo.publish(), /Datenzweig fehlgeschlagen/);
  assert.equal(peak, 3);
  assert.equal(active, 0);
  assert.equal(attempted, 3);
  assert.deepEqual(promotions, []);
  assert.ok(generated.every(({ file }) => existsSync(file)));

  fail = false;
  const catalog = await repo.publish();
  assert.equal(Object.keys(catalog.mounts).length, 5);
  assert.deepEqual(promotions, [[`${catalogBranch}-staged`, 0, 6], [catalogBranch, 0, 6]]);
});
