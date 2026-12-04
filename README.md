# ProVaS 3D water-depth demo

**Live demo: https://overact.github.io/provas-water-demo/**

An interactive 3D demo of water-depth estimation from satellite imagery and terrain with **ProVaS**:
a flood event (Kempsey, March 2021) and storage time series for Australian lakes and reservoirs
(Menindee Lakes, Lake George, Burrendong Dam). Pick a region on the Australia map.

```bash
python3 tools/serve.py 8123      # then open http://localhost:8123/
```

Previous work: [3D flood depth map demo](https://overact.github.io/3D-flood-depth-map-demo/).

Data: Copernicus Sentinel-2; Geoscience Australia / NSW DEMs; BOM and MHL gauge records;
world basemap Sentinel-2 cloudless 2024 by EOX (CC BY-NC-SA 4.0); place names © OpenStreetMap
contributors and Natural Earth. Built with three.js and CesiumJS.

Licence: code MIT; ProVaS outputs CC BY 4.0; third-party data under its own terms — see [DATA_LICENSE.md](DATA_LICENSE.md).
