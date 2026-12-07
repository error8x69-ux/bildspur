export function imageSearchPayload(queries) {
  return queries.map(({ hash, verifyCrop, ...key }) => ({
    ...key, hash: Array.from(hash), ...(verifyCrop ? { verification: verifyCrop().map(words => Array.from(words)) } : {}),
  }));
}

export async function serverSearch(payload, emit) {
  try {
    const response = await fetch(new URL('./api/search', import.meta.url), {
      method: 'POST', credentials: 'same-origin', redirect: 'error',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
    if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('application/x-ndjson')) return false;
    let pending = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      pending += chunk;
      for (let newline; (newline = pending.indexOf('\n')) >= 0;) {
        const message = JSON.parse(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        if (message.type === 'fallback') return false;
        if (message.type === 'progress' || message.type === 'done') emit(message);
        if (message.type === 'done') return true;
      }
    }
  } catch { /* Continue with the same exact search in the browser. */ }
  return false;
}
