import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { encodePersonalHeader } from '../site/personal-index.mjs';
import { rowBytes } from '../site/fingerprint.mjs';
import { createPersonalAccess, exportCatalog, exportPersonalCatalog, openCatalog, scanPage } from '../tools/catalog.mjs';

const decode = async () => ({ data: new Uint8Array(64), info: { width: 4, height: 4 } });
const post = (id, flags) => ({ id, flags, image: `2026/12/05/corpus${id}.jpg`, created: id });
const epoch = () => Math.floor(Date.now() / 1000);

test('all-category scan separates session and media cookies and exports each stored flag', async () => {
  const db = openCatalog(':memory:', { personal: true });
  const dir = mkdtempSync(join(tmpdir(), 'bildspur-personal-'));
  const flags = [1, 2, 4, 8, 16, 18];
  let ageTokens = 0;
  const request = async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (url.hostname === 'pr0.app') {
      assert.equal(options.headers.Cookie, 'me=fake%20session');
      if (url.pathname === '/api/user/ageVerified') return Response.json({ verified: true });
      if (url.pathname === '/api/user/getExcludedFlags') return Response.json({ excludedFlags: [] });
      if (url.pathname === '/api/user/avToken') {
        ageTokens++;
        return Response.json({ token: 'fake-token', validUntil: epoch() + 600 });
      }
      assert.equal(url.pathname, '/api/items/get');
      assert.equal(url.searchParams.get('flags'), '31');
      assert.equal(url.searchParams.has('promoted'), false);
      return Response.json({ items: flags.map((flag, index) => post(200 - index, flag)), atEnd: true });
    }
    assert.equal(url.hostname, 'img.pr0.app');
    const flag = flags[200 - Number(url.pathname.match(/corpus(\d+)\.jpg$/)[1])];
    assert.equal(options.headers.Cookie, flag & 6 ? 'av=fake-token' : undefined);
    assert.equal(url.search, '');
    return new Response(new Uint8Array(1));
  };

  try {
    const access = createPersonalAccess('me=fake%20session', request);
    await access.verify();
    await assert.rejects(access.image(new URL('https://wrong.example/'), 2), /Herkunft/);
    await assert.rejects(access.feed(new URL('https://wrong.example/')), /Herkunft/);
    const result = await scanPage(db, { decode, access, delay: 0 });
    assert.equal(result.added, flags.length);
    assert.equal(ageTokens, 1);
    assert.throws(() => exportCatalog(db, dir), /persönliche Index/);

    const output = join(dir, 'test.bildspur');
    const manifest = exportPersonalCatalog(db, output);
    assert.equal(manifest.count, flags.length);
    assert.deepEqual(manifest.packs.map(pack => pack.flags), flags);
    const binary = readFileSync(output);
    const header = Buffer.from(encodePersonalHeader(manifest));
    assert.deepEqual(binary.subarray(0, header.length), header);
    assert.equal(binary.length, header.length + rowBytes * flags.length);
    assert.equal(binary.readUInt32LE(header.length), 200);
    assert.equal(binary.includes('fake%20session'), false);
    assert.equal(binary.includes('fake-token'), false);
  } finally {
    db.close();
    assert.equal(dir.startsWith(join(tmpdir(), 'bildspur-personal-')), true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a verification refusal or restricted media error leaves the private page uncommitted', async () => {
  const db = openCatalog(':memory:', { personal: true });
  const request = async url => {
    if (url.pathname === '/api/user/ageVerified') return Response.json({ verified: true });
    if (url.pathname === '/api/user/getExcludedFlags') return Response.json({ excludedFlags: [] });
    if (url.pathname === '/api/user/avToken') return Response.json({ token: 'fake-token', validUntil: epoch() + 600 });
    if (url.pathname === '/api/items/get') return Response.json({ items: [post(5, 1), post(4, 4)] });
    return url.pathname.endsWith('corpus5.jpg') ? new Response(new Uint8Array(1)) : new Response(null, { status: 403 });
  };
  try {
    const blocked = createPersonalAccess('fake', async url => url.pathname === '/api/user/ageVerified'
      ? Response.json({ verified: true }) : Response.json({ excludedFlags: [{ flag: 4, validUntil: epoch() + 600 }] }));
    await assert.rejects(blocked.verify(), /schließt derzeit/);
    await assert.rejects(scanPage(db, { access: blocked, decode, delay: 0 }), /vor dem Import geprüft/);

    const access = createPersonalAccess('fake', request);
    await access.verify();
    await assert.rejects(scanPage(db, { access, decode, delay: 0 }), /HTTP 403/);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM features').get().count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM state').get().count, 0);
  } finally { db.close(); }
});
