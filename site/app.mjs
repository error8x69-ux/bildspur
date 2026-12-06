import { availableCategories, isSharedCatalog, loadManifest, packByteLength, packsForPost, pr0PostId, prunePackCache, selectPacks } from './catalog.mjs';
import { readPersonalIndex } from './personal-index.mjs';
import { categories, categoryBits } from './pr0-flags.mjs';
import { findVideoByPostId, loadVideoCatalog } from './video-format.mjs';
import { downloadVideo, isVideoFile, isVideoUrl, videoQuery, videoSamplePlan } from './video-input.mjs';

const $ = id => document.getElementById(id);
const form = $('search-form');
const input = $('image-url');
const scope = $('scope');
const scopeNote = $('scope-note');
const publicOption = scope.querySelector('[value="public"]');
const personalControls = $('personal-controls');
const personalFile = $('personal-file');
const personalStatus = $('personal-status');
const searchCategories = $('search-categories');
const personalClear = $('personal-clear');
const drop = $('drop');
const exampleNames = ['ridge-copy', 'city-copy', 'shapes'];
const exampleTitles = ['Bergmotiv · Variante', 'Stadtmotiv · Variante', 'Abstraktes Motiv'];
const amount = new Intl.NumberFormat('de-DE');
const calendar = new Intl.DateTimeFormat('de-DE', { timeZone: 'UTC' });
let catalog;
let manifestReady;
let videoCatalog;
let videoManifestReady;
let videoCatalogUnavailable = false;
let personalCatalog;
let personalLoad = 0;
const selectedCategories = { hosted: 0, personal: 0, video: 0 };
let selected;
let indexedVideoLink = false;
let previewUrl;
let references = [];
let resultUrls = [];
let worker;
let videoPreparation;
let run = 0;

const isHosted = value => value === 'public';
const isIndexed = value => isHosted(value) || value === 'private';
const hasVideoSource = () => indexedVideoLink || (selected ? isVideoFile(selected) : isVideoUrl(input.value.trim()));
const categoryKey = value => value === 'private' ? 'personal' : hasVideoSource() ? 'video' : 'hosted';
const categoryInputs = categories.map(({ label, bit }) => {
  const control = document.createElement('label');
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  control.append(checkbox, label);
  $('category-options').append(control);
  return { bit, checkbox };
});

function searchPlan(value, index) {
  const filterable = value === 'private' || hasVideoSource() || isSharedCatalog(index);
  return selectPacks(index, false, filterable ? selectedCategories[categoryKey(value)] : undefined);
}

function setPersonalStatus(message, error = false) {
  personalStatus.textContent = message;
  personalStatus.dataset.error = error;
}

function setPersonalIndex(index) {
  personalCatalog = index;
  personalClear.hidden = !index;
  selectedCategories.personal = availableCategories(index);
  describeScope();
}

