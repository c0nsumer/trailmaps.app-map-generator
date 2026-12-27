"""Tests for osm_diff.py - snapshot comparison for refresh vetting.

Covers the two design properties the module exists to guarantee:

* a re-merge that moves ways between merged features (because a tag changed
  the merge signature) must NOT read as wholesale churn, and
* vertex-level geometry noise must NOT be reported as an edit.

Everything here is offline: diff_snapshots takes parsed dicts.

Run from repo root:
    python -m pytest scripts/tests/test_osm_diff.py -v
"""



import pytest
from fetch_trails import build_geojson
from osm_diff import diff_snapshots, format_report, summarize
from route_walk import rides, walk


def _feature(way_ids, coords, *, route_id="1", trail="", imba="", oneway="",
             freeride=False):
    return {
        "type": "Feature",
        "properties": {
            "route_id": route_id,
            "trail_name": trail,
            "imba_difficulty": imba,
            "freeride": freeride,
            "oneway": oneway,
            "way_ids": list(way_ids),
            "shared_routes": [route_id],
        },
        "geometry": {"type": "LineString", "coordinates": coords},
    }


def _snap(features, routes=None, supers=None, ts="2026-07-01T00:00:00Z"):
    return {
        "type": "FeatureCollection",
        "features": features,
        "metadata": {
            "routes": routes if routes is not None else {"1": {
                "name": "Main Loop", "colour": "orange", "ref": "",
                "seasonal": "",
            }},
            "super_relation_expansions": supers or {},
            "data_timestamp": ts,
        },
    }


def _route(name, colour="orange"):
    return {"name": name, "colour": colour, "ref": "", "seasonal": ""}


# A ~780 m leg and a ~780 m continuation, at UP Michigan latitudes.
_LEG_A = [[-87.60, 46.50], [-87.59, 46.50]]
_LEG_B = [[-87.59, 46.50], [-87.58, 46.50]]


def test_identical_snapshots_report_no_change():
    snap = _snap([_feature([10, 11], _LEG_A, trail="Bootjack")])
    diff = diff_snapshots(snap, snap)
    assert diff["changed"] is False
    assert summarize(diff) == [
        "OSM data is unchanged since the previous snapshot."]
    assert ("No route, membership, way, trail, or tag changes."
            in format_report(diff, "x"))


def test_remerge_after_tag_change_is_not_reported_as_churn():
    """The core guarantee: keying on way_ids, not merged features.

    Before, ways 10+11 fuse into one feature. After, way 11 gains an IMBA
    rating so the merge signature differs and it splits into its own
    feature. A feature-level diff would call that one removal plus two
    additions; a way-level diff sees only the tag change.
    """
    before = _snap([_feature([10, 11], _LEG_A + _LEG_B[1:], trail="Bootjack")])
    after = _snap([
        _feature([10], _LEG_A, trail="Bootjack"),
        _feature([11], _LEG_B, trail="Bootjack", imba="3"),
    ])
    diff = diff_snapshots(before, after)
    assert diff["ways_added"] == []
    assert diff["ways_removed"] == []
    assert diff["way_count_old"] == diff["way_count_new"] == 2
    assert diff["trails_added"] == []
    assert diff["trails_removed"] == []
    assert diff["tag_changes"] == [{
        "way_id": "11", "trail": "Bootjack",
        "tag": "mtb:scale:imba", "old": "", "new": "3",
    }]


def test_gaining_freeride_is_a_tag_change():
    before = _snap([_feature([11], _LEG_B, trail="Bootjack", imba="3")])
    after = _snap([_feature([11], _LEG_B, trail="Bootjack", imba="3", freeride=True)])
    assert diff_snapshots(before, after)["tag_changes"] == [{
        "way_id": "11", "trail": "Bootjack",
        "tag": "mtb:type", "old": "", "new": "freeride",
    }]


def test_a_snapshot_from_before_freeride_reports_no_change():
    old = _feature([11], _LEG_B, trail="Bootjack", imba="3")
    del old["properties"]["freeride"]
    after = _snap([_feature([11], _LEG_B, trail="Bootjack", imba="3", freeride=True)])
    assert diff_snapshots(_snap([old]), after)["tag_changes"] == []


