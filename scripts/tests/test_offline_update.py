"""The service worker and the update flow, run for real in a browser.

Every other browser test blocks the service worker, so sw.js and the
page's update code were exercised by nothing, and they are where the
worst field failures came from: an update toast that looped, a link
with a tracking query that missed the offline cache, a Reload that
could land on a half-downloaded build. One driver run
(offline_update.mjs) walks a rider through a first visit, a visit with
no network, and three updates; each test here judges one step.

The builds are minified, as a deploy's are. Skips under the same
conditions as test_boot_smoke.py. Set TRAILMAPS_BROWSER=webkit to run
it in Playwright's WebKit, the closest thing to Safari on this machine.
"""

import json
import os
import shutil
import subprocess
import sys
import warnings
from pathlib import Path

import pytest
from test_boot_smoke import (
    EXAMPLE,
    PLAYWRIGHT,
    REPO_ROOT,
    _find_browser,
    _free_port,
    _run_build,
)
from test_shipped_outputs import ARCHIVES, _seed_cache, _write_stub_archive

pytestmark = pytest.mark.browser

DRIVER = Path(__file__).with_name("offline_update.mjs")
REAL_TILES = REPO_ROOT / "build" / "example"


SW_DEBUG = """
self.__pending = new Map(); self.__recent = []; let __n = 0;
const __track = (label, p) => { const id = ++__n; const t = Date.now();
  self.__pending.set(id, label);
  Promise.resolve(p).catch(() => {}).then(() => { self.__pending.delete(id);
    self.__recent.push(label + ' ' + (Date.now() - t) + 'ms'); if (self.__recent.length > 12) self.__recent.shift(); }); };
const __rw = FetchEvent.prototype.respondWith;
FetchEvent.prototype.respondWith = function (p) {
  __track('respondWith ' + this.request.method + ' ' + this.request.url.split('/').pop() + ' ' + (this.request.headers.get('range') || ''), p);
  return __rw.call(this, p); };
const __wu = ExtendableEvent.prototype.waitUntil;
ExtendableEvent.prototype.waitUntil = function (p) {
  __track('waitUntil ' + this.type + ' ' + ((this.data && this.data.type) || ''), p);
  return __wu.call(this, p); };
self.addEventListener('message', (e) => { if (e.data && e.data.type === 'DEBUG_PENDING' && e.ports[0])
  e.ports[0].postMessage({ pending: [...self.__pending.values()], recent: self.__recent }); });
"""


def _build_version(tmp, cache_dir, label):
    """A minified example build whose title carries ``label``, so the
    page says which build it is and every build has its own cache."""
    cfg_dir = tmp / f"cfg-{label}"
    shutil.copytree(EXAMPLE.parent, cfg_dir)
    config = cfg_dir / EXAMPLE.name
    text = config.read_text(encoding="utf-8")
    assert 'title: "Example Map' in text
    config.write_text(text.replace('title: "Example Map', f'title: "{label} Example Map'),
                      encoding="utf-8")
    out = tmp / label
    out.mkdir()
    # --no-basemap / --no-terrain ship the archives already in the folder.
    # The real ones make the Range read a real one; a stub still proves
    # the worker stores and slices an archive.
    for name in ARCHIVES:
        real = REAL_TILES / name
        if real.is_file():
            shutil.copy2(real, out / name)
        else:
            _write_stub_archive(str(out / name))
    _run_build(config, str(out), cache_dir, "--quiet", minify=True)
    if os.environ.get("TRAILMAPS_SW_DEBUG"):
        sw = out / "sw.js"
        sw.write_text(SW_DEBUG + sw.read_text(encoding="utf-8"), encoding="utf-8")
    return out


