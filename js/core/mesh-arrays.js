/**
 * mesh-arrays.js — the terrain and water mesh builders as PURE typed-array functions (no three.js),
 * so the same code runs on the page and in js/core/mesh-worker.js (full-resolution meshes are built
 * off the main thread after a region appears; see main.js refineRegionMesh).
 */
const FLAG_OUT = 4;

/** -> { pos, uv, nrm, idx } for the cell-centred terrain heightfield (see terrain.js for the notes). */
export function terrainArrays(terrain, flags, grid, stride = 1) {
  const { nx, ny, EW, EH } = grid;
  const w = Math.floor((nx - 1) / stride) + 1;
  const h = Math.floor((ny - 1) / stride) + 1;

  const pos = new Float32Array(w * h * 3);
  const uv = new Float32Array(w * h * 2);
  const valid = new Uint8Array(w * h);

  for (let j = 0; j < h; j++) {
    const sz = Math.min(ny - 1, j * stride);
    for (let i = 0; i < w; i++) {
      const sx = Math.min(nx - 1, i * stride);
      const si = sz * nx + sx;
      const k = j * w + i;
      // Cell centres: u = (ix + 0.5)/nx, and x = (u - 0.5) * EW.
      const u = (sx + 0.5) / nx;
      const v = (sz + 0.5) / ny;
      const y = terrain[si];
      pos[k * 3] = (u - 0.5) * EW;
      pos[k * 3 + 1] = y;
      pos[k * 3 + 2] = (v - 0.5) * EH;
      uv[k * 2] = u;
      uv[k * 2 + 1] = v;
      valid[k] = (flags[si] & FLAG_OUT) ? 0 : 1;
    }
  }

  // ---- normals, straight off the heightfield -------------------------------------
  //
  // NOT computeVertexNormals(). That walks the index buffer, accumulates a face normal
  // into three vertices per triangle and normalises at the end — it is general enough for
  // any mesh, and at stride 1 (4.3 M triangles) it measured 1509-1861 ms of blocked main
  // thread, i.e. 95 % of this whole function. On a phone CPU that is 3-7 seconds of frozen
  // page before the first frame, which is the single reason high quality was unusable there.
  //
  // This surface is a regular heightfield, so the normal is analytic: for y = f(x, z),
  // N is proportional to (-dy/dx, 1, -dy/dz). One central difference per vertex, no index
  // walk, no accumulation pass. It is also SMOOTHER than the face-averaged result, because
  // it is the true surface gradient rather than a mean of two arbitrary triangulations.
  //
  // Computed in object space, on the unexaggerated elevation: main.js scales the group by
  // (1, vertExag, 1) and three applies the inverse-transpose normal matrix, so the shading
  // follows the exaggeration on its own. Doing it here as well would double-count.
  const nrm = new Float32Array(w * h * 3);
  const dx = (stride * EW) / nx;          // world metres between adjacent samples
  const dz = (stride * EH) / ny;
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const k = j * w + i;
      // Never difference across a hole or the border: fall back to a one-sided difference
      // and shorten the span to match, otherwise the gradient is halved at every edge and
      // the footprint boundary picks up a bevel that is not in the DEM.
      let xl = i > 0 ? k - 1 : k;
      let xr = i < w - 1 ? k + 1 : k;
      if (!valid[xl]) xl = k;
      if (!valid[xr]) xr = k;
      const spanX = ((xl !== k ? 1 : 0) + (xr !== k ? 1 : 0)) * dx;
      const dydx = spanX > 0 ? (pos[xr * 3 + 1] - pos[xl * 3 + 1]) / spanX : 0;

      let zu = j > 0 ? k - w : k;
      let zd = j < h - 1 ? k + w : k;
      if (!valid[zu]) zu = k;
      if (!valid[zd]) zd = k;
      const spanZ = ((zu !== k ? 1 : 0) + (zd !== k ? 1 : 0)) * dz;
      const dydz = spanZ > 0 ? (pos[zd * 3 + 1] - pos[zu * 3 + 1]) / spanZ : 0;

      const inv = 1 / Math.hypot(dydx, 1, dydz);
      nrm[k * 3] = -dydx * inv;
      nrm[k * 3 + 1] = inv;
      nrm[k * 3 + 2] = -dydz * inv;
    }
  }

  // ---- top surface index buffer -------------------------------------------------
  // Counted first, then filled straight into a Uint32Array. The previous version pushed
  // into a plain `[]`, which for 4.3 M triangles is a 26 M-element JS array held live
  // alongside the typed copy three makes from it — tens of MB of peak heap on a device
  // that has just allocated 116 MB of geometry. Two cheap passes over the quad grid cost
  // far less than that peak.
  const quadOk = new Uint8Array((w - 1) * (h - 1));
  let quadCount = 0;
  for (let j = 0; j < h - 1; j++) {
    for (let i = 0; i < w - 1; i++) {
      const a = j * w + i, b = a + 1, c = a + w, d = c + 1;
      if (!(valid[a] && valid[b] && valid[c] && valid[d])) continue;
      quadOk[j * (w - 1) + i] = 1;
      quadCount++;
    }
  }
  const idx = new Uint32Array(quadCount * 6);
  let ip = 0;
  for (let j = 0; j < h - 1; j++) {
    for (let i = 0; i < w - 1; i++) {
      if (!quadOk[j * (w - 1) + i]) continue;
      const a = j * w + i, b = a + 1, c = a + w, d = c + 1;
      // Winding: +X east, +Z south, +Y up → this order faces up.
      idx[ip++] = a; idx[ip++] = c; idx[ip++] = b;
      idx[ip++] = b; idx[ip++] = c; idx[ip++] = d;
    }
  }

  return { pos, uv, nrm, idx };
}

/** -> { positions, uvs, index, gx, gy } for the flat water grid (water.js moves it in the shader). */
export function waterArrays(nx = 768, ny = 713, EW, EH) {
  const gx = Math.max(2, Math.floor(nx) | 0);
  const gy = Math.max(2, Math.floor(ny) | 0);
  const count = gx * gy;

  const positions = new Float32Array(count * 3);
  const uvs = new Float32Array(count * 2);

  for (let j = 0; j < gy; j++) {
    const v = j / (gy - 1);
    const z = (v - 0.5) * EH;           // v = 0 -> z = -EH/2 (north)
    for (let i = 0; i < gx; i++) {
      const u = i / (gx - 1);
      const x = (u - 0.5) * EW;         // u = 0 -> x = -EW/2 (west)
      const k = j * gx + i;
      positions[k * 3] = x;
      positions[k * 3 + 1] = 0.0;
      positions[k * 3 + 2] = z;
      uvs[k * 2] = u;
      uvs[k * 2 + 1] = v;
    }
  }

  // 768*713 vertices > 65535, so 32-bit indices (always available on WebGL2).
  const quads = (gx - 1) * (gy - 1);
  const index = new Uint32Array(quads * 6);
  let p = 0;
  for (let j = 0; j < gy - 1; j++) {
    for (let i = 0; i < gx - 1; i++) {
      const a = j * gx + i;
      const b = a + 1;
      const c = a + gx;
      const d = c + 1;
      // (a, c, b) winds counter-clockwise seen from +Y, i.e. the front face points up.
      index[p++] = a; index[p++] = c; index[p++] = b;
      index[p++] = b; index[p++] = c; index[p++] = d;
    }
  }

  return { positions, uvs, index, gx, gy };
}