def test_gaining_bike_only_is_a_tag_change():
    before = _snap([_feature([11], _LEG_B, trail="Bootjack", imba="3")])
    before["features"][0]["properties"]["bike_only"] = False
    after = _snap([_feature([11], _LEG_B, trail="Bootjack", imba="3")])
    after["features"][0]["properties"]["bike_only"] = True
    assert diff_snapshots(before, after)["tag_changes"] == [{
        "way_id": "11", "trail": "Bootjack",
        "tag": "bicycle/foot/horse", "old": "", "new": "bike-only",
    }]


def test_a_snapshot_from_before_bike_only_reports_no_change():
    before = _snap([_feature([11], _LEG_B, trail="Bootjack", imba="3")])
    after = _snap([_feature([11], _LEG_B, trail="Bootjack", imba="3")])
    after["features"][0]["properties"]["bike_only"] = True
    assert "bike_only" not in before["features"][0]["properties"]
    assert diff_snapshots(before, after)["tag_changes"] == []


def test_vertex_noise_is_not_a_length_change():
    """A sub-metre vertex nudge must not surface as an edit."""
    nudged = [[-87.60, 46.50], [-87.59, 46.500002]]
    before = _snap([_feature([10], _LEG_A, trail="Bootjack")])
    after = _snap([_feature([10], nudged, trail="Bootjack")])
    diff = diff_snapshots(before, after)
    assert diff["length_changes"] == []
    assert diff["changed"] is False


def test_real_extension_is_a_length_change():
    before = _snap([_feature([10], _LEG_A, trail="Bootjack")])
    after = _snap([_feature([10], _LEG_A + _LEG_B[1:], trail="Bootjack")])
    diff = diff_snapshots(before, after)
    assert len(diff["length_changes"]) == 1
    change = diff["length_changes"][0]
    assert change["trail"] == "Bootjack"
    assert change["delta_m"] > 700
    assert diff["changed"] is True


def test_trail_rename_detected_from_surviving_way():
    before = _snap([_feature([10], _LEG_A, trail="Old Name")])
    after = _snap([_feature([10], _LEG_A, trail="New Name")])
    diff = diff_snapshots(before, after)
    assert diff["trail_renames"] == [
        {"old": "Old Name", "new": "New Name", "ways": 1}]
    # A rename must not double-report as an add plus a remove.
    assert diff["trails_added"] == []
    assert diff["trails_removed"] == []


def test_added_and_removed_ways_and_trails():
    before = _snap([_feature([10], _LEG_A, trail="Bootjack")])
    after = _snap([
        _feature([10], _LEG_A, trail="Bootjack"),
        _feature([12], _LEG_B, trail="New Trail"),
    ])
    diff = diff_snapshots(before, after)
    assert diff["ways_added"] == ["12"]
    assert diff["ways_removed"] == []
    assert diff["trails_added"] == ["New Trail"]
    assert diff["way_count_old"] == 1
    assert diff["way_count_new"] == 2

    # And the reverse direction.
    back = diff_snapshots(after, before)
    assert back["ways_removed"] == ["12"]
    assert back["trails_removed"] == ["New Trail"]


def test_route_metadata_changes():
    before = _snap([_feature([10], _LEG_A)], routes={
        "1": {"name": "Main Loop", "colour": "orange", "ref": "",
              "seasonal": ""},
        "2": {"name": "Gone", "colour": "blue", "ref": "", "seasonal": ""},
    })
    after = _snap([_feature([10], _LEG_A)], routes={
        "1": {"name": "Main Loop", "colour": "red", "ref": "",
              "seasonal": "winter"},
        "3": {"name": "Fresh", "colour": "green", "ref": "", "seasonal": ""},
    })
    diff = diff_snapshots(before, after)
    assert diff["routes_added"] == [("3", "Fresh")]
    assert diff["routes_removed"] == [("2", "Gone")]
    fields = {(c["field"], c["old"], c["new"]) for c in diff["route_changes"]}
    assert fields == {("colour", "orange", "red"),
                      ("seasonal", "", "winter")}


