/**
 * main.js — Kempsey 3D flood viewer.
 *
 * Render architecture: one geometry pass into an HDR render target that
 * carries a DepthTexture, a fullscreen blit of that target to the canvas, then the water
 * pass composited manually on top. The water shader samples the target's colour and depth,
 * so it gets screen-space refraction, a correct water column thickness and shoreline foam
 * for the price of a single scene render.
 */

import * as THREE from 'three';
import { MapControls } from 'three/addons/controls/MapControls.js';
import { Sky } from 'three/addons/objects/Sky.js';
import { loadDataset, sampleRaster, sampleNearest, worldToLonLat, buildStatsIndex, datasetUrls } from './data.js';
import { buildTerrainGeometry, terrainGeometryFromArrays, createTerrainMaterial, drapeUniforms, edgeUniforms,
         computeEdgeFactor, FLAG_OUT,
         FLAG_SEA as FLAG_SEA_BIT } from './terrain.js';
import { createWaterMaterial, createWaterGeometry, waterGeometryFromArrays } from './water.js';
import { loadContextLayers } from './context-layers.js';
import { createUI } from './ui.js';
import { isWetCell, queryFloodDepth } from './flood-depth.js';
import { createBasemap } from './basemap.js';
import { createMapLabels } from './map/map-labels.js';
import { createRegionPicker } from './map/region-picker.js';
import { loadRegistry, regionUrl } from './regions/registry.js';
import { decodeSeriesDateAsync, applySeriesDate, dateImageryUrl, dateBaseUrl } from './series/date-layer.js';
import { createImageryFrame } from './series/imagery-frame.js';
import { createDetailTiles } from './lod/detail-tiles.js';
import { terrainArraysAsync, waterArraysAsync } from './core/mesh-client.js';
import { createGaugePins } from './event/gauges.js';
import { createTour } from './camera/tour.js';
import { makeFloating } from './ui/floating-panel.js';
import { createTimeline } from './series/timeline.js';
import { loadColorTexture, makeDataTexture } from './core/codec.js';
import { holdAssets, releaseAssets } from './core/assets.js';
import { GRADE, GRADE_GLSL } from './core/grade.js';
import { probeWaterRamp } from './legend-probe.js';
import { createHome } from './map/home.js';
import { AUSTRALIA_BOUNDS, WORLD_BOUNDS, mercator } from './basemap-transform.js';

const WATER_LAYER = 1;

// Agent analysis excludes permanent sea and outside-footprint cells. Keep the
// presentation renderer's sea behavior separate so region ids match the host's
// deterministic flood-analysis index exactly.
function isAgentFloodCell(flag, need, offset) {
  return !(flag & 2) && isWetCell(flag, need, offset);
}
const QUALITY = {
  high:   { stride: 1, water: [896, 832], dpr: 2.0 },
  medium: { stride: 2, water: [640, 594], dpr: 1.5 },
  low:    { stride: 3, water: [448, 416], dpr: 1.0 },
};

const TIERS = ['low', 'medium', 'high'];

/**
 * Opening guess only — `autoTune()` below has the last word, from measured frames.
 *
 * Desktops start at full detail; touch devices and small machines start in the middle. The tuner then
 * steps down only where the measured frame rate asks for it.
 */
function pickInitialQuality() {
  const memory = navigator.deviceMemory || 8;
  if (memory <= 2) return 'low';
  const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  const small = Math.min(screen.width, screen.height) <= 820;
  return coarse || small || memory <= 4 || (navigator.hardwareConcurrency || 4) <= 4 ? 'medium' : 'high';
}

/**
 * Render scale, and the viewer's ONLY antialiasing.
 *
 * `antialias: true` on the renderer buys nothing here and MSAA on `sceneRT` measurably makes
 * things WORSE (shimmer 1465 -> 2581 px in the rotate test): the water pass does its own
 * depth test against `sceneRT.depthTexture`, and a resolved multisample depth is not the
 * exact per-pixel value that comparison needs. That is what the explicit `samples: 0` is
 * protecting. The water's wet test is a hard `discard` too, which no MSAA mode antialiases.
 * So supersampling is not a stylistic preference here, it is the only lever available.
 *
 * It used to be written `Math.min(window.devicePixelRatio, tierDpr)`, which silently meant
 * NO antialiasing at all on an ordinary 1x monitor — the min is 1, the scene renders at
 * native resolution, and every terrain silhouette and waterline crawls as the camera rotates.
 * Asking for the tier's ratio outright supersamples on a 1x display (2x2 = 5.3x less shimmer
 * measured) and still steps a 3x phone DOWN to 2x, which is what the cap was always for.
 *
 * The pixel budget is what keeps that honest on a big monitor: 2x on 2560x1440 would be a
 * 236 MB render target, so the ratio is clipped to fit ~9 M drawing-buffer pixels. 1080p at
 * 2x lands just inside it; 4K barely needs supersampling anyway and lands at ~1.
 */
const DRAW_BUFFER_BUDGET = 9e6;
let pixelScale = 1;                  // below 1 only when the lowest tier is still too slow

function effectivePixelRatio(tier) {
  const want = QUALITY[tier].dpr;
  const px = Math.max(1, window.innerWidth * window.innerHeight);
  return pixelScale * Math.max(1, Math.min(want, Math.sqrt(DRAW_BUFFER_BUDGET / px)));
}

/* --------------------------------------------------------------------- quality tuner */

const TUNE_WARMUP = 25;      // frames to ignore after a (re)build: shader compile, uploads
const TUNE_WINDOW = 70;      // frames per decision when the device is keeping up
const TUNE_MIN_SAMPLES = 12; // ...but never judge on fewer than this
const TUNE_DEADLINE_MS = 2500;
const TUNE_MAX_ADJUST = 3;   // then stop, so the viewer can never oscillate forever
let tuneSamples = [];
let tuneWarmup = 0;
let tuneWindowStart = 0;
let tuneAdjustments = 0;
let tuneDemoted = false;     // once we have stepped DOWN, never step back up
let tuneApplying = false;    // distinguishes our own onChange from the user's

/**
 * Measure, then move — in both directions.
 *
 * The previous version only ever stepped down, only once, and only from the tier the
 * opening guess happened to pick. That is what forced the guess to be pessimistic: a wrong
 * guess upward was permanent. Measuring both ways means the guess can start optimistic and
 * a phone that genuinely renders this at 60 fps ends up on high without anyone hard-coding
 * that it may.
 *
 * Promotion needs the median AND the 90th percentile to be fast, not just the median: a
 * device that hits vsync most frames but stutters every tenth one is exactly the device
 * that would then fail at the next tier up and have to pay two rebuilds to get back.
 */
function autoTune(dt) {
  if (tuneAdjustments >= TUNE_MAX_ADJUST) return;
  if (tuneWarmup < TUNE_WARMUP) { tuneWarmup++; tuneWindowStart = performance.now(); return; }
  tuneSamples.push(dt);
  // A frame COUNT alone is the wrong deadline: 70 frames is 1.2 s on a device that is fine
  // and 14 s on one rendering at 5 fps — i.e. the worse the device, the longer it waits to
  // be rescued. Whichever comes first, so the struggling case is the fast one.
  const enough = tuneSamples.length >= TUNE_WINDOW
    || (tuneSamples.length >= TUNE_MIN_SAMPLES
        && performance.now() - tuneWindowStart >= TUNE_DEADLINE_MS);
  if (!enough) return;

  const s = tuneSamples.slice().sort((a, b) => a - b);
  const med = s[s.length >> 1];
  const p90 = s[Math.floor(s.length * 0.9)];
  tuneSamples = [];
  tuneWarmup = 0;
  tuneWindowStart = performance.now();

  const i = TIERS.indexOf(state.quality);
  // full detail is given up below 24 fps; the coarse lowest tier is visibly worse, so only below 15
  const slow = med > (state.quality === 'high' ? 1 / 24 : 1 / 15);
  if (slow && i > 0) {
    tuneDemoted = true;
    tuneAdjustments++;
    applyTunedQuality(TIERS[i - 1]);
  } else if (slow && pixelScale === 1) {
    tuneAdjustments = TUNE_MAX_ADJUST;
    applyTunedQuality(TIERS[0], 0.75);
  } else if (!tuneDemoted && i < TIERS.length - 1 && med < 1 / 58 && p90 < 1 / 45) {
    tuneAdjustments++;
    applyTunedQuality(TIERS[i + 1]);
  } else {
    tuneAdjustments = TUNE_MAX_ADJUST;      // already where it belongs
  }
}

/**
 * A quality change resizes the render targets and swaps the meshes (built in the worker). Never during interaction (a slider drag, a camera move, a flight): the
 * tuner's decision waits until the user has been idle for TUNE_APPLY_IDLE_S (see animate()).
 */
const TUNE_APPLY_IDLE_S = 2;
let pendingTune = null;
function applyTunedQuality(tier, scale = 1) { pendingTune = { tier, scale }; }

function commitTunedQuality(tier, scale) {
  pixelScale = scale;
  tuneApplying = true;
  onChange('quality', tier);
  tuneApplying = false;
  if (ui.refresh) ui.refresh();
}

/**
 * Hover highlight costs a connected-component flood fill over a 2.19 M cell grid —
 * measured 24 ms at Δ = 0 and 56 ms at Δ = +5 on a desktop CPU, so 2-4x that on a
 * phone. A touch device has no hover to begin with (pointermove only fires mid-drag,
 * where the gesture is a camera move), so it would pay the whole bill for nothing.
 */
/** Display settings a region may set in manifest.view (record web.regions.<id>.view), with the
 *  defaults every other region gets back on a switch. */
const VIEW_DEFAULTS = { vertExag: 16, drapeOpacity: 1, drapeSaturation: 1, sunElevation: 34, sunAzimuth: 138 };

const COARSE_POINTER = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

const state = {
  waterOffset: 0,
  // Display-only height scale, doubled from 8x at the user's request.
  vertExag: 16,
  sunAzimuth: 138,
  sunElevation: 34,
  waveAmp: 1,
  turbidity: 1.5,
  foam: 1,
  science: false,
  showWater: true,
  showBuildings: true,
  showRoads: true,
  showOsmWater: false,
  showPopulation: false,
  autoRotate: false,
  showBasemap: true,
  drapeOpacity: 1,
  drapeSaturation: 1,
  hoverFx: !COARSE_POINTER,
  quality: pickInitialQuality(),
};

let renderer, scene, camera, controls, ui, dataset, contextLayers;
let basemap = null, basemapLoading = null;
let locatorCentre = null;
let localSceneVisible = true, localCanvasCleared = false, localRenderFrames = 0;
const localBounds = new THREE.Box3();
const viewFrustum = new THREE.Frustum();
const viewProjection = new THREE.Matrix4();
let sceneRT, blitScene, blitCam, blitMat;
let sky, sun = new THREE.Vector3(), sunLight, hemiLight, envCubeRT, envCubeCam, envScene;
let terrainGroup, terrainMesh, waterMesh, waterMat;
let lastT = 0, elapsed = 0, statsTimer = 0, needStats = true, statsQuery = null;
let tour = null;
let flight = null;
let uiMode = null;
// Reasons the interface is hidden ('tour': the F fly-around; 'switch': flying to / landing in another
// region, so the old region's panels never reappear during the descent). The progress line and the
// map credits stay visible. See hideUi(); the per-frame check in animate() restores it.
const uiHidden = new Set();
let tourActive = false;
let pendingSwitch = null;           // region id from the click until its scene has faded in
let mapLabels = null;
let groundDatum = null;              // m: where the local terrain meets the world map
// Native-resolution tiles (regions whose manifest has `detail`). The mask uniforms are shared by
// the overview terrain + water materials: where a tile is shown the overview discards itself.
let detailTiles = null;
let regionReady = false;            // false while a region is being swapped in (map only)
let regionToken = 0;                // bumped on every teardown; late async results check it
let gaugePins = null;               // water-level gauge pins (regions with manifest.gauges)
let contextPending = false;         // context layers deferred until the scene is first seen
let lastFloodRecolour = 0;
let prefetch = null;                // { id, promise, progress, label }: next region loading during the flight
const detailMask = { tDetailMask: { value: null }, uUseDetailMask: { value: 0 } };
let home = null, mapView = 'australia';    // the start card; which map view the buttons show as current
let legendDirty = true;                    // the natural depth legend needs re-reading from the shader
let registry = null, regionPicker = null, timeline = null, imageryFrame = null, imageryFloat = null;
let pointerStart = null;
let selectedQueryPoint = null;
let contextFloodDirty = false;
let hoverNdc = null, hoverActive = false;
let hoverStrength = 0;
let hoverMask = null, hoverMaskTex = null, hoverQueue = null;
let hoverMaskOffset = NaN, hoverLastSolve = 0, hoverCells = 0;
let AGENT_REGION_ID = 'kempsey';
// Identify the data a debug / automation client is looking at: the region and its export build
// (manifest.build), set when the region loads. No repository or machine identifiers.
let AGENT_SOURCE_COMMIT = 'provas-demo';
let AGENT_SOURCE_SNAPSHOT_ID = null;
let AGENT_DATA_FINGERPRINT = 'kempsey-overview-v4';
let agentHighlightRegionId = null;
let agentHighlightMode = null;
let agentHighlightStartedAt = 0;
let agentHighlightExpiresAt = 0;
const AGENT_FOCUS_HIGHLIGHT_SECONDS = 3.2;
let agentActionHistory = new Map();
let agentSceneRevisionValue = 0;
let agentViewGenerationValue = null;
let agentViewGenerationReady = false;
let agentSceneRevisionReady = false;

init().catch((err) => {
  console.error(err);
  const p = document.createElement('pre');
  p.className = 'fv-fatal';
  p.textContent = 'Failed to load\n\n' + (err && err.stack || err);
  document.body.appendChild(p);
});

