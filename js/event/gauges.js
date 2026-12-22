/**
 * gauges.js — water-level gauge pins for an event region (manifest.gauges -> gauges.json, written by
 * the ProVaS export, webexport/gauges.py).
 *
 * Each gauge is a pin standing on the water at its position; clicking it opens a card with the
 * official record around the event (a line), the image time, and the ProVaS level at the gauge as a
 * point with its 90% CI. Display policy: ProVaS and the official record only, no differences/metrics.
 */

import * as THREE from 'three';
import { passWheel } from '../ui/pass-wheel.js';

const SVGNS = 'http://www.w3.org/2000/svg';
const T = (s) => Date.parse(s.replace('Z', ':00Z'));
const fmt = (v) => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(2));

function svg(tag, attrs, parent) {
  const e = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

/**
 * @param {object} o
 * @param {string} o.url                 gauges.json
 * @param {HTMLElement} o.pinParent      overlay the pins live in (full-screen, pointer-events none)
 * @param {HTMLElement} o.cardMount      zone for the open card
 * @param {(lon:number, lat:number) => {x:number, z:number}} o.toWorld
 * @param {() => number} o.exaggeration  current vertical exaggeration
 */
export async function createGaugePins(o) {
  const res = await fetch(o.url, { cache: 'no-cache' });
  if (!res.ok) throw new Error('gauges.json: HTTP ' + res.status);
  const doc = await res.json();
  const layer = el('div', 'fv-gauges');
  o.pinParent.appendChild(layer);
  const tImg = T(doc.imageTimeUtc);

  const card = el('section', 'fv-panel fv-gauge-card');
  card.hidden = true;
  o.cardMount.prepend(card);
  let open = null;

  const pins = doc.gauges.map((g) => {
    const b = el('button', 'fv-gauge-pin');
    b.type = 'button';
    b.title = g.name;
    b.append(el('span', 'fv-gauge-dot'), el('span', 'fv-gauge-label', g.short));
    b.addEventListener('click', (ev) => { ev.stopPropagation(); show(open === g ? null : g); });
    passWheel(b);
    layer.appendChild(b);
    const w = o.toWorld(g.lon, g.lat);
    return { g, b, x: w.x, z: w.z };
  });

  function show(g) {
    open = g;
    for (const p of pins) p.b.classList.toggle('fv-gauge-pin--on', p.g === g);
    card.hidden = !g;
    if (!g) return;
    card.replaceChildren();
    const head = el('div', 'fv-gauge-head');
    const close = el('button', 'fv-gauge-close', '×');
    close.type = 'button'; close.title = 'Close';
    close.addEventListener('click', () => show(null));
    head.append(el('div', 'fv-gauge-title', g.name), close);
    card.append(head, chart(g));
    const rows = el('div', 'fv-gauge-rows');
    const p = g.provas;
    rows.append(
      el('div', 'fv-gauge-row fv-gauge-row--truth', `Gauge at image time  ${fmt(g.gauge_at_image_m)} ${doc.datum}`),
      el('div', 'fv-gauge-row fv-gauge-row--est',
        p ? `ProVaS  ${fmt(p.est)} ${doc.datum} · 90% CI ${fmt(p.ci90[0])}–${fmt(p.ci90[1])}` : 'ProVaS —'),
      el('div', 'fv-gauge-src', doc.source));
    card.appendChild(rows);
  }

  function chart(g) {
    const W = 300, H = 120, P = { l: 34, r: 8, t: 8, b: 18 };
    const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'fv-gauge-chart' });
    const ts = g.record.t.map(T), vs = g.record.level_m;
    const lo0 = Math.min(...vs, g.provas ? g.provas.ci90[0] : Infinity);
    const hi0 = Math.max(...vs, g.provas ? g.provas.ci90[1] : -Infinity);
    const pad = Math.max(0.1, (hi0 - lo0) * 0.08), lo = lo0 - pad, hi = hi0 + pad;
    const t0 = ts[0], t1 = ts[ts.length - 1];
    const X = (t) => P.l + (t - t0) / (t1 - t0) * (W - P.l - P.r);
    const Y = (v) => H - P.b - (v - lo) / (hi - lo) * (H - P.t - P.b);
    const ax = svg('g', { class: 'fv-tl-axis' }, s);
    const step = [0.25, 0.5, 1, 2, 5].find((k) => (hi - lo) / k <= 5) || 10;
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) {
      svg('line', { x1: P.l, x2: W - P.r, y1: Y(v), y2: Y(v), class: 'fv-tl-grid' }, ax);
      svg('text', { x: P.l - 4, y: Y(v) + 3, 'text-anchor': 'end' }, ax).textContent = +v.toFixed(2);
    }
    for (let d = new Date(t0); d.getTime() <= t1; d.setUTCDate(d.getUTCDate() + 1)) {
      d.setUTCHours(0, 0, 0, 0);
      if (d.getTime() < t0) continue;
      const x = X(d.getTime());
      svg('line', { x1: x, x2: x, y1: P.t, y2: H - P.b, class: 'fv-tl-grid' }, ax);
      svg('text', { x: x + 2, y: H - 5 }, ax).textContent = d.getUTCDate();
    }
    let path = '';
    ts.forEach((t, i) => { path += (i ? 'L' : 'M') + X(t).toFixed(1) + ',' + Y(vs[i]).toFixed(1); });
    svg('path', { d: path, class: 'fv-tl-truth' }, s);
    svg('line', { x1: X(tImg), x2: X(tImg), y1: P.t, y2: H - P.b, class: 'fv-gauge-now' }, s);
    if (g.provas) {
      svg('line', { x1: X(tImg), x2: X(tImg), y1: Y(g.provas.ci90[0]), y2: Y(g.provas.ci90[1]), class: 'fv-tl-ci' }, s);
      svg('circle', { cx: X(tImg), cy: Y(g.provas.est), r: 3.6, class: 'fv-tl-pt fv-tl-pt--on' }, s);
    }
    svg('text', { x: 3, y: P.t + 8, class: 'fv-tl-unit' }, ax).textContent = 'm';
    const wrap = el('div', 'fv-gauge-chartwrap');
    wrap.appendChild(s);
    const lg = el('div', 'fv-tl-legend');
    lg.innerHTML = '<span class="fv-tl-k fv-tl-k--truth"></span>Gauge (MHL, 15 min)'
      + '<span class="fv-tl-k fv-tl-k--est"></span>ProVaS · 90% CI (image time, Mar 2021)';
    wrap.appendChild(lg);
    return wrap;
  }

  const v = new THREE.Vector3();
  let lastKey = '';
  return {
    /** project the pins; `visible` false hides them (map view, region loading) */
    update(camera, visible) {
      layer.hidden = !visible;
      if (!visible) { lastKey = ''; return; }
      const ex = o.exaggeration(), w = innerWidth, h = innerHeight;
      // only re-place the pins when the view changed (no per-frame style writes)
      const key = camera.matrixWorld.elements.join() + camera.projectionMatrix.elements[0] + ex + w + h;
      if (key === lastKey) return;
      lastKey = key;
      for (const p of pins) {
        v.set(p.x, (p.g.gauge_at_image_m || 0) * ex, p.z).project(camera);
        const on = v.z < 1 && Math.abs(v.x) < 1.05 && Math.abs(v.y) < 1.05;
        p.b.hidden = !on;
        if (on) p.b.style.transform = `translate(${((v.x + 1) / 2 * w).toFixed(1)}px, ${((1 - v.y) / 2 * h).toFixed(1)}px)`;
      }
    },
    dispose() { layer.remove(); card.remove(); },
  };
}