def test_a_route_becoming_directed_is_a_route_change():
    plain = {"1": {"name": "Course", "colour": "orange", "ref": "", "seasonal": ""}}
    directed = {"1": {**plain["1"], "directed": True}}
    before = _snap([_feature([10], _LEG_A)], routes=plain)
    after = _snap([_feature([10], _LEG_A)], routes=directed)
    diff = diff_snapshots(before, after)
    assert diff["changed"]
    assert [(c["field"], c["old"], c["new"]) for c in diff["route_changes"]] == [
        ("directed", "no", "yes")]
    assert "directed: `no` → `yes`" in format_report(diff, "course")
    back = diff_snapshots(after, before)
    assert [(c["old"], c["new"]) for c in back["route_changes"]] == [("yes", "no")]


def test_routes_that_were_never_directed_report_no_change():
    plain = {"1": {"name": "Course", "colour": "orange", "ref": "", "seasonal": ""}}
    snap = _snap([_feature([10], _LEG_A)], routes=plain)
    assert not diff_snapshots(snap, snap)["route_changes"]


# A stem (1) with a loop of two ways (2, 3) at its far end.
_COURSE_WAYS = {
    1: [[-87.60, 46.50], [-87.595, 46.501], [-87.59, 46.50]],
    2: [[-87.59, 46.50], [-87.585, 46.505], [-87.58, 46.50]],
    3: [[-87.58, 46.50], [-87.585, 46.495], [-87.59, 46.50]],
}


def _course(members, coords=None, tags=None):
    """The snapshot of one directed route, cut and ridden by the fetch code."""
    ways = {w: {"coords": (coords or _COURSE_WAYS)[w], "tags": (tags or {}).get(w, {})}
            for w in sorted(set(members))}
    built = build_geojson({1: {"name": "Course", "colour": "orange"}}, {1: ways},
                          {w: {1} for w in ways}, rides={1: rides(walk(members, ways))})
    return _snap(built["features"], routes={"1": {**_route("Course"), "directed": True}})


def _ride_shape(snap):
    return [(f["properties"]["way_ids"], f["properties"]["ride"]) for f in snap["features"]]


def _direction_changes(before, after):
    return [(c["id"], c["field"], c["old"], c["new"])
            for c in diff_snapshots(before, after)["route_changes"]]


_REVERSED = [("1", "direction", "previous", "reversed")]
_CHANGED = [("1", "direction", "previous", "changed")]


def test_a_directed_route_ridden_the_other_way_is_a_route_change():
    before, after = _course([1, 2]), _course([2, 1])
    assert _ride_shape(before) == [([1, 2], [[0, 1, 1]])]
    assert _ride_shape(after) == [([1, 2], [[0, 1, -1]])]
    diff = diff_snapshots(before, after)
    assert diff["changed"]
    assert _direction_changes(before, after) == _REVERSED
    # The riding direction is all that changed
    assert diff["tag_changes"] == diff["membership_changes"] == diff["length_changes"] == []
    assert "Course - direction: `previous` → `reversed`" in format_report(diff, "course")


def test_a_lollipop_ridden_the_other_way_is_reversed():
    # The stem is ridden out and back either way; only the loop turns round.
    assert _direction_changes(_course([1, 2, 3, 1]), _course([1, 3, 2, 1])) == _REVERSED


def test_a_closed_way_drawn_the_other_way_round_reverses_the_course():
    ring = [[-87.60, 46.50], [-87.59, 46.51], [-87.58, 46.50], [-87.60, 46.50]]
    before, after = _course([1], {1: ring}), _course([1], {1: ring[::-1]})
    assert _ride_shape(before) == _ride_shape(after)
    assert _direction_changes(before, after) == _REVERSED


@pytest.mark.parametrize("members", [
    [2, 3, 1],  # starts at the loop
    [1, 2, 3],  # no longer rides the stem back
])
def test_a_directed_route_ridden_in_another_order_is_changed(members):
    assert _direction_changes(_course([1, 2, 3, 1]), _course(members)) == _CHANGED


def test_an_unchanged_directed_route_reports_nothing():
    snap = _course([1, 2, 3, 1])
    assert not diff_snapshots(snap, _course([1, 2, 3, 1]))["changed"]


def test_the_same_riding_cut_into_other_features_is_not_a_route_change():
    before, after = _course([1, 2]), _course([1, 2], tags={2: {"name": "Loop"}})
    assert len(before["features"]) == 1 and len(after["features"]) == 2
    assert _direction_changes(before, after) == []


