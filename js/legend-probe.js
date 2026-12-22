/**
 * legend-probe.js — the colours the natural-water shader really draws for each depth.
 *
 * Renders a flat strip of water whose depth steps from 0 to rampMax with the scene's own water
 * material (same sun, sky, turbidity, tone mapping and grade) and reads it back, so the depth legend
 * always matches the water on screen. Draws in a corner of the canvas: call it right before a frame.
 */
import * as THREE from 'three';
import { createWaterTileMaterial } from './water.js';

const STEPS = 32, PX = 4;               // one flat block of PX pixels per depth step
const TILT = Math.PI / 4;               // the scene's usual viewing angle

const tex = (data, w, format, type = THREE.FloatType) => {
  const t = new THREE.DataTexture(data, w, 1, format, type);
  t.needsUpdate = true;
  return t;
};

/** @param {number[]} ground  linear RGB radiance of lit ground seen through shallow water
 *  @returns {string[]} CSS colours, shallow to deep */
export function probeWaterRamp({ renderer, waterMaterial, rampMax, ground }) {
  const need = new Float32Array(STEPS);
  for (let i = 0; i < STEPS; i++) need[i] = -(i + 0.5) / STEPS * rampMax;
  const zero = tex(new Float32Array(1), 1, THREE.RedFormat);
  const t = {
    need: tex(need, STEPS, THREE.RedFormat),
    wet: tex(new Float32Array([1]), 1, THREE.RedFormat),
    far: tex(new Float32Array([1]), 1, THREE.RedFormat),
    ground: tex(new Float32Array([...ground, 1]), 1, THREE.RGBAFormat),
  };
  const mat = createWaterTileMaterial(waterMaterial, {
    tTerrain: zero, tNeed: t.need, tFlags: t.wet,
    localUV: new THREE.Vector4(1, 1, 0, 0), globalUV: new THREE.Vector4(1, 1, 0, 0),
  });
  const D = 20000, half = 500, w = STEPS * PX, h = PX;
  const cam = new THREE.PerspectiveCamera(THREE.MathUtils.radToDeg(2 * Math.atan(half * h / w / D)), w / h, 100, 100000);
  cam.position.set(0, D * Math.cos(TILT), D * Math.sin(TILT));
  cam.lookAt(0, 0, 0);
  const own = {
    tWsurf: zero, tSea: zero, tSceneColor: t.ground, tSceneDepth: t.far, uCameraNear: cam.near, uCameraFar: cam.far,
    uWaterOffset: 0, uWaveAmp: 0, uFoam: 0, uScience: 0, uHoverStrength: 0, uEdgeOn: 0,
  };
  for (const [k, value] of Object.entries(own)) mat.uniforms[k] = { value };
  const geo = new THREE.PlaneGeometry(2 * half, 2 * half).rotateX(-Math.PI / 2);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  const scene = new THREE.Scene();
  scene.add(mesh);

  const vp = renderer.getViewport(new THREE.Vector4()), pr = renderer.getPixelRatio(), auto = renderer.autoClear;
  const px = new Uint8Array(w * h * 4), gl = renderer.getContext();
  renderer.setRenderTarget(null);
  renderer.setViewport(0, 0, w / pr, h / pr);
  renderer.autoClear = false;
  renderer.render(scene, cam);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  renderer.autoClear = auto;
  renderer.setViewport(vp);
  geo.dispose(); mat.dispose(); zero.dispose();
  for (const x of Object.values(t)) x.dispose();

  const out = [];
  for (let i = 0; i < STEPS; i++) {
    const p = (Math.floor(h / 2) * w + i * PX + 1) * 4;
    if (px[p + 3]) out.push(`rgb(${px[p]},${px[p + 1]},${px[p + 2]})`);
  }
  return out.length === STEPS ? out : null;
}
