import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export function planImport(file, now = Date.now()) {
  if (!existsSync(file)) return { first: 'images', refresh: false, resumeAt: 0 };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare("SELECT name, value FROM state WHERE name IN ('scan', 'image_worker', 'video_worker')").all();
    const state = Object.fromEntries(rows.map(({ name, value }) => [name, JSON.parse(value)]));
    const images = state.image_worker?.resumeAt || 0;
    const videos = state.video_worker?.resumeAt || 0;
    const resumeAt = Math.max(images, videos);
    // Let the other phase go first when the preceding run was throttled.
    const first = resumeAt > now ? 'paused' : images > videos ? 'videos' : 'images';
    return { first, refresh: Boolean(state.scan?.newest), resumeAt };
  } finally { db.close(); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { first, refresh, resumeAt } = planImport(process.argv[2]);
  console.log(first, refresh ? 'refresh' : 'initial', resumeAt ? new Date(resumeAt).toISOString() : '-');
}
