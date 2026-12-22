/** Buttons that lie over the map hand the wheel on to it, so zooming works with the pointer on them. */
export function passWheel(el) {
  el.addEventListener('wheel', (e) => {
    e.preventDefault();
    const map = document.querySelector('.fv-canvas');
    if (map) map.dispatchEvent(new WheelEvent('wheel', e));
  }, { passive: false });
}
