/**
 * floating-panel.js — make any panel a floating window: drag it by its header, resize it (width
 * and height) from the corner grip, and keep where the user put it (localStorage, per panel key).
 * Until the user sets a height the panel sizes to its content; then it keeps that height and its
 * content fits inside (.fv-floating--sized in style.css). The panel is always kept inside the viewport. A header click that did not move still does what it did before
 * (e.g. a <summary> still collapses its <details>).
 *
 * Where the user has not placed it, fit() narrows it until it ends above maxBottom() (the cards below).
 *
 *   makeFloating(panel, { parent, handle, key, anchor: { right, top }, width, minWidth, maxWidth, minHeight })
 */

const MOVE_PX = 4;            // pointer travel before a press on the header counts as a drag

export function makeFloating(panel, { parent, handle, key, anchor = { right: 14, top: 88 }, width = 360, maxBottom = null,
                                      minWidth = 240, maxWidth = 820, minHeight = 160 } = {}) {
  panel.classList.add('fv-floating');
  parent.appendChild(panel);
  const grip = document.createElement('span');
  grip.className = 'fv-floating-grip';
  grip.title = 'Drag to resize';
  panel.appendChild(grip);

  const saved = (() => { try { return JSON.parse(localStorage.getItem('fv-float:' + key) || 'null'); } catch { return null; } })();
  let w = clamp(saved && saved.w || width, minWidth, maxWidth);
  let h = saved && saved.h ? saved.h : null;            // null: height follows the content
  let x = saved ? saved.x : innerWidth - anchor.right - w;
  let y = saved ? saved.y : anchor.top;

  function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }
  function place() {
    w = clamp(w, minWidth, Math.min(maxWidth, innerWidth - 16));
    x = clamp(x, 8 - w * 0.6, innerWidth - w * 0.4);                 // at least 40% stays on screen
    y = clamp(y, 8, innerHeight - 40);
    panel.style.left = Math.round(x) + 'px';
    panel.style.top = Math.round(y) + 'px';
    panel.style.width = Math.round(w) + 'px';
    if (h != null) h = clamp(h, minHeight, innerHeight - y - 8);
    panel.style.height = h == null ? '' : Math.round(h) + 'px';
    // as a variable too: content inside e.g. <details> cannot resolve a percentage of this height
    if (h == null) panel.style.removeProperty('--fv-float-h'); else panel.style.setProperty('--fv-float-h', Math.round(h) + 'px');
    panel.classList.toggle('fv-floating--sized', h != null);
  }
  let custom = !!saved;
  /** Default placement: as wide as `width`, but never over the cards below it. */
  function fit() {
    if (custom || !maxBottom) return;
    w = width; h = null; x = innerWidth - anchor.right - w; y = anchor.top; place();
    const limit = maxBottom(), box = panel.getBoundingClientRect(), body = panel.querySelector('canvas, img');
    if (!box.height || box.bottom <= limit || !body) return;
    const img = body.getBoundingClientRect(), room = limit - box.top - (box.height - img.height);
    if (!img.height) return;
    w = Math.max(minWidth, Math.floor(img.width * room / img.height + box.width - img.width));
    x = innerWidth - anchor.right - w;
    place();
    const over = panel.getBoundingClientRect().bottom - limit;
    if (over > 0) { h = Math.max(minHeight, panel.getBoundingClientRect().height - over); place(); }
  }
  function save() { custom = true; try { localStorage.setItem('fv-float:' + key, JSON.stringify({ x, y, w, h })); } catch { /* private mode */ } }
  place();

  // drag by the header
  let drag = null, moved = false;
  handle.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    drag = { px: ev.clientX, py: ev.clientY, x, y }; moved = false;
    handle.setPointerCapture(ev.pointerId);
  });
  handle.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    const dx = ev.clientX - drag.px, dy = ev.clientY - drag.py;
    if (!moved && Math.hypot(dx, dy) < MOVE_PX) return;
    moved = true;
    panel.classList.add('fv-floating--moving');
    x = drag.x + dx; y = drag.y + dy; place();
  });
  const endDrag = () => { if (drag && moved) save(); drag = null; panel.classList.remove('fv-floating--moving'); };
  handle.addEventListener('pointerup', endDrag);
  handle.addEventListener('pointercancel', endDrag);
  handle.addEventListener('click', (ev) => { if (moved) { ev.preventDefault(); ev.stopPropagation(); moved = false; } }, true);

  // resize from the bottom-left grip: width grows leftward (the panel usually sits at the right
  // edge), height grows downward
  let rs = null;
  grip.addEventListener('pointerdown', (ev) => {
    ev.stopPropagation(); ev.preventDefault();
    rs = { px: ev.clientX, py: ev.clientY, x, w, h: panel.getBoundingClientRect().height };
    grip.setPointerCapture(ev.pointerId);
  });
  grip.addEventListener('pointermove', (ev) => {
    if (!rs) return;
    const dx = ev.clientX - rs.px, dy = ev.clientY - rs.py;
    const nw = clamp(rs.w - dx, minWidth, maxWidth);
    x = rs.x + (rs.w - nw); w = nw;
    h = rs.h + dy;
    place();
  });
  const endResize = () => { if (rs) save(); rs = null; };
  grip.addEventListener('pointerup', endResize);
  grip.addEventListener('pointercancel', endResize);

  const onWin = () => { if (custom) place(); else { fit(); place(); } };
  addEventListener('resize', onWin);
  return {
    fit,
    reset() { custom = false; try { localStorage.removeItem('fv-float:' + key); } catch { /* */ } w = width; h = null; x = innerWidth - anchor.right - w; y = anchor.top; place(); },
    dispose() { removeEventListener('resize', onWin); },
  };
}
