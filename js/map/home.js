/**
 * home.js — the start card (index.html #fv-home): what this page is, and the regions to open.
 *
 * The card's text is in index.html so it is on screen before any script runs; this module fills in
 * the region list and retires the still picture of the map (#fv-poster) once the live map is drawn.
 */
import { REGION_ICONS } from './region-picker.js';

const POSTER_M = [13.0e6, 12.6e6];     // ground size of data/landing-map.webp (Web Mercator metres)
const APPROACH = 5;                    // how far the still picture is zoomed in; more only shows its pixels

export function createHome({ regions, onPick, onHover = () => {} }) {
  const card = document.getElementById('fv-home');
  const poster = document.getElementById('fv-poster');
  if (card) {
    const list = card.querySelector('.fv-home-list');
    list.replaceChildren(...regions.map((r) => {
      const [name, what = ''] = r.label.split(' · ');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fv-home-item';
      b.dataset.region = r.id;
      b.dataset.kind = r.kind;
      b.innerHTML = `<span class="fv-loc-icon">${REGION_ICONS[r.kind] || REGION_ICONS.event}</span>`;
      const t = document.createElement('span'), s = document.createElement('span');
      t.className = 'fv-home-name'; t.textContent = name;
      s.className = 'fv-home-what'; s.textContent = what;
      b.append(t, ' ', s);
      b.addEventListener('click', () => onPick(r.id));
      b.addEventListener('pointerenter', () => onHover(r.id));
      b.addEventListener('pointerleave', () => onHover(null));
      return b;
    }));
  }
  let posterLive = !!poster && document.documentElement.classList.contains('fv-landing');
  if (poster && !posterLive) poster.remove();
  return {
    setVisible(on) { document.documentElement.classList.toggle('fv-home-on', !!on); },
    get posterLive() { return posterLive; },
    /** Move the picture in on a point, given in metres east / south of its centre. */
    approach(east, south) {
      const img = poster && poster.querySelector('img');
      if (!img || !posterLive) return;
      const x = -50 - 100 * APPROACH * east / POSTER_M[0], y = -50 - 100 * APPROACH * south / POSTER_M[1];
      img.style.transition = 'transform 2.6s cubic-bezier(.45, 0, .2, 1)';
      img.style.transform = `translate(${x}%, ${y}%) scale(${APPROACH})`;
    },
    /** now: the camera is about to move, so the picture no longer matches the view */
    retirePoster({ now = false } = {}) {
      if (!posterLive) return;
      posterLive = false;
      document.documentElement.classList.remove('fv-landing');
      if (now) { poster.remove(); return; }
      poster.classList.add('fv-poster--out');
      setTimeout(() => poster.remove(), 700);
    },
  };
}
