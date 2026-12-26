"""The event fixture in headless Chromium: how event points, zones, and
lines draw, what a tap on them answers, and how Search finds the points.

One driver run (event_runtime.mjs) observes everything; each test here
judges one behavior from its observations. Skips under the same
conditions as test_boot_smoke.py, whose helpers it borrows.
"""

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from test_boot_smoke import (
    PLAYWRIGHT,
    REPO_ROOT,
    _build_map,
    _find_chromium,
    _free_port,
    _wait_for_port,
)

DRIVER = Path(__file__).with_name("event_runtime.mjs")
FIXTURE_YAML = Path(__file__).with_name("event_fixture.yaml")

FLAG = "M14.4,6L14,4H5V21H7V14H12.6L13,16H20V6H14.4Z"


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

    out_dir = _build_map(FIXTURE_YAML, tmp_path_factory.mktemp("event-runtime"))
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
    observed = json.loads(proc.stdout)
    assert observed["crashed"] == {}, "\n".join(observed["crashed"].values())
    return observed


def _marker(seen, name, key="markers"):
    return next(m for m in seen[key] if m["name"] == name)


def test_no_page_errors(seen):
    assert seen["errors"] == []


def test_location_draws_as_a_callout(seen):
    alpha = _marker(seen, "ALPHA")
    assert "event-location-callout" in alpha["className"] and alpha["text"] == "ALPHA"
    assert "event-poi-marker" not in alpha["className"]
    assert alpha["hasSvg"] is False


def test_callout_sits_beside_its_point(seen):
    alpha = _marker(seen, "ALPHA")
    # MapLibre rounds a marker to whole pixels.
    assert abs(alpha["leftFromPoint"]) <= 1 and abs(alpha["centerFromPoint"]) <= 1
    first_aid = _marker(seen, "First Aid")
    assert abs(first_aid["leftFromPoint"] + first_aid["width"] / 2) <= 1


def test_callout_wears_the_event_color_in_both_schemes(seen):
    light, dark = _marker(seen, "ALPHA"), _marker(seen, "ALPHA", "markersDark")
    assert light["borderColor"] == dark["borderColor"] == "rgb(179, 38, 30)"
    assert light["background"] != dark["background"]
    assert light["color"] != dark["color"]


def test_other_kinds_draw_a_glyph_chip_with_the_name_under(seen):
    aid = _marker(seen, "First Aid")
    assert "event-poi-marker" in aid["className"] and aid["hasSvg"]
    assert aid["label"] == "First Aid"
    assert aid["glyphPath"] == seen["kinds"]["first_aid"] != FLAG


def test_unknown_kind_keeps_the_flag(seen):
    # The whole marker, not only the glyph: this is how every event POI
    # drew before kinds existed, and one without a kind still must.
    m = _marker(seen, "Mystery")
    assert m["className"].split() == [
        "poi-marker", "event-poi-marker", "maplibregl-marker", "maplibregl-marker-anchor-center"]
    assert m["html"] == (
        f'<svg viewBox="0 0 24 24" fill="#fff" aria-hidden="true"><path d="{FLAG}"></path></svg>'
        '<span class="event-poi-marker-label">Mystery</span>')


def test_search_matches_group_and_kind_names(seen):
    assert {"ALPHA", "BRAVO"} <= set(seen["searchMarshals"])
    assert "Start" not in seen["searchMarshals"]
    assert "First Aid" in seen["searchAid"]
    # Neither is named for water; only one is of that kind.
    assert "Main" in seen["searchWater"] and "ALPHA" not in seen["searchWater"]


def test_search_rows_and_the_chip_show_the_kind(seen):
    glyphs, kinds = seen["searchRowGlyphs"], seen["kinds"]
    assert glyphs["ALPHA"] == kinds["location"]
    assert glyphs["Toilets"] == kinds["toilet"]
    assert glyphs["Mystery"] == FLAG
    # The row for every event point at once stands for no one kind.
    assert glyphs["Event Markers"] == FLAG
    assert seen["chipGlyph"] == kinds["first_aid"]


def test_same_named_points_are_both_findable(seen):
    assert len(set(seen["alphaUids"])) == 2
    assert [r["name"] for r in seen["alphaRow"]] == ["ALPHA"]
    assert "2" in seen["alphaRow"][0]["meta"]
    assert sorted(seen["alphaHighlighted"]) == sorted(seen["alphaUids"])


def test_same_name_different_kinds_shows_the_flag(seen):
    main = next(r for r in seen["awkwardRows"] if r["name"] == "Main")
    assert main["glyph"] == FLAG


def test_a_nameless_point_goes_by_its_kind(seen):
    _, location, water, bare = seen["awkwardMarkers"][:4]
    assert location["text"] == location["name"] == location["popupTitle"] == "Location"
    assert water["label"] == water["name"] == water["popupTitle"] == "Water"
    # No name and no kind: the texts an event POI has always fallen back to.
    assert (bare["name"], bare["popupTitle"]) == ("Event marker", "Event Marker")
    rows = {r["name"] for r in seen["awkwardRows"]}
    assert {"Location", "Water"} <= rows and "" not in rows


def test_a_kind_the_runtime_does_not_know_draws_the_flag(seen):
    banana, constructor = seen["awkwardMarkers"][8:10]
    assert banana["glyphPath"] == constructor["glyphPath"] == FLAG
    assert (banana["label"], constructor["label"]) == ("Odd", "Odder")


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


def test_a_zone_with_nothing_to_say_opens_no_popup(seen):
    assert seen["namelessZonePopups"] == []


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
