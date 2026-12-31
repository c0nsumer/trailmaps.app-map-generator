"""The event fixture in headless Chromium: how event points, zones, and
lines draw, what a tap on them answers, how Search finds the points, and
how groups turn on and off.

One driver run (event_runtime.mjs) observes everything; each test here
judges one behavior from its observations. Skips under the same
conditions as test_boot_smoke.py, whose helpers it borrows.
"""

import contextlib
import json
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ElementTree
from pathlib import Path

import pytest
from arrow_headings import follows, held_backwards, nearest
from test_boot_smoke import (
    PLAYWRIGHT,
    REPO_ROOT,
    _build_map,
    _find_chromium,
    _free_port,
    _wait_for_port,
)

pytestmark = pytest.mark.browser

DRIVER = Path(__file__).with_name("event_runtime.mjs")
FIXTURE_YAML = Path(__file__).with_name("event_fixture.yaml")
EXAMPLE_YAML = REPO_ROOT / "configs" / "example" / "example-event.yaml"

# The example's trails as an ordinary map that mixes the color modes, for
# the lane graph that is built per visibility pass. The Short Course is
# drawn by rating, so its oneway=yes gives it no direction and its
# schedule holds.
MIXED_YAML = f"""\
name: Mixed Modes
slug: mixed-modes
osm_file: {EXAMPLE_YAML.with_suffix(".osm")}
relations: [-101, -102, -103]
color_by_difficulty: [-102]
direction_schedule:
  per_route:
    -102: {{reverse_days: [tuesday]}}
"""

# Two reversible ways drawn head to head. The driver sets the day itself.
REVERSIBLE_YAML = f"""\
name: Reversible Ways
slug: reversible-ways
osm_file: {Path(__file__).with_name("reversible_fixture.osm")}
relations: [-101]
direction_schedule:
  reverse_days: [tuesday]
trailheads:  # the driver waits for a point
- {{name: Start, coordinates: [-87.6, 46.5]}}
"""

# The example with one color for its race-day-only route.
ONE_COLOR_YAML = f"""\
name: One Color
slug: one-color
osm_file: {EXAMPLE_YAML.with_suffix(".osm")}
event_mode:
  relation: auto
  no_preride_style: {{colors: [blue]}}
"""

# Inline event routes on the example's ways, so that they share coordinates
# with each other and with the Long Course. By route: its ways, and whether
# each is ridden along its drawing order. All but "plain" are one-way.
INLINE_ROUTES = {
    "against": [("-12", False)],             # the Long Course rides it along
    "with": [("-13", True)],                 # as the Long Course does
    "loop": [("-17", True)],
    "counter": [("-17", False)],
    "climb": [("-18", True), ("-18", False)],  # out and back
    "lone": [("-16", True)],
    "directed": [("-23", True)],
    "plain": [("-23", True)],
}
INLINE_YAML = f"""\
name: Inline Routes
slug: inline-routes
osm_file: {EXAMPLE_YAML.with_suffix(".osm")}
relations: [-101]
event_mode:
  featured: [-101]
  routes:
{{routes}}
  pois:  # as event maps had them before kinds and groups
  - {{{{name: Old Start, coordinates: [-83.0925, 43.6040]}}}}
  - {{{{name: Old Tent, coordinates: [-83.0927, 43.6042]}}}}
custom_routes:  # not featured
{{context}}
trailheads:  # the driver waits for a point
- {{{{name: Start, coordinates: [-83.0875, 43.6075]}}}}
"""

# An ordinary map with one-way custom routes on mapped ways of an ordinary
# route: "upstream" against a way tagged oneway=yes, "farm" along a two-way.
CUSTOM_ROUTES = {"upstream": [("-17", False)], "farm": [("-18", True)]}
CUSTOM_YAML = """\
name: Custom Routes
slug: custom-routes
osm_file: custom.osm
relations: [-103]
custom_routes:
{routes}
trailheads:  # the driver waits for a point
- {{name: Start, coordinates: [-83.0875, 43.6075]}}
"""

# The same one-way trail on an event map, with "upstream" an inline route.
INLINE_ONEWAY_YAML = """\
name: Inline Against One-Way
slug: inline-oneway
osm_file: custom.osm
relations: [-103]
event_mode:
  featured: [-103]
  routes:
{routes}
trailheads:  # the driver waits for a point
- {{name: Start, coordinates: [-83.0875, 43.6075]}}
"""


def _example_way(way_id):
    """The [lng, lat] points of one way of the example event."""
    root = ElementTree.parse(EXAMPLE_YAML.with_suffix(".osm")).getroot()
    nodes = {n.get("id"): [float(n.get("lon")), float(n.get("lat"))] for n in root.iter("node")}
    return [nodes[nd.get("ref")] for nd in root.find(f"way[@id='{way_id}']").iter("nd")]


def _route_entry(folder, cid, line, oneway="yes"):
    """Writes the route's geometry file; returns its config line."""
    (folder / f"{cid}.geojson").write_text(json.dumps({
        "type": "Feature", "properties": {},
        "geometry": {"type": "LineString", "coordinates": line}}), encoding="utf-8")
    return (f"  - {{id: {cid}, name: {cid}, color: '#b3261e', "
            f"geometry: {cid}.geojson, oneway: '{oneway}'}}")


def _route_entries(folder, routes):
    entries = []
    for cid, legs in routes.items():
        line = [point for way_id, along in legs
                for point in _example_way(way_id)[::1 if along else -1]]
        entries.append(_route_entry(folder, cid, line, "" if cid == "plain" else "yes"))
    return "\n".join(entries)


def _context_line():
    # Part of a zone's outline, which no route is on.
    return _example_way("-21")[:3]


def _write_inline_config(folder):
    path = folder / "inline.yaml"
    path.write_text(INLINE_YAML.format(
        routes=_route_entries(folder, INLINE_ROUTES),
        context=_route_entry(folder, "context", _context_line())), encoding="utf-8")
    return path


def _write_custom_configs(folder):
    """The ordinary map and the event map over the same custom.osm."""
    osm = EXAMPLE_YAML.with_suffix(".osm").read_text(encoding="utf-8")
    for old, new in (
            ("<tag k='name' v='Field Crossing' />",
             "<tag k='name' v='Field Crossing' /><tag k='oneway' v='yes' />"),
            ("<member type='way' ref='-17' role='' />",
             "<member type='way' ref='-17' role='' /><member type='way' ref='-18' role='' />")):
        assert osm.count(old) == 1
        osm = osm.replace(old, new)
    (folder / "custom.osm").write_text(osm, encoding="utf-8")
    ordinary, event = folder / "custom.yaml", folder / "inline_oneway.yaml"
    ordinary.write_text(CUSTOM_YAML.format(routes=_route_entries(folder, CUSTOM_ROUTES)),
                        encoding="utf-8")
    upstream = _route_entries(folder, {"upstream": CUSTOM_ROUTES["upstream"]})
    event.write_text(INLINE_ONEWAY_YAML.format(routes=upstream), encoding="utf-8")
    return ordinary, event


