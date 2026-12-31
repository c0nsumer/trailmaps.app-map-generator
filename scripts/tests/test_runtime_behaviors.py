"""Runtime behaviors of the built example map, checked in headless Chromium.

These are the fixes that only a browser can hold in place: they depend on
real events, layout, or the camera, so nothing static sees them break.
One driver run (runtime_behaviors.mjs) observes everything; each test
here judges one behavior from its observations.

Skips under the same conditions as test_boot_smoke.py, whose helpers it
borrows: Node, playwright-core, and a cached Chromium are optional dev
tooling.
"""

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from arrow_headings import follows, held_backwards, nearest
from test_boot_smoke import (
    PLAYWRIGHT,
    REPO_ROOT,
    _build_example,
    _find_chromium,
    _free_port,
    _wait_for_port,
)

pytestmark = pytest.mark.browser

DRIVER = Path(__file__).with_name("runtime_behaviors.mjs")


@pytest.fixture(scope="module")
def seen(tmp_path_factory):
    node = shutil.which("node")
    if node is None:
        pytest.skip("Node.js not installed; runtime tests are optional dev tooling")
    if not PLAYWRIGHT.exists():
        pytest.skip("playwright-core not installed (run `corepack pnpm install`)")
    chromium = _find_chromium()
    if chromium is None:
        pytest.skip("no cached Chromium under ~/.cache/ms-playwright "
                    "(set TRAILMAPS_CHROMIUM to an executable)")

    out_dir = _build_example(tmp_path_factory.mktemp("runtime"))
    port = _free_port()
    server = subprocess.Popen(
        [sys.executable, str(REPO_ROOT / "scripts" / "serve.py"), out_dir,
         "--port", str(port)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        assert _wait_for_port(port, server), "dev server did not start"
        proc = subprocess.run(
            [node, str(DRIVER), f"http://127.0.0.1:{port}/", chromium],
            cwd=REPO_ROOT, capture_output=True, text=True, timeout=180)
    finally:
        server.terminate()
        server.wait(timeout=10)

    if proc.returncode == 2:
        pytest.skip(f"Chromium would not launch here:\n{proc.stderr}")
    assert proc.returncode == 0, proc.stderr
    return json.loads(proc.stdout)


def _group(seen, name):
    group = seen[name]
    assert "crashed" not in group, group.get("crashed")
    return group, json.dumps(group, indent=2)


def _open(state):
    return [k for k in ("welcome", "about", "options", "search") if state[k]]


def test_back_closes_the_top_overlay_one_layer_at_a_time(seen):
    g, shown = _group(seen, "back")
    if not g["hasCloseWatcher"]:
        pytest.skip("this Chromium has no CloseWatcher")
    assert g["errors"] == [], shown
    # (step, overlays left open): a watcher is held exactly while one is.
    expected = [
        ("firstVisit", ["welcome"]),
        ("backOnWelcome", []),
        ("optionsOpen", ["options"]),
        ("backOnOptions", []),
        ("aboutOverOptions", ["about", "options"]),
        ("backOnAbout", ["options"]),
        ("backOnOptionsAgain", []),
        ("backOnSearchWithQuery", []),
        ("closeButton", []),
    ]
    for step, still_open in expected:
        assert _open(g[step]) == still_open, f"{step}\n{shown}"
        assert g[step]["watcher"] is bool(still_open), f"{step}\n{shown}"
    # With nothing open there is no watcher, so Back leaves the page.
    assert g["backWithNothingOpen"] is False, shown


def test_escape_closes_one_layer_per_press(seen):
    g, shown = _group(seen, "back")
    assert _open(g["escapeOnAbout"]) == ["options"], shown
    assert _open(g["escapeOnOptions"]) == [], shown
    # Search's own two stages: the first press clears the query only.
    assert _open(g["escapeOnQuery"]) == ["search"], shown
    assert g["escapeOnQuery"]["query"] == "", shown
    assert _open(g["escapeOnSearch"]) == [], shown


def test_escape_works_without_closewatcher(seen):
    g, shown = _group(seen, "backWithoutCloseWatcher")
    assert g["errors"] == [], shown
    assert _open(g["escapeOnAbout"]) == ["options"], shown
    assert _open(g["escapeOnOptions"]) == [], shown


def test_dimmed_markers_follow_a_scheme_switch(seen):
    g, shown = _group(seen, "markerDim")
    assert g["errors"] == [], shown
    assert g["parts"] > 0 and g["dimChanges"] > 0, shown
    # The markers take the stylesheet's color for the scheme at all: an
    # inline value left by the dim pass would pin them to one scheme
    # (and without a scheme-driven color the rest proves nothing).
    assert g["schemeChanges"] > 0, shown
    # Dimmed in dark, then switched to light: the dim is the one a
    # highlight made in light gives, not a wash of the dark colors.
    assert g["dimStranded"] == [], shown
    # Undimmed: every part is back at its first-load value, and dark
    # again matches the first dark.
    assert g["lightStranded"] == [], shown
    assert g["darkStranded"] == [], shown


def _arrived(state):
    return state["following"] and state["distPx"] < 40 and state["toast"] is None


def test_off_screen_arrow_flies_to_the_dot_and_follows(seen):
    g, shown = _group(seen, "arrowArrives")
    assert g["errors"] == [], shown
    assert g["before"]["arrowShown"] and g["before"]["distPx"] > 500, shown
    assert _arrived(g["after"]), shown


def test_a_drag_during_the_arrow_flight_keeps_the_map(seen):
    g, shown = _group(seen, "arrowDragMidFlight")
    assert g["errors"] == [], shown
    assert not g["after"]["following"], shown
    assert g["after"]["distPx"] > 60 and g["after"]["toast"] is None, shown


def test_locate_tapped_during_the_arrow_flight_stays_on(seen):
    g, shown = _group(seen, "arrowThenLocateButton")
    assert g["errors"] == [], shown
    assert _arrived(g["after"]), shown


def test_a_second_arrow_tap_does_not_arrive_early(seen):
    g, shown = _group(seen, "arrowDoubleTap")
    assert g["errors"] == [], shown
    assert g["landed"], shown
    assert g["mid"]["toast"] is None and not g["mid"]["following"], shown
    assert _arrived(g["after"]), shown


def test_search_shows_two_results_in_a_160_px_tall_window(seen):
    # Not a claim about a real phone: a sideways Pixel with its keyboard
    # up in a Chrome tab leaves about 64 px, which fits the input alone.
    g, shown = _group(seen, "searchShortWindow")
    for size, m in g.items():
        assert m["errors"] == [], f"{size}\n{shown}"
        assert m["panelTop"] >= 0, f"{size}\n{shown}"
        assert m["panelBottom"] <= m["viewportHeight"] + 1, f"{size}\n{shown}"
        assert m["rows"] >= 2, f"{size}: the example map has too few rows\n{shown}"
        assert m["rowsFullyVisible"] >= 2, f"{size}\n{shown}"
        # The chips' hit areas must not make the row scroll up and down.
        assert m["chipRow"]["scrollHeight"] == m["chipRow"]["clientHeight"], f"{size}\n{shown}"


def test_toast_close_takes_taps_beyond_its_drawn_x(seen):
    g, shown = _group(seen, "toastClose")
    assert g["errors"] == [], shown
    assert g["drawnHeight"] < 44, shown
    assert g["above"] == "close" and g["below"] == "close", shown
    assert g["actionEdge"] == "action", shown
    assert g["dismissedByTapAbove"], shown


def test_the_ground_never_hides_more_trail_than_the_neutral_ground(seen):
    g, shown = _group(seen, "ground")
    assert g["errors"] == [], shown
    for case in ("nearBlack", "white", "green", "translucent", "empty", "missing"):
        for scheme in ("light", "dark"):
            got = g[case][scheme]
            assert got["earth"] and got["wood"] and got["water"], f"{case} {scheme}\n{shown}"
    # Near-black trails are what the dark fallback is for: open ground
    # still darkens, so the woods and water checks above are the test.
    assert g["nearBlack"]["dark"]["night"] > 0, shown
    assert g["white"]["dark"]["night"] > 0, shown


def test_ground_colors_parse_without_dropping_a_drawn_trail(seen):
    g, shown = _group(seen, "ground")
    assert g["parsed"] == [
        [170, 187, 204], [0, 0, 128], [1, 2, 3], [255, 0, 0], None, None,
    ], shown


def test_one_color_dashes_are_cased_unless_dots_or_tightly_spaced(seen):
    g, shown = _group(seen, "ground")
    # dots, [1,1] butt, [0.5,0.5] butt, [2,2] round, [1,1.5] round,
    # [4,1] square, [4,2] square
    assert g["bare"] == [True, False, True, False, True, True, False], shown


def test_the_route_swatch_draws_each_cap_as_the_map_does(seen):
    g, shown = _group(seen, "ground")
    assert g["swatchCaps"] == ["butt", "square", "round"], shown


def test_a_long_dash_keeps_its_proportion_in_the_route_swatch(seen):
    g, shown = _group(seen, "ground")
    # An 18 px swatch cannot hold [4, 2] at the map's scale (16 px dash,
    # 8 px gap): it showed two 5 px stubs around the gap. Patterns that
    # fit ([1, 1]) and dots stay at true scale.
    assert g["swatchDashes"] == ["7 4", "6 6", "4 4", "4 6", "0 6"], shown


def test_the_shoreline_is_the_generated_one_not_the_polygons_outline(seen):
    g, shown = _group(seen, "ground")
    # Outlining the water polygons draws a line across a river where
    # its traced banks stop; the build's kind=shore lines do not.
    assert g["shore"]["type"] == "line", shown
    assert g["shore"]["filter"] == '["==","kind","shore"]', shown
    assert g["waterOutline"] is None, shown
    # Under the fill, which covers its inner half: twice the width of
    # an edge that shows whole, so the two look the same weight.
    area, river, stream = g["shoreWidths"]
    assert area == 2 * river == 2 * stream, shown


def test_private_paths_roads_and_streets_carry_xs(seen):
    g, shown = _group(seen, "ground")
    r = g["restricted"]
    access = '["in","access","private","no"]'
    # Paths, and the service roads and minor streets the build generates.
    for marks in (r["path"], r["road"]):
        assert marks["overRoads"], shown
        assert marks["type"] == "symbol" and marks["text"] == "\u00d7", shown
        assert access in marks["filter"], shown
    assert '["==","kind","minor_road"]' in r["road"]["filter"], shown
    # Bridge and tunnel stretches carry them too: neither layer may
    # exclude a level, and the path layer still names its kinds.
    assert '["in","kind","other","path"]' in r["path"]["filter"], shown
    for marks in (r["path"], r["road"]):
        assert "is_bridge" not in marks["filter"], shown
        assert "is_tunnel" not in marks["filter"], shown
    # The name label says why, for all of them, and a route drawn over
    # the way hides the Xs with the line.
    assert '["other","path","minor_road"]' in r["note"], shown
    assert "Private" in r["note"] and "No Access" in r["note"], shown
    assert r["hidesWithRoute"], shown


def test_swimming_pools_are_not_drawn_as_water(seen):
    g, shown = _group(seen, "ground")
    assert g["waterFilter"] == '["all",["==","$type","Polygon"],["!=","kind","swimming_pool"]]', shown


def test_buildings_stay_faint_until_z14_then_firm_up_with_an_edge(seen):
    g, shown = _group(seen, "ground")
    b = g["buildings"]
    # Through z14 they are the stock half-strength fill, part of the
    # ground; by z16 they are solid landmarks.
    assert b["colorZooms"] == [14, 16], shown
    assert b["opacity"] == [14, 0.5, 16, 1], shown
    assert (b["next"], b["edgeType"]) == ("buildings_edge", "line"), shown
    assert b["edgeFrom"] == 15.5 and b["edgeFilter"], shown


def test_a_stream_is_a_ribbon_with_edges_not_a_hairline(seen):
    g, shown = _group(seen, "ground")
    ribbon, gap = g["streamWidths"]
    # The edges sit exactly on the ribbon at every zoom, and the ribbon
    # is a hairline only where streams first appear.
    assert ribbon == gap, shown
    assert ribbon[0] <= 0.5 < 1 < ribbon[1] < ribbon[2] <= 4, shown
    # The edges fade in as the ribbon opens, on the streams the ribbon
    # draws and from the zoom it starts at, and wrap a dead end.
    edge = g["streamEdge"]
    assert edge["opacity"] == '["interpolate",["linear"],["zoom"],14,0,15,1]', shown
    assert edge["filter"] == g["streamFilter"] and edge["minzoom"] == 14, shown
    # A canal mapped as a way alone is water too; the flavor skips it.
    assert g["streamFilter"] == '["in","kind","stream","canal"]', shown
    assert edge["cap"] == "round", shown


def test_an_unlabeled_trail_marker_is_marked_for_its_small_size(seen):
    g, shown = _group(seen, "ground")
    # the layer's "#" legend, a numbered post, a post with no ref or name
    assert g["markerSwatches"] == [[False, False], [True, False], [True, True]], shown


def test_waterways_and_terrain_sit_under_the_water_in_order(seen):
    g, shown = _group(seen, "ground")
    present = [i for i in g["order"] if i >= 0]
    # Everything but the terrain (a map can be built without it) is
    # always there.
    assert all(i >= 0 for i in g["order"][:1] + g["order"][3:]), shown
    assert present == sorted(present), shown


def test_the_label_blocker_sits_over_the_road_names_and_follows_the_drawn_routes(seen):
    g, shown = _group(seen, "ground")
    b = g["block"]
    # Directly above the last road-name layer, under the place names:
    # MapLibre places from the top down, so only what is under it yields.
    assert b["below"] == "roads_labels_major", shown
    assert b["above"] not in ("roads_labels_minor", "roads_shields"), shown
    assert b["image"] and b["opacity"] == 0, shown
    # An obstacle, not a label: always placed and never ignored, and
    # the boxes no further apart than the narrowest box.
    assert b["spacing"] == 16, shown
    # One row per drawn way, each at least one lane wide, and none for a
    # way whose routes are all hidden.
    assert b["owners"] > 0 and b["lanesMin"] >= 1, shown
    assert b["ownersHidden"] == 0, shown
    # A rating lane is shared by every difficulty-mode parent; each
    # route-mode parent has its own.
    assert b["counts"][0] == 0 and b["counts"][1] == 1, shown
    both_route = all(b["modes"]) and len(b["modes"]) == 2
    both_rating = not any(b["modes"]) and len(b["modes"]) == 2
    if both_route:
        assert b["counts"][2] == 2, shown
    if both_rating:
        assert b["counts"][2] == 1, shown


def test_the_lanes_stay_under_the_labels(seen):
    g, shown = _group(seen, "laneStack")
    assert g["errors"] == [], shown
    for step in ("boot", "schemeSwitch", "rebuilt", "rebuiltSchemeSwitch"):
        order = g[step]
        assert order.count("lane-stack-top") == 1, f"{step}\n{shown}"
        top = order.index("lane-stack-top")
        lanes = order.index("trail-lanes")
        assert lanes < top, f"{step}\n{shown}"
        clip_arrows = [i for i, id_ in enumerate(order) if id_.startswith("clip-arrow")]
        assert clip_arrows and all(lanes < i < top for i in clip_arrows), f"{step}\n{shown}"
        for prefix in ("trail-label-", "decor-"):
            above = [i for i, id_ in enumerate(order) if id_.startswith(prefix)]
            assert above and min(above) > top, f"{step} {prefix}\n{shown}"
        # The basemap's names stay under the lanes.
        assert order.index("roads_labels_major") < lanes, f"{step}\n{shown}"


def test_way_facts_carry_the_scheduled_parents(seen):
    g, shown = _group(seen, "wayFacts")
    assert g["errors"] == [], shown
    # The example has no direction_schedule, so the fact is there and
    # empty, and ends no lane edge.
    assert g["schedules"] == [], shown
    assert g["scheduled"] and set(g["scheduled"]) == {""}, shown


def test_arrows_follow_the_direction_arrows_option(seen):
    g, shown = _group(seen, "laneArrows")
    assert g["errors"] == [], shown
    assert g["row"] == {"shown": True, "on": True, "help": "Shown on one-way trails."}, shown
    assert g["on"] > 0 and g["off"] == 0 and g["onAgain"] == g["on"], shown
    assert g["offUnsaved"] == 0, shown
    # Off means off under a highlight too.
    assert g["highlightedOff"] == {"options": None, "arrows": 0}, shown
    # Forced on, the arrows have no row.
    assert not _group(seen, "arrowState")[0]["row"]["shown"]


def _assert_on_one_way_trails(arrows, lines):
    """Every arrow lies on a one-way trail and points the way it is ridden."""
    assert arrows
    for arrow in arrows:
        under = [(*nearest(arrow["at"], way["line"]), way["oneway"]) for way in lines]
        closest = min(distance for distance, _, _ in under)
        # Each route on a shared way has its own copy of its line, so all
        # the copies tie. A two-way trail here fails as a wrong place.
        here = [(bearing, oneway) for distance, bearing, oneway in under
                if distance < closest + 0.5]
        assert closest < 15 and all(oneway for _, oneway in here), (arrow["at"], closest, here)
        assert all(follows(arrow, bearing) for bearing, _ in here), (
            arrow["at"], arrow["bearing"], here)


def test_each_arrow_points_along_its_one_way_trail(seen):
    g, _ = _group(seen, "laneArrows")
    _assert_on_one_way_trails(g["drawn"], g["lines"])
    _assert_on_one_way_trails(g["drawnPark"], g["lines"])
    # The views reach edges the graph holds against their way's drawing,
    # where an answer in the wrong frame would point an arrow backwards.
    assert any(held_backwards(a) for a in g["drawn"] + g["drawnPark"])


def test_each_one_way_trail_has_arrows(seen):
    g, _ = _group(seen, "laneArrows")
    for drawn, stretches in (("drawn", "stretches"), ("drawnPark", "stretchesPark")):
        # Four arrow spacings (80 px each) on screen, so that where the
        # first arrow of a row falls cannot decide the result.
        long = [way for way in g[stretches] if way["px"] >= 320]
        assert long, stretches
        for way in long:
            assert any(nearest(arrow["at"], way["line"])[0] < 15 for arrow in g[drawn]), (
                drawn, way["px"], way["line"][0], way["line"][-1])


def test_a_highlighted_routes_arrows_point_along_its_own_trails(seen):
    g, _ = _group(seen, "tappedArrows")
    assert {a["route"] for a in g["drawn"]} == {"2363204"}
    _assert_on_one_way_trails(
        g["drawn"], [way for way in g["lines"] if way["route"] == "2363204"])


def test_arrows_narrow_to_a_highlighted_route(seen):
    g, shown = _group(seen, "laneArrows")
    assert 0 < g["highlighted"] < g["on"], shown
    assert g["cleared"] == g["on"], shown


def test_a_popup_on_a_one_way_trail_of_the_highlighted_route_keeps_its_arrows(seen):
    g, shown = _group(seen, "tappedArrows")
    assert g["errors"] == [], shown
    for step in ("open", "closed"):
        assert g[step]["highlighted"] == "2363204", shown
        assert g[step]["arrows"] == g["before"] > 0, shown
    # The tap opened a one-way trail's popup and lifted that trail.
    assert g["open"]["oneWay"] and g["open"]["lifted"] > 0, shown
    assert not g["closed"]["oneWay"] and g["closed"]["lifted"] == 0, shown


def test_a_popup_on_another_one_way_trail_adds_no_arrows_under_a_highlight(seen):
    g, shown = _group(seen, "tappedArrows")
    off = g["offRoute"]
    # Lifted and bright, but the arrows stay the highlighted route's.
    assert off["oneWay"] and off["lifted"] > 0, shown
    assert off["highlighted"] == "2363202", shown
    assert off["arrows"] == g["beforeOffRoute"] > 0, shown


def test_arrows_come_back_after_the_lane_layer_is_rebuilt(seen):
    g, shown = _group(seen, "laneArrows")
    assert g["rebuilt"] == g["on"] > 0, shown
    # Turned off, they stay off.
    assert g["rebuiltOff"] == 0, shown


def test_arrow_colors_follow_the_color_scheme(seen):
    g, shown = _group(seen, "arrowState")
    assert g["errors"] == [], shown
    # One look for every arrow, and nothing else the plugin could vary.
    assert g["light"] == {
        "color": "#000000", "haloColor": "rgba(255,255,255,0.9)", "spacing": 80}, shown
    assert g["dark"] == {
        "color": "#ffffff", "haloColor": "rgba(0,0,0,0.7)", "spacing": 80}, shown
    assert g["handedOver"] == g["dark"], shown


def test_a_reversed_day_turns_the_arrows(seen):
    g, shown = _group(seen, "arrowState")
    along, back = {"direction": 1}, {"direction": -1}
    # "against" is an edge held against its way's drawing direction, and
    # "disagreeing" one whose ways are drawn both ways, so it has none.
    assert g["ordinary"] == {
        "yes": along, "reversible": along, "none": None, "no": None,
        "second": along, "other": along, "unscheduled": along,
        "reversibleUnscheduled": None,
        "against": back, "disagreeing": None}, shown
    assert g["reversed"] == {
        "yes": back, "reversible": back, "none": None, "no": None,
        "second": back, "other": along, "unscheduled": along,
        "reversibleUnscheduled": None,
        "against": along, "disagreeing": None}, shown
    # The plugin asks again when the day changes, and only then.
    assert g["tick"] == {"handed": [True], "today": ["7"], "withoutLanes": []}, shown
    # On a real one-way trail the arrows turn; none is lost or added.
    real = g["realDay"]
    assert set(real["along"]) == {1, -1}, shown
    assert real["ordinary"] == [{"direction": d} for d in real["along"]], shown
    assert real["reversed"] == [{"direction": -d} for d in real["along"]], shown
    assert real["after"] == real["before"] > 0, shown


def test_the_plugin_is_asked_again_when_the_selection_changes(seen):
    g, shown = _group(seen, "arrowState")
    assert g["selection"] == {
        "lifted": [True], "sameAgain": [], "other": [True], "cleared": [True]}, shown


def test_decide_stretch_arrows(seen):
    g, shown = _group(seen, "decideStretchArrows")
    assert g["errors"] == [], shown
    assert g["rows"] == {
        "bare one-way trail": {"direction": 1},
        "one-way trail, three ordinary routes": {"direction": 1},
        "one-way trail reversed today": {"direction": -1},
        "two-way trail, ordinary routes": None,
        "directed alone": {"direction": 1},
        "directed against coordinates": {"direction": -1},
        "three directed agree": {"direction": 1},
        "two directed oppose": None,
        "out and back at rest": None,
        "four out and back at rest": None,
        "directed with ordinary company": None,
        "event: ordinary company not featured": {"direction": 1},
        "directed against a one-way trail, rest": {"direction": 1},
        "directed against a one-way trail, selected": {"direction": -1, "route": "a"},
        "one selected, out and back": {"direction": 0, "route": "a"},
        "one selected, one way, with opposing company": {"direction": 1, "route": "a"},
        "selected, does not count at rest": {"direction": 1, "route": "a"},
        "unrated lanes selected, one-way trail": {"direction": 1, "route": ""},
        "ordinary selected, two-way trail": None,
        "ordinary selected, one-way trail": {"direction": 1, "route": "a"},
        "selection not on this stretch": None,
        "two selected agree": {"direction": 1},
        "two selected, one out and back": None,
        "event: course against the trail": {"direction": -1},
        "event: course against a trail reversed today": {"direction": 1},
        "event: two courses against the trail": {"direction": -1},
        "event: courses disagree on a one-way trail": {"direction": 1},
        "event: course out and back on a one-way trail": {"direction": 1},
        "event: one against, one out and back": {"direction": 1},
        "event: course with the trail": {"direction": 1},
        "event: course against, undirected featured company": {"direction": -1},
        "event: route against that is not featured": {"direction": 1},
        "event: no directed route on a one-way trail": {"direction": 1},
        "event: bare one-way trail": {"direction": 1},
        "event: courses oppose on a two-way trail": None,
        "regular map: directed against the trail, undirected company": {"direction": 1},
        "event: course against, selected": {"direction": -1, "route": "a"},
        "event: company of a course against, selected": {"direction": -1, "route": "b"},
        "event: rating selected beside a course against": {"direction": 1, "route": ""},
        "event: two undirected selected, course against": {"direction": -1},
        "event: undirected selected, not featured, course against": {
            "direction": -1, "route": "b"},
        "event: undirected selected, courses disagree": {"direction": 1, "route": "b"},
        "event: undirected selected, course out and back": {"direction": 1, "route": "b"},
        "event: undirected selected, route against is not featured": {
            "direction": 1, "route": "b"},
        "event: undirected selected, two-way trail": None,
        "event: directed selected against the other courses": {"direction": 1, "route": "b"},
        "event: directed and undirected selected, course against": None,
        "regular map: undirected selected, directed against": {"direction": 1, "route": "b"},
    }, shown
