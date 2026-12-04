/**
 * Region registry: which regions exist (regions/index.json, written by the export) and which one
 * this page shows (?region=<id>, else the index default).
 *
 * Every region is self-described by regions/<id>/manifest.json:
 *   kind      "event"  one estimate (a flood event), files in overview/
 *             "series" many dates; static terrain in overview/, per-date layers in dates/<date>/
 *   ui        the copy the chrome shows for it (titles, about paragraphs)
 *   context   optional context layers (roads, buildings, population) bundled for this region
 * Adding a region is an export-side job only; nothing here names a region.
 */
import { loadRegionManifest } from '../lod/region.js';

const INDEX_URL = new URL('../../regions/index.json', import.meta.url);

export async function loadRegistry(search = location.search) {
  const res = await fetch(INDEX_URL, { cache: 'no-cache' });
  if (!res.ok) throw new Error('Region index: HTTP ' + res.status);
  const index = await res.json();
  const wanted = new URLSearchParams(search).get('region');
  const entry = index.regions.find((r) => r.id === wanted)
    || index.regions.find((r) => r.id === index.default) || index.regions[0];
  if (!entry) throw new Error('Region index lists no regions');
  const manifest = await loadRegionManifest(new URL(entry.manifest, INDEX_URL).href);
  manifest.assetQuery = manifest.build ? '?v=' + manifest.build : '';   // cache-busting per export
  return { regions: index.regions, current: entry, manifest };
}

/** URL that opens another region; `arrive` makes the new page start high and fly down. */
export function regionUrl(id, { arrive = true } = {}) {
  const q = new URLSearchParams(location.search);
  q.set('region', id);
  q.delete('cam');
  q.delete('start');
  if (arrive) q.set('arrive', '1'); else q.delete('arrive');
  return location.pathname + '?' + q.toString();
}
