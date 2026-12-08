import { isSharedCatalog, packByteLength, packsForPost, pr0PostId, prunePackCache } from './catalog.mjs';
import { archiveCoverageStatus } from './coverage.mjs';
import { categories, categoryBits, publicFlags } from './pr0-flags.mjs';
import { createIndexSource } from './published-index.mjs';
import { watchResultThumbnails } from './result-thumbnails.mjs';
import { findVideoByPostId } from './video-format.mjs';
import { downloadVideo, isVideoFile, isVideoUrl, videoQuery, videoSamplePlan } from './video-input.mjs';

const $ = id => document.getElementById(id);
const form = $('search-form');
const input = $('image-url');
const indexNote = $('index-note');
const indexStatus = $('index-status');
const indexStatusText = indexStatus.querySelector('span');
const drop = $('drop');
const pr0MediaHost = /^(?:img|vid(?:-(?:hot|warm|cool|cold|freeze))?)\.(?:pr0\.app|pr0gramm\.com)$/;
const amount = new Intl.NumberFormat('de-DE');
const calendar = new Intl.DateTimeFormat('de-DE', { timeZone: 'UTC' });
const indexSource = createIndexSource();
let catalog;
let manifestReady;
let catalogUnavailable = false;
let videoCatalog;
let videoManifestReady;
let videoCatalogUnavailable = false;
let selected;
let indexedVideoLink = false;
let previewUrl;
let worker;
let videoPreparation;
let stopResultPreviews;
let run = 0;

const hasVideoSource = () => indexedVideoLink || (selected ? isVideoFile(selected) : isVideoUrl(input.value.trim()));

function isPr0MediaLink(link) {
  try {
    const url = new URL(link);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && pr0MediaHost.test(url.hostname);
  } catch {
    return false;
  }
}

function describeIndex() {
  const video = hasVideoSource();
  const index = video ? videoCatalog : catalog;
  const name = video ? 'Videoindex' : 'Bildindex';
  const unavailable = video ? videoCatalogUnavailable : catalogUnavailable;
  indexStatus.dataset.ready = Boolean(index?.count);
  if (!index) {
    indexStatusText.textContent = unavailable ? `${name} nicht erreichbar` : `${name} wird geprüft`;
    indexNote.hidden = true;
    return;
  }
  const media = video ? 'Videos' : isSharedCatalog(index) ? 'Bilder' : 'SFW-Bilder';
  indexStatusText.textContent = index.count ? `${amount.format(index.count)} ${media} im Index` : `${name} ist leer`;
  const { notes, showIndexedDates } = archiveCoverageStatus(index.coverage);
  if (index.sfwCoverage) {
    const [building, ...progress] = archiveCoverageStatus(index.sfwCoverage).notes;
    if (building) notes.push(progress.length ? `SFW-Archiv im Aufbau (${progress.join(' · ')})` : 'SFW-Archiv im Aufbau');
    else if (index.sfwCoverage.historyComplete === true) notes.push('Historisches SFW-Archiv geprüft');
  }
  if (video) {
    const { pendingVideos, unavailableVideos } = index.coverage ?? {};
    if (pendingVideos > 0) notes.push(`${amount.format(pendingVideos)} ausstehend`);
    if (unavailableVideos > 0) notes.push(`${amount.format(unavailableVideos)} an der Quelle nicht abrufbar`);
  }
  const comparableDates = showIndexedDates && (!index.sfwCoverage || index.coverage?.historyComplete === true);
  if (comparableDates && [index.indexedOldestAt, index.indexedNewestAt].every(value => value && Number.isFinite(Date.parse(value)))) {
    const oldest = calendar.format(new Date(index.indexedOldestAt));
    const newest = calendar.format(new Date(index.indexedNewestAt));
    notes.push(oldest === newest ? `Uploads vom ${oldest}` : `Uploads ${oldest} bis ${newest}`);
  }
  if (index.checkedAt && Number.isFinite(Date.parse(index.checkedAt))) {
    notes.push(`Stand ${calendar.format(new Date(index.checkedAt))}`);
  }
  const bytes = index.packs.reduce((total, pack) => total + (pack.gzipBytes ?? (video ? pack.bytes : packByteLength(pack))), 0);
  const megabytes = Math.ceil(bytes / 1024 ** 2);
  if (megabytes >= 8) notes.push(`${amount.format(megabytes)} MiB Indexdaten`);
  indexNote.textContent = notes.join(' · ');
  indexNote.hidden = !notes.length;
}

