/**
 * detail-tiles.js — native-resolution (~5.5 m) terrain + water tiles for an event region, streamed
 * in near the camera on top of the 25 m overview.
 *
 * Data (manifest.detail, written by the ProVaS export, webexport/detail.py): the overview grid
 * refined by `factor`, cut into `tile` x `tile` cells; each tile PNG carries a one-sample apron
 * ((tile+2)^2 samples, global fine index tx*tile-1 ...), so neighbouring tiles share their edge
 * samples and meet without cracks.
 *   <tx>_<ty>.t.<ext> terrain (16-bit over meta.elev) + flags (1 wet, 2 sea, 4 outside) in blue
 *   <tx>_<ty>.r.<ext> need - (terrain - Wup), 65535 = never; Wup = the overview's coarse water
 *                    surface upsampled (cell-centred, edge-clamped) to the fine grid, as in the export
 *
 * Rendering: a tile is a terrain mesh (layer 0, inside the exaggerated terrain group, same drape)
 * plus a water mesh (water layer) whose material shares the overview's uniforms. While a tile is
 * shown, its cells are set in a mask texture that makes the overview terrain and water discard
 * those fragments, so the two resolutions never draw over each other.
 */
import * as THREE from 'three';
import { loadPacked, unpackU16, makeDataTexture } from '../core/codec.js';
import { buildTerrainGeometry } from '../terrain.js';
import { createWaterGeometry, createWaterTileMaterial } from '../water.js';

const NEVER_DECODED = 9.0;          // same sentinel decode as the overview (past the +5 m slider top)

/**
 * @param {object} o
 * @param {object} o.manifest       region manifest (needs .detail and .baseUrl)
 * @param {object} o.dataset        overview dataset: meta, grid, arrays.wsurf
 * @param {THREE.Group} o.terrainGroup   exaggerated terrain group (tiles' ground goes in here)
 * @param {THREE.Scene} o.scene     water tiles go here (their shader applies the exaggeration)
 * @param {() => THREE.Material} o.terrainMaterial   makes a ground material for a tile
 * @param {THREE.ShaderMaterial} o.waterMaterial     overview water material (uniforms shared)
 * @param {number} o.waterLayer
 * @param {object} o.mask   { tDetailMask: {value}, uUseDetailMask: {value} } uniform objects shared
 *                          by the overview terrain and water materials; filled in here
 * @param {object} [o.opts]  { showKm: 7, hideKm: 9, maxTiles: 28, concurrency: 4 }
 */
