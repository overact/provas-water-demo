# Licences

**Code** — the viewer source (`js/`, `index.html`, `style.css`, `tools/`, `tests/`) is MIT-licensed; see [LICENSE](LICENSE).
The MIT licence does not cover the data below.

**ProVaS outputs** — the water-depth, water-surface and storage estimates in `regions/` (water layers,
detail tiles, the estimates and confidence intervals in `meta.json`, the ProVaS values in `gauges.json`)
are © 2026 overact, licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
Attribution: *ProVaS water-depth demo, https://github.com/overact/provas-water-demo*.

**Third-party data** (keeps its own licence):

| Data | Where | Source and licence |
|---|---|---|
| Terrain (DEM-derived) | `regions/*/overview/terrain.*`, detail tiles | Geoscience Australia / NSW Spatial Services elevation data, CC BY 4.0 |
| Satellite imagery | `regions/*/overview/imagery.*`, `regions/*/dates/*/imagery.jpg`, `thumb.jpg` | Contains modified Copernicus Sentinel data (2020–2026) |
| Storage level and volume records | `regions/*/truth.json` | © Commonwealth of Australia (Bureau of Meteorology), CC BY 4.0 |
| Water-level gauge records | `regions/kempsey/gauges.json` | Manly Hydraulics Laboratory (NSW Government); subject to the provider's terms |
| Roads and waterways | `data/layers/roads.json`, `water.json` | © OpenStreetMap contributors, ODbL 1.0 |
| Building footprints / heights | `data/layers/buildings.json` | GlobalBuildingAtlas: footprints ODbL 1.0, LoD1 heights CC BY-NC 4.0 |
| Population | `data/layers/population_worldpop_2021.json` | WorldPop, University of Southampton, Global2 R2025A v1, CC BY 4.0 |
| Place names, state boundaries | `data/layers/places.json`, `aus_states.json` | Natural Earth, public domain |
| World basemap (loaded at run time, not stored here) | — | Sentinel-2 cloudless 2024 by EOX, CC BY-NC-SA 4.0 |
| three.js, CesiumJS | `vendor/` | MIT; Apache-2.0 (licence files included) |
