"""Boot the example map as a deploy ships it, and look at what it drew.

The other browser tests build without minifying and without tiles, and
none of them reads a pixel. So nothing ran the minified scripts, drew a
real basemap or hillshade, or noticed a map that came up blank. This
builds the example minified, with the basemap and terrain archives a
full build of the example left in build/example, boots it in light and
in dark, and checks that the map drew and nothing was refused or failed.

Skips when build/example has no archives (run a full build of the
example once), and under the same conditions as test_boot_smoke.py.
TRAILMAPS_BROWSER=webkit runs it in Playwright's WebKit.
"""

import json
import shutil
import subprocess
import sys

import pytest
from test_boot_smoke import (
    EXAMPLE,
    PLAYWRIGHT,
    REPO_ROOT,
    _find_browser,
    _free_port,
    _run_build,
    _wait_for_port,
)
from test_shipped_outputs import ARCHIVES, _seed_cache

pytestmark = pytest.mark.browser

DRIVER = REPO_ROOT / "scripts" / "tests" / "production_boot.mjs"
REAL_TILES = REPO_ROOT / "build" / "example"


@pytest.fixture(scope="module")
def seen(tmp_path_factory):
    node = shutil.which("node")
    if node is None:
        pytest.skip("Node.js not installed; browser tests are optional dev tooling")
    if not PLAYWRIGHT.exists():
        pytest.skip("playwright-core not installed (run `corepack pnpm install`)")
    browser, executable = _find_browser()
    if browser is None:
        pytest.skip("no cached browser under ~/.cache/ms-playwright")
    if not all((REAL_TILES / name).is_file() for name in ARCHIVES):
        pytest.skip("build/example has no tile archives (build the example in full once)")

    tmp = tmp_path_factory.mktemp("production")
    cache_dir = str(tmp / "cache")
    if not _seed_cache(cache_dir):
        pytest.skip("no warm cache for configs/example (build it once first)")
    out = tmp / "out"
    out.mkdir()
    for name in ARCHIVES:
        shutil.copy2(REAL_TILES / name, out / name)
    _run_build(EXAMPLE, str(out), cache_dir, "--quiet", minify=True)

    port = _free_port()
    server = subprocess.Popen(
        [sys.executable, str(REPO_ROOT / "scripts" / "serve.py"), str(out),
         "--port", str(port)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        assert _wait_for_port(port, server), "dev server did not start"
        proc = subprocess.run(
            [node, str(DRIVER), f"http://127.0.0.1:{port}/", browser, executable or ""],
            cwd=REPO_ROOT, capture_output=True, text=True, timeout=180)
    finally:
        server.terminate()
        server.wait(timeout=10)
    if proc.returncode == 2:
        pytest.skip(f"the browser would not launch here:\n{proc.stderr}")
    assert proc.returncode == 0, proc.stderr
    result = json.loads(proc.stdout)
    result["shown"] = json.dumps(result, indent=2)
    return result


@pytest.mark.parametrize("scheme", ["light", "dark"])
def test_nothing_fails_or_is_refused(seen, scheme):
    boot = seen[scheme]
    assert boot["pageErrors"] == [], seen["shown"]
    assert boot["consoleErrors"] == [], seen["shown"]
    assert boot["badResponses"] == [], seen["shown"]
    assert boot["failedRequests"] == [], seen["shown"]
    # The page's content security policy is hashed after the minify; a
    # script or style it refuses is a deploy that boots to nothing.
    assert boot["csp"] == [], seen["shown"]


@pytest.mark.parametrize("scheme", ["light", "dark"])
def test_the_map_draws_its_basemap_terrain_and_trails(seen, scheme):
    boot = seen[scheme]
    assert boot["scheme"] == scheme, seen["shown"]
    assert boot["basemapFeatures"] > 50, seen["shown"]
    assert boot["basemapLabels"] > 0, seen["shown"]
    assert boot["trailFeatures"] > 0, seen["shown"]
    assert boot["hillshade"] and boot["terrainLoaded"], seen["shown"]
    # A blank or single-color map has a handful of colors; a drawn one
    # has land, water, roads, lanes, labels and chrome.
    assert boot["pixels"]["colors"] > 40, seen["shown"]


def test_dark_is_darker_than_light(seen):
    assert seen["dark"]["pixels"]["brightness"] < seen["light"]["pixels"]["brightness"] - 40, \
        seen["shown"]


def test_maplibre_still_has_the_locate_parts_the_app_replaces(seen):
    hooks = seen["light"]["locateHooks"]
    assert hooks == {"updateCamera": "function", "watchState": "string"}, seen["shown"]