@pytest.mark.parametrize("turned", [
    # The lowest way redrawn end to end turns the whole fused feature
    {"coords": {**_COURSE_WAYS, 1: _COURSE_WAYS[1][::-1]}},
    # oneway=-1 turns the coordinates but not the order of way_ids
    {"tags": {1: {"oneway": "-1"}, 2: {"oneway": "-1"}}},
])
def test_the_same_riding_over_turned_coordinates_is_not_a_route_change(turned):
    before, after = _course([1, 2]), _course([1, 2], **turned)
    assert _ride_shape(before) != _ride_shape(after)
    assert _direction_changes(before, after) == []


def test_a_reversal_is_seen_through_a_nudged_vertex():
    nudged = {**_COURSE_WAYS, 2: [[-87.59, 46.50], [-87.585, 46.5051], [-87.58, 46.50]]}
    assert _direction_changes(_course([1, 2]), _course([1, 2], nudged)) == []
    assert _direction_changes(_course([1, 2]), _course([2, 1], nudged)) == _REVERSED


def test_a_way_added_to_a_course_is_not_a_direction_change():
    diff = diff_snapshots(_course([1, 2]), _course([1, 2, 3]))
    assert diff["ways_added"] == ["3"] and diff["route_changes"] == []


def test_a_route_that_becomes_directed_reports_only_that():
    after = _course([2, 1])
    before = _course([1, 2])
    del before["metadata"]["routes"]["1"]["directed"]
    for f in before["features"]:
        del f["properties"]["ride"]
    assert _direction_changes(before, after) == [("1", "directed", "no", "yes")]
    assert _direction_changes(after, before) == [("1", "directed", "yes", "no")]


def test_shared_geometry_counted_once_in_total_length():
    """A run carried by two routes is emitted per route; length must not
    double-count it, or every shared trail would inflate the total."""
    one_route = _snap([_feature([10], _LEG_A, route_id="1", trail="Shared")])
    two_routes = _snap([
        _feature([10], _LEG_A, route_id="1", trail="Shared"),
        _feature([10], _LEG_A, route_id="2", trail="Shared"),
    ])
    a = diff_snapshots(one_route, one_route)
    b = diff_snapshots(two_routes, two_routes)
    assert abs(a["total_length_new_m"] - b["total_length_new_m"]) < 0.001
    # Way membership still records both routes.
    assert b["way_count_new"] == 1


def test_oneway_change_reported():
    before = _snap([_feature([10], _LEG_A, trail="Bootjack")])
    after = _snap([_feature([10], _LEG_A, trail="Bootjack", oneway="yes")])
    diff = diff_snapshots(before, after)
    assert diff["tag_changes"] == [{
        "way_id": "10", "trail": "Bootjack",
        "tag": "oneway", "old": "", "new": "yes",
    }]


def test_report_states_when_a_list_is_truncated():
    """A silently capped list reads as 'that's everything' when it isn't."""
    before = _snap([_feature([10], _LEG_A)])
    after = _snap([_feature([10], _LEG_A)] + [
        _feature([100 + i], _LEG_B, trail=f"Trail {i}") for i in range(60)
    ])
    diff = diff_snapshots(before, after)
    report = format_report(diff, "big")
    assert "and 20 more not listed" in report


def test_empty_snapshots_do_not_crash():
    empty = {"type": "FeatureCollection", "features": [], "metadata": {}}
    diff = diff_snapshots(empty, empty)
    assert diff["changed"] is False
    assert diff["way_count_new"] == 0
    # Report generation must survive a metadata-less snapshot too.
    assert "unknown" in format_report(diff, "empty")


def test_malformed_geometry_is_skipped_not_fatal():
    bad = _snap([{
        "type": "Feature",
        "properties": {"route_id": "1", "way_ids": [10], "trail_name": "Bad"},
        "geometry": {"type": "Point", "coordinates": [-87.6, 46.5]},
    }])
    diff = diff_snapshots(bad, bad)
    assert diff["total_length_new_m"] == 0.0
    assert diff["way_count_new"] == 1


_TWO_ROUTES = {"1": _route("Main Loop"), "2": _route("Blue Loop", "blue")}


