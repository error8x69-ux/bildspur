import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { cropRowBytes, encodeRows, fingerprint, format, rowBytes } from '../site/fingerprint.mjs';
import { encodePersonalHeader } from '../site/personal-index.mjs';
import { ageRestrictedFlags, allFlags, isPr0Flags, publicFlags } from '../site/pr0-flags.mjs';
import { fingerprintsForIndexCrops } from '../site/query-variants.mjs';
import { encodeVideoPack, maxVideoFrames, maxVideoPackBytes, sampleMs, validateVideoCatalog, videoFormat } from '../site/video-format.mjs';
import { ArchivePausedError, atArchiveDispatch, createArchiveFetch } from './archive-pacer.mjs';
import { archiveRateProbeSeconds, createArchiveRateProbe } from './archive-rate-probe.mjs';
import { expandArchiveSectionPlan } from './archive-section-plan.mjs';
import { requireVideoTools, sampleVideo } from './video-import.mjs';
import { exportPublicPreviews, fillPublicPreviews, rememberPublicPreviews } from './public-previews.mjs';
import recoveredPreviews from './preview-recovered.json' with { type: 'json' };
import { thumbOrigin, validPreviewPath } from '../site/preview-paths.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const source = 'https://pr0.app/api/items/get';
const media = 'https://img.pr0.app/';
const apiOrigin = new URL(source).origin;
const mediaOrigin = new URL(media).origin;
const videoOrigins = ['hot', 'warm', 'cool', 'cold', 'freeze'].map(tier => `https://vid-${tier}.pr0.app`);
const videoRedirectOrigin = 'https://vid.pr0.app';
const maxImageBytes = 16 * 1024 ** 2;
const maxPixels = 25_000_000;
const publicSchema = 1;
const personalSchema = 2;
const sharedSchema = 3;
const packSize = 125000;
const sharedPackSize = 50000;
const sharedPackWindow = 5 * sharedPackSize;
const videoPackWindow = 4 * sharedPackWindow;
const archiveSectionCount = 64;
const archiveIntervalMs = 500;
const archiveVideoWorkers = 12;
const cropBlobBytes = cropRowBytes - rowBytes;
const cropWordCount = cropBlobBytes / Uint32Array.BYTES_PER_ELEMENT;
const imagePath = /^\d{4}\/\d{2}\/\d{2}\/[A-Za-z0-9_-]+\.(?:jpe?g|png|webp|avif|bmp)$/i;
const videoPath = /^\d{4}\/\d{2}\/\d{2}\/(?:[A-Za-z0-9_-]+\.)+(mp4|webm)$/i;
const videoPackPattern = /^v-[a-f0-9]{20}\.bin$/;
const videoRecordBytes = 12;
const videoHashBytes = 2 * Uint32Array.BYTES_PER_ELEMENT;
const minute = 60_000;
const day = 24 * 60 * minute;
const transientVideoFailures = new Set(['http', 'processing']);

function prepareSharedMediaTables(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('CREATE TABLE IF NOT EXISTS public_previews (id INTEGER PRIMARY KEY, path TEXT)');
    const seedPreview = db.prepare('INSERT OR IGNORE INTO public_previews(id, path) VALUES (?, ?)');
    for (const [id, path] of Object.entries(recoveredPreviews)) seedPreview.run(Number(id), path);
    if (!db.prepare('PRAGMA table_info(features)').all().some(column => column.name === 'crop_views')) {
      db.exec(`ALTER TABLE features ADD COLUMN crop_views BLOB CHECK (
        crop_views IS NULL OR (typeof(crop_views) = 'blob' AND length(crop_views) = ${cropBlobBytes})
      )`);
    }
    db.exec(`CREATE TABLE IF NOT EXISTS image_staging (
      id INTEGER PRIMARY KEY,
      source_hash BLOB NOT NULL CHECK (typeof(source_hash) = 'blob' AND length(source_hash) = 32),
      created INTEGER NOT NULL,
      a INTEGER NOT NULL, b INTEGER NOT NULL, c INTEGER NOT NULL, d INTEGER NOT NULL,
      flags INTEGER NOT NULL CHECK (flags BETWEEN 1 AND 31),
      crop_views BLOB CHECK (crop_views IS NULL OR (typeof(crop_views) = 'blob' AND length(crop_views) = ${cropBlobBytes}))
    )`);
    const hasTable = name => db.prepare('SELECT 1 FROM sqlite_schema WHERE type = \'table\' AND name = ?').get(name);
    if (!hasTable('video_jobs')) {
      const oldVideos = hasTable('videos');
      if (oldVideos) db.exec('ALTER TABLE videos RENAME TO videos_before_queue');
      db.exec(`CREATE TABLE videos (
        id INTEGER PRIMARY KEY,
        duration_ms INTEGER NOT NULL CHECK (duration_ms BETWEEN 1 AND 4294967295),
        flags INTEGER NOT NULL CHECK (flags BETWEEN 1 AND 31),
        hashes BLOB NOT NULL CHECK (typeof(hashes) = 'blob' AND length(hashes) BETWEEN ${videoHashBytes} AND ${maxVideoFrames * videoHashBytes}
          AND length(hashes) % ${videoHashBytes} = 0)
      );
      CREATE TABLE video_jobs (
        id INTEGER PRIMARY KEY,
        flags INTEGER NOT NULL CHECK (flags BETWEEN 1 AND 31),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_ms INTEGER NOT NULL DEFAULT 0,
        failure TEXT CHECK (failure IN ('http', 'missing', 'authentication', 'rate-limit', 'processing', 'decode', 'capacity', 'media-path')),
        unavailable INTEGER NOT NULL DEFAULT 0 CHECK (unavailable IN (0, 1))
      );
      CREATE INDEX video_jobs_due ON video_jobs(next_attempt_ms DESC, id DESC) WHERE unavailable = 0;`);
      if (oldVideos) db.exec(`INSERT INTO videos (id,duration_ms,flags,hashes) SELECT id,duration_ms,flags,hashes FROM videos_before_queue;
        DROP TABLE videos_before_queue;`);
      db.exec('CREATE INDEX videos_flags_id ON videos(flags, id DESC)');
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openCatalog(file, { personal = false, shared = false } = {}) {
  if (personal && shared) throw new Error('Wähle genau einen Index aus.');
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  const schema = shared ? sharedSchema : personal ? personalSchema : publicSchema;
  const { user_version: version } = db.prepare('PRAGMA user_version').get();
  if (version !== 0 && version !== schema) {
    db.close();
    throw new Error('Das Indexformat der Datenbank wird nicht unterstützt.');
  }
  const categorized = schema !== publicSchema;
  const flagsColumn = categorized ? ', flags INTEGER NOT NULL CHECK (flags BETWEEN 1 AND 31)' : '';
  db.exec(`PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS features (id INTEGER PRIMARY KEY, created INTEGER, a INTEGER, b INTEGER, c INTEGER, d INTEGER${flagsColumn});
    CREATE TABLE IF NOT EXISTS state (name TEXT PRIMARY KEY, value TEXT);`);
  if (categorized) db.exec('CREATE INDEX IF NOT EXISTS features_flags_id ON features(flags, id)');
  if (shared) prepareSharedMediaTables(db);
  if (version === 0) db.exec(`PRAGMA user_version = ${schema}`);
  return db;
}

function checkpoint(db, name, scope = '') {
  const row = db.prepare('SELECT value FROM state WHERE name = ?').get(scope + name);
  return row ? JSON.parse(row.value) : {};
}

function saveCheckpoint(db, name, state, scope = '') {
  db.prepare('INSERT OR REPLACE INTO state(name,value) VALUES (?,?)').run(scope + name, JSON.stringify(state));
}

const sfwScope = 'sfw_';
const archiveScope = access => access?.publicOnly ? sfwScope : '';

const isId = id => Number.isInteger(id) && id > 0 && id <= 0xffffffff;

function videoOriginCandidates(path) {
  const [year, month] = path.split('/', 2).map(Number);
  const now = new Date();
  const ageInMonths = (now.getUTCFullYear() - year) * 12 + now.getUTCMonth() + 1 - month;
  const first = [1, 12, 36, 72, Infinity].findIndex(limit => ageInMonths <= limit);
  return [...videoOrigins.slice(first), videoRedirectOrigin];
}

function encodeCropBlob(words) {
  if (words?.length !== cropWordCount || !words.some(word => word !== 0)) return null;
  return encodeHashBlob(words);
}

function encodeHashBlob(words) {
  const blob = Buffer.alloc(words.length * Uint32Array.BYTES_PER_ELEMENT);
  for (const [index, word] of words.entries()) blob.writeUInt32LE(word, index * Uint32Array.BYTES_PER_ELEMENT);
  return blob;
}

function decodeCropBlob(blob) {
  if (!blob?.some(byte => byte !== 0)) return null;
  return decodeHashBlob(blob);
}

function decodeHashBlob(blob) {
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  return Uint32Array.from({ length: blob.byteLength / Uint32Array.BYTES_PER_ELEMENT },
    (_, index) => view.getUint32(index * Uint32Array.BYTES_PER_ELEMENT, true));
}

async function get(url, request, deadline, accept, { cookie, redirect } = {}) {
  const headers = { Accept: accept, 'User-Agent': 'Bildspur/1.0 (image index)' };
  if (cookie) headers.Cookie = cookie;
  return atArchiveDispatch(request, deadline, async dispatch => {
    if (accept !== 'video/*') {
      const timeout = AbortSignal.timeout(20000);
      const signal = deadline ? AbortSignal.any([timeout, deadline]) : timeout;
      return dispatch(url, { signal, headers, redirect });
    }
    const timeout = new AbortController();
    const signal = deadline ? AbortSignal.any([timeout.signal, deadline]) : timeout.signal;
    const timer = setTimeout(() => timeout.abort(new DOMException('Zeitlimit für Videoantwort erreicht.', 'TimeoutError')), 20000);
    try {
      return await dispatch(url, { signal, headers, redirect });
    } finally {
      clearTimeout(timer);
    }
  });
}

const cookieValue = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/;

class SourceFailure extends Error {
  constructor(reason, status, retryAfter) {
    super(status ? `pr0gramm meldet HTTP ${status}.` : 'pr0gramm liefert keine vollständigen Videodaten.');
    this.reason = reason;
    this.retryAfter = retryAfter;
  }
}

async function responseFailure(response) {
  const { status, headers } = response;
  await response.body?.cancel().catch(() => {});
  const reason = status === 429 ? 'rate-limit' : status === 401 || status === 403 ? 'authentication' :
    status === 404 || status === 410 ? 'missing' : 'http';
  return new SourceFailure(reason, status, headers.get('retry-after'));
}

async function getAuthorizedMedia(url, request, deadline, accept, cookie) {
  const redirect = url.origin === videoRedirectOrigin ? 'manual' : 'error';
  const response = await get(url, request, deadline, accept, { cookie, redirect });
  if (redirect !== 'manual' || ![301, 302, 303, 307, 308].includes(response.status)) return response;
  const location = response.headers.get('location');
  await response.body?.cancel().catch(() => {});
  const target = location && URL.parse(location, url);
  if (!target || !videoOrigins.includes(target.origin) || target.username || target.password ||
      target.pathname !== url.pathname || target.search || target.hash) throw new SourceFailure('http');
  return get(target, request, deadline, accept, { cookie, redirect: 'error' });
}

function retryAt(failure, now, fallback) {
  const header = failure.retryAfter?.trim();
  const supplied = header && (/^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header));
  return Number.isSafeInteger(supplied) && supplied > now && supplied <= 8.64e15 ? supplied : now + fallback;
}

export function createPersonalAccess(input, request = fetch) {
  const session = input.trim().replace(/^me=/, '');
  if (!cookieValue.test(session)) throw new Error('Das pr0gramm-Sitzungscookie hat kein gültiges Format.');
  let token;
  let expiresAt = 0;
  let tokenRefresh;
  let verified = false;

  async function api(url, deadline) {
    if (url.origin !== apiOrigin || url.username || url.password) throw new Error('Unerwartete Herkunft für die pr0gramm-API.');
    return get(url, request, deadline, 'application/json', { cookie: `me=${session}`, redirect: 'error' });
  }

  async function json(path, deadline) {
    const response = await api(new URL(path, apiOrigin), deadline);
    if (!response.ok) throw await responseFailure(response);
    return response.json();
  }

  return {
    async verify(deadline, flags = allFlags) {
      verified = false;
      const age = await json('/api/user/ageVerified', deadline);
      if (age?.verified !== true) throw new Error('Die pr0gramm-Sitzung ist ungültig oder das Konto ist nicht altersverifiziert.');
      const policy = await json('/api/user/getExcludedFlags', deadline);
      if (!Array.isArray(policy?.excludedFlags)) throw new Error('Die Kategoriefreigaben des Kontos konnten nicht geprüft werden.');
      const now = Date.now();
      if (policy.excludedFlags.some(entry => isPr0Flags(entry?.flag) && (entry.flag & flags) && Number(entry.validUntil) * 1000 > now)) {
        throw new Error('Das pr0gramm-Konto schließt derzeit mindestens eine Kategorie aus.');
      }
      verified = true;
    },
    async feed(url, deadline) {
      if (!verified) throw new Error('Die pr0gramm-Sitzung muss vor dem Import geprüft werden.');
      return api(url, deadline);
    },
    async image(url, flags, deadline, accept = 'image/*', thumbnail = false) {
      const expectedOrigin = thumbnail
        ? url.origin === thumbOrigin && validPreviewPath(url.pathname.slice(1)) && !url.search && !url.hash
        : accept === 'video/*' ? videoOrigins.includes(url.origin) || url.origin === videoRedirectOrigin : url.origin === mediaOrigin;
      if (!verified || !expectedOrigin || url.username || url.password) {
        throw new Error('Unerwartete Herkunft für die pr0gramm-Medienquelle.');
      }
      if (!(flags & ageRestrictedFlags)) return getAuthorizedMedia(url, request, deadline, accept);
      if (expiresAt - Date.now() <= 60_000) {
        tokenRefresh ??= json('/api/user/avToken', deadline).then(fresh => {
          const expiry = Number(fresh?.validUntil) * 1000;
          if (typeof fresh?.token !== 'string' || !cookieValue.test(fresh.token) || !Number.isFinite(expiry) || expiry <= Date.now()) {
            throw new Error('pr0gramm hat keinen gültigen Altersnachweis für Medien ausgestellt.');
          }
          token = fresh.token;
          expiresAt = expiry;
        }).finally(() => { tokenRefresh = undefined; });
        await tokenRefresh;
      }
      return getAuthorizedMedia(url, request, deadline, accept, `av=${token}`);
    },
  };
}

export function createPublicAccess(request = fetch) {
  return {
    publicOnly: true,
    async verify() {},
    async feed(url, deadline) {
      const flags = url.searchParams.getAll('flags');
      if (url.origin !== apiOrigin || url.pathname !== '/api/items/get' || url.username || url.password || url.hash ||
          flags.length !== 1 || flags[0] !== String(publicFlags)) {
        throw new Error('Der öffentliche Import erwartet eine SFW-Abfrage an pr0gramm.');
      }
      return get(url, request, deadline, 'application/json', { redirect: 'error' });
    },
    async image(url, flags, deadline, accept = 'image/*') {
      const path = url.pathname.slice(1);
      const allowed = accept === 'video/*' ? videoPath.test(path) &&
        (videoOrigins.includes(url.origin) || url.origin === videoRedirectOrigin) :
        accept === 'image/*' && imagePath.test(path) && url.origin === mediaOrigin;
      if (flags !== publicFlags || !allowed || url.username || url.password || url.search || url.hash) {
        throw new Error('Der öffentliche Import erwartet eine pr0gramm-Medienquelle der Kategorie SFW.');
      }
      return getAuthorizedMedia(url, request, deadline, accept);
    },
  };
}

async function fetchPostMedia(item, video, access, request, deadline, delay) {
  const origins = video ? videoOriginCandidates(item.image) : [media];
  const accept = video ? 'video/*' : 'image/*';
  for (const [index, origin] of origins.entries()) {
    await wait(delay, undefined, { signal: deadline });
    const url = new URL(item.image, origin);
    const reply = access ? await access.image(url, item.flags, deadline, accept) : await get(url, request, deadline, accept);
    if (index === origins.length - 1 || (reply.status !== 404 && reply.status !== 410)) return reply;
    await reply.body?.cancel().catch(() => {});
  }
  throw new Error('Für die pr0gramm-Medienquelle fehlt der Server.');
}

function enqueueVideos(db, items) {
  const insert = db.prepare(`INSERT OR IGNORE INTO video_jobs(id,flags) SELECT ?,?
    WHERE NOT EXISTS (SELECT 1 FROM videos WHERE id = ?)`);
  let queued = 0;
  for (const { id, flags } of items) queued += Number(insert.run(id, flags, id).changes);
  return queued;
}

function mediaPaths(item) {
  const variants = Array.isArray(item.variants) ? item.variants.filter(variant =>
    videoPath.test(variant?.path) && /^video\/(?:mp4|webm)(?:$|;)/i.test(variant?.mimeType)) : [];
  const size = variant => variant.fileSize > 0 ? variant.fileSize : Infinity;
  variants.sort((first, second) => size(first) - size(second));
  return [...new Set([...variants.map(variant => variant.path), item.image].filter(path => videoPath.test(path)))];
}

function isVideo(item) {
  return videoPath.test(item.image) || (Array.isArray(item.variants) && item.variants.some(variant => videoPath.test(variant?.path)));
}

export function catalogImportResumeAt(db) {
  return Math.max(checkpoint(db, 'image_worker').resumeAt ?? 0, checkpoint(db, 'video_worker').resumeAt ?? 0);
}

function pauseImageWorker(db, retryAfter, now) {
  const resumeAt = Math.max(catalogImportResumeAt(db), retryAt({ retryAfter }, now, 5 * minute));
  saveCheckpoint(db, 'image_worker', { resumeAt });
}

function checkImagePause(db, now) {
  const resumeAt = catalogImportResumeAt(db);
  if (resumeAt > now) throw new Error(`Bildimport pausiert bis ${new Date(resumeAt).toISOString()}.`);
}

async function readImageRow(item, { decode, shared, access, request, signal, failPage }) {
  const url = new URL(item.image, media);
  const reply = access ? await access.image(url, item.flags, signal, 'image/*') : await get(url, request, signal, 'image/*');
  if (reply.status === 429) failPage(new SourceFailure('rate-limit', 429, reply.headers.get('retry-after')));
  if (!reply.ok) {
    await reply.body?.cancel().catch(() => {});
    if (reply.status === 404 || reply.status === 410) return null;
    throw new Error(`Bildquelle für Post ${item.id} meldet HTTP ${reply.status}. Die Seite wird beim nächsten Lauf erneut verarbeitet.`);
  }
  if (Number(reply.headers.get('content-length')) > maxImageBytes) {
    await reply.body?.cancel().catch(() => {});
    return null;
  }
  if (!reply.body) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of reply.body) {
    size += chunk.length;
    if (size > maxImageBytes) return null;
    chunks.push(chunk);
  }
  try {
    const { data, info } = await decode(Buffer.concat(chunks));
    const hash = fingerprint(data, info.width, info.height);
    if (!hash) return null;
    const cropBlob = shared ? encodeCropBlob(fingerprintsForIndexCrops(data, info.width, info.height)) : null;
    const rawDate = Number.isInteger(item.created) && item.created >= 0 && item.created <= 0xffffffff ? item.created : 0;
    const date = shared && (item.flags & ageRestrictedFlags) !== 0 ? 0 : rawDate;
    return { id: item.id, date, hash, flags: item.flags, cropBlob };
  } catch {
    // A missing or undecodable image does not block the rest of this API page.
    return null;
  }
}

