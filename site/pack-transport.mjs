export function validGzipSize(pack, unpackedBytes) {
  return pack.gzipBytes === undefined || (Number.isInteger(pack.gzipBytes) && pack.gzipBytes > 0 && pack.gzipBytes < unpackedBytes);
}

export function transportName(pack) {
  return pack.gzipBytes === undefined ? pack.file : `${pack.file}.gz`;
}

export async function readIndexBytes(response, size, compressed = false) {
  if (!compressed) {
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength !== size) throw new Error('Indexdatei ist unvollständig.');
    return bytes;
  }
  if (!response.body) throw new Error('Komprimierte Indexdatei ist leer.');
  // HTTP content codings, if present, have already been decoded by fetch.
  const decoded = response.headers.get('content-encoding')?.toLowerCase() === 'gzip' ? response.body :
    response.body.pipeThrough(new DecompressionStream('gzip'));
  const reader = decoded.getReader();
  const result = new Uint8Array(size);
  let written = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (written + value.byteLength > size) throw new Error('Indexdatei ist größer als im Manifest angegeben.');
      result.set(value, written);
      written += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (written !== size) throw new Error('Indexdatei ist unvollständig.');
  return result.buffer;
}