def test_way_moving_between_relations_is_reported():
    """The gap this section closes: same ways, same names, same lengths.

    Nothing else in the diff moves when a way is re-sorted from one relation
    to another, yet it changes which lane the segment draws in and which
    route toggle shows it.
    """
    before = _snap([
        _feature([10], _LEG_A, route_id="1", trail="Bootjack"),
        _feature([20], _LEG_B, route_id="2", trail="Ridge"),
    ], routes=_TWO_ROUTES)
    after = _snap([
        _feature([10], _LEG_A, route_id="2", trail="Bootjack"),
        _feature([20], _LEG_B, route_id="2", trail="Ridge"),
    ], routes=_TWO_ROUTES)
    diff = diff_snapshots(before, after)
    assert diff["changed"] is True
    assert diff["membership_changes"] == [{
        "old": ["1"], "new": ["2"], "ways": 1, "way_ids": ["10"],
        "trails": ["Bootjack"],
    }]
    # And it must not masquerade as any other kind of edit.
    assert diff["ways_added"] == []
    assert diff["ways_removed"] == []
    assert diff["trails_added"] == []
    assert diff["trail_renames"] == []
    assert diff["length_changes"] == []


def test_way_gaining_a_second_relation_is_reported():
    before = _snap([
        _feature([10], _LEG_A, route_id="1", trail="Bootjack"),
        _feature([20], _LEG_B, route_id="2", trail="Ridge"),
    ], routes=_TWO_ROUTES)
    after = _snap([
        _feature([10], _LEG_A, route_id="1", trail="Bootjack"),
        _feature([10], _LEG_A, route_id="2", trail="Bootjack"),
        _feature([20], _LEG_B, route_id="2", trail="Ridge"),
    ], routes=_TWO_ROUTES)
    diff = diff_snapshots(before, after)
    assert len(diff["membership_changes"]) == 1
    change = diff["membership_changes"][0]
    assert change["old"] == ["1"]
    assert change["new"] == ["1", "2"]
    # Shared geometry is still counted once, so no phantom length change.
    assert diff["length_changes"] == []


def test_new_relation_does_not_report_per_way_membership_churn():
    """A whole relation arriving moves every way it carries.

    Reporting that as one membership line per way would bury the genuine
    edits, so route IDs that are themselves added or removed are excluded.
    """
    before = _snap([
        _feature([10], _LEG_A, route_id="1", trail="Bootjack"),
        _feature([11], _LEG_B, route_id="1", trail="Ridge"),
    ], routes={"1": _route("Main Loop")})
    after = _snap([
        _feature([10], _LEG_A, route_id="1", trail="Bootjack"),
        _feature([11], _LEG_B, route_id="1", trail="Ridge"),
        _feature([10], _LEG_A, route_id="2", trail="Bootjack"),
        _feature([11], _LEG_B, route_id="2", trail="Ridge"),
    ], routes=_TWO_ROUTES)
    diff = diff_snapshots(before, after)
    assert diff["routes_added"] == [("2", "Blue Loop")]
    assert diff["membership_changes"] == []


def test_membership_changes_aggregate_by_transition():
    """One relation reshuffle is one line, not one line per way."""
    before = _snap([_feature([100 + i], _LEG_A, route_id="1",
                             trail=f"Trail {i}") for i in range(12)],
                   routes=_TWO_ROUTES)
    after = _snap([_feature([100 + i], _LEG_A, route_id="2",
                            trail=f"Trail {i}") for i in range(12)],
                  routes=_TWO_ROUTES)
    diff = diff_snapshots(before, after)
    assert len(diff["membership_changes"]) == 1
    assert diff["membership_changes"][0]["ways"] == 12
    report = format_report(diff, "reshuffle")
    assert "## Route membership changes (1)" in report
    # The inline name sample is capped, and says so.
    assert "+6 more" in report


def test_super_relation_reparenting_is_reported():
    """A child moving between supers keeps every other fact identical.

    Parentage decides which config fan-out (winter, summer, emergency,
    direction schedules) reaches the route, so this has to surface.
    """
    routes = {"10": _route("Child A"), "11": _route("Child B")}
    feats = [
        _feature([10], _LEG_A, route_id="10", trail="Alpha"),
        _feature([20], _LEG_B, route_id="11", trail="Beta"),
    ]
    before = _snap(feats, routes=routes, supers={"900": ["10", "11"]})
    after = _snap(feats, routes=routes,
                  supers={"900": ["10"], "901": ["11"]})
    diff = diff_snapshots(before, after)
    assert diff["changed"] is True
    assert diff["super_changes"] == [{
        "old": ["900"], "new": ["901"], "children": [("11", "Child B")],
    }]
    assert diff["super_relations_added"] == ["901"]
    assert diff["super_relations_removed"] == []
    report = format_report(diff, "supers")
    assert "Route parentage drives config fan-out." in report
    assert "super-relation 900 → 901" in report


