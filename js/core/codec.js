/**
 * codec.js — the viewer's raster wire format (lowest layer; no region or scene knowledge).
 *
 * 16-bit samples packed R = high byte, G = low byte in PNG, decoded through the image path;
 * float arrays become single-channel float DataTextures.
 */
import * as THREE from 'three';

/**
 * Rasters are shipped as PNG and read back through the IMAGE decoder, not `fetch()`.
 *
 * Each 16-bit sample is split across two 8-bit channels — R = high byte, G = low byte — so
 * the round trip is bit-exact, and a spare channel carries the flag bitfield. This is the
 * same trick as Mapbox terrain-RGB. PNG's filters compress the smooth high byte very well,
 * so the three images together come to 4.7 MB, slightly *less* than the gzip streams they
 * replace.
 *
 * The reason for the image path rather than fetch: on at least one Windows machine every
 * `fetch()` of a multi-megabyte binary from localhost came back with an empty body and then
 * an outright "Failed to fetch", while the same-sized WebP basemap and the 1.4 MB three.js
 * bundle loaded fine — i.e. whatever was interfering (endpoint security, an extension) hooks
 * fetch/XHR and leaves `<img>` and `<script>` alone. Images are also decoded off the main
 * thread, so this is faster as well as more robust.
 *
 * `colorSpaceConversion: 'none'` is essential — without it the browser is free to colour-
 * manage the bitmap and the byte values stop being the values we wrote.
 */
export function loadImageEl(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(url + ': image failed to load or decode'));
    img.src = url;
  });
}

export async function loadPacked(url, w, h) {
  const img = await loadImageEl(url);
  if (img.naturalWidth !== w || img.naturalHeight !== h) {
    throw new Error(`${url}: decoded ${img.naturalWidth}x${img.naturalHeight}, expected ${w}x${h}`);
  }
  let src = img;
  try {
    src = await createImageBitmap(img, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  } catch (e) { /* older browsers: fall back to the element, values are still sRGB-verbatim */ }
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' });
  ctx.drawImage(src, 0, 0);
  if (src !== img && src.close) src.close();
  const px = ctx.getImageData(0, 0, w, h).data;
  if (px.length !== w * h * 4) throw new Error(`${url}: readback gave ${px.length} bytes`);
  return px;
}

/** R<<8 | G  →  Float32Array, rescaled from [0,65535] to [lo,hi]. */
export function unpackU16(px, lo, hi, sentinelOut) {
  const n = px.length >> 2;
  const out = new Float32Array(n);
  const k = (hi - lo) / 65535.0;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const v = (px[p] << 8) | px[p + 1];
    out[i] = (sentinelOut !== undefined && v === 65535) ? sentinelOut : lo + v * k;
  }
  return out;
}

/** the spare blue channel, as a Float32Array (three wants floats for a RedFormat texture) */
export function unpackChannel(px, ch) {
  const n = px.length >> 2;
  const out = new Float32Array(n);
  for (let i = 0, p = ch; i < n; i++, p += 4) out[i] = px[p];
  return out;
}


export function makeDataTexture(array, w, h, filter) {
  const t = new THREE.DataTexture(array, w, h, THREE.RedFormat, THREE.FloatType);
  t.magFilter = filter;
  t.minFilter = filter;
  t.wrapS = THREE.ClampToEdgeWrapping;
  t.wrapT = THREE.ClampToEdgeWrapping;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  return t;
}

/** Colour image (sRGB, row 0 = north) as a texture; rejects if blocked or undecodable. */
export function loadColorTexture(url, renderer) {
  return new Promise((resolve, reject) => {
    new THREE.TextureLoader().load(url, (t) => {
      t.colorSpace = THREE.SRGBColorSpace;
      t.flipY = false;
      t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
      t.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
      t.needsUpdate = true;
      resolve(t);
    }, undefined, () => reject(new Error(url + ': blocked or undecodable')));
  });
}