async function init() {
  performance.mark('fv-init');
  renderer = new THREE.WebGLRenderer({
    alpha: true,
    antialias: false,                 // AA comes from supersampling via devicePixelRatio
    preserveDrawingBuffer: true,      // needed for the screenshot button
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(effectivePixelRatio(state.quality));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.62;
  renderer.domElement.className = 'fv-canvas';
  renderer.domElement.style.transition = 'opacity .5s ease';   // region switches fade the scene in
  document.body.appendChild(renderer.domElement);

  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(46, window.innerWidth / window.innerHeight, 20, 40000000);

  performance.mark('fv-renderer');
  registry = await loadRegistry();
  performance.mark('fv-registry');
  AGENT_SOURCE_SNAPSHOT_ID = registry.manifest.build || null;
  AGENT_REGION_ID = registry.current.id;
  if (AGENT_REGION_ID !== 'kempsey') AGENT_DATA_FINGERPRINT = AGENT_REGION_ID + '-overview-v1';
  // Per-region display defaults (manifest.view), e.g. a flat lake basin needs more exaggeration
  // and a softer imagery drape than a coastal flood plain.
  const view = registry.manifest.view || {};
  for (const k of Object.keys(VIEW_DEFAULTS)) if (Number.isFinite(view[k])) state[k] = view[k];
  const qs0 = new URLSearchParams(location.search);
  const arriving = qs0.get('arrive') === '1' && !qs0.has('cam');
  // The landing page (Australia map, the region chooser) and an arrival show the map at once and
  // load the region quietly behind it; only a direct scene link (?start=scene / ?cam=) shows the splash.
  const startAtMap = !arriving && !qs0.has('cam') && qs0.get('start') !== 'scene' && qs0.get('once') !== '1';
  const early = arriving || startAtMap;
  if (!startAtMap) {                            // download everything at once while the scene is set up
    holdAssets(datasetUrls(registry.manifest, renderer), (f) => {
      if (!regionReady) setStatus('Loading ' + (registry.manifest.ui.short || registry.current.id), 0.05 + 0.75 * f);
    });
  }
  ui = createUI({ state, onChange, onAction, meta: null, region: registry.manifest,
                  regions: registry.regions, currentRegion: registry.current.id, splash: !early });
  regionPicker = createRegionPicker({ parent: ui.root, regions: registry.regions, currentId: startAtMap ? null : registry.current.id,
                                      onPick: pickRegion });
  home = createHome({ regions: registry.regions, onPick: pickRegion, onHover: (id) => regionPicker && regionPicker.highlight(id) });
  if (startAtMap) { uiMode = 'map'; ui.setMode('map', mapView); }      // no region panels before a region is chosen
  else {
    setStatus('Loading ' + (registry.manifest.ui.short || registry.current.id), 0.02);
    document.title = `${registry.manifest.ui.short} · ProVaS 3D demo`;
  }
  addEventListener('pointerover', onRegionIntent, { passive: true });
  addEventListener('pointerdown', onRegionIntent, { passive: true });

  // ---- sky + sun ---------------------------------------------------------------
  sky = new Sky();
  sky.scale.setScalar(120000);
  sky.material.uniforms.turbidity.value = 2.6;
  sky.material.uniforms.rayleigh.value = 3.0;
  sky.material.uniforms.mieCoefficient.value = 0.004;
  sky.material.uniforms.mieDirectionalG.value = 0.75;
  if (sky.material.uniforms.cloudCoverage) sky.material.uniforms.cloudCoverage.value = 0.30;
  // The r183+ Sky is linear HDR with no gamma, and its radiance (~5-40) sits far above
  // anything the terrain reflects. Scale it into the same exposure bracket as the ground
  // instead of pushing toneMappingExposure down until the terrain goes black.
  sky.material.fragmentShader = sky.material.fragmentShader.replace(
    'gl_FragColor = vec4( texColor, 1.0 );',
    'gl_FragColor = vec4( texColor * 0.075, 1.0 );'
  );
  sky.material.needsUpdate = true;
  sky.layers.set(0);
  scene.add(sky);

  sunLight = new THREE.DirectionalLight(0xfff2e0, 5.0);
  sunLight.layers.enableAll();
  scene.add(sunLight);
  hemiLight = new THREE.HemisphereLight(0xbcd6ef, 0x4a4030, 1.2);
  hemiLight.layers.enableAll();
  scene.add(hemiLight);

  // Sky -> cube map for the water reflections. A plain CubeRenderTarget sampled with
  // textureCube is used rather than PMREM: water is close to a mirror so the prefiltered
  // roughness chain buys nothing, and textureCubeUV has been observed to return NaN on
  // software GL stacks, which turns the whole surface black.
  envScene = new THREE.Scene();
  envCubeRT = new THREE.WebGLCubeRenderTarget(256, { type: THREE.HalfFloatType });
  envCubeRT.texture.minFilter = THREE.LinearMipmapLinearFilter;
  envCubeRT.texture.generateMipmaps = true;
  envCubeCam = new THREE.CubeCamera(100, 300000, envCubeRT);

  // ---- data --------------------------------------------------------------------
  createControls();
  if (early) {
    // map first: the camera is framed and interactive, the map draws, the region loads behind it
    if (startAtMap) frameMapBounds(AUSTRALIA_BOUNDS, false);
    else { applyPose({ x: 0, z: 0, dist: 900000, polar: 1e-6, az: 0 }); controls.update(); }
    onResize();
    if (state.showBasemap) ensureBasemap();
    renderer.setAnimationLoop(animate);
  }
  // The start page downloads no region: the visitor chooses one (pickRegion / the zoom in animate()).
  if (!startAtMap) {
    const token = regionToken;
    await loadRegionData({ deferContext: early, coarse: qs0.get('once') !== '1' });
    if (early) warmUpScene();                    // compile + upload now, while only the map is on screen
    whenSettled(() => refineRegionMesh(token));
  }

  // After the controls exist, not before: frameToFlood() sets controls.target, and calling
  // it earlier silently left the orbit centre at the origin — which auto-rotate then spins
  // around, swinging the whole floodplain through the frame. (A map start is framed already.)
  if (!early) frameToFlood();
  if (dataset) locatorCentre = floodCentre();

  renderer.domElement.addEventListener('pointerdown', (e) => {
    pointerStart = { x: e.clientX, y: e.clientY, t: performance.now(), b: e.button };
  });
  renderer.domElement.addEventListener('pointerup', onPointerUp);
  // A cancelled press (OS gesture, context menu, the browser stealing the pointer) never
  // delivers pointerup, so without this `pointerStart` stays truthy forever — and since
  // updateHover now skips while it is set, one cancelled press would kill the hover
  // highlight for the rest of the session.
  renderer.domElement.addEventListener('pointercancel', () => { pointerStart = null; });
  renderer.domElement.addEventListener('pointermove', (e) => {
    const r = renderer.domElement.getBoundingClientRect();
    hoverNdc = new THREE.Vector2(
      ((e.clientX - r.left) / r.width) * 2 - 1,
      -((e.clientY - r.top) / r.height) * 2 + 1
    );
  });
  renderer.domElement.addEventListener('pointerleave', () => { hoverNdc = null; });
  window.addEventListener('resize', onResize);
  onResize();

  lastT = performance.now() / 1000;
  // Small inspection hook: handy when tuning, and harmless in production.
  //
  // `camera` here is the pre-existing read-only REPORTER (returns pos/target for
  // copying into a ?cam= string). The live three.js objects therefore live under
  // `three` — an earlier version of this hook put `camera` at the top level and
  // the reporter below silently overwrote it, so `__fv.camera.position` was a
  // function with no `.position` and every headless camera move failed.
  window.__fv = {
    state,
    three: { renderer, scene, get camera() { return camera; }, get controls() { return controls; } },
    get dataset() { return dataset; },
    get contextLayers() { return contextLayers; },
    get basemap() { return basemap; },
    get detailTiles() { return detailTiles ? detailTiles.stats : null; },
    get region() { return { id: registry.current.id, ready: regionReady, switching }; },
    get renderBudget() { return { localSceneVisible, localRenderFrames }; },
    pickSurface: (x, y) => pickSurface(new THREE.Vector2(x, y)),
    solveHoverBody: (i) => solveHoverBody(i),
    get hoverCells() { return hoverCells; },
    get tuner() {
      return { warmup: tuneWarmup, samples: tuneSamples.length, adjustments: tuneAdjustments,
               demoted: tuneDemoted, tier: state.quality };
    },
    renderOnce: () => render(),
    get uniforms() { return waterMat ? waterMat.uniforms : null; },
    get hover() { return { strength: hoverStrength, cells: hoverCells, active: hoverActive, mode: agentHighlightMode, expiresAt: Number.isFinite(agentHighlightExpiresAt) ? agentHighlightExpiresAt : null }; },
    get agentAction() { return getAgentActionState(); },
    applyAgentAction,
    setAgentViewGeneration,
    setAgentSceneRevision,
    get agentProtocol() { return { region: AGENT_REGION_ID, sourceCommit: AGENT_SOURCE_COMMIT, sourceSnapshotId: AGENT_SOURCE_SNAPSHOT_ID, viewGeneration: agentViewGenerationValue, sceneRevision: agentSceneRevisionValue, dataFingerprint: AGENT_DATA_FINGERPRINT, ready: agentViewGenerationReady && agentSceneRevisionReady }; },
    meta: () => ({ ...dataset.meta, region: AGENT_REGION_ID, sourceCommit: AGENT_SOURCE_COMMIT, sourceSnapshotId: AGENT_SOURCE_SNAPSHOT_ID, dataFingerprint: AGENT_DATA_FINGERPRINT }),
    camera: () => ({ pos: camera.position.toArray(), target: controls.target.toArray() }),
  };
  if (!startAtMap) setStatus(null);
  // --- dev hooks: override any state key from the query string, and place the camera ---
  {
    const qs = new URLSearchParams(location.search);
    for (const k of Object.keys(state)) {
      if (qs.has(k)) {
        const raw = qs.get(k);
        state[k] = (raw === 'true') ? true : (raw === 'false') ? false : (isNaN(+raw) ? raw : +raw);
      }
    }
    if (qs.has('quality')) { tuneAdjustments = TUNE_MAX_ADJUST; renderer.setPixelRatio(effectivePixelRatio(state.quality)); buildScene(); onResize(); }
    if ([...qs.keys()].some((k) => k in state)) {
      syncUniforms(); updateSun(); updateStats(); syncContextLayers(); ui.refresh && ui.refresh();
    }
    if (qs.has('cam')) {
      const a = qs.get('cam').split(',').map(Number);
      camera.position.set(a[0], a[1], a[2]);
      const t = new THREE.Vector3(a[3] || 0, a[4] || 0, a[5] || 0);
      camera.lookAt(t); controls.target.copy(t); controls.update();
    }
    for (const [k, v] of qs.entries()) {
      if (k.startsWith('u') && waterMat && waterMat.uniforms[k] && typeof waterMat.uniforms[k].value === 'number') {
        waterMat.uniforms[k].value = +v;
      }
    }
    if (qs.has('nogui')) Array.from(document.body.children).forEach((e) => { if (e !== renderer.domElement) e.style.display = 'none'; });
  }
  if (new URLSearchParams(location.search).get('once') === '1') {
    render(); window.__done = true; return;
  }
  // Open on the Australia overview (the region picker); `?start=scene` or `?cam=` opens in the scene.
  {
    const qs = new URLSearchParams(location.search);
    if (arriving) frameToFlood(true);           // opened by a region link: fly down into it
  }
  window.__done = true;
  renderer.setAnimationLoop(animate);
  if (state.showBasemap) ensureBasemap();
}

/**
 * Load the current registry region into the scene: dataset, meshes, context layers, series UI.
 * Used at start-up and by switchRegion(); the world map, camera and renderer are untouched.
 */
async function loadRegionData({ preloaded = null, deferContext = false, coarse = false, layers = null } = {}) {
  dataset = preloaded || await loadDataset(renderer, () => {}, registry.manifest);   // progress: holdAssets
  statsQuery = buildStatsIndex(dataset.arrays, dataset.meta);
  ui.setMeta && ui.setMeta(dataset.meta);
  setupEdgeTaper();
  const note = deferContext ? () => {} : setStatus;   // a region switch stays quiet (no splash steps)
  note('Preparing the scene', 0.88);
  await frame();

  buildScene({ coarse });
  agentSceneRevisionValue = 0;
  agentSceneRevisionReady = false;
  agentRegionIndexCache.clear();
  if (layers) useContextLayers(layers);           // kept from the last visit
  else if (registry.manifest.context) {
    // Optional overlays (roads, buildings, population: ~8 MB for Kempsey). Deferred loads start the
    // first time the scene is on screen (render()), so the Australia landing never downloads them.
    if (deferContext) contextPending = true;
    else await loadRegionContext(regionToken, true);
  }
  if (registry.manifest.kind === 'series') await initSeries();
  if (registry.manifest.gauges) {
    const token = regionToken, m = registry.manifest;
    createGaugePins({
      url: new URL(m.gauges, m.baseUrl).href + (m.assetQuery || ''), pinParent: ui.root, cardMount: ui.zones.bl,
      toWorld: (lon, lat) => lonLatToWorld(lon, lat), exaggeration: () => state.vertExag,
    }).then((g) => { if (token === regionToken) gaugePins = g; else g.dispose(); })
      .catch((e) => console.warn('[gauges]', e.message));
  }
  note('Preparing the scene', 0.96);
  await frame();

  updateSun();
  updateStats();
  locatorCentre = floodCentre();
  regionReady = true;
  legendDirty = true;
  if (registry.manifest.kind !== 'series') warmStats();        // its slider is on screen from the start
  performance.mark('fv-region-ready');
  needStats = true;
}

function useContextLayers(layers) {
  contextLayers = layers;
  layers.attach();
  ui.setPopulationMeta(layers.data.population);
  syncContextLayers();
  contextFloodDirty = true;
}

/** Context overlays (roads, buildings, population) for the current region; `token` drops a result that
 *  arrives after the viewer has moved on to another region. */
async function loadRegionContext(token, withProgress) {
  try {
    const layers = await loadContextLayers({
      scene, dataset, state,
      onProgress: (frac, label) => {
        if (token !== regionToken) return;
        setStatus(`Loading ${label}`, withProgress ? 0.90 + frac * 0.05 : frac);
      },
    });
    if (token !== regionToken) {                  // the viewer moved on: keep them for the next visit
      const k = [...keptRegions.values()].find((r) => r.dataset === layers.dataset && !r.layers);
      if (k) { layers.detach(); k.layers = layers; } else layers.dispose();
      return;
    }
    useContextLayers(layers);
  } catch (err) {
    // The terrain viewer remains useful if a static context snapshot is absent or blocked by a
    // partial deployment: keep the failure in the console, never make the overlays fatal.
    console.warn('[flood-viewer] context layers unavailable', err);
    if (token === regionToken) ui.setStatus({ text: 'Context layers unavailable', timeout: 4500 });
  } finally {
    if (token === regionToken && !withProgress) setStatus(null);
  }
}

/** Camera controls (created before any data, so the map is interactive while a region loads). */
function createControls() {
  controls = new MapControls(camera, renderer.domElement);
  controls.enableDamping = true;
  // OrbitControls applies damping as `delta *= (1 - dampingFactor)` per frame, so a SMALL
  // factor means a long tail: decaying to 1% of a flick takes ln(0.01)/ln(0.94) = 74 frames
  // at 0.06 — over a second of drift after the mouse stops, which is what reads as "the
  // camera is not following me". 0.14 gets there in 31 frames and still smooths jitter.
  controls.dampingFactor = 0.14;
  // MapControls ships LEFT = pan, RIGHT = rotate. Swapped to the orbit convention — left
  // drag turns the model, right drag slides it — which is what the shortcut card has always
  // told the user ("drag to orbit") and what every other 3D viewer does. Click-to-query is
  // unaffected: onPointerUp only treats a LEFT press that moved < 5 px as a query.
  controls.mouseButtons = {
    LEFT: THREE.MOUSE.ROTATE,
    MIDDLE: THREE.MOUSE.DOLLY,
    RIGHT: THREE.MOUSE.PAN,
  };
  // Touch has to move with it. MapControls defaults to ONE = PAN / TWO = DOLLY_ROTATE,
  // so leaving this alone would have meant one finger pans on a phone while one button
  // orbits on a desktop — and the shortcut card would have been lying to the touch user,
  // who is the one least able to discover the real binding by experiment.
  controls.touches = {
    ONE: THREE.TOUCH.ROTATE,
    TWO: THREE.TOUCH.DOLLY_PAN,
  };
  controls.maxPolarAngle = Math.PI * 0.495;
  controls.minDistance = 300;
  controls.maxDistance = 200000000;
  controls.zoomSpeed = 0.9;
  controls.zoomToCursor = true;       // the wheel and pinch go to what is pointed at, not to the screen centre
  controls.addEventListener('start', () => {
    if (home) home.retirePoster({ now: true });
    if (flight && flight.onCancel) flight.onCancel();
    tour = null; flight = null;
  });
  controls.addEventListener('change', noteActivity);
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && tourActive) stopTour(); });
}

