/**
 * Map labels as HTML text over the basemap.
 *
 * Raster label tiles are drawn into the Cesium globe and resampled whenever the camera sits
 * between two tile zoom levels, so their text is soft most of the time. These labels are
 * ordinary DOM text placed at projected positions: the browser rasterises them at the
 * screen's own pixel density, so they are sharp at every scale.
 *
 * Which labels show is decided per frame from the camera height (each kind and rank has a
 * height window) and a greedy collision pass in priority order: countries, states, seas,
 * then places by rank and population.
 */

const KIND_ORDER = { country: 0, state: 1, sea: 2, place: 3 };

/** Highest camera (m) at which a place of this Natural Earth scalerank is labelled. */
function placeCeiling(rank) {
  if (rank <= 1) return 1.4e7;
  if (rank <= 3) return 7.0e6;
  if (rank <= 5) return 3.5e6;
  if (rank <= 7) return 1.6e6;
  return 8.0e5;
}

function visibleAt(l, h) {
  switch (l.k) {
    case 'country': return h >= 1.8e6 && l.r <= (h > 1.5e7 ? 2 : 5);
    case 'sea': return h >= 1.2e6 && l.r <= (h > 1.0e7 ? 1 : 3);
    case 'state': return h >= 2.5e5 && h <= 1.6e7;
    default: return h <= placeCeiling(l.r);
  }
}

function labelClass(l) {
  if (l.k !== 'place') return 'fv-ml fv-ml--' + l.k;
  return 'fv-ml fv-ml--place' + (l.r <= 1 ? ' fv-ml--major' : '');
}

export async function createMapLabels({ url, project, parent = document.body }) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('Map labels unavailable (HTTP ' + res.status + ')');
  const data = await res.json();
  const labels = data.labels
    .map((l) => ({ ...l, text: l.k === 'place' ? l.n : l.n.toUpperCase() }))
    .sort((a, b) => KIND_ORDER[a.k] - KIND_ORDER[b.k] || a.r - b.r || (b.p || 0) - (a.p || 0));

  const root = document.createElement('div');
  root.className = 'fv-maplabels';
  root.setAttribute('aria-hidden', 'true');
  parent.appendChild(root);

  // Elements are created lazily and kept; their measured size is cached on first layout.
  const els = new Map();
  function element(i) {
    let e = els.get(i);
    if (!e) {
      const l = labels[i];
      e = document.createElement('div');
      e.className = labelClass(l);
      e.textContent = l.text;
      e.style.visibility = 'hidden';
      root.appendChild(e);
      e._w = e.offsetWidth; e._h = e.offsetHeight;
      els.set(i, e);
    }
    return e;
  }

  let visible = false, lastKey = '';
  const shown = new Set();

  function hideAll() {
    for (const i of shown) els.get(i).style.visibility = 'hidden';
    shown.clear();
  }

  return {
    root,
    setVisible(v) {
      visible = !!v;
      root.hidden = !visible;
      if (!visible) { hideAll(); lastKey = ''; }
    },
    /**
     * @param {number} height    camera height above the map, metres
     * @param {string} cameraKey changes whenever the view changes; unchanged views skip the work
     * @param {() => Array<{x:number,y:number,w:number,h:number}>} obstacles screen rects labels avoid
     */
    update(height, cameraKey, obstacles = () => []) {
      if (!visible) return;
      const W = innerWidth, H = innerHeight;
      const key = cameraKey + '|' + W + 'x' + H;
      if (key === lastKey) return;
      lastKey = key;
      const placed = obstacles().map((o) => ({ x0: o.x - 4, y0: o.y - 4, x1: o.x + o.w + 4, y1: o.y + o.h + 4 }));
      const next = new Set();
      for (let i = 0; i < labels.length; i++) {
        const l = labels[i];
        if (!visibleAt(l, height)) continue;
        const p = project(l.lon, l.lat);
        if (!p || p[0] < -60 || p[0] > W + 60 || p[1] < -30 || p[1] > H + 30) continue;
        const e = element(i);
        // Places hang to the right of their dot; area names are centred on their point.
        const x = l.k === 'place' ? p[0] - 4 : p[0] - e._w / 2;
        const y = p[1] - e._h / 2;
        const r = { x0: x - 3, y0: y - 2, x1: x + e._w + 3, y1: y + e._h + 2 };
        if (r.x0 < 0 || r.y0 < 0 || r.x1 > W || r.y1 > H) continue;
        if (placed.some((q) => r.x0 < q.x1 && r.x1 > q.x0 && r.y0 < q.y1 && r.y1 > q.y0)) continue;
        placed.push(r);
        e.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
        e.style.visibility = 'visible';
        next.add(i);
      }
      for (const i of shown) if (!next.has(i)) els.get(i).style.visibility = 'hidden';
      shown.clear();
      for (const i of next) shown.add(i);
    },
    dispose() { root.remove(); els.clear(); shown.clear(); },
  };
}
