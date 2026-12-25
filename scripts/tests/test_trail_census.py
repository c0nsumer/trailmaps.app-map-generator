"""Tests for `_trail_census`, the segment counts the app picks the
basemap's ground colors from (basemapGround in app.js).

The app resolves the colors itself; these counts decide how much each
color weighs, so a wrong count moves a map's ground.

Run from repo root:
    python -m pytest scripts/tests/test_trail_census.py -v
"""

import json

from template_inject import _trail_census


def _seg(route_id, shared=None, **props):
    return {"properties": {"route_id": route_id, "shared_routes": shared or [route_id], **props}}


def _census(features, modes, scale="imba"):
    return _trail_census({"difficulty_scale": scale}, {"features": features}, modes)


def test_route_mode_segments_count_under_their_relation():
    got = _census([_seg("10"), _seg("10"), _seg("20")], {"10": "route", "20": "route"})
    assert got == {"routes": {"10": 2, "20": 1}, "ratings": {}, "unrated": 0}


def test_difficulty_mode_segments_count_under_the_ways_rating():
    features = [
        _seg("10", imba_difficulty=2),
        _seg("10", imba_difficulty=2.0),
        _seg("10", imba_difficulty="3"),
        _seg("10"),
        _seg("10", imba_difficulty=""),
    ]
    got = _census(features, {"10": "difficulty"})
    assert got == {"routes": {}, "ratings": {"2": 2, "3": 1}, "unrated": 2}


def test_the_itrs_scale_reads_its_own_property():
    features = [_seg("10", imba_difficulty=1, itrs_difficulty=4)]
    assert _census(features, {"10": "difficulty"}, scale="itrs")["ratings"] == {"4": 1}


def test_a_way_under_several_difficulty_relations_counts_once():
    # The fetch emits one copy per parent relation; the map draws one
    # rating lane for the way.
    shared = ["10", "20", "30"]
    features = [_seg(rid, shared, imba_difficulty=1) for rid in ("10", "20")]
    got = _census(features, {"10": "difficulty", "20": "difficulty", "30": "route"})
    assert got["ratings"] == {"1": 1}


def test_a_mixed_map_counts_each_copy_by_its_own_mode():
    shared = ["10", "30"]
    features = [_seg("10", shared, imba_difficulty=1), _seg("30", shared, imba_difficulty=1)]
    got = _census(features, {"10": "difficulty", "30": "route"})
    assert got == {"routes": {"30": 1}, "ratings": {"1": 1}, "unrated": 0}


def test_no_trails_gives_an_empty_census():
    empty = {"routes": {}, "ratings": {}, "unrated": 0}
    assert _trail_census({}, None, {}) == empty
    assert _trail_census({}, {"features": []}, {}) == empty


def test_the_order_of_the_data_does_not_change_the_output_bytes():
    features = [_seg("20"), _seg("10"), _seg("5", imba_difficulty=3), _seg("5", imba_difficulty=1)]
    modes = {"10": "route", "20": "route", "5": "difficulty"}
    forward = json.dumps(_census(features, modes))
    assert forward == json.dumps(_census(features[::-1], modes))
