"""Share-link round trip, run against the real template functions in Node.

templates/app.js has no module system, but its top-level functions
start with `function name(` at column 0 and end with `}` at column 0.
The harness slices the share functions out by that shape and runs them
in a vm context with stub globals, so the test exercises the shipped
code rather than a copy. A renamed or reshaped function fails the
slice assertion instead of silently testing nothing.

Skips when Node is absent, like test_eslint.py: Node is optional dev
tooling, not a build prerequisite.
"""

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
APP_JS = REPO_ROOT / "templates" / "app.js"

FUNCTIONS = [
    "isViewInRange",
    "consumeGroupsHash",
    "consumeShareHash",
    "buildShareUrl",
    "currentViewHighlight",
    "highlightHasKey",
    "shareBaseUrl",
    "sharedTrailName",
    "spotKey",
    "sharedSpotKey",
    "parseSpotKey",
    "seasonButton",
    "emergencyPill",
]

# Each case sets the stub state, then either builds a link and consumes
# it, or consumes a raw hash. `stripped` records whether the hash left
# the address bar.
HARNESS = r"""
const vm = require("vm");
const src = JSON.parse(require("fs").readFileSync(0, "utf8"));
const results = [];
for (const c of src.cases) {
    const ctx = {
        URL,
        // Only a winter case has a season switch to find, and only an
        // emergency case an Emergency Access row that reads on.
        document: { querySelector: (q) => (
            (c.winter && q.includes("season-field"))
            || (c.emergency && q.includes('toggle-emergency-routes') && q.includes('data-on="true"'))
                ? {} : null) },
        // [name, on, forced, startsOn] per group; most maps have none.
        CONFIG: { eventGroups: (c.groups || []).map(([name, , forced, startsOn]) => (
            { name, on: !!startsOn, forced })) },
        eventGroupOn: (name) => c.groups.some(([n, on, forced]) => n === name && (on || forced)),
        turnedOn: [],
        setEventGroup: (name, on) => { if (on) ctx.turnedOn.push(name); },
        seasonMode: c.winter ? "winter" : "summer",
        emergencyOn: !!c.emergency,
        isRouteMode: () => true,
        map: { getCenter: () => ({ lng: c.lng, lat: c.lat }), getZoom: () => c.zoom },
        highlight: c.highlight || null,
        _poiHighlightRef: null,
        maplibregl: { LngLat: { convert: ([lng, lat]) => ({ lng, lat }) } },
        _trailPopup: c.trail || c.spot ? {} : null,
        // A finder pick shares the name; a tap shares its spot.
        _trailPopupScope: c.spot ? "section" : "trail",
        _trailPopupAnchor: c.spot ? c.spot.anchor : null,
        _trailPopupHit: c.spot ? { properties: { trail_name: c.spot.name } } : null,
        tapLiftTrail: c.trail || (c.spot && c.spot.name) || null,
    };
    ctx.window = {
        location: { href: "https://example.test/map/", hash: "" },
        history: { replaceState: (s, t, u) => {
            if (c.historyBlocked) throw new Error("SecurityError");
            ctx.window.location.hash = new URL(u).hash;
        } },
    };
    vm.createContext(ctx);
    vm.runInContext(src.code, ctx);
    let hash = c.hash;
    if (hash === undefined) {
        const url = vm.runInContext("buildShareUrl()", ctx);
        hash = new URL(url).hash;
    }
    ctx.window.location.href = "https://example.test/map/" + hash;
    ctx.window.location.hash = hash;
    ctx.sharePart = vm.runInContext("consumeGroupsHash()", ctx);
    const handedOn = ctx.window.location.hash;
    const view = vm.runInContext("consumeShareHash(sharePart)", ctx);
    results.push({ view, hash, handedOn, turnedOn: ctx.turnedOn, stripped: ctx.window.location.hash === "" });
}
process.stdout.write(JSON.stringify(results));
"""


def _slice(source, name):
    m = re.search(rf"^function {name}\(.*?^\}}$", source, re.M | re.S)
    assert m, f"function {name} not found at column 0 in templates/app.js"
    return m.group(0)


