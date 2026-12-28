"""What a whole build of the event fixture writes.

The fixture is a local .osm file, so the build needs no map data from the
network; the seeded cache supplies the vendor libraries.
"""

import json
import re
import shutil
import urllib.parse
from pathlib import Path

import pytest
import yaml
from fetch_pois import POI_SHOW_FLAGS
from test_boot_smoke import _build_map, _run_build

FIXTURE_YAML = Path(__file__).with_name("event_fixture.yaml")


@pytest.fixture(scope="module")
def built(tmp_path_factory):
    return Path(_build_map(FIXTURE_YAML, tmp_path_factory.mktemp("event")))


def _json(out, name):
    return json.loads((out / name).read_text(encoding="utf-8"))


def _trails(out):
    return _json(out, "trails.geojson")


def _poi_props(out):
    return [f["properties"] for f in _json(out, "pois.geojson")["features"]]


def _event_props(out):
    return [p for p in _poi_props(out) if p["poi_type"] == "event"]


def _config(out):
    app = (out / "app.js").read_text(encoding="utf-8")
    # raw_decode stops at the object's own end, so no guess at what follows.
    start = re.search(r"const CONFIG = ", app).end()
    return json.JSONDecoder().raw_decode(app, start)[0]


def test_courses_are_the_only_routes(built):
    assert sorted(_trails(built)["metadata"]["routes"]) == ["-101", "-102", "-103"]
    routes = _config(built)["routes"]
    assert len(routes) == 3 and all(r.get("featured") for r in routes.values())


def test_the_race_day_only_route_ships_a_lane_of_tape(built):
    route = _config(built)["routes"]["-103"]
    assert route["tapeLane"] is True and route["dashed"] is False
    assert route["colour"] == "black"


def test_only_the_race_day_only_route_ships_the_tape(built):
    routes = _config(built)["routes"]
    assert routes["-103"]["noPreride"] is True
    assert routes["-103"]["tapeColors"] == ["black", "#FFD400"]
    # Absent, not false: a course's entry is as it was before the tape.
    assert not any({"noPreride", "tapeColors", "tapeLane"} & routes[r].keys()
                   for r in ("-101", "-102"))


def test_the_repeated_way_is_still_measured(built):
    assert _trails(built)["metadata"]["routes"]["-101"].get("repeat_m", 0) > 0


def test_a_second_build_reuses_the_base_and_matches(built, tmp_path):
    # On a copy: the module's other tests read `built` as the first build left it.
    again = Path(shutil.copytree(built, tmp_path / "out"))
    printed = _run_build(FIXTURE_YAML, str(again), str(built.parent / "cache"))
    assert "reused from the previous build" in printed
    assert (again / "trails.geojson").read_bytes() == (built / "trails.geojson").read_bytes()


def test_bounds_reach_the_far_point(built):
    assert _config(built)["bbox"][2] > -83.1760  # node -35


def test_event_members_are_not_park_pois(built):
    types = [p["poi_type"] for p in _poi_props(built)]
    # The event's node is tagged amenity=toilets; the guidepost is the park's.
    assert "toilet" not in types
    assert types.count("trail_marker") == 1


def test_points_ship_with_kind_and_group(built):
    ev = _event_props(built)
    by = {p["name"]: p for p in ev}
    assert len(ev) == 6
    assert (by["ALPHA"]["kind"], by["ALPHA"]["group"]) == ("post", "course")
    assert "kind" not in by["Mystery"] and "group" not in by["Start"]


def test_the_tagged_toilet_draws_once(built):
    assert [p["poi_type"] for p in _poi_props(built) if p.get("name") == "Toilets"] == ["event"]


def test_shapes_ship(built):
    feats = _json(built, "event.geojson")["features"]
    assert sorted(f["properties"]["shape"] for f in feats) == ["line", "zone", "zone"]
    by = {f["properties"]["name"]: f["properties"] for f in feats}
    assert {p["group"] for p in by.values()} == {"infield"}  # one of them untagged
    assert by["Team Tents"]["label_minzoom"] < by["Closed Parking"]["label_minzoom"]


def test_config_carries_the_groups(built):
    c = _config(built)
    assert c["hasEventPois"] is True and c["hasEventShapes"] is True
    assert c["eventGroups"] == ["infield", "course"]


def test_event_geojson_is_precached(built):
    sw = (built / "sw.js").read_text(encoding="utf-8")
    start = re.search(r"const SW_CONFIG = ", sw).end()
    urls = json.JSONDecoder().raw_decode(sw, start)[0]["PRECACHE_URLS"]
    assert "event.geojson" in {urllib.parse.unquote(u) for u in urls}


def test_points_survive_every_show_flag_off(tmp_path):
    config = yaml.safe_load(FIXTURE_YAML.read_text(encoding="utf-8"))
    config["osm_file"] = str(FIXTURE_YAML.with_name("event_fixture.osm"))
    config.update(dict.fromkeys(POI_SHOW_FLAGS, False))
    path = tmp_path / "event.yaml"
    path.write_text(yaml.safe_dump(config), encoding="utf-8")
    out = Path(_build_map(path, tmp_path))
    assert len(_poi_props(out)) == len(_event_props(out)) == 6


def test_a_course_colour_the_map_cannot_use_is_dropped_with_a_warning(built, tmp_path):
    # A point's rule, not only the route fetch's: that one keeps url() out
    # of CSS and lets a typo through.
    osm = FIXTURE_YAML.with_name("event_fixture.osm").read_text(encoding="utf-8")
    assert osm.count("<tag k='colour' v='#7A1F5C' />") == 1
    (tmp_path / "event.osm").write_text(
        osm.replace("<tag k='colour' v='#7A1F5C' />", "<tag k='colour' v='purpel' />"),
        encoding="utf-8")
    config = yaml.safe_load(FIXTURE_YAML.read_text(encoding="utf-8"))
    config["osm_file"] = str(tmp_path / "event.osm")
    path = tmp_path / "event.yaml"
    path.write_text(yaml.safe_dump(config), encoding="utf-8")
    out = tmp_path / "out"
    printed = _run_build(path, str(out), str(built.parent / "cache"))
    assert ("course relation -101 (Advanced Course): colour=purpel is not a CSS color "
            "name or an opaque hex color, ignored") in printed
    routes = _config(out)["routes"]
    assert routes["-101"]["colour"] is None
    assert routes["-102"]["colour"] == "#F08A1C"
