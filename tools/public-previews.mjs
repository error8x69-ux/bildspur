import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { publicFlags, isPr0Flags } from '../site/pr0-flags.mjs';
import { previewBucket, previewId, validPreviewPath } from '../site/preview-paths.mjs';

export function rememberPublicPreviews(db, items) {
  const write = db.prepare(`INSERT INTO public_previews(id, path) VALUES (?, ?)
    ON CONFLICT(id) DO UPDATE SET path = excluded.path WHERE public_previews.path IS NOT excluded.path`);
  const restrict = db.prepare('UPDATE public_previews SET path = NULL WHERE id = ? AND path IS NOT NULL');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const item of items) {
      if (!previewId(item?.id) || !isPr0Flags(item.flags)) continue;
      if (item.flags === publicFlags && validPreviewPath(item.thumb)) write.run(item.id, item.thumb);
      else if (item.flags !== publicFlags) restrict.run(item.id);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function fillPublicPreviews(db, readPage, signal, maxPages = 128) {
  const missing = ['features', 'videos'].map(table => db.prepare(`SELECT id FROM ${table} WHERE flags = ?
    AND id < ? AND NOT EXISTS (SELECT 1 FROM public_previews WHERE public_previews.id = ${table}.id)
    ORDER BY id DESC LIMIT 1`));
  const checked = db.prepare('INSERT OR IGNORE INTO public_previews(id, path) VALUES (?, NULL)');
  const saved = new Set();
  let upper = 0x100000000;
  for (let page = 0; page < maxPages && !signal.aborted; page++) {
    const id = Math.max(...missing.map(statement => statement.get(publicFlags, upper)?.id ?? 0));
    if (!id) break;
    const items = await readPage(id);
    signal.throwIfAborted();
    rememberPublicPreviews(db, items);
    // A missing exact post must not consume this backfill budget again on restart.
    checked.run(id);
    upper = id;
    for (const item of items) {
      if (item.flags === publicFlags && previewId(item.id) && validPreviewPath(item.thumb)) saved.add(item.id);
    }
  }
  return saved.size;
}

export function exportPublicPreviews(db, directory) {
  mkdirSync(directory, { recursive: true });
  const expected = new Set();
  let bucket = -1;
  let entries = {};
  function flush() {
    if (bucket < 0) return;
    const file = `${bucket}.json`;
    writeFileSync(join(directory, file), `${JSON.stringify(entries)}\n`);
    expected.add(file);
    entries = {};
  }
  for (const { id, path } of db.prepare('SELECT id, path FROM public_previews WHERE path IS NOT NULL ORDER BY id').iterate()) {
    if (!previewId(id) || !validPreviewPath(path)) continue;
    const next = previewBucket(id);
    if (next !== bucket) { flush(); bucket = next; }
    entries[id] = path;
  }
  flush();
  for (const file of readdirSync(directory)) {
    if (/^\d+\.json$/.test(file) && !expected.has(file)) unlinkSync(join(directory, file));
  }
  return expected.size;
}
