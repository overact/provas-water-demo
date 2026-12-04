/**
 * tour.js — the "F" fly-around, built from a region's own opening view so it fits any region.
 *
 * A pose is { x, z, dist, polar, az } (ground target, range, angle from vertical, azimuth; see
 * main.js applyPose). The default tour orbits the opening view's target: a closer low pass from
 * one side, a pass from the far side, a high near-vertical overview, and back to the start. A region
 * can replace it with manifest.view.tour: [{ az_deg, dist_frac, tilt_deg, dx_km?, dz_km? }, ...]
 * (azimuth offset from the opening view, range as a fraction of it, tilt from vertical, optional
 * target shift in km east / south).
 */

const DEFAULT_STOPS = [
  { az_deg: 55, dist_frac: 0.45, tilt_deg: 62 },     // closer, lower, from the right
  { az_deg: 160, dist_frac: 0.55, tilt_deg: 58 },    // round to the far side
  { az_deg: 250, dist_frac: 1.25, tilt_deg: 12 },    // high, almost straight down: the whole region
];
const D = Math.PI / 180;
const ease = (t) => t * t * (3 - 2 * t);

/**
 * @param {object} start   the opening pose (where the tour starts and ends)
 * @param {Array} [stops]  region override (manifest.view.tour)
 * @param {number} [legSeconds]
 * @returns {{ step(dt: number): object|null }}  null when the tour is over
 */
export function createTour(start, stops = null, legSeconds = 7) {
  const wp = [start];
  for (const s of (stops && stops.length ? stops : DEFAULT_STOPS)) {
    wp.push({
      x: start.x + (s.dx_km || 0) * 1000, z: start.z + (s.dz_km || 0) * 1000,
      dist: start.dist * (s.dist_frac ?? 1),
      polar: Math.max(1e-3, (s.tilt_deg ?? start.polar / D) * D),
      az: start.az + (s.az_deg || 0) * D,
    });
  }
  wp.push({ ...start, az: start.az + Math.round((wp[wp.length - 1].az - start.az) / (2 * Math.PI)) * 2 * Math.PI });
  let i = 0, t = 0;
  return {
    step(dt) {
      t += dt / legSeconds;
      if (t >= 1) { t = 0; i++; if (i >= wp.length - 1) return null; }
      const a = wp[i], b = wp[i + 1], s = ease(t);
      const lerp = (k) => a[k] + (b[k] - a[k]) * s;
      // range interpolates geometrically, so zooming feels even at every scale
      return { x: lerp('x'), z: lerp('z'), polar: lerp('polar'), az: lerp('az'),
               dist: a.dist * Math.pow(b.dist / a.dist, s) };
    },
  };
}
