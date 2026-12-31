"""Boot the built example map in headless Chromium and check boot finished.

The templates are plain JS with no build step. ESLint no-undef (test_eslint)
catches undefined identifiers statically, but an exception thrown inside the
map's style.load handler still ships silently: it kills the panel reveal and
the rest of boot. This test builds the example offline, serves it, and
asserts that no page error fired and the boot chain's visible results exist.

Skips (rather than fails) without Node, node_modules/playwright-core, or a
Chromium that Playwright already cached: like the lint, this is optional dev
tooling. Nothing here downloads a browser. Set TRAILMAPS_CHROMIUM to use a
specific executable.
"""

import contextlib
import glob
import io
import json
import math
import os
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path
from unittest import mock

import pytest

pytestmark = pytest.mark.browser

REPO_ROOT = Path(__file__).resolve().parents[2]
PLAYWRIGHT = REPO_ROOT / "node_modules" / "playwright-core"
DRIVER = Path(__file__).with_name("boot_smoke.mjs")
EXAMPLE = REPO_ROOT / "configs" / "example" / "example.yaml"
ITRS_FIXTURE = Path(__file__).with_name("itrs_fixture.osm")

# Newest first within each pattern; the headless shell is lighter, so it wins.
BROWSER_GLOBS = [
    "chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell",
    "chromium_headless_shell-*/chrome-headless-shell-linux/chrome-headless-shell",
    "chromium-*/chrome-linux64/chrome",
    "chromium-*/chrome-linux/chrome",
]


def _find_chromium():
    override = os.environ.get("TRAILMAPS_CHROMIUM")
    if override:
        return override if os.path.isfile(override) else None
    cache = os.path.expanduser("~/.cache/ms-playwright")
    for pattern in BROWSER_GLOBS:
        # Revision numbers are same-width, so a string sort is newest-last.
        hits = sorted(glob.glob(os.path.join(cache, pattern)), reverse=True)
        if hits:
            return hits[0]
    return None


def _find_browser():
    """(Playwright browser name, executable) for the browser tests that can
    run in more than Chromium, or (None, None). WebKit is opt-in through
    TRAILMAPS_BROWSER=webkit; Playwright finds its own WebKit build."""
    if os.environ.get("TRAILMAPS_BROWSER", "chromium") == "webkit":
        cache = os.path.expanduser("~/.cache/ms-playwright")
        return ("webkit", None) if glob.glob(os.path.join(cache, "webkit-*")) else (None, None)
    chromium = _find_chromium()
    return ("chromium", chromium) if chromium else (None, None)


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _wait_for_port(port, proc, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            return False
        with contextlib.suppress(OSError), socket.create_connection(("127.0.0.1", port), 0.2):
            return True
        time.sleep(0.05)
    return False


def _run_build(config_path, out_dir, cache_dir, *flags, minify=False):
    """Build a map in this process, without tiles; returns what it printed.
    ``minify`` builds the scripts as a deploy does."""
    import console

    import build

    printed = io.StringIO()
    # A dead proxy fails any network attempt, so a pass proves the build
    # ran offline.
    dead_proxy = dict.fromkeys(
        ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"),
        "http://127.0.0.1:9")
    # An inherited exemption list would let those hosts past the dead proxy.
    dead_proxy.update(NO_PROXY="", no_proxy="")
    try:
        with mock.patch.dict(os.environ, dead_proxy), contextlib.redirect_stdout(printed):
            build.main([
                str(config_path), "--output-dir", out_dir, "--cache-dir", cache_dir,
                "--no-basemap", "--no-terrain", "--no-precompress",
                *(() if minify else ("--no-minify",)), *flags,
            ])
    finally:
        console.set_verbosity()
    return printed.getvalue()


def _build_map(config_path, tmp_path):
    """Build a map into tmp_path/out from a cache seeded in tmp_path/cache,
    skipping the test when the repo has no warm cache to seed it from."""
    from test_shipped_outputs import _seed_cache

    cache_dir = str(tmp_path / "cache")
    out_dir = str(tmp_path / "out")
    if not _seed_cache(cache_dir):
        pytest.skip("no warm cache for configs/example (build it once first)")
    _run_build(config_path, out_dir, cache_dir, "--quiet")
    return out_dir


def _build_example(tmp_path):
    return _build_map(EXAMPLE, tmp_path)


def _boot(build_map):
    """Serve the map ``build_map()`` writes, boot it once, and return what the
    driver saw. The map is built only once the tooling is known to be there."""
    node = shutil.which("node")
    if node is None:
        pytest.skip("Node.js not installed; boot smoke test is optional dev tooling")
    if not PLAYWRIGHT.exists():
        pytest.skip("playwright-core not installed (run `corepack pnpm install`)")
    chromium = _find_chromium()
    if chromium is None:
        pytest.skip("no cached Chromium under ~/.cache/ms-playwright "
                    "(set TRAILMAPS_CHROMIUM to an executable)")

    out_dir = build_map()

    port = _free_port()
    server = subprocess.Popen(
        [sys.executable, str(REPO_ROOT / "scripts" / "serve.py"), out_dir,
         "--port", str(port)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        assert _wait_for_port(port, server), "dev server did not start"
        proc = subprocess.run(
            [node, str(DRIVER), f"http://127.0.0.1:{port}/", chromium],
            cwd=REPO_ROOT, capture_output=True, text=True, timeout=60)
    finally:
        server.terminate()
        server.wait(timeout=10)

    if proc.returncode == 2:
        pytest.skip(f"Chromium would not launch here:\n{proc.stderr}")
    assert proc.returncode == 0, proc.stderr
    return json.loads(proc.stdout)


def test_example_map_boots_headless(tmp_path):
    result = _boot(lambda: _build_example(tmp_path))
    shown = json.dumps(result, indent=2)

    assert result["pageErrors"] == [], shown
    assert result["consoleErrors"] == [], shown
    assert result["panelPresent"], shown
    assert result["optionsFab"], shown
    assert result["finderRows"] > 0, shown
    zoom = result["zoom"]
    assert isinstance(zoom, (int, float)) and math.isfinite(zoom), shown


def test_an_exposure_marker_hangs_from_its_tip(tmp_path):
    # The exposure card's tip has to be on the node, so its bottom edge is
    # the anchor; every other marker is centered on its point.
    osm = ITRS_FIXTURE.read_text(encoding="utf-8").replace("</osm>", """
  <node id='-7' lat='46.5025' lon='-87.600'>
    <tag k='tourism' v='information' />
    <tag k='information' v='guidepost' />
    <tag k='ref' v='7' />
  </node>
</osm>""")
    (tmp_path / "itrs.osm").write_text(osm, encoding="utf-8")
    config = tmp_path / "itrs.yaml"
    config.write_text(
        "name: ITRS Fixture\nslug: itrs-fixture\nosm_file: itrs.osm\n"
        "relations: [-190]\ndifficulty_scale: itrs\n", encoding="utf-8")

    result = _boot(lambda: _build_map(config, tmp_path))
    shown = json.dumps(result, indent=2)
    assert result["pageErrors"] == [], shown
    (exposure,), (post,) = result["markers"]["exposure"], result["markers"]["trailMarker"]
    assert "maplibregl-marker-anchor-bottom" in exposure.split(), shown
    assert "maplibregl-marker-anchor-center" in post.split(), shown
