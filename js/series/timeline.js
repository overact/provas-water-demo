/**
 * timeline.js — date picker + time-series chart for a "series" region.
 *
 * Chart rules (project display policy):
 *   - ProVaS estimates are POINTS with vertical 90% CI bars, never joined by lines (dates are sparse);
 *   - the truth is the continuous official daily gauge curve, drawn without marks; the legend names its source;
 *   - hovering a date shows that date's Sentinel-2 image beside the panel, so a viewer can check
 *     the water directly;
 *   - no error metrics are computed or shown.
 * Inputs: manifest.series (lakes, labels), meta.dates (public estimates), truth.json.
 */

const SVGNS = 'http://www.w3.org/2000/svg';
const DAY = 86400000;
const METRICS = {
  volume: { label: 'Volume', unit: 'GL', key: 'volume_gl', truth: 'volume_gl' },
  wse: { label: 'Water level', unit: 'm AHD', key: 'wse_m', truth: 'level_m' },
};

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function svg(tag, attrs = {}, parent) {
  const e = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}
const t = (d) => Date.parse(d + 'T00:00:00Z');
/** Volumes to about three figures, levels to the centimetre. */
const fmt = (v, metric = 'wse') => {
  if (v == null || !Number.isFinite(v)) return '—';
  return v.toFixed(metric === 'wse' ? 2 : Math.abs(v) >= 100 ? 0 : 1);
};
const TIP_MAX = 250, TIP_MIN = 160;   // px, width of the hover card
const SETTLE_MS = 140;              // a dragged slider loads the date it stops on, not every date it passes
const fmtDate = (d) => new Date(t(d)).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

