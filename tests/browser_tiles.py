"""Local imagery for renderer tests; never drive public tile servers (OSM, EOX) with bots."""
from pathlib import Path

IMAGE = (Path(__file__).resolve().parents[1] /
         "vendor/cesium/Assets/Textures/NaturalEarthII/0/0/0.jpg").read_bytes()


TILE_HOSTS = ("https://tile.openstreetmap.org/**", "https://tiles.maps.eox.at/**")


def mock_global_tiles(page):
    for pattern in TILE_HOSTS:
        page.route(pattern, lambda route: route.fulfill(
            status=200, content_type="image/jpeg", body=IMAGE,
            headers={"Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=604800"}))
