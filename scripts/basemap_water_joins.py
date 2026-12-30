#!/usr/bin/env python3
"""Funnels where a river drawn as a line meets water drawn as an area.

OpenStreetMap maps a river two ways: a way down the middle, and, where
someone has traced them, the banks as an area. The basemap draws the
way as a ribbon of a fixed width in pixels and the area at its true
size, so where the traced banks stop the river steps from tens of
meters wide to a few, with the area's shoreline drawn straight across
it. A river mapped in pieces (the Dead River below the Forestville
basin, Marquette) reads as a row of ponds joined by pipes.

This module reads the water out of the Protomaps extract and generates
a short funnel at every such meeting, so the river narrows into its
line the way a real one does. It also generates the shoreline: one
outline around the water areas and the funnels taken together. Two
kinds of feature go back into the same `water` source-layer, told
apart by `kind`:

- `join`: the funnel, a polygon. The stock water fill draws it.
- `shore`: the shoreline, lines. The runtime draws these and does not
  outline the water polygons at all.

The funnel narrows to less than any width the ribbon is drawn at, so
it disappears inside the ribbon wherever the two meet, at every zoom.

Why the shoreline is generated: the map used to outline each water
polygon, which draws a line across the river where its traced banks
stop. Hiding that stretch under a patch of water and redrawing the
corners took four features that had to land on the same tile
coordinates as each other and as the banks, and a pixel of
disagreement showed as a tick or a doubled line at every corner. One
outline, drawn once, has nothing to disagree with. It also drops the
line between two areas that share an edge (a river's banks traced in
sections).

It is generated geometry, not survey: it claims only that the river
continues, which the way already says.
"""

import collections
import itertools
import json
import math
import re
import shutil
import subprocess

import shapely
from geodesy import M_PER_DEG_LAT, M_PER_DEG_LNG_EQUATOR
from shapely.geometry import LineString, MultiPoint, Point, Polygon, box
from shapely.ops import linemerge, substring, unary_union
from shapely.strtree import STRtree
from shapely.validation import make_valid

KIND_FUNNEL = "join"
KIND_SHORE = "shore"
# The extract's kind for leisure=swimming_pool, which it files under
# water. A backyard pool is no landmark to a rider, and a suburb's
# worth of them is blue speckle beside the trails.
KIND_POOL = "swimming_pool"

# The funnel's narrow end. The ribbon is never drawn narrower than
# about 2.5 m on the ground (12 px at z18), so an end this thin is
# always inside it.
TIP_M = 1.0
# The widest a funnel starts, to each side of the river's line. Narrow
# traced banks are met at their full width. Wider water (a broad
# reach, a lake, a basin) is not: a funnel as wide as that is mostly
# invented water, so there the river leaves through a flare this wide
# and the rest of the area's end stays the shoreline it is.
# (Steve, 2026-12-25: full-width funnels were "a bit large in spots".)
MOUTH_HALF_MAX_M = 8.0
# Up to that limit, the funnel starts as wide as the area is within
# this many bank widths of the meeting point. On an end cut at 45
# degrees the far corner is 0.71 widths away.
MOUTH_REACH = 0.75
# How much narrower than the widest point within reach a corner may be,
# as a share of that width.
CORNER_SLACK = 0.15
# ...but no farther than this, whatever the width.
MOUTH_REACH_MAX_M = 1.5 * MOUTH_HALF_MAX_M
# How far a funnel runs, in widths of the mouth it starts from, and the
# least that is. Long enough to read as a river narrowing, short enough
# that little of it is invented.
TAPER_RATIO = 1.5
TAPER_MIN_M = 10.0
# A river way that stops this close to an area is taken to join it.
TOUCH_M = 3.0
# Shorter stretches of ribbon are tile-seam and rounding artifacts.
MIN_OUTSIDE_M = 3.0
# How far a stretch that ends at a confluence is carried on down the
# river: past the longest taper.
CARRY_ON_M = 30.0
# Water areas this far from a river line can matter to it.
NEAR_M = 150.0
# Meetings this close to the edge of the extract are the extract's cut,
# not the river's end.
EDGE_MARGIN_M = 60.0
# Closes hairline gaps between the pieces an area is cut into by tiles.
SEAM_M = 0.3
# How far the funnel reaches into the area it joins, so no seam of
# ground shows between two fills of one color.
OVERLAP_M = 0.75
# How far past the meeting point the river's line is looked for inside
# the area.
ENTER_M = 1.0
# ...and is in the water only this far inside its shore, for this long.
ENTER_IN_M = 0.05
# How far into the area the bank width is measured, and how far to each
# side a cross-section looks.
WIDTH_PROBES_M = (4.0, 10.0, 18.0)
WIDTH_REACH_M = 400.0
# A hole in a funnel smaller than this is a gap between its pieces, not
# an island.
HOLE_MIN_M2 = 25.0
# Spacing of the points a funnel side is built from.
STEP_M = 1.5
# ...and, between the areas of one zoom, gaps of up to this many tile
# units to each side.
SEAM_UNITS = 1.0
# A closed-in piece of ground narrower than twice this is a sliver
# between two areas, not an island.
SLIT_HAIR_M = 0.05
# A gap between two areas has water along both of its sides. A piece
# with ground along more than this much of what surrounds it is not
# one, whatever its shape.
GAP_GROUND = 0.25
# A piece of ground open to the land along less than this much of its
# outline is a gap that closes at its far end, not a corner of the
# shore: a wedge of 2 degrees inside one shape, of 7 between two. Real
# gaps measured up to 0.03 (Marquette, Proud Lake, Santos); the fillet
# in a corner of 30 degrees is 0.26.
SLIT_OPEN = 0.03
SLIT_OPEN_BETWEEN = 0.08
# Units across a tile.
TILE_EXTENT = 4096
EARTH_CIRCUMFERENCE_M = 40075016.686
# The lowest tile zoom that carries funnels. Below it a funnel is a
# pixel or two, and Protomaps has simplified the water so far that a
# river dips into a pond it passes, or out of its own banks at a bend:
# Santos had 60 funnels at zoom 13 against the 33 of zooms 14 and 15.
FUNNEL_MIN_TILE_ZOOM = 14
# Ground between the area's end and the funnel is filled when it lies
# against the funnel for at least this far. Ground that only touches
# it at a corner is a shore that bows in a little behind the corner.
POCKET_TOUCH_M = 0.5