function describeScope() {
  const personal = scope.value === 'private';
  const video = isHosted(scope.value) && hasVideoSource();
  personalControls.hidden = !personal;
  scopeNote.hidden = true;
  const index = personal ? personalCatalog : video ? videoCatalog : catalog;
  const showCategories = Boolean(index?.count && (personal || video || (isHosted(scope.value) && isSharedCatalog(index))));
  searchCategories.hidden = !showCategories;
  if (showCategories) {
    const available = availableCategories(index);
    const selection = selectedCategories[categoryKey(scope.value)];
    for (const { bit, checkbox } of categoryInputs) {
      checkbox.disabled = !(available & bit);
      checkbox.checked = !checkbox.disabled && Boolean(selection & bit);
    }
  }
  if (video && !index) {
    scopeNote.textContent = videoCatalogUnavailable ? 'Der Videoindex ist gerade nicht erreichbar.' : 'Der Videoindex wird bei der Suche geprüft.';
    scopeNote.hidden = false;
  }
  if (!index || (!index.count && !video) || !isIndexed(scope.value)) return;
  const plan = searchPlan(scope.value, index);
  const count = amount.format(plan.count);
  const mediaLabel = video ? 'Videos' : personal || isSharedCatalog(index) ? 'Bilder' : 'SFW-Bilder';
  const notes = [plan.count === index.count
    ? `${count} indexierte ${mediaLabel}`
    : `${count} von ${amount.format(index.count)} indexierten ${mediaLabel}${video ? '' : 'n'}`];
  if (index.coverage?.historyComplete === false) notes.push('Historischer Index im Aufbau');
  if (video) {
    const { pendingVideos, unavailableVideos } = index.coverage ?? {};
    if (pendingVideos > 0) notes.push(`${amount.format(pendingVideos)} ausstehend`);
    if (unavailableVideos > 0) notes.push(`${amount.format(unavailableVideos)} an der Quelle nicht abrufbar`);
  }
  if (plan.count === index.count && [index.indexedOldestAt, index.indexedNewestAt].every(value => value && Number.isFinite(Date.parse(value)))) {
    const oldest = calendar.format(new Date(index.indexedOldestAt));
    const newest = calendar.format(new Date(index.indexedNewestAt));
    notes.push(oldest === newest ? `Uploads vom ${oldest}` : `Uploads ${oldest} bis ${newest}`);
  }
  if (index.checkedAt && Number.isFinite(Date.parse(index.checkedAt))) {
    notes.push(`Stand ${calendar.format(new Date(index.checkedAt))}`);
  }
  if (!personal) {
    const bytes = plan.packs.reduce((total, pack) => total + (pack.gzipBytes ?? (video ? pack.bytes : packByteLength(pack))), 0);
    const megabytes = Math.ceil(bytes / 1024 ** 2);
    if (megabytes >= 8) notes.push(`${amount.format(megabytes)} MiB Indexdaten`);
  }
  scopeNote.textContent = notes.join(' · ');
  scopeNote.hidden = false;
}

function getVideoCatalog() {
  if (videoCatalog) return Promise.resolve(videoCatalog);
  videoManifestReady ??= loadVideoCatalog().then(index => {
    videoCatalog = index;
    videoCatalogUnavailable = false;
    selectedCategories.video = availableCategories(index);
    describeScope();
    return index;
  }).catch(error => {
    videoCatalogUnavailable = true;
    describeScope();
    throw error;
  }).finally(() => { videoManifestReady = undefined; });
  return videoManifestReady;
}

function getCatalog() {
  if (catalog) return Promise.resolve(catalog);
  manifestReady ??= loadManifest().then(index => {
    catalog = index;
    const shared = isSharedCatalog(index);
    selectedCategories.hosted = availableCategories(index);
    const header = $('index-status');
    header.dataset.ready = Boolean(index.count);
    const imageLabel = shared ? 'Bilder' : 'SFW-Bilder';
    header.querySelector('span').textContent = index.count ? `${amount.format(index.count)} ${imageLabel} im Index` : 'pr0gramm-Index ist leer';
    publicOption.textContent = shared ? 'Öffentlicher pr0gramm-Index' : 'Öffentlicher SFW-Index';
    describeScope();
    if (index.count) void prunePackCache(index);
    return index;
  }).catch(error => {
    $('index-status').querySelector('span').textContent = 'pr0gramm-Index nicht erreichbar';
    throw error;
  }).finally(() => { manifestReady = undefined; });
  return manifestReady;
}

void getCatalog().catch(() => { /* An explicit search can retry once the connection is back. */ });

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
  if (video) scope.value = 'public';
  preview(file, file.name, video);
  describeScope();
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
  showResults([], '', []);
}