def test_route_leaving_every_super_is_reported():
    """Dropping out of the expansion table is a parentage change too.

    The route survives, but config keys naming its old parent stop covering
    it, which is exactly the silent case.
    """
    routes = {"10": _route("Child A")}
    feats = [_feature([10], _LEG_A, route_id="10", trail="Alpha")]
    before = _snap(feats, routes=routes, supers={"900": ["10"]})
    after = _snap(feats, routes=routes, supers={})
    diff = diff_snapshots(before, after)
    assert diff["super_changes"] == [{
        "old": ["900"], "new": [], "children": [("10", "Child A")],
    }]
    assert "→ (none)" in format_report(diff, "supers")


def test_super_child_added_is_not_double_reported():
    """A child joining a super already shows up as a route added."""
    before = _snap([_feature([10], _LEG_A, route_id="10", trail="Alpha")],
                   routes={"10": _route("Child A")},
                   supers={"900": ["10"]})
    after = _snap([
        _feature([10], _LEG_A, route_id="10", trail="Alpha"),
        _feature([20], _LEG_B, route_id="11", trail="Beta"),
    ], routes={"10": _route("Child A"), "11": _route("Child B")},
        supers={"900": ["10", "11"]})
    diff = diff_snapshots(before, after)
    assert diff["routes_added"] == [("11", "Child B")]
    assert diff["super_changes"] == []


def test_snapshot_without_expansions_is_inert():
    """Maps that use no super-relations must not gain phantom sections."""
    before = _snap([_feature([10], _LEG_A, trail="Bootjack")])
    after = _snap([_feature([10], _LEG_A, trail="Bootjack", oneway="yes")])
    diff = diff_snapshots(before, after)
    assert diff["super_changes"] == []
    assert diff["super_relations_added"] == []
    assert diff["super_relations_removed"] == []
    assert "parentage" not in format_report(diff, "plain")


# --- One-way direction -------------------------------------------------
# fetch_trails stores oneway=-1 as "yes" with the line reversed, so a
# flipped flow trail changes no tag and no length.

def test_reversed_oneway_is_reported():
    before = _snap([_feature([10], _LEG_A, trail="Flow", oneway="yes")])
    after = _snap([_feature([10], _LEG_A[::-1], trail="Flow", oneway="yes")])
    diff = diff_snapshots(before, after)
    assert diff["changed"]
    assert diff["tag_changes"] == [{
        "way_id": "10", "trail": "Flow", "tag": "oneway",
        "old": "yes", "new": "yes, direction reversed",
    }]
    assert "direction reversed" in format_report(diff, "Test")


def test_oneway_direction_ignores_nudges_and_remerges():
    before = _snap([_feature([10, 11], _LEG_A + _LEG_B[1:], trail="Flow", oneway="yes")])
    # Same direction: a vertex nudged, and the merge split in two.
    after = _snap([
        _feature([10], [[-87.60, 46.50002], [-87.59, 46.50]], trail="Flow", oneway="yes"),
        _feature([11], _LEG_B, trail="Flow", oneway="yes"),
    ])
    assert diff_snapshots(before, after)["tag_changes"] == []
    # And the other way round, two features merged into one.
    assert diff_snapshots(after, before)["tag_changes"] == []


def test_reversed_oneway_survives_a_remerge():
    before = _snap([_feature([10, 11], _LEG_A + _LEG_B[1:], trail="Flow", oneway="yes")])
    after = _snap([
        _feature([10], _LEG_A[::-1], trail="Flow", oneway="yes"),
        _feature([11], _LEG_B[::-1], trail="Flow", oneway="yes"),
    ])
    changes = diff_snapshots(before, after)["tag_changes"]
    assert sorted(c["way_id"] for c in changes) == ["10", "11"]