function imageRequestSlots(db, delay, now) {
  let nextStart = 0;
  let ready = Promise.resolve();
  return (load, signal) => {
    const slot = ready.then(async () => {
      let remaining = nextStart - performance.now();
      while (remaining > 0) {
        await wait(Math.ceil(remaining), undefined, { signal });
        remaining = nextStart - performance.now();
      }
      signal.throwIfAborted();
      checkImagePause(db, now());
      const loading = load();
      nextStart = performance.now() + delay;
      // The gate advances as soon as the request starts, while the lane waits for its image.
      return { loading };
    });
    ready = slot.catch(() => {});
    return slot;
  };
}

function archivePageSlots(limit) {
  let active = 0;
  const pending = [];

  function release() {
    const next = pending.shift();
    if (next) {
      next.signal.removeEventListener('abort', next.abort);
      next.resolve(release);
    } else active--;
  }

  return function reserve(signal) {
    signal.throwIfAborted();
    if (active < limit) {
      active++;
      return Promise.resolve(release);
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, signal, abort() {
        pending.splice(pending.indexOf(entry), 1);
        reject(signal.reason);
      } };
      pending.push(entry);
      signal.addEventListener('abort', entry.abort, { once: true });
    });
  };
}

function stagedImageRows(db) {
  return {
    read: db.prepare('SELECT created,a,b,c,d,crop_views FROM image_staging WHERE id = ? AND flags = ? AND source_hash = ?'),
    write: db.prepare(`INSERT OR REPLACE INTO image_staging(id,source_hash,created,a,b,c,d,flags,crop_views)
      SELECT ?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM features WHERE id = ?)`),
  };
}

async function readImageRows(db, images, { startImage, lanes, deadline, now, stageImages, ...options }) {
  const controller = new AbortController();
  const signal = deadline ? AbortSignal.any([deadline, controller.signal]) : controller.signal;
  const rows = new Array(images.length);
  let next = 0;
  let failure;
  function failPage(error) {
    if (error instanceof SourceFailure && error.reason === 'rate-limit') pauseImageWorker(db, error.retryAfter, now());
    if (failure === undefined) {
      failure = error;
      controller.abort(error);
    }
  }
  const settings = { ...options, signal, failPage };
  const staging = stageImages ? stagedImageRows(db) : undefined;

  async function lane() {
    try {
      while (next < images.length && !signal.aborted) {
        const index = next++;
        const item = images[index];
        const sourceHash = staging && createHash('sha256').update(item.image).digest();
        const cached = staging?.read.get(item.id, item.flags, sourceHash);
        if (cached) {
          const { created, a, b, c, d, crop_views: cropBlob } = cached;
          rows[index] = { id: item.id, date: created, hash: [a, b, c, d], flags: item.flags, cropBlob };
          continue;
        }
        const { loading } = await startImage(() => readImageRow(item, settings), signal);
        const row = await loading;
        rows[index] = row;
        if (row && staging) staging.write.run(row.id, sourceHash, row.date, ...row.hash, row.flags, row.cropBlob, row.id);
      }
    } catch (error) {
      if (error !== failure) failPage(error);
    }
  }

  await Promise.all(Array.from({ length: Math.min(lanes, images.length) }, lane));
  if (failure !== undefined) throw failure;
  deadline?.throwIfAborted();
  return rows;
}

function imageMode(db, access) {
  const schema = db.prepare('PRAGMA user_version').get().user_version;
  const shared = schema === sharedSchema;
  const categorized = schema === personalSchema || shared;
  const scope = archiveScope(access);
  if (categorized !== Boolean(access) || (scope && !shared)) throw new Error('Der Import passt nicht zum gewählten Index und zur pr0gramm-Sitzung.');
  return { shared, categorized, scope };
}

