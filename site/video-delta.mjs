export const sampleMs = 500;
export const maxVideoPackBytes = 8 * 1024 ** 2;
export const videoRecordBytes = 12;
export const videoFrameBytes = 8;
export const maxVideoFrames = Math.floor((maxVideoPackBytes - videoRecordBytes) / videoFrameBytes);

export function validVideo(id, durationMs, frames) {
  return Number.isInteger(id) && id > 0 && id <= 0xffffffff && Number.isInteger(durationMs) && durationMs > 0 &&
    durationMs <= sampleMs * (maxVideoFrames + 1) && Number.isInteger(frames) && frames >= 1 && frames <= maxVideoFrames;
}

export function* videoRecords(view) {
  for (let offset = 0; offset < view.byteLength;) {
    if (offset + videoRecordBytes > view.byteLength) throw new Error('Unvollständiges Video-Indexpaket.');
    const id = view.getUint32(offset, true);
    const durationMs = view.getUint32(offset + 4, true);
    const frames = view.getUint32(offset + 8, true);
    offset += videoRecordBytes;
    const end = offset + frames * videoFrameBytes;
    if (!validVideo(id, durationMs, frames) || end > view.byteLength) throw new Error('Ungültiger Video-Indexeintrag.');
    yield { id, durationMs, frames, offset };
    offset = end;
  }
}

function xorPreviousFrame(view, offset) {
  const previous = offset - videoFrameBytes;
  view.setUint32(offset, view.getUint32(offset, true) ^ view.getUint32(previous, true), true);
  view.setUint32(offset + 4, view.getUint32(offset + 4, true) ^ view.getUint32(previous + 4, true), true);
}

function transformVideoDelta(source, decode) {
  if (!ArrayBuffer.isView(source) && !(source instanceof ArrayBuffer)) {
    throw new TypeError('Ein Video-Indexpaket muss aus Binärdaten bestehen.');
  }
  if (source.byteLength > maxVideoPackBytes) throw new Error('Video-Indexpaket zu groß.');
  const input = ArrayBuffer.isView(source) ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength) : new Uint8Array(source);
  const bytes = new Uint8Array(input);
  const view = new DataView(bytes.buffer);
  for (const { offset, frames } of videoRecords(view)) {
    const firstDelta = offset + videoFrameBytes;
    const end = offset + frames * videoFrameBytes;
    // Both passes need the preceding original frame. Encode from the end and decode from the beginning.
    if (decode) {
      for (let frame = firstDelta; frame < end; frame += videoFrameBytes) xorPreviousFrame(view, frame);
    } else {
      for (let frame = end - videoFrameBytes; frame >= firstDelta; frame -= videoFrameBytes) xorPreviousFrame(view, frame);
    }
  }
  return bytes;
}

export function encodeVideoDelta(source) {
  return transformVideoDelta(source, false);
}

export function decodeVideoDelta(source) {
  return transformVideoDelta(source, true);
}
