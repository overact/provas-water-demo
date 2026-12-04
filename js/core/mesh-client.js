/**
 * mesh-client.js — ask the mesh worker for terrain / water arrays; falls back to building on the
 * main thread if module workers are unavailable. Returns the same objects mesh-arrays.js returns.
 */
import { terrainArrays, waterArrays } from './mesh-arrays.js';

let worker = null, seq = 0;
const pending = new Map();

function getWorker() {
  if (worker === false) return null;
  if (!worker) {
    try {
      worker = new Worker(new URL('./mesh-worker.js', import.meta.url), { type: 'module' });
      worker.onmessage = (ev) => {
        const p = pending.get(ev.data.id);
        if (!p) return;
        pending.delete(ev.data.id);
        if (ev.data.error) p.reject(new Error(ev.data.error)); else p.resolve(ev.data.arrays);
      };
      worker.onerror = () => {                       // e.g. module workers unsupported: use the page
        for (const p of pending.values()) p.fallback();
        pending.clear(); worker = false;
      };
    } catch (e) { worker = false; return null; }
  }
  return worker;
}

function run(msg, local) {
  const w = getWorker();
  if (!w) return Promise.resolve(local());
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject, fallback: () => resolve(local()) });
    w.postMessage({ id, ...msg });                   // terrain / flags are copied (structured clone)
  });
}

export function terrainArraysAsync(terrain, flags, grid, stride) {
  const g = { nx: grid.nx, ny: grid.ny, EW: grid.EW, EH: grid.EH };
  return run({ kind: 'terrain', terrain, flags, grid: g, stride }, () => terrainArrays(terrain, flags, g, stride));
}

export function waterArraysAsync(nx, ny, EW, EH) {
  return run({ kind: 'water', nx, ny, EW, EH }, () => waterArrays(nx, ny, EW, EH));
}