/** The local frame's origin (region grid centre): from the dataset, or the manifest before it loads. */
function frameExtent() { return dataset ? dataset.meta.extent : manifestExtentMeta().extent; }

/** Before the dataset is loaded the map only needs the region's frame origin (its grid centre). */
function manifestExtentMeta() {
  const [l, b, r, t] = registry.manifest.bounds;
  return { extent: { cx: (l + r) / 2, cy: (b + t) / 2 } };
}

function ensureBasemap() {
  if (basemap || basemapLoading) return basemapLoading;
  ui.setBasemapStatus('Loading global basemap…', 'loading');
  basemapLoading = createBasemap({ meta: dataset ? dataset.meta : manifestExtentMeta(), onStatus: (t, st) => ui.setBasemapStatus(t, st),
    onFirstView: () => home && home.retirePoster() })
    .then(value => {
      basemap = value;
      basemap.setExtent(frameExtent());   // a region chosen while the map was starting has moved the frame
      basemap.setVisible(state.showBasemap);
      if (uiMode && basemap.setOverlaysVisible) basemap.setOverlaysVisible(uiMode === 'map');
      createMapLabels({ url: new URL('../data/layers/places.json', import.meta.url), project: (lon, lat) => basemap.project(lon, lat, 0) })
        .then((labels) => { mapLabels = labels; labels.setVisible(uiMode === 'map'); if (controls) render(); })
        .catch((e) => console.warn('[map-labels]', e.message));
      if (controls) render();          // not yet during an early (arrival) load
    })
    .catch(error => {
      ui.setBasemapStatus('Basemap unavailable · local scene remains available', 'error');
      if (home) home.retirePoster();
      if (!dataset && !switching && !pendingSwitch) pickRegion(registry.current.id);   // no map to choose on: open a region
      console.warn('[flood-basemap]', error.message);
    })
    .finally(() => { basemapLoading = null; });
  return basemapLoading;
}

function frame() { return new Promise((r) => requestAnimationFrame(() => r())); }
function setStatus(text, progress) {
  if (!ui) return;
  if (text === null) ui.setStatus(null);
  else ui.setStatus(progress === undefined ? text : { text, progress });
}

/* ------------------------------------------------------------------ scene assembly */

/**
 * (Re)build the region's terrain + water meshes. `coarse` (region switch): a 4x sparser terrain and
 * water grid, ready in ~10 ms; refineRegionMesh() swaps in full resolution built by the mesh worker.
 */
function buildScene({ coarse = false } = {}) {
  const { arrays, grid, textures } = dataset;
  const q = QUALITY[state.quality];
  const stride = coarse ? Math.max(4, q.stride) : q.stride;
  const wres = coarse ? q.water.map((n) => Math.max(64, Math.round(n / 4))) : q.water;

  const { geo } = buildTerrainGeometry(arrays.terrain, arrays.flags, grid, stride);
  const hasDetail = !!(registry && registry.manifest.detail) && new URLSearchParams(location.search).get('detail') !== '0';
  // the new material exists before the old one is disposed, so an identical shader program is
  // reused instead of being released and compiled again
  const terrainMat = createTerrainMaterial(textures.tBasemap, hasDetail ? detailMask : null);
  if (terrainGroup) {
    scene.remove(terrainGroup);
    terrainMesh.geometry.dispose();
    terrainMesh.material.dispose();
  }
  terrainGroup = new THREE.Group();
  terrainGroup.scale.set(1, state.vertExag, 1);
  terrainMesh = new THREE.Mesh(geo, terrainMat);
  terrainMesh.layers.set(0);
  terrainMesh.userData.coarse = coarse;
  terrainGroup.add(terrainMesh);
  scene.add(terrainGroup);

  if (waterMesh) { scene.remove(waterMesh); waterMesh.geometry.dispose(); }
  if (!waterMat) {
    waterMat = createWaterMaterial({
      textures,
      grid: { EW: grid.EW, EH: grid.EH, nx: grid.nx, ny: grid.ny },
      envMap: envCubeRT ? envCubeRT.texture : null,
    });
  } else if (waterMat.userData.dataset !== dataset) {
    // kept across region switches (its compiled shader stays warm): point it at this region's data
    for (const k of ['tTerrain', 'tNeed', 'tWsurf', 'tFlags', 'tSea']) if (waterMat.uniforms[k]) waterMat.uniforms[k].value = textures[k] || null;
    waterMat.uniforms.uMaskTexel.value.set(1 / grid.nx, 1 / grid.ny);
  }
  waterMat.userData.dataset = dataset;
  Object.assign(waterMat.uniforms, edgeUniforms);                     // shared objects (edge taper)
  if (hasDetail) {
    waterMat.uniforms.tDetailMask = detailMask.tDetailMask;          // shared objects, see detailMask
    waterMat.uniforms.uUseDetailMask = detailMask.uUseDetailMask;
    if (!detailTiles) {
      detailTiles = createDetailTiles({
        manifest: registry.manifest, dataset, terrainGroup, scene, mask: detailMask,
        terrainMaterial: () => createTerrainMaterial(dataset.textures.tBasemap),
        waterMaterial: waterMat, waterLayer: WATER_LAYER,
      });
    } else detailTiles.setTerrainGroup(terrainGroup);
  }
  waterMesh = new THREE.Mesh(createWaterGeometry(wres[0], wres[1], grid.EW, grid.EH), waterMat);
  waterMesh.layers.set(WATER_LAYER);
  waterMesh.frustumCulled = false;             // the vertex shader moves it vertically
  waterMesh.renderOrder = 10;
  scene.add(waterMesh);

  syncUniforms();
}

/**
 * Compile the region's shaders and upload its textures + meshes while they are not on screen (the
 * landing page shows only the map), so the first frame of the scene during a flight is cheap.
 * Programs depend on the render target: terrain draws into sceneRT, water onto the canvas.
 */
function warmUpScene() {
  if (!terrainMesh || !sceneRT) return;
  const pos = camera.position.clone(), quat = camera.quaternion.clone(), layers = camera.layers.mask;
  const pose = regionCameraPose();
  if (pose) {
    const sp = Math.sin(pose.polar);
    camera.position.set(pose.x + pose.dist * sp * Math.sin(pose.az), pose.dist * Math.cos(pose.polar), pose.z + pose.dist * sp * Math.cos(pose.az));
    camera.lookAt(pose.x, 0, pose.z);
  }
  camera.updateMatrixWorld();
  const prev = renderer.getRenderTarget();
  for (const t of Object.values(dataset.textures || {})) if (t && t.isTexture) renderer.initTexture(t);
  renderer.setRenderTarget(null);
  renderer.compile(scene, camera);             // canvas variants (water)
  renderer.setRenderTarget(sceneRT);
  renderer.compile(scene, camera);             // render-target variants (terrain, sky)
  camera.layers.set(0);
  renderer.render(scene, camera);              // uploads the terrain mesh; sceneRT is not shown here
  // water mesh: draw it once onto the canvas and clear it in the same task (never composited)
  renderer.setRenderTarget(null);
  camera.layers.set(WATER_LAYER);
  const ac = renderer.autoClear;
  renderer.autoClear = false;
  renderer.render(scene, camera);
  renderer.autoClear = ac;
  renderer.setClearColor(0x000000, 0);
  renderer.clear();
  localCanvasCleared = true;
  renderer.setRenderTarget(prev);
  camera.position.copy(pos); camera.quaternion.copy(quat); camera.layers.mask = layers;
  camera.updateMatrixWorld();
}

/** Terrain + water meshes at the current quality, being built in the worker. */
function fullMeshes({ arrays, grid }) {
  const q = QUALITY[state.quality];
  return { q, arrays: Promise.all([
    terrainArraysAsync(arrays.terrain, arrays.flags, grid, q.stride),
    waterArraysAsync(q.water[0], q.water[1], grid.EW, grid.EH),
  ]) };
}

/** Swap the coarse meshes of a just-arrived region for full resolution, built off the main thread. */
async function refineRegionMesh(token, meshes = null) {
  if (!terrainMesh || !terrainMesh.userData.coarse) return;
  const { q, arrays } = meshes || fullMeshes(dataset), { grid } = dataset;
  const [ta, wa] = await arrays;
  if (token !== regionToken || !terrainMesh || !terrainMesh.userData.coarse || QUALITY[state.quality] !== q) return;
  const tOld = terrainMesh.geometry, wOld = waterMesh.geometry;
  terrainMesh.geometry = terrainGeometryFromArrays(ta).geo;
  terrainMesh.userData.coarse = false;
  waterMesh.geometry = waterGeometryFromArrays(wa, grid.EW, grid.EH);
  tOld.dispose(); wOld.dispose();
  if (!localSceneVisible) warmUpScene();      // upload now (map view), not on the first frame of a flight
}

function syncUniforms() {
  if (!waterMat) return;
  const u = waterMat.uniforms;
  u.uWaterOffset.value = state.waterOffset;
  u.uVertExag.value = state.vertExag;
  u.uWaveAmp.value = state.waveAmp;
  u.uTurbidity.value = state.turbidity;
  u.uFoam.value = state.foam;
  u.uScience.value = state.science ? 1 : 0;
  if (u.uRampMax) u.uRampMax.value = dataset.meta.rampMax;
  if (u.uSaturation) {
    u.uSaturation.value = GRADE.saturation;
    u.uContrast.value = GRADE.contrast;
    u.uLift.value = GRADE.lift;
  }
  drapeUniforms.uDrapeOpacity.value = state.drapeOpacity;
  drapeUniforms.uDrapeSat.value = state.drapeSaturation;
  if (terrainGroup) terrainGroup.scale.set(1, state.vertExag, 1);
  if (waterMesh) waterMesh.visible = state.showWater;
  if (contextLayers) contextLayers.setVerticalExaggeration(state.vertExag);
}

function syncContextLayers() {
  if (!contextLayers) return;
  contextLayers.setVerticalExaggeration(state.vertExag);
  contextLayers.setVisibility('showBuildings', state.showBuildings);
  contextLayers.setVisibility('showRoads', state.showRoads);
  contextLayers.setVisibility('showOsmWater', state.showOsmWater);
  contextLayers.setVisibility('showPopulation', state.showPopulation);
  contextLayers.updateFloodState(dataset, state);
}