TOOL_TIMEOUT_S = 600


class WaterJoinsError(Exception):
    """The extract could not be read; the message says why."""


# ---------------------------------------------------------------------------
# Reading the extract
# ---------------------------------------------------------------------------


_TILE_HEADER = re.compile(r'"zoom": (\d+), "x": (\d+), "y": (\d+)')


def _tile_box(zoom, x, y):
    """A tile's own square, without its buffer: (west, south, east, north)."""
    n = 1 << zoom

    def lat(row):
        return math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * row / n))))

    return x / n * 360.0 - 180.0, lat(y + 1), (x + 1) / n * 360.0 - 180.0, lat(y)


def clip_to_tile(rings, bounds):
    """The polygon `rings` (degrees) as far as it lies inside `bounds`.

    Returns ring lists. A vertex the cut makes sits exactly on the
    bound, so the pieces two neighboring tiles hold of one lake share
    their edge and merge without a seam.
    """
    west, south, east, north = bounds
    if all(west <= p[0] <= east and south <= p[1] <= north for ring in rings for p in ring):
        return [rings]
    try:
        shape = make_valid(Polygon(rings[0], rings[1:]))
    except ValueError:
        return []
    out = []
    for part in _parts(shape, Polygon):
        for piece in _parts(shapely.clip_by_rect(part, west, south, east, north), Polygon):
            if piece.area > 0:
                out.append(
                    [[list(c) for c in r.coords] for r in (piece.exterior, *piece.interiors)]
                )
    return out


