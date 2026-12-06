import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { openCatalog } from '../tools/catalog.mjs';

const fakeGh = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const remote = process.env.FAKE_RELEASE_DIR;
const assetsPath = path.join(remote, 'assets.json');
const assets = JSON.parse(fs.readFileSync(assetsPath));
const args = process.argv.slice(2);
const send = data => process.stdout.write(data);
if (args[0] === 'api' && args[1].includes('/releases/tags/')) {
  send(JSON.stringify({ id: 1 }));
} else if (args[0] === 'api' && args[1].includes('/releases/1/assets?')) {
  send(JSON.stringify([Object.values(assets)]));
} else if (args[0] === 'api' && args[1].includes('/releases/assets/')) {
  send(fs.readFileSync(path.join(remote, args[1].split('/').at(-1))));
} else if (args[0] === 'release' && args[1] === 'upload') {
  const file = args[3];
  const name = path.basename(file);
  if (name === process.env.FAIL_ASSET) process.exit(1);
  const bytes = fs.readFileSync(file);
  const id = Math.max(...Object.values(assets).map(asset => asset.id)) + 1;
  fs.writeFileSync(path.join(remote, String(id)), bytes);
  assets[name] = { id, name, size: bytes.length, created_at: '2026-01-01', state: 'uploaded' };
  fs.writeFileSync(assetsPath, JSON.stringify(assets));
  fs.appendFileSync(path.join(remote, 'uploads'), name + '\\n');
} else {
  throw new Error('Unexpected fake GitHub operation: ' + args.join(' '));
}
`;

test('release checkpoints commit after all pieces and restore the other slot after corruption', { skip: process.platform !== 'linux' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'bildspur-checkpoint-'));
  try {
    const remote = join(dir, 'release');
    const bin = join(dir, 'bin');
    const path = join(dir, 'data', 'bildspur.sqlite');
    const active = join(dir, 'data', '.release-checkpoint-sfw', 'active');
    const script = join(dir, 'catalog-state.sh');
    for (const folder of [remote, bin, join(dir, 'tools')]) mkdirSync(folder);
    writeFileSync(join(bin, 'gh'), fakeGh, { mode: 0o700 });
    const code = readFileSync(new URL('../.github/scripts/catalog-state.sh', import.meta.url), 'utf8')
      .replace('part_bytes=$((1024 ** 3))', 'part_bytes=2048').replace('block_bytes=$((4 * 1024 ** 2))', 'block_bytes=256');
    writeFileSync(script, code);
    const moduleUrl = new URL('../tools/catalog.mjs', import.meta.url);
    writeFileSync(join(dir, 'tools', 'catalog.mjs'), `import {verifyCatalog} from ${JSON.stringify(moduleUrl.href)};
      export {verifyCatalog};
      if (process.argv[2] === 'verify') verifyCatalog('data/bildspur.sqlite');`);

    const db = openCatalog(path);
    db.exec(`INSERT INTO features VALUES (1, 0, 1, 2, 3, 4);
      INSERT INTO state VALUES ('scan', '{"newest": 1}');
      CREATE TABLE fixture (bytes BLOB);`);
    db.prepare('INSERT INTO fixture VALUES (?)').run(randomBytes(5000));
    db.close();
    const original = readFileSync(path);
    const legacy = gzipSync(original);
    const assetsPath = join(remote, 'assets.json');
    const legacyName = 'catalog-a.sqlite.gz';
    writeFileSync(join(remote, '1'), legacy);
    writeFileSync(assetsPath, JSON.stringify({ [legacyName]: { id: 1, name: legacyName, size: legacy.length, created_at: '2026-01-01', state: 'uploaded' } }));
    const run = (action, failure) => spawnSync('bash', [script, action, 'sfw'], { cwd: dir, encoding: 'utf8', env: { ...process.env,
      PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: 'fixture/checkpoints', FAKE_RELEASE_DIR: remote, FAIL_ASSET: failure ?? '',
    } });
    const succeeded = result => assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stderr}\n${result.stdout}`);

    rmSync(path);
    succeeded(run('restore'));
    assert.deepEqual(readFileSync(path), original);
    assert.equal(readFileSync(active, 'utf8').trim(), legacyName);

    const update = openCatalog(path);
    update.prepare('UPDATE fixture SET bytes = ?').run(randomBytes(6000));
    update.close();
    const updated = readFileSync(path);
    succeeded(run('save'));
    const commits = readFileSync(join(remote, 'uploads'), 'utf8').trim().split('\n');
    assert.ok(commits.length >= 3);
    assert.equal(commits.at(-1), 'catalog-b.parts.json');
    assert.ok(commits.slice(0, -1).every(name => /^catalog-b\.part-\d{4}\.bin$/.test(name)));

    rmSync(path);
    succeeded(run('restore'));
    assert.deepEqual(readFileSync(path), updated);
    assert.equal(readFileSync(active, 'utf8').trim(), 'catalog-b.parts.json');

    const retry = openCatalog(path);
    retry.prepare('UPDATE fixture SET bytes = ?').run(randomBytes(6000));
    retry.close();
    assert.equal(run('save', 'catalog-a.part-0001.bin').status, 1);
    const assets = JSON.parse(readFileSync(assetsPath));
    assert.ok(assets['catalog-a.part-0000.bin']);
    assert.ok(!assets['catalog-a.parts.json']);
    succeeded(run('restore'));
    assert.deepEqual(readFileSync(path), updated);

    const broken = join(remote, String(assets['catalog-b.part-0000.bin'].id));
    const data = readFileSync(broken);
    data[0] ^= 0xff;
    writeFileSync(broken, data);
    const fallback = run('restore');
    succeeded(fallback);
    assert.match(fallback.stdout, /catalog-b\.parts\.json/);
    assert.deepEqual(readFileSync(path), original);
    assert.equal(readFileSync(active, 'utf8').trim(), legacyName);
  } finally {
    assert.ok(dir.startsWith(join(tmpdir(), 'bildspur-checkpoint-')));
    rmSync(dir, { recursive: true, force: true });
  }
});
