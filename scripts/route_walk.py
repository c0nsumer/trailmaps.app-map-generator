"""Walk a route relation's ordered way members into passes.

A directed route (a course) is ridden in member order, which says both
where it goes and which way along each way. The ways' own coordinate order
says nothing about that, so it is worked out from how they connect.

Two starts are not decided by the connections. A closed way is ridden in its
own coordinate order, by rule. A course whose members fit both directions (a
ring of two ways, or one open way) is walked along its first way's
coordinates, which is a guess: ``ambiguous_start`` tells the caller.
"""


class WalkError(Exception):
    """The members cannot be followed; the message names the break."""


def walk(member_way_ids: list[int], ways: dict[int, dict]) -> list[tuple[int, int]]:
    """Return one ``(way_id, direction)`` pass per member, in member order.

    ``direction`` is 1 along the way's coordinates and -1 against them.
    Raises WalkError instead of guessing past a break.
    """
    return next(_completions(member_way_ids, ways))


def ambiguous_start(member_way_ids: list[int], ways: dict[int, dict]) -> bool:
    """True when the course can be followed in either direction, so ``walk``
    had only the first way's coordinates to go by.

    False for a walk that fails: ``walk`` raises for that one.
    """
    try:
        return len(list(_completions(member_way_ids, ways))) > 1
    except WalkError:
        return False


def _completions(member_way_ids, ways):
    """Yield the passes for each first direction that completes the walk, or
    raise the first direction's WalkError when none does."""
    for way_id in member_way_ids:
        if way_id not in ways:
            raise WalkError(f"way {way_id} is not in the data")
    if not member_way_ids:
        yield []
        return

    failure, completed = None, False
    for first_direction in _first_directions(member_way_ids, ways):
        try:
            passes = _follow(member_way_ids, ways, first_direction)
        except WalkError as error:
            failure = failure or error
        else:
            completed = True
            yield passes
    if not completed:
        raise failure


def _follow(member_way_ids, ways, first_direction):
    """The passes when the first member is ridden in ``first_direction``."""
    first = member_way_ids[0]
    passes = [(first, first_direction)]
    # Ends are compared as the fuse step compares them
    coords = ways[first]["coords"]
    here = tuple(coords[-1] if first_direction == 1 else coords[0])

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


def _first_directions(member_way_ids, ways):
    """Directions to try for the first member, which the second one decides.

    When both its ends meet the second (a ring, or an out-and-back) only the
    rest of the course can tell, so both are tried, along its coordinates
    first. No later member gets a second try. A closed way has no second
    direction to try: it is ridden in its own order wherever it stands.
    """
    coords = ways[member_way_ids[0]]["coords"]
    start, end = tuple(coords[0]), tuple(coords[-1])
    if start == end:
        return (1,)
    if len(member_way_ids) == 1:
        return (1, -1)
    after = [tuple(c) for c in ways[member_way_ids[1]]["coords"]]
    # Toward an end of the second way; failing that, toward any node of it,
    # so that a closed way entered midway is reported as that
    for nodes in ({after[0], after[-1]}, set(after)):
        if start in nodes and end in nodes:
            return (1, -1)
        if end in nodes:
            return (1,)
        if start in nodes:
            return (-1,)
    return (1,)


def rides(passes: list[tuple[int, int]]) -> dict[int, list[tuple[int, int]]]:
    """Map each way id to its ``(position, direction)`` rides, by position."""
    by_way: dict[int, list[tuple[int, int]]] = {}
    for position, (way_id, direction) in enumerate(passes):
        by_way.setdefault(way_id, []).append((position, direction))
    return by_way
