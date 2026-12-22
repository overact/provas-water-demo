/**
 * region-picker.js — one button per region on the map view (the Australia page is the chooser).
 *
 * main.js projects each region's anchor to the screen every frame and calls update(); a region
 * off screen or behind the camera gets null and its button hides. Picking is reported through
 * onPick(id); what that does (fly in, or fly over and open another region) is main.js's call.
 * Each region is a small icon (a drop for a flood event, waves for a storage time series); its name
 * shows only on hover / keyboard focus, so the map stays uncluttered.
 */
import { passWheel } from '../ui/pass-wheel.js';

export const REGION_ICONS = {
  event: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5C8 1.5 3 7.2 3 10.2a5 5 0 0 0 10 0C13 7.2 8 1.5 8 1.5z"/></svg>',
  series: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 6.5c1.6-1.4 3.2-1.4 4.8 0s3.2 1.4 4.8 0 3.2-1.4 3.4-1.2M1.5 10.5c1.6-1.4 3.2-1.4 4.8 0s3.2 1.4 4.8 0 3.2-1.4 3.4-1.2" fill="none" stroke-width="1.8" stroke-linecap="round"/></svg>',
};
export function createRegionPicker({ parent, regions, currentId, onPick }) {
  const buttons = new Map();
  for (const r of regions) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'fv-scene-locator' + (r.id === currentId ? ' fv-scene-locator--current' : '');
    b.dataset.region = r.id;
    b.dataset.kind = r.kind;
    b.setAttribute('aria-label', r.label);
    b.innerHTML = `<span class="fv-loc-icon">${REGION_ICONS[r.kind] || REGION_ICONS.event}</span>`;
    const tip = document.createElement('span');
    tip.className = 'fv-loc-tip';
    tip.textContent = r.label;
    b.appendChild(tip);
    b.hidden = true;
    b.addEventListener('click', () => onPick(r.id));
    passWheel(b);
    parent.appendChild(b);
    buttons.set(r.id, b);
  }
  return {
    buttons,
    /** points: Map id -> [x, y] in CSS px, or null to hide. */
    update(points) {
      for (const [id, b] of buttons) {
        const p = points.get(id);
        b.hidden = !p;
        if (p) { b.style.left = p[0] + 'px'; b.style.top = p[1] + 'px'; }
      }
    },
    /** Show one region's name (the start card's list is hovered), or none. */
    highlight(id) { for (const [k, b] of buttons) b.classList.toggle('fv-scene-locator--named', k === id); },
    dispose() { for (const b of buttons.values()) b.remove(); buttons.clear(); },
  };
}
