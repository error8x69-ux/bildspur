import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { planImport } from '../tools/import-plan.mjs';

test('the archive pauses across runs and prioritizes the other media type after throttling', t => {
  const directory = mkdtempSync(join(tmpdir(), 'bildspur-plan-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'index.sqlite');
  assert.deepEqual(planImport(file), { first: 'images', refresh: false, resumeAt: 0 });

  const db = new DatabaseSync(file);
  t.after(() => { if (db.isOpen) db.close(); });
  db.exec('CREATE TABLE state (name TEXT PRIMARY KEY, value TEXT)');
  const write = db.prepare('INSERT OR REPLACE INTO state VALUES (?, ?)');
  write.run('scan', JSON.stringify({ newest: 100 }));
  write.run('image_worker', JSON.stringify({ resumeAt: 90000 }));
  write.run('video_worker', JSON.stringify({ resumeAt: 60000 }));
  assert.deepEqual(planImport(file, 80000), { first: 'paused', refresh: true, resumeAt: 90000 });
  assert.deepEqual(planImport(file, 90000), { first: 'videos', refresh: true, resumeAt: 90000 });

  write.run('video_worker', JSON.stringify({ resumeAt: 120000 }));
  assert.deepEqual(planImport(file, 120001), { first: 'images', refresh: true, resumeAt: 120000 });
  db.close();
});