FLAG = "M14.4,6L14,4H5V21H7V14H12.6L13,16H20V6H14.4Z"


@contextlib.contextmanager
def _served(out_dir):
    port = _free_port()
    server = subprocess.Popen(
        [sys.executable, str(REPO_ROOT / "scripts" / "serve.py"), out_dir,
         "--port", str(port)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        assert _wait_for_port(port, server), "dev server did not start"
        yield f"http://127.0.0.1:{port}/"
    finally:
        server.terminate()
        server.wait(timeout=10)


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

    configs = tmp_path_factory.mktemp("configs")
    mixed, reversible = configs / "mixed.yaml", configs / "reversible.yaml"
    mixed.write_text(MIXED_YAML, encoding="utf-8")
    reversible.write_text(REVERSIBLE_YAML, encoding="utf-8")
    one_color = configs / "one_color.yaml"
    one_color.write_text(ONE_COLOR_YAML, encoding="utf-8")
    with contextlib.ExitStack() as servers:
        urls = [servers.enter_context(_served(_build_map(config, tmp_path_factory.mktemp("map"))))
                for config in (FIXTURE_YAML, EXAMPLE_YAML, mixed, reversible,
                               _write_inline_config(configs), *_write_custom_configs(configs),
                               one_color)]
        proc = subprocess.run(
            [node, str(DRIVER), urls[0], chromium, *urls[1:]],
            cwd=REPO_ROOT, capture_output=True, text=True, timeout=420)

    if proc.returncode == 2:
        pytest.skip(f"Chromium would not launch here:\n{proc.stderr}")
    assert proc.returncode == 0, proc.stderr
    observed = json.loads(proc.stdout)
    assert observed["crashed"] == {}, "\n".join(observed["crashed"].values())
    return observed


def _marker(seen, name, key="markers"):
    return next(m for m in seen[key] if m["name"] == name)


def test_no_page_errors(seen):
    assert seen["errors"] == []


def test_post_draws_as_a_callout(seen):
    alpha = _marker(seen, "ALPHA")
    assert "event-post-callout" in alpha["className"] and alpha["text"] == "ALPHA"
    assert "event-poi-marker" not in alpha["className"]
    assert alpha["hasSvg"] is False


def test_callout_sits_beside_its_point(seen):
    alpha = _marker(seen, "ALPHA")
    # MapLibre rounds a marker to whole pixels.
    assert abs(alpha["leftFromPoint"]) <= 1 and abs(alpha["centerFromPoint"]) <= 1
    medical = _marker(seen, "First Aid")
    assert abs(medical["leftFromPoint"] + medical["width"] / 2) <= 1


def test_callout_wears_the_event_color_in_both_schemes(seen):
    light, dark = _marker(seen, "ALPHA"), _marker(seen, "ALPHA", "markersDark")
    assert light["borderColor"] == dark["borderColor"] == "rgb(179, 38, 30)"
    assert light["background"] != dark["background"]
    assert light["color"] != dark["color"]


EVENT_RED, BLUE, YELLOW = "rgb(179, 38, 30)", "rgb(46, 111, 217)", "rgb(255, 255, 0)"
WHITE, NEAR_BLACK = "rgb(255, 255, 255)", "rgb(20, 20, 15)"


@pytest.mark.parametrize("key", ["markers", "markersDark"])
def test_a_points_own_colour_fills_its_chip(seen, key):
    pale, plain = _marker(seen, "Toilets", key), _marker(seen, "First Aid", key)
    assert (pale["background"], pale["glyphFill"]) == (YELLOW, "#14140F")
    assert (plain["background"], plain["glyphFill"]) == (EVENT_RED, "#fff")


@pytest.mark.parametrize("key", ["markers", "markersDark"])
def test_a_colored_post_changes_only_its_border(seen, key):
    blue, plain = _marker(seen, "BRAVO", key), _marker(seen, "ALPHA", key)
    assert (blue["borderColor"], plain["borderColor"]) == (BLUE, EVENT_RED)
    assert (blue["background"], blue["color"]) == (plain["background"], plain["color"])


def test_an_off_groups_colored_point_keeps_its_color_through_search(seen):
    pale = seen["ownColor"]["pale"]
    assert (pale["row"]["fill"], pale["row"]["ink"]) == (YELLOW, NEAR_BLACK)
    assert (pale["chipFill"], pale["chipInk"]) == (YELLOW, NEAR_BLACK)


def test_a_post_searches_as_its_label(seen):
    # The row and the chip wear the on-map label: the name on the
    # sheet's colors, edged in the point's color or the event's.
    blue, plain = seen["ownColor"]["post"], seen["ownColor"]["plain"]
    assert (blue["row"]["label"], blue["chipLabel"]) == ("BRAVO", "BRAVO")
    assert (plain["row"]["label"], plain["chipLabel"]) == ("ALPHA", "ALPHA")
    assert (blue["row"]["edge"], blue["chipEdge"]) == (BLUE, BLUE)
    assert (plain["row"]["edge"], plain["chipEdge"]) == (EVENT_RED, EVENT_RED)
    assert blue["row"]["fill"] == plain["row"]["fill"] not in (BLUE, EVENT_RED)
    assert blue["row"]["ink"] == plain["row"]["ink"]


def test_a_point_without_a_colour_searches_as_before(seen):
    plain = seen["ownColor"]["chip"]
    assert (plain["row"]["fill"], plain["row"]["ink"]) == (EVENT_RED, WHITE)
    assert (plain["chipFill"], plain["chipInk"]) == (EVENT_RED, WHITE)


def test_a_row_for_differently_colored_points_takes_the_event_color(seen):
    assert seen["searchRowFills"]["Infield"] == EVENT_RED


def test_the_example_shows_a_colored_point(seen):
    fills = {m["name"]: m["background"] for m in seen["exampleMarkers"]}
    assert fills["Neutral Support"] == BLUE
    assert fills["Lap"] == fills["First Aid"] == "rgb(211, 47, 47)"


def test_other_kinds_draw_a_glyph_chip_with_the_name_under(seen):
    aid = _marker(seen, "First Aid")
    assert "event-poi-marker" in aid["className"] and aid["hasSvg"]
    assert aid["label"] == "First Aid"
    assert aid["glyphPath"] == seen["kinds"]["medical"] != FLAG


def test_unknown_kind_keeps_the_flag(seen):
    # The whole marker, not only the glyph: this is how every event POI
    # drew before kinds existed, and one without a kind still must.
    m = _marker(seen, "Mystery")
    assert m["className"].split() == [
        "poi-marker", "event-poi-marker", "no-card",  # nothing to say, so no card
        "maplibregl-marker", "maplibregl-marker-anchor-center"]
    assert m["html"] == (
        f'<svg viewBox="0 0 24 24" fill="#fff" aria-hidden="true"><path d="{FLAG}"></path></svg>'
        '<span class="event-poi-marker-label">Mystery</span>')


def test_search_matches_kind_names(seen):
    assert "First Aid" in seen["searchAid"]
    # Neither is named for water; only one is of that kind.
    assert "Main" in seen["searchWater"] and "ALPHA" not in seen["searchWater"]


def test_search_rows_and_the_chip_show_the_kind(seen):
    glyphs, kinds = seen["searchRowGlyphs"], seen["kinds"]
    # A post's row shows its label, as the map does, and no glyph.
    assert glyphs["ALPHA"] is None
    assert glyphs["Toilets"] == kinds["toilet"]
    assert glyphs["Mystery"] == FLAG
    # The row for a whole group wears the group's glyph, as in Options.
    assert glyphs["Infield"] == seen["groupGlyphs"]["infield"]
    assert glyphs["On Course"] == seen["groupGlyphs"]["course"]
    assert seen["chipGlyph"] == kinds["medical"]


def test_same_named_points_are_both_findable(seen):
    assert len(set(seen["alphaUids"])) == 2
    assert [r["name"] for r in seen["alphaRow"]] == ["ALPHA"]
    assert "2" in seen["alphaRow"][0]["meta"]
    assert sorted(seen["alphaHighlighted"]) == sorted(seen["alphaUids"])


def test_same_named_points_of_two_kinds_get_a_row_each(seen):
    mains = [r for r in seen["awkwardRows"] if r["name"] == "Main"]
    assert sorted(r["glyph"] for r in mains) == sorted(
        [seen["kinds"]["water"], seen["kinds"]["toilet"]])
    twins = [r for r in seen["groupSearch"]["all"] if r["name"] == "Twin"]
    assert sorted((r["meta"], r["members"]) for r in twins) == [
        ("info", [["Twin", "info", "infield"]]), ("lap", [["Twin", "lap", "course"]])]
    assert len({r["uid"] for r in twins}) == 2


@pytest.mark.parametrize(("name", "meta"), [
    ("Start", "start"), ("Coin", "token"), ("Feed", "aid station"), ("ALPHA", "post"),
    # No known kind: a place in its group, or an event marker in neither.
    ("Stage", "place"), ("Place", "place"), ("Odd", "event marker"),
    ("Infield", "places (\u00d7 7)"), ("On Course", "places (\u00d7 8)"),
    ("Event Markers", "event marker (\u00d7 2)"),
])
def test_the_type_line_names_the_kind(seen, name, meta):
    assert [r["meta"] for r in seen["groupSearch"]["all"] if r["name"] == name] == [meta]


# A point's own group wins over its kind's.
IN_SEARCH = {
    "infield": {"First Aid", "Toilets", "Twin", "Jug", "Stage", "Place"},
    "course": {"ALPHA", "BRAVO", "Start", "Coin", "Feed", "Twin", "Far Loo", "Jug"},
    "": {"Mystery", "Odd"},
}


@pytest.mark.parametrize(("search", "group", "row"), [
    ("infield", "infield", "Infield"), ("course", "course", "On Course"),
    ("onCourse", "course", "On Course"), ("event", "", "Event Markers")])
def test_a_groups_name_finds_its_points_only(seen, search, group, row):
    rows = seen["groupSearch"][search]
    # The row for the whole group leads the list and holds all of it.
    assert rows[0]["name"] == row
    assert {name for name, _, _ in rows[0]["members"]} == IN_SEARCH[group]
    assert {g for r in rows for _, _, g in r["members"]} == {group}
    assert {r["name"] for r in rows[1:]} == IN_SEARCH[group]


def test_a_groups_own_rows_do_not_reach_into_the_other(seen):
    def jugs(search):
        return [(r["meta"], [m[2] for m in r["members"]])
                for r in seen["groupSearch"][search] if r["name"] == "Jug"]

    assert jugs("infield") == [("water (\u00d7 2)", ["infield", "infield"])]
    assert jugs("course") == [("water", ["course"])]
    # Searched by name they are one row, whose link names all three.
    [(meta, groups)] = jugs("jug")
    assert meta == "water (\u00d7 3)" and sorted(groups) == ["course", "infield", "infield"]


def test_the_course_row_highlights_its_points_and_survives_its_link(seen):
    picked = seen["groupSearch"]["pickedCourse"]
    assert picked["names"] == sorted(IN_SEARCH["course"])
    assert "On Course (\u00d7 8)" in picked["chip"]
    assert seen["groupSearch"]["reopenedCourse"] == picked


def test_an_old_all_event_points_link_still_resolves(seen):
    found, every = seen["groupSearch"]["oldCategory"]
    assert found == every > 0


def test_a_nameless_point_goes_by_its_kind(seen):
    _, post, water, bare = seen["awkwardMarkers"][:4]
    assert post["text"] == post["name"] == "Post"
    assert post["popupTitle"] is None  # nothing to say, so no card
    assert water["label"] == water["name"] == water["popupTitle"] == "Water"
    # No name and no kind: the texts an event POI has always fallen back to.
    assert (bare["name"], bare["popupTitle"]) == ("Event marker", "Event Marker")
    rows = {r["name"] for r in seen["awkwardRows"]}
    assert {"Post", "Water"} <= rows and "" not in rows


def test_a_kind_the_runtime_does_not_know_draws_the_flag(seen):
    banana, constructor = seen["awkwardMarkers"][8:10]
    assert banana["glyphPath"] == constructor["glyphPath"] == FLAG
    assert (banana["label"], constructor["label"]) == ("Odd", "Odder")


@pytest.mark.parametrize("key, title", [("described", "Aid 1"), ("directed", "Parking")])
def test_a_point_with_something_to_say_opens_a_card(seen, key, title):
    point = seen["cards"][key]
    assert point["titles"] == [title]
    assert (point["role"], point["tabindex"]) == ("button", "0")
    assert (point["cursor"], point["pointerEvents"]) == ("pointer", "auto")


def test_directions_alone_is_enough_for_a_card(seen):
    assert "Get Directions" in seen["cards"]["directed"]["text"]


def test_a_point_with_nothing_to_say_is_only_a_marker(seen):
    point = seen["cards"]["silent"]
    assert "Food Trucks" not in point["titles"]
    # As a toilet marker: a picture, not a Tab stop, and no click target.
    assert (point["role"], point["tabindex"]) == ("img", None)
    assert (point["cursor"], point["pointerEvents"]) == ("default", "none")


def test_a_search_pick_of_a_silent_point_outlines_it_without_a_card(seen):
    assert seen["cards"]["silentPick"] == {"outlined": ["Food Trucks"], "popups": 0}


@pytest.mark.parametrize("scheme", ["light", "dark"])
@pytest.mark.parametrize("name, color", [
    ("Plain card", EVENT_RED), ("Own card", BLUE), ("Post card", BLUE)])
def test_a_points_card_has_a_strip_in_its_color(seen, scheme, name, color):
    card = seen["strips"][scheme][name]
    assert (card["strip"], card["stripWidth"], card["paddingLeft"]) == (color, "4px", "18px")


def test_a_search_pick_of_an_off_groups_point_keeps_the_strip_color(seen):
    assert seen["strips"]["searched"] == BLUE


def test_only_marker_cards_have_a_strip(seen):
    lot = seen["strips"]["light"]["Lot"]
    assert (lot["strip"], lot["paddingLeft"]) == ("rgb(41, 128, 185)", "18px")
    assert seen["strips"]["zoneStrip"] == "none"


def test_a_description_of_spaces_is_no_description(seen):
    assert seen["strips"]["light"]["Blank"] is None
    assert seen["strips"]["light"]["Drive"]["description"] is None


def test_a_zone_still_opens_its_card(seen):
    assert seen["cards"]["zoneTitles"] == ["Spectator Parking"]


def test_names_from_the_file_are_text(seen):
    tent, mess = seen["awkwardMarkers"][4:6]
    assert tent["text"] == tent["popupTitle"] == '<b>Tent</b> & "Co"'
    assert mess["label"] == mess["popupTitle"] == "<i>Mess</i>"
    assert seen["injectedTags"] == 0


SHAPE_LAYERS = ["event-zone-fill", "event-zone-outline", "event-line", "event-zone-label"]


def test_zones_and_lines_draw_under_the_trails(seen):
    order = seen["layerOrder"]
    lanes = seen["laneLayerIndex"]
    assert lanes >= 0
    assert order.index("event-zone-fill") < order.index("event-zone-outline") \
        < order.index("event-line") < lanes < order.index("event-zone-label")


def test_a_highlight_wash_covers_the_zones(seen):
    # With the wash under them, zones would stay bright while the
    # basemap around them receded.
    order = seen["layerOrder"]
    assert order.index("event-line") < order.index("dim-tint")
    assert seen["zoneTextUnderHighlight"] != seen["shapePaintDark"]["text"]


def test_a_small_zone_drops_its_label_when_zoomed_out(seen):
    assert "Team Tents" in seen["zoneLabelsAtZ19"] and "Closed Parking" in seen["zoneLabelsAtZ19"]
    assert "Closed Parking" not in seen["zoneLabelsAtZ14"]
    # Each zone goes by its own size, not one zoom for all.
    assert seen["zoneLabelsAtZ17"] == ["Team Tents"]


def test_a_zone_is_labeled_once(seen):
    # MapLibre labels a polygon once per tile it touches.
    assert seen["bigZoneLabels"].count("Over the trail") == 1


def test_a_zone_label_sits_inside_its_zone(seen):
    assert seen["uLabelPoint"] == [8, 5]


def test_tapping_a_zone_shows_its_name_and_description(seen):
    assert "Closed Parking" in seen["zonePopup"] and "Closed on race day" in seen["zonePopup"]


def test_tapping_a_line_shows_its_name(seen):
    assert "Start/Finish lane" in seen["linePopup"]
    assert "popup-event-poi" in seen["linePopups"][0]["className"]


def test_the_cursor_is_a_pointer_only_where_a_click_opens_a_card(seen):
    assert seen["cursorOverLine"] == "pointer"
    # Cleared, MapLibre's grab hand shows; held, its grabbing hand.
    assert seen["cursorOverGround"] == ""
    assert seen["cursorWhileHeld"] == ""
    assert seen["cursorAfterRelease"] == "pointer"


def test_a_shape_popup_closes_like_a_trail_popup(seen):
    assert seen["popupsAfterEscape"] == 0
    assert seen["popupsAfterGroundTap"] == 0


def test_a_trail_or_a_marker_in_a_zone_wins_the_tap(seen):
    assert [p["title"] for p in seen["trailInZonePopups"]] == ["Ridge Run"]
    assert [p["title"] for p in seen["zoneBesideTrailPopups"]] == ["Over the trail"]
    assert [p["title"] for p in seen["markerInZonePopups"]] == ["In the zone"]


def test_shape_names_and_descriptions_are_text(seen):
    (zone,), (line,) = seen["hostileZonePopups"], seen["hostileLinePopups"]
    assert zone["title"] == "<b>Tent</b>"
    assert '<img src="x"> & <u>more</u>' in zone["text"]
    assert line["title"] == "<i>Chute</i>"
    assert zone["tags"] == line["tags"] == 0


def test_a_zone_with_only_a_name_opens_no_popup(seen):
    # Its name is its label on the map, so a card would only repeat it.
    assert seen["nameOnlyZonePopups"] == []


def test_zones_are_not_in_search(seen):
    assert seen["searchZone"] == []


def test_shapes_survive_a_scheme_switch(seen):
    light, dark = seen["shapePaintLight"], seen["shapePaintDark"]
    assert light["ids"] == dark["ids"] == SHAPE_LAYERS
    assert "#333333" in light["line"] and "#dddddd" in dark["line"]
    assert light["text"] == light["tokens"]["labelText"]
    assert dark["text"] == dark["tokens"]["labelText"] != light["text"]
    assert seen["layerOrderDark"] == seen["layerOrder"]
    assert {"event-zone-fill", "event-zone-outline", "event-zone-label"} \
        <= set(seen["shapesDrawnDark"])


def test_a_failed_shapes_fetch_leaves_the_map_working(seen):
    failed = seen["shapesFailed"]
    assert failed["warned"] and failed["toast"] == ""
    assert not failed["source"] and failed["layers"] == [] and failed["popups"] == []
    assert failed["markers"] > 0


def test_a_map_without_shapes_does_nothing_new(seen):
    plain = seen["noShapes"]
    assert plain["flipped"]
    assert plain["requests"] == [] and plain["queries"] == 0
    assert not plain["source"] and plain["layers"] == [] and plain["popups"] == []


EVERY_POINT = ["ALPHA", "BRAVO", "First Aid", "Mystery", "Start", "Toilets"]
# Mystery has no known kind and no group, so no row hides it.
WITHOUT_COURSE = ["First Aid", "Mystery", "Toilets"]
WITHOUT_INFIELD = ["ALPHA", "BRAVO", "Mystery", "Start"]
STORED = "event-fixture.mtb.event.group."


def _draws_nothing(state):
    return [state[k] for k in (
        "zonesRendered", "outlinesRendered", "zoneLabels", "linesRendered")] == [[], [], [], []]


def test_group_rows_lead_the_places_section(seen):
    v = seen["firstVisit"]
    assert v["sections"] == ["Trails", "Places", "Preferences"]
    assert v["placesTitle"] == "Places"
    assert v["placesRowIds"][:3] == [
        "toggle-event-group-infield", "toggle-event-group-course", "toggle-markers"]


def test_a_group_row_wears_the_groups_own_glyph(seen):
    s, glyphs = seen["groupSwatches"], seen["groupGlyphs"]
    event_color = "rgb(179, 38, 30)"
    assert glyphs["infield"] != glyphs["course"]
    assert glyphs["infield"] not in seen["kinds"].values()
    assert glyphs["course"] not in seen["kinds"].values()
    # Whatever the group holds (several kinds, posts alone, points of one
    # color, zones and a line alone), its row is the same.
    for rows in s.values():
        for name, swatch in rows.items():
            assert swatch["first"] and not swatch["slash"]
            group = "infield" if name == "Infield" else "course"
            assert (swatch["glyph"], swatch["fill"]) == (glyphs[group], event_color)


def test_an_off_groups_swatch_is_dimmed(seen):
    infield, course = seen["afterToggle"]["swatches"]
    assert not infield["slash"] and infield["ink"] == "rgb(255, 255, 255)"
    assert course["slash"] and course["fill"] == "rgba(0, 0, 0, 0)"
    assert course["ink"] != infield["ink"]


def test_first_visit_shows_every_group(seen):
    v = seen["firstVisit"]
    assert v["rows"] == v["pillLabels"] == ["Infield", "On Course"]
    assert v["on"] == ["true", "true"]
    assert v["mounted"] == EVERY_POINT
    assert v["zonesRendered"] == ["Closed Parking", "Team Tents"]
    assert v["linesRendered"] == ["Start/Finish lane"]
    assert v["stored"] == {}


def test_a_toggle_persists_across_a_reload(seen):
    assert seen["afterToggle"]["mounted"] == WITHOUT_COURSE
    after = seen["afterToggleAndReload"]
    assert after["mounted"] == WITHOUT_INFIELD
    assert after["on"] == ["false", "true"]
    assert after["stored"] == {STORED + "course": "true", STORED + "infield": "false"}


def test_turning_a_group_off_hides_its_zones_and_lines(seen):
    assert _draws_nothing(seen["infieldOff"])
    assert "First Aid" not in seen["infieldOff"]["mounted"]
    back = seen["infieldBackOn"]
    assert back["zonesRendered"] == ["Closed Parking", "Team Tents"]
    assert back["zoneLabels"] == ["Team Tents"] and "First Aid" in back["mounted"]


def test_a_hidden_shape_does_not_answer_a_tap(seen):
    assert seen["infieldOffTaps"] == []


def test_a_card_closes_with_its_group(seen):
    assert [p["title"] for p in seen["popupsBeforeInfieldOff"]] == ["Closed Parking"]
    assert seen["popupsAfterInfieldOff"] == 0


def test_a_group_stays_off_across_a_scheme_switch(seen):
    assert _draws_nothing(seen["infieldOffDark"])


def test_lost_shape_layers_come_back_with_the_group_still_off(seen):
    assert seen["layersRestored"] == SHAPE_LAYERS
    assert _draws_nothing(seen["infieldOffRestored"])


def test_a_search_pick_shows_an_off_group_until_cleared(seen):
    s = seen["searchPick"]
    assert s["mountedWhilePicked"] == EVERY_POINT
    assert "Far Tent" in s["zonesWhilePicked"] and "Far Tent" not in s["zonesAfterClear"]
    # The row still tells the rider's own choice.
    assert s["onWhilePicked"] == ["true", "false"]
    assert s["mountedAfterClear"] == WITHOUT_COURSE
    assert s["mountedAfter"] == dict.fromkeys(
        ["escape", "anotherPoint", "route"], WITHOUT_COURSE)
    assert s["storedAfter"] == {STORED + "course": "false"}
    assert s["shareHash"].startswith("#share=")


def test_a_shared_pick_shows_its_off_group_until_cleared(seen):
    s = seen["sharedPick"]
    assert s["path"].startswith("#share=")
    assert s["picked"] == ["ALPHA"]
    assert "ALPHA" in s["mountedWhilePicked"]
    assert s["mountedAfterClear"] == WITHOUT_COURSE
    assert s["on"] == ["true", "false"]
    # The pick changes nothing the rider set.
    assert s["stored"] == {STORED + "course": "false"}


def test_a_toggle_under_a_search_pick(seen):
    s = seen["searchPick"]
    assert "ALPHA" in s["mountedOffUnderPick"]
    assert "ALPHA" in s["mountedOnOutlivesPick"]
    assert "ALPHA" not in s["mountedOffAgain"]


def test_a_groups_hash_is_ignored(seen):
    g = seen["oldGroupsLink"]
    assert g["errors"] == [] and g["unavailable"] is False
    assert g["rows"] == ["Infield", "On Course"] and g["on"] == ["false", "true"]
    assert g["mounted"] == WITHOUT_INFIELD
    assert g["stored"] == {STORED + "Gone": "true", STORED + "infield": "false"}


def test_points_with_no_kind_and_no_group_have_no_rows(seen):
    state = seen["noGroups"]
    assert state["config"] == [] and state["rows"] == []
    assert state["placesRowIds"][0] == "toggle-markers"
    assert state["mounted"] == ["Old Start", "Old Tent"]
    assert set(state["uids"]) == {"event:event"}
    for listed in (state["search"], state["typed"]):
        assert [(r["name"], r["meta"], r["glyph"]) for r in listed
                if r["name"].startswith(("Event", "Old"))] == [
            ("Event Markers", "event marker (\u00d7 2)", FLAG),
            ("Old Start", "event marker", FLAG), ("Old Tent", "event marker", FLAG)]
    assert state["course"] == []


def test_a_group_with_nothing_in_it_has_no_row(seen):
    state = seen["oneGroup"]
    assert state["rows"] == ["On Course"] and state["mounted"] == ["ALPHA", "BRAVO"]


def test_a_page_without_the_places_section_still_boots(seen):
    page = seen["noPlaces"]
    assert page["places"] is False and page["rows"] == 0
    assert page["mounted"] == EVERY_POINT
    assert page["unavailable"] is False
    assert page["trailTap"] == ["Ridge Run"]


def test_a_malformed_shapes_file_leaves_the_map_working(seen):
    bad = seen["malformedShapes"]
    assert not bad["source"] and bad["layers"] == []
    assert bad["markers"] == 6 and bad["rows"] == 2


def test_the_plugin_is_given_the_riding_order(seen):
    g = seen["ridingOrder"]
    assert g["console"] == []
    # In riding order, by trail; the finish is two ways of one name.
    assert g["rides"] == {
        "-101": ["Start Straight", "Meadow Climb", "Ridge Loop", "Orchard Flow",
                 "Orchard Return", "Short Cut", "Short Cut", "Creek Return"],
        "-102": ["Start Straight", "Meadow Climb", "Short Cut",
                 "Creek Return", "Creek Return"]}
    # Every leg goes on from the one before it.
    assert g["joined"] == [[False] + [True] * 7, [False] + [True] * 4]
    lanes = {(m["route"], m["trail"]): m["ride"] for m in g["lanes"]}
    assert {trail for (route, trail), ride in lanes.items() if ride == 0} == {"Short Cut"}
    assert lanes["-101", "Short Cut"] == 0 and lanes["-102", "Short Cut"] in (1, -1)
    for m in g["lanes"]:
        assert (m["ride"] is None) == (m["route"] == "-103"), m


def test_a_mixed_map_directs_only_the_route_lane(seen):
    g = seen["mixedModes"]
    assert g["console"] == []
    # The Short Course's lane is keyed by its rating, unrated here.
    assert g["rides"] == ["-101"]
    assert {m["route"] for m in g["lanes"]} == {"-101", "-103", ""}
    for m in g["lanes"]:
        assert (m["ride"] is None) == (m["route"] != "-101"), m


def test_a_borrowed_copy_lends_no_ride(seen):
    borrowed = seen["mixedModes"]["borrowed"]
    # Each parent's own copies taken away in turn, so its lanes are made
    # from the other's; only the course's own copies carry its ride.
    assert borrowed["rating"] and not any(borrowed["rating"])
    assert borrowed["route"] and not any(borrowed["route"])
    assert seen["mixedModes"]["ownRide"] is True


def test_way_facts_name_a_hidden_scheduled_parent(seen):
    g = seen["mixedModes"]
    expected = {"Start Straight": "-102", "Meadow Climb": "-102", "Short Cut": "-102",
                "Creek Return": "-102", "Ridge Loop": "", "Orchard Flow": "",
                "Orchard Return": "", "Field Crossing": ""}
    assert g["scheduled"] == expected
    del expected["Field Crossing"]  # hidden along with the Short Course
    assert g["scheduledCourseOnly"] == expected


def test_the_example_courses_have_arrows(seen):
    g = seen["courseArrows"]
    # The plugin warns when it turns a ride down, and would then draw none.
    assert g["console"] == []
    assert g["row"] == {
        "shown": True, "on": True,
        "help": "Shown on one-way trails and along routes with a set direction."}
    assert g["on"] > 0 and g["off"] == 0 and g["onAgain"] == g["on"]
    # The Race Day Only course has no direction, but its trail now does.
    assert g["withReversible"] > g["on"]


def _ridden_course(relation_id):
    """A course of the example event as (way id, points) in riding order.

    Read from the event file alone: the relation's members in order, each
    turned to go on from where the one before it ended.
    """
    root = ElementTree.parse(EXAMPLE_YAML.with_suffix(".osm")).getroot()
    members = [m.get("ref") for m in root.find(f"relation[@id='{relation_id}']").iter("member")]
    legs = [(way_id, _example_way(way_id)) for way_id in members]
    # The first way starts at the end the second one does not touch.
    if legs[0][1][0] in (legs[1][1][0], legs[1][1][-1]):
        legs[0] = (legs[0][0], legs[0][1][::-1])
    for i in range(1, len(legs)):
        way_id, points = legs[i]
        if points[0] != legs[i - 1][1][-1]:
            legs[i] = (way_id, points[::-1])
        assert legs[i][1][0] == legs[i - 1][1][-1], (relation_id, way_id)
    return legs


def _by_way(arrows):
    """The arrows by the trail way of the example event each lies on."""
    ways = {way_id: _example_way(way_id) for way_id in (str(-n) for n in range(11, 21))}
    found = {}
    for arrow in arrows:
        distance, way_id = min((nearest(arrow["at"], line)[0], w) for w, line in ways.items())
        assert distance < 15, (arrow, way_id, distance)
        found.setdefault(way_id, []).append(arrow)
    return found


def _assert_rides(way_id, arrows, legs):
    """Every arrow on the way points along one of the passes over it."""
    passes = [points for leg, points in legs if leg == way_id]
    assert passes, (way_id, arrows)
    for arrow in arrows:
        assert any(follows(arrow, nearest(arrow["at"], p)[1]) for p in passes), (
            way_id, arrow["at"], arrow["bearing"], [nearest(arrow["at"], p)[1] for p in passes])


def test_at_rest_each_arrow_points_the_way_its_stretch_is_ridden(seen):
    found = _by_way(seen["courseArrows"]["rest"])
    legs = _ridden_course("-101") + _ridden_course("-102")
    # None on the Short Cut (-14), which the Long Course rides both ways.
    # Ridge Loop (-13) and the lower Creek Return (-16) have one course each.
    assert "-14" not in found and {"-13", "-16"} <= found.keys(), sorted(found)
    for way_id, arrows in found.items():
        _assert_rides(way_id, arrows, legs)
    # Some edges are held against their way, where an answer in the wrong
    # frame would point an arrow backwards.
    assert any(held_backwards(a) for a in seen["courseArrows"]["rest"])


def test_the_long_courses_arrows_point_both_ways_on_the_short_cut(seen):
    arrows = seen["courseArrows"]["long"]
    assert {a["route"] for a in arrows} == {"-101"}
    found = _by_way(arrows)
    legs = _ridden_course("-101")
    for way_id, on_way in found.items():
        _assert_rides(way_id, on_way, legs)
    short_cut = _example_way("-14")
    assert {follows(a, nearest(a["at"], short_cut)[1])
            for a in found.get("-14", [])} == {True, False}, found.get("-14")


def test_a_highlighted_course_has_no_arrows_with_the_option_off(seen):
    assert seen["courseArrows"]["longOff"] == 0


def test_a_course_in_reverse_leads_a_one_way_trails_arrows(seen):
    # Orchard Flow (-19) is one-way, and the Long Course rides it against
    # its tag. The arrows are read off the map, so this holds whichever way
    # round the graph keeps the edge.
    arrows = _by_way(seen["courseArrows"]["orchard"]).get("-19", [])
    against = _example_way("-19")[::-1]
    assert arrows and all(follows(a, nearest(a["at"], against)[1]) for a in arrows), arrows
    # Centered on the lanes, not on the course's.
    assert {a["route"] for a in arrows} == {None}
    # Race Day Only has no direction of its own. Selecting it must not turn
    # the arrows around.
    selected = _by_way(seen["courseArrows"]["orchardRaceDay"]).get("-19", [])
    assert selected and all(
        follows(a, nearest(a["at"], against)[1]) for a in selected), selected
    # It has no lane there to put them on.
    assert {a["route"] for a in selected} == {None}
    # The trail is still one-way for everyone, and the popup says so.
    (popup,) = seen["courseArrows"]["orchardTap"]
    assert "Orchard Flow" in popup["text"] and "One-way" in popup["text"], popup


def _by_lanes(answers):
    return {(a["trail"], *a["lanes"]): a["answer"] for a in answers}


def test_an_event_map_at_rest_shows_arrows_where_its_courses_agree(seen):
    g = seen["courseAnswers"]
    assert g["console"] == []
    # The Long Course rides the Short Cut out and back.
    assert _by_lanes(g["rest"])["Short Cut", "-101", "-102"] is None
    assert _by_lanes(g["rest"])["Field Crossing", "-103"] is None
    directed = [a for a in g["rest"] if a["trail"] not in ("Short Cut", "Field Crossing")]
    # The end of Creek Return, which the Short Course rides alone, is one.
    assert ["-102"] in [a["lanes"] for a in directed]
    for a in directed:
        assert a["answer"] == {"direction": a["rode"]}, a


def test_a_highlighted_course_shows_its_own_direction_everywhere(seen):
    for a in seen["courseAnswers"]["long"]:
        if "-101" not in a["lanes"]:
            assert a["answer"] is None, a
        else:
            direction = 0 if a["trail"] == "Short Cut" else a["rode"]
            assert a["answer"] == {"direction": direction, "route": "-101"}, a
    climb = seen["courseAnswers"]["climb"]
    assert climb["arrows"] >= 2
    assert {"trail": "Short Cut", "route": "-101"} in climb["edges"]
    assert {e["route"] for e in climb["edges"]} == {"-101"}


def test_a_highlighted_route_with_no_direction_shows_arrows_only_on_a_one_way_trail(seen):
    answers = {a["trail"]: a["answer"] for a in seen["courseAnswers"]["undirected"]}
    # There it goes the way the course rides the trail, against its tag.
    on_flow = answers.pop("Orchard Flow")
    (course,) = [a for a in seen["courseAnswers"]["rest"] if a["trail"] == "Orchard Flow"]
    assert on_flow == {"direction": course["rode"]}
    assert set(map(str, answers.values())) == {"None"}


def test_only_featured_routes_have_a_say_at_rest(seen):
    g = seen["courseAnswers"]
    stretch = ("Meadow Climb", "-101", "-102")
    assert _by_lanes(g["ordinaryCompany"])[stretch] is None
    assert _by_lanes(g["contextCompany"])[stretch] == _by_lanes(g["rest"])[stretch] is not None


def test_an_unscheduled_reversible_way_follows_its_courses(seen):
    # Such a way builds when only directed routes ride it. No schedule says
    # which way it runs, and how it happens to be drawn says nothing.
    for a in seen["courseAnswers"]["unscheduledReversible"]:
        # Orchard Flow's undirected company, Race Day Only, has no lane there.
        quiet = a["trail"] in ("Short Cut", "Field Crossing")
        assert a["answer"] == (None if quiet else {"direction": a["rode"]}), a


def test_a_course_and_a_race_day_only_route_make_a_taped_run(seen):
    g = seen["tapeRules"]
    assert g["console"] == []
    assert g["all"]["runs"] == {"1": "r1", "5": "r1,r2"}
    # The race-day-only copies are gone there, and every other copy says so.
    assert g["all"]["lanes"] == [
        [1, "c1", "r1"], [1, "x", "r1"], [2, "r1"], [3, "c1"], [4, "x"], [4, "r1"],
        [5, "c2", "r1,r2"]]
    assert g["courseHidden"]["runs"] == {"5": "r1,r2"}
    for case in ("raceDayHidden", "noRaceDayRoute"):
        assert g[case]["runs"] == {} and g[case]["same"] is True, case


def test_the_tape_hangs_on_the_outermost_lanes(seen):
    assert seen["tapeRules"]["sides"] == [[[-1, 1]], [[-1], [1]], [[-1], [], [1]]]


def test_tape_pieces_join_into_one_line_a_side(seen):
    assert seen["tapeRules"]["joined"] == {
        "lane and its connectors": [[-1, "1 2 3 4"]],
        "both sides of one lane": [[-1, "1 2 3"], [1, "1 2 3"]],
        "next edge head on": [[-1, "1 2 3"], [1, "1 2 3"]],
        "another look": [[-1, "1 2"], [-1, "2 3"]],
        "apart": [[-1, "1 2"], [-1, "5 6"]],
        "middle of a lane, head on": [[0, "1 2 3 4"]],
    }


def test_tape_pieces_run_along_their_edge(seen):
    assert seen["tapeRules"]["along"] == {
        "ridden along": "1 2 3", "ridden against": "3 2 1", "both ways, lane": "1 2 3",
        "both ways, connector along": "3 4", "both ways, connector against": "3 4",
        "both ways, connector away from the start": "0 1",
    }


def test_the_example_tapes_only_the_stretch_its_course_shares(seen):
    g = seen["tape"]
    assert g["console"] == []
    assert sorted(g["edges"]) == [
        ["Field Crossing", ["-103"], None], ["Orchard Flow", ["-101"], "-103"]]
    assert g["order"] == [
        "dim-tint", "race-day-tape-casing", "race-day-tape-stripes", "trail-tap-glow",
        "race-day-tape-lift", "race-day-lane-casing", "race-day-lane-stripes",
        "trail-lanes"]
    assert g["courseHidden"] == [["-103"]]


def test_the_tape_follows_the_selection(seen):
    def tape(dimmed):
        return [{"part": "tape", "side": side, "dimmed": dimmed} for side in (-1, 1)]

    def lane(dimmed):
        return [{"part": "lane", "dimmed": dimmed}]
    g = seen["tape"]
    assert g["rest"] == tape(False) + lane(False)
    assert g["course"] == tape(False) + lane(True)
    assert g["other"] == tape(True) + lane(True)
    # Both kinds glow: the taped stretch and the route's own lane.
    lift = {"part": "lift"}
    assert [p for p in g["raceDay"] if p != lift] == tape(False) + lane(False)
    assert g["raceDay"][0] == g["raceDay"][-2] == lift


def test_the_race_day_lane_is_striped_where_no_course_rides(seen):
    g = seen["raceDayLane"]
    assert g["console"] == []
    alone = {"on": ["Field Crossing"], "lines": 1}
    assert g["rest"] == alone and g["back"] == alone
    assert g["hidden"] == {"on": [], "lines": 0}
    assert g["courseHidden"]["on"] == ["Field Crossing", "Orchard Flow"]
    assert g["imageAfterFlip"] is True


def test_the_race_day_swatches_are_striped(seen):
    g = seen["raceDayLane"]
    assert g["models"] == {"raceDay": [True, "svg"], "course": [False, "span"]}
    striped = {"striped": True, "fills": ["black", "#FFD400"]}
    assert [s for s in g["panel"] if s["striped"]] == [striped]
    # The route's own lane: listed once in its tape, with no row above.
    assert g["chip"] == [striped] and g["popup"] == [[False, 1]]


def test_one_race_day_color_draws_solid(seen):
    g = seen["raceDayLane"]["oneColor"]
    assert g["console"] == []
    assert g["image"] is False and g["patterns"] == 0 and g["laneLayers"] == []
    assert g["tapeColor"] == "blue" and g["parts"] == ["tape"]
    assert g["lane"] == {"color": "blue", "name": "Race Day Only"}
    assert not any(s["striped"] for s in g["panel"])


def test_the_popup_says_race_day_only(seen):
    taps = seen["tape"]["taps"]
    (popup,) = taps["taped"]
    assert "Race day only" in popup["text"] and "in part" not in popup["text"], popup
    assert popup["raceDayRow"] and popup["stripedSwatches"] == 1, popup
    # Where the route draws its own lane it is in the list of routes, so
    # the row would only say it twice.
    (popup,) = taps["alone"]
    assert not popup["raceDayRow"] and "Part of Route:Race Day Only" in popup["text"], popup
    (popup,) = taps["course"]
    assert "ace day" not in popup["text"], popup


def test_a_yaml_built_event_map_has_no_tape(seen):
    assert seen["noTape"] == {
        "source": False, "layers": [], "image": False, "shipped": True, "marked": False}


def _runs(seen, highlighted, on, map_name="inlineRoutes"):
    """The answer, on the map, for the one edge that route `on` rides."""
    edges = [e for e in seen[map_name][highlighted] if on in e["lanes"]]
    assert len(edges) == 1, edges
    return edges[0]["route"], edges[0]["runs"]


def _ends(way_id):
    points = _example_way(way_id)
    return [[round(v, 4) for v in p] for p in (points[0], points[-1])]


def test_opposing_inline_routes_show_only_when_one_is_highlighted(seen):
    assert seen["inlineRoutes"]["console"] == []
    assert _runs(seen, "rest", "loop") == (None, None)
    assert _runs(seen, "loop", "loop") == ("loop", _ends("-17"))
    assert _runs(seen, "counter", "loop") == ("counter", _ends("-17")[::-1])


def test_an_inline_out_and_back_shows_both_ways_when_highlighted(seen):
    assert _runs(seen, "rest", "climb") == (None, None)
    assert _runs(seen, "climb", "climb") == ("climb", "both")


def test_an_inline_route_does_not_speak_for_a_course_it_opposes(seen):
    assert _runs(seen, "rest", "against") == (None, None)
    assert _runs(seen, "against", "against") == ("against", _ends("-12")[::-1])


def test_an_inline_route_that_agrees_with_a_course_keeps_the_arrows(seen):
    assert _runs(seen, "rest", "with") == (None, _ends("-13"))


def test_an_inline_routes_oneway_is_not_the_trails(seen):
    # Company with no direction goes both ways there, at rest and highlighted.
    assert _runs(seen, "rest", "plain") == (None, None)
    assert _runs(seen, "plain", "plain") == (None, None)
    assert _runs(seen, "directed", "plain") == ("directed", _ends("-23"))


def test_an_inline_route_alone_shows_its_direction(seen):
    assert _runs(seen, "rest", "lone") == (None, _ends("-16"))
    assert _runs(seen, "lone", "lone") == ("lone", _ends("-16"))


def test_a_context_route_with_a_oneway_keeps_its_arrows_at_rest(seen):
    line = [[round(v, 4) for v in p] for p in _context_line()]
    assert _runs(seen, "rest", "context") == (None, [line[0], line[-1]])


def test_a_custom_route_along_a_two_way_trail_shows_its_direction(seen):
    assert seen["customRoutes"]["console"] == []
    # At rest the mapped route on the way goes both ways.
    assert _runs(seen, "rest", "farm", "customRoutes") == (None, None)
    assert _runs(seen, "farm", "farm", "customRoutes") == ("farm", _ends("-18"))
    assert _runs(seen, "alone", "farm", "customRoutes") == (None, _ends("-18"))


def test_a_custom_route_against_a_one_way_trail_leaves_the_trails_arrows(seen):
    assert _runs(seen, "rest", "upstream", "customRoutes") == (None, _ends("-17"))
    assert _runs(seen, "-103", "upstream", "customRoutes") == ("-103", _ends("-17"))
    assert _runs(seen, "upstream", "upstream", "customRoutes") == (
        "upstream", _ends("-17")[::-1])


def test_an_inline_route_against_a_one_way_trail_leads_an_event_maps_arrows(seen):
    assert seen["inlineOneway"]["console"] == []
    race = _ends("-17")[::-1]
    assert _runs(seen, "rest", "upstream", "inlineOneway") == (None, race)
    assert _runs(seen, "upstream", "upstream", "inlineOneway") == ("upstream", race)
    assert _runs(seen, "-103", "upstream", "inlineOneway") == ("-103", race)


def test_arrows_narrow_to_a_highlighted_rating(seen):
    g = seen["ratingArrows"]
    assert g["console"] == []
    assert g["row"]["help"] == (
        "Shown on one-way trails and along routes with a set direction. Some reverse by day.")
    # At rest and under the rating, the one-way trail; the course shows its
    # whole ride, which at rest its undirected company keeps quiet.
    assert 0 < g["rating"] < g["all"] and g["course"] > 0
    # A route with no direction has only its one-way trail to show.
    assert g["undirected"] == ["Orchard Flow"]
    assert g["cleared"] == g["all"]


def test_a_highlighted_rating_keeps_one_way_trail_arrows(seen):
    for a in seen["ratingArrows"]["ratingAnswers"]:
        if a["trail"] == "Creek Return" and a["rated"]:
            assert a["answer"] == {"direction": 1, "route": ""}, a
        else:
            assert a["answer"] is None, a
    assert any(a["answer"] for a in seen["ratingArrows"]["ratingAnswers"])


def test_reversible_ways_drawn_head_to_head_each_have_their_own_direction(seen):
    g = seen["headToHead"]
    assert g["console"] == []
    assert g["tags"] == ["reversible", "reversible"]
    # Each edge keeps the direction its own way is drawn in. Both end at
    # the shared node, so their arrows point at each other, and away from
    # each other on a reversed day.
    assert sorted(g["ordinary"]) == [[46.5, 46.502], [46.504, 46.502]]
    assert sorted(g["reversed"]) == [[46.502, 46.5], [46.502, 46.504]]
    assert g["arrowEdges"] == [0, 1]


def test_the_popup_says_one_way_only_for_a_tagged_trail(seen):
    # "loop" and "counter" share a way and oppose each other, and "lone"
    # is alone on its way. Neither way is tagged one-way.
    for name in ("loop", "lone"):
        (popup,) = seen["inlineRoutes"]["taps"][name]
        assert name in popup["text"] and "One-way" not in popup["text"], popup
    # "upstream" runs against a way tagged oneway=yes.
    (popup,) = seen["customRoutes"]["taps"]["upstream"]
    assert "upstream" in popup["text"] and "One-way" in popup["text"], popup