def _run(cases):
    node = shutil.which("node")
    if node is None:
        pytest.skip("Node.js not installed; share-link test is optional dev tooling")
    source = APP_JS.read_text(encoding="utf-8")
    code = "\n".join(_slice(source, n) for n in FUNCTIONS)
    result = subprocess.run(
        [node, "-e", HARNESS],
        input=json.dumps({"code": code, "cases": cases}),
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


def test_valid_links_round_trip():
    base = {"lng": -87.12345, "lat": 45.67891, "zoom": 14.5}
    cases = [
        {**base, "trail": "Bob's / Loop"},
        {**base, "trail": "Sentier de l'Écureuil"},
        {**base, "highlight": {"kind": "route", "key": "12345"}},
        {**base, "highlight": {"kind": "rating", "key": ""}},
        {**base, "spot": {"anchor": [-87.123456, 45.678912], "name": "Bob's / Loop"}},
        {**base, "spot": {"anchor": [-87.123456, 45.678912], "name": None}},
        {**base, "winter": True, "highlight": {"kind": "route", "key": "12345"}},
        {**base, "winter": True},
        {**base, "emergency": True},
        {**base, "emergency": True, "spot": {"anchor": [-87.123456, 45.678912], "name": None}},
        {**base, "winter": True, "emergency": True, "highlight": {"kind": "route", "key": "12345"}},
    ]
    expected = [
        {"kind": "trail", "key": "Bob's / Loop"},
        {"kind": "trail", "key": "Sentier de l'Écureuil"},
        {"kind": "route", "key": "12345"},
        {"kind": "rating", "key": ""},
        {"kind": "spot", "key": "45.67891,-87.12346/Bob's / Loop"},
        {"kind": "spot", "key": "45.67891,-87.12346"},
        {"kind": "route", "key": "12345"},
        None,
        None,
        {"kind": "spot", "key": "45.67891,-87.12346"},
        {"kind": "route", "key": "12345"},
    ]
    for c, res, want in zip(cases, _run(cases), expected, strict=True):
        assert res["view"] == {
            "center": [-87.12345, 45.67891], "zoom": 14.5, "highlight": want,
            "season": "winter" if c.get("winter") else "summer",
            "emergency": bool(c.get("emergency")),
        }
        assert res["stripped"]


@pytest.mark.parametrize("hash_", [
    "#share=14/95/-87",
    "#share=14/45/-200",
    "#share=99/45/-87",
    "#share=14/45",
    "#share=abc/45/-87",
])
def test_unusable_links_open_the_default_view(hash_):
    [res] = _run([{"hash": hash_, "lng": 0, "lat": 0, "zoom": 0}])
    assert res["view"] is None
    assert res["stripped"]


@pytest.mark.parametrize("hash_", [
    "#share=14/45/-87/s/abc",
    "#share=14/45/-87/s/95,-87%2FLoop",
    "#share=14/45/-87/s/%2C-87",
])
def test_malformed_spot_keeps_the_view_and_drops_the_highlight(hash_):
    [res] = _run([{"hash": hash_, "lng": 0, "lat": 0, "zoom": 0}])
    assert res["view"] == {
        "center": [-87, 45], "zoom": 14, "highlight": None, "season": "summer",
        "emergency": False,
    }
    assert res["stripped"]


@pytest.mark.parametrize("hash_, season, emergency, highlight", [
    ("#share=14e/45/-87", "summer", True, None),
    ("#share=14.5e/45/-87/w", "winter", True, None),
    ("#share=14e/45/-87/r/123", "summer", True, {"kind": "route", "key": "123"}),
    ("#share=14e/45/-87/w/t/Loop", "winter", True, {"kind": "trail", "key": "Loop"}),
    # Only a bare "e" on the zoom is the letter; an exponent is a number.
    ("#share=1.4e1/45/-87", "summer", False, None),
    # A trail whose name is the letter is still a trail.
    ("#share=14/45/-87/t/e", "summer", False, {"kind": "trail", "key": "e"}),
])
def test_emergency_letter_rides_on_the_zoom(hash_, season, emergency, highlight):
    [res] = _run([{"hash": hash_, "lng": 0, "lat": 0, "zoom": 0}])
    view = dict(res["view"])
    zoom = view.pop("zoom")
    assert zoom in (14, 14.5)
    assert view == {
        "center": [-87, 45], "highlight": highlight, "season": season,
        "emergency": emergency,
    }


def test_the_letter_adds_no_segment():
    # Riders' cached pages parse new links until they update. Their
    # parser reads the zoom with parseFloat, which stops at the letter,
    # and skips only "w" ahead of the highlight. So the letter must ride
    # on the zoom: a segment of its own would be read there as an
    # unknown kind and the highlight dropped.
    [res] = _run([{"lng": -87.12345, "lat": 45.67891, "zoom": 14.5, "emergency": True,
                   "highlight": {"kind": "route", "key": "12345"}}])
    assert res["hash"] == "#share=14.5e/45.67891/-87.12345/r/12345"
    assert res["view"]["emergency"] is True


HOSTILE = ["Food & Drink", "A,B", "50% off", "<b>", "Départ", "share=1/2/3"]


def test_groups_that_are_on_travel_ahead_of_the_view():
    base = {"lng": -87.12345, "lat": 45.67891, "zoom": 14.5}
    plain, none_on, on = _run([
        base,
        {**base, "groups": [["Marshals", False, False], ["Medical", False, True]]},
        {**base, "highlight": {"kind": "route", "key": "12345"}, "groups": [
            ["Medical", False, True], ["Off", False, False], *([n, True, False] for n in HOSTILE)]},
    ])
    assert plain["hash"] == none_on["hash"] == "#share=14.5/45.67891/-87.12345"
    assert on["hash"] == (
        "#groups=Food%20%26%20Drink,A%2CB,50%25%20off,%3Cb%3E,D%C3%A9part,share%3D1%2F2%2F3"
        "&share=14.5/45.67891/-87.12345/r/12345")
    assert on["turnedOn"] == HOSTILE
    assert on["handedOn"] == "#share=14.5/45.67891/-87.12345/r/12345"
    assert on["view"]["highlight"] == {"kind": "route", "key": "12345"} and on["stripped"]


def test_a_link_leaves_out_groups_that_start_on():
    base = {"lng": -87.12345, "lat": 45.67891, "zoom": 14.5}
    ordinary, with_hidden = _run([
        {**base, "groups": [["Infield", True, False, True], ["Marshals", False, False, False]]},
        {**base, "groups": [["Infield", True, False, True], ["Marshals", True, False, False]]},
    ])
    assert ordinary["hash"] == "#share=14.5/45.67891/-87.12345"
    assert with_hidden["hash"] == "#groups=Marshals&share=14.5/45.67891/-87.12345"


def test_a_groups_link_keeps_its_view_where_history_is_off_limits():
    # replaceState throws in some embedded contexts, so the hash still
    # reads "#groups=..." when the share part is parsed.
    [res] = _run([{"hash": "#groups=Marshals&share=14/45/-87/r/12345", "historyBlocked": True,
                   "lng": 0, "lat": 0, "zoom": 0, "groups": [["Marshals", False, False]]}])
    assert res["turnedOn"] == ["Marshals"] and not res["stripped"]
    assert res["view"]["highlight"] == {"kind": "route", "key": "12345"}
    [bare] = _run([{"hash": "#groups=Marshals", "historyBlocked": True,
                    "lng": 0, "lat": 0, "zoom": 0, "groups": [["Marshals", False, False]]}])
    assert bare["view"] is None


@pytest.mark.parametrize("hash_, turned_on, handed_on", [
    ("#groups=Marshals", ["Marshals"], ""),
    # Unknown, forced, empty, and cut-short names are skipped one by one.
    ("#groups=Gone,Medical,,%E0%A4%A,Marshals&share=14/45/-87", ["Marshals"], "#share=14/45/-87"),
    ("#groups=&share=14/45/-87/t/A%26B", [], "#share=14/45/-87/t/A%26B"),
    ("#groups=Marshals&other=1", ["Marshals"], ""),
    ("#share=14/45/-87", [], "#share=14/45/-87"),
    ("#elsewhere", [], "#elsewhere"),
])
def test_a_groups_link_hands_on_the_view(hash_, turned_on, handed_on):
    [res] = _run([{"hash": hash_, "lng": 0, "lat": 0, "zoom": 0,
                   "groups": [["Marshals", False, False], ["Medical", False, True]]}])
    assert (res["turnedOn"], res["handedOn"]) == (turned_on, handed_on)
    assert (res["view"] is not None) == ("share=" in hash_)