function showResults(matches, currentScope, batch, video = false) {
  for (const url of resultUrls) URL.revokeObjectURL(url);
  resultUrls = [];
  const fragment = document.createDocumentFragment();
  for (const match of matches) {
    const link = document.createElement('a');
    const label = document.createElement('strong');
    const metadata = document.createElement('small');
    const copy = document.createElement('span');
    link.className = 'result';
    const info = video ? [
      `Ausschnitt ab ${amount.format(match.startMs / 1000)} s`,
      `${amount.format(match.matchedFrames)} von ${amount.format(match.queryFrames)} Bildern passen`,
    ] : [`${match.distance} Bit Abstand`];
    if (!video && match.mirrored) info.push('gespiegelt');
    if (!video && match.transform) info.push(match.transform);
    if (isIndexed(currentScope)) {
      const postUrl = new URL(`https://pr0.app/new/${match.id}`);
      if (video) postUrl.searchParams.set('t', String(match.startMs / 1000));
      link.href = postUrl.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      label.textContent = `Post #${match.id}`;
      const flags = categoryBits(match.flags);
      const names = categories.filter(category => flags & category.bit).map(category => category.label);
      if (names.length) info.push(names.join(' + '));
      if (match.date) info.push(calendar.format(match.date * 1000));
    } else {
      const image = document.createElement('img');
      image.alt = '';
      image.loading = 'lazy';
      if (currentScope === 'demo') {
        link.href = `./examples/${exampleNames[match.id - 1]}.svg`;
        label.textContent = exampleTitles[match.id - 1];
      } else {
        const reference = batch[match.id - 1];
        link.href = URL.createObjectURL(reference);
        resultUrls.push(link.href);
        label.textContent = reference.name;
      }
      link.target = '_blank';
      link.rel = 'noopener';
      image.src = link.href;
      link.append(image);
    }
    metadata.textContent = info.join(' · ');
    copy.append(label, metadata);
    link.append(copy);
    fragment.append(link);
  }
  $('result-items').replaceChildren(fragment);
}

async function example(name) {
  const image = new Image();
  image.src = `./examples/${name}.svg`;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = 360;
  canvas.height = 240;
  canvas.getContext('2d').drawImage(image, 0, 0, 360, 240);
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  return new File([blob], `${name.startsWith('ridge') ? 'Bergmotiv' : 'Stadtmotiv'}.png`, { type: 'image/png' });
}

