/**
 * terrain.js — ground mesh for the Kempsey 3D flood viewer.
 *
 * The DEM is a 1536 x 1426 grid (25.5 m) over a 39.2 x 36.4 km extent. The mesh is built
 * on the CPU rather than with a displacementMap because three.js cannot recompute normals
 * from GPU displacement (`displacementmap_vertex` writes position only), and because we
 * want raycasting to hit the real surface for click-to-query.
 *
 * Cells outside the DEM footprint (flag bit 4) are dropped from the index buffer. No wall is
 * generated along that irregular NoData boundary: scaling such a wall with the terrain turns
 * small footprint gaps into kilometre-high spikes at large vertical exaggerations.
 */

import * as THREE from 'three';
import { terrainArrays } from './core/mesh-arrays.js';

const FLAG_SEA = 2;
const FLAG_OUT = 4;

/**
 * @param {Float32Array} terrain  elevation, metres, nx*ny row-major, row 0 = north
 * @param {Float32Array} flags    bitfield raster, same layout
 * @param {{nx,ny,EW,EH}} grid
 * @param {number} stride         decimation (1 = full resolution, 2 = half, …)
 */
export function buildTerrainGeometry(terrain, flags, grid, stride = 1) {
  return terrainGeometryFromArrays(terrainArrays(terrain, flags, grid, stride));
}

/** BufferGeometry from terrainArrays() output (built here or in the mesh worker). */
export function terrainGeometryFromArrays({ pos, uv, nrm, idx }) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  geo.computeBoundingSphere();
  geo.computeBoundingBox();

  return { geo, triangles: idx.length / 3 };
}

/**
 * Terrain material: the aerial basemap, lit by the sun + sky environment.
 * A subtle slope-driven darkening is folded in so relief still reads where the aerial
 * imagery is flat and bright (sandbars, the coastal strip).
 */
/**
 * @param {THREE.Texture|null} tBasemap  the imagery drape
 * @param {object} [detail]  overview only: { tDetailMask: {value}, uUseDetailMask: {value} } shared uniform
 *                           objects; where the mask is 1 a native-resolution tile draws the ground instead
 */
/**
 * Shared drape controls (one object per page, so every terrain material follows the UI):
 *   uDrapeOpacity  1 = imagery as is, 0 = neutral ground only (relief still shaded by the light)
 *   uDrapeSat      1 = imagery colour as is, 0 = grey
 * Fading the imagery toward a pale neutral keeps the scene readable while the water colour
 * (the estimate) stays the most saturated thing on screen.
 */
export const drapeUniforms = {
  uDrapeOpacity: { value: 1 },
  uDrapeSat: { value: 1 },
  uDrapeBase: { value: new THREE.Color(0.80, 0.78, 0.74).convertSRGBToLinear() },
};

/**
 * Edge taper (shared by every terrain and water material): within `feather` of the footprint edge the
 * displayed height eases to the map's datum, so a region rises out of the world map instead of
 * floating above it. tEdge holds the factor (0 at the edge .. 1 inside) on the overview grid,
 * sampled at overview uv; heights only, so depths and the slider are unaffected.
 */
export const edgeUniforms = {
  tEdge: { value: null },
  uEdgeDatum: { value: 0 },
  uEdgeOn: { value: 0 },
};

/** Taper factor per overview cell: smoothstep of the chamfer distance (cells) to the footprint edge. */
export function computeEdgeFactor(flags, nx, ny, featherCells) {
  const INF = 1e9, d = new Float32Array(nx * ny);
  for (let i = 0; i < d.length; i++) d[i] = (flags[i] & FLAG_OUT) ? 0 : INF;
  const D1 = 1, D2 = Math.SQRT2;
  const at = (x, y) => (x < 0 || y < 0 || x >= nx || y >= ny) ? 0 : d[y * nx + x];   // beyond the grid = edge
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const i = y * nx + x;
    if (d[i] === 0) continue;
    d[i] = Math.min(d[i], at(x - 1, y) + D1, at(x, y - 1) + D1, at(x - 1, y - 1) + D2, at(x + 1, y - 1) + D2);
  }
  for (let y = ny - 1; y >= 0; y--) for (let x = nx - 1; x >= 0; x--) {
    const i = y * nx + x;
    if (d[i] === 0) continue;
    d[i] = Math.min(d[i], at(x + 1, y) + D1, at(x, y + 1) + D1, at(x + 1, y + 1) + D2, at(x - 1, y + 1) + D2);
  }
  for (let i = 0; i < d.length; i++) {
    const t = Math.min(1, Math.max(0, (d[i] - 0.5) / featherCells));
    d[i] = t * t * (3 - 2 * t);
  }
  return d;
}

export function createTerrainMaterial(tBasemap, detail = null) {
  const mat = new THREE.MeshStandardMaterial({
    // A neutral olive stands in when the aerial texture is unavailable; the slope shading
    // below still gives the relief enough definition to read.
    map: tBasemap || null,
    color: tBasemap ? 0xffffff : 0x8a8f70,
    roughness: 0.94,
    metalness: 0.0,
    dithering: true,
  });
  if (detail) {
    mat.defines = { ...(mat.defines || {}), USE_DETAIL_MASK: 1 };
    mat.customProgramCacheKey = () => 'terrain-detail-mask';
  }
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uSlopeShade = { value: 0.35 };
    Object.assign(shader.uniforms, drapeUniforms, edgeUniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform sampler2D tEdge;\nuniform float uEdgeDatum;\nuniform float uEdgeOn;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
         if ( uEdgeOn > 0.5 ) transformed.y = uEdgeDatum + ( transformed.y - uEdgeDatum ) * texture2D( tEdge, uv ).r;`);
    if (detail) {
      shader.uniforms.tDetailMask = detail.tDetailMask;
      shader.uniforms.uUseDetailMask = detail.uUseDetailMask;
    }
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <map_fragment>', `#include <map_fragment>
         {
           float lum = dot( diffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) );
           vec3 drape = mix( vec3( lum ), diffuseColor.rgb, uDrapeSat );
           diffuseColor.rgb = mix( uDrapeBase, drape, uDrapeOpacity );
         }`)
      .replace('#include <common>', '#include <common>\nuniform float uSlopeShade;\n'
        + 'uniform float uDrapeOpacity;\nuniform float uDrapeSat;\nuniform vec3 uDrapeBase;\n'
        + '#ifdef USE_DETAIL_MASK\nuniform sampler2D tDetailMask;\nuniform float uUseDetailMask;\n#endif')
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
         #if defined( USE_DETAIL_MASK ) && defined( USE_MAP )
           if ( uUseDetailMask > 0.5 && texture2D( tDetailMask, vMapUv ).r > 0.5 ) discard;
         #endif`)
      .replace(
        '#include <dithering_fragment>',
        `// darken steep faces slightly: pure image-based terrain otherwise reads flat
         float slope = 1.0 - clamp( normalize( vNormal ).y, 0.0, 1.0 );
         gl_FragColor.rgb *= mix( 1.0, 1.0 - uSlopeShade, slope * slope );
         #include <dithering_fragment>`
      );
    mat.userData.shader = shader;
  };
  return mat;
}

export { FLAG_SEA, FLAG_OUT };