function updateSun() {
  const phi = THREE.MathUtils.degToRad(90 - state.sunElevation);
  const theta = THREE.MathUtils.degToRad(state.sunAzimuth);
  sun.setFromSphericalCoords(1, phi, theta);
  sky.material.uniforms.sunPosition.value.copy(sun);
  sunLight.position.copy(sun).multiplyScalar(150000);
  // Warmer and dimmer near the horizon, as the atmosphere would.
  const t = THREE.MathUtils.clamp(state.sunElevation / 45, 0, 1);
  sunLight.color.setRGB(1.0, 0.72 + 0.22 * t, 0.44 + 0.44 * t);
  sunLight.intensity = 2.0 + 3.6 * Math.pow(t, 0.7);

  hemiLight.intensity = 0.6 + 0.75 * t;

  // refresh the reflection cube (sky only — the terrain is far too big to reflect usefully).
  // The solar disc is 19000x the sky radiance; leaving it in bakes a hot spot into every
  // mip level, which the water then reads as ambient irradiance and goes milk-white.
  const disc = sky.material.uniforms.showSunDisc;
  const hadDisc = disc ? disc.value : null;
  if (disc) disc.value = false;
  const skyWasVisible = sky.visible;
  sky.visible = true; // retain sky reflections while the visible backdrop is a map
  envScene.add(sky);
  envCubeCam.update(renderer, envScene);
  scene.add(sky);
  if (disc) disc.value = hadDisc;
  sky.visible = skyWasVisible;

  if (waterMat) {
    waterMat.userData.setEnvMap(envCubeRT.texture);
    waterMat.uniforms.uSunDir.value.copy(sun);
    waterMat.uniforms.uSunColor.value.copy(sunLight.color).multiplyScalar(sunLight.intensity * 0.55);
  }
}

/* --------------------------------------------------------------------- render loop */

