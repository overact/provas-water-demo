"""Dual-canvas geographic, lifecycle and export checks (Playwright + Chrome)."""
import json
import os
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright
from browser_tiles import TILE_HOSTS, mock_global_tiles

base = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:18764"
out = Path(__file__).resolve().parents[1] / "output/basemap-regression"
out.mkdir(parents=True, exist_ok=True)
CONFIG = json.loads((Path(__file__).resolve().parents[1] / "data/basemap.json").read_text())
TILE_HOST = CONFIG["url"].split("/")[2]

ALIGNMENT = """async () => {
  const T=await import('three');
  const {worldToLonLat}=await import('./js/data.js');
  const camera=__fv.three.camera, meta=__fv.dataset.meta;
  camera.updateMatrixWorld();
  return [[0,0,0],[10000,0,10000],[-10000,0,-10000],[1000,1000,1000]].map(a=>{
    const p=new T.Vector3(...a).project(camera);
    const first=[(p.x+1)/2*innerWidth,(1-p.y)/2*innerHeight];
    const ll=worldToLonLat(meta,a[0],a[2]);
    const second=__fv.basemap.project(ll.lon,ll.lat,a[1]);
    return Math.hypot(first[0]-second[0],first[1]-second[1]);
  });
}"""

def check_credits(page):
    credits = page.locator('.fv-basemap-credits')
    rect = credits.bounding_box()
    viewport = page.viewport_size
    # one line on a desktop; phones wrap to two lines so that the attribution is never cut off
    assert rect and rect['height'] <= (22 if viewport['width'] > 860 else 34), rect
    assert credits.evaluate('e => e.scrollWidth <= e.clientWidth + 1'), 'Attribution is cut off'
    assert 0 <= viewport['width'] - rect['x'] - rect['width'] <= 10, rect
    assert 0 <= viewport['height'] - rect['y'] - rect['height'] <= 6, rect
    assert page.locator('.fv-basemap-credits img').bounding_box()['height'] <= 14
    link = credits.get_by_role('link', name='OpenStreetMap contributors')
    assert link.is_visible() and link.get_attribute('href') == 'https://www.openstreetmap.org/copyright'
    assert link.evaluate('''e => {const r=e.getBoundingClientRect();
      return e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));}'''), 'Attribution link is covered'
    for selector in ['.fv-scrub', '.fv-zone--br']:
        target = page.locator(selector)
        if target.is_visible():
            box = target.bounding_box()
            overlap = (box['x'] < rect['x'] + rect['width'] and box['x'] + box['width'] > rect['x']
                       and box['y'] < rect['y'] + rect['height'] and box['y'] + box['height'] > rect['y'])
            assert not overlap, (selector, box, rect)


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, channel="chrome", args=os.environ.get("FV_CHROME_ARGS", "").split())
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    mock_global_tiles(page)
    errors, requests = [], []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("request", lambda r: requests.append(r.url))
    page.goto(base + "/?quality=low&autoRotate=false&start=scene", wait_until="domcontentloaded", timeout=120000)
    page.wait_for_function("window.__fv?.basemap?.active === true", timeout=60000)
    page.wait_for_function("document.querySelector('.fv-map-status').dataset.status === 'ready'", timeout=45000)
    assert page.locator('.fv-map-status').is_hidden()
    check_credits(page)
    page.evaluate('''() => {
      window.basemapNotices = [];
      const status = document.querySelector('.fv-map-status');
      new MutationObserver(() => {if (!status.hidden) basemapNotices.push(status.textContent);})
        .observe(status, {attributes:true, childList:true, subtree:true});
    }''')
    assert page.locator("canvas").count() == 2
    assert page.evaluate("__fv.basemap.debug.terrainProvider") == "ellipsoid-flat"
    assert page.evaluate("__fv.basemap.debug.mode") == 1
    budget = page.evaluate("__fv.basemap.debug")
    assert budget["maximumLevel"] == CONFIG["maximumLevel"] and budget["minimumLevel"] == CONFIG["minimumLevel"]
    assert budget["tileCacheSize"] == CONFIG["tileCacheSize"] and budget["maximumRequestsPerServer"] == CONFIG["maximumRequestsPerServer"]
    assert budget["preloadAncestors"] and not budget["preloadSiblings"]   # coarse-first, no sibling preloading
    assert not any("api.cesium.com" in u or "/terrain/" in u for u in requests), requests
    before = page.evaluate(ALIGNMENT)
    assert max(before) < 0.1, before
    page.screenshot(path=str(out / "kempsey-overlay.png"))

    # drag from a point on the terrain itself: UI on the scene (gauge pins) would take the press
    gx, gy = page.evaluate("""(() => { const r = [...document.querySelectorAll('.fv-gauge-pin')].map(b => b.getBoundingClientRect());
      for (const [x, y] of [[740, 440], [520, 520], [900, 300], [600, 250]]) if (!r.some(q => x > q.left - 30 && x < q.right + 30 && y > q.top - 30 && y < q.bottom + 30)) return [x, y];
      return [520, 520]; })()""")
    page.mouse.move(gx, gy)
    page.mouse.down()
    page.mouse.move(gx + 100, gy + 40, steps=12)
    page.mouse.up()
    page.mouse.wheel(0, -180)
    page.wait_for_timeout(1200)
    moved = page.evaluate(ALIGNMENT)
    assert max(moved) < 0.1, moved
    assert page.evaluate("__fv.basemap.debug.cameraUpdates") > 2
    assert page.locator('.fv-map-status').is_hidden()
    assert page.evaluate('basemapNotices') == [], 'Camera movement displayed routine tile loading'

    page.get_by_role("button", name="World", exact=True).click()
    page.wait_for_function("__fv.renderBudget.localSceneVisible === false")
    frames = page.evaluate("__fv.renderBudget.localRenderFrames")
    page.wait_for_timeout(300)
    assert page.evaluate("__fv.renderBudget.localRenderFrames") == frames, "World view still renders local flood meshes"
    page.screenshot(path=str(out / "world-overview.png"))
    assert page.get_by_role("button", name="Kempsey · flood event", exact=True).is_visible()
    page.get_by_role("button", name="Australia", exact=True).click()
    page.wait_for_timeout(1200)
    assert page.get_by_role("button", name="Kempsey · flood event", exact=True).is_visible()
    page.screenshot(path=str(out / "australia-overview.png"))
    with page.expect_download() as download:
        page.keyboard.press("s")
    exported = out / "australia-export.png"
    download.value.save_as(exported)
    assert exported.stat().st_size > 100000, "Composite export omitted map imagery"

    page.get_by_role("button", name="Kempsey · flood event", exact=True).click()
    page.wait_for_function("__fv.renderBudget.localSceneVisible === true")
    page.get_by_role("button", name="Basemap", exact=True).click()
    assert not page.evaluate("__fv.basemap.active")
    count = page.evaluate("__fv.basemap.debug.renderedFrames")
    page.wait_for_timeout(300)
    assert page.evaluate("__fv.basemap.debug.renderedFrames") == count
    page.get_by_role("button", name="Basemap", exact=True).click()
    assert page.evaluate("__fv.basemap.active")
    page.wait_for_timeout(500)
    assert max(page.evaluate(ALIGNMENT)) < 0.1

    page.set_viewport_size({"width": 390, "height": 844})
    page.wait_for_timeout(500)
    mobile = page.evaluate(ALIGNMENT)
    assert max(mobile) < 0.1, mobile
    check_credits(page)
    page.screenshot(path=str(out / "mobile-overlay.png"))
    assert not errors, errors

    # A missing remote basemap must not disable local flood data or interaction.
    failed = browser.new_page(viewport={"width": 1280, "height": 800})
    failure_errors = []
    failed.on("pageerror", lambda e: failure_errors.append(str(e)))
    for pattern in TILE_HOSTS:
        failed.route(pattern, lambda route: route.abort())
    failed.goto(base + "/?quality=low&autoRotate=false&start=scene", wait_until="domcontentloaded", timeout=120000)
    failed.wait_for_function("window.__fv?.basemap?.debug.tileError === true", timeout=60000)
    assert "unavailable" in failed.locator(".fv-map-status").inner_text()
    assert failed.locator('.fv-map-status').is_visible()
    failed.locator("input[type=range]").fill("1")
    assert failed.evaluate("__fv.state.waterOffset") == 1
    assert failed.evaluate("__fv.dataset.arrays.terrain.length") > 1000000
    assert not failure_errors, failure_errors
    failed.screenshot(path=str(out / "tile-failure.png"))
    failed.close()

    result = {"initialPixelErrors": before, "movedPixelErrors": moved,
              "mobilePixelErrors": mobile, "compositeExportBytes": exported.stat().st_size,
              "basemap": page.evaluate("__fv.basemap.debug"),
              "mockedTiles": True,
              "requestedLevels": sorted(set(int(u.split("/")[-3]) for u in requests if TILE_HOST in u)),
              "requestedTileCount": sum(TILE_HOST in u for u in requests),
              "worldViewPausesLocalRendering": True,
              "pageErrors": errors, "remoteFailurePreservesFloodScene": True}
    (out / "result.json").write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result, indent=2), flush=True)
    browser.close()
