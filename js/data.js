/**
 * data.js — asset loading for the Kempsey 3D flood viewer.
 *
 * All rasters ship as PNG with each 16-bit sample split across two 8-bit channels, and are
 * read back through the browser's image decoder. 4.7 MB for the whole dataset, against the
 * 39 MB scene.js the original Qgis2threejs export used. See loadPacked() for why this goes
 * through <img> rather than fetch().
 *
 * Everything here follows the UV convention:
 *     u = (x + EW/2) / EW     v = (z + EH/2) / EH      →  v = 0 is NORTH (row 0)
 * DataTexture uploads row 0 first, and GL treats row 0 as v = 0, so the arrays need no
 * flipping. The basemap image is created with flipY = false so it obeys the same rule.
 */

import * as THREE from 'three';
import { loadPacked, unpackU16, unpackChannel, makeDataTexture, loadColorTexture } from './core/codec.js';
import { decodeSeriesDate, applySeriesDate, dateImageryUrl, dateBaseUrl } from './series/date-layer.js';

const R_EARTH = 6378137.0;

/* ---- coastal blend field -----------------------------------------------------------
 * The sea flag is binary per 25.5 m cell, but the water shader needs a SMOOTH 0..1 "how
 * much open ocean is here" field, for three separate reasons: the two regimes (a tidal sea
 * pinned at 0 m AHD vs. a flood that rides the slider) would otherwise meet in a hard seam;
 * the clarity and body colour differ between them; and the surf band needs a shoaling
 * coordinate, which this dataset cannot supply any other way because it carries no
 * bathymetry.
 *
 * Doing the blur in the shader costs nine texture taps per fragment per stage and still
 * quantises to ninths — which shows up as speckle along the beach wherever the two regimes
 * shade differently, and as a zigzag following the water-mesh triangulation when it is
 * computed per vertex. Precomputing it here is exact, perfectly smooth under LinearFilter,
 * and one tap at run time.
 *
 * Two box passes at radius 5 on a half-resolution grid = a near-Gaussian about 500 m wide,
 * i.e. the coast fades over roughly half a kilometre.
 */
function buildSeaField(flags, nx, ny) {
  const D = 2;                                   // decimation: 25.5 m -> 51 m cells
  const w = Math.ceil(nx / D), h = Math.ceil(ny / D);
  let a = new Float32Array(w * h);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      let s = 0, n = 0;
      for (let b = 0; b < D; b++) {
        const y = j * D + b;
        if (y >= ny) continue;
        for (let c = 0; c < D; c++) {
          const x = i * D + c;
          if (x >= nx) continue;
          s += (flags[y * nx + x] & 2) ? 1 : 0;
          n++;
        }
      }
      a[j * w + i] = n ? s / n : 0;
    }
  }
  const R = 5;
  let b = new Float32Array(w * h);
  for (let pass = 0; pass < 2; pass++) {
    // horizontal, running sum with clamped edges
    for (let j = 0; j < h; j++) {
      const row = j * w;
      let acc = 0;
      for (let k = -R; k <= R; k++) acc += a[row + Math.min(w - 1, Math.max(0, k))];
      const inv = 1 / (2 * R + 1);
      for (let i = 0; i < w; i++) {
        b[row + i] = acc * inv;
        acc -= a[row + Math.min(w - 1, Math.max(0, i - R))];
        acc += a[row + Math.min(w - 1, Math.max(0, i + R + 1))];
      }
    }
    // vertical
    for (let i = 0; i < w; i++) {
      let acc = 0;
      for (let k = -R; k <= R; k++) acc += b[Math.min(h - 1, Math.max(0, k)) * w + i];
      const inv = 1 / (2 * R + 1);
      for (let j = 0; j < h; j++) {
        a[j * w + i] = acc * inv;
        acc -= b[Math.min(h - 1, Math.max(0, j - R)) * w + i];
        acc += b[Math.min(h - 1, Math.max(0, j + R + 1)) * w + i];
      }
    }
  }
  // The raw box average saturates slowly; a smoothstep puts a proper 0 and 1 at the ends so
  // the open ocean is fully "sea" and the floodplain is fully "flood".
  for (let i = 0; i < a.length; i++) {
    const t = Math.min(1, Math.max(0, (a[i] - 0.12) / 0.66));
    a[i] = t * t * (3 - 2 * t);
  }
  return { a, w, h };
}


/**
 * @param {THREE.WebGLRenderer} renderer
 * @param {(frac:number, label:string)=>void} onProgress
 */
// Bump this whenever anything in regions/ changes. Python's http.server sends no
// Cache-Control, so browsers apply heuristic freshness and can serve a stale copy for
// hours without ever asking the server — invisible in the access log and very confusing.
const ASSET_VERSION = '5';