export function createTimeline({ mount, manifest, meta, truth, initialDate, onDate, onPreview = null, thumbUrl = null, onHover = null,
                                thumbRotate = 0, levelToggle = null }) {
  const lakes = manifest.series.lakes;
  const labels = manifest.series.lakeLabels || {};
  const dates = meta.dates.map((d) => d.date);
  const byDate = new Map(meta.dates.map((d) => [d.date, d]));
  let lake = lakes[0], metric = 'volume', current = initialDate || dates[dates.length - 1];
  let request = 0, settle = 0, shown = current, playing = null;   // shown: the date the scene shows

  // ---- DOM -------------------------------------------------------------------------------
  const root = el('section', 'fv-panel fv-timeline');
  const head = el('div', 'fv-tl-head');
  const dateLbl = el('div', 'fv-tl-date');
  const nav = el('div', 'fv-tl-nav');
  const prev = el('button', 'fv-btn fv-tl-step', '‹');
  const play = el('button', 'fv-btn fv-tl-play', '▶');
  const next = el('button', 'fv-btn fv-tl-step', '›');
  prev.title = 'Previous date ( [ )'; next.title = 'Next date ( ] )'; play.title = 'Play through the dates';
  for (const b of [prev, play, next]) b.type = 'button';
  nav.append(prev, play, next);
  const lakeSel = el('select', 'fv-tl-select');
  const hasTruth = !!(truth.level_m || truth.volume_gl);       // ungauged lakes have no truth series
  for (const id of lakes.length > 1 ? [...lakes, 'total'] : lakes) {
    const o = el('option', null, id === 'total' ? 'All lakes (total)' : (labels[id] || id));
    o.value = id;
    lakeSel.appendChild(o);
  }
  const metricSel = el('select', 'fv-tl-select');
  for (const [id, m] of Object.entries(METRICS)) { const o = el('option', null, m.label); o.value = id; metricSel.appendChild(o); }
  lakeSel.setAttribute('aria-label', 'Lake'); metricSel.setAttribute('aria-label', 'Quantity');
  // small screens: the chart starts collapsed (date controls, readout and slider stay); a toggle opens it
  const chartToggle = el('button', 'fv-btn fv-tl-charttoggle', 'Chart');
  chartToggle.type = 'button';
  chartToggle.setAttribute('aria-expanded', 'false');
  head.append(dateLbl, nav, lakeSel, metricSel, chartToggle);
  // optional: a button that shows / hides the Δ water-level scrubber (levelToggle: { get(), set(on) })
  if (levelToggle) {
    const lv = el('button', 'fv-btn fv-tl-leveltoggle', 'Water level');
    lv.type = 'button';
    lv.title = 'Show the water-level slider';
    const sync = () => lv.setAttribute('aria-pressed', String(levelToggle.get()));
    lv.addEventListener('click', () => { levelToggle.set(!levelToggle.get()); sync(); });
    sync();
    head.appendChild(lv);
  }

  const chartBox = el('div', 'fv-tl-chart');
  const chart = svg('svg', { role: 'img', 'aria-label': 'Time series: ProVaS estimates with 90% CI and gauge truth' });
  chartBox.appendChild(chart);
  const tip = el('div', 'fv-tl-tip'); tip.hidden = true;   // card floats above the whole panel

  const slider = el('input', 'fv-tl-range');
  Object.assign(slider, { type: 'range', min: 0, max: dates.length - 1, step: 1 });
  slider.setAttribute('aria-label', 'Image date');
  const readout = el('div', 'fv-tl-readout');
  const legend = el('div', 'fv-tl-legend');
  legend.innerHTML = '<span class="fv-tl-key"><i class="fv-tl-k fv-tl-k--est"></i>ProVaS estimate · 90% CI</span>'
    + (hasTruth ? '<span class="fv-tl-key"><i class="fv-tl-k fv-tl-k--truth"></i><span class="fv-tl-source"></span></span>' : '<span>No gauge on this lake</span>')
    + '<span class="fv-tl-hint">Hover a date for its satellite image</span>';
  root.append(head, chartBox, slider, readout, legend, tip);
  mount.prepend(root);
  const small = typeof matchMedia === 'function' && matchMedia('(max-width: 760px), (max-height: 480px)').matches;
  const setChart = (open) => {
    root.classList.toggle('fv-tl--nochart', !open);
    chartToggle.setAttribute('aria-expanded', String(open));
    chartToggle.textContent = open ? 'Hide chart' : 'Chart';
    if (open) requestAnimationFrame(() => draw());
  };
  setChart(!small);
  chartToggle.addEventListener('click', () => setChart(root.classList.contains('fv-tl--nochart')));

  // ---- data access -----------------------------------------------------------------------
  function estimate(d) {
    const e = byDate.get(d);
    if (!e) return null;
    const m = METRICS[metric];
    const src = lake === 'total' ? e.total : e.lakes[lake];
    return src && src[m.key] ? src[m.key] : null;
  }
  function truthSeries() {
    const key = METRICS[metric].truth;
    const s = truth[key];
    if (!s) return [];
    const t0 = t(truth.start);
    const ids = lake === 'total' ? lakes : [lake];
    const n = s[ids[0]].length, out = [];
    for (let i = 0; i < n; i++) {
      let v = 0;
      for (const id of ids) { const x = s[id][i]; if (x == null) { v = null; break; } v += x; }
      out.push([t0 + i * DAY, v]);
    }
    return out;
  }
  function truthAt(d) {
    const s = truthSeries(), i = Math.round((t(d) - t(truth.start)) / DAY);
    return s[i] ? s[i][1] : null;
  }
  // ---- drawing ---------------------------------------------------------------------------
  let xs, ys, W = 0, H = 0;
  const PAD = { l: 44, r: 10, t: 8, b: 20 };
  function draw() {
    const box = chartBox.getBoundingClientRect();
    W = Math.max(200, box.width); H = 132;
    chart.setAttribute('viewBox', `0 0 ${W} ${H}`);
    chart.setAttribute('width', W); chart.setAttribute('height', H);
    chart.replaceChildren();
    const ts = truthSeries().filter(([, v]) => v != null);
    const est = dates.map((d) => [d, estimate(d)]).filter(([, e]) => e);
    if (metric === 'wse' && lake === 'total') {
      svg('text', { x: W / 2, y: H / 2, class: 'fv-tl-empty', 'text-anchor': 'middle' }, chart).textContent =
        'Water level is per lake — pick one lake';
      return;
    }
    const tmin = Math.min(t(dates[0]), ts.length ? ts[0][0] : Infinity) - 20 * DAY;
    const tmax = Math.max(t(dates[dates.length - 1]), ts.length ? ts[ts.length - 1][0] : -Infinity) + 20 * DAY;
    let vmin = Infinity, vmax = -Infinity;
    for (const [, v] of ts) { vmin = Math.min(vmin, v); vmax = Math.max(vmax, v); }
    for (const [, e] of est) { vmin = Math.min(vmin, e.ci90[0]); vmax = Math.max(vmax, e.ci90[1]); }
    const span = Math.max(vmax - vmin, metric === 'wse' ? 0.5 : 5);
    vmin -= span * 0.06; vmax += span * 0.06;
    xs = (x) => PAD.l + (x - tmin) / (tmax - tmin) * (W - PAD.l - PAD.r);
    ys = (v) => H - PAD.b - (v - vmin) / (vmax - vmin) * (H - PAD.t - PAD.b);

    // axes: y ticks + yearly x ticks
    const g = svg('g', { class: 'fv-tl-axis' }, chart);
    const step = niceStep((vmax - vmin) / 4);
    for (let v = Math.ceil(vmin / step) * step; v <= vmax; v += step) {
      svg('line', { x1: PAD.l, x2: W - PAD.r, y1: ys(v), y2: ys(v), class: 'fv-tl-grid' }, g);
      if (ys(v) > PAD.t + 14) svg('text', { x: PAD.l - 5, y: ys(v) + 3, 'text-anchor': 'end' }, g).textContent = +v.toFixed(2);   // clear of the unit
    }
    for (let y = new Date(tmin).getUTCFullYear() + 1; Date.UTC(y, 0, 1) < tmax; y++) {
      const x = xs(Date.UTC(y, 0, 1));
      svg('line', { x1: x, x2: x, y1: PAD.t, y2: H - PAD.b, class: 'fv-tl-grid' }, g);
      if (x + 30 <= W) svg('text', { x: x + 3, y: H - 6 }, g).textContent = y;      // no half-cut last year
    }
    svg('text', { x: 4, y: PAD.t + 8, class: 'fv-tl-unit' }, g).textContent = METRICS[metric].unit;

    // truth: the official daily gauge curve as published (gaps where it has no value)
    let path = '', pen = false;
    for (const [x, v] of truthSeries()) {
      if (v == null) { pen = false; continue; }
      path += (pen ? 'L' : 'M') + xs(x).toFixed(1) + ',' + ys(v).toFixed(1);
      pen = true;
    }
    svg('path', { d: path, class: 'fv-tl-truth' }, chart);
    // estimates: 90% CI bar + point, no connecting line
    const pts = svg('g', { class: 'fv-tl-est' }, chart);
    for (const [dd, e] of est) {
      const x = xs(t(dd));
      svg('line', { x1: x, x2: x, y1: ys(e.ci90[0]), y2: ys(e.ci90[1]), class: 'fv-tl-ci' }, pts);
      svg('circle', { cx: x, cy: ys(e.est), r: dd === current ? 4.6 : 2.6,
                      class: dd === current ? 'fv-tl-pt fv-tl-pt--on' : 'fv-tl-pt' }, pts);
    }
  }
  function niceStep(raw) {
    const p = 10 ** Math.floor(Math.log10(raw)), f = raw / p;
    return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * p;
  }

  function updateReadout() {
    dateLbl.textContent = fmtDate(current);
    slider.value = String(dates.indexOf(current));
    const e = estimate(current);
    const m = METRICS[metric];
    readout.replaceChildren();
    if (metric === 'wse' && lake === 'total') return;
    const est = el('span', 'fv-tl-est-val');
    est.textContent = e ? `ProVaS ${fmt(e.est, metric)} ${m.unit} · 90% CI ${fmt(e.ci90[0], metric)}–${fmt(e.ci90[1], metric)}` : 'ProVaS —';
    const tr = el('span', 'fv-tl-truth-val');
    tr.textContent = hasTruth ? `Gauge ${fmt(truthAt(current), metric)} ${m.unit}` : '';
    readout.append(est, tr);
  }

  // ---- interaction -----------------------------------------------------------------------
  /** Whose record the line is: per lake (truth.sources), all of them for the total. */
  const sourceLbl = legend.querySelector('.fv-tl-source');
  function updateSource() {
    if (!sourceLbl) return;
    const from = (lake === 'total' ? lakes : [lake]).map((id) => (truth.sources || {})[id]).filter(Boolean);
    sourceLbl.textContent = `Gauge (${[...new Set(from), 'daily'].join(', ')})`;
  }
  updateSource();

  /** Move the marker and the numbers to a date; the scene follows with load(). */
  function mark(d) { current = d; updateReadout(); draw(); }
  const setBusy = (on) => { root.classList.toggle('fv-tl--busy', on); root.setAttribute('aria-busy', String(on)); };
  async function load() {
    clearTimeout(settle); settle = 0;
    const d = current, mine = ++request;            // a newer request takes over the busy state
    if (d === shown) { setBusy(false); return; }
    setBusy(true);
    try { if (await onDate(d) !== false) shown = d; }
    catch (e) { console.warn('[timeline]', d, e.message); }
    finally { if (mine === request) setBusy(false); }
  }
  function select(d) {
    if (d) mark(d);
    return load();
  }
  function scrub(d) {
    stopPlay();
    if (!d || d === current) return;
    mark(d);
    if (onPreview) onPreview(d);
    clearTimeout(settle);
    settle = setTimeout(load, SETTLE_MS);
  }
  const PLAY_GAP_MS = 500;            // pause between frames once a date has loaded
  function stopPlay() {
    if (!playing) return;
    clearTimeout(playing); playing = null; play.textContent = '▶';
  }
  /** A date the viewer picked by hand: playback stops there. */
  const pick = (d) => { stopPlay(); return select(d); };
  const step = (k) => pick(dates[Math.max(0, Math.min(dates.length - 1, dates.indexOf(current) + k))]);
  prev.addEventListener('click', () => step(-1));
  next.addEventListener('click', () => step(1));
  slider.addEventListener('input', () => scrub(dates[+slider.value]));
  slider.addEventListener('change', () => { if (settle) load(); });       // released: no need to wait
  lakeSel.addEventListener('change', () => { lake = lakeSel.value; updateSource(); updateReadout(); draw(); });
  metricSel.addEventListener('change', () => { metric = metricSel.value; updateReadout(); draw(); });
  play.addEventListener('click', () => {
    if (playing) { stopPlay(); return; }
    play.textContent = '❚❚';
    const tick = async () => {
      const i = dates.indexOf(current);
      await select(dates[(i + 1) % dates.length]);
      if (playing) playing = setTimeout(tick, PLAY_GAP_MS);
    };
    playing = setTimeout(tick, 0);
  });
  function nearest(clientX) {
    const r = chart.getBoundingClientRect(), x = clientX - r.left;
    let best = null, bd = Infinity;
    for (const d of dates) { const dx = Math.abs(xs(t(d)) - x); if (dx < bd) { bd = dx; best = d; } }
    return bd < 14 ? best : null;
  }
  chart.addEventListener('click', (ev) => { const d = nearest(ev.clientX); if (d) pick(d); });
  // hover card to the left of the panel (narrow window: at the left screen edge, above it): the date's
  // satellite image + estimate + gauge, without covering the scene above the timeline
  const tipImg = el('img', 'fv-tl-tip-img'); tipImg.alt = ''; tipImg.decoding = 'async';
  if (thumbRotate) tipImg.style.transform = `rotate(${thumbRotate}deg)`;   // square box: a CSS turn is enough
  const tipHead = el('div', 'fv-tl-tip-head'), tipEst = el('div', 'fv-tl-tip-est'), tipGauge = el('div', 'fv-tl-tip-gauge');
  tip.append(tipHead, ...(thumbUrl ? [tipImg] : []), tipEst, tipGauge);
  let tipDate = null;
  chart.addEventListener('mousemove', (ev) => {
    const d = nearest(ev.clientX), e = d && estimate(d);
    if (!e) { if (tipDate && onHover) onHover(null); tip.hidden = true; tipDate = null; return; }
    if (d !== tipDate) {
      tipDate = d;
      if (onHover) onHover(d);
      const m = METRICS[metric];
      tipHead.textContent = `${fmtDate(d)} · Sentinel-2`;
      if (thumbUrl) tipImg.src = thumbUrl(d);
      tipEst.textContent = `ProVaS ${fmt(e.est, metric)} ${m.unit}\n90% CI ${fmt(e.ci90[0], metric)}–${fmt(e.ci90[1], metric)}`;
      tipGauge.textContent = hasTruth ? `Gauge ${fmt(truthAt(d), metric)} ${m.unit}` : '';
    }
    tip.hidden = false;
    const r = root.getBoundingClientRect(), gap = 10, edge = 8, room = r.left - gap - edge;
    const beside = room >= TIP_MIN, tw = beside ? Math.min(TIP_MAX, room) : TIP_MIN;
    tip.dataset.side = beside ? 'left' : 'above';
    tip.style.width = tw + 'px';
    tip.style.left = `${beside ? -tw - gap : edge - r.left}px`;
  });
  chart.addEventListener('mouseleave', () => { tip.hidden = true; if (tipDate && onHover) onHover(null); tipDate = null; });
  const onKey = (ev) => {
    if (ev.target && /INPUT|SELECT|TEXTAREA/.test(ev.target.tagName) && ev.target !== slider) return;
    if (ev.key === '[') step(-1); else if (ev.key === ']') step(1);
  };
  addEventListener('keydown', onKey);
  const ro = new ResizeObserver(() => draw());
  ro.observe(chartBox);

  lakeSel.value = lake; metricSel.value = metric;
  updateReadout(); draw();
  return {
    el: root,
    get date() { return current; },
    get playing() { return !!playing; },
    setDate: select,
    dispose() { ro.disconnect(); removeEventListener('keydown', onKey); clearTimeout(settle); if (playing) clearTimeout(playing); playing = null; root.remove(); },
  };
}
