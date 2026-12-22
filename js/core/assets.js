/**
 * assets.js — download a region's files ahead of time and hand the BYTES to the decoders.
 *
 * Downloading into the browser cache and asking for the same URL again is not enough: the second
 * request (an <img>) queues behind the map's image tiles and can wait for seconds although the file
 * is already here. Held files are used once (codec.js takeAsset), then released. Every failure
 * resolves to null and the decoder falls back to loading the URL as an image.
 */
const held = new Map();               // url -> Promise<Blob | null>
let batch = null;                     // AbortController of the current holdAssets() call

/** Start downloading `urls` (replacing any earlier batch). onProgress(0..1) follows the bytes. */
export function holdAssets(urls, onProgress = () => {}) {
  releaseAssets();
  const ctrl = batch = new AbortController();
  const size = urls.map(() => 0), got = urls.map(() => 0);
  let shown = 0;
  const report = () => {
    if (size.some((s) => !s)) return;                          // until every size is known
    const f = got.reduce((a, b) => a + b, 0) / size.reduce((a, b) => a + b, 0);
    if (f > shown) { shown = Math.min(1, f); onProgress(shown); }
  };
  return Promise.all(urls.map((url, i) => {
    const p = download(url, ctrl.signal, (n, total) => { got[i] = n; size[i] = total; report(); });
    held.set(url, p);
    return p;
  }));
}

/** The held download of a URL (then forgotten), or null if it was never asked for. */
export function takeAsset(url) {
  const p = held.get(url) || null;
  held.delete(url);
  return p;
}

export function releaseAssets() {
  if (batch) batch.abort();
  batch = null;
  held.clear();
}

async function download(url, signal, onBytes) {
  try {
    const res = await fetch(url, { signal, priority: 'high' });
    if (!res.ok) return null;
    const total = +res.headers.get('Content-Length') || 0;
    if (!res.body || !total) {
      const blob = await res.blob();
      onBytes(blob.size, blob.size || 1);
      return blob.size ? blob : null;
    }
    const reader = res.body.getReader(), parts = [];
    let n = 0;
    onBytes(0, total);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value); n += value.length;
      onBytes(n, total);
    }
    onBytes(total, total);
    return n ? new Blob(parts, { type: res.headers.get('Content-Type') || '' }) : null;
  } catch (e) { return null; }
}