/**
 * Load one region (its manifest comes from js/regions/registry.js).
 *   event   overview/ holds terrain, need, wsurf and the imagery drape
 *   series  overview/ holds terrain only; need / wsurf / imagery come from the default date
 *           (js/series/date-layer.js), and later dates are swapped in place
 */
/** Overview file names from the manifest (lossless WebP), PNG for manifests that predate them. */
function overviewFiles(region) {
  return { terrain: 'terrain.png', need: 'need.png', wsurf: 'wsurf.png', ...(region.overview.files || {}) };
}

/**
 * The files loadDataset() reads for a region, for downloading ahead of time (core/assets.js) WITHOUT
 * decoding: decoding is the main-thread cost and is left until the camera has arrived.
 */
export function datasetUrls(region, renderer) {
  const base = new URL(region.overview.base, region.baseUrl).href;
  const v = region.assetQuery || '?v=' + ASSET_VERSION;
  const f = overviewFiles(region);
  const urls = [base + f.terrain + v];
  if (region.kind === 'series') {
    const d = dateBaseUrl(region, region.series.default), f = region.series.files;
    const q = region.assetQuery || '';
    urls.push(d + f.wsurf + q, d + f.resid + q, dateImageryUrl(region, region.series.default));
  } else {
    const maxTex = renderer.capabilities.maxTextureSize;
    const small = maxTex < 4096 || Math.min(screen.width, screen.height) <= 820;
    urls.push(base + f.need + v, base + f.wsurf + v, base + (small ? 'imagery_2048.jpg' : 'imagery.jpg') + v);
  }
  return urls;
}

export async function loadDataset(renderer, onProgress = () => {}, region) {
  const base = new URL(region.overview.base, region.baseUrl).href;
  const series = region.kind === 'series';
  const v = region.assetQuery || '?v=' + ASSET_VERSION;
  const metaRes = await fetch(base + region.overview.meta + v, { cache: 'no-cache' });
  if (!metaRes.ok) throw new Error(region.id + ' meta.json: HTTP ' + metaRes.status);
  const meta = await metaRes.json();
  const { nx, ny } = meta.grid;
  const ws = meta.wsurfGrid;

  // Linear filtering of 32-bit float textures needs OES_texture_float_linear. It is
  // present on essentially every WebGL2 device, but fall back to NEAREST rather than
  // rendering nothing if it is missing.
  const canFilterFloat = renderer.extensions.has('OES_texture_float_linear');
  const F = canFilterFloat ? THREE.LinearFilter : THREE.NearestFilter;

  const files = overviewFiles(region);
  const terrPx = await loadPacked(base + files.terrain + v, nx, ny);
  onProgress(0.42, 'terrain elevation');
  const terrain = unpackU16(terrPx, meta.elev.min, meta.elev.max);
  const flags = unpackChannel(terrPx, 2);       // blue channel of terrain.png
  let need, wsurf, firstDate = null;
  if (series) {
    firstDate = await decodeSeriesDate(region, meta, terrain, region.series.default);
    need = firstDate.need;
    wsurf = firstDate.wsurf;
    onProgress(0.72, 'water on ' + region.series.default);
  } else {
    const needPx = await loadPacked(base + files.need + v, nx, ny);
    onProgress(0.70, 'connectivity fill level');
    const wsPx = await loadPacked(base + files.wsurf + v, ws.nx, ws.ny);
    onProgress(0.72, 'water surface');
    // 65535 is the "never floodable" sentinel. Decode it to +9 m, not +999: this array also
    // becomes a LinearFilter texture, and bilinear interpolation between a wet cell (need ≈ 0)
    // and a 999 neighbour produces hundreds of metres halfway across the cell — a one-cell dry
    // seam wherever the floodable region meets excluded terrain. +9 is past the slider's +5
    // ceiling, so the semantics are identical while the interpolant stays bounded.
    need = unpackU16(needPx, meta.need.min, meta.need.max, 9.0);
    wsurf = unpackU16(wsPx, meta.elev.min, meta.elev.max);
  }

  // Basemap: 4096 needs ~64 MB of VRAM; drop to 2048 on small/weak devices.
  const maxTex = renderer.capabilities.maxTextureSize;
  const small = maxTex < 4096 || Math.min(screen.width, screen.height) <= 820;

  // Try each candidate in turn and keep the first that decodes. JPEG leads because a
  // content blocker on one Windows machine answered every request for the .webp with
  // HTTP 204 (its signature for "blocked") while serving .png and .jpg untouched — and
  // whichever filter rule that was, guessing at it is less useful than simply carrying an
  // alternative. The imagery is a nicety in any case; if none of them load we fall through
  // to a plain terrain colour rather than failing the whole viewer.
  const candidates = series
    ? [dateImageryUrl(region, region.series.default)]
    : (small ? ['imagery_2048.jpg', 'basemap_2048.webp'] : ['imagery.jpg', 'basemap.webp']).map((n) => base + n + v);
  let tBasemap = null, bmUsed = null;
  for (const url of candidates) {
    try {
      tBasemap = await loadColorTexture(url, renderer);
      bmUsed = url.split('/').pop();
      break;
    } catch (e) {
      console.warn('[flood-viewer] imagery candidate ' + url + ' failed (' + e.message + ')');
    }
  }
  if (tBasemap) {
    onProgress(1.0, 'basemap imagery');
  } else {
    console.warn('[flood-viewer] no basemap could be loaded (' + candidates.join(', ') +
      '). Falling back to a plain terrain colour. HTTP 204 on these requests means a ' +
      'browser extension is blocking them — check in an incognito window.');
    onProgress(1.0, 'basemap unavailable — using plain terrain');
  }

  const dataset = {
    region,
    meta,
    grid: { nx, ny, EW: meta.extent.width, EH: meta.extent.height },
    arrays: { terrain, need, wsurf, flags },
    textures: {
      tTerrain: makeDataTexture(terrain, nx, ny, F),
      tNeed: makeDataTexture(need, nx, ny, F),
      tWsurf: makeDataTexture(wsurf, ws.nx, ws.ny, F),
      tFlags: makeDataTexture(flags, nx, ny, THREE.NearestFilter),
      tSea: (() => { const f = buildSeaField(flags, nx, ny);
                     return makeDataTexture(f.a, f.w, f.h, THREE.LinearFilter); })(),
      tBasemap,
    },
    basemapMissing: !tBasemap,
    basemapUsed: bmUsed,
    date: null,
  };
  if (firstDate) applySeriesDate(dataset, firstDate);   // wet bit + per-date stats
  return dataset;
}

