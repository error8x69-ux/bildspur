import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const maxId = 0xffffffff;
const isId = id => Number.isInteger(id) && id > 0 && id <= maxId;
const isCount = value => Number.isSafeInteger(value) && value >= 0;

function mergeRanges(ranges) {
  const merged = [];
  for (const [first, last] of ranges.filter(Boolean).sort((a, b) => a[0] - b[0])) {
    const previous = merged.at(-1);
    if (previous && first <= previous[1] + 1) previous[1] = Math.max(previous[1], last);
    else merged.push([first, last]);
  }
  return merged;
}

function descendingRange(state) {
  const { newest, oldest, historyDone } = state;
  if (!isId(newest)) return null;
  return [historyDone ? 1 : isId(oldest) && oldest <= newest ? oldest : newest, newest];
}

function ascendingRange(state, after = 0, through = maxId) {
  const { newest } = state;
  if (!isId(newest) || !isCount(after) || !isId(through)) return null;
  const last = Math.min(newest, through);
  return last > after ? [after + 1, last] : null;
}

const complete = (ranges, head) => Boolean(head && ranges[0]?.[0] === 1 && ranges[0][1] >= head);

export function archiveProgressSnapshot(file, now = Date.now(), through, { sfw = false } = {}) {
  const empty = { version: 1, head: 0, countedThrough: maxId, images: [], legacyVideos: [], historyOpen: true, resumeAt: 0,
    stagedImages: 0, indexedVideos: 0, discoveredVideos: 0, dueVideos: false, ...(sfw ? { sfw } : {}) };
  if (!existsSync(file)) return empty;

  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare('PRAGMA user_version').get().user_version !== 3) throw new Error('Der Archivfortschritt benötigt einen gemeinsamen Index.');
    db.exec('BEGIN');
    const states = new Map(db.prepare('SELECT name,value FROM state').all().map(row => [row.name, JSON.parse(row.value)]));
    const state = name => states.get(sfw ? `sfw_${name}` : name) ?? {};
    const scan = state('scan');
    const oldest = state('scan_from_oldest');
    const plan = state('archive_sections');
    const ascending = [ascendingRange(oldest, 0, plan.oldestThrough), ...(plan.sections ?? []).map(({ name, after, through }) =>
      ascendingRange(state(name), after, through))];
    const descending = descendingRange(scan);
    const head = descending?.[1] ?? (oldest.historyDone && isId(oldest.newest) ? oldest.newest : 0);
    const images = mergeRanges([...ascending, descending]);
    const legacy = scan.skippedVideos > 0 ? descendingRange(state('video_feed')) : null;
    const legacyVideos = mergeRanges([...ascending, legacy]);
    const legacyOpen = scan.skippedVideos > 0 && !complete(legacyVideos, legacy?.[1] ?? 0);
    const historyOpen = !complete(images, head) || legacyOpen;
    const resumeAt = Math.max(0, states.get('image_worker')?.resumeAt ?? 0, states.get('video_worker')?.resumeAt ?? 0);
    const countedThrough = through || head || maxId;
    const hasTable = name => db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
    const flagFilter = sfw ? ' AND flags = 1' : '';
    const count = name => hasTable(name) ?
      db.prepare(`SELECT COUNT(*) AS count FROM ${name} WHERE id <= ?${flagFilter}`).get(countedThrough).count : 0;
    const indexedVideos = count('videos');
    const dueVideos = Boolean(hasTable('video_jobs') && db.prepare(`SELECT 1 FROM video_jobs
      WHERE unavailable = 0 AND next_attempt_ms <= ?${flagFilter} LIMIT 1`).get(now));
    return { version: 1, head, countedThrough, images, legacyVideos, historyOpen, resumeAt, stagedImages: count('image_staging'), ...(sfw ? { sfw } : {}),
      indexedVideos, discoveredVideos: indexedVideos + count('video_jobs'), dueVideos };
  } finally { db.close(); }
}

function validate(snapshot) {
  const { version, head, countedThrough, images, legacyVideos, historyOpen, resumeAt, stagedImages, indexedVideos, discoveredVideos,
    dueVideos, sfw } = snapshot ?? {};
  const validRanges = ranges => Array.isArray(ranges) && ranges.every(range =>
    Array.isArray(range) && range.length === 2 && range.every(isId) && range[0] <= range[1]);
  if (version !== 1 || (sfw !== undefined && sfw !== true) || (head !== 0 && !isId(head)) || !isId(countedThrough) ||
      ![resumeAt, stagedImages, indexedVideos, discoveredVideos].every(isCount) ||
      ![historyOpen, dueVideos].every(value => typeof value === 'boolean') || ![images, legacyVideos].every(validRanges)) {
    throw new Error('Ungültiger gespeicherter Archivfortschritt.');
  }
}

function coveredIds(ranges, head) {
  return ranges.reduce((sum, [first, last]) => sum + Math.max(0, Math.min(last, head) - first + 1), 0);
}

export function shouldContinueArchive(before, after, now = Date.now()) {
  validate(before);
  validate(after);
  if (before.sfw !== after.sfw) throw new Error('Der Archivfortschritt gehört zu unterschiedlichen Importbereichen.');
  if (after.resumeAt > now || (!after.historyOpen && !after.dueVideos)) return false;
  const head = before.head || maxId;
  return coveredIds(after.images, head) > coveredIds(before.images, head) ||
    coveredIds(after.legacyVideos, head) > coveredIds(before.legacyVideos, head) ||
    (before.countedThrough === after.countedThrough && (after.stagedImages > before.stagedImages ||
      after.indexedVideos > before.indexedVideos || after.discoveredVideos > before.discoveredVideos));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const [command, file, previous, ...extra] = process.argv.slice(2);
    if (command === 'snapshot' && file && (!previous || previous === '--sfw') && !extra.length) {
      console.log(JSON.stringify(archiveProgressSnapshot(file, Date.now(), undefined, { sfw: previous === '--sfw' })));
    } else if (command === 'compare' && file && previous && !extra.length) {
      const now = Date.now();
      const before = JSON.parse(readFileSync(previous, 'utf8'));
      const after = archiveProgressSnapshot(file, now, before.countedThrough, { sfw: before.sfw === true });
      console.log(shouldContinueArchive(before, after, now) ? 'yes' : 'no');
    } else throw new Error('Aufruf: archive-progress.mjs snapshot <Datenbank> [--sfw] oder compare <Datenbank> <Archivstand>');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
