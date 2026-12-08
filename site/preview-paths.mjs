const thumbnailPath = /^\d{4}\/\d{2}\/\d{2}\/[a-z\d_-]+(?:\.[a-z\d_-]+)*\.(?:jpe?g|png|webp|avif|gif)$/i;
export const thumbOrigin = 'https://thumb.pr0.app';
export const previewBucket = id => Math.floor(id / 16384);
export const previewId = id => Number.isInteger(id) && id > 0 && id <= 0xffffffff;

export function validPreviewPath(path) {
  return typeof path === 'string' && path.length <= 160 && thumbnailPath.test(path);
}