def test_reversed_oneway_loop_is_reported():
    loop = [[-87.60, 46.50], [-87.59, 46.50], [-87.59, 46.51], [-87.60, 46.50]]
    before = _snap([_feature([10], loop, trail="Loop", oneway="yes")])
    # Same loop, same direction, drawn from another node: no change.
    rotated = [loop[1], loop[2], loop[0], loop[1]]
    assert diff_snapshots(before, _snap(
        [_feature([10], rotated, trail="Loop", oneway="yes")]))["tag_changes"] == []
    after = _snap([_feature([10], loop[::-1], trail="Loop", oneway="yes")])
    assert len(diff_snapshots(before, after)["tag_changes"]) == 1


def test_two_way_trail_reversal_is_not_reported():
    before = _snap([_feature([10], _LEG_A, trail="Both")])
    after = _snap([_feature([10], _LEG_A[::-1], trail="Both")])
    assert not diff_snapshots(before, after)["changed"]


def test_a_clipped_route_leaving_and_reentering_counts_every_piece():
    # Two pieces of one clipped feature carry the same way set.
    one = _snap([_feature([10, 11], _LEG_A, trail="Rail")])
    two = _snap([_feature([10, 11], _LEG_A, trail="Rail"),
                 _feature([10, 11], _LEG_B, trail="Rail")])
    a = diff_snapshots(one, one)["total_length_new_m"]
    b = diff_snapshots(two, two)
    assert abs(b["total_length_new_m"] - 2 * a) < 0.001
    # A shared run drawn backward for its second route still counts once.
    shared = _snap([_feature([10], _LEG_A, route_id="1", trail="S"),
                    _feature([10], _LEG_A[::-1], route_id="2", trail="S")])
    assert abs(diff_snapshots(shared, shared)["total_length_new_m"] - a) < 0.001


def test_negative_josm_ids_get_no_osm_link():
    before = _snap([_feature(["-3"], _LEG_A, trail="T")])
    after = _snap([_feature(["-4"], _LEG_A, trail="T")])
    report = format_report(diff_snapshots(before, after), "x")
    assert "openstreetmap.org/way/-" not in report
    assert "way `-4` (not uploaded)" in report


def _itrs_feature(difficulty="", exposure=None):
    f = _feature([11], _LEG_B, trail="Bootjack")
    f["properties"]["itrs_difficulty"] = difficulty
    if exposure is not None:
        # Only a format 4 to 7 snapshot carries this; nothing reads it now.
        f["properties"]["itrs_exposure"] = exposure
    return f


def test_an_itrs_change_is_a_tag_change():
    before = _snap([_itrs_feature("2", "1")])
    after = _snap([_itrs_feature("3", "1")])
    assert diff_snapshots(before, after)["tag_changes"] == [{
        "way_id": "11", "trail": "Bootjack",
        "tag": "mtb:scale:itrs:technical_difficulty", "old": "2", "new": "3",
    }]


def test_a_leftover_itrs_exposure_field_is_ignored():
    before = _snap([_itrs_feature("2", exposure="1")])
    after = _snap([_itrs_feature("2")])
    assert diff_snapshots(before, after)["tag_changes"] == []
    assert diff_snapshots(after, _snap([_itrs_feature("2", exposure="4")]))["tag_changes"] == []


def test_a_snapshot_from_before_itrs_reports_no_change():
    old = _feature([11], _LEG_B, trail="Bootjack")
    assert "itrs_difficulty" not in old["properties"]
    after = _snap([_itrs_feature("2", "3")])
    assert diff_snapshots(_snap([old]), after)["tag_changes"] == []


def test_a_doubtful_direction_change_reports_nothing():
    # Old ends sit at 0 and 10 (units of 0.001 deg lon); new ends at 6 and 4.
    # The reversed pairing is closer (8 vs 12) but does not win by half
    # (16 vs 12), so the diff stays quiet rather than guess.
    def line(a, b):
        return [[-87.60 + a * 0.001, 46.50], [-87.60 + b * 0.001, 46.50]]

    before = _snap([_feature([10], line(0, 10), trail="Flow", oneway="yes")])
    after = _snap([_feature([10], line(6, 4), trail="Flow", oneway="yes")])
    assert diff_snapshots(before, after)["tag_changes"] == []
    # A clear reversal of the same line still reports.
    clear = _snap([_feature([10], line(10, 0), trail="Flow", oneway="yes")])
    assert len(diff_snapshots(before, clear)["tag_changes"]) == 1
