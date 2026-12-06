import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { format, rowBytes } from '../site/fingerprint.mjs';
import { encodeVideoPack, sampleMs, videoFormat } from '../site/video-format.mjs';
import { gitStore, publishIndex } from '../tools/publish-index.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 20);
const noWait = async () => {};
const repository = 'demo/bildspur';

function fixture(t) {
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
    if (!transportUnavailable) return store;
    return {
      refs: () => new Map(refs),
      prepare(name, entries) {
        const revision = store.prepare(name, entries);
        revisions.set(revision, new Map(entries.map(({ path: file }) =>
          [file, git([`--git-dir=${path}`, 'show', `${revision}:${file}`])])));
        return revision;
      },
      push(name, revision, previous) {
        assert.equal(refs.get(name), previous);
        refs.set(name, revision);
      },
      retain(source, target, revision, previous) {
        assert.equal(refs.get(source), revision);
        this.push(target, revision, previous);
      },
    };
  }
  let state;
  let cors = true;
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
    const [, owner, repo, revision, directory, file] = url.pathname.split('/');
    assert.equal(`${owner}/${repo}`, repository);
    return new Response(show(revision, `${directory}/${file}`),
      { headers: cors ? { 'Access-Control-Allow-Origin': '*' } : {} });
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
  const first = await repo.publish('https://demo.github.io/bildspur');
  repo.activate(first);
  assert.equal(first.count, 2);
  assert.equal(Object.keys(first.mounts).length, 2);
  assert.ok(generated.every(({ file }) => !existsSync(file)));
  const imagePack = JSON.parse(readFileSync(generated[0].manifestFile, 'utf8')).packs[0];
  const branch = Object.keys(first.mounts).find(name => name.startsWith('bildspur-data-image-'));
  assert.deepEqual(imagePack.remote, { repository, revision: first.mounts[branch] });
  assert.deepEqual(repo.show(imagePack.remote.revision, `index-data/${imagePack.file}`), Buffer.from(image));

  repo.generate(image, clip);
  assert.deepEqual((await repo.publish()).mounts, first.mounts);
  const changed = nextImage(image);
  repo.generate(changed, clip);
  const second = await repo.publish();
  assert.notEqual(second.mounts[branch], first.mounts[branch]);
  assert.equal(repo.revision(branch), second.mounts[branch]);
  assert.equal(repo.revision(`${branch}-previous`), first.mounts[branch]);
  assert.deepEqual(repo.show(imagePack.remote.revision, `index-data/${imagePack.file}`), Buffer.from(image));

  // An old Pages response must keep both the confirmed and the most recently staged revision.
  const next = nextImage(changed);
  repo.generate(next, clip);
  const third = await repo.publish();
  assert.equal(repo.revision(`${branch}-last`), second.mounts[branch]);
  assert.equal(repo.revision(`${branch}-previous`), first.mounts[branch]);
  repo.activate(second);
  repo.generate(nextImage(next), clip);
  await repo.publish();
  assert.equal(repo.revision(`${branch}-last`), third.mounts[branch]);
  assert.equal(repo.revision(`${branch}-previous`), second.mounts[branch]);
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