def read_water(extract_path, zoom):
    """River lines, water polygons and the tiles of the extract at `zoom`.

    Returns (lines, polygons, tiles): the lines and polygons as lists
    of lon/lat coordinate lists, each line a list of positions and each
    polygon a list of rings, and the (x, y) of every tile there is.

    Each tile carries its water out to a buffer past its own square,
    and the renderer draws only the square. Two neighbors do not agree
    in their buffers, each having simplified the shore for itself, so
    the polygons are cut to the square: merged with their buffers on,
    one tile's water stuck out past its neighbor's, and the outline of
    that ran over dry ground (Copper Harbor, 10 m of it).
    """
    tool = shutil.which("tippecanoe-decode")
    if not tool:
        raise WaterJoinsError(
            "the basemap build needs tippecanoe-decode on PATH (it ships with tippecanoe)."
        )
    try:
        proc = subprocess.run(
            [tool, f"-z{zoom}", f"-Z{zoom}", "-l", "water", extract_path],
            capture_output=True,
            text=True,
            timeout=TOOL_TIMEOUT_S,
        )
    except subprocess.TimeoutExpired:
        raise WaterJoinsError(f"tippecanoe-decode timed out after {TOOL_TIMEOUT_S} s") from None
    except OSError as e:
        raise WaterJoinsError(f"tippecanoe-decode could not run: {e}") from None
    if proc.returncode != 0:
        tail = (proc.stderr or "").strip().splitlines()[-3:]
        raise WaterJoinsError("tippecanoe-decode failed: " + " | ".join(tail))
    lines, polygons, tiles = [], [], set()
    bounds = None
    for row in proc.stdout.splitlines():
        if row.startswith('{ "type": "FeatureCollection"'):
            # One collection per tile, and one per layer inside it.
            header = _TILE_HEADER.search(row)
            if header:
                x, y = int(header[2]), int(header[3])
                tiles.add((x, y))
                bounds = _tile_box(zoom, x, y)
            continue
        if not row.startswith('{ "type": "Feature"') or bounds is None:
            continue
        feature = json.loads(row.rstrip(", "))
        geom = feature.get("geometry") or {}
        kind = (feature.get("properties") or {}).get("kind")
        gtype, coords = geom.get("type"), geom.get("coordinates")
        if kind == KIND_POOL:
            # Not drawn (the runtime filters it out of the water fill),
            # so it gets no shoreline either.
            continue
        if gtype == "Polygon":
            polygons.extend(clip_to_tile(coords, bounds))
        elif gtype == "MultiPolygon":
            for rings in coords:
                polygons.extend(clip_to_tile(rings, bounds))
        elif kind == "river" and gtype == "LineString":
            lines.append(coords)
        elif kind == "river" and gtype == "MultiLineString":
            lines.extend(coords)
    return lines, polygons, tiles


# ---------------------------------------------------------------------------
# Geometry, in local meters
# ---------------------------------------------------------------------------


def _unit(dx, dy):
    d = math.hypot(dx, dy)
    return (dx / d, dy / d) if d else (0.0, 0.0)


def _direction(line, at, span=5.0):
    """Unit direction of travel along `line` around distance `at`."""
    a = line.interpolate(max(0.0, at - span / 2))
    b = line.interpolate(min(line.length, at + span / 2))
    if a.equals(b):
        # A hairpin tighter than the span comes back on itself.
        a, b = line.interpolate(max(0.0, at - 0.1)), line.interpolate(min(line.length, at + 0.1))
    return _unit(b.x - a.x, b.y - a.y)


def _parts(geom, kind):
    if geom is None or geom.is_empty:
        return []
    if isinstance(geom, kind):
        return [geom]
    # All the way down: make_valid and the overlay operations hand back
    # collections that hold multi-part geometries.
    return [p for g in getattr(geom, "geoms", []) for p in _parts(g, kind)]


def linemerge_parts(geom):
    """The LineStrings of `geom`, with pieces that share an end joined."""
    parts = _parts(geom, LineString)
    if len(parts) < 2:
        return parts
    return _parts(linemerge(parts), LineString)


