import { sampleMs, videoFrameHash, videoFrameSize } from './video-format.mjs';

const videoExtensions = /\.(?:mp4|webm|mov|m4v)$/i;
const maxDurationMs = 120000;
const remoteLimit = 64 * 1024 ** 2;

export function isVideoFile(file) {
  return /^video\//i.test(file?.type ?? '') || videoExtensions.test(file?.name ?? '');
}

export function isVideoUrl(link) {
  try {
    const url = new URL(link);
    return url.protocol === 'https:' && !url.username && !url.password && videoExtensions.test(url.pathname);
  } catch {
    return false;
  }
}

export function videoSamplePlan(duration) {
  const durationMs = Math.round(duration * 1000);
  if (!Number.isFinite(durationMs) || durationMs <= 0) throw new Error('Das Video hat keine lesbare Dauer.');
  if (durationMs > maxDurationMs) throw new Error('Wähle für die Videosuche einen Ausschnitt von höchstens zwei Minuten.');
  const count = Math.ceil(durationMs / sampleMs);
  if (count < 4) throw new Error('Wähle einen Clip von ungefähr zwei Sekunden oder länger.');
  return { durationMs, count };
}

export async function downloadVideo(link, signal) {
  if (!isVideoUrl(link)) throw new Error('Verwende einen direkten HTTPS-Videolink oder wähle eine Videodatei aus.');
  const timeout = AbortSignal.timeout(45000);
  let response;
  try {
    response = await fetch(link, {
      credentials: 'omit', referrerPolicy: 'no-referrer', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error('Der Browser kann dieses Video nicht direkt laden. Wähle die Datei stattdessen lokal aus.');
  }
  if (!response.ok || !response.body) {
    throw new Error(`Video nicht direkt erreichbar (HTTP ${response.status}). Wähle die Datei lokal aus.`);
  }
  const type = response.headers.get('content-type')?.split(';', 1)[0].trim() ?? '';
  if (type && !/^video\//i.test(type) && type.toLowerCase() !== 'application/octet-stream') {
    throw new Error('Der Link führt zu keiner direkt lesbaren Videodatei.');
  }
  if (Number(response.headers.get('content-length')) > remoteLimit) {
    await response.body.cancel();
    throw new Error('Der Videolink ist für den direkten Download zu groß. Wähle die Datei lokal aus.');
  }
  const chunks = [];
  let length = 0;
  try {
    for await (const chunk of response.body) {
      length += chunk.byteLength;
      if (length > remoteLimit) break;
      chunks.push(chunk);
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error('Der Videodownload wurde unterbrochen. Wähle die Datei lokal aus.');
  }
  if (!length || length > remoteLimit) throw new Error('Wähle die Videodatei lokal aus. Der direkte Download ist leer oder zu groß.');
  const fallbackType = /\.webm$/i.test(new URL(link).pathname) ? 'video/webm'
    : /\.mov$/i.test(new URL(link).pathname) ? 'video/quicktime' : 'video/mp4';
  return new Blob(chunks, { type: /^video\//i.test(type) ? type : fallbackType });
}

function waitForVideo(video, event, signal, action) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timer);
      video.removeEventListener(event, ready);
      video.removeEventListener('error', failed);
      signal?.removeEventListener('abort', aborted);
      if (error) reject(error);
      else resolve();
    };
    const ready = () => finish();
    const failed = () => finish(new Error('Der Browser kann dieses Video nicht dekodieren. Versuche ein MP4- oder WebM-Video.'));
    const aborted = () => finish(signal.reason);
    const timer = setTimeout(() => finish(new Error('Das Video konnte nicht rechtzeitig gelesen werden. Versuche einen kürzeren Ausschnitt.')), 12000);
    video.addEventListener(event, ready);
    video.addEventListener('error', failed);
    signal?.addEventListener('abort', aborted, { once: true });
    try { action?.(); }
    catch (error) { finish(error); }
  });
}

export async function videoQuery(file, { signal, onProgress } = {}) {
  if (!file?.size) throw new Error('Die Videodatei ist leer.');
  const video = document.createElement('video');
  video.preload = 'auto';
  video.muted = true;
  video.playsInline = true;
  const src = URL.createObjectURL(file);
  try {
    await waitForVideo(video, 'loadedmetadata', signal, () => { video.src = src; });
    const { durationMs, count } = videoSamplePlan(video.duration);
    if (!video.videoWidth || !video.videoHeight) throw new Error('Die Datei enthält keine lesbare Videospur.');
    if (video.readyState < 2) await waitForVideo(video, 'loadeddata', signal);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = videoFrameSize;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Der Browser kann keine Videobilder auslesen.');
    const hashes = new Uint32Array(2 * count);
    for (let frame = 0; frame < count; frame++) {
      signal?.throwIfAborted();
      const time = frame * sampleMs / 1000;
      if (Math.abs(video.currentTime - time) > 0.001) {
        await waitForVideo(video, 'seeked', signal, () => { video.currentTime = time; });
      }
      context.drawImage(video, 0, 0, videoFrameSize, videoFrameSize);
      hashes.set(videoFrameHash(context.getImageData(0, 0, videoFrameSize, videoFrameSize).data), frame * 2);
      onProgress?.(frame + 1, count);
    }
    if (!hashes.some(Boolean)) throw new Error('Dieser Clip enthält keine ausreichend unterschiedlichen Videobilder.');
    return { hashes, durationMs };
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(src);
  }
}
