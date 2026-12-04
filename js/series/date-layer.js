/**
 * date-layer.js — one date of a "series" region: decode its files, swap it into a loaded dataset.
 *
 * Per date the export ships (regions/<id>/dates/<date>/):
 *   wsurf.png   coarse water surface (16-bit, elevation range)
 *   resid.png   need - (terrain - Wup), wet mask in blue; Wup = wsurf upsampled by upsampleBilinear()
 *   imagery.jpg that date's Sentinel-2 true colour, the terrain drape
 * so need is rebuilt here as terrain - Wup + resid (clamped to <= 0 on wet cells, >= 0.001 on dry
 * ones so quantisation can never flip a cell). The export computes connectivity against the same
 * Wup, which makes this exact up to the residual's 1 cm step.
 */
import { loadPacked, unpackU16 } from '../core/codec.js';
import { upsampleBilinear, rebuildNeed } from './date-math.js';

export { upsampleBilinear };

export function dateBaseUrl(manifest, date) {
  return new URL(`${manifest.series.base}${date}/`, manifest.baseUrl).href;
}

/** A data file URL of a region, with the export's build id (manifest.assetQuery). */
export function assetUrl(manifest, url) { return url + (manifest.assetQuery || ''); }

export function dateImageryUrl(manifest, date) {
  return assetUrl(manifest, dateBaseUrl(manifest, date) + manifest.series.files.imagery);
}

/** Worker decode (js/series/date-worker.js): fetch + image decode + rebuild off the main thread, so
 *  stepping / playing through dates never stalls the page. Same result as decodeSeriesDate(). */
let worker = null, seq = 0, sentTerrain = null;
const pending = new Map();
function getWorker() {
  if (worker === false) return null;
  if (!worker) {
    if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') { worker = false; return null; }
    try {
      worker = new Worker(new URL('./date-worker.js', import.meta.url), { type: 'module' });
      worker.onmessage = (ev) => {
        const p = pending.get(ev.data.id);
        if (!p) return;
        pending.delete(ev.data.id);
        if (ev.data.error) p.fallback(); else p.resolve(ev.data);
      };
      worker.onerror = () => { for (const p of pending.values()) p.fallback(); pending.clear(); worker = false; };
    } catch (e) { worker = false; return null; }
  }
  return worker;
}

export function decodeSeriesDateAsync(manifest, meta, terrain, date) {
  const w = getWorker();
  if (!w) return decodeSeriesDate(manifest, meta, terrain, date);
  if (sentTerrain !== terrain) { w.postMessage({ type: 'terrain', terrain }); sentTerrain = terrain; }   // once per region
  const base = dateBaseUrl(manifest, date), f = manifest.series.files;
  const { nx, ny } = meta.grid, ws = meta.wsurfGrid;
  return new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, {
      resolve: (d) => resolve({ date, need: d.need, wsurf: d.wsurf, wet: d.wet }),
      fallback: () => resolve(decodeSeriesDate(manifest, meta, terrain, date)),
    });
    w.postMessage({ type: 'decode', id, residUrl: assetUrl(manifest, base + f.resid), wsurfUrl: assetUrl(manifest, base + f.wsurf),
                    nx, ny, wsx: ws.nx, wsy: ws.ny,
                    elev: meta.elev, need: { min: meta.need.min, max: meta.need.max } });
  });
}

/** -> { date, need, wsurf, wet } decoded on the display grid. */
export async function decodeSeriesDate(manifest, meta, terrain, date) {
  const base = dateBaseUrl(manifest, date);
  const f = manifest.series.files;
  const { nx, ny } = meta.grid, ws = meta.wsurfGrid;
  const [wsPx, rPx] = await Promise.all([
    loadPacked(assetUrl(manifest, base + f.wsurf), ws.nx, ws.ny),
    loadPacked(assetUrl(manifest, base + f.resid), nx, ny),
  ]);
  const wsurf = unpackU16(wsPx, meta.elev.min, meta.elev.max);
  const Wup = upsampleBilinear(wsurf, ws.nx, ws.ny, nx, ny);
  const { need, wet } = rebuildNeed(terrain, Wup, rPx, meta.need.min, meta.need.max);
  return { date, need, wsurf, wet };
}

/**
 * Swap a decoded date into the dataset IN PLACE: arrays keep their identity (textures, the stats
 * index and the depth probe all hold references), so only GPU uploads and meta numbers change.
 */
export function applySeriesDate(dataset, layer) {
  const { arrays, textures, meta } = dataset;
  arrays.need.set(layer.need);
  arrays.wsurf.set(layer.wsurf);
  const fl = arrays.flags, wet = layer.wet;
  for (let i = 0; i < fl.length; i++) fl[i] = (fl[i] & ~1) | wet[i];
  textures.tNeed.needsUpdate = true;
  textures.tWsurf.needsUpdate = true;
  textures.tFlags.needsUpdate = true;
  const entry = meta.dates.find((d) => d.date === layer.date);
  if (entry && entry.display) {
    const s = entry.display;
    Object.assign(meta.stats, { observedWetCells: s.observedWetCells, observedAreaKm2: s.observedAreaKm2,
                                observedVolumeMm3: s.observedVolumeMm3 });
    meta.depthMaxObserved = s.depthMaxObserved;
  }
  dataset.date = layer.date;
}