def _bank_width(area, x, t, n):
    """Width of the area across the river's line, a little way in.

    The middle one of a few cross-sections, so neither a ragged end
    nor one wide spot behind it decides. None when the line does not
    run on into the area (a way that stops at the shore).
    """
    widths = []
    for d in WIDTH_PROBES_M:
        qx, qy = x[0] - t[0] * d, x[1] - t[1] * d
        cut = LineString(
            [
                (qx - n[0] * WIDTH_REACH_M, qy - n[1] * WIDTH_REACH_M),
                (qx + n[0] * WIDTH_REACH_M, qy + n[1] * WIDTH_REACH_M),
            ]
        ).intersection(area)
        q = Point(qx, qy)
        for part in _parts(cut, LineString):
            if part.distance(q) < 0.5:
                widths.append(part.length)
    return sorted(widths)[len(widths) // 2] if widths else None


class _Mouth:
    """One end of a stretch of ribbon, where it meets an area."""

    def __init__(self, line, area):
        # `line` runs from the meeting point out along the ribbon, and
        # `area` is the one body of water it meets: a pond that happens
        # to lie within reach is not part of this mouth, and its
        # corners would take the ground between the two for water.
        self.line = line
        x = line.coords[0]
        t = _direction(line, 0.0, span=10.0)
        n = (-t[1], t[0])
        width = _bank_width(area, x, t, n)
        self.x, self.t, self.n = x, t, n
        # The corner on each side: the point of the water right at the
        # meeting point that lies farthest out from the river's line.
        # A funnel side starts exactly there, so it leaves the shore
        # where the shore turns, and an end cut on a slant (one corner
        # well behind the other) is met corner to corner. A side that
        # started level with the meeting point instead stuck out past a
        # slanted bank as a square shoulder.
        reach = MOUTH_REACH_MAX_M if width is None else min(MOUTH_REACH * width, MOUTH_REACH_MAX_M)
        self._find_corners(area, reach)
        # Water that reaches farther out than a funnel may start is not
        # met at its width: the river leaves it through a flare, whose
        # corners are where a circle of the limit's size meets the shore.
        self.flare = max(self.corner[1][0], self.corner[-1][0]) > MOUTH_HALF_MAX_M
        if self.flare:
            self._find_corners(area, MOUTH_HALF_MAX_M)
        self.width = self.corner[1][0] + self.corner[-1][0]
        self.ok = self.width > 2 * TIP_M
        self.reach = max(TAPER_MIN_M, TAPER_RATIO * self.width)

    def _find_corners(self, area, reach):
        x, t, n = self.x, self.t, self.n
        self.water = area.intersection(Point(x).buffer(reach))
        self.local = self.water.convex_hull
        # side -> (how far out, how far along the line, the point itself).
        # Along is negative behind the meeting point and positive ahead
        # of it: a shore that crosses the river's line on a slant has
        # one corner each way.
        self.corner = {
            side: (TIP_M / 2, 0.0, (x[0] + side * n[0] * TIP_M / 2, x[1] + side * n[1] * TIP_M / 2))
            for side in (1, -1)
        }
        found = {1: [], -1: []}
        for p in getattr(getattr(self.local, "exterior", None), "coords", []):
            out = (p[0] - x[0]) * n[0] + (p[1] - x[1]) * n[1]
            along = (p[0] - x[0]) * t[0] + (p[1] - x[1]) * t[1]
            found[1 if out >= 0 else -1].append((abs(out), along, (p[0], p[1])))
        for side, points in found.items():
            if not points:
                continue
            widest = max(p[0] for p in points)
            if widest <= TIP_M / 2:
                continue
            # Along a straight bank every point is as far out as the
            # corner. The corner is the one nearest the meeting point,
            # and banks that widen a little behind it do not move it.
            slack = max(0.5, CORNER_SLACK * widest)
            self.corner[side] = max(
                (p for p in points if p[0] >= widest - slack),
                key=lambda p: (-abs(p[1]), p[0]),
            )

    def _center(self, s):
        """The river's line at `s` meters from the meeting point, and its
        direction. Behind the meeting point it is run straight back."""
        if s <= 0:
            return (self.x[0] + self.t[0] * s, self.x[1] + self.t[1] * s), self.t
        c = self.line.interpolate(s)
        return (c.x, c.y), _direction(self.line, s, span=4.0)

    def funnel(self, run, reach):
        """The funnel over the first `run` meters of a taper `reach` long.

        Built as a chain of quads along the ribbon, so it follows a
        bend and cannot fold over itself on the inside of one.
        """
        # A corner ahead of the meeting point must still leave its side
        # room to narrow.
        start = {side: min(self.corner[side][1], run / 2) for side in (1, -1)}
        wait = {}
        for side in (1, -1):
            out, along, point = self.corner[side]
            if along > start[side]:
                # Held back: the side waits beside the line where it is
                # allowed to start, not out at the corner, or it would
                # jump back from the corner at the next station.
                c, d = self._center(start[side])
                point = (c[0] - side * d[1] * out, c[1] + side * d[0] * out)
            wait[side] = point
        steps = max(8, math.ceil(run / STEP_M))
        stations = sorted({*start.values(), 0.0, *(run * i / steps for i in range(1, steps + 1))})
        left, right = [], []
        for s in stations:
            for side, pts in ((1, left), (-1, right)):
                out = self.corner[side][0]
                if s <= start[side]:
                    # Before its corner a side has not begun: it waits there.
                    pts.append(wait[side])
                    continue
                c, d = self._center(s)
                u = min(1.0, (s - start[side]) / (reach - start[side]))
                # A flare narrows at once and eases into the ribbon.
                # Banks met at full width carry on at it first, then
                # ease in.
                ease = (1 - u) ** 2 if self.flare else 1 - u * u * (3 - 2 * u)
                h = TIP_M / 2 + (out - TIP_M / 2) * ease
                pts.append((c[0] - side * d[1] * h, c[1] + side * d[0] * h))
        quads = [
            MultiPoint([left[i], left[i + 1], right[i + 1], right[i]]).convex_hull
            for i in range(len(stations) - 1)
        ]
        # ...and the ground between the area's end and the line from
        # corner to corner, on either side of that line: a ragged end
        # that dips back from it would leave a sliver of ground against
        # the funnel. No wider than the corners: water that lies
        # farther out than a corner, just behind it, showed as a barb
        # on the shoreline. And only ground that lies against the
        # funnel: where the shore bows in a little behind a corner,
        # filling it out put a second shoreline a hand's width off the
        # first (the Dead River at Collinsville).
        (ax, ay), (bx, by) = left[0], right[0]
        nx, ny = _unit(-(by - ay), bx - ax)
        far = 4 * MOUTH_HALF_MAX_M + reach
        between = Polygon(
            [
                (ax - nx * far, ay - ny * far),
                (bx - nx * far, by - ny * far),
                (bx + nx * far, by + ny * far),
                (ax + nx * far, ay + ny * far),
            ]
        )
        body = unary_union([q for q in quads if q.area > 0])
        against = body.buffer(0.05)
        span = self.local.intersection(between)
        # An island just behind the mouth is not a ragged end.
        solid = unary_union([Polygon(g.exterior) for g in _parts(self.water, Polygon)])
        # Grown by the seam width: the area was closed over its seams,
        # which also rounds off the tip of a notch, and the area in the
        # tiles still has the tip.
        pockets = [
            g.buffer(SEAM_M).intersection(span)
            for g in _parts(span.difference(solid), Polygon)
            if g.area > 0 and g.boundary.intersection(against).length > POCKET_TOUCH_M
        ]
        return unary_union([body, *pockets])


def _carry_on(coords, joins, area, need):
    """`coords` run on past the confluence at their far end, to `need` meters.

    The straightest way on at each confluence, and only over ground: a
    line that runs into water stops there.
    """
    coords = list(coords)
    seen = set()
    while LineString(coords).length < need and coords[-1] not in seen:
        node = coords[-1]
        seen.add(node)
        back = _unit(coords[-2][0] - node[0], coords[-2][1] - node[1])
        best = None
        for other in joins.get(node, ()):
            if other[1] == coords[-2]:
                continue
            ahead = _unit(other[1][0] - node[0], other[1][1] - node[1])
            straight = -(back[0] * ahead[0] + back[1] * ahead[1])
            if best is None or straight > best[0]:
                best = (straight, other)
        if best is None or best[0] <= 0:
            break
        dry = _parts(LineString(best[1]).difference(area), LineString)
        first = next((g for g in dry if g.coords[0] == node), None)
        if first is None:
            break
        coords += list(first.coords)[1:]
        if first.coords[-1] != best[1][-1]:
            break
    return coords


def _runs_into(river, at, piece, body):
    """Whether `river`, on the shore of `body` at distance `at`, runs on
    into the water there, or stops.

    `piece` is its stretch on the ground. The stretch the other way is
    looked at whole: a point a step along it can be past a thin strip
    of water, and a point on the shore is not in the water, so a river
    that runs along a bank's own edge does not enter it.
    """
    past = [
        seg
        for seg in (
            substring(river, max(0.0, at - ENTER_M), at),
            substring(river, at, min(river.length, at + ENTER_M)),
        )
        if seg.length > 1e-6 and piece.distance(seg.interpolate(0.5, normalized=True)) > 1e-6
    ]
    if not past:
        return True
    x, y = river.interpolate(at).coords[0]
    reach = ENTER_M + 1.0
    local = body.intersection(box(x - reach, y - reach, x + reach, y + reach))
    inside = local.buffer(-ENTER_IN_M)
    for seg in past:
        if seg.length < 2 * ENTER_IN_M:
            # The way ends a hair past the shore, nearer than the water
            # is told from its shore: it stops there all the same.
            if seg.intersection(local).length > 0.5 * seg.length:
                return True
        elif seg.intersection(inside).length > ENTER_IN_M:
            return True
    return False


def build_funnels(lines, polys):
    """Funnels for river `lines` meeting water areas `polys`, in meters.

    Returns the funnel polygons.
    """
    rivers = []
    if lines:
        # The union cuts the lines at every crossing and drops the
        # stretches two tiles both carry. One line alone comes back as
        # itself, which linemerge refuses.
        noded = unary_union([LineString(c) for c in lines if len(c) > 1])
        rivers = _parts(noded if isinstance(noded, LineString) else linemerge(noded), LineString)
    if not polys or not rivers:
        return []
    bounds = unary_union([box(*g.bounds) for g in polys + rivers]).bounds
    inner = box(*bounds).buffer(-EDGE_MARGIN_M)
    tree = STRtree(polys)
    reach = unary_union(rivers).buffer(NEAR_M)
    near = [polys[i] for i in tree.query(reach, predicate="intersects")]
    if not near:
        return []
    # One area for every river, so funnels from two lines that meet at
    # a confluence are joined before their edges are read off.
    area = unary_union(near).buffer(SEAM_M).buffer(-SEAM_M)
    bodies = _parts(area, Polygon)
    body_tree = STRtree(bodies)
    # The lines end at every confluence: node -> the lines from there.
    joins = collections.defaultdict(list)
    for river in rivers:
        coords = list(river.coords)
        joins[coords[0]].append(coords)
        joins[coords[-1]].append(coords[::-1])
    shapes = []
    for river in rivers:
        for piece in _parts(river.difference(area), LineString):
            ends = []
            for coords in (list(piece.coords), list(piece.coords)[::-1]):
                start = Point(coords[0])
                if not inner.contains(start) or area.distance(start) > TOUCH_M:
                    ends.append(None)
                    continue
                on_shore = area.boundary.interpolate(area.boundary.project(start))
                short = on_shore.distance(start)
                # Short of the shore, at a junction: the ways there run
                # on, so none of them is a river stopping short. (Two
                # ways crossing 3 m from a pond got funnels across the
                # ground between, Santos.) One that does reach the
                # water starts on the shore, and is carried on from it.
                if short > 1e-6 and len(joins.get(coords[0], ())) > 1:
                    ends.append(None)
                    continue
                # A confluence just outside the banks leaves a stretch
                # too short to narrow over: it runs on down the river.
                coords = _carry_on(coords, joins, area, CARRY_ON_M)
                if LineString(coords).length < MIN_OUTSIDE_M:
                    ends.append(None)
                    continue
                if short > 1e-6:
                    # A way that stops short of the shore is carried on
                    # to it only when it is headed there. One that ends
                    # beside a pond, running along it, is not a mouth,
                    # however close beside.
                    out = _direction(LineString(coords), 0.0)
                    aim = _unit(start.x - on_shore.x, start.y - on_shore.y)
                    if out[0] * aim[0] + out[1] * aim[1] < 0.5:
                        ends.append(None)
                        continue
                body = bodies[body_tree.nearest(on_shore)]
                if short > 1e-6:
                    coords = [(on_shore.x, on_shore.y), *coords]
                else:
                    # On the shore: the river has to run on INTO the
                    # water, or stop there. One that only touches a
                    # pond in passing has the pond along one side, and
                    # got a bulge each way.
                    if not _runs_into(river, river.project(start), piece, body):
                        ends.append(None)
                        continue
                mouth = _Mouth(LineString(coords), body)
                ends.append(mouth if mouth.ok else None)
            for mouth in ends:
                if mouth is None:
                    continue
                if all(ends):
                    # Banks at both ends: each funnel keeps its own
                    # length and stops at the far bank, so a short gap
                    # between two pieces of bank is bridged at the
                    # width the funnels still have, not pinched in.
                    run, taper = min(mouth.reach, mouth.line.length), mouth.reach
                else:
                    run = taper = min(mouth.reach, mouth.line.length)
                shapes.append(mouth.funnel(run, taper))
    if not shapes:
        return []
    joined = unary_union(shapes)
    # A gap the pieces of one funnel leave between them is water too.
    joined = unary_union(
        [
            Polygon(p.exterior, [r for r in p.interiors if Polygon(r).area > HOLE_MIN_M2])
            for p in _parts(joined, Polygon)
        ]
    )
    # Each funnel reaches a little into the area it joins: two fills
    # that only share an edge can show a seam between them.
    joined = unary_union([joined, joined.buffer(OVERLAP_M, quad_segs=1).intersection(area)])
    return _parts(joined, Polygon)


def polygons_m(polygons, to_m):
    """Valid shapely polygons, in meters, for ring lists in degrees."""
    polys = []
    for rings in polygons:
        shape = make_valid(Polygon(to_m(rings[0]), [to_m(r) for r in rings[1:]]))
        polys.extend(p for p in _parts(shape, Polygon) if p.area > 0)
    return polys


def shoreline(polys, funnels=(), unit_m=0.0):
    """The outline of the water areas and funnels taken together.

    Lines, in meters, on the areas' own vertices: the runtime draws
    them over the areas' fill, and a vertex moved by a rounding sits
    visibly beside the fill's edge.

    `unit_m` is the size of a tile unit at the zoom the areas were read
    at. Their vertices are whole units, so that is how far apart two
    areas that share an edge can sit.
    """
    shapes = [*polys, *funnels]
    if not shapes:
        return []
    water = unary_union(shapes)
    outline = water.boundary
    # Two areas that share an edge do not always share its vertices,
    # and merge with a hairline gap between them; a funnel leaves the
    # same against a ragged bank. Both faces of such a gap are outline
    # of the merged water, and drawn they are a line across the river.
    # Closing the water over what a circle of the seam's size cannot
    # enter finds the gaps, and with them a fillet in every corner of
    # the shore and every spit too thin for the circle. Only the gaps
    # may lose their outline, so the pieces are told apart.
    seam = max(SEAM_M, SEAM_UNITS * unit_m)
    hair = max(SLIT_HAIR_M, unit_m / 4)
    around = max(SLIT_HAIR_M, unit_m / 10)
    closed = water.buffer(seam, quad_segs=2).buffer(-seam, quad_segs=2)
    tree = STRtree(shapes)
    gaps = []
    for g in _parts(closed.difference(water), Polygon):
        minx, miny, maxx, maxy = g.bounds
        # The fillet in a corner of 60 degrees or more is smaller than
        # this, and those are nearly all of the pieces.
        if max(maxx - minx, maxy - miny) <= 2 * seam:
            continue
        # Only the water right at the piece: a shape can be a whole
        # tile of sea, and is looked at once for every piece on it.
        frame = box(minx - 1 - around, miny - 1 - around, maxx + 1 + around, maxy + 1 + around)
        touching = [shapes[i].intersection(frame) for i in tree.query(g, predicate="intersects")]
        local = unary_union(touching)
        # GEOS simplifies what it buffers by a hundredth of the
        # distance, so the closing gives a long shore back a hair off,
        # and the difference is a piece with a length and no width that
        # lies along one shore. Its far side is ground. (Taken for
        # gaps, these cost Santos a third of its outline at zoom 9.)
        ring = g.buffer(around, quad_segs=1).difference(g)
        if ring.difference(local).area > GAP_GROUND * ring.area:
            continue
        near = local.buffer(0.005)
        dry = [d for d in linemerge_parts(g.boundary.difference(near)) if d.length > 0.01]
        # A gap is no wider than a vertex is rounded. Wider is land: a
        # dam, a berm, or a spit so long that it is open over as little
        # of its outline as a gap is.
        thin = g.buffer(-max(SEAM_M, unit_m / 2)).is_empty
        if not dry:
            # Closed in: an island too small for the circle keeps its
            # shore, a sliver between two areas is a gap.
            if g.buffer(-hair).is_empty:
                gaps.append(g)
        elif not thin:
            continue
        elif len(dry) > 1:
            # Open at two ends or more: it runs between two areas that
            # share no vertex along it.
            gaps.append(g)
        else:
            # Open at one end: a corner of the shore or a spit, unless
            # it is a gap whose faces meet at its far end. That one is
            # a wedge a few degrees sharp, and, where the areas came as
            # two shapes, no one of them has both of its faces.
            opening = dry[0].length / g.boundary.length
            if opening < SLIT_OPEN:
                gaps.append(g)
            elif opening < SLIT_OPEN_BETWEEN:
                wet = g.boundary.difference(dry[0].buffer(0.02))
                if not any(
                    wet.difference(t.buffer(0.02)).length < 0.05 * wet.length for t in touching
                ):
                    gaps.append(g)
    if gaps:
        outline = outline.difference(unary_union(gaps).buffer(0.01, quad_segs=1))
    return [g for g in linemerge_parts(outline) if g.length > 0.2]


def _tile_units(zoom):
    """Functions from degrees to tile units across the whole world at `zoom`."""
    n = (1 << zoom) * TILE_EXTENT

    def unit_x(lng):
        return (lng + 180.0) / 360.0 * n

    def unit_y(lat):
        return (1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * n

    return unit_x, unit_y


def drop_tile_cuts(coords, zoom, tiles):
    """`coords` (degrees) split wherever it runs along the extract's edge.

    Water that runs off the data ends on the side of the last tile
    there is, and that side is no shore. `tiles` are the (x, y) of the
    tiles at `zoom`: a stretch along a tile's side is the data's edge
    when there is no tile across it.
    """
    units = _tile_units(zoom)

    def on_cut(a, b):
        for axis in (0, 1):
            ua, ub = units[axis](a[axis]), units[axis](b[axis])
            side = round(ua / TILE_EXTENT)
            # The coordinates were rounded, to well under a unit.
            if abs(ua - side * TILE_EXTENT) > 0.3 or abs(ub - side * TILE_EXTENT) > 0.3:
                continue
            other = 1 - axis
            along = (units[other](a[other]) + units[other](b[other])) / 2 // TILE_EXTENT
            pair = [(side - 1, along), (side, along)]
            if axis:
                pair = [(t[1], t[0]) for t in pair]
            if any(t not in tiles for t in pair):
                return True
        return False

    runs, run = [], [coords[0]]
    for a, b in itertools.pairwise(coords):
        if on_cut(a, b):
            if len(run) > 1:
                runs.append(run)
            run = [b]
        else:
            run.append(b)
    if len(run) > 1:
        runs.append(run)
    # A closed outline that was cut starts and ends mid-shore: its last
    # run carries on into its first.
    if len(runs) > 1 and coords[0] == coords[-1] and runs[0][0] == coords[0] == runs[-1][-1]:
        runs[0] = runs.pop() + runs[0][1:]
    return runs


# ---------------------------------------------------------------------------
# Entry point for basemap_paths.py
# ---------------------------------------------------------------------------


def generate(extract_path, minzoom, maxzoom):
    """GeoJSON features for the extract's shoreline and river funnels,
    and the funnel count at the deepest zoom.

    Everything is worked out per tile zoom, from that zoom's own water:
    Protomaps simplifies it below the deepest zoom, and an outline or a
    funnel from deeper data would sit beside the fill it belongs to.
    """
    water = {zoom: read_water(extract_path, zoom) for zoom in range(minzoom, maxzoom + 1)}
    # The extract's tiles cover more ground the shallower they are, so
    # a map with no water at its deepest zoom can still have a lake at
    # the edge of a shallow one.
    lat0 = next(
        (rings[0][0][1] for z in sorted(water, reverse=True) for rings in water[z][1] if rings[0]),
        None,
    )
    if lat0 is None:
        return [], 0
    kx = M_PER_DEG_LNG_EQUATOR * math.cos(math.radians(lat0))
    ky = M_PER_DEG_LAT

    def to_m(coords):
        return [(p[0] * kx, p[1] * ky) for p in coords]

    def to_deg(coords):
        return [[round(x / kx, 7), round(y / ky, 7)] for x, y in coords]

    def feature(kind, gtype, coordinates, zoom):
        return {
            "type": "Feature",
            "properties": {"kind": kind},
            "tippecanoe": {"minzoom": zoom, "maxzoom": zoom},
            "geometry": {"type": gtype, "coordinates": coordinates},
        }

    features, count = [], 0
    for zoom, (lines, polygons, tiles) in water.items():
        polys = polygons_m(polygons, to_m)
        funnels = []
        if zoom >= FUNNEL_MIN_TILE_ZOOM:
            funnels = build_funnels([to_m(c) for c in lines], polys)
            for p in funnels:
                rings = [to_deg(p.exterior.coords)] + [to_deg(r.coords) for r in p.interiors]
                features.append(feature(KIND_FUNNEL, "Polygon", rings, zoom))
            if zoom == maxzoom:
                count = len(funnels)
        unit_m = EARTH_CIRCUMFERENCE_M * math.cos(math.radians(lat0)) / ((1 << zoom) * TILE_EXTENT)
        for line in shoreline(polys, funnels, unit_m):
            for run in drop_tile_cuts(to_deg(line.coords), zoom, tiles):
                features.append(feature(KIND_SHORE, "LineString", run, zoom))
    return features, count


__all__ = [
    "FUNNEL_MIN_TILE_ZOOM",
    "KIND_FUNNEL",
    "KIND_SHORE",
    "WaterJoinsError",
    "build_funnels",
    "generate",
    "shoreline",
]
