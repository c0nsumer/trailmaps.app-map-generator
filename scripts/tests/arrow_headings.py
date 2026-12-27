"""Compares drawn arrows with the lines they should follow.

An arrow sits on its lane, a few pixels off the mapped line, so it is
matched to the nearest segment of a reference line. Shared by the tests
that read arrowsDrawn() from lane_arrows.mjs.
"""

import math

# An arrow follows its lane, which rounds corners and so can cut across the
# mapped segment nearest it. This allows for that, and is still far from the
# 180 degrees of an arrow that points the wrong way.
HEADING_TOLERANCE_DEG = 45


def _meters(origin, point):
    scale = math.cos(math.radians(origin[1])) * 111320
    return (point[0] - origin[0]) * scale, (point[1] - origin[1]) * 110540


def nearest(point, line):
    """(distance in m, bearing) of the segment of `line` nearest `point`."""
    best = (math.inf, None)
    for a, b in zip(line, line[1:]):
        ax, ay = _meters(point, a)
        dx, dy = (e - s for s, e in zip((ax, ay), _meters(point, b)))
        length = dx * dx + dy * dy
        if not length:
            continue
        t = max(0.0, min(1.0, -(ax * dx + ay * dy) / length))
        distance = math.hypot(ax + t * dx, ay + t * dy)
        if distance < best[0]:
            best = (distance, math.degrees(math.atan2(dx, dy)) % 360)
    return best


def follows(arrow, bearing):
    """Whether the arrow points along `bearing`, within the tolerance."""
    return abs((arrow["bearing"] - bearing + 180) % 360 - 180) <= HEADING_TOLERANCE_DEG


def held_backwards(arrow):
    """Whether the arrow points from its graph edge's node b toward a."""
    _, bearing = nearest(arrow["at"], arrow["stored"])
    return not follows(arrow, bearing)
