"""Tests for route_walk.py: a route's way members, in order, as ridden passes.

A wrong direction here would point a rider the wrong way down a course, so
anything the walk cannot follow must raise instead of being guessed.
"""

import pytest
from route_walk import WalkError, rides, walk


def _w(*coords):
    return {"coords": [list(c) for c in coords]}


A, B, C, D = (0, 0), (1, 0), (2, 0), (2, 1)
WAYS = {1: _w(A, B), 2: _w(C, B), 3: _w(C, D), 4: _w(D, (1, 1), A)}


def test_ways_are_ridden_in_member_order_whatever_their_own_direction():
    assert walk([1, 2, 3], WAYS) == [(1, 1), (2, -1), (3, 1)]


def test_the_first_way_is_ridden_toward_the_second():
    assert walk([2, 1], WAYS) == [(2, 1), (1, -1)]


def test_a_single_member_is_ridden_along_its_coordinates():
    assert walk([2], WAYS) == [(2, 1)]


def test_an_out_and_back_is_two_passes_of_the_same_way():
    assert walk([1, 2, 2, 1], WAYS) == [(1, 1), (2, -1), (2, 1), (1, -1)]


def test_a_lap_rides_the_same_way_twice_in_one_direction():
    assert walk([1, 2, 3, 4, 1], WAYS) == [(1, 1), (2, -1), (3, 1), (4, 1), (1, 1)]


def test_a_spur_listed_once_is_a_break():
    spur = {1: _w(A, B), 2: _w(B, C), 3: _w(B, (1, -1))}
    with pytest.raises(WalkError, match=r"way 2 .* way 3"):
        walk([1, 2, 3], spur)


def test_a_gap_names_both_ways():
    with pytest.raises(WalkError, match=r"way 1 .* way 3"):
        walk([1, 3], WAYS)


def test_a_missing_way_is_a_break():
    with pytest.raises(WalkError, match="way 9"):
        walk([1, 9], WAYS)


RING = {1: _w(A, B), 5: _w(B, C, D, B), 6: _w(B, (1, -1))}


def test_a_closed_way_entered_at_its_first_node_follows_its_own_order():
    assert walk([1, 5, 6], RING) == [(1, 1), (5, 1), (6, 1)]


def test_a_closed_way_entered_elsewhere_is_a_break():
    with pytest.raises(WalkError, match="way 5"):
        walk([3, 5], {3: _w(D, C), 5: _w(B, C, D, B)})


def test_rides_lists_each_way_with_its_positions():
    assert rides([(1, 1), (2, -1), (2, 1), (1, -1)]) == {
        1: [(0, 1), (3, -1)], 2: [(1, -1), (2, 1)]}
