"""What the build tells the app about direction: which routes flip by day
(CONFIG.directionSchedules), and whether the map has arrows to offer
(CONFIG.hasOnewayTrails).

A directed route, a relation tagged oneway=yes, is ridden one way on every
day, so no schedule reaches it.
"""

import copy
from pathlib import Path

import pytest
import yaml
from conftest import MINIMAL_CONFIG, inject_config

from build import _warn_arrows_hidden

EXAMPLE = Path(__file__).resolve().parents[2] / "configs" / "example" / "example.yaml"
TUESDAY = {"reverse_days": ["tuesday"]}
IGNORED = "Course (101) is tagged oneway=yes, so its direction_schedule entry is ignored"

# Course 101 and ordinary route 102 are the children of super-relation 200
# and share way 21.
TRAILS = {
    "metadata": {
        "routes": {"101": {"name": "Course", "directed": True}, "102": {"name": "Plain"}},
        "super_relation_expansions": {"200": ["101", "102"]},
    },
    "features": [
        {"properties": {"route_id": "101", "shared_routes": ["101", "102"],
                        "way_ids": [21], "oneway": "", "ride": [[0, 1, 1]]}},
        {"properties": {"route_id": "102", "shared_routes": ["101", "102"],
                        "way_ids": [21], "oneway": ""}},
    ],
}


def _inject(schedule=None, trails=TRAILS):
    # Deep copy: the injector mutates the metadata it is given.
    config = dict(MINIMAL_CONFIG)
    if schedule:
        config["direction_schedule"] = schedule
    return inject_config(config, copy.deepcopy(trails))


def _without_directed(trails):
    plain = copy.deepcopy(trails)
    for info in plain["metadata"]["routes"].values():
        info.pop("directed", None)
    for f in plain["features"]:
        f["properties"].pop("ride", None)
    return plain


@pytest.mark.parametrize("schedule, scheduled, warnings", [
    ({"per_route": {101: TUESDAY}}, [], 1),
    ({"per_route": {200: TUESDAY}}, ["102"], 1),
    # Its own entry and its parent's are still one route
    ({"per_route": {101: TUESDAY, 200: TUESDAY}}, ["102"], 1),
    # A system-wide rule names no route, so there is no entry to report
    (TUESDAY, ["102"], 0),
    # An opt-out asks for what a directed route does anyway
    ({**TUESDAY, "per_route": {101: {"reverse_days": []}}}, ["102"], 0),
], ids=["per_route", "super-relation", "both", "system-wide", "opt-out"])
def test_a_directed_route_gets_no_direction_schedule(schedule, scheduled, warnings, capsys):
    obj = _inject(schedule)
    assert obj["directionSchedules"] == {rid: TUESDAY for rid in scheduled}
    assert [rid for rid, r in obj["routes"].items() if r.get("hasDirectionSchedule")] == scheduled
    out = capsys.readouterr().out
    assert out.count("is ignored") == out.count(IGNORED) == warnings


def test_an_ordinary_route_sharing_a_way_keeps_its_schedule():
    obj = _inject({"per_route": {101: TUESDAY, 102: {"reverse_days": ["friday"]}}})
    assert obj["directionSchedules"] == {"102": {"reverse_days": ["friday"]}}


def _reversible_course():
    trails = copy.deepcopy(TRAILS)
    trails["features"] = trails["features"][:1]
    trails["features"][0]["properties"].update(shared_routes=["101"], oneway="reversible")
    return trails


@pytest.mark.parametrize("schedule", [{"per_route": {101: TUESDAY}}, TUESDAY])
def test_a_reversible_way_under_a_directed_scheduled_route_still_builds(schedule):
    assert "101" not in _inject(schedule, _reversible_course())["directionSchedules"]


def test_a_reversible_way_under_an_unscheduled_directed_route_still_fails(capsys):
    with pytest.raises(SystemExit):
        _inject(trails=_reversible_course())
    assert "oneway=reversible" in capsys.readouterr().out


