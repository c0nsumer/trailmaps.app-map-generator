"""What a whole build of the event fixture writes.

The fixture is a local .osm file, so the build needs no map data from the
network; the seeded cache supplies the vendor libraries.
"""

import json
import re
from pathlib import Path

import pytest
from test_boot_smoke import _build_map, _run_build

FIXTURE_YAML = Path(__file__).with_name("event_fixture.yaml")


@pytest.fixture(scope="module")
def built(tmp_path_factory):
    return Path(_build_map(FIXTURE_YAML, tmp_path_factory.mktemp("event")))


def _trails(out):
    return json.loads((out / "trails.geojson").read_text(encoding="utf-8"))


def _config(out):
    app = (out / "app.js").read_text(encoding="utf-8")
    # raw_decode stops at the object's own end, so no guess at what follows.
    start = re.search(r"const CONFIG = ", app).end()
    return json.JSONDecoder().raw_decode(app, start)[0]


def test_courses_are_the_only_routes(built):
    assert sorted(_trails(built)["metadata"]["routes"]) == ["-101", "-102", "-103"]
    routes = _config(built)["routes"]
    assert len(routes) == 3 and all(r.get("featured") for r in routes.values())


def test_the_race_day_only_route_ships_the_two_color_dash(built):
    route = _config(built)["routes"]["-103"]
    assert route["dashed"] == [2, 1] and route["dashColors"] == ["black", "red"]


def test_the_repeated_way_is_still_measured(built):
    assert _trails(built)["metadata"]["routes"]["-101"].get("repeat_m", 0) > 0


def test_a_second_build_reuses_the_base_and_matches(built):
    before = (built / "trails.geojson").read_bytes()
    printed = _run_build(FIXTURE_YAML, str(built), str(built.parent / "cache"))
    assert "reused from the previous build" in printed
    assert (built / "trails.geojson").read_bytes() == before