function getVideoCatalog() {
  if (videoCatalog) return Promise.resolve(videoCatalog);
  videoManifestReady ??= indexSource.videos().then(index => {
    videoCatalog = index;
    videoCatalogUnavailable = false;
    describeIndex();
    return index;
  }).catch(error => {
    videoCatalogUnavailable = true;
    describeIndex();
    throw error;
  }).finally(() => { videoManifestReady = undefined; });
  return videoManifestReady;
}

function getCatalog() {
  if (catalog) return Promise.resolve(catalog);
  manifestReady ??= indexSource.images().then(index => {
    catalog = index;
    catalogUnavailable = false;
    describeIndex();
    if (index.count) void prunePackCache(index);
    return index;
  }).catch(error => {
    catalogUnavailable = true;
    describeIndex();
    throw error;
  }).finally(() => { manifestReady = undefined; });
  return manifestReady;
}

function previewIndex() {
  describeIndex();
  if (hasVideoSource()) void getVideoCatalog().catch(() => { /* An explicit search can retry. */ });
}

function tell(message = '') {
  $('input-feedback').textContent = message;
  $('input-feedback').hidden = !message;
}

function preview(file, label = file?.name, video = false) {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = file ? URL.createObjectURL(file) : null;
  const imagePreview = $('preview-image');
  const videoPreview = $('preview-video');
  if (previewUrl && video) videoPreview.src = previewUrl;
  else videoPreview.removeAttribute('src');
  if (previewUrl && !video) imagePreview.src = previewUrl;
  else imagePreview.removeAttribute('src');
  imagePreview.hidden = video;
  videoPreview.hidden = !video;
  $('file-name').textContent = label ?? '';
  $('change-file').textContent = video ? 'Video wechseln' : 'Bild wechseln';
  $('preview').hidden = !file;
  $('drop-empty').hidden = Boolean(file);
}

function choose(file) {
  if (!file) return;
  const video = isVideoFile(file);
  if (!video && file.type && !/^image\/(?:jpeg|png|webp|avif|bmp|x-ms-bmp|gif)$/i.test(file.type)) {
    tell('Wähle ein unterstütztes Bild oder eine MP4-, WebM-, MOV- oder M4V-Datei.');
    return;
  }
  if (!file.size || (!video && file.size > 16 * 1024 ** 2)) {
    tell(file.size ? 'Das Bild ist größer als 16 MB.' : 'Die Datei ist leer.');
    return;
  }
  resetResults();
  selected = file;
  indexedVideoLink = false;
  input.value = '';
  preview(file, file.name, video);
  previewIndex();
  tell();
}

function stop() {
  run++;
  worker?.terminate();
  worker = null;
  videoPreparation?.abort();
  videoPreparation = undefined;
  $('search').disabled = false;
  $('cancel').hidden = true;
  $('progress').hidden = true;
}

function resetResults() {
  stop();
  $('results').hidden = true;
  $('copy-status').hidden = true;
  $('copy-status').textContent = '';
  showResults([]);
}

async function copyResult(post, id) {
  const status = $('copy-status');
  try {
    await navigator.clipboard.writeText(`rep0st du Hurensohn\n${post}`);
    status.dataset.error = false;
    status.textContent = `Text zu Post #${id} kopiert.`;
  } catch {
    status.dataset.error = true;
    status.textContent = 'Text konnte nicht in die Zwischenablage kopiert werden.';
  }
  status.hidden = false;
}

function displayResultThumbnail(placeholder, source) {
  if (!source) {
    placeholder.textContent = 'Vorschau nicht verfügbar';
    return;
  }
  const image = document.createElement('img');
  image.alt = '';
  image.decoding = 'async';
  image.referrerPolicy = 'no-referrer';
  image.hidden = true;
  image.addEventListener('load', () => {
    image.hidden = false;
    placeholder.hidden = true;
  });
  image.addEventListener('error', () => { placeholder.textContent = 'Vorschau nicht verfügbar'; });
  placeholder.parentElement.append(image);
  image.src = source;
}