/* ---------------------------------------------------------------- sampling helpers */

/** Bilinear sample of a cell-centred raster at world (x, z). Returns NaN outside. */
export function sampleRaster(arr, nx, ny, EW, EH, x, z) {
  const fx = ((x + EW / 2) / EW) * nx - 0.5;
  const fz = ((z + EH / 2) / EH) * ny - 0.5;
  const x0 = Math.floor(fx), z0 = Math.floor(fz);
  if (x0 < 0 || z0 < 0 || x0 + 1 >= nx || z0 + 1 >= ny) return NaN;
  const tx = fx - x0, tz = fz - z0;
  const i00 = z0 * nx + x0;
  const a = arr[i00] * (1 - tx) + arr[i00 + 1] * tx;
  const b = arr[i00 + nx] * (1 - tx) + arr[i00 + nx + 1] * tx;
  return a * (1 - tz) + b * tz;
}

/** Nearest sample — for the flag bitfield, which must never be interpolated. */
export function sampleNearest(arr, nx, ny, EW, EH, x, z) {
  const ix = Math.round(((x + EW / 2) / EW) * nx - 0.5);
  const iz = Math.round(((z + EH / 2) / EH) * ny - 0.5);
  if (ix < 0 || iz < 0 || ix >= nx || iz >= ny) return 0;
  return arr[iz * nx + ix];
}

/** World (x, z) in local metres → WGS84 lon/lat, via the scene's Web Mercator origin. */
export function worldToLonLat(meta, x, z) {
  const mx = meta.extent.cx + x;
  const my = meta.extent.cy - z;                // world +Z is SOUTH
  const lon = (mx / R_EARTH) * (180 / Math.PI);
  const lat = (2 * Math.atan(Math.exp(my / R_EARTH)) - Math.PI / 2) * (180 / Math.PI);
  return { lon, lat };
}

/**
 * Inundated area and water volume for a given water-level offset.
 * Areas are corrected for Web Mercator distortion: at latitude φ a projected square
 * metre is only cos²φ real square metres (φ ≈ −31.08° here → factor 0.7335).
 */
export function buildStatsIndex(arrays, meta) {
  // At the estimate itself (offset 0) the published numbers are the answer; the index over all
  // cells (~100 ms) is built only when the water level is moved, or ahead of time with warm().
  let index = null;
  const query = (offset) => {
    if (Math.abs(offset) >= 0.0005) return (index = index || buildLevelIndex(arrays, meta))(offset);
    const areaKm2 = meta.stats.observedAreaKm2, volumeMm3 = meta.stats.observedVolumeMm3;
    return { areaKm2, volumeMm3, maxDepth: meta.depthMaxObserved, meanDepth: areaKm2 > 0 ? volumeMm3 / areaKm2 : 0, offset: 0 };
  };
  query.warm = () => { index = index || buildLevelIndex(arrays, meta); };
  return query;
}

