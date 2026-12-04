/**
 * mesh-worker.js — builds full-resolution terrain / water mesh arrays off the main thread.
 * Message in:  { id, kind: 'terrain', terrain, flags, grid, stride } | { id, kind: 'water', nx, ny, EW, EH }
 * Message out: { id, arrays } with the typed arrays transferred (no copy back).
 */
import { terrainArrays, waterArrays } from './mesh-arrays.js';

self.onmessage = (ev) => {
  const m = ev.data;
  try {
    const a = m.kind === 'terrain'
      ? terrainArrays(m.terrain, m.flags, m.grid, m.stride)
      : waterArrays(m.nx, m.ny, m.EW, m.EH);
    const transfer = Object.values(a).filter((v) => v && v.buffer).map((v) => v.buffer);
    self.postMessage({ id: m.id, arrays: a }, transfer);
  } catch (err) {
    self.postMessage({ id: m.id, error: String(err && err.message || err) });
  }
};
