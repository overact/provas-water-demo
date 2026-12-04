/**
 * date-math.js — the pure part of decoding one series date (no DOM, no three.js), shared by the
 * page (date-layer.js) and the decode worker (date-worker.js) so both produce identical arrays.
 */
export const NEVER_DECODED = 9.0;   // same sentinel decode as data.js: past the slider's +5 m ceiling

/** Cell-centred bilinear, edge-clamped. MUST match water.upsample_bilinear() in the export. */
export function upsampleBilinear(c, cx, cy, nx, ny) {
  const out = new Float32Array(nx * ny);
  const x0 = new Int32Array(nx), tx = new Float64Array(nx);
  for (let i = 0; i < nx; i++) {
    const f = Math.min(cx - 1, Math.max(0, (i + 0.5) * cx / nx - 0.5));
    x0[i] = Math.min(Math.floor(f), cx - 2);
    tx[i] = f - x0[i];
  }
  for (let j = 0; j < ny; j++) {
    const f = Math.min(cy - 1, Math.max(0, (j + 0.5) * cy / ny - 0.5));
    const y0 = Math.min(Math.floor(f), cy - 2), ty = f - y0;
    const r0 = y0 * cx, r1 = r0 + cx, o = j * nx;
    for (let i = 0; i < nx; i++) {
      const a = c[r0 + x0[i]] * (1 - tx[i]) + c[r0 + x0[i] + 1] * tx[i];
      const b = c[r1 + x0[i]] * (1 - tx[i]) + c[r1 + x0[i] + 1] * tx[i];
      out[o + i] = a * (1 - ty) + b * ty;
    }
  }
  return out;
}


/** 16-bit (R high, G low) -> lo..hi, as codec.unpackU16 */
export function unpack16(px, lo, hi) {
  const n = px.length >> 2, out = new Float32Array(n), k = (hi - lo) / 65535.0;
  for (let i = 0, p = 0; i < n; i++, p += 4) out[i] = lo + ((px[p] << 8) | px[p + 1]) * k;
  return out;
}

/** need = terrain - Wup + residual (65535 = never); <= 0 on wet cells (blue bit 1), >= 0.001 on dry. */
export function rebuildNeed(terrain, Wup, rPx, needMin, needMax) {
  const n = terrain.length, lo = needMin, k = (needMax - needMin) / 65535.0;
  const need = new Float32Array(n), wet = new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const v = (rPx[p] << 8) | rPx[p + 1];
    if (v === 65535) { need[i] = NEVER_DECODED; continue; }
    const nd = terrain[i] - Wup[i] + (lo + v * k);
    if (rPx[p + 2] & 1) { wet[i] = 1; need[i] = Math.min(nd, 0); }
    else need[i] = Math.max(nd, 0.001);
  }
  return { need, wet };
}