function buildLevelIndex(arrays, meta) {
  const { need, terrain, wsurf, flags } = arrays;
  const { nx, ny } = meta.grid;
  const ws = meta.wsurfGrid;
  const cellA = meta.stats.cellX * meta.stats.cellY * meta.stats.mercatorAreaFactor;

  const LO = -8.0, HI = 8.0, BIN = 0.001;
  const N = Math.round((HI - LO) / BIN) + 1;
  const cnt = new Float64Array(N);        // cells whose need falls in this bin
  const sumWT = new Float64Array(N);      // Σ (W − ground) for those cells
  const minTW = new Float64Array(N).fill(Infinity);   // min (ground − W)

  for (let iz = 0; iz < ny; iz++) {
    const wz = Math.min(ws.ny - 1, (iz * ws.ny / ny) | 0) * ws.nx;
    for (let ix = 0; ix < nx; ix++) {
      const i = iz * nx + ix;
      const f = flags[i];
      if (f & 4 || f & 2) continue;                    // outside footprint, or permanent sea
      const nd = need[i];
      if (nd > HI) continue;                           // never floodable
      const W = wsurf[wz + Math.min(ws.nx - 1, (ix * ws.nx / nx) | 0)];
      // Same reconstruction the shader uses. On a published-wet cell `need` holds exactly
      // −depth, so −need is the exact water column at Δ = 0; elsewhere use the coarse
      // surface, floored by the same bound so the column can never go negative.
      const wt = (f & 1) ? -nd : Math.max(W - terrain[i], -nd);
      let b = Math.floor((nd - LO) / BIN);
      if (b < 0) b = 0; else if (b >= N) b = N - 1;
      cnt[b] += 1;
      sumWT[b] += wt;
      if (-wt < minTW[b]) minTW[b] = -wt;
    }
  }
  // running totals, so a query is three array reads
  for (let b = 1; b < N; b++) {
    cnt[b] += cnt[b - 1];
    sumWT[b] += sumWT[b - 1];
    if (minTW[b - 1] < minTW[b]) minTW[b] = minTW[b - 1];
  }

  /**
   * A cell is wet ⟺ Δ ≥ need, and by construction need ≥ ground − W, so every such cell has
   * depth = W + Δ − ground ≥ 0. That makes the two integrals separable:
   *     volume = Σ depth = Δ·N(Δ) + Σ (W − ground)
   *     maxDepth = Δ − min(ground − W)
   * Both are prefix sums over `need`, so the whole 2.2 M-cell sweep collapses to a lookup.
   */
  return function query(offset) {
    let b = Math.floor((offset - LO) / BIN);
    if (b < 0) return { areaKm2: 0, volumeMm3: 0, maxDepth: 0, meanDepth: 0, offset };
    if (b >= N) b = N - 1;
    const n = cnt[b];
    const vol = n * offset + sumWT[b];
    return {
      areaKm2: n * cellA / 1e6,
      volumeMm3: vol * cellA / 1e6,
      maxDepth: n ? Math.max(0, offset - minTW[b]) : 0,
      meanDepth: n ? vol / n : 0,
      offset,
    };
  };
}

/** Exact reference implementation — kept to validate the index above. */
export function computeStats(arrays, meta, offset) {
  const { need, terrain, wsurf, flags } = arrays;
  const { nx, ny } = meta.grid;
  const ws = meta.wsurfGrid;
  const cellA = meta.stats.cellX * meta.stats.cellY * meta.stats.mercatorAreaFactor;
  const publishedBaseline = Math.abs(offset) < 0.0005;
  let wetCells = 0, volume = 0, maxDepth = 0;
  for (let iz = 0; iz < ny; iz++) {
    // wsurf is a coarse smooth raster; nearest-sample is plenty for an integral
    const wz = Math.min(ws.ny - 1, (iz * ws.ny / ny) | 0) * ws.nx;
    for (let ix = 0; ix < nx; ix++) {
      const i = iz * nx + ix;
      const f = flags[i];
      if (f & 4 || f & 2) continue;             // outside footprint, or permanent sea
      if (publishedBaseline ? !(f & 1) : offset < need[i]) continue;
      const W = wsurf[wz + Math.min(ws.nx - 1, (ix * ws.nx / nx) | 0)];
      const d = (f & 1) ? (offset - need[i]) : Math.max(W + offset - terrain[i], offset - need[i]);
      if (d <= 0) continue;
      wetCells++;
      volume += d;
      if (d > maxDepth) maxDepth = d;
    }
  }
  const areaKm2 = wetCells * cellA / 1e6;
  return {
    areaKm2,
    volumeMm3: volume * cellA / 1e6,
    maxDepth,
    meanDepth: wetCells ? volume / wetCells : 0,
    offset,
  };
}
