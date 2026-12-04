/**
 * date-worker.js — decode one series date off the main thread (see date-layer.js
 * decodeSeriesDateAsync). Messages: { type: 'terrain', terrain } once per region, then
 * { type: 'decode', id, residUrl, wsurfUrl, nx, ny, wsx, wsy, elev, need } -> { id, need, wsurf, wet }.
 */
import { upsampleBilinear, unpack16, rebuildNeed } from './date-math.js';

let terrain = null;

async function pixels(url, w, h) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(url + ': HTTP ' + res.status);
  const bm = await createImageBitmap(await res.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  if (bm.width !== w || bm.height !== h) throw new Error(url + ': unexpected size');
  const cv = new OffscreenCanvas(w, h);
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bm, 0, 0);
  bm.close();
  return ctx.getImageData(0, 0, w, h).data;
}

self.onmessage = async (ev) => {
  const m = ev.data;
  if (m.type === 'terrain') { terrain = m.terrain; return; }
  try {
    const [wsPx, rPx] = await Promise.all([pixels(m.wsurfUrl, m.wsx, m.wsy), pixels(m.residUrl, m.nx, m.ny)]);
    const wsurf = unpack16(wsPx, m.elev.min, m.elev.max);
    const Wup = upsampleBilinear(wsurf, m.wsx, m.wsy, m.nx, m.ny);
    const { need, wet } = rebuildNeed(terrain, Wup, rPx, m.need.min, m.need.max);
    self.postMessage({ id: m.id, need, wsurf, wet }, [need.buffer, wsurf.buffer, wet.buffer]);
  } catch (err) {
    self.postMessage({ id: m.id, error: String(err && err.message || err) });
  }
};