function showResults(matches, video = false, previews = false, localPreviews = false) {
  stopResultPreviews?.();
  stopResultPreviews = undefined;
  const fragment = document.createDocumentFragment();
  const targets = new Map();
  for (const match of matches) {
    const card = document.createElement('article');
    const link = document.createElement('a');
    const label = document.createElement('strong');
    const metadata = document.createElement('small');
    const copy = document.createElement('span');
    const button = document.createElement('button');
    card.className = 'result';
    link.className = 'result-link';
    const info = video ? [
      `Ausschnitt ab ${amount.format(match.startMs / 1000)} s`,
      `${amount.format(match.matchedFrames)} von ${amount.format(match.queryFrames)} Bildern passen`,
    ] : [`${match.distance} Bit Abstand`];
    if (!video && match.mirrored) info.push('gespiegelt');
    if (!video && match.transform) info.push(match.transform);
    const post = `https://pr0.app/new/${match.id}`;
    const postUrl = new URL(post);
    if (video) postUrl.searchParams.set('t', String(match.startMs / 1000));
    link.href = postUrl.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    label.textContent = `Post #${match.id}`;
    const flags = categoryBits(match.flags);
    const names = categories.filter(category => flags & category.bit).map(category => category.label);
    if (names.length) info.push(names.join(' + '));
    if (match.date) info.push(calendar.format(match.date * 1000));
    metadata.textContent = info.join(' · ');
    copy.append(label, metadata);
    if (previews) {
      const holder = document.createElement('span');
      const placeholder = document.createElement('span');
      holder.className = 'result-thumbnail';
      const flags = match.flags ?? publicFlags;
      const eligible = flags === publicFlags || localPreviews;
      placeholder.textContent = eligible ? 'Vorschau wird geladen …' : 'Vorschau auf pr0gramm';
      holder.append(placeholder);
      link.append(holder);
      if (eligible) targets.set(placeholder, { id: match.id, flags, local: localPreviews });
    }
    link.append(copy);
    button.className = 'copy-result';
    button.type = 'button';
    button.textContent = 'Text kopieren';
    button.setAttribute('aria-label', `Text zu Post #${match.id} kopieren`);
    button.addEventListener('click', () => copyResult(post, match.id));
    card.append(link, button);
    fragment.append(card);
  }
  $('result-items').replaceChildren(fragment);
  if (targets.size) stopResultPreviews = watchResultThumbnails(targets, displayResultThumbnail);
}

