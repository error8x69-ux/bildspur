import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { archiveProgressSnapshot, shouldContinueArchive } from '../tools/archive-progress.mjs';
import { openCatalog } from '../tools/catalog.mjs';

const now = 100_000;
const save = (db, name, value) => db.prepare('INSERT OR REPLACE INTO state(name,value) VALUES (?,?)').run(name, JSON.stringify(value));

function withCatalogPath(work) {
  const root = mkdtempSync(join(tmpdir(), 'bildspur-progress-'));
  try { work(join(root, 'catalog.sqlite')); }
  finally {
    assert.equal(dirname(realpathSync(root)), realpathSync(tmpdir()));
    rmSync(root, { recursive: true, force: true });
  }
}

test('only historical progress can chain and a shared cooldown always blocks it', () => withCatalogPath(file => {
  const missing = archiveProgressSnapshot(file, now);
  assert.equal(shouldContinueArchive(missing, missing, now), false);
  const db = openCatalog(file, { shared: true });
  try {
    save(db, 'scan', { newest: 1000, oldest: 800 });
    const before = archiveProgressSnapshot(file, now);
    const compare = () => shouldContinueArchive(before, archiveProgressSnapshot(file, now, before.countedThrough), now);
    assert.equal(shouldContinueArchive(missing, before, now), true);

    save(db, 'scan', { newest: 1010, oldest: 800, checkedAt: '2026-12-06T09:00:00Z' });
    db.prepare('INSERT INTO video_jobs(id,flags) VALUES (1005,1)').run();
    assert.equal(compare(), false);

    db.prepare('INSERT INTO image_staging(id,source_hash,created,a,b,c,d,flags) VALUES (700,zeroblob(32),0,1,2,3,4,1)').run();
    assert.equal(compare(), true);
    save(db, 'video_worker', { resumeAt: now + 60_000 });
    assert.equal(compare(), false);
    save(db, 'video_worker', { resumeAt: now - 1 });
    save(db, 'image_worker', { resumeAt: now + 60_000 });
    assert.equal(compare(), false);
  } finally { db.close(); }
}));

test('refitted ranges and an additive schema migration do not look like new archive coverage', () => withCatalogPath(file => {
  const old = new DatabaseSync(file);
  try {
    old.exec(`PRAGMA user_version=3;
      CREATE TABLE state(name TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE features(id INTEGER PRIMARY KEY, created INTEGER, a INTEGER, b INTEGER, c INTEGER, d INTEGER, flags INTEGER)`);
    save(old, 'scan', { newest: 1000, oldest: 800 });
    save(old, 'scan_from_oldest', { newest: 200 });
    save(old, 'archive_sections', { oldestThrough: 250, sections: [{ name: 'scan_section_a', after: 250, through: 650 }] });
    save(old, 'scan_section_a', { newest: 500 });
  } finally { old.close(); }
  const before = archiveProgressSnapshot(file, now);
  const db = openCatalog(file, { shared: true });
  try {
    save(db, 'archive_sections', { oldestThrough: 225, sections: [
      { name: 'scan_section_b', after: 225, through: 250 }, { name: 'scan_section_a', after: 250, through: 550 },
    ] });
    const compare = () => shouldContinueArchive(before, archiveProgressSnapshot(file, now), now);
    assert.equal(compare(), false);
    save(db, 'scan_section_b', { newest: 245 });
    assert.equal(compare(), true);
  } finally { db.close(); }
}));

test('public archival handoff follows the SFW frontier and video queue with the same global pauses', () => withCatalogPath(file => {
  const options = { sfw: true };
  const fresh = archiveProgressSnapshot(file, now, undefined, options);
  const db = openCatalog(file, { shared: true });
  try {
    save(db, 'scan', { newest: 1000, oldest: 300 });
    save(db, 'sfw_scan', { newest: 950, oldest: 800, skippedVideos: 2 });
    save(db, 'sfw_scan_from_oldest', { newest: 300 });
    save(db, 'sfw_archive_sections', { oldestThrough: 300, sections: [{ name: 'scan_section_a', after: 300, through: 799 }] });
    save(db, 'sfw_scan_section_a', { newest: 600 });
    save(db, 'sfw_video_feed', { newest: 940, oldest: 850 });
    const snapshot = through => archiveProgressSnapshot(file, now, through, options);
    const before = snapshot();
    assert.equal(before.sfw, true);
    assert.deepEqual(before.images, [[1, 600], [800, 950]]);
    assert.deepEqual(before.legacyVideos, [[1, 600], [850, 940]]);
    assert.equal(shouldContinueArchive(fresh, before, now), true);
    assert.throws(() => shouldContinueArchive(before, archiveProgressSnapshot(file, now), now), /Importbereichen/);

    const compare = () => shouldContinueArchive(before, snapshot(before.countedThrough), now);
    save(db, 'scan', { newest: 1000, oldest: 200 });
    const enqueue = db.prepare('INSERT INTO video_jobs(id,flags) VALUES (?,?)');
    enqueue.run(400, 2);
    enqueue.run(410, 3);
    assert.equal(snapshot().dueVideos, false);
    assert.equal(compare(), false);

    save(db, 'sfw_scan_section_a', { newest: 650 });
    enqueue.run(420, 1);
    assert.equal(snapshot().discoveredVideos, 1);
    assert.equal(snapshot().dueVideos, true);
    assert.equal(compare(), true);
    save(db, 'image_worker', { resumeAt: now + 60_000 });
    assert.equal(compare(), false);
    save(db, 'image_worker', { resumeAt: 0 });

    save(db, 'sfw_scan', { newest: 950, oldest: 1, historyDone: true, skippedVideos: 2 });
    save(db, 'sfw_video_feed', { newest: 940, oldest: 1, historyDone: true });
    db.prepare('DELETE FROM video_jobs WHERE flags = 1').run();
    assert.equal(snapshot().historyOpen, false);
    assert.equal(snapshot().dueVideos, false);
    assert.equal(compare(), false);
    assert.equal(archiveProgressSnapshot(file, now).dueVideos, true);
  } finally { db.close(); }
}));