async function readImageFeed(db, { request, deadline, categorized, access, now }, parameter, cursor) {
  checkImagePause(db, now());
  deadline?.throwIfAborted();
  const url = new URL(source);
  url.searchParams.set('flags', categorized && !access.publicOnly ? allFlags : publicFlags);
  if (parameter) url.searchParams.set(parameter, cursor);
  const response = categorized ? await access.feed(url, deadline) : await get(url, request, deadline, 'application/json');
  if (!response.ok) {
    if (response.status === 429) pauseImageWorker(db, response.headers.get('retry-after'), now());
    await response.body?.cancel().catch(() => {});
    throw new Error(`pr0gramm-API meldet HTTP ${response.status}. Der letzte gespeicherte Stand bleibt erhalten.`);
  }
  const feed = await response.json();
  if (!Array.isArray(feed.items) || feed.error || feed.limitedSearch) throw new Error('Die pr0gramm-API liefert keine vollständige Seite.');
  if (feed.items.some(item => !isId(item?.id))) throw new Error('Die pr0gramm-API liefert ungültige Post-IDs.');
  return feed;
}

async function listImagePage(db, { cursor, newest, ...options }) {
  const feed = await readImageFeed(db, options, cursor ? 'older' : undefined, cursor);
  const items = feed.items.filter(item => !cursor || item.id < cursor);
  const atEnd = feed.atEnd === true;
  if (!items.length && (!atEnd || (!cursor && !newest))) throw new Error('Die API-Seite bewegt den Import nicht weiter.');
  const oldest = items.length ? Math.min(...items.map(item => item.id)) : cursor;
  const top = items.length ? Math.max(...items.map(item => item.id)) : 0;
  return { items, oldest, top, atEnd };
}

async function listAscendingImagePage(db, cursor, options) {
  const feed = await readImageFeed(db, options, 'newer', cursor);
  const listed = feed.items;
  const atStart = feed.atStart === true;
  if (listed.some(item => item.id < cursor) || new Set(listed.map(item => item.id)).size !== listed.length ||
      (feed.atStart !== undefined && typeof feed.atStart !== 'boolean')) {
    throw new Error('Die pr0gramm-API liefert eine ungültige aufsteigende Archivseite.');
  }
  const items = listed.filter(item => item.id > cursor);
  if (!items.length) {
    if (!atStart || !cursor) throw new Error('Der aufsteigende Archivcursor bewegt sich nicht weiter.');
    return { items, oldest: cursor, top: cursor, atStart };
  }
  const oldest = Math.min(...items.map(item => item.id));
  const top = Math.max(...items.map(item => item.id));
  // Verify the same interval from the documented older edge before committing any new coverage.
  const preceding = await readImageFeed(db, options, 'older', top);
  const verified = preceding.items.filter(item => item.id > cursor && item.id < top).map(item => item.id);
  const expected = new Set(items.filter(item => item.id < top).map(item => item.id));
  if (preceding.items.some(item => item.id > top) ||
      (!preceding.items.some(item => item.id <= cursor) && preceding.atEnd !== true) ||
      verified.length !== expected.size || new Set(verified).size !== verified.length || verified.some(id => !expected.has(id))) {
    throw new Error('Die pr0gramm-API bestätigt die lückenlose aufsteigende Archivseite nicht.');
  }
  return { items, oldest, top, atStart };
}

