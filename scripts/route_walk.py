"""Walk a route relation's ordered way members into passes.

A directed route (a course) is ridden in member order, which says both
where it goes and which way along each way. The ways' own coordinate order
says nothing about that, so it is worked out from how they connect.
"""


class WalkError(Exception):
    """The members cannot be followed; the message names the break."""


def walk(member_way_ids: list[int], ways: dict[int, dict]) -> list[tuple[int, int]]:
    """Return one ``(way_id, direction)`` pass per member, in member order.

    ``direction`` is 1 along the way's coordinates and -1 against them.
    Raises WalkError instead of guessing past a break.
    """
    for way_id in member_way_ids:
        if way_id not in ways:
            raise WalkError(f"way {way_id} is not in the data")
    if not member_way_ids:
        return []

    first = member_way_ids[0]
    passes = [(first, _first_direction(member_way_ids, ways))]
    # Ends are compared as the fuse step compares them
    coords = ways[first]["coords"]
    here = tuple(coords[-1] if passes[0][1] == 1 else coords[0])

    for way_id in member_way_ids[1:]:
        coords = ways[way_id]["coords"]
        start, end = tuple(coords[0]), tuple(coords[-1])
        if start == here:
            direction, here = 1, end
        elif end == here:
            direction, here = -1, start
        elif start == end and any(tuple(c) == here for c in coords):
            raise WalkError(
                f"way {way_id} is a closed way entered away from its first node; split it there")
        else:
            raise WalkError(f"way {passes[-1][0]} does not connect to way {way_id}")
        passes.append((way_id, direction))
    return passes


def _first_direction(member_way_ids, ways):
    """Direction of the first member, which only the second member can tell.

    A closed way is ridden along its coordinates, as is a first way whose
    ends both meet the second: nothing picks one direction over the other.
    """
    if len(member_way_ids) == 1:
        return 1
    coords = ways[member_way_ids[0]]["coords"]
    start, end = tuple(coords[0]), tuple(coords[-1])
    after = [tuple(c) for c in ways[member_way_ids[1]]["coords"]]
    # Toward an end of the second way; failing that, toward any node of it,
    # so that a closed way entered midway is reported as that
    for nodes in ({after[0], after[-1]}, set(after)):
        if end in nodes:
            return 1
        if start in nodes:
            return -1
    return 1


def rides(passes: list[tuple[int, int]]) -> dict[int, list[tuple[int, int]]]:
    """Map each way id to its ``(position, direction)`` rides, by position."""
    by_way: dict[int, list[tuple[int, int]]] = {}
    for position, (way_id, direction) in enumerate(passes):
        by_way.setdefault(way_id, []).append((position, direction))
    return by_way