def _shared_reversible():
    """Way 21 is reversible, under directed 101 and ordinary 102."""
    trails = copy.deepcopy(TRAILS)
    for f in trails["features"]:
        f["properties"]["oneway"] = "reversible"
    return trails


@pytest.mark.parametrize("schedule", [
    {"per_route": {101: TUESDAY}},
    {**TUESDAY, "per_route": {102: {"reverse_days": []}}},
], ids=["per_route", "opted-out"])
def test_an_ignored_schedule_does_not_cover_an_ordinary_route(schedule, capsys):
    # Route 102 would draw the way's arrows, and they would never turn.
    with pytest.raises(SystemExit):
        _inject(schedule, _shared_reversible())
    out = capsys.readouterr().out
    assert "way/21  →  ['101', '102']" in out
    assert "ignores its schedule" in out


@pytest.mark.parametrize("schedule", [
    {"per_route": {102: TUESDAY}}, {"per_route": {101: TUESDAY, 102: TUESDAY}}, TUESDAY,
], ids=["ordinary only", "both", "system-wide"])
def test_an_ordinary_routes_schedule_covers_a_way_shared_with_a_directed_one(schedule):
    assert _inject(schedule, _shared_reversible())["directionSchedules"] == {"102": TUESDAY}


def test_an_ignored_schedule_covers_a_way_whose_routes_are_all_directed():
    trails = _shared_reversible()
    trails["metadata"]["routes"]["102"]["directed"] = True
    assert _inject({"per_route": {101: TUESDAY}}, trails)["directionSchedules"] == {}


def test_without_a_directed_route_one_scheduled_parent_covers_a_shared_way(capsys):
    trails = _without_directed(_shared_reversible())
    assert _inject({"per_route": {101: TUESDAY}}, trails)["directionSchedules"] == {"101": TUESDAY}
    with pytest.raises(SystemExit):
        _inject(trails=trails)
    assert "ignores its schedule" not in capsys.readouterr().out


def test_a_map_with_only_directed_routes_has_oneway_trails():
    assert _inject()["hasOnewayTrails"] is True
    assert _inject(trails=_without_directed(TRAILS))["hasOnewayTrails"] is False


def test_the_hidden_arrows_warning_counts_a_directed_routes_segments(capsys):
    config = {"default_visible": [], "forced_visible": []}
    _warn_arrows_hidden(config, copy.deepcopy(TRAILS))
    assert "Map has 1 one-way trail segment(s)" in capsys.readouterr().out
    _warn_arrows_hidden(config, _without_directed(TRAILS))
    assert capsys.readouterr().out == ""


def test_an_undirected_map_injects_the_same_config(capsys):
    config = {**MINIMAL_CONFIG, **yaml.safe_load(EXAMPLE.read_text(encoding="utf-8"))}
    trails = _without_directed(TRAILS)
    obj = inject_config(copy.deepcopy(config), copy.deepcopy(trails))
    assert obj["directionSchedules"] == {}
    assert obj["hasOnewayTrails"] is False
    assert all("directed" not in r and "hasDirectionSchedule" not in r
               for r in obj["routes"].values())
    trails["features"][1]["properties"]["oneway"] = "yes"
    obj = inject_config({**config, "direction_schedule": TUESDAY}, trails)
    assert obj["directionSchedules"] == {"101": TUESDAY, "102": TUESDAY}
    assert obj["hasOnewayTrails"] is True
    assert capsys.readouterr().out == ""


def test_a_custom_or_inline_route_with_a_oneway_is_directed():
    trails = _without_directed(TRAILS)
    trails["features"][1]["properties"]["oneway"] = "yes"  # a mapped way's own tag
    for cid, oneway in (("tagged", "yes"), ("plain", "")):
        trails["metadata"]["routes"][cid] = {"name": cid, "isCustom": True}
        trails["features"].append({"properties": {
            "route_id": cid, "shared_routes": [cid], "way_ids": [], "oneway": oneway,
            "isCustom": True}})
    routes = _inject(trails=trails)["routes"]
    assert {rid: info["directed"] for rid, info in routes.items() if "directed" in info} == {
        "tagged": True}