function queueArchivePageVideos(db, videos, { access, now }) {
  let queued;
  db.exec('BEGIN IMMEDIATE');
  try {
    queued = enqueueVideos(db, videos);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  rememberVideoPosts(db, access, videos, now());
  return queued;
}

async function prepareImagePage(db, items, { shared, categorized, scope, floor = 0, onQueuedVideos, ...options }) {
  if (shared) rememberPublicPreviews(db, items);
  const hasRow = db.prepare('SELECT 1 FROM features WHERE id = ?');
  const images = [];
  const videos = [];
  for (const item of items) {
    const flagsAllowed = categorized && !scope ? isPr0Flags(item.flags) : item.flags === publicFlags;
    if (!flagsAllowed || item.id <= floor) continue;
    if (shared && isVideo(item)) {
      videos.push(item);
      continue;
    }
    if (imagePath.test(item.image) && !hasRow.get(item.id)) images.push(item);
  }
  if (onQueuedVideos && videos.length) {
    options.deadline?.throwIfAborted();
    const queued = queueArchivePageVideos(db, videos, options);
    videos.length = 0;
    if (queued) onQueuedVideos(queued);
  }
  const loaded = await readImageRows(db, images, { ...options, shared });
  const rows = loaded.filter(Boolean);
  const skippedIds = images.filter((_, position) => !loaded[position]).map(item => item.id);
  return { rows, videos, skipped: skippedIds.length, skippedIds };
}

function writeImageRows(db, { rows, videos }, { shared, categorized }) {
  const columns = shared ? 'id,created,a,b,c,d,flags,crop_views' : categorized ? 'id,created,a,b,c,d,flags' : 'id,created,a,b,c,d';
  const placeholders = shared ? '?,?,?,?,?,?,?,?' : categorized ? '?,?,?,?,?,?,?' : '?,?,?,?,?,?';
  const insert = db.prepare(`INSERT OR IGNORE INTO features (${columns}) VALUES (${placeholders})`);
  let added = 0;
  for (const { id, date, hash, flags, cropBlob } of rows) {
    const values = [id, date, ...hash];
    if (categorized) values.push(flags);
    if (shared) values.push(cropBlob);
    added += Number(insert.run(...values).changes);
  }
  const queuedVideos = shared && videos.length ? enqueueVideos(db, videos) : 0;
  return { added, queuedVideos };
}

function clearStagedImages(db, lower, upper, scope) {
  if (scope === sfwScope) db.prepare('DELETE FROM image_staging WHERE id BETWEEN ? AND ? AND flags = ?').run(lower, upper, publicFlags);
  else db.prepare('DELETE FROM image_staging WHERE id BETWEEN ? AND ?').run(lower, upper);
}

function commitImagePage(db, state, { oldest, top, atEnd }, prepared, { refresh, pending, shared, categorized, scope, floor = 0 }) {
  const { skipped } = prepared;
  const done = Boolean(atEnd || (refresh && oldest && oldest <= pending.floor) || (floor && oldest <= floor + 1));
  const boundary = floor && done ? floor + 1 : oldest;
  const updated = { ...state, checkedAt: new Date().toISOString(), skippedImages: (state.skippedImages ?? 0) + skipped };
  if (refresh) {
    if (done) {
      updated.newest = pending.top || Math.max(top, pending.floor);
      delete updated.refresh;
    } else {
      updated.refresh = { floor: pending.floor, top: pending.top || top, cursor: oldest };
    }
  } else {
    updated.newest = state.newest || top;
    if (floor && updated.newest < boundary) throw new Error('Das absteigende Archivende liegt vor dem bestätigten oberen Cursor.');
    updated.oldest = boundary;
    if (!floor) updated.historyDone = done;
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    if (JSON.stringify(checkpoint(db, 'scan', scope)) !== JSON.stringify(state)) throw new Error('Ein anderer Import hat den Stand geändert. Starte den Import erneut.');
    const { added, queuedVideos } = writeImageRows(db, prepared, { shared, categorized });
    if (shared && !refresh && isId(boundary)) clearStagedImages(db, boundary, state.oldest ? state.oldest - 1 : top, scope);
    saveCheckpoint(db, 'scan', updated, scope);
    db.exec('COMMIT');
    const result = shared ? { done, added, skipped, oldest: boundary, queuedVideos } : { done, added, skipped, oldest: boundary };
    return { updated, result };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function restrictImageRows({ rows, videos, skippedIds }, includes) {
  const skipped = skippedIds.filter(includes).length;
  return { rows: rows.filter(row => includes(row.id)), videos: videos.filter(item => includes(item.id)), skipped };
}

function imageFrontsMeet(descending, ascending) {
  return Boolean(descending.oldest && ascending.newest >= descending.oldest);
}

function checkAscendingPageEnd({ atStart, top }, section, cutoff) {
  if (atStart && top < (section?.through ?? cutoff) && (section || cutoff !== Infinity)) {
    throw new Error('Der aufsteigende Archivcursor endet vor der bestätigten Gegengrenze.');
  }
}

function commitAscendingImagePage(db, state, { oldest, top, atStart }, prepared, mode, section) {
  const key = section?.name ?? 'scan_from_oldest';
  db.exec('BEGIN IMMEDIATE');
  try {
    if (JSON.stringify(checkpoint(db, key, mode.scope)) !== JSON.stringify(state)) {
      throw new Error('Ein anderer Archivcrawler hat den aufsteigenden Stand geändert.');
    }
    const descending = section ? {} : checkpoint(db, 'scan', mode.scope);
    if (!section && (descending.historyDone || imageFrontsMeet(descending, state))) {
      db.exec('COMMIT');
      return { updated: state, result: { oldest: state.oldest, newest: state.newest, done: true, added: 0, skipped: 0, queuedVideos: 0 } };
    }
    const cutoff = section ? section.through + 1 : descending.oldest ?? Infinity;
    checkAscendingPageEnd({ atStart, top }, section, cutoff);
    const crossed = top >= (section ? section.through : cutoff);
    const done = crossed || atStart;
    const filtered = restrictImageRows(prepared, id => id < cutoff);
    const { added, queuedVideos } = writeImageRows(db, filtered, mode);
    const newest = section && done ? section.through : Math.max(state.newest ?? 0, Math.min(top, cutoff));
    if (mode.shared) clearStagedImages(db, (state.newest ?? section?.after ?? 0) + 1, newest, mode.scope);
    const updated = {
      ...state, oldest: state.oldest ?? (section && oldest > newest ? undefined : Math.min(oldest, newest)),
      newest, checkedAt: new Date().toISOString(),
      skippedImages: (state.skippedImages ?? 0) + filtered.skipped,
    };
    if (section) Object.assign(updated, { after: section.after, through: section.through, sectionDone: done });
    else if (atStart && cutoff === Infinity) updated.historyDone = true;
    saveCheckpoint(db, key, updated, mode.scope);
    db.exec('COMMIT');
    return { updated, result: { oldest: updated.oldest, newest, done, added, skipped: filtered.skipped, queuedVideos } };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function scanPage(db, { refresh = false, request = fetch, decode, delay = 250, deadline, access, now = Date.now, onQueuedVideos } = {}) {
  const mode = imageMode(db, access);
  const state = checkpoint(db, 'scan', mode.scope);
  if (refresh && !state.newest) throw new Error('Führe zuerst einen normalen scan aus.');
  if (!refresh && state.historyDone) return { done: true, added: 0, skipped: 0 };
  const pending = refresh ? state.refresh ?? { floor: state.newest } : {};
  const cursor = refresh ? pending.cursor : state.oldest;
  const options = { ...mode, request, decode, deadline, access, now, startImage: imageRequestSlots(db, delay, now), lanes: 3, onQueuedVideos };
  const page = await listImagePage(db, { ...options, cursor, newest: state.newest });
  const prepared = await prepareImagePage(db, page.items, { ...options, floor: pending.floor });
  deadline?.throwIfAborted();
  return commitImagePage(db, state, page, prepared, { ...mode, refresh, pending }).result;
}

export async function scanArchiveFromOldest(db, options = {}) {
  return crawlImageArchive(db, options, true);
}

export async function scanArchivePages(db, options = {}) {
  return crawlImageArchive(db, options, false);
}

async function crawlImageArchive(db, { pages, request = fetch, decode, delay = 0, deadline, access, now = Date.now, onPage, onQueuedVideos,
  section, floor = 0, reservePage }, ascending) {
  if (!Number.isInteger(pages) || pages < 1) throw new RangeError('Der Archivimport benötigt mindestens eine Seite.');
  if (!Number.isInteger(floor) || floor < 0 || floor >= 0xffffffff || (ascending && floor)) {
    throw new RangeError('Die Untergrenze des absteigenden Archivimports ist ungültig.');
  }
  if (section !== undefined && (!ascending || !section || !/^scan_[a-z0-9_]{1,60}$/.test(section.name) ||
      !Number.isInteger(section.after) || section.after < 0 || !isId(section.through) || section.through <= section.after)) {
    throw new RangeError('Die Grenzen des aufsteigenden Archivabschnitts sind ungültig.');
  }
  const mode = imageMode(db, access);
  const controller = new AbortController();
  const signal = deadline ? AbortSignal.any([deadline, controller.signal]) : controller.signal;
  const options = { ...mode, request, decode, deadline: signal, access, now, startImage: imageRequestSlots(db, delay, now), lanes: 2, stageImages: mode.shared };
  const prefetch = section && section.name !== 'scan_from_oldest' ? 1 : 4;
  const readOpposite = section ? () => ({}) : () => checkpoint(db, ascending ? 'scan' : 'scan_from_oldest', mode.scope);
  let state = checkpoint(db, ascending ? section?.name ?? 'scan_from_oldest' : 'scan', mode.scope);
  const adoptingOldest = section?.name === 'scan_from_oldest' && section.after === 0 && state.through === undefined &&
    isId(state.newest) && state.newest < section.through;
  if (section && !adoptingOldest && Object.keys(state).length && (state.after !== section.after || state.through !== section.through)) {
    throw new Error('Die Grenzen des gespeicherten Archivabschnitts weichen vom Importplan ab.');
  }
  if (ascending && !section && state.through !== undefined) {
    throw new Error('Der gespeicherte Archivabschnitt benötigt seine ursprünglichen Grenzen.');
  }
  let cursor = ascending ? state.newest ?? section?.after ?? 0 : state.oldest;
  const combinedHistoryDone = opposite => !section && (ascending
    ? Boolean(opposite.historyDone || imageFrontsMeet(opposite, state))
    : Boolean((state.newest && opposite.historyDone) || imageFrontsMeet(state, opposite)));
  let end = Boolean(state.historyDone || state.sectionDone || (floor && state.oldest <= floor + 1) || combinedHistoryDone(readOpposite()));
  let planned = 0;
  let stopped = false;
  let planningFailure;
  const pending = [];
  const total = { pages: 0, added: 0, skipped: 0, queuedVideos: 0, oldest: state.oldest, done: end };
  if (ascending) total.newest = state.newest;
  if (onQueuedVideos) options.onQueuedVideos = queued => {
    total.queuedVideos += queued;
    onQueuedVideos(queued);
  };

  try {
    while (pending.length || (!end && !stopped && planned < pages)) {
      while (pending.length < prefetch && !end && !stopped && planned < pages) {
        if (combinedHistoryDone(readOpposite())) {
          end = true;
          total.done = true;
          break;
        }
        let page;
        let release;
        let opposite;
        let cutoff;
        try {
          release = await reservePage?.(signal);
          page = ascending
            ? await listAscendingImagePage(db, cursor, options)
            : await listImagePage(db, { ...options, cursor, newest: state.newest });
          opposite = readOpposite();
          cutoff = section ? section.through + 1 : opposite.oldest ?? Infinity;
          if (ascending) checkAscendingPageEnd(page, section, cutoff);
        } catch (error) {
          release?.();
          planningFailure = error;
          stopped = true;
          break;
        }
        if (stopped) {
          release?.();
          break;
        }
        const items = ascending ? page.items.filter(item => item.id < cutoff) : page.items;
        cursor = ascending ? page.top : page.oldest;
        end = ascending ? Boolean(page.atStart || page.top >= (section ? section.through : cutoff) || opposite.historyDone)
          : Boolean(page.atEnd || (floor && page.oldest <= floor + 1) ||
            (page.oldest && opposite.newest >= page.oldest) || (state.newest && opposite.historyDone));
        planned++;
        const processing = prepareImagePage(db, items, { ...options, floor: ascending ? 0 : Math.max(floor, opposite.newest ?? 0) }).finally(release).then(
          result => ({ result }),
          failure => {
            stopped = true;
            return { failure };
          },
        );
        pending.push({ page, processing });
      }
      if (!pending.length) break;
      const { page, processing } = pending.shift();
      const outcome = await processing;
      const opposite = readOpposite();
      if (combinedHistoryDone(opposite)) {
        total.done = true;
        break;
      }
      if ('failure' in outcome) throw outcome.failure;
      const prepared = ascending || opposite.newest === undefined ? outcome.result : restrictImageRows(outcome.result, id => id > opposite.newest);
      // The next page is committed only after every earlier page in this direction.
      const { updated, result } = ascending
        ? commitAscendingImagePage(db, state, page, prepared, mode, section)
        : commitImagePage(db, state, page, prepared, { ...mode, floor });
      state = updated;
      total.pages++;
      total.added += result.added;
      total.skipped += result.skipped;
      total.queuedVideos += result.queuedVideos ?? 0;
      total.oldest = result.oldest;
      if (ascending) total.newest = result.newest;
      total.done = result.done || combinedHistoryDone(opposite);
      onPage?.({ ...result, done: total.done }, total.pages);
      if (total.done) break;
    }
    if (planningFailure && !total.done) throw planningFailure;
    return total;
  } finally {
    controller.abort();
    await Promise.all(pending.map(({ processing }) => processing));
  }
}

function videoSession(db, access) {
  if (!access || db.prepare('PRAGMA user_version').get().user_version !== sharedSchema) {
    throw new Error('Der Videoimport benötigt einen gemeinsamen Index und eine pr0gramm-Sitzung.');
  }
}

const videoActivity = new WeakMap();
const videoMetadataSession = Symbol('videoMetadataSession');
const videoMetadataLimit = 1024;
const videoMetadataLifetime = 5 * minute;
const cachedVideoBurst = 3;
const videoBatchWidth = 100;
const videoBatchMinimum = 4;

function getVideoActivity(db) {
  let activity = videoActivity.get(db);
  if (!activity) {
    activity = { ids: new Set(), metadata: new Map(), batches: new WeakMap(), requestAfter: 0, cachedStreak: 0, retryTurn: true,
      batchReplies: 0, exactReplies: 0 };
    videoActivity.set(db, activity);
  }
  return activity;
}

function rememberVideoPosts(db, access, items, now, skipId) {
  const { metadata } = getVideoActivity(db);
  const session = access[videoMetadataSession] ?? access;
  const pending = db.prepare('SELECT 1 FROM video_jobs WHERE id = ? AND unavailable = 0');
  for (const item of items) {
    if (!isId(item?.id) || item.id === skipId || !isPr0Flags(item.flags) || (access.publicOnly && item.flags !== publicFlags) ||
        !pending.get(item.id)) continue;
    const paths = mediaPaths(item);
    if (!paths.length || paths.length > 16 || paths.some(path => path.length > 256)) continue;
    // Delivery paths belong only to the current process and authenticated session.
    metadata.delete(item.id);
    metadata.set(item.id, { session, paths, flags: item.flags, expiresAt: now + videoMetadataLifetime });
    if (metadata.size > videoMetadataLimit) metadata.delete(metadata.keys().next().value);
  }
}

function takeVideoMetadata(activity, access, id, now) {
  const metadata = activity.metadata.get(id);
  if (!metadata || metadata.session !== (access[videoMetadataSession] ?? access)) return undefined;
  activity.metadata.delete(id);
  if (metadata.expiresAt > now) return metadata;
}

function findCachedVideoJob(db, { ids, metadata }, access, now, scope) {
  const session = access[videoMetadataSession] ?? access;
  const eligible = db.prepare(`SELECT id, attempts, failure FROM video_jobs
    WHERE id = ? AND unavailable = 0 AND next_attempt_ms <= ? ${scope}`);
  for (const [id, entry] of metadata) {
    if (entry.expiresAt <= now) metadata.delete(id);
    else if (entry.session === session && !ids.has(id)) {
      const job = eligible.get(id, now);
      if (job) return job;
    }
  }
}

function chooseVideoJob(db, activity, access, now, preferMetadata) {
  const { ids, metadata } = activity;
  const session = access[videoMetadataSession] ?? access;
  const scope = access.publicOnly ? `AND flags = ${publicFlags}` : '';
  function dueJob(retryOnly, oldestFirst, uncachedOnly = false) {
    const limit = ids.size + (uncachedOnly ? metadata.size : 0) + 1;
    const candidates = db.prepare(`SELECT id, attempts, failure FROM video_jobs
      WHERE unavailable = 0 AND next_attempt_ms <= ? ${scope} ${retryOnly ? 'AND next_attempt_ms > 0' : ''}
      ORDER BY next_attempt_ms ${oldestFirst ? 'ASC' : 'DESC'}, id ${oldestFirst ? 'ASC' : 'DESC'} LIMIT ?`).iterate(now, limit);
    for (const candidate of candidates) {
      if (ids.has(candidate.id)) continue;
      const entry = uncachedOnly && metadata.get(candidate.id);
      if (entry?.session === session && entry.expiresAt > now) continue;
      return candidate;
    }
  }
  if (!preferMetadata) return dueJob(false, false);

  const cached = activity.cachedStreak < cachedVideoBurst && findCachedVideoJob(db, activity, access, now, scope);
  if (cached) {
    activity.cachedStreak++;
    return cached;
  }
  activity.cachedStreak = 0;
  // Give alternating turns to retries and the oldest uncached posts when fresh listings keep arriving.
  const retry = activity.retryTurn && dueJob(true, true);
  activity.retryTurn = !activity.retryTurn;
  return retry || dueJob(false, true, true) || dueJob(false, true);
}

class VideoImportPaused extends Error {
  constructor(resumeAt) {
    super('Der Quellserver hat den Import pausiert.');
    this.resumeAt = resumeAt;
  }
}

function isVideoImportPause(error) {
  return error instanceof VideoImportPaused || error instanceof ArchivePausedError;
}

function pacedVideoAccess(db, activity, access, delay, now) {
  async function send(request, deadline) {
    while (true) {
      deadline?.throwIfAborted();
      const resumeAt = catalogImportResumeAt(db);
      if (resumeAt > now()) throw new VideoImportPaused(resumeAt);
      const remaining = Math.ceil(activity.requestAfter - performance.now());
      if (remaining <= 0) break;
      await wait(remaining, undefined, { signal: deadline });
    }
    activity.requestAfter = performance.now() + delay;
    return request();
  }
  return {
    [videoMetadataSession]: access[videoMetadataSession] ?? access,
    publicOnly: access.publicOnly === true,
    feed(url, deadline) {
      return send(() => access.feed(url, deadline), deadline);
    },
    image(url, flags, deadline, accept) {
      return send(() => access.image(url, flags, deadline, accept), deadline);
    },
  };
}

function pauseVideoWorker(db, failure, now) {
  if (failure.reason !== 'rate-limit' && failure.reason !== 'authentication') return null;
  const state = checkpoint(db, 'video_worker');
  const resumeAt = Math.max(catalogImportResumeAt(db), retryAt(failure, now, failure.reason === 'rate-limit' ? 5 * minute : 15 * minute));
  saveCheckpoint(db, 'video_worker', { ...state, resumeAt });
  return { paused: true, resumeAt };
}

export async function discoverVideoPage(db, { access, refresh = false, deadline, delay = 250, now = Date.now } = {}) {
  videoSession(db, access);
  if (access.publicOnly) throw new Error('Der vollständige Videoarchivstand benötigt eine pr0gramm-Sitzung.');
  const state = checkpoint(db, 'video_feed');
  if ((!refresh && state.newest && archiveCoverage(db, state).historyComplete) || (refresh && !state.newest)) {
    return { done: true, queued: 0 };
  }
  const resumeAt = catalogImportResumeAt(db);
  if (resumeAt > now()) return { paused: true, resumeAt };

  const head = refresh ? state.refresh ?? { floor: state.newest } : undefined;
  const cursor = refresh ? head.cursor : state.oldest;
  const url = new URL(source);
  url.searchParams.set('flags', allFlags);
  if (cursor) url.searchParams.set('older', cursor);
  await wait(delay, undefined, { signal: deadline });
  const pausedUntil = catalogImportResumeAt(db);
  if (pausedUntil > now()) return { paused: true, resumeAt: pausedUntil };
  let feed;
  try {
    const response = await access.feed(url, deadline);
    if (!response.ok) {
      const failure = await responseFailure(response);
      return pauseVideoWorker(db, failure, now()) ?? { deferred: true };
    }
    feed = await response.json();
  } catch (error) {
    deadline?.throwIfAborted();
    if (isVideoImportPause(error)) return { paused: true, resumeAt: error.resumeAt };
    if (!(error instanceof TypeError || error instanceof SyntaxError)) throw error;
    return { deferred: true };
  }
  if (!Array.isArray(feed.items) || feed.error || feed.limitedSearch || feed.items.some(item => !isId(item?.id))) {
    return { deferred: true };
  }
  const items = feed.items.filter(item => !cursor || item.id < cursor);
  const oldest = items.length ? Math.min(...items.map(item => item.id)) : cursor;
  const top = items.length ? Math.max(...items.map(item => item.id)) : 0;
  const done = feed.atEnd === true || Boolean(head && oldest <= head.floor);
  if (!items.length && (!done || (!cursor && !state.newest))) return { deferred: true };
  deadline?.throwIfAborted();
  const updated = { ...state, checkedAt: new Date(now()).toISOString() };
  if (head) {
    if (done) {
      updated.newest = head.top || Math.max(top, head.floor);
      delete updated.refresh;
    } else {
      updated.refresh = { ...head, top: head.top || top, cursor: oldest };
    }
  } else {
    updated.newest = state.newest || top || null;
    updated.oldest = oldest ?? null;
    updated.historyDone = done;
  }

  const videos = items.filter(item => (!head || item.id > head.floor) && isPr0Flags(item.flags) && isVideo(item));
  let queued;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (JSON.stringify(checkpoint(db, 'video_feed')) !== JSON.stringify(state)) {
      db.exec('ROLLBACK');
      return { queued: 0 };
    }
    queued = enqueueVideos(db, videos);
    saveCheckpoint(db, 'video_feed', updated);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  rememberVideoPosts(db, access, videos, now());
  return { done, queued };
}

function hydrateVideoBatch(db, id, { access, deadline, delay }, now) {
  const upper = Math.ceil(id / videoBatchWidth) * videoBatchWidth;
  if (!isId(upper + 1)) return;
  const lower = upper - videoBatchWidth + 1;
  const activity = getVideoActivity(db);
  const { batches, metadata } = activity;
  const session = access[videoMetadataSession] ?? access;
  let groups = batches.get(session);
  if (!groups) {
    groups = new Map();
    batches.set(session, groups);
  }
  if (groups.has(upper)) return groups.get(upper);

  const scope = access.publicOnly ? `AND flags = ${publicFlags}` : '';
  const time = now();
  const jobs = db.prepare(`SELECT id FROM video_jobs WHERE id BETWEEN ? AND ?
    AND unavailable = 0 AND next_attempt_ms <= ? ${scope}`).iterate(lower, upper, time);
  let due = 0;
  for (const job of jobs) {
    const entry = metadata.get(job.id);
    if (entry?.session === session && entry.expiresAt > time) continue;
    if (++due === videoBatchMinimum) break;
  }
  if (due < videoBatchMinimum) return;

  // A bounded archive page can restore the paths for several due jobs without storing them in SQLite.
  const pending = load().finally(() => groups.set(upper, undefined));
  groups.set(upper, pending);
  return pending;

  async function load() {
    try {
      await wait(delay, undefined, { signal: deadline });
      const url = new URL(source);
      url.searchParams.set('flags', access.publicOnly ? publicFlags : allFlags);
      url.searchParams.set('older', upper + 1);
      const response = await access.feed(url, deadline);
      activity.batchReplies++;
      if (!response.ok) {
        const pause = pauseVideoWorker(db, await responseFailure(response), now());
        if (pause) throw new VideoImportPaused(pause.resumeAt);
        return;
      }
      const feed = await response.json();
      if (!Array.isArray(feed.items) || feed.error || feed.limitedSearch) return;
      rememberVideoPosts(db, access, feed.items.filter(item => isId(item?.id) && item.id >= lower && item.id <= upper), now());
    } catch (error) {
      deadline?.throwIfAborted();
      if (isVideoImportPause(error)) throw error;
      // An optional batch may fail or omit a post. The individual lookup still handles that job.
    }
  }
}

async function readVideoPost(db, id, { access, deadline, delay, preferMetadata }, now) {
  await wait(delay, undefined, { signal: deadline });
  const url = new URL(source);
  url.searchParams.set('flags', access.publicOnly ? publicFlags : allFlags);
  url.searchParams.set('id', id);
  const response = await access.feed(url, deadline);
  if (preferMetadata) getVideoActivity(db).exactReplies++;
  if (!response.ok) {
    const failure = await responseFailure(response);
    if (access.publicOnly && failure.reason === 'missing') throw new SourceFailure('http');
    throw failure;
  }
  const feed = await response.json();
  if (!Array.isArray(feed.items) || feed.error || feed.limitedSearch) throw new SourceFailure('http');
  if (preferMetadata) rememberVideoPosts(db, access, feed.items, now(), id);
  const item = feed.items.find(item => item?.id === id);
  if (!item) throw new SourceFailure(access.publicOnly ? 'http' : 'missing');
  if (!isPr0Flags(item.flags) || (access.publicOnly && item.flags !== publicFlags)) throw new SourceFailure('http');
  return { flags: item.flags, paths: mediaPaths(item) };
}

async function importVideoMedia({ flags, paths }, { access, videoDecode, deadline, delay }) {
  if (!paths.length) throw new SourceFailure('media-path');
  let failure;
  for (const path of paths) {
    try {
      const reply = await fetchPostMedia({ image: path, flags }, true, access, undefined, deadline, delay);
      if (!reply.ok) throw await responseFailure(reply);
      let sample;
      try { sample = await videoDecode(reply, videoPath.exec(path)[1].toLowerCase(), { deadline }); }
      catch { throw new SourceFailure('processing'); }
      if (!sample) throw new SourceFailure('decode');
      const { durationMs, hashes } = sample;
      if (!Number.isInteger(durationMs) || durationMs <= 0 || durationMs > 0xffffffff ||
          !(hashes instanceof Uint32Array) || hashes.length < 2 || hashes.length % 2 !== 0 || hashes.length > 2 * maxVideoFrames) {
        throw new SourceFailure('capacity');
      }
      return { flags, durationMs, hashes };
    } catch (error) {
      deadline?.throwIfAborted();
      if (isVideoImportPause(error)) throw error;
      const next = error instanceof SourceFailure ? error : new SourceFailure('http');
      if (next.reason === 'rate-limit' || next.reason === 'authentication') throw next;
      if (!failure || transientVideoFailures.has(next.reason) ||
          (!transientVideoFailures.has(failure.reason) && next.reason !== 'missing')) failure = next;
    }
  }
  throw failure;
}

async function importVideo(db, job, options, now) {
  const { access, deadline, delay, preferMetadata } = options;
  const activity = getVideoActivity(db);
  let cached = takeVideoMetadata(activity, access, job.id, now());
  if (!cached && preferMetadata) {
    await hydrateVideoBatch(db, job.id, options, now);
    cached = takeVideoMetadata(activity, access, job.id, now());
  }
  const readPost = () => readVideoPost(db, job.id, options, now);
  if (cached) {
    try { return await importVideoMedia(cached, options); }
    catch (error) {
      deadline?.throwIfAborted();
      if (isVideoImportPause(error) || error?.reason === 'rate-limit') throw error;
      const fresh = await readPost();
      if (fresh.flags === cached.flags && fresh.paths.length === cached.paths.length &&
          fresh.paths.every(path => cached.paths.includes(path))) throw error;
      return importVideoMedia(fresh, options);
    }
  }
  return importVideoMedia(await readPost(), options);
}

export async function drainVideoJob(db, { access, videoDecode = sampleVideo, deadline, delay = 250, now = Date.now, preferMetadata = false } = {}) {
  videoSession(db, access);
  deadline?.throwIfAborted();
  const resumeAt = catalogImportResumeAt(db);
  if (resumeAt > now()) return { paused: true, resumeAt };
  const activity = getVideoActivity(db);
  const job = chooseVideoJob(db, activity, access, now(), preferMetadata);
  if (!job) return { idle: true };
  activity.ids.add(job.id);
  try {
    const pacedAccess = pacedVideoAccess(db, activity, access, delay, now);
    return await finishVideoJob(db, job, { access: pacedAccess, videoDecode, deadline, delay, preferMetadata }, now);
  } finally {
    activity.ids.delete(job.id);
  }
}

async function finishVideoJob(db, job, options, now) {
  const { deadline } = options;
  let video;
  let failure;
  try {
    video = await importVideo(db, job, options, now);
    deadline?.throwIfAborted();
  } catch (error) {
    if (isVideoImportPause(error)) return { paused: true, resumeAt: error.resumeAt };
    failure = error instanceof SourceFailure ? error : new SourceFailure(deadline?.aborted || error?.retryable ? 'processing' : 'http');
  }
  const finishedAt = now();
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = db.prepare('SELECT attempts, flags FROM video_jobs WHERE id = ?').get(job.id);
    if (current?.attempts !== job.attempts || (options.access.publicOnly && current.flags !== publicFlags)) {
      db.exec('ROLLBACK');
      return { id: job.id };
    }
    saveCheckpoint(db, 'video_worker', { ...checkpoint(db, 'video_worker'), checkedAt: new Date(finishedAt).toISOString() });
    let result;
    if (video && !failure) {
      db.prepare('INSERT OR IGNORE INTO videos (id,duration_ms,flags,hashes) VALUES (?,?,?,?)')
        .run(job.id, video.durationMs, video.flags, encodeHashBlob(video.hashes));
      db.prepare('DELETE FROM video_jobs WHERE id = ?').run(job.id);
      result = { indexed: true };
    } else {
      const attempts = job.attempts + 1;
      const unavailable = failure.reason === 'decode' || failure.reason === 'capacity' || failure.reason === 'media-path' ||
        (!options.access.publicOnly && failure.reason === 'missing' && job.failure === 'missing' && attempts >= 3);
      const backoff = failure.reason === 'missing' ? 6 * 60 * minute : Math.min(2 ** Math.min(attempts, 12) * minute, day);
      const paused = pauseVideoWorker(db, failure, finishedAt);
      db.prepare('UPDATE video_jobs SET attempts = ?, next_attempt_ms = ?, failure = ?, unavailable = ? WHERE id = ?')
        .run(attempts, unavailable ? 0 : paused?.resumeAt ?? retryAt(failure, finishedAt, backoff), failure.reason, Number(unavailable), job.id);
      result = { ...paused, unavailable, retry: !unavailable, reason: failure.reason };
    }
    db.exec('COMMIT');
    return { id: job.id, ...result };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function drainVideoQueue(db, { onResult = () => {}, waitForWork, shouldStop, workers = 2, ...options } = {}) {
  let stopped = false;
  async function work() {
    try {
      while (!stopped && !options.deadline?.aborted && !shouldStop?.()) {
        const nextWork = waitForWork?.();
        const result = await drainVideoJob(db, options);
        onResult(result);
        if (result.paused) stopped = true;
        if (result.idle) {
          if (!nextWork) return;
          await nextWork;
        }
      }
    } catch (error) {
      if (options.deadline?.aborted && error === options.deadline.reason) return;
      stopped = true;
      throw error;
    }
  }
  const outcomes = await Promise.allSettled(Array.from({ length: workers }, work));
  const failed = outcomes.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

function planArchiveSections(db, target, scope) {
  const saved = checkpoint(db, 'archive_sections', scope);
  const sectionStates = Object.fromEntries((saved.sections ?? []).map(section => [section.name, checkpoint(db, section.name, scope)]));
  const update = expandArchiveSectionPlan({ plan: saved, sectionStates, target,
    descending: checkpoint(db, 'scan', scope), ascending: checkpoint(db, 'scan_from_oldest', scope) });
  if (!update) return saved.sections ? saved : { sections: [] };
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [name, state] of Object.entries(update.checkpoints)) saveCheckpoint(db, name, state, scope);
    saveCheckpoint(db, 'archive_sections', update.plan, scope);
    db.exec('COMMIT');
    return update.plan;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function archiveCoverage(db, descending, certifiedPrefix = 0, scope = '') {
  const ascending = checkpoint(db, 'scan_from_oldest', scope);
  const { sections = [] } = checkpoint(db, 'archive_sections', scope);
  let oldestFirstThroughId = Math.max(ascending.newest ?? 0, certifiedPrefix);
  let activeArchiveSections = 0;
  for (const section of sections) {
    const state = checkpoint(db, section.name, scope);
    if (!state.sectionDone) activeArchiveSections++;
    if (section.after <= oldestFirstThroughId && state.newest > oldestFirstThroughId) {
      oldestFirstThroughId = state.newest;
    }
  }
  return {
    newestId: descending.newest ?? (ascending.historyDone ? oldestFirstThroughId : null),
    oldestId: descending.oldest ?? null,
    ...(oldestFirstThroughId ? { oldestFirstThroughId } : {}),
    ...(activeArchiveSections ? { activeArchiveSections } : {}),
    historyComplete: Boolean(descending.historyDone || ascending.historyDone ||
      (descending.oldest && oldestFirstThroughId > 0 && oldestFirstThroughId >= descending.oldest - 1)),
    refreshPending: Boolean(descending.refresh),
  };
}

function imageArchiveInfo(db, scope = '') {
  const state = checkpoint(db, 'scan', scope);
  const { sections = [], priorSections = [] } = checkpoint(db, 'archive_sections', scope);
  const cursors = [state, ...['scan_from_oldest', ...priorSections, ...sections.map(section => section.name)].map(name => checkpoint(db, name, scope))];
  return { checkedAt: cursors.map(section => section.checkedAt).filter(Boolean).sort().at(-1) ?? null,
    coverage: { ...archiveCoverage(db, state, 0, scope), skippedImages: cursors.reduce((sum, section) => sum + (section.skippedImages ?? 0), 0) } };
}

function manifestFor(db, packs, shared = false) {
  const count = packs.reduce((total, pack) => total + pack.count, 0);
  const { checkedAt, coverage } = imageArchiveInfo(db);
  const sfw = shared ? imageArchiveInfo(db, sfwScope) : undefined;
  const dates = db.prepare('SELECT MIN(NULLIF(created,0)) AS oldest, MAX(NULLIF(created,0)) AS newest FROM features').get();
  const isoDate = value => value ? new Date(value * 1000).toISOString() : null;
  return { format, count, packs, checkedAt: [checkedAt, sfw?.checkedAt].filter(Boolean).sort().at(-1) ?? null,
    indexedOldestAt: isoDate(dates.oldest), indexedNewestAt: isoDate(dates.newest),
    coverage, ...(sfw && (sfw.coverage.newestId || sfw.coverage.oldestFirstThroughId) ? { sfwCoverage: sfw.coverage } : {}) };
}

const packName = (bytes, prefix = 'p') => `${prefix}-${createHash('sha256').update(bytes).digest('hex').slice(0, 20)}.bin`;

function indexRow(row, date = row.created) {
  return { id: row.id, date, hash: [row.a, row.b, row.c, row.d] };
}

function writeCatalogPack(out, file, bytes) {
  if (existsSync(resolve(out, file))) return;
  const temp = resolve(out, `${file}.${process.pid}.tmp`);
  writeFileSync(temp, bytes);
  renameSync(temp, resolve(out, file));
}

function publishManifest(out, manifest, filePattern = /^p-[a-f0-9]{20}\.bin$/) {
  const name = `manifest.${process.pid}.tmp`;
  writeFileSync(resolve(out, name), JSON.stringify(manifest) + '\n');
  renameSync(resolve(out, name), resolve(out, 'manifest.json'));
  const used = new Set(manifest.packs.map(pack => pack.file));
  for (const file of readdirSync(out)) {
    if (filePattern.test(file) && !used.has(file)) unlinkSync(resolve(out, file));
  }
  return manifest;
}

export function exportCatalog(db, out) {
  if (db.prepare('PRAGMA user_version').get().user_version !== publicSchema) {
    throw new Error('Der gewählte Index ist kein öffentlicher SFW-Index. Der persönliche Index hat einen eigenen Export.');
  }
  mkdirSync(out, { recursive: true });
  const packs = [];
  let rows = [];
  let currentGroup;
  function finishPack() {
    if (!rows.length) return;
    const bytes = new Uint8Array(encodeRows(rows).buffer);
    const name = packName(bytes);
    writeCatalogPack(out, name, bytes);
    packs.push({ file: name, count: rows.length, minId: rows.at(-1).id, maxId: rows[0].id });
    rows = [];
  }
  for (const row of db.prepare('SELECT * FROM features ORDER BY id DESC').iterate()) {
    const group = Math.floor(row.id / packSize);
    if (currentGroup !== group) finishPack();
    currentGroup = group;
    rows.push(indexRow(row));
  }
  finishPack();
  return publishManifest(out, manifestFor(db, packs));
}

function exportCategorizedPacks(db, writePack, shared = false) {
  const shardSize = shared ? sharedPackSize : packSize;
  db.exec('BEGIN');
  try {
    const groups = db.prepare(`SELECT id / ${shardSize} AS shard, flags, COUNT(*) AS count,
      MIN(id) AS minId, MAX(id) AS maxId FROM features GROUP BY shard, flags ORDER BY flags, shard DESC`).all();
    if (!groups.length && !shared) throw new Error('Der Index ist leer. Führe erst einen Import aller Kategorien aus.');
    const planned = [];
    for (const { shard, count, flags, minId, maxId } of groups) {
      const previous = planned.at(-1);
      const window = Math.floor(shard / (sharedPackWindow / sharedPackSize));
      if (shared && previous?.flags === flags && previous.window === window && previous.count + count <= sharedPackSize) {
        previous.minId = minId;
        previous.count += count;
      } else {
        planned.push({ window, count, flags, minId, maxId });
      }
    }
    planned.sort((first, second) => second.maxId - first.maxId);
    const entries = db.prepare('SELECT * FROM features WHERE flags = ? AND id BETWEEN ? AND ? ORDER BY id DESC');
    const packs = [];
    for (const { count, flags, minId, maxId } of planned) {
      const omitDate = shared && (flags & ageRestrictedFlags) !== 0;
      const rows = entries.all(flags, minId, maxId).map(row => {
        const entry = indexRow(row, omitDate ? 0 : row.created);
        if (shared) entry.cropHashes = decodeCropBlob(row.crop_views);
        return entry;
      });
      const stride = shared && rows.some(row => row.cropHashes) ? cropRowBytes : rowBytes;
      const bytes = new Uint8Array(encodeRows(rows, { stride }).buffer);
      const file = packName(bytes);
      writePack(file, bytes);
      packs.push(stride === rowBytes ? { file, count, flags, minId, maxId } : { file, count, flags, minId, maxId, rowBytes: stride });
    }
    const manifest = manifestFor(db, packs, shared);
    db.exec('COMMIT');
    return manifest;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function exportSharedCatalog(db, out) {
  if (db.prepare('PRAGMA user_version').get().user_version !== sharedSchema) {
    throw new Error('Für den gemeinsamen Export fehlt ein gemeinsamer Index aller Kategorien.');
  }
  mkdirSync(out, { recursive: true });
  const manifest = exportCategorizedPacks(db, (file, bytes) => writeCatalogPack(out, file, bytes), true);
  return publishManifest(out, { ...manifest, audience: 'shared' });
}

function descendingVideoRange(state) {
  if (!isId(state.newest)) return null;
  const oldest = isId(state.oldest) && state.oldest <= state.newest ? state.oldest : null;
  return { newest: state.newest, oldest, lower: state.historyDone ? 1 : oldest ?? state.newest };
}

function videoArchiveCoverage(db, scan, discovery, scope = '') {
  // A pre-queue checkpoint with skipped videos did not certify its full ID range for video.
  const common = scan.skippedVideos > 0 ? null : descendingVideoRange(scan);
  const legacy = descendingVideoRange(discovery);
  const [head, previous] = [common, legacy].filter(Boolean).sort((a, b) => b.newest - a.newest);
  const joined = previous && previous.newest >= head.lower - 1;
  const oldest = joined ? Math.min(head.oldest ?? head.newest, previous.oldest ?? previous.newest) : head?.oldest;
  const lower = joined ? Math.min(head.lower, previous.lower) : head?.lower;
  const descending = { newest: head?.newest, oldest };
  let coverage = archiveCoverage(db, descending, 0, scope);
  if (previous && !joined && previous.lower <= (coverage.oldestFirstThroughId ?? 0) + 1) {
    coverage = archiveCoverage(db, descending, previous.newest, scope);
  }
  const frontier = coverage.oldestFirstThroughId ?? 0;

  const refreshPending = [scan, discovery].some(({ refresh }) => {
    if (!refresh) return false;
    const { floor, top } = refresh;
    if (!isId(floor) || !isId(top)) return true;
    return top > frontier && !(head?.newest >= top && lower <= Math.max(frontier, floor) + 1);
  });
  return {
    ...coverage,
    historyComplete: head ? lower <= frontier + 1 : coverage.historyComplete,
    refreshPending,
  };
}

export function exportSharedVideoCatalog(db, out) {
  if (db.prepare('PRAGMA user_version').get().user_version !== sharedSchema) {
    throw new Error('Für den Videoexport fehlt der gemeinsame Index.');
  }
  mkdirSync(out, { recursive: true });
  const packs = [];
  const durationBatches = new Map();
  let activeFlags;
  let activeShard;
  function finishPack({ rows, maxDurationMs }) {
    if (!rows.length) return;
    const bytes = encodeVideoPack(rows);
    const file = packName(bytes, 'v');
    writeCatalogPack(out, file, bytes);
    packs.push({ file, count: rows.length, flags: activeFlags, minId: rows.at(-1).id, maxId: rows[0].id,
      bytes: bytes.byteLength, maxDurationMs });
  }
  function finishShard() {
    for (const batch of durationBatches.values()) finishPack(batch);
    durationBatches.clear();
  }

  let manifest;
  db.exec('BEGIN');
  try {
    for (const row of db.prepare('SELECT id,duration_ms,flags,hashes FROM videos ORDER BY flags,id DESC').iterate()) {
      const shard = Math.floor(row.id / videoPackWindow);
      const bytes = videoRecordBytes + row.hashes.byteLength;
      if (row.flags !== activeFlags || shard !== activeShard) finishShard();
      activeFlags = row.flags;
      activeShard = shard;
      const duration = row.duration_ms;
      const tier = duration <= 12_000 ? 0 : duration <= 45_000 ? 1 : 2;
      let batch = durationBatches.get(tier);
      if (batch && batch.packBytes + bytes > maxVideoPackBytes) {
        finishPack(batch);
        batch = undefined;
      }
      if (!batch) {
        batch = { rows: [], packBytes: 0, maxDurationMs: 0 };
        durationBatches.set(tier, batch);
      }
      batch.rows.push({ id: row.id, durationMs: duration, hashes: decodeHashBlob(row.hashes) });
      batch.packBytes += bytes;
      batch.maxDurationMs = Math.max(batch.maxDurationMs, duration);
    }
    finishShard();
    const state = checkpoint(db, 'scan');
    const ascending = checkpoint(db, 'scan_from_oldest');
    const discovery = checkpoint(db, 'video_feed');
    const coverage = videoArchiveCoverage(db, state, discovery);
    const sfwState = checkpoint(db, 'scan', sfwScope);
    const sfwAscending = checkpoint(db, 'scan_from_oldest', sfwScope);
    const sfwCoverage = videoArchiveCoverage(db, sfwState, {}, sfwScope);
    const worker = checkpoint(db, 'video_worker');
    const { pending, retry, unavailable, sfwPending, sfwRetry, sfwUnavailable } = db.prepare(`SELECT COUNT(CASE WHEN unavailable = 0 THEN 1 END) AS pending,
      COUNT(CASE WHEN unavailable = 0 AND attempts > 0 THEN 1 END) AS retry,
      COUNT(CASE WHEN unavailable = 1 THEN 1 END) AS unavailable,
      COUNT(CASE WHEN flags = ? AND unavailable = 0 THEN 1 END) AS sfwPending,
      COUNT(CASE WHEN flags = ? AND unavailable = 0 AND attempts > 0 THEN 1 END) AS sfwRetry,
      COUNT(CASE WHEN flags = ? AND unavailable = 1 THEN 1 END) AS sfwUnavailable FROM video_jobs`).get(publicFlags, publicFlags, publicFlags);
    const count = packs.reduce((sum, pack) => sum + pack.count, 0);
    const sfwCount = packs.reduce((sum, pack) => sum + (pack.flags === publicFlags ? pack.count : 0), 0);
    manifest = validateVideoCatalog({ format: videoFormat, sampleMs, audience: 'shared',
      count, packs: packs.sort((first, second) => second.maxId - first.maxId),
      checkedAt: [state.checkedAt, ascending.checkedAt, discovery.checkedAt, worker.checkedAt, sfwState.checkedAt,
        sfwAscending.checkedAt].filter(Boolean).sort().at(-1) ?? null,
      coverage: { ...coverage, backfillPending: !coverage.historyComplete,
        discoveredVideos: count + pending + unavailable, indexedVideos: count, pendingVideos: pending,
        retryVideos: retry, unavailableVideos: unavailable },
      ...(sfwCoverage.newestId || sfwCoverage.oldestFirstThroughId ? { sfwCoverage: {
        ...sfwCoverage, backfillPending: !sfwCoverage.historyComplete, discoveredVideos: sfwCount + sfwPending + sfwUnavailable,
        indexedVideos: sfwCount, pendingVideos: sfwPending, retryVideos: sfwRetry, unavailableVideos: sfwUnavailable,
      } } : {}) });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return publishManifest(out, manifest, videoPackPattern);
}

export function exportPersonalCatalog(db, out) {
  if (db.prepare('PRAGMA user_version').get().user_version !== personalSchema) {
    throw new Error('Für den persönlichen Export fehlt ein Index aller Kategorien.');
  }
  mkdirSync(dirname(out), { recursive: true });
  const scratch = mkdtempSync(resolve(dirname(out), '.bildspur-export-'));
  const dataPath = resolve(scratch, 'packs.bin');
  const bundlePath = resolve(scratch, 'bundle.bildspur');
  try {
    const data = openSync(dataPath, 'wx', 0o600);
    let manifest;
    try {
      manifest = exportCategorizedPacks(db, (_file, bytes) => writeFileSync(data, bytes));
    } finally { closeSync(data); }

    const bundle = openSync(bundlePath, 'wx', 0o600);
    try {
      writeFileSync(bundle, encodePersonalHeader(manifest));
      const data = openSync(dataPath, 'r');
      try {
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        for (let size; (size = readSync(data, buffer)) > 0;) writeFileSync(bundle, buffer.subarray(0, size));
      } finally { closeSync(data); }
    } finally { closeSync(bundle); }
    renameSync(bundlePath, out);
    return manifest;
  } finally {
    for (const path of [bundlePath, dataPath]) if (existsSync(path)) unlinkSync(path);
    rmdirSync(scratch);
  }
}

async function readSession(cookieStdin) {
  const input = process.stdin;
  if (!input.isTTY && !cookieStdin) throw new Error('Starte den Import in einem Terminal oder lies das Cookie ausdrücklich mit --cookie-stdin ein.');
  if (input.isTTY && typeof input.setRawMode !== 'function') throw new Error('Dieses Terminal unterstützt keine verdeckte Eingabe.');
  const hidden = Boolean(input.isTTY);
  if (hidden) {
    process.stderr.write('Wert des pr0gramm-Cookies me einfügen (unsichtbar), dann Enter: ');
    input.setRawMode(true);
  }
  input.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = error => {
      input.off('data', handleData);
      input.off('end', handleEnd);
      input.off('error', finish);
      input.pause();
      if (hidden) {
        input.setRawMode(false);
        process.stderr.write('\n');
      }
      if (error) reject(error);
      else resolve(value);
    };
    const handleData = text => {
      for (const character of text) {
        if (character === '\u0003' || character === '\u0004') return finish(new Error('Eingabe abgebrochen.'));
        if (character === '\r' || character === '\n') return finish();
        if (hidden && (character === '\b' || character === '\u007f')) value = value.slice(0, -1);
        else value += character;
        if (value.length > 8192) return finish(new Error('Das Sitzungscookie ist zu lang.'));
      }
    };
    const handleEnd = () => finish();
    input.on('data', handleData);
    input.once('end', handleEnd);
    input.once('error', finish);
    input.resume();
  });
}

export async function runVideoWorker(db, { access, deadline, pages, seconds, verified = false, delay, videoDecode, externalProducer, videoJobs,
  workers = 2, preferMetadata = false }) {
  const logPause = resumeAt => console.log(`Videoimport pausiert bis ${new Date(resumeAt).toISOString()}.`);
  const resumeAt = catalogImportResumeAt(db);
  if (resumeAt > Date.now()) {
    logPause(resumeAt);
    return;
  }
  try {
    if (!verified) await access.verify(deadline);
  } catch (error) {
    if (deadline?.aborted) return;
    const pause = isVideoImportPause(error) ? error : error instanceof SourceFailure && pauseVideoWorker(db, error, Date.now());
    if (!pause) throw error;
    logPause(pause.resumeAt);
    return;
  }

  const historyTimeout = seconds ? AbortSignal.timeout(Math.ceil(seconds * 200)) : undefined;
  const historyBudget = deadline && historyTimeout ? AbortSignal.any([deadline, historyTimeout]) : deadline ?? historyTimeout;
  const pace = delay === undefined ? {} : { delay };
  const discoveryAccess = pacedVideoAccess(db, getVideoActivity(db), access, delay ?? 250, Date.now);
  let discovered = 0;
  let indexed = 0;
  let unavailable = 0;
  let retry = 0;
  let pausedUntil = 0;
  let discovering = true;
  let externalActive = Boolean(externalProducer);
  let nextWork = Promise.withResolvers();
  function notify() {
    const waiting = nextWork;
    nextWork = Promise.withResolvers();
    waiting.resolve();
  }
  function recordPause(resumeAt) {
    pausedUntil = Math.max(pausedUntil, resumeAt);
    notify();
  }
  async function discover() {
    try {
      for (let page = 0; page < pages && !historyBudget?.aborted && !pausedUntil; page++) {
        const state = checkpoint(db, 'video_feed');
        const complete = archiveCoverage(db, state).historyComplete;
        const refresh = Boolean(state.newest) && (complete || (page === 0 && pages > 1));
        const result = await discoverVideoPage(db, { access: discoveryAccess, refresh, deadline: historyBudget, ...pace });
        if (result.paused) {
          recordPause(result.resumeAt);
          break;
        }
        if (result.queued) {
          discovered += result.queued;
          notify();
        }
        if ((result.done && (!refresh || complete)) || result.deferred) break;
      }
    } catch (error) {
      if (!historyBudget?.aborted) throw error;
    } finally {
      discovering = false;
      notify();
    }
  }
  if (externalActive) {
    const finish = () => {
      externalActive = false;
      notify();
    };
    Promise.resolve(externalProducer).then(finish, finish);
  }
  videoJobs?.addEventListener('queued', notify);
  deadline?.addEventListener('abort', notify, { once: true });
  let outcomes;
  try {
    outcomes = await Promise.allSettled([discover(), drainVideoQueue(db, {
      access, deadline, videoDecode, workers, preferMetadata, ...pace,
      waitForWork: () => !pausedUntil && (discovering || externalActive) ? nextWork.promise : undefined,
      shouldStop: () => Boolean(pausedUntil),
      onResult(result) {
        if (result.indexed) indexed++;
        if (result.unavailable) unavailable++;
        if (result.retry) retry++;
        if (result.paused) recordPause(result.resumeAt);
        if (result.id && result.reason) console.log(`Video #${result.id} ${result.retry ? 'zurückgestellt' : 'nicht indexierbar'} (${result.reason}).`);
      },
    })]);
  } finally {
    videoJobs?.removeEventListener('queued', notify);
    deadline?.removeEventListener('abort', notify);
  }
  const failed = outcomes.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
  if (pausedUntil) logPause(pausedUntil);
  const discovery = pages ? `${discovered} weitere Videos im Archiv gefunden, ` : 'Videoimport: ';
  console.log(`${discovery}${indexed} indexiert, ${retry} zurückgestellt, ${unavailable} nicht indexierbar.`);
}

export function verifyCatalog(file, { personal = false, shared = false } = {}) {
  const schema = shared ? sharedSchema : personal ? personalSchema : publicSchema;
  if (!statSync(file, { throwIfNoEntry: false })?.size) throw new Error('Indexdatenbank fehlt.');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const { user_version: version } = db.prepare('PRAGMA user_version').get();
    if (version !== schema || db.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok') throw new Error('Indexdatenbank ist beschädigt.');
    const { count } = db.prepare('SELECT COUNT(*) AS count FROM features').get();
    const descending = checkpoint(db, 'scan');
    const ascending = checkpoint(db, 'scan_from_oldest');
    const publicCursor = shared && (isId(checkpoint(db, 'scan', sfwScope).newest) || isId(checkpoint(db, 'scan_from_oldest', sfwScope).newest));
    const usableImages = Boolean(count && (descending.newest || isId(ascending.newest) || publicCursor));
    const videoTable = shared && db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'videos'").get();
    const videoCount = videoTable ? db.prepare('SELECT COUNT(*) AS count FROM videos').get().count : 0;
    const usableVideos = videoCount && (isId(descending.newest) || isId(checkpoint(db, 'video_feed').newest) || isId(ascending.newest) || publicCursor);
    if (!usableImages && !usableVideos) throw new Error('Der Index enthält keine Posts.');
    return { imageCount: count, videoCount };
  } finally { db.close(); }
}

async function importArchiveImages(db, { access, decode, deadline, pages, report, onQueuedVideos, floor = 0, reservePage, refreshHead = true }) {
  const options = { access, decode, deadline, delay: 0, onQueuedVideos };
  if (refreshHead && checkpoint(db, 'scan', archiveScope(access)).newest) {
    const refreshDeadline = AbortSignal.any([deadline, AbortSignal.timeout(450000)]);
    try {
      for (let page = 0; page < 24; page++) {
        const result = await scanPage(db, { ...options, refresh: true, deadline: refreshDeadline });
        if (result.queuedVideos) onQueuedVideos(result.queuedVideos);
        if (result.added || result.queuedVideos) {
          report(`Neu: ${result.added} Bilder, ${result.queuedVideos} Videos vorgemerkt.`);
        }
        if (result.done) break;
      }
    } catch (error) {
      if (!refreshDeadline.aborted || deadline.aborted) throw error;
      report('Aktuelle Beiträge werden im nächsten Lauf weiter ergänzt.');
    }
  }
  if (pages) await scanArchivePages(db, { ...options, pages, floor, reservePage, onPage(result, page) {
    if (result.queuedVideos) onQueuedVideos(result.queuedVideos);
    report(`Neu → alt, Seite ${page}: ${result.added} Bilder neu, ${result.skipped} übersprungen, bis #${result.oldest ?? '?'}.`);
  } });
}

export async function runArchiveImport(db, {
  session, decode, videoDecode, pages, seconds, videoPages, archiveWorkers = archiveSectionCount, request = fetch, report = console.log,
  probeRate = false, publicOnly = false,
}) {
  if (publicOnly && (probeRate || session !== undefined)) throw new Error('Der SFW-Archivimport verwendet weder eine Sitzung noch den Importtempo-Test.');
  const probe = probeRate ? createArchiveRateProbe({ request, report }) : undefined;
  const probeStop = probe && new AbortController();
  const verificationDeadline = AbortSignal.timeout((probe ? 60 : seconds) * 1000);
  const logPause = resumeAt => report(`pr0gramm-Import pausiert bis ${new Date(resumeAt).toISOString()}.`);
  const getResumeAt = () => catalogImportResumeAt(db);
  try {
    if (getResumeAt() > Date.now()) {
      logPause(getResumeAt());
      return;
    }
    const paced = createArchiveFetch({
      request: probe?.request ?? request, intervalMs: probe?.intervalMs ?? archiveIntervalMs, getResumeAt,
      onRateLimit(header) {
        pauseImageWorker(db, header, Date.now());
        probeStop?.abort(new ArchivePausedError(getResumeAt()));
      },
    });
    const access = publicOnly ? createPublicAccess(paced) : createPersonalAccess(session, paced);
    imageMode(db, access);
    try { await access.verify(verificationDeadline); }
    catch (error) {
      if (getResumeAt() > Date.now()) { logPause(getResumeAt()); return; }
      if (verificationDeadline.aborted) return;
      throw error;
    }

    probe?.start();
    const importSeconds = probe ? archiveRateProbeSeconds : seconds;
    const deadline = probe
      ? AbortSignal.any([probeStop.signal, AbortSignal.timeout(importSeconds * 1000)])
      : verificationDeadline;
    await runArchiveCrawlers(db, { access, decode, videoDecode, deadline, pages, seconds: importSeconds, videoPages, archiveWorkers, report,
      ...(pages && !probe && importSeconds >= 300 ? { previewAccess: createPublicAccess(paced) } : {}) });
    if (getResumeAt() > Date.now()) logPause(getResumeAt());
    if (deadline.reason?.name === 'TimeoutError') report('Zeitbudget erreicht. Der nächste Lauf setzt am gespeicherten Stand fort.');
  } finally {
    probe?.finish();
  }
}

async function runArchiveCrawlers(db, { access, decode, videoDecode, deadline, pages, seconds, videoPages, archiveWorkers, report, previewAccess }) {
  const scope = archiveScope(access);
  const activity = getVideoActivity(db);
  const { batchReplies, exactReplies } = activity;
  const videoJobs = new EventTarget();
  let queuedByArchive = 0;
  const onQueuedVideos = count => {
    queuedByArchive += count;
    videoJobs.dispatchEvent(new Event('queued'));
  };
  let bootstrap;
  if (scope && pages && !checkpoint(db, 'scan', scope).newest) {
    try { bootstrap = await scanPage(db, { access, decode, deadline, delay: 0, onQueuedVideos }); }
    catch (error) {
      if (deadline.aborted || error instanceof ArchivePausedError || catalogImportResumeAt(db) > Date.now()) return;
      throw error;
    }
    report(`SFW-Archivstart: ${bootstrap.added} Bilder, ${queuedByArchive} Videos vorgemerkt.`);
  }
  const plan = pages ? planArchiveSections(db, archiveWorkers, scope) : { sections: [] };
  if (scope) report('Öffentlicher SFW-Archivimport ohne Sitzungscookie.');
  report(`${2 + plan.sections.length} Archivcrawler für ältere, mittlere und neuere Beiträge. ${archiveVideoWorkers} Videocrawler indexieren parallel.`);
  const legacyVideoGap = !scope && (checkpoint(db, 'scan').skippedVideos ?? 0) > 0 && !archiveCoverage(db, checkpoint(db, 'video_feed')).historyComplete;
  const options = { access, decode, deadline, pages, report, onQueuedVideos, reservePage: archivePageSlots(16) };
  const oldestSection = plan.oldestThrough ? { name: 'scan_from_oldest', after: 0, through: plan.oldestThrough } : undefined;
  const ascending = [{ label: 'Alt → neu', section: oldestSection }, ...plan.sections.map((section, index) => ({
    label: `Abschnitt ${index + 2} (#${section.after + 1}–#${section.through})`, section,
  }))];
  const sweeps = [importArchiveImages(db, { ...options, floor: plan.newestFloor, refreshHead: !bootstrap })];
  if (pages) {
    for (const { label, section } of ascending) {
      sweeps.push(scanArchiveFromOldest(db, { ...options, section, onPage(result, page) {
        if (result.queuedVideos) onQueuedVideos(result.queuedVideos);
        report(`${label}, Seite ${page}: ${result.added} Bilder neu, bis #${result.newest}.`);
      } }));
    }
  }
  const crawlers = Promise.allSettled(sweeps);
  const previews = previewAccess && fillPublicPreviews(db, async id => (await readImageFeed(db, {
    categorized: true, access: previewAccess, now: Date.now, deadline,
  }, 'id', id)).items, deadline, Math.max(1, Math.min(128, Math.floor(seconds / 80))))
    .then(count => { if (count) report(`${count} öffentliche Vorschaubildpfade ergänzt.`); })
    .catch(error => { if (!deadline.aborted && catalogImportResumeAt(db) <= Date.now()) report(`Vorschaubild-Abgleich unterbrochen: ${error.message}`); });
  const videos = runVideoWorker(db, {
    access, deadline, pages: scope ? 0 : videoPages ?? (legacyVideoGap ? 100 : 0), seconds, delay: 0,
    verified: true, externalProducer: crawlers, videoJobs, videoDecode, workers: archiveVideoWorkers, preferMetadata: true,
  });
  const [crawlOutcomes, videoOutcomes] = await Promise.all([crawlers, Promise.allSettled([videos]), previews]);
  const outcomes = [...crawlOutcomes, ...videoOutcomes];
  const names = ['Archivimport neu → alt', ...(pages ? ascending.map(entry => entry.label) : []), 'Videoimport'];
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome.status !== 'rejected' || outcome.reason instanceof ArchivePausedError || deadline.aborted || catalogImportResumeAt(db) > Date.now()) continue;
    report(`::warning::${names[index]} unterbrochen. ${outcome.reason.message}`);
  }
  if (queuedByArchive) report(`${queuedByArchive} Videos direkt aus den Archivseiten vorgemerkt.`);
  report(`Antworten für Videometadaten: ${activity.batchReplies - batchReplies} Sammelabfragen, ${activity.exactReplies - exactReplies} Einzelabfragen.`);
}

async function main() {
  const [action, ...args] = process.argv.slice(2);
  const archive = action === 'archive';
  if (!['scan', 'videos', 'archive', 'export', 'verify'].includes(action)) throw new Error('Verwendung: node tools/catalog.mjs scan|videos|archive|export|verify [--all-categories|--shared]');
  const imports = archive || action === 'scan' || action === 'videos';
  let pages = archive ? 100 : 5;
  let seconds = archive ? 2200 : undefined;
  let refresh = false;
  let personal = false;
  let shared = false;
  let cookieStdin = false;
  let probeRate = false;
  let publicOnly = false;
  let medium;
  for (let i = 0; i < args.length; i++) {
    if (action === 'scan' && args[i] === '--refresh') refresh = true;
    else if (archive && args[i] === '--probe-rate') probeRate = true;
    else if (archive && args[i] === '--sfw') publicOnly = true;
    else if (imports && args[i] === '--pages') pages = Number(args[++i]);
    else if (imports && args[i] === '--seconds') seconds = Number(args[++i]);
    else if (args[i] === '--all-categories') personal = true;
    else if (args[i] === '--shared') shared = true;
    else if (imports && args[i] === '--cookie-stdin') cookieStdin = true;
    else if (action === 'export' && args[i] === '--medium') {
      medium = args[++i];
      if (medium !== 'images' && medium !== 'videos') throw new Error('--medium erwartet images oder videos.');
    } else throw new Error(`Unbekanntes Argument: ${args[i]}`);
  }
  if (personal && shared) throw new Error('Wähle genau einen Index aus.');
  if ((action === 'videos' || archive) && !shared) throw new Error(`${action} setzt --shared voraus.`);
  if (medium === 'videos' && !shared) throw new Error('--medium videos setzt --shared voraus.');
  if (publicOnly && (cookieStdin || probeRate)) throw new Error('--sfw kann weder mit --cookie-stdin noch mit --probe-rate verwendet werden.');
  if (cookieStdin && !personal && !shared) throw new Error('--cookie-stdin setzt --all-categories oder --shared voraus.');
  if (!Number.isInteger(pages) || pages < (archive ? 0 : 1) || pages > 100) {
    throw new Error(`--pages muss zwischen ${archive ? 0 : 1} und 100 liegen.`);
  }
  const maxSeconds = archive ? 10800 : 3600;
  if (seconds !== undefined && (!Number.isInteger(seconds) || seconds < 1 || seconds > maxSeconds)) {
    throw new Error(`--seconds muss zwischen 1 und ${maxSeconds} liegen.`);
  }
  const file = resolve(project, 'data', shared ? 'bildspur-shared.sqlite' : personal ? 'bildspur-all.sqlite' : 'bildspur.sqlite');
  if (action === 'verify') {
    const { imageCount, videoCount } = verifyCatalog(file, { personal, shared });
    console.log(`${imageCount} Bild-Hashes${shared ? ` und ${videoCount} Videos` : ''}; Indexdatenbank ist gültig.`);
    return;
  }
  if (action === 'videos' || archive) await requireVideoTools();
  const db = openCatalog(file, { personal, shared });
  try {
    if (action === 'export') {
      if (personal) {
        const target = resolve(project, 'data/Bildspur-Alle-Kategorien.bildspur');
        const result = exportPersonalCatalog(db, target);
        console.log(`${result.count} Bild-Hashes exportiert nach ${target}`);
      } else {
        if (medium !== 'videos') {
          const out = resolve(project, 'site/index-data');
          const result = shared ? exportSharedCatalog(db, out) : exportCatalog(db, out);
          console.log(`${result.count} Bild-Hashes in ${result.packs.length} Indexdateien exportiert.`);
          if (shared) exportPublicPreviews(db, resolve(project, 'site/result-previews'));
        }
        if (medium === 'images') return;
        const videoOut = resolve(project, 'site/video-index-data');
        if (shared) {
          const video = exportSharedVideoCatalog(db, videoOut);
          console.log(`${video.count} Videos in ${video.packs.length} Indexdateien exportiert.`);
        } else {
          mkdirSync(videoOut, { recursive: true });
          publishManifest(videoOut, { format: videoFormat, sampleMs, count: 0, packs: [] }, videoPackPattern);
        }
      }
      return;
    }
    if (action === 'scan') {
      const resumeAt = catalogImportResumeAt(db);
      if (resumeAt > Date.now()) {
        console.log(`Bildimport pausiert bis ${new Date(resumeAt).toISOString()}.`);
        return;
      }
    }
    const session = (personal || shared) && !publicOnly ? await readSession(cookieStdin) : undefined;
    const access = !archive && session !== undefined ? createPersonalAccess(session) : undefined;
    const deadline = seconds ? AbortSignal.timeout(seconds * 1000) : undefined;
    if (action === 'videos') {
      await runVideoWorker(db, { access, deadline, pages, seconds });
      return;
    }
    const { default: sharp } = await import('sharp');
    const decode = bytes => sharp(bytes, { limitInputPixels: maxPixels }).autoOrient()
      .toColorspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    if (archive) {
      await runArchiveImport(db, { session, decode, pages, seconds, probeRate, publicOnly });
      return;
    }
    try { await access?.verify(deadline); }
    catch (error) {
      if (error instanceof SourceFailure && error.reason === 'rate-limit') pauseImageWorker(db, error.retryAfter, Date.now());
      throw error;
    }
    for (let page = 1; page <= pages; page++) {
      let result;
      try {
        result = await scanPage(db, { refresh, decode, deadline, access });
      } catch (error) {
        if (!deadline?.aborted) throw error;
        console.log('Zeitbudget erreicht. Gespeicherte Seiten bleiben im Index.');
        break;
      }
      const videoLog = shared ? ` ${result.queuedVideos ?? 0} Videos vorgemerkt.` : '';
      console.log(`Seite ${page}: ${result.added} Bilder neu, ${result.skipped} übersprungen${result.oldest ? `, bis #${result.oldest}` : ''}.${videoLog}`);
      if (result.done) break;
    }
  } finally {
    db.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