export function createDetailTiles(o) {
  const D = o.manifest.detail;
  const { meta, grid } = o.dataset;
  const T = D.tile, S = T + 2, F = D.factor;
  const NX = D.grid.nx, NY = D.grid.ny;
  const cellX = grid.EW / NX, cellZ = grid.EH / NY;
  // budget: 5 m detail only matters close up; tiles off screen are neither loaded nor drawn
  const opts = { showKm: 5.5, hideKm: 7, maxTiles: 20, concurrency: 4, ...(o.opts || {}) };
  const frustum = new THREE.Frustum(), pv = new THREE.Matrix4(), box = new THREE.Box3();
  const halfX = (S / 2) * cellX, halfZ = (S / 2) * cellZ;
  const base = new URL(D.base, o.manifest.baseUrl).href;
  const ext = D.ext || 'png';
  const q = o.manifest.assetQuery || '';          // export build id (cache-busting)                     // lossless WebP or PNG, read the same way (canvas)
  const ws = meta.wsurfGrid, wsurf = o.dataset.arrays.wsurf;

  // ---- overview mask (1 where a shown tile draws the ground itself) --------------------------
  const onx = grid.nx, ony = grid.ny;
  const maskData = new Uint8Array(onx * ony);
  const maskTex = new THREE.DataTexture(maskData, onx, ony, THREE.RedFormat, THREE.UnsignedByteType);
  maskTex.magFilter = maskTex.minFilter = THREE.NearestFilter;
  maskTex.generateMipmaps = false;
  maskTex.needsUpdate = true;
  o.mask.tDetailMask.value = maskTex;
  o.mask.uUseDetailMask.value = 1;
  let group = o.terrainGroup;
  const ovPerTile = T / F;                         // overview cells per tile side
  function setMask(tx, ty, v) {
    const x0 = tx * ovPerTile, y0 = ty * ovPerTile;
    for (let y = y0; y < Math.min(ony, y0 + ovPerTile); y++) maskData.fill(v, y * onx + x0, y * onx + Math.min(onx, x0 + ovPerTile));
    maskTex.needsUpdate = true;
  }

  // ---- tile catalogue ----------------------------------------------------------------------------
  const tiles = new Map();          // name -> { tx, ty, cx, cz, state: 'idle'|'loading'|'ready'|'failed', obj, shown, used }
  for (const name of D.tiles) {
    const [tx, ty] = name.split('_').map(Number);
    const fx0 = tx * T - 1, fy0 = ty * T - 1;     // global fine index of the tile's first (apron) sample
    // world centre of the sample block (cell centres fx0 .. fx0+S-1)
    const cx = ((fx0 + S / 2) / NX - 0.5) * grid.EW, cz = ((fy0 + S / 2) / NY - 0.5) * grid.EH;
    tiles.set(name, { name, tx, ty, fx0, fy0, cx, cz, state: 'idle', obj: null, shown: false, used: 0 });
  }

  // ---- decoding ----------------------------------------------------------------------------------
  function wupAt(fx, fy) {          // overview coarse surface at a fine cell (matches upsample_bilinear)
    const gx = Math.min(NX - 1, Math.max(0, fx)), gy = Math.min(NY - 1, Math.max(0, fy));
    const ux = Math.min(ws.nx - 1, Math.max(0, (gx + 0.5) * ws.nx / NX - 0.5));
    const uy = Math.min(ws.ny - 1, Math.max(0, (gy + 0.5) * ws.ny / NY - 0.5));
    const x0 = Math.min(Math.floor(ux), ws.nx - 2), y0 = Math.min(Math.floor(uy), ws.ny - 2);
    const tx = ux - x0, ty = uy - y0, r0 = y0 * ws.nx, r1 = r0 + ws.nx;
    const a = wsurf[r0 + x0] * (1 - tx) + wsurf[r0 + x0 + 1] * tx;
    const b = wsurf[r1 + x0] * (1 - tx) + wsurf[r1 + x0 + 1] * tx;
    return a * (1 - ty) + b * ty;
  }

  async function load(t) {
    t.state = 'loading';
    try {
      const [tPx, rPx] = await Promise.all([
        loadPacked(`${base}${t.name}.t.${ext}${q}`, S, S),
        loadPacked(`${base}${t.name}.r.${ext}${q}`, S, S),
      ]);
      const terrain = unpackU16(tPx, meta.elev.min, meta.elev.max);
      const flags = new Float32Array(S * S), need = new Float32Array(S * S);
      const lo = meta.need.min, k = (meta.need.max - meta.need.min) / 65535.0;
      for (let j = 0, i = 0; j < S; j++) {
        for (let c = 0; c < S; c++, i++) {
          const p = i * 4, fl = tPx[p + 2];
          flags[i] = fl;
          const v = (rPx[p] << 8) | rPx[p + 1];
          if (v === 65535) { need[i] = NEVER_DECODED; continue; }
          const nd = terrain[i] - wupAt(t.fx0 + c, t.fy0 + j) + (lo + v * k);
          need[i] = (fl & 1) ? Math.min(nd, 0) : Math.max(nd, 0.001);
        }
      }
      t.obj = build(t, terrain, flags, need);
      t.state = 'ready';
    } catch (err) {
      console.warn('[detail-tiles]', t.name, err && err.message);
      t.state = 'failed';
    }
  }

  function build(t, terrain, flags, need) {
    // ground: cell-centred heightfield over the whole sample block (apron included, so tiles overlap
    // by one identical sample strip and the overview mask edge is always covered)
    const { geo } = buildTerrainGeometry(terrain, flags, { nx: S, ny: S, EW: S * cellX, EH: S * cellZ }, 1);
    // map the drape in OVERVIEW uv: u_global = (fx0 + i + 0.5) / NX
    const uv = geo.attributes.uv;
    for (let i = 0; i < uv.count; i++) {
      uv.setXY(i, (uv.getX(i) * S + t.fx0) / NX, (uv.getY(i) * S + t.fy0) / NY);
    }
    const ground = new THREE.Mesh(geo, o.terrainMaterial());
    ground.position.set(t.cx, 0, t.cz);
    ground.layers.set(0);

    const F32 = THREE.LinearFilter;
    const tex = {
      tTerrain: makeDataTexture(terrain, S, S, F32),
      tNeed: makeDataTexture(need, S, S, F32),
      tFlags: makeDataTexture(flags, S, S, THREE.NearestFilter),
    };
    // water: a plane over the sample centres 0 .. S-1; its uv 0..1 -> texel centres of the tile,
    // and -> the matching overview uv for the coarse surface / coastal blend / hover mask
    const n = S - 1;
    const waterGeo = createWaterGeometry(65, 65, n * cellX, n * cellZ);
    const water = new THREE.Mesh(waterGeo, createWaterTileMaterial(o.waterMaterial, {
      ...tex,
      localUV: new THREE.Vector4(n / S, n / S, 0.5 / S, 0.5 / S),
      globalUV: new THREE.Vector4(n / NX, n / NY, (t.fx0 + 0.5) / NX, (t.fy0 + 0.5) / NY),
    }));
    water.position.set(t.cx, 0, t.cz);
    water.layers.set(o.waterLayer);
    water.frustumCulled = true;                  // its geometry carries a generous vertical bound
    water.renderOrder = 10;
    return { ground, water, tex };
  }

  function show(t, on) {
    if (!t.obj || t.shown === on) return;
    t.shown = on;
    if (on) { group.add(t.obj.ground); o.scene.add(t.obj.water); }
    else { t.obj.ground.removeFromParent(); o.scene.remove(t.obj.water); }
    setMask(t.tx, t.ty, on ? 1 : 0);
  }

  function dispose(t) {
    show(t, false);
    if (t.obj) {
      t.obj.ground.geometry.dispose(); t.obj.ground.material.dispose();
      t.obj.water.geometry.dispose(); t.obj.water.material.dispose();
      for (const x of Object.values(t.obj.tex)) x.dispose();
    }
    t.obj = null; t.state = 'idle';
  }

  // ---- scheduling (cheap; call every frame, it throttles itself) ---------------------------------
  let last = 0, enabled = true, inflight = 0;
  const camLocal = new THREE.Vector3();
  function update(camera, now = performance.now()) {
    if (now - last < 200) return;
    last = now;
    camLocal.copy(camera.position);
    camera.updateMatrixWorld();
    pv.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(pv);
    const yTop = (meta.elev.max + 10) * 40;       // generous: covers any exaggeration in use
    const want = [];
    for (const t of tiles.values()) {
      // ground distance in km, with the camera height counting fully (a tile below a high camera
      // is far away); vertical exaggeration is ignored here on purpose (heights are ~0-300 m)
      const d = Math.hypot(camLocal.x - t.cx, camLocal.y, camLocal.z - t.cz) / 1000;
      t.dist = d;
      box.min.set(t.cx - halfX, meta.elev.min * 40 - 100, t.cz - halfZ);
      box.max.set(t.cx + halfX, yTop, t.cz + halfZ);
      const inView = frustum.intersectsBox(box);
      if (enabled && inView && d < opts.showKm) want.push(t);
      else if (t.shown && (!enabled || !inView || d > opts.hideKm)) show(t, false);
    }
    want.sort((a, b) => a.dist - b.dist);
    for (const t of want.slice(0, opts.maxTiles)) {
      t.used = now;
      if (t.state === 'ready') show(t, true);
      else if (t.state === 'idle' && inflight < opts.concurrency) {
        inflight++;
        load(t).then(() => { inflight--; if (t.state === 'ready' && enabled && t.dist < opts.hideKm) show(t, true); });
      }
    }
    for (const t of want.slice(opts.maxTiles)) if (t.shown) show(t, false);
    // keep GPU memory bounded: drop the least recently wanted hidden tiles past 2x the budget
    const ready = [...tiles.values()].filter((t) => t.state === 'ready' && !t.shown).sort((a, b) => a.used - b.used);
    for (const t of ready.slice(0, Math.max(0, ready.length - opts.maxTiles))) dispose(t);
  }

  return {
    update,
    /** The overview was rebuilt (quality change): move shown tiles' ground into the new group. */
    setTerrainGroup(g) {
      group = g;
      for (const t of tiles.values()) if (t.shown) group.add(t.obj.ground);
    },
    setEnabled(v) { if (enabled !== !!v) { enabled = !!v; last = 0; } },
    get stats() {
      let shown = 0, ready = 0;
      for (const t of tiles.values()) { if (t.shown) shown++; if (t.state === 'ready') ready++; }
      return { tiles: tiles.size, ready, shown, inflight, resolutionMetres: D.resolutionMetres };
    },
    dispose() {
      for (const t of tiles.values()) dispose(t);
      o.mask.uUseDetailMask.value = 0; o.mask.tDetailMask.value = null; maskTex.dispose();
    },
  };
}
