/**
 * imagery-frame.js — a small framed view of the SELECTED date's satellite image (series regions).
 *
 * Mounted in a layout zone (main.js: bottom-right, above the depth legend). It shows the selected
 * date only (hovering the timeline does not change it; the hover card does that). The image is the
 * small timeline copy upscaled: the frame is ~270 css px, so a full-resolution image would only cost
 * bytes. The title and the image change together, when the new image has decoded, so they never
 * disagree; the newest request always wins.
 */

const fmtDate = (d) => new Date(Date.parse(d + 'T00:00:00Z'))
  .toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/**
 * @param {object} o
 * @param {HTMLElement} o.mount   zone to prepend the frame to
 * @param {string} [o.source]     image source line
 * @param {number} [o.rotate]     quarter turns clockwise (0/90/180/270) so the image is oriented like
 *                                the 3D view (e.g. a view looking west shows west at the top)
 * @returns {{ el: HTMLElement, show(date: string, url: string): void, dispose(): void }}
 */
export function createImageryFrame({ mount, source = 'Sentinel-2 · true colour', rotate = 0, onSize = () => {} }) {
  const root = document.createElement('details');
  root.className = 'fv-panel fv-imgframe';
  root.open = true;
  const head = document.createElement('summary');
  head.className = 'fv-imgframe-head';
  const title = document.createElement('span');
  title.className = 'fv-imgframe-title';
  const sub = document.createElement('span');
  sub.className = 'fv-imgframe-sub';
  sub.textContent = source;
  head.append(title, sub);
  const wrap = document.createElement('div');
  wrap.className = 'fv-imgframe-wrap';
  const img = document.createElement('canvas');       // drawn rotated (CSS rotation would not resize the box)
  img.className = 'fv-imgframe-img';
  img.setAttribute('role', 'img');
  img.setAttribute('aria-label', 'Satellite image of the selected date');
  const north = document.createElement('span');
  north.className = 'fv-imgframe-north';
  north.innerHTML = '<span>N</span>';
  north.style.transform = `rotate(${rotate}deg)`;
  north.title = 'North';
  wrap.append(img, north);
  root.append(head, wrap);
  const rot = ((Math.round(rotate / 90) % 4) + 4) % 4;
  function draw(im) {
    const w = im.naturalWidth, h = im.naturalHeight, swap = rot % 2 === 1;
    const aspect = img.height && img.width / img.height;
    img.width = swap ? h : w; img.height = swap ? w : h;
    if (Math.abs(aspect - img.width / img.height) > 0.01) requestAnimationFrame(onSize);
    const c = img.getContext('2d');
    c.save();
    c.translate(img.width / 2, img.height / 2);
    c.rotate(rot * Math.PI / 2);
    c.drawImage(im, -w / 2, -h / 2);
    c.restore();
  }
  mount.prepend(root);

  // ---- zoom / pan: wheel zooms about the cursor (1x .. MAX_ZOOM), drag pans, double-click resets.
  // The view (zoom + centre) is kept across dates, so one spot can be compared through time. Past
  // FULL_AT the date's full-resolution image replaces the small copy, so zooming really sharpens.
  const MAX_ZOOM = 8, MIN_ZOOM = 1, FULL_AT = 1.5;
  let z = 1, tx = 0, ty = 0;
  wrap.title = 'Scroll to zoom · drag to pan · double-click to reset';
  function clampPan() {
    const w = img.clientWidth, h = img.clientHeight;
    tx = Math.min(0, Math.max(w - w * z, tx));
    ty = Math.min(0, Math.max(h - h * z, ty));
  }
  function applyView() {
    clampPan();
    img.style.transform = z === 1 ? '' : `translate(${tx}px, ${ty}px) scale(${z})`;
    wrap.classList.toggle('fv-imgframe-wrap--zoomed', z > 1);
    if (z >= FULL_AT) loadFull();
  }
  wrap.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const r = img.getBoundingClientRect();
    const mx = ev.clientX - r.left + 0, my = ev.clientY - r.top + 0;   // cursor in the (transformed) image box
    const px = (mx) / z, py = (my) / z;                                // image point under the cursor
    const nz = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z * Math.exp(-ev.deltaY * 0.0015)));
    tx = tx + px * z - px * nz; ty = ty + py * z - py * nz;            // keep that point under the cursor
    z = nz;
    applyView();
  }, { passive: false });
  let drag = null;
  wrap.addEventListener('pointerdown', (ev) => {
    if (z === 1) return;
    drag = { x: ev.clientX, y: ev.clientY, tx, ty };
    wrap.setPointerCapture(ev.pointerId);
  });
  wrap.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    tx = drag.tx + ev.clientX - drag.x; ty = drag.ty + ev.clientY - drag.y;
    applyView();
  });
  const endDrag = () => { drag = null; };
  wrap.addEventListener('pointerup', endDrag);
  wrap.addEventListener('pointercancel', endDrag);
  wrap.addEventListener('dblclick', () => { z = 1; tx = ty = 0; applyView(); });

  let shown = null;      // url on screen
  let wanted = null;     // url most recently asked for (the only one allowed to land)
  let fullUrl = null, fullShown = null;
  function loadFull() {
    if (!fullUrl || fullShown === fullUrl) return;
    const url = fullUrl, im = new Image();
    fullShown = url;                                   // one request per date
    im.decoding = 'async';
    im.onload = () => { if (fullUrl === url) { draw(im); applyView(); } };
    im.src = url;
  }
  return {
    el: root,
    /** full: the date's full-resolution image, loaded only when zoomed in past FULL_AT */
    show(date, url, { full = null } = {}) {
      wanted = url;
      if (url === shown) { title.textContent = fmtDate(date); root.classList.remove('fv-imgframe--loading'); return; }
      root.classList.add('fv-imgframe--loading');
      const next = new Image();
      next.decoding = 'async';
      const land = () => {
        if (wanted !== url) return;                   // superseded while loading
        if (next.naturalWidth) draw(next);
        shown = url;
        fullUrl = full; fullShown = null;
        title.textContent = fmtDate(date);
        root.classList.remove('fv-imgframe--loading');
        applyView();                                  // keeps the zoom; fetches full res if zoomed
      };
      next.onload = land;
      next.onerror = land;
      next.src = url;
    },
    dispose() { wanted = null; fullUrl = null; root.remove(); },
  };
}