function makeTargets(w, h) {
  if (sceneRT) sceneRT.dispose();
  sceneRT = new THREE.WebGLRenderTarget(w, h, {
    type: THREE.HalfFloatType,
    samples: 0,
    depthBuffer: true,
    stencilBuffer: false,
  });
  const dt = new THREE.DepthTexture(w, h);
  dt.format = THREE.DepthFormat;
  dt.type = THREE.UnsignedIntType;             // 16-bit depth is far too coarse at 39 km
  dt.minFilter = THREE.NearestFilter;
  dt.magFilter = THREE.NearestFilter;
  sceneRT.depthTexture = dt;

  if (!blitScene) {
    blitMat = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        uSaturation: { value: GRADE.saturation },
        uContrast: { value: GRADE.contrast },
        uLift: { value: GRADE.lift },
      },
      vertexShader: /* glsl */`
        varying vec2 vUv;
        void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
      fragmentShader: /* glsl */`
        uniform sampler2D tDiffuse;
        uniform float uSaturation, uContrast, uLift;
        ${GRADE_GLSL}
        varying vec2 vUv;
        void main(){
          gl_FragColor = texture2D(tDiffuse, vUv);
          #include <tonemapping_fragment>
          // Gentle grade: ACES on a hazy Preetham sky lands very desaturated, and a
          // 39 km aerial view has almost no local contrast left after tone mapping.
          gl_FragColor.rgb = displayGrade(gl_FragColor.rgb, uSaturation, uContrast, uLift);
          #include <colorspace_fragment>
        }`,
      depthTest: false,
      depthWrite: false,
    });
    blitScene = new THREE.Scene();
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), blitMat);
    quad.frustumCulled = false;
    blitScene.add(quad);
    blitCam = new THREE.Camera();
  }
  blitMat.uniforms.tDiffuse.value = sceneRT.texture;
  if (waterMat) {
    waterMat.uniforms.tSceneColor.value = sceneRT.texture;
    waterMat.uniforms.tSceneDepth.value = sceneRT.depthTexture;
    waterMat.uniforms.uResolution.value.set(w, h);
  }
}

function onResize() {
  const w = window.innerWidth, h = window.innerHeight;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  // Recompute the ratio, do not reuse the old one: it is clipped against a pixel BUDGET, so
  // dragging a window from a quarter of the screen to full screen would otherwise keep the
  // supersampling factor chosen for the small size and quadruple the render target.
  renderer.setPixelRatio(effectivePixelRatio(state.quality));
  renderer.setSize(w, h);
  const dpr = renderer.getPixelRatio();
  makeTargets(Math.max(2, Math.floor(w * dpr)), Math.max(2, Math.floor(h * dpr)));
  if (basemap) basemap.resize();
}

// Idle throttle: with no input, camera motion, flight, tour or playback for IDLE_AFTER seconds the
// scene (only the water is moving) is drawn at half rate, halving GPU load on a page left open.
const IDLE_AFTER = 6;
let lastActivity = performance.now() / 1000, idleSkip = false;
function noteActivity() { lastActivity = performance.now() / 1000; }
let lastMotion = 0;                            // last frame a flight / tour / switch was running
/** The camera has landed: nothing scripted is moving it, for at least SETTLE_S. */
const SETTLE_S = 0.4;
function settled(now = performance.now() / 1000) { return now - lastMotion > SETTLE_S; }
const afterLanding = [];                       // jobs waiting for settled() (run one per frame)
function whenSettled(fn) { afterLanding.push(fn); }
for (const ev of ['pointerdown', 'pointermove', 'wheel', 'keydown', 'touchstart', 'input']) addEventListener(ev, noteActivity, { passive: true });

function animate() {
  const now = performance.now() / 1000;
  if (flight || tour || switching || pendingSwitch) lastMotion = now;
  if (flight || tour || switching || (timeline && timeline.playing)) lastActivity = now;
  if (afterLanding.length && settled(now)) afterLanding.shift()();
  if (pendingTune && now - lastActivity > TUNE_APPLY_IDLE_S && settled(now)) {
    const { tier, scale } = pendingTune;
    pendingTune = null;
    commitTunedQuality(tier, scale);
  }
  if (now - lastActivity > IDLE_AFTER) {
    idleSkip = !idleSkip;
    if (idleSkip) return;                      // every other frame; lastT keeps the true interval
  }
  // Two different numbers on purpose. `dt` is clamped so a long stall cannot teleport the
  // animation; `raw` is the real frame interval, which is what the quality tuner has to
  // see — through the clamp every device slower than 20 fps looks identical.
  const raw = now - lastT;
  const dt = Math.min(raw, 0.05);
  lastT = now;
  elapsed += dt;
  const t = elapsed;
  if (tour) stepTour(dt);
  // bring the interface back once its reason is over (also when the user interrupts by dragging)
  if (tourActive && !tour && !flight) { tourActive = false; hideUi('tour', false); }
  if (uiHidden.has('switch') && !flight && !switching && !pendingSwitch) hideUi('switch', false);
  if (flight) stepFlight(dt);
  if (controls) {
    controls.autoRotate = state.autoRotate && !tour;
    controls.autoRotateSpeed = 0.35;
    controls.update();
  }
  if (contextLayers && controls && localSceneVisible) contextLayers.updateCamera(camera, controls.target);
  if (waterMat) waterMat.uniforms.uTime.value = t;
  if (localSceneVisible) { updateHover(dt); if (now - lastActivity <= IDLE_AFTER) autoTune(raw); }
  if (!dataset && !flight && !switching && !pendingSwitch) openRegionUnderCamera();
  if (detailTiles) {
    detailTiles.setEnabled(localSceneVisible && settled(now));
    detailTiles.update(camera);
  }
  if (needStats && regionReady) {
    statsTimer += dt;
    if (statsTimer > 0.12) { needStats = false; statsTimer = 0; updateStats(); }
  }
  render();
}

function render() {
  // Preserve close-up depth precision while permitting a whole-world view.
  const distance = camera.position.distanceTo(controls.target);
  const near = Math.max(20, distance / 100000), far = Math.max(400000, distance * 8);
  if (camera.near !== near || camera.far !== far) {
    camera.near = near; camera.far = far; camera.updateProjectionMatrix();
  }
  camera.updateMatrixWorld();
  const mapVisible = !!(basemap && basemap.active && state.showBasemap);
  if (basemap && mapVisible) {
    if (basemap.setGround && dataset && regionReady) {
      if (groundDatum === null) groundDatum = footprintEdgeElevation(dataset);
      basemap.setGround(groundDatum * state.vertExag);
    }
    // world map fades in to full strength only on the way out to the map view
    if (basemap.setAlpha) {
      const k = THREE.MathUtils.smoothstep(distance, 120000, 250000);
      basemap.setAlpha(basemap.sceneAlpha + (1 - basemap.sceneAlpha) * k);   // data/basemap.json sceneAlpha
    }
    basemap.sync(camera);
    // While the water-level slider is being dragged the camera is still and the map is only the
    // backdrop: hold back its tile processing (which compiles surface shaders as tiles arrive), so
    // every frame goes to the water. A camera change still renders; the map catches up on release.
    if (!(ui && ui.scrubbing) || basemap.cameraChanged) basemap.render();
  }
  const mode = !dataset || (mapVisible && distance > MAP_MODE_M) ? 'map' : 'scene';
  updateRegionPicker(mode === 'map');
  if (mode !== uiMode) {
    uiMode = mode;
    ui.setMode(mode, mapView);
    if (home) home.setVisible(mode === 'map');
    if (basemap && basemap.setOverlaysVisible) basemap.setOverlaysVisible(mode === 'map');
    if (mapLabels) mapLabels.setVisible(mode === 'map');
  }
  if (mapLabels && mode === 'map') {
    mapLabels.update(camera.position.y, camera.matrixWorld.elements.join(','), () =>
      [...document.querySelectorAll('.fv-scene-locator')].filter((b) => !b.hidden && b.offsetParent)
        .map((b) => { const r = b.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }));
  }
  localSceneVisible = regionReady && (!mapVisible || isLocalSceneVisible());
  if (gaugePins) gaugePins.update(camera, localSceneVisible && mode === 'scene');
  if (contextPending && localSceneVisible && mode === 'scene' && settled()) {
    contextPending = false;
    loadRegionContext(regionToken, false);
  }
  if (!localSceneVisible) {
    // At world scale or outside Kempsey the local scene adds no useful pixels.
    // Clear once, then leave this canvas untouched while Cesium navigates.
    if (!localCanvasCleared) {
      renderer.setRenderTarget(null);
      renderer.setClearColor(0x000000, 0);
      renderer.clear();
      localCanvasCleared = true;
    }
    return;
  }
  localCanvasCleared = false;
  if (legendDirty && waterMat) updateLegend();     // draws in a corner of the canvas; this frame covers it
  localRenderFrames++;
  sky.visible = !mapVisible;
  renderer.setClearColor(0x000000, mapVisible ? 0 : 1);
  // Slider events can arrive several times before a frame. Only the latest
  // offset needs a context recolour, including when exporting a screenshot.
  // buildings / roads recolour (~5 ms): every frame normally; while a pointer is dragging the
  // water-level slider, at most ~15 times a second (the water itself follows every frame), and
  // exactly once more as soon as the drag ends
  if (contextFloodDirty && contextLayers) {
    const tNow = performance.now();
    if (!(ui.scrubbing && tNow - lastFloodRecolour < 66)) {
      contextLayers.updateFloodState(dataset, state);
      contextFloodDirty = false;
      lastFloodRecolour = tNow;
    }
  }
  if (waterMat) {
    waterMat.uniforms.uCameraNear.value = camera.near;
    waterMat.uniforms.uCameraFar.value = camera.far;
  }
  // pass 1 — opaque scene (sky + terrain) into the HDR target with its depth texture
  camera.layers.set(0);
  renderer.setRenderTarget(sceneRT);
  renderer.clear();
  renderer.render(scene, camera);

  // pass 2 — tone-map and blit to the canvas
  renderer.setRenderTarget(null);
  renderer.clear();
  renderer.render(blitScene, blitCam);

  // pass 3 — water, composited manually against the pass-1 colour + depth
  if (state.showWater) {
    camera.layers.set(WATER_LAYER);
    renderer.autoClear = false;
    renderer.render(scene, camera);
    renderer.autoClear = true;
  }
  camera.layers.enableAll();
}

const MAP_MODE_M = 250000;             // farther than this from the ground: the map, not a scene

function isLocalSceneVisible() {
  const { grid, meta } = dataset;
  localBounds.min.set(-grid.EW / 2, (meta.elev.min - 10) * state.vertExag, -grid.EH / 2);
  localBounds.max.set(grid.EW / 2, (meta.elev.max + 100) * state.vertExag, grid.EH / 2);
  viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  viewFrustum.setFromProjectionMatrix(viewProjection);
  const range = Math.max(1, camera.position.distanceTo(locatorCentre));
  const pixels = Math.max(grid.EW, grid.EH) * innerHeight
    / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) * range);
  return pixels >= 8 && viewFrustum.intersectsBox(localBounds);
}

/**
 * Flood-fill the connected water body containing cell `start`, writing 255 into `hoverMask`.
 *
 * Connectivity is exactly the viewer's own wet rule — a cell is in the body iff
 * `waterOffset >= need` — so the highlighted region is the set of cells the water could
 * actually reach from the one under the cursor at this water level, not a bounding shape.
 * At Δ = 0 that is one of the connected water bodies in the estimate; raise the slider and neighbouring
 * pools merge, and the highlight grows with them.
 *
 * 4-connectivity over a 2.19 M cell grid, with an explicit typed-array queue rather than
 * recursion: worst case (the whole floodplain as one body) measures ~15 ms, and it only
 * runs when the pointer crosses into a body that is not already highlighted.
 */
function solveHoverBody(start) {
  const { arrays, meta } = dataset;
  const { nx, ny } = meta.grid;
  const need = arrays.need, flags = arrays.flags;
  const off = state.waterOffset;
  const wet = (i) => isWetCell(flags[i], need[i], off);
  // Bail BEFORE clearing. This used to wipe the mask first and only then discover the start
  // cell was dry, so every time the cursor grazed a bank inside a body — which on a
  // floodplain this fractal is constantly — the highlight was destroyed and the next wet
  // frame paid a full 24-56 ms re-solve. Leaving the mask alone means a dry pixel just fades
  // the highlight out and moving back on resumes it for free.
  //
  // updateHover() now makes the same test before it calls in, so in the viewer this bail is
  // only reached through the __fv debug hook — it stays because it is the invariant the
  // mask-clearing below depends on, not because the hot path needs it.
  if (!wet(start)) { hoverCells = 0; return false; }
  if (!hoverMask) {
    hoverMask = new Uint8Array(nx * ny);
    hoverQueue = new Int32Array(nx * ny);
  } else {
    hoverMask.fill(0);
  }

  const q = hoverQueue;
  let head = 0, tail = 0;
  q[tail++] = start;
  hoverMask[start] = 255;
  while (head < tail) {
    const i = q[head++];
    const x = i % nx;
    if (x > 0        && !hoverMask[i - 1]  && wet(i - 1))  { hoverMask[i - 1]  = 255; q[tail++] = i - 1; }
    if (x < nx - 1   && !hoverMask[i + 1]  && wet(i + 1))  { hoverMask[i + 1]  = 255; q[tail++] = i + 1; }
    if (i >= nx      && !hoverMask[i - nx] && wet(i - nx)) { hoverMask[i - nx] = 255; q[tail++] = i - nx; }
    if (i + nx < q.length && !hoverMask[i + nx] && wet(i + nx)) { hoverMask[i + nx] = 255; q[tail++] = i + nx; }
  }
  hoverCells = tail;

  if (!hoverMaskTex) {
    hoverMaskTex = new THREE.DataTexture(hoverMask, nx, ny, THREE.RedFormat, THREE.UnsignedByteType);
    // Linear so the highlight edge is feathered across a cell instead of stair-stepping
    // along the 25.5 m grid.
    hoverMaskTex.magFilter = THREE.LinearFilter;
    hoverMaskTex.minFilter = THREE.LinearFilter;
    hoverMaskTex.wrapS = hoverMaskTex.wrapT = THREE.ClampToEdgeWrapping;
    hoverMaskTex.generateMipmaps = false;
    waterMat.uniforms.tHoverMask.value = hoverMaskTex;
  }
  hoverMaskTex.needsUpdate = true;
  hoverMaskOffset = off;
  return true;
}

/**
 * Decide, once per frame, whether the pointer is over water and which body it is in, then
 * ease the highlight in and out. Once per frame rather than per pointermove: the ray march
 * is only ~0.4 ms, but there is no reason to run it faster than we draw.
 */
function updateHover(dt) {
  if (!waterMat) return;
  let want = 0;
  let agentHighlightActive = !!(agentHighlightRegionId && hoverMaskOffset === state.waterOffset && state.showWater);
  if (agentHighlightActive) {
    if (agentHighlightMode === 'pulse') {
      const now = performance.now() / 1000;
      if (now >= agentHighlightExpiresAt) {
        clearAgentHighlight(true);
        agentHighlightActive = false;
      } else {
        const age = now - agentHighlightStartedAt;
        const fade = Math.min(1, Math.max(0, (agentHighlightExpiresAt - now) / 0.55));
        want = (0.28 + 0.72 * (0.5 + 0.5 * Math.sin(age * Math.PI * 4.4))) * fade;
      }
    } else {
      want = 1;
    }
  }
  // Not while a mouse button is down and not during a fly tour: both mean the camera is
  // moving, and a 24-56 ms flood fill dropped into the middle of a drag is precisely the
  // stall that makes the controls feel disconnected from the mouse. Hover is an idle-time
  // affordance, so it only runs when the pointer is idle.
  if (!agentHighlightActive && state.hoverFx && hoverNdc && state.showWater && !pointerStart && !tour) {
    const p = pickSurface(hoverNdc);
    if (p) {
      const { arrays, grid, meta } = dataset;
      const ix = Math.round(((p.x + grid.EW / 2) / grid.EW) * meta.grid.nx - 0.5);
      const iz = Math.round(((p.z + grid.EH / 2) / grid.EH) * meta.grid.ny - 0.5);
      if (ix >= 0 && iz >= 0 && ix < meta.grid.nx && iz < meta.grid.ny) {
        const idx = iz * meta.grid.nx + ix;
        const inCurrent = hoverMask && hoverMask[idx] && hoverMaskOffset === state.waterOffset;
        if (inCurrent) {
          want = 1;
        } else if (isWetCell(arrays.flags[idx], arrays.need[idx], state.waterOffset)) {
          // Two array reads decide whether this cell is even wet. Doing that BEFORE the rate
          // limiter means a dry pixel no longer burns the 100 ms budget that the next
          // genuinely-new body needs, so entering a new pool highlights immediately.
          const now = performance.now();
          if (now - hoverLastSolve > 100) {
            hoverLastSolve = now;
            if (solveHoverBody(idx)) want = 1;
          } else if (hoverStrength > 0) {
            want = 1;                     // hold the current highlight until we can re-solve
          }
        }
      }
    }
  }
  hoverActive = want > 0;
  const rate = want > hoverStrength ? 9.0 : 4.0;
  hoverStrength += (want - hoverStrength) * Math.min(1, rate * dt);
  waterMat.uniforms.uHoverStrength.value = hoverStrength;
}

/* ------------------------------------------------------------------------- actions */

function onChange(key, value) {
  state[key] = value;
  if (key === 'waterOffset') {
    agentRegionIndexCache.clear();
    agentActionHistory.clear();
    clearAgentHighlight();
    agentSceneRevisionReady = false;
  }
  switch (key) {
    case 'showBasemap':
      ui.setBasemapStatus(value ? 'Global basemap' : 'Basemap off');
      if (basemap) basemap.setVisible(!!value);
      else if (value) ensureBasemap();
      ui.refresh();
      break;
    case 'sunAzimuth': case 'sunElevation': updateSun(); legendDirty = true; break;
    case 'turbidity': case 'drapeOpacity': case 'drapeSaturation': syncUniforms(); legendDirty = true; break;
    case 'quality':
      // A hand-picked tier is final: if the user opened the panel and chose one, the tuner
      // must not quietly move it back. Only our own calls leave tuneApplying set.
      if (!tuneApplying) tuneAdjustments = TUNE_MAX_ADJUST;
      if (!tuneApplying) pixelScale = 1;
      onResize();                                     // the new pixel ratio and render targets
      if (terrainMesh) { terrainMesh.userData.coarse = true; refineRegionMesh(regionToken); }
      tuneWarmup = 0; tuneSamples = []; tuneWindowStart = performance.now();
      break;
    case 'waterOffset':
      needStats = true;
      hoverMaskOffset = NaN;
      syncUniforms();
      contextFloodDirty = true;
      updateSelectedQuery(false);
      break;
    case 'showBuildings': case 'showRoads': case 'showOsmWater': case 'showPopulation':
      if (contextLayers) contextLayers.setVisibility(key, value);
      syncUniforms();
      break;
    default: syncUniforms();
  }
}

function onAction(name, arg) {
  if (!regionReady && /^(resetView|topView|flyTour|screenshot)$/.test(name)) return;    // nothing open yet
  switch (name) {
    case 'region': pickRegion(arg); break;
    case 'clearQuery': selectedQueryPoint = null; break;
    case 'australiaView': mapView = 'australia'; ui.setMode(uiMode, mapView); frameMapBounds(AUSTRALIA_BOUNDS); break;
    case 'worldView': mapView = 'world'; ui.setMode(uiMode, mapView); frameMapBounds(WORLD_BOUNDS); break;
    case 'screenshot': saveScreenshot(); break;
    case 'resetView': frameToFlood(true); break;
    case 'topView': topView(); break;
    case 'flyTour': startTour(); break;
  }
}

function updateStats() {
  ui.setStats(statsQuery(state.waterOffset));
}

/** Build the water-level index while nothing moves, so the first drag of the slider is smooth. */
function warmStats() {
  whenSettled(() => { if (statsQuery) statsQuery.warm(); });
}

/** Linear radiance of the flooded ground (imagery drape) under the current light, for the legend. */
function litGround() {
  const base = drapeUniforms.uDrapeBase.value.toArray(), img = dataset.textures.tBasemap && dataset.textures.tBasemap.image;
  let rgb = base;
  if (img) {
    const N = 96, cv = document.createElement('canvas');
    cv.width = cv.height = N;
    const c = cv.getContext('2d', { willReadFrequently: true });
    c.drawImage(img, 0, 0, N, N);
    const d = c.getImageData(0, 0, N, N).data, sum = [0, 0, 0], { nx, ny } = dataset.grid;
    let n = 0;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {          // the ground under the water only
      const f = dataset.arrays.flags[Math.floor((j + 0.5) / N * ny) * nx + Math.floor((i + 0.5) / N * nx)];
      if (!(f & 1) || (f & 6)) continue;
      n++;
      for (let k = 0; k < 3; k++) sum[k] += (d[(j * N + i) * 4 + k] / 255) ** 2.2;
    }
    for (let k = 0; k < 3; k++) sum[k] = n ? sum[k] / n : base[k];
    const lum = 0.2126 * sum[0] + 0.7152 * sum[1] + 0.0722 * sum[2];
    rgb = sum.map((v, k) => {
      const drape = lum + (v - lum) * state.drapeSaturation;
      return base[k] + (drape - base[k]) * state.drapeOpacity;
    });
  }
  const s = sunLight.color.toArray(), h = hemiLight.color.toArray(), n = Math.max(0, sun.y);
  return rgb.map((v, k) => v / Math.PI * (s[k] * sunLight.intensity * n + h[k] * hemiLight.intensity));
}

function updateLegend() {
  legendDirty = false;
  try {
    ui.setNaturalRamp(probeWaterRamp({ renderer, waterMaterial: waterMat, rampMax: dataset.meta.rampMax, ground: litGround() }));
  } catch (e) { console.warn('[legend]', e.message); }
}

/* ------------------------------------------------------------------ regions */

/** World (x, z) of a lon/lat in this region's local frame (Web Mercator, +z south). */
function lonLatToWorld(lon, lat) {
  const [mx, my] = mercator(lon, lat);
  const ext = frameExtent();
  return new THREE.Vector3(mx - ext.cx, 0, ext.cy - my);
}

function updateRegionPicker(show) {
  if (!regionPicker) return;
  const pts = new Map();
  if (show) {                         // needs only the frame origin (frameExtent), not the data
    for (const r of registry.regions) {
      const w = r.id === registry.current.id && locatorCentre ? locatorCentre : lonLatToWorld(r.centre[0], r.centre[1]);
      const p = w.clone().project(camera);
      if (Math.abs(p.x) < 0.98 && Math.abs(p.y) < 0.98 && p.z > -1 && p.z < 1) {
        pts.set(r.id, [(p.x + 1) / 2 * innerWidth, (1 - p.y) / 2 * innerHeight]);
      }
    }
  }
  regionPicker.update(pts);
}

/** Clicked before the live map is drawn: zoom the still picture towards the region meanwhile. */
function approachOnPoster(id) {
  const r = registry.regions.find((x) => x.id === id);
  const [w, s, e, n] = AUSTRALIA_BOUNDS, [x0, y0] = mercator(w, s), [x1, y1] = mercator(e, n);
  const [mx, my] = mercator(r.centre[0], r.centre[1]);
  home.approach(mx - (x0 + x1) / 2, (y0 + y1) / 2 - my);
}

/** Current region: fly into it. Another region: fly over it on the map, then open it there. */
function pickRegion(id) {
  if (switching || pendingSwitch) return;
  if (home && home.posterLive) approachOnPoster(id);    // the live map is not drawn yet: move in on its picture
  if (dataset && id === registry.current.id) { frameToFlood(true); return; }
  performance.mark('fv-pick');
  const pre = prefetchRegion(id);                       // download (not decode) during the flight
  if (pre.kept) pre.meshes = fullMeshes(pre.kept.dataset);   // already decoded: arrive in full detail
  hideUi('switch', true);                               // the old region's panels stay hidden from here
  pendingSwitch = id;
  const r = registry.regions.find((x) => x.id === id);
  // one continuous flight to the new region's own opening view (computed in the current frame)
  pre.registry.then((reg) => regionCameraPose(reg.manifest, frameExtent())).catch(() => null).then((pose) => {
    if (!pose) {
      const w = lonLatToWorld(r.centre[0], r.centre[1]);
      pose = { x: w.x, z: w.z + 30000, dist: 60000, polar: 0.8, az: 0 };
    }
    flyTo(pose, () => { switchRegion(id, pre); });
    flight && (flight.onCancel = () => { pendingSwitch = null; hideUi('switch', false); });   // the user stopped the flight
  });
}

/**
 * Start DOWNLOADING a region now: its manifest, then every file loadDataset() will read. Nothing is
 * decoded here (that is the main-thread cost), so the flight stays smooth; on arrival the decoders
 * take the downloaded bytes (core/assets.js). `p.progress` runs 0..1.
 */
function prefetchRegion(id) {
  if (prefetch && prefetch.id === id) return prefetch;
  const p = { id, progress: 0, onProgress: null, kept: keptRegions.get(id) || null, meshes: null };
  if (p.kept) {                                // visited before: everything is in memory
    p.registry = Promise.resolve(p.kept.registry);
    p.files = Promise.resolve();
    return (prefetch = p);
  }
  p.registry = loadRegistry('?region=' + encodeURIComponent(id));
  prefetch = p;
  p.files = p.registry.then((reg) => prefetch === p && holdAssets(datasetUrls(reg.manifest, renderer), (f) => {
    p.progress = f;
    if (p.onProgress) p.onProgress(f);
  }));
  p.files.catch(() => { if (prefetch === p) prefetch = null; });
  return p;
}

/** Pointing at a region's button for a moment starts its download, so most of it is here at the click. */
let intentTimer = 0;
function onRegionIntent(ev) {
  const b = ev.target.closest && ev.target.closest('button[data-region]');
  clearTimeout(intentTimer);
  if (!b || switching || pendingSwitch || (dataset && b.dataset.region === registry.current.id)) return;
  const saver = navigator.connection && navigator.connection.saveData;
  if (ev.type === 'pointerdown') prefetchRegion(b.dataset.region);
  else if (ev.pointerType === 'mouse' && !saver) intentTimer = setTimeout(() => prefetchRegion(b.dataset.region), 180);
}

/** The visitor zoomed in on the start map by hand: open the region they are looking at. */
const OPEN_WITHIN_M = 150000;
function openRegionUnderCamera() {
  if (!basemap || camera.position.distanceTo(controls.target) > MAP_MODE_M) return;
  let best = null, bd = OPEN_WITHIN_M;
  for (const r of registry.regions) {
    const d = lonLatToWorld(r.centre[0], r.centre[1]).distanceTo(controls.target);
    if (d < bd) { bd = d; best = r; }
  }
  if (!best) return;
  controls.enabled = false;             // the wheel is still turning: it must not stop this flight
  pickRegion(best.id);
}

let switching = false;

/**
 * Regions already visited stay decoded in memory, so going back needs no download, no decoding and no
 * loading message. Only their GPU copies are freed (three.js uploads them again on first use).
 * id -> { registry, dataset, layers }, least recently left first.
 */
const keptRegions = new Map();
const KEEP_REGIONS = COARSE_POINTER || (navigator.deviceMemory || 8) < 8 ? 1 : 3;

function keepRegion() {
  if (!dataset || !regionReady) return;
  const id = registry.current.id;
  if (contextLayers) contextLayers.detach();
  keptRegions.delete(id);
  keptRegions.set(id, { registry, dataset, layers: contextLayers });
  contextLayers = null;                 // kept, so teardownRegion() must not dispose it
  while (keptRegions.size > KEEP_REGIONS) {
    const [old, k] = keptRegions.entries().next().value;
    if (k.layers) k.layers.dispose();
    keptRegions.delete(old);
  }
}

/** Take the current region off the screen: GPU resources, layers, region UI parts. */
function teardownRegion() {
  keepRegion();
  regionReady = false;
  regionToken++;
  edgeUniforms.uEdgeOn.value = 0;
  if (edgeUniforms.tEdge.value) { edgeUniforms.tEdge.value.dispose(); edgeUniforms.tEdge.value = null; }
  tour = null; flight = null;
  if (detailTiles) { detailTiles.dispose(); detailTiles = null; }
  detailMask.tDetailMask.value = null; detailMask.uUseDetailMask.value = 0;
  if (contextLayers) { contextLayers.dispose(); contextLayers = null; }
  contextPending = false;
  if (gaugePins) { gaugePins.dispose(); gaugePins = null; }
  if (timeline) { timeline.dispose(); timeline = null; }
  if (imageryFrame) { imageryFrame.dispose(); imageryFrame = null; }
  if (imageryFloat) { imageryFloat.dispose(); imageryFloat = null; }
  if (terrainGroup) {
    scene.remove(terrainGroup);
    terrainMesh.geometry.dispose(); terrainMesh.material.dispose();
    terrainGroup = terrainMesh = null;
  }
  if (waterMesh) { scene.remove(waterMesh); waterMesh.geometry.dispose(); waterMesh = null; }
  if (waterMat) {                       // kept (shader stays compiled); only drop its data references
    for (const k of ['tTerrain', 'tNeed', 'tWsurf', 'tFlags', 'tSea', 'tHoverMask']) if (waterMat.uniforms[k]) waterMat.uniforms[k].value = null;
    waterMat.uniforms.uHoverStrength.value = 0;
    waterMat.userData.dataset = null;
  }
  if (dataset) for (const t of Object.values(dataset.textures || {})) if (t && t.dispose) t.dispose();
  for (const pr of dateCache.values()) pr.then((d) => d.imagery && d.imagery.dispose()).catch(() => {});
  dateCache.clear();
  if (hoverMaskTex) hoverMaskTex.dispose();
  hoverMask = hoverMaskTex = hoverQueue = null;
  hoverCells = 0; hoverStrength = 0; hoverMaskOffset = NaN;
  selectedQueryPoint = null; statsQuery = null; groundDatum = null;
}

/**
 * Switch to another region without leaving the page: the world map stays on screen (a page load
 * would blank it while the scripts and the map engine start), a slim progress bar shows the load,
 * then the camera flies down into the new region.
 */
async function switchRegion(id, pre = prefetchRegion(id)) {
  if (switching || (dataset && id === registry.current.id)) { pendingSwitch = null; return; }
  switching = true;
  const canvas = renderer.domElement;
  let slow = 0;
  try {
    performance.mark('fv-swap');
    const reg = await pre.registry;
    const old = frameExtent();
    keptRegions.delete(id);                      // about to be the open region: never evicted while leaving the old one
    teardownRegion();
    canvas.style.opacity = '0';                  // the new scene fades in over the map once built
    registry = reg;
    AGENT_REGION_ID = registry.current.id;
    AGENT_DATA_FINGERPRINT = AGENT_REGION_ID + '-overview-v1';
    AGENT_SOURCE_SNAPSHOT_ID = registry.manifest.build || null;
    const m = registry.manifest;
    history.replaceState(null, '', regionUrl(id, { arrive: false }));
    document.title = `${m.ui.short} · ProVaS 3D demo`;
    // the local frame is centred on each region: move camera + target into the new frame
    const [l, b, r, t] = m.bounds, cx = (l + r) / 2, cy = (b + t) / 2;
    const dx = old.cx - cx, dz = cy - old.cy;
    camera.position.x += dx; camera.position.z += dz;
    controls.target.x += dx; controls.target.z += dz;
    controls.update();
    if (basemap && basemap.setExtent) basemap.setExtent({ ...old, cx, cy });
    // region display defaults, then the region's own UI
    Object.assign(state, VIEW_DEFAULTS);
    const view = m.view || {};
    for (const k of Object.keys(VIEW_DEFAULTS)) if (Number.isFinite(view[k])) state[k] = view[k];
    state.waterOffset = 0;
    if (regionPicker) regionPicker.dispose();
    ui.dispose();
    ui = createUI({ state, onChange, onAction, meta: null, region: m, regions: registry.regions,
                    currentRegion: registry.current.id, splash: false });
    regionPicker = createRegionPicker({ parent: ui.root, regions: registry.regions, currentId: registry.current.id,
                                        onPick: pickRegion });
    uiMode = null;
    ui.root.classList.toggle('fv-ui--cinema', uiHidden.size > 0);   // the new UI starts hidden too
    // decode now that the camera has stopped; a slim bar only if this takes noticeably long
    const progress = () => setStatus('Loading ' + (m.ui.short || id), pre.progress);
    if (!pre.kept) slow = setTimeout(() => { progress(); pre.onProgress = progress; }, 400);
    await pre.files;
    prefetch = null;
    const kept = pre.kept;
    const ds = kept ? kept.dataset : await loadDataset(renderer, () => {}, m);
    await loadRegionData({ preloaded: ds, deferContext: true, coarse: true, layers: kept && kept.layers });
    if (pre.meshes) await refineRegionMesh(regionToken, pre.meshes);
    clearTimeout(slow);
    pre.onProgress = null;
    syncUniforms(); syncContextLayers();
    setStatus(null);
    onResize();
    await frame(); await frame();                // first frames render (and compile) while hidden
    canvas.style.opacity = '1';
    if (home) home.retirePoster();
    pendingSwitch = null;
    hideUi('switch', false);                     // the new interface fades in with the scene
    performance.mark('fv-swapped');
    const token = regionToken;
    setTimeout(() => whenSettled(() => refineRegionMesh(token)), 600);   // after the fade and landing
  } catch (err) {
    console.error('[region-switch]', err);
    pendingSwitch = null;
    hideUi('switch', false);
    location.href = regionUrl(id);              // fall back to a page load
  } finally {
    clearTimeout(slow);
    pre.onProgress = null;
    releaseAssets();
    switching = false;
    controls.enabled = true;
  }
}

/* ------------------------------------------------------------------ series regions */

const dateCache = new Map();          // date -> Promise<{ layer, imagery }>, least recently used first
let dateRequest = 0;                  // newest showDate(); older ones never reach the scene
function loadDate(date) {
  const hit = dateCache.get(date);
  if (hit) { dateCache.delete(date); dateCache.set(date, hit); }
  else {
    const m = registry.manifest;
    dateCache.set(date, Promise.all([
      decodeSeriesDateAsync(m, dataset.meta, dataset.arrays.terrain, date),
      loadColorTexture(dateImageryUrl(m, date), renderer).catch(() => null),
    ]).then(([layer, imagery]) => ({ layer, imagery })));
    dateCache.get(date).catch(() => dateCache.delete(date));       // a failed date can be tried again
    while (dateCache.size > 3) {                 // the shown date + its two prefetched neighbours
      const [old, pr] = dateCache.entries().next().value;
      if (old === dataset.date) { dateCache.delete(old); dateCache.set(old, pr); continue; }
      dateCache.delete(old);
      pr.then((v) => v.imagery && v.imagery !== dataset.textures.tBasemap && v.imagery.dispose()).catch(() => {});
    }
  }
  return dateCache.get(date);
}

/** The small framed image follows the slider at once (25 KB each); the scene waits for it to stop. */
function previewDate(date) {
  if (imageryFrame) imageryFrame.show(date, framedImageUrl(date), { full: dateImageryUrl(registry.manifest, date) });
}

/** Show a date in the scene. Resolves to false if a newer date or another region replaced it. */
async function showDate(date) {
  const mine = ++dateRequest, token = regionToken;
  const stale = () => mine !== dateRequest || token !== regionToken;
  previewDate(date);
  const { layer, imagery } = await loadDate(date);
  if (stale()) return false;
  applySeriesDate(dataset, layer);
  if (imagery && terrainMesh) {
    const old = dataset.textures.tBasemap, recompile = !old;
    dataset.textures.tBasemap = imagery;
    terrainMesh.material.map = imagery;
    if (recompile) terrainMesh.material.needsUpdate = true;
    if (old && old !== imagery) disposeUnlessCached(old);
  }
  statsQuery = buildStatsIndex(dataset.arrays, dataset.meta);
  if (ui.scrubVisible) warmStats();
  legendDirty = true;
  updateStats();
  contextFloodDirty = true;
  updateSelectedQuery(false);
  // warm the neighbours so stepping through the timeline does not wait on the network
  const ds = dataset.meta.dates.map((d) => d.date), i = ds.indexOf(date);
  setTimeout(() => { if (!stale()) for (const k of [i - 1, i + 1]) if (ds[k]) loadDate(ds[k]); }, 300);
  return true;
}

/** Free a replaced drape texture that no cached date holds (the region's first one is not cached). */
async function disposeUnlessCached(texture) {
  const kept = await Promise.all([...dateCache.values()].map((p) => p.then((v) => v.imagery).catch(() => null)));
  if (!kept.includes(texture) && dataset.textures.tBasemap !== texture) texture.dispose();
}

/** The image frame shows the small timeline copy, upscaled (the user: it need not be sharp). */
function framedImageUrl(date) {
  const m = registry.manifest, f = m.series.files;
  return dateBaseUrl(m, date) + (f.thumb || f.imagery) + (m.assetQuery || '');
}

async function initSeries() {
  const m = registry.manifest;
  if (!dataset.truth) {
    const res = await fetch(new URL(m.series.truth, m.baseUrl), { cache: 'no-cache' });
    dataset.truth = res.ok ? await res.json() : { lakes: m.series.lakes, start: m.series.default };
  }
  const truth = dataset.truth;
  // satellite images are north-up; turn them (in quarter turns) the way the opening 3D view faces
  const heading = (m.view && m.view.camera && m.view.camera.heading_deg) || 0;
  const turn = (Math.round(((360 - heading) % 360) / 90) % 4) * 90;
  if (m.series.files.imagery) {
    imageryFrame = createImageryFrame({ mount: ui.zones.br, rotate: turn, onSize: () => imageryFloat && imageryFloat.fit() });
    // a floating window (drag by its title, resize from the corner; remembered across visits)
    imageryFloat = makeFloating(imageryFrame.el, {
      parent: ui.root, handle: imageryFrame.el.querySelector('.fv-imgframe-head'), key: 'imagery-frame',
      anchor: { right: 14, top: innerWidth > 860 ? 88 : 104 }, width: Math.min(380, Math.max(240, Math.round(innerWidth * 0.34))), minWidth: 200, maxWidth: 900, maxBottom: () => cardsBelow(imageryFrame.el),
    });
    const d0 = dataset.date || m.series.default;
    imageryFrame.show(d0, framedImageUrl(d0), { full: dateImageryUrl(m, d0) });
  }
  ui.setScrubVisible(false);       // storage series: the date is the control; the water-level scenario is opt-in
  const thumbUrl = m.series.files.thumb ? (d) => dateBaseUrl(m, d) + m.series.files.thumb + (m.assetQuery || '') : null;
  timeline = createTimeline({ mount: ui.zones.bc, manifest: m, meta: dataset.meta, truth,
                              initialDate: dataset.date || m.series.default, onDate: showDate, onPreview: previewDate,
                              thumbUrl, thumbRotate: turn,
                              levelToggle: { get: () => ui.scrubVisible, set: (on) => { ui.setScrubVisible(on); if (on) warmStats(); fitImagery(); } } });
  fitImagery();
}

function fitImagery() { requestAnimationFrame(() => { if (imageryFloat) imageryFloat.fit(); }); }

/** Top edge (px) of the bottom cards a floating window at the right side must stay above. */
function cardsBelow(panel) {
  const p = panel.getBoundingClientRect();
  let top = innerHeight - 40;
  for (const el of ui.root.querySelectorAll('.fv-legend, .fv-zone--bc > *')) {
    const r = el.getBoundingClientRect();
    if (r.height && r.left < p.right && r.right > p.left - 8) top = Math.min(top, r.top);
  }
  return top - 10;
}

/**
 * Elevation (m) at which the world map is drawn under the local scene. A coastal region keeps the
 * map at sea level (its ocean is the map's ocean). An inland region uses the median ground height
 * along its footprint edge; otherwise a basin at 60 m AHD hangs 60 m x exaggeration (1.8 km at
 * 30x) above the map.
 */
const EDGE_FEATHER_M = 1200;          // width of the edge taper, metres of map (see terrain.js edgeUniforms)

/** The region meets the world map at groundDatum: taper its displayed heights to it at the edge. */
function setupEdgeTaper() {
  const { grid, arrays } = dataset;
  groundDatum = footprintEdgeElevation(dataset);
  const cell = Math.max(grid.EW / grid.nx, grid.EH / grid.ny);
  const f = computeEdgeFactor(arrays.flags, grid.nx, grid.ny, Math.max(2, EDGE_FEATHER_M / cell));
  if (edgeUniforms.tEdge.value) edgeUniforms.tEdge.value.dispose();
  edgeUniforms.tEdge.value = makeDataTexture(f, grid.nx, grid.ny, THREE.LinearFilter);
  edgeUniforms.uEdgeDatum.value = groundDatum;
  edgeUniforms.uEdgeOn.value = 1;
}

function footprintEdgeElevation({ arrays, grid }) {
  const { terrain, flags } = arrays;
  const { nx, ny } = grid;
  const step = Math.max(1, Math.round(Math.max(nx, ny) / 1024));
  const inside = (i, j) => i >= 0 && j >= 0 && i < nx && j < ny && !(flags[j * nx + i] & FLAG_OUT);
  const vals = [];
  for (let j = 0; j < ny; j += step) {
    for (let i = 0; i < nx; i += step) {
      if (flags[j * nx + i] & FLAG_SEA_BIT) return 0;
      if (!inside(i, j)) continue;
      if (inside(i - step, j) && inside(i + step, j) && inside(i, j - step) && inside(i, j + step)) continue;
      vals.push(terrain[j * nx + i]);
    }
  }
  if (!vals.length) return 0;
  vals.sort((a, b) => a - b);
  return vals[vals.length >> 1];
}

function floodCentre() {
  const { arrays, grid } = dataset;
  const { nx, ny, EW, EH } = grid;
  let sx = 0, sz = 0, n = 0;
  for (let iz = 0; iz < ny; iz += 4) {
    for (let ix = 0; ix < nx; ix += 4) {
      const f = arrays.flags[iz * nx + ix];
      if ((f & 1) && !(f & 2) && !(f & 4)) {
        sx += ((ix + 0.5) / nx - 0.5) * EW;
        sz += ((iz + 0.5) / ny - 0.5) * EH;
        n++;
      }
    }
  }
  return n ? new THREE.Vector3(sx / n, 0, sz / n) : new THREE.Vector3();
}

/**
 * Opening view of a region from manifest.view.camera, in map terms: heading_deg = compass direction
 * the camera looks (0 north, 90 east), tilt_deg = from straight down, range_km = camera to target,
 * shift_km = target moved toward the viewer from the footprint centre (keeps the scene above the
 * bottom panels). Null when the region does not set one.
 */
function regionCameraPose(m = registry && registry.manifest, ext = dataset && dataset.meta.extent) {
  const cam = m && m.view && m.view.camera;
  if (!cam || !ext) return null;
  const D = Math.PI / 180, b = ((cam.heading_deg || 0) + 180) * D;    // bearing target -> camera
  const ex = Math.sin(b), ez = -Math.cos(b);                           // +x east, +z south
  const shift = (cam.shift_km || 0) * 1000;
  // target: target_lonlat if given, else the footprint centre; expressed in the frame `ext`
  const [l, bt, r, t] = m.bounds;
  const [mx, my] = cam.target_lonlat ? mercator(cam.target_lonlat[0], cam.target_lonlat[1]) : [(l + r) / 2, (bt + t) / 2];
  const x0 = mx - ext.cx, z0 = ext.cy - my;
  return { x: x0 + ex * shift, z: z0 + ez * shift, dist: (cam.range_km || 60) * 1000,
           polar: THREE.MathUtils.clamp((cam.tilt_deg ?? 45) * D, 1e-4, 1.5), az: Math.atan2(ex, ez) };
}

function frameToFlood(animate = false) {
  const pose = regionCameraPose();
  if (pose) {
    if (animate && controls) { flyTo(pose); return; }
    applyPose(pose);
    if (controls) controls.update();
    return;
  }
  const c = floodCentre();
  const pos = new THREE.Vector3(c.x - 11000, 17000, c.z + 23000);
  if (animate && controls) { flyTo(poseOf(pos, c)); return; }
  camera.position.copy(pos);
  camera.lookAt(c);
  if (controls) { controls.target.copy(c); controls.update(); }
}

/* ---------------------------------------------------------------- camera flights
 * A pose is a ground target (x, z), a range `dist`, a polar angle from vertical and an azimuth.
 * Flights follow van Wijk & Nuij (2003), "Smooth and efficient zooming and panning": the camera
 * rises while it pans and comes down at the destination, at a perceptually constant speed, with
 * view width w ∝ range. Pitch and heading are eased alongside.
 */
const FLIGHT_RHO = 1.4;
function poseOf(pos, tgt) {
  const off = pos.clone().sub(tgt);
  const dist = off.length();
  return { x: tgt.x, z: tgt.z, dist, polar: Math.acos(THREE.MathUtils.clamp(off.y / dist, -1, 1)),
           az: Math.atan2(off.x, off.z) };
}
function applyPose(p) {
  const sp = Math.sin(p.polar);
  const tgt = new THREE.Vector3(p.x, 0, p.z);
  camera.position.set(p.x + p.dist * sp * Math.sin(p.az), p.dist * Math.cos(p.polar), p.z + p.dist * sp * Math.cos(p.az));
  camera.lookAt(tgt);
  if (controls) controls.target.copy(tgt);
}
function flyTo(end, onDone) {
  const start = poseOf(camera.position, controls.target);
  const w0 = start.dist, w1 = end.dist, r2 = FLIGHT_RHO * FLIGHT_RHO;
  const dx = end.x - start.x, dz = end.z - start.z, u1 = Math.hypot(dx, dz);
  let S, path;
  if (u1 < 1e-6 * Math.max(w0, w1)) {                      // pure zoom
    const k = w1 < w0 ? -1 : 1;
    S = Math.abs(Math.log(w1 / w0)) / FLIGHT_RHO;
    path = (s) => ({ u: 0, w: w0 * Math.exp(k * FLIGHT_RHO * s) });
  } else {
    const b0 = (w1 * w1 - w0 * w0 + r2 * r2 * u1 * u1) / (2 * w0 * r2 * u1);
    const b1 = (w1 * w1 - w0 * w0 - r2 * r2 * u1 * u1) / (2 * w1 * r2 * u1);
    const r0 = Math.log(Math.sqrt(b0 * b0 + 1) - b0), r1 = Math.log(Math.sqrt(b1 * b1 + 1) - b1);
    S = (r1 - r0) / FLIGHT_RHO;
    path = (s) => ({
      u: w0 / r2 * (Math.cosh(r0) * Math.tanh(FLIGHT_RHO * s + r0) - Math.sinh(r0)) / u1,
      w: w0 * Math.cosh(r0) / Math.cosh(FLIGHT_RHO * s + r0),
    });
  }
  let dAz = end.az - start.az;
  dAz = Math.atan2(Math.sin(dAz), Math.cos(dAz));           // shortest turn
  tour = null;
  flight = { start, end, S, path, dAz, dx, dz, t: 0, dur: THREE.MathUtils.clamp(0.42 * S, 0.6, 2.25), onDone };
  if (!(S > 0) || !Number.isFinite(S)) { applyPose(end); flight = null; if (onDone) onDone(); }
}
function stepFlight(dt) {
  const f = flight;
  f.t = Math.min(1, f.t + dt / f.dur);
  const e = f.t * f.t * (3 - 2 * f.t);                      // ease in/out along the path
  const { u, w } = f.path(e * f.S);
  const ang = f.t < 1 ? e : 1;
  applyPose({ x: f.start.x + f.dx * u, z: f.start.z + f.dz * u, dist: w,
              polar: f.start.polar + (f.end.polar - f.start.polar) * ang, az: f.start.az + f.dAz * ang });
  if (f.t >= 1) { applyPose(f.end); flight = null; if (f.onDone) f.onDone(); }
}

function frameMapBounds(bounds, animate = true) {
  const [west, south, east, north] = bounds;
  const [x0, y0] = mercator(west, south), [x1, y1] = mercator(east, north);
  const ext = frameExtent();
  const x = (x0 + x1) / 2 - ext.cx;
  const z = ext.cy - (y0 + y1) / 2;
  const distance = Math.max((y1 - y0), (x1 - x0) / camera.aspect)
    / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)) * 1.15;
  tour = null;
  state.autoRotate = false;
  state.showBasemap = true;
  ui.setBasemapStatus('Global basemap');
  if (basemap) basemap.setVisible(true); else ensureBasemap();
  const end = { x, z, dist: distance, polar: 1e-6, az: 0 };
  if (animate) flyTo(end); else { applyPose(end); controls.update(); }
  ui.refresh();
}

function regionLabelFromId(regionId) {
  if (typeof regionId !== 'string' || !regionId.startsWith('kempsey-dz')) return null;
  const match = /-r(\d+)$/.exec(regionId);
  return match ? Number(match[1]) : null;
}

function regionBoundsForId(regionId) {
  const label = regionLabelFromId(regionId);
  if (!regionId.includes(`-dz${(Math.round(state.waterOffset * 100) / 100).toFixed(2).replace('-', 'm').replace('.', 'p')}-`)) return null;
  if (!Number.isSafeInteger(label) || label <= 0) return null;
  const index = buildAgentRegionIndex(state.waterOffset);
  if (!index) return null;
  const region = index.regions.find((item) => item.label === label);
  if (!region) return null;
  return region;
}

const agentRegionIndexCache = new Map();

function buildAgentRegionIndex(offset) {
  const cacheKey = `${AGENT_DATA_FINGERPRINT}:${Number(offset).toFixed(4)}`;
  if (agentRegionIndexCache.has(cacheKey)) return agentRegionIndexCache.get(cacheKey);
  const { arrays, grid, meta } = dataset;
  const { nx, ny } = grid;
  const labels = new Int32Array(nx * ny);
  const queue = new Int32Array(nx * ny);
  const regions = [];
  const wet = (i) => isAgentFloodCell(arrays.flags[i], arrays.need[i], offset);
  for (let iz = 0; iz < ny; iz++) {
    for (let ix = 0; ix < nx; ix++) {
      const start = iz * nx + ix;
      if (labels[start] || !wet(start)) continue;
      const label = regions.length + 1;
      let head = 0, tail = 0;
      queue[tail++] = start;
      labels[start] = label;
      const region = { label, cells: [], minX: Infinity, minZ: Infinity, maxX: -Infinity, maxZ: -Infinity };
      while (head < tail) {
        const i = queue[head++];
        const x = i % nx, z = Math.floor(i / nx);
        region.cells.push(i);
        const px = ((x + 0.5) / nx - 0.5) * grid.EW;
        const pz = ((z + 0.5) / ny - 0.5) * grid.EH;
        region.minX = Math.min(region.minX, px); region.maxX = Math.max(region.maxX, px);
        region.minZ = Math.min(region.minZ, pz); region.maxZ = Math.max(region.maxZ, pz);
        if (x > 0 && !labels[i - 1] && wet(i - 1)) { labels[i - 1] = label; queue[tail++] = i - 1; }
        if (x + 1 < nx && !labels[i + 1] && wet(i + 1)) { labels[i + 1] = label; queue[tail++] = i + 1; }
        if (z > 0 && !labels[i - nx] && wet(i - nx)) { labels[i - nx] = label; queue[tail++] = i - nx; }
        if (z + 1 < ny && !labels[i + nx] && wet(i + nx)) { labels[i + nx] = label; queue[tail++] = i + nx; }
      }
      regions.push(region);
    }
  }
  const result = { labels, regions };
  agentRegionIndexCache.set(cacheKey, result);
  return result;
}

function clearAgentHighlight(clearPointer = false) {
  agentHighlightRegionId = null;
  agentHighlightMode = null;
  agentHighlightStartedAt = 0;
  agentHighlightExpiresAt = 0;
  if (hoverMask) {
    hoverMask.fill(0);
    if (hoverMaskTex) hoverMaskTex.needsUpdate = true;
  }
  hoverCells = 0;
  hoverActive = false;
  hoverStrength = 0;
  if (waterMat) waterMat.uniforms.uHoverStrength.value = 0;
  if (clearPointer) hoverNdc = null;
}

function setAgentHighlight(region, mode = 'persistent') {
  if (!region || !region.cells || !region.cells.length) return false;
  if (!hoverMask) {
    hoverMask = new Uint8Array(dataset.grid.nx * dataset.grid.ny);
    hoverQueue = new Int32Array(dataset.grid.nx * dataset.grid.ny);
  } else hoverMask.fill(0);
  for (const index of region.cells) hoverMask[index] = 255;
  hoverCells = region.cells.length;
  if (!hoverMaskTex) {
    hoverMaskTex = new THREE.DataTexture(hoverMask, dataset.grid.nx, dataset.grid.ny, THREE.RedFormat, THREE.UnsignedByteType);
    hoverMaskTex.magFilter = THREE.LinearFilter;
    hoverMaskTex.minFilter = THREE.LinearFilter;
    hoverMaskTex.wrapS = hoverMaskTex.wrapT = THREE.ClampToEdgeWrapping;
    hoverMaskTex.generateMipmaps = false;
    waterMat.uniforms.tHoverMask.value = hoverMaskTex;
  }
  hoverMaskTex.needsUpdate = true;
  hoverMaskOffset = state.waterOffset;
  hoverActive = true;
  hoverStrength = 1;
  waterMat.uniforms.uHoverStrength.value = 1;
  agentHighlightRegionId = region.regionId || agentHighlightRegionId;
  agentHighlightMode = mode === 'pulse' ? 'pulse' : 'persistent';
  agentHighlightStartedAt = performance.now() / 1000;
  agentHighlightExpiresAt = agentHighlightMode === 'pulse' ? agentHighlightStartedAt + AGENT_FOCUS_HIGHLIGHT_SECONDS : Infinity;
  return true;
}

function getAgentActionState() {
  const entries = [...agentActionHistory.values()];
  return entries.length ? entries[entries.length - 1] : null;
}

function setAgentViewGeneration(value) {
  if (!Number.isSafeInteger(value) || value <= 0) return false;
  if (agentViewGenerationReady && value < agentViewGenerationValue) return false;
  if (value > agentViewGenerationValue) {
    agentSceneRevisionValue = 0;
    agentSceneRevisionReady = false;
    agentActionHistory.clear();
  }
  agentViewGenerationValue = value;
  agentViewGenerationReady = true;
  return true;
}

function setAgentSceneRevision(value) {
  if (!Number.isSafeInteger(value) || value < 0) return false;
  if (agentSceneRevisionReady && value < agentSceneRevisionValue) return false;
  agentSceneRevisionValue = value;
  agentSceneRevisionReady = true;
  return true;
}

function focusAgentRegion(region) {
  const centerX = (region.minX + region.maxX) * 0.5;
  const centerZ = (region.minZ + region.maxZ) * 0.5;
  const span = Math.max(region.maxX - region.minX, region.maxZ - region.minZ, 500);
  const distance = Math.min(120000, Math.max(300, span / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)) * 1.45));
  const azimuth = new THREE.Vector3().subVectors(camera.position, controls.target);
  azimuth.y = 0;
  if (azimuth.lengthSq() < 1) azimuth.set(-1, 0, 1);
  azimuth.normalize();
  const target = new THREE.Vector3(centerX, 0, centerZ);
  const position = target.clone().add(azimuth.multiplyScalar(distance));
  position.y = Math.max(distance * 0.72, 900);
  camera.position.copy(position);
  camera.lookAt(target);
  controls.target.copy(target);
  controls.update();
  return { position: camera.position.toArray(), target: controls.target.toArray() };
}

function applyAgentAction(request) {
  const action = request && request.action;
  const regionId = action && action.regionId;
  const expectedRevision = request && request.expectedSceneRevision;
  if (!request || typeof request.actionId !== 'string' || request.actionId.length === 0 || request.actionId.length > 128 || !action || typeof action.kind !== 'string' || typeof regionId !== 'string' || regionId.length === 0 || regionId.length > 256) return { ok: false, code: 'bad_action', message: 'action envelope is invalid' };
  if (!agentViewGenerationReady || !agentSceneRevisionReady) return { ok: false, code: 'viewer_protocol_not_ready', message: 'viewer action protocol handshake is incomplete' };
  if (request.viewGeneration !== agentViewGenerationValue) return { ok: false, code: 'stale_view_generation', message: 'viewer generation no longer matches' };
  if (request.sourceCommit !== undefined && request.sourceCommit !== AGENT_SOURCE_COMMIT) return { ok: false, code: 'stale_data', message: 'source commit no longer matches' };
  if (request.sourceSnapshotId !== undefined && request.sourceSnapshotId !== AGENT_SOURCE_SNAPSHOT_ID) return { ok: false, code: 'stale_data', message: 'source snapshot no longer matches' };
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== agentSceneRevision()) return { ok: false, code: 'stale_scene', message: 'scene revision no longer matches' };
  const expectedFingerprint = request.expectedDataFingerprint;
  if (typeof expectedFingerprint !== 'string' || expectedFingerprint.length === 0 || expectedFingerprint !== agentDataFingerprint()) return { ok: false, code: 'stale_data', message: 'data fingerprint no longer matches' };
  const fingerprint = JSON.stringify({ actionId: request.actionId, action, expectedRevision, expectedFingerprint });
  const previous = agentActionHistory.get(request.actionId);
  if (previous) {
    if (previous.fingerprint !== fingerprint) return { ok: false, code: 'action_id_reuse', message: 'actionId was reused with different parameters' };
    return { ok: true, value: previous.result };
  }
  if (action.kind !== 'focus_region' && action.kind !== 'highlight_region') return { ok: false, code: 'unsupported_action', message: 'unsupported viewer action' };
  const region = regionBoundsForId(regionId);
  if (!region) return { ok: false, code: 'unknown_region', message: 'regionId is not present at the current water level' };
  region.regionId = regionId;
  let cameraResult = null;
  if (action.kind === 'highlight_region') {
    if (!setAgentHighlight(region, 'persistent')) return { ok: false, code: 'highlight_failed', message: 'could not create highlight mask' };
  } else {
    cameraResult = focusAgentRegion(region);
    if (!setAgentHighlight(region, 'pulse')) return { ok: false, code: 'highlight_failed', message: 'could not create temporary focus highlight' };
  }
  render();
  const result = { status: 'applied', actionId: request.actionId, action, regionId, postCamera: cameraResult || { position: camera.position.toArray(), target: controls.target.toArray() }, highlightedCells: hoverCells, sceneRevision: agentSceneRevision(), dataFingerprint: agentDataFingerprint() };
  agentActionHistory.set(request.actionId, { fingerprint, result });
  while (agentActionHistory.size > 32) agentActionHistory.delete(agentActionHistory.keys().next().value);
  return { ok: true, value: result };
}

function agentSceneRevision() {
  return agentSceneRevisionValue;
}

function agentDataFingerprint() {
  return AGENT_DATA_FINGERPRINT;
}

function topView() {
  const c = floodCentre();
  camera.position.set(c.x, 34000, c.z + 0.01);
  camera.lookAt(c);
  if (controls) { controls.target.copy(c); controls.update(); }
}

/** F / "Fly tour": orbit the region from its opening view (js/camera/tour.js). */
function hideUi(reason, on) {
  if (on) uiHidden.add(reason); else uiHidden.delete(reason);
  if (ui) ui.root.classList.toggle('fv-ui--cinema', uiHidden.size > 0);
}

function stopTour() { tour = null; flight = null; }

function startTour() {
  if (tourActive) { stopTour(); return; }            // F again stops it
  flight = null;
  tourActive = true;
  hideUi('tour', true);
  const start = regionCameraPose() || poseOf(camera.position, controls.target);
  const v = registry.manifest.view || {};
  // begin from where the camera is: fly to the opening view first, then tour
  flyTo(start, () => { tour = createTour(start, v.tour); });
}

function stepTour(dt) {
  const p = tour.step(dt);
  if (!p) { tour = null; return; }
  applyPose(p);
}

function saveScreenshot() {
  render();
  let canvas = renderer.domElement;
  if (basemap?.active && state.showBasemap) {
    basemap.render(true);
    const composite = document.createElement('canvas');
    composite.width = canvas.width; composite.height = canvas.height;
    const ctx = composite.getContext('2d');
    ctx.drawImage(basemap.canvas, 0, 0, composite.width, composite.height);
    ctx.drawImage(canvas, 0, 0);
    const font = Math.round(12 * renderer.getPixelRatio());
    ctx.font = `${font}px system-ui`;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, composite.height - font * 2, ctx.measureText(basemap.exportCredit).width + font, font * 2);
    ctx.fillStyle = '#17212a';
    ctx.fillText(basemap.exportCredit, font / 2, composite.height - font / 2);
    canvas = composite;
  }
  canvas.toBlob((blob) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${AGENT_REGION_ID}-flood-3d${dataset.date ? '_' + dataset.date : ''}_dz${state.waterOffset.toFixed(2)}m.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }, 'image/png');
}

/* ----------------------------------------------------------------- click-to-query */

/**
 * Height of the visible surface at world (x, z), in world units (i.e. exaggerated).
 * "Visible" means the water top where the cell is wet, the ground otherwise — clicking a
 * flooded paddock should report that paddock, not whatever the ray would have hit behind it.
 * Returns null outside the data footprint.
 */
function surfaceHeightAt(x, z) {
  const { arrays, grid, meta } = dataset;
  const flag = sampleNearest(arrays.flags, grid.nx, grid.ny, grid.EW, grid.EH, x, z);
  if (flag & FLAG_OUT) return null;
  const g = sampleRaster(arrays.terrain, grid.nx, grid.ny, grid.EW, grid.EH, x, z);
  if (!Number.isFinite(g)) return null;
  let top = g;
  if (flag & 2) {
    top = Math.max(g, 0);                                  // permanent sea, fixed at AHD 0
  } else {
    const nd = sampleRaster(arrays.need, grid.nx, grid.ny, grid.EW, grid.EH, x, z);
    if (Number.isFinite(nd) && isWetCell(flag, nd, state.waterOffset)) {
      const ws = meta.wsurfGrid;
      const W = sampleRaster(arrays.wsurf, ws.nx, ws.ny, grid.EW, grid.EH, x, z);
      if (Number.isFinite(W)) top = Math.max(g, W + state.waterOffset);
    }
  }
  return top * state.vertExag;
}

/**
 * Ray-march the heightfield instead of raycasting the mesh.
 *
 * `Raycaster.intersectObject` is brute force over the index buffer: at stride 1 that is
 * 4.3 M triangles and a measured **389 ms** of blocked main thread per click. The surface is
 * a heightfield, so marching the ray against it and bisecting the sign change costs a couple
 * of thousand bilinear samples — microseconds — and, unlike the mesh test, it sees the water
 * as well as the ground.
 */
function pickSurface(ndc) {
  const { grid } = dataset;
  const o = new THREE.Vector3(ndc.x, ndc.y, -1).unproject(camera);
  const dir = new THREE.Vector3(ndc.x, ndc.y, 1).unproject(camera).sub(o).normalize();

  // clip the ray to the XZ footprint so we never march across empty space
  const hx = grid.EW / 2, hz = grid.EH / 2;
  let t0 = 0, t1 = 1e9;
  const slab = (oc, dc, h) => {
    if (Math.abs(dc) < 1e-9) return (oc >= -h && oc <= h);
    let a = (-h - oc) / dc, b = (h - oc) / dc;
    if (a > b) { const s = a; a = b; b = s; }
    t0 = Math.max(t0, a); t1 = Math.min(t1, b);
    return true;
  };
  if (!slab(o.x, dir.x, hx) || !slab(o.z, dir.z, hz) || t1 <= t0) return null;

  const p = new THREE.Vector3();
  const diffAt = (t) => {
    p.copy(dir).multiplyScalar(t).add(o);
    const h = surfaceHeightAt(p.x, p.z);
    return h === null ? null : p.y - h;      // > 0 = above the surface
  };

  let tPrev = t0, dPrev = diffAt(t0);
  if (dPrev !== null && dPrev <= 0) return p.clone();     // camera already below ground
  // Step proportional to range, so the sampling stays roughly constant in screen space.
  for (let t = t0, guard = 0; t < t1 && guard < 4000; guard++) {
    t = Math.min(t1, t + Math.max(12, t * 0.004));
    const d = diffAt(t);
    if (d === null) { tPrev = t; dPrev = null; continue; }
    if (dPrev !== null && d <= 0) {
      let lo = tPrev, hi = t;                              // bisect the crossing
      for (let i = 0; i < 28; i++) {
        const mid = (lo + hi) * 0.5;
        const dm = diffAt(mid);
        if (dm === null || dm > 0) lo = mid; else hi = mid;
      }
      p.copy(dir).multiplyScalar(hi).add(o);
      return p.clone();
    }
    tPrev = t; dPrev = d;
  }
  return null;
}

function onPointerUp(ev) {
  // A drag is a camera move, not a query. Only a press that barely moved counts as a click.
  const s0 = pointerStart;
  pointerStart = null;
  if (ev.button !== 0 || !s0 || s0.b !== 0) return;
  if (Math.hypot(ev.clientX - s0.x, ev.clientY - s0.y) > 5) return;
  if (performance.now() - s0.t > 700 || !regionReady || uiMode !== 'scene') return;
  const rect = renderer.domElement.getBoundingClientRect();
  const ndc = new THREE.Vector2(
    ((ev.clientX - rect.left) / rect.width) * 2 - 1,
    -((ev.clientY - rect.top) / rect.height) * 2 + 1
  );
  const p = pickSurface(ndc);
  if (!p) { ui.setQuery(null); return; }

  selectedQueryPoint = { x: p.x, z: p.z };
  updateSelectedQuery(true);
}

function updateSelectedQuery(reveal) {
  if (!selectedQueryPoint) return;
  const { x, z } = selectedQueryPoint;
  const query = queryFloodDepth(dataset, x, z, state.waterOffset);
  ui.setQuery(query ? { ...query, ...worldToLonLat(dataset.meta, x, z) } : null, { reveal });
}