async function search() {
  resetResults();
  tell();
  const current = run;
  const file = selected;
  const link = input.value.trim();
  const mediaIsVideo = file ? isVideoFile(file) : isVideoUrl(link);
  if (!file && !link) return tell('Wähle eine Bild- oder Videodatei aus oder füge einen Link ein.');
  let currentScope = mediaIsVideo ? 'public' : scope.value;
  if (currentScope === 'local' && !references.length) return tell('Wähle zuerst ein oder mehrere Vergleichsbilder.');
  const controller = new AbortController();
  videoPreparation = controller;
  $('search').disabled = true;
  $('cancel').hidden = false;
  $('results').hidden = false;
  $('result-status').textContent = 'Suche wird vorbereitet …';

  try {
    const postId = !file && isHosted(currentScope) ? pr0PostId(link) : 0;
    let indexedVideo;
    if (postId) {
      const available = await getVideoCatalog().catch(() => undefined);
      if (current !== run) return;
      if (available?.count) indexedVideo = await findVideoByPostId(postId, available).catch(() => undefined);
      if (current !== run) return;
    }
    indexedVideoLink = Boolean(indexedVideo);
    const video = mediaIsVideo || indexedVideoLink;
    if (video) scope.value = currentScope = 'public';
    const index = video ? await getVideoCatalog() : isHosted(currentScope) ? await getCatalog() : personalCatalog;
    if (current !== run) return;
    describeScope();
    if (video && !index.count) throw new Error('Der Videoindex ist leer. Es stehen noch keine pr0gramm-Videos zur Suche bereit.');
    if (!video && isHosted(currentScope) && !index.count) throw new Error('Der pr0gramm-Index ist leer. Du kannst die Beispielbilder oder eigene Vergleichsbilder durchsuchen.');
    if (currentScope === 'private' && !index?.count) throw new Error('Öffne zuerst eine .bildspur-Datei mit indexierten Bildern.');
    const plan = isIndexed(currentScope) ? searchPlan(currentScope, index) : undefined;
    if (plan && !plan.count) throw new Error(`Im gewählten Suchbereich gibt es keine ${video ? 'Videos' : 'Bilder'} zu dieser Filterkombination.`);
    const sourcePacks = !video && plan && !file ? packsForPost(index, pr0PostId(link)) : undefined;
    const batch = currentScope === 'demo' ? await Promise.all(exampleNames.map(example)) : video ? [] : references;
    if (current !== run) return;
    const total = plan?.count ?? batch.length;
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
        const partial = plan && data.results?.length ? 'Vorläufige Treffer · ' : '';
        $('result-status').textContent = `${partial}${amount.format(data.processed)} von ${amount.format(total)} verarbeitet …`;
        if (plan && data.results) showResults(data.results, currentScope, batch, video);
        return;
      }
      const matches = data.results ?? [];
      showResults(matches, currentScope, batch, video);
      if (data.type === 'error') {
        $('result-status').textContent = data.scanned ? `Suche unvollständig · ${amount.format(data.scanned)} geprüft` : 'Suche fehlgeschlagen';
        tell(data.message);
      } else {
        const found = matches.length;
        const media = video ? 'Videos' : 'Bilder';
        const checkedMedia = video ? 'Videos' : 'Bildern';
        const label = found === 36 ? '36 beste Treffer' : found ? `${found} Treffer` : `Keine Treffer unter den geprüften ${checkedMedia}`;
        const coverage = plan && plan.count !== index.count ? ` von ${amount.format(index.count)} indexierten ${checkedMedia}` : ` ${media}`;
        const skipped = data.skipped ? ` · ${amount.format(data.skipped)} ${media} nicht verfügbar` : '';
        $('result-status').textContent = `${label} · ${amount.format(data.scanned)}${coverage} geprüft${skipped}`;
        if (data.missing) tell('Ein Teil des Index konnte nicht gelesen werden. Die Treffer sind unvollständig.');
      }
      stop();
    });
    active.addEventListener('error', () => {
      if (current !== run) return;
      $('result-status').textContent = 'Suche fehlgeschlagen';
      tell('Die lokale Bildsuche konnte nicht gestartet werden.');
      stop();
    });
    if (video) active.postMessage({ query, packs: plan.packs, excluded: postId || undefined });
    else active.postMessage({ file, link, packs: plan?.packs, sourcePacks, references: batch });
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
  if (isVideoUrl(input.value.trim())) scope.value = 'public';
  preview();
  describeScope();
  tell();
});
scope.addEventListener('change', () => { resetResults(); describeScope(); tell(); });
searchCategories.addEventListener('change', () => {
  selectedCategories[categoryKey(scope.value)] = categoryInputs.reduce((mask, { bit, checkbox }) =>
    checkbox.checked && !checkbox.disabled ? mask | bit : mask, 0);
  resetResults();
  describeScope();
  tell();
});
personalFile.addEventListener('change', async () => {
  const file = personalFile.files[0];
  if (!file) return;
  personalFile.value = '';
  const current = ++personalLoad;
  resetResults();
  tell();
  setPersonalIndex(undefined);
  personalClear.hidden = false;
  setPersonalStatus('Persönlicher Index wird gelesen …');
  try {
    const index = await readPersonalIndex(file);
    if (current !== personalLoad) return;
    setPersonalIndex(index);
    setPersonalStatus(file.name);
    if (scope.value === 'private') tell();
  } catch (error) {
    if (current !== personalLoad) return;
    personalClear.hidden = true;
    setPersonalStatus(error.message, true);
  }
});
personalClear.addEventListener('click', () => {
  personalLoad++;
  resetResults();
  tell();
  setPersonalIndex(undefined);
  setPersonalStatus('Die .bildspur-Datei wird lokal im Browser gelesen.');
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
$('references').addEventListener('change', event => {
  resetResults();
  const count = event.target.files.length;
  references = Array.from(event.target.files).slice(0, 100);
  if (references.length) scope.value = 'local';
  describeScope();
  $('local-status').hidden = !count;
  $('local-status').textContent = count > 100 ? 'Die ersten 100 Dateien sind ausgewählt.' : `${count} ${count === 1 ? 'Datei ausgewählt' : 'Dateien ausgewählt'}`;
  tell();
});
document.querySelectorAll('[data-example]').forEach(button => button.addEventListener('click', async () => {
  stop();
  const current = run;
  try {
    const file = await example(button.dataset.example);
    if (current !== run) return;
    choose(file);
    scope.value = 'demo';
    describeScope();
    void search();
  } catch {
    if (current === run) tell('Das Beispielbild konnte nicht geladen werden.');
  }
}));

const linkedImage = new URLSearchParams(location.hash.slice(1)).get('image');
if (linkedImage) input.value = linkedImage;
