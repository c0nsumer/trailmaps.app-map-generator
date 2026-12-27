"""Tests for route_walk.py: a route's way members, in order, as ridden passes.

A wrong direction here would point a rider the wrong way down a course, so
anything the walk cannot follow must raise instead of being guessed.
"""

import pytest
from route_walk import WalkError, ambiguous_start, rides, walk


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


def test_a_course_can_open_with_an_out_and_back():
    # Way 2 leaves from B, so way 1 has to be ridden to A first and back
    ways = {1: _w(A, B), 2: _w(B, (1, 1))}
    assert walk([1, 1, 2], ways) == [(1, -1), (1, 1), (2, 1)]


def test_a_two_way_ring_start_takes_the_direction_that_completes():
    ways = {1: _w(A, B), 2: _w(B, (1, 1), A), 3: _w(B, (1, -1))}
    assert walk([1, 2, 3], ways) == [(1, -1), (2, -1), (3, 1)]


def test_an_ambiguous_start_that_works_both_ways_follows_its_coordinates():
    ring = {1: _w(A, B), 2: _w(B, (1, 1), A)}
    assert walk([1, 2], ring) == [(1, 1), (2, 1)]
    assert walk([1, 1], ring) == [(1, 1), (1, -1)]


def test_a_start_that_works_neither_way_reports_the_break_along_its_coordinates():
    # Along way 1 the walk reaches way 4; against it, it stops at way 3
    ways = {1: _w(A, B), 2: _w(B, (1, 1), A), 3: _w(A, (0, 1)), 4: _w(D, C)}
    with pytest.raises(WalkError, match=r"way 3 does not connect to way 4"):
        walk([1, 2, 3, 4], ways)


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
    with pytest.raises(WalkError, match="way 5 is a closed way entered away from its first node"):
        walk([3, 5], {3: _w(D, C), 5: _w(B, C, D, B)})


TWO_WAY_RING = {1: _w(A, B), 2: _w(B, (1, 1), A)}


@pytest.mark.parametrize("members, ways", [
    pytest.param([1, 2], TWO_WAY_RING, id="two-way ring"),
    pytest.param([1, 2, 1, 2], TWO_WAY_RING, id="laps of a two-way ring"),
    pytest.param([1], WAYS, id="single open way"),
])
def test_a_start_the_members_do_not_decide_is_ambiguous(members, ways):
    assert ambiguous_start(members, ways) is True


@pytest.mark.parametrize("members, ways", [
    pytest.param([1, 2, 3], WAYS, id="chain"),
    pytest.param([1, 1, 2], {1: _w(A, B), 2: _w(B, (1, 1))}, id="opening out-and-back"),
    # A closed way has a direction of its own wherever it stands in the course
    pytest.param([5], RING, id="single closed way"),
    pytest.param([5, 5], RING, id="laps of a closed way"),
    pytest.param([5, 6], RING, id="opening closed way"),
])
def test_a_start_the_members_decide_is_not_ambiguous(members, ways):
    assert ambiguous_start(members, ways) is False


@pytest.mark.parametrize("members", [[1, 3], [1, 9], [9], []])
def test_a_walk_that_fails_or_is_empty_has_no_ambiguous_start(members):
    # walk reports the failure; a second complaint would only bury it
    assert ambiguous_start(members, WAYS) is False


def test_rides_lists_each_way_with_its_positions():
    assert rides([(1, 1), (2, -1), (2, 1), (1, -1)]) == {
        1: [(0, 1), (3, -1)], 2: [(1, -1), (2, 1)]}