async function search() {
  resetResults();
  tell();
  const current = run;
  const file = selected;
  const link = input.value.trim();
  if (!file && !link) return tell('Wähle eine Bild- oder Videodatei aus oder füge einen Link ein.');
  const postId = file ? 0 : pr0PostId(link);
  if (!file && !postId && !isPr0MediaLink(link)) return tell('Verwende einen pr0gramm-Postlink, einen direkten pr0gramm-Medienlink oder eine Datei.');
  const mediaIsVideo = file ? isVideoFile(file) : isVideoUrl(link);
  const controller = new AbortController();
  videoPreparation = controller;
  $('search').disabled = true;
  $('cancel').hidden = false;
  $('results').hidden = false;
  $('result-status').textContent = 'Suche wird vorbereitet …';

  try {
    let indexedVideo;
    if (postId) {
      const available = await getVideoCatalog().catch(() => undefined);
      if (current !== run) return;
      if (available?.count) indexedVideo = await findVideoByPostId(postId, available).catch(() => undefined);
      if (current !== run) return;
    }
    indexedVideoLink = Boolean(indexedVideo);
    const video = mediaIsVideo || indexedVideoLink;
    const index = await (video ? getVideoCatalog() : getCatalog());
    if (current !== run) return;
    describeIndex();
    if (!index.count) throw new Error(`Der ${video ? 'Videoindex' : 'Bildindex'} ist leer.`);
    const sourcePacks = !video && postId ? packsForPost(index, postId) : undefined;
    const total = index.count;
    const progress = $('progress');
    let query;
    if (video) {
      if (indexedVideo) {
        videoSamplePlan(indexedVideo.durationMs / 1000);
        query = { durationMs: indexedVideo.durationMs, hashes: indexedVideo.hashes };
        $('result-status').textContent = `Vergleiche Beitrag #${postId} aus dem Videoindex …`;
      } else {
        $('result-status').textContent = 'Videobilder werden gelesen …';
        const clip = file ?? await downloadVideo(link, controller.signal);
        if (current !== run) return;
        if (!file) preview(clip, 'Video vom Link', true);
        query = await videoQuery(clip, { signal: controller.signal, onProgress(processed, frames) {
          if (current !== run) return;
          progress.max = frames;
          progress.value = processed;
          progress.hidden = false;
          $('result-status').textContent = `${amount.format(processed)} von ${amount.format(frames)} Videobildern gelesen …`;
        } });
      }
    }
    if (current !== run) return;
    progress.max = total;
    progress.value = 0;
    progress.hidden = false;
    const workerUrl = new URL(video ? './video-worker.mjs' : './search-worker.mjs', import.meta.url);
    const active = new Worker(workerUrl, { type: 'module' });
    worker = active;
    active.addEventListener('message', ({ data }) => {
      if (current !== run) return;
      if (data.type === 'source') return preview(data.file, 'Bild vom Link');
      if (data.type === 'indexed-source') {
        $('result-status').textContent = `Vergleiche Beitrag #${data.id} aus dem Index …`;
        return;
      }
      if (data.type === 'progress') {
        progress.value = data.processed;
        const partial = data.results?.length ? 'Vorläufige Treffer · ' : '';
        $('result-status').textContent = `${partial}${amount.format(data.processed)} von ${amount.format(total)} verarbeitet …`;
        if (data.results) showResults(data.results, video);
        return;
      }
      const matches = data.results ?? [];
      showResults(matches, video, data.type === 'done', index.localPreviews === true);
      if (data.type === 'error') {
        $('result-status').textContent = data.scanned ? `Suche unvollständig · ${amount.format(data.scanned)} geprüft` : 'Suche fehlgeschlagen';
        tell(data.message);
      } else {
        const found = matches.length;
        const media = video ? 'Videos' : 'Bilder';
        const checkedMedia = video ? 'Videos' : 'Bildern';
        const label = found === 36 ? '36 beste Treffer' : found ? `${found} Treffer` : `Keine Treffer unter den geprüften ${checkedMedia}`;
        const skipped = data.skipped ? ` · ${amount.format(data.skipped)} ${media} nicht verfügbar` : '';
        $('result-status').textContent = `${label} · ${amount.format(data.scanned)} ${media} geprüft${skipped}`;
        if (data.missing) tell('Ein Teil des Index konnte nicht gelesen werden. Die Treffer sind unvollständig.');
      }
      stop();
    });
    active.addEventListener('error', () => {
      if (current !== run) return;
      $('result-status').textContent = 'Suche fehlgeschlagen';
      tell('Die Suche konnte nicht gestartet werden.');
      stop();
    });
    const serverSearch = index.serverSearch === true;
    if (video) active.postMessage({ query, packs: index.packs, excluded: postId || undefined, serverSearch });
    else active.postMessage({ file, link, packs: index.packs, sourcePacks, serverSearch });
  } catch (error) {
    if (current !== run) return;
    $('result-status').textContent = 'Suche fehlgeschlagen';
    tell(error.message);
    stop();
  }
}

form.addEventListener('submit', event => { event.preventDefault(); void search(); });
$('file').addEventListener('change', event => { choose(event.target.files[0]); event.target.value = ''; });
input.addEventListener('input', () => {
  resetResults();
  selected = undefined;
  indexedVideoLink = false;
  preview();
  previewIndex();
  tell();
});
$('cancel').addEventListener('click', () => { stop(); $('result-status').textContent = 'Suche abgebrochen'; });
drop.addEventListener('dragover', event => { event.preventDefault(); drop.dataset.drag = true; });
drop.addEventListener('dragleave', () => { drop.dataset.drag = false; });
drop.addEventListener('drop', event => { event.preventDefault(); drop.dataset.drag = false; choose(event.dataTransfer.files[0]); });
document.addEventListener('paste', event => {
  const data = event.clipboardData;
  const file = Array.from(data?.files ?? []).find(candidate => isVideoFile(candidate) || candidate.type.startsWith('image/')) ??
    Array.from(data?.items ?? []).find(item => /^(?:image|video)\//i.test(item.type))?.getAsFile();
  if (file) { event.preventDefault(); choose(file); }
});
const linkedImage = new URLSearchParams(location.hash.slice(1)).get('image');
if (linkedImage) input.value = linkedImage;
previewIndex();
void getCatalog().catch(() => { /* An explicit search can retry once the connection is back. */ });