@pytest.fixture(scope="module")
def seen(tmp_path_factory):
    pytest.importorskip("pmtiles.writer")
    node = shutil.which("node")
    if node is None:
        pytest.skip("Node.js not installed; browser tests are optional dev tooling")
    if not PLAYWRIGHT.exists():
        pytest.skip("playwright-core not installed (run `corepack pnpm install`)")
    browser, executable = _find_browser()
    if browser is None:
        pytest.skip("no cached browser under ~/.cache/ms-playwright")

    tmp = tmp_path_factory.mktemp("offline")
    cache_dir = str(tmp / "cache")
    if not _seed_cache(cache_dir):
        pytest.skip("no warm cache for configs/example (build it once first)")
    builds = {v: _build_version(tmp, cache_dir, v) for v in ("v1", "v2", "v3", "v4")}
    site = tmp / "site"
    shutil.copytree(builds["v1"], site)

    args = {
        "python": sys.executable,
        "servePy": str(REPO_ROOT / "scripts" / "serve.py"),
        "site": str(site),
        "v1": str(builds["v1"]), "v2": str(builds["v2"]), "v3": str(builds["v3"]), "v4": str(builds["v4"]),
        "port": _free_port(), "upstreamPort": _free_port(),
        "browser": browser,
        "executablePath": executable,
        "debug": bool(os.environ.get("TRAILMAPS_SW_DEBUG")),
    }
    proc = subprocess.run([node, str(DRIVER), json.dumps(args)],
                          cwd=REPO_ROOT, capture_output=True, text=True, timeout=900)
    if proc.returncode == 2:
        pytest.skip(f"the browser would not launch here:\n{proc.stderr}")
    assert proc.returncode == 0, proc.stderr
    result = json.loads(proc.stdout)
    result["shown"] = json.dumps(result, indent=2)
    return result


def _step(seen, name):
    assert name in seen["steps"], seen["shown"]
    return seen["steps"][name]


def _works(state, shown, version):
    assert state["controlled"], shown
    assert state["rangeStatus"] == 206 and state["rangeBody"] == "PMTiles", shown
    assert state["headOk"], shown
    assert state["trailFeatures"] > 0, shown
    assert version in state["title"], shown


def test_the_whole_walk_ran_without_a_page_error(seen):
    assert "failure" not in seen, seen["shown"]
    assert seen["pageErrors"] == [], seen["shown"]


def test_a_first_visit_saves_the_map_and_offers_no_update(seen):
    first = _step(seen, "firstVisit")
    assert len(first["caches"]) == 1, seen["shown"]
    assert not first["toast"] or "Updated map" not in first["toast"], seen["shown"]
    _works(first, seen["shown"], "v1")


def test_a_decorated_link_opens_with_no_network(seen):
    # ?utm_source= and ?fbclid= are what a shared link picks up; the
    # worker has to find the precached page behind them.
    _works(_step(seen, "offline"), seen["shown"], "v1")


def test_a_returning_rider_gets_the_new_build_without_a_tap(seen):
    step = _step(seen, "silentUpdate")
    assert step["title"] and "v2" in step["title"], seen["shown"]
    if step["path"] != "silent":
        # The browser held the new worker back; the page's fallback got
        # the rider there. Worth knowing how often, not a failure.
        warnings.warn(f"the update did not apply by itself; it took: {step['path']}",
                      stacklevel=1)
    _works(step["offline"], seen["shown"], "v2")


def test_the_update_toast_reload_lands_on_the_new_build(seen):
    step = _step(seen, "toastUpdate")
    assert "v2" in step["titleBefore"], seen["shown"]
    assert "Reload" in step["toast"] and "Later" in step["toast"], seen["shown"]
    assert "v3" in step["title"], seen["shown"]


def test_an_early_tap_from_an_old_page_never_costs_the_working_map(seen):
    # The fleet's cached pages post SKIP_WAITING with no reply port. A
    # swap onto a build still downloading left a rider with a dead map;
    # refusing the tap outright left a toast that came back every minute.
    step = _step(seen, "earlyTap")
    assert step["swappedEarly"] is False, seen["shown"]
    _works(step["stillWorks"], seen["shown"], "v3")
    assert step["swappedLater"], seen["shown"]
    _works(step["after"], seen["shown"], "v4")
