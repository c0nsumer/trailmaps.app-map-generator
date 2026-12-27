#!/usr/bin/env python3
"""Generated basemap paths, service roads and minor streets.

The Protomaps basemap draws every path in the area as a pale line,
including the ones this map draws as routes, where the line shows
beside the lanes and through dashes. Service roads (the gated
two-tracks a trail system rides) and minor streets (residential,
unclassified) do the same, one and two steps wider. This module
replaces the basemap's `kind=path` features and its `kind=minor_road`
features with ones generated here, from the same OpenStreetMap data,
in the same Protomaps `roads` schema, with one difference: a stretch
that a route draws is flagged with the visibility buckets that draw
it (`tm_s` summer, `tm_w` winter, `tm_e` emergency), and the runtime
hides a flagged stretch only while one of its buckets is on. So a
winter-only trail is still a path on the summer map, and nothing
shows under a route that is on. The rule (Steve, 2026-09-29): any way
a route draws over is clipped from the basemap, and its name label
goes with its line (streets too since 2026-11-21).

Everything else in the basemap is left exactly as Protomaps made it:
`tile-join` strips the generated classes from the extract and folds
the generated features into the same `roads` source-layer, so the
style, the service worker and the file name do not change. Major
roads (tertiary and up) are deliberately left alone: at low zoom a
lane is two pixels wide and cannot stand in for a highway, so hiding
the road under it would cut the road network.

Design record: .claude/plans/plugin-default-and-custom-basemaps.md,
"3a results", "Service roads" and "Minor streets".
"""

import hashlib
import json
import math
import os
import shutil
import subprocess
import tempfile
from collections import Counter

import basemap_water_joins
import console
import osm_parser
import overpass
from geodesy import M_PER_DEG_LAT, M_PER_DEG_LNG_EQUATOR
from pmtiles_util import find_pmtiles_cli
from shapely.geometry import LineString, MultiLineString, Point, Polygon, box
from shapely.ops import linemerge, unary_union
from shapely.strtree import STRtree

# Bump when the generated features change shape for the same input, so
# existing basemaps regenerate.
SCHEMA_VERSION = 23

# highway values Protomaps files under kind=path, with the min_zoom it
# gives each (read off live Protomaps extracts, 2026-09-20). A feature
# with min_zoom N first appears in tile zoom N - 1.
PATH_MIN_ZOOM = {
    "track": 13,
    "pedestrian": 13,
    "path": 14,
    "cycleway": 14,
    "footway": 14,
    "bridleway": 14,
    "steps": 14,
    "corridor": 15,
}
FOOTWAY_DETAIL_MIN_ZOOM = {"sidewalk": 15, "crossing": 15}
PIER_MIN_ZOOM = 14
# highway=service is Protomaps' kind=minor_road, kind_detail=service,
# with these values (read off live extracts, 2026-09-27; upstream main
# has since moved to 13, which the extracts do not carry yet). The
# service=* subtag (driveway, parking_aisle) is not emitted and does
# not change the zoom.
SERVICE_MIN_ZOOM = 14
# highway=residential and highway=unclassified are Protomaps' kind=minor_road
# with kind_detail = the highway value (read off the RAMBA extract,
# 2026-09-29: min_zoom 13, sort_rank 400, name and ref, is_bridge and
# oneway where tagged). living_street is not in that extract and its
# Protomaps filing is unverified, so it is left alone.
STREET_HIGHWAYS = ("residential", "unclassified")
STREET_MIN_ZOOM = 13
MINOR_ROAD_SORT_RANK = 400
RESTRICTED_MIN_ZOOM = 16

# The lowest tile zoom that carries any path (track, min_zoom 13).
PATHS_MIN_TILE_ZOOM = 12
# Protomaps carries name and ref from this tile zoom up (its minor-road
# labels start at 15), which lets the zooms below merge into long runs.
NAME_TILE_ZOOM = 14

# A stretch of basemap path is "drawn" where it lies this close to a
# route. Matches are geometrically exact in practice (same OSM way), so
# this only has to absorb coordinate rounding; measured on MFO, all of
# the 5.3 km that id matching misses is caught at 1 m.
DRAWN_TOLERANCE_M = 2.0
# ...and only where at least this much of it does. A footway crossing a
# road the route follows, or a side trail touching the route at a
# junction, is near the route for a few meters and is not the route.
DRAWN_MIN_LENGTH_M = 10.0
# ...unless the stretch is the whole way. A route member shorter than
# the floor (an 8 m link between two trails) lies along the route from
# end to end and stayed on the basemap, showing through a dashed
# route. A crossing or a junction touch is only ever part of its way,
# so the floor still holds for those. The slack absorbs the trail
# coordinates' rounding at a flat-cut end.
DRAWN_WHOLE_SLACK_M = 0.1

BUCKET_FLAGS = (("summer", "tm_s"), ("winter", "tm_w"), ("emergency", "tm_e"))

# Ceiling for one tippecanoe, tile-join or pmtiles verify run. The largest
# map takes well under a minute; this only stops a hung tool from hanging
# the build.
TOOL_TIMEOUT_S = 600

# What tile-join drops from the extract: exactly the classes generated
# here. Legacy filter syntax; "none" is the negated "any".
STRIP_GENERATED_FILTER = json.dumps(
    {
        "roads": [
            "none",
            ["==", "kind", "path"],
            ["all", ["==", "kind", "minor_road"], ["==", "kind_detail", "service"]],
            *[
                ["all", ["==", "kind", "minor_road"], ["==", "kind_detail", h]]
                for h in STREET_HIGHWAYS
            ],
        ]
    },
    separators=(",", ":"),
)


class BasemapPathsError(Exception):
    """Generation cannot proceed; the message says what to do."""


# ---------------------------------------------------------------------------
# Tools
# ---------------------------------------------------------------------------


def find_tools():
    """Paths of tippecanoe and tile-join, or (None, None)."""
    return shutil.which("tippecanoe"), shutil.which("tile-join")


def require_tools():
    """Paths of tippecanoe, tile-join and the pmtiles CLI.

    Raises with install guidance when any is missing, so a build fails
    up front rather than partway through tile_and_join.
    """
    tippecanoe, tile_join = find_tools()
    if not tippecanoe or not tile_join or not shutil.which("tippecanoe-decode"):
        raise BasemapPathsError(
            "the basemap build needs tippecanoe, tile-join and tippecanoe-decode on PATH "
            "(Debian/Ubuntu: apt install tippecanoe; macOS: brew install "
            "tippecanoe; others: https://github.com/felt/tippecanoe)."
        )
    pmtiles = find_pmtiles_cli()
    if not pmtiles:
        raise BasemapPathsError(
            "the basemap build needs the pmtiles CLI "
            "(go install github.com/protomaps/go-pmtiles/cmd/pmtiles@latest, "
            "or a release from https://github.com/protomaps/go-pmtiles/releases)."
        )
    return tippecanoe, tile_join, pmtiles


# ---------------------------------------------------------------------------
# Area
# ---------------------------------------------------------------------------


def _tile_x(lon, z):
    return (lon + 180.0) / 360.0 * (1 << z)


def _tile_y(lat, z):
    r = math.radians(lat)
    return (1.0 - math.asinh(math.tan(r)) / math.pi) / 2.0 * (1 << z)


def _lon_of(x, z):
    return x / (1 << z) * 360.0 - 180.0


def _lat_of(y, z):
    return math.degrees(math.atan(math.sinh(math.pi * (1.0 - 2.0 * y / (1 << z)))))


def tile_cover_bounds(bounds, z=PATHS_MIN_TILE_ZOOM):
    """`bounds` (w, s, e, n) grown outward to whole tiles at zoom `z`.

    The Protomaps extract holds whole tiles, so its edge tiles reach
    past the requested bbox, and stripping removes Protomaps' paths
    from all of them. Paths generated for the bbox alone would stop at
    a straight line inside those tiles, in view at low zoom near the
    pan limit. Whole tiles at the lowest zoom that carries paths cover
    every higher zoom's edge tiles too.
    """
    w, s, e, n = bounds
    x0, x1 = math.floor(_tile_x(w, z)), math.floor(_tile_x(e, z)) + 1
    y0, y1 = math.floor(_tile_y(n, z)), math.floor(_tile_y(s, z)) + 1
    return (_lon_of(x0, z), _lat_of(y1, z), _lon_of(x1, z), _lat_of(y0, z))


# ---------------------------------------------------------------------------
# Sources
# ---------------------------------------------------------------------------


def is_generated_class(tags):
    """True for a way this module generates: paths, piers, service roads, minor streets."""
    highway = tags.get("highway")
    return (
        highway in PATH_MIN_ZOOM
        or highway == "service"
        or highway in STREET_HIGHWAYS
        or tags.get("man_made") == "pier"
    )


def overpass_query(bounds):
    w, s, e, n = bounds
    highways = "|".join(sorted(PATH_MIN_ZOOM) + ["service"] + sorted(STREET_HIGHWAYS))
    area = f"({s:.6f},{w:.6f},{n:.6f},{e:.6f})"
    return (
        "[out:json][timeout:180];"
        f'(way["highway"~"^({highways})$"]{area};'
        f'way["man_made"="pier"]{area};);'
        "out tags geom;"
    )


def overpass_cache_path(bounds, cache_dir):
    """Where overpass.query caches this area's response (same keying)."""
    return overpass.cache_path(overpass_query(bounds), cache_dir)


def fetch_ways(bounds, cache_dir, refresh=False):
    """Every generated-class way in `bounds`: {id: (tags, [(lon, lat), ...])}."""
    data = overpass.query(
        overpass_query(bounds), cache_dir=cache_dir, label="basemap paths", refresh=refresh
    )
    ways = {}
    for el in data.get("elements", []):
        geom = el.get("geometry") or []
        if el.get("type") == "way" and len(geom) >= 2:
            ways[el["id"]] = (el.get("tags", {}), [(p["lon"], p["lat"]) for p in geom])
    return ways


def local_file_ways(nodes, ways, exclude_ids=frozenset()):
    """Generated-class ways of a parsed local .osm file, same shape as fetch_ways.

    ``exclude_ids`` are event ways: a zone or line may carry highway= so it
    shows in JOSM, and is no path on the ground.
    """
    out = {}
    for way_id, way in ways.items():
        if way_id in exclude_ids or not is_generated_class(way["tags"]):
            continue
        coords = [nodes[ref][:2] for ref in way["nd_refs"] if ref in nodes]
        if len(coords) >= 2:
            out[way_id] = (way["tags"], coords)
    return out


def merge_sources(fetched, local):
    """The local file wins per way.

    A map built from a local .osm save draws its routes from that file,
    which can hold trails moved, split or added since the last upload.
    Taking each way the file contains from the file makes the basemap
    agree with the routes by construction along the trail corridors;
    every other way keeps live OSM's coverage, which a save (a patchwork
    of download rectangles, 21 percent of the area on MFO) does not
    have. JOSM downloads ways whole, so there is no seam to stitch.
    """
    merged = dict(fetched)
    merged.update(local)
    return merged


# ---------------------------------------------------------------------------
# Schema
# ---------------------------------------------------------------------------


def to_props(tags):
    """OSM tags to the Protomaps `roads` properties the style reads."""
    highway = tags.get("highway")
    if highway == "service" or highway in STREET_HIGHWAYS:
        props = {
            "kind": "minor_road",
            "kind_detail": highway,
            "sort_rank": MINOR_ROAD_SORT_RANK,
        }
        min_zoom = SERVICE_MIN_ZOOM if highway == "service" else STREET_MIN_ZOOM
    else:
        if highway in PATH_MIN_ZOOM:
            detail, min_zoom = highway, PATH_MIN_ZOOM[highway]
            if highway == "footway" and tags.get("footway") in FOOTWAY_DETAIL_MIN_ZOOM:
                detail = tags["footway"]
                min_zoom = FOOTWAY_DETAIL_MIN_ZOOM[detail]
        else:
            detail, min_zoom = "pier", PIER_MIN_ZOOM
        props = {"kind": "path", "kind_detail": detail}
    if tags.get("access") in ("private", "no"):
        props["access"] = tags["access"]
        min_zoom = max(min_zoom, RESTRICTED_MIN_ZOOM)
    props["min_zoom"] = min_zoom
    for key in ("name", "ref"):
        if tags.get(key):
            props[key] = tags[key]
    if tags.get("oneway") == "yes":
        props["oneway"] = "yes"
    if tags.get("bridge") not in (None, "no"):
        props["is_bridge"] = True
    if tags.get("tunnel") not in (None, "no"):
        props["is_tunnel"] = True
    return props


# ---------------------------------------------------------------------------
# Geometry
# ---------------------------------------------------------------------------


def _lines(geom):
    if geom is None or geom.is_empty:
        return []
    if isinstance(geom, LineString):
        return [geom]
    if isinstance(geom, MultiLineString):
        return list(geom.geoms)
    return [g for g in getattr(geom, "geoms", []) if isinstance(g, LineString)]


class _Plane:
    """Lon/lat to local meters and back; ample for a map-sized area."""

    def __init__(self, lat0):
        self.kx = M_PER_DEG_LNG_EQUATOR * math.cos(math.radians(lat0))
        self.ky = M_PER_DEG_LAT

    def to_m(self, coords):
        # Indexed, not unpacked: a position may carry elevation.
        return [(p[0] * self.kx, p[1] * self.ky) for p in coords]

    def to_deg(self, coords):
        return [(x / self.kx, y / self.ky) for x, y in coords]


def _flat_ended(part, terminals):
    """`part` (meters) buffered by the tolerance, flat at the route's own ends.

    A buffer's round cap reaches the tolerance PAST the end of the line.
    Where a route stops partway along a longer way, or is clipped at the
    map's edge, that hid the first 2 m of the path beyond it: at z18 a
    9 px hole between the lane and the white line carrying on. Only an
    end no other part of the same bucket shares is cut flat; a joint
    between two parts keeps its round caps, which is what closes the
    wedge on the outside of a bend there.
    """
    poly = LineString(part).buffer(DRAWN_TOLERANCE_M)
    reach = DRAWN_TOLERANCE_M * 1.01
    for end, before in ((part[0], part[1]), (part[-1], part[-2])):
        if _end_key(end) not in terminals:
            continue
        dx, dy = end[0] - before[0], end[1] - before[1]
        norm = math.hypot(dx, dy)
        if not norm:
            continue
        dx, dy = dx / norm * reach, dy / norm * reach
        beyond = Polygon([
            (end[0] - dy, end[1] + dx), (end[0] - dy + dx, end[1] + dx + dy),
            (end[0] + dy + dx, end[1] - dx + dy), (end[0] + dy, end[1] - dx),
        ])
        poly = poly.difference(beyond.intersection(Point(end).buffer(reach)))
    return poly


def _end_key(point):
    return (round(point[0], 2), round(point[1], 2))


def drawn_covers(trails_geojson, plane):
    """Per bucket flag, the area within DRAWN_TOLERANCE_M of what it draws.

    Returns {flag: (STRtree, [buffered polygons])}, only for buckets
    that draw anything.
    """
    routes = (trails_geojson.get("metadata") or {}).get("routes") or {}
    by_flag = {flag: [] for _, flag in BUCKET_FLAGS}
    for feature in trails_geojson.get("features", []):
        info = routes.get(str(feature["properties"].get("route_id")), {})
        geom = feature.get("geometry") or {}
        parts = geom.get("coordinates") or []
        if geom.get("type") == "LineString":
            parts = [parts]
        elif geom.get("type") != "MultiLineString":
            continue
        for bucket, flag in BUCKET_FLAGS:
            if not info.get(bucket):
                continue
            for part in parts:
                if len(part) >= 2:
                    by_flag[flag].append(plane.to_m(part))
    covers = {}
    for flag, parts in by_flag.items():
        if not parts:
            continue
        ends = Counter(_end_key(p) for part in parts for p in (part[0], part[-1]))
        terminals = {key for key, n in ends.items() if n == 1}
        polys = [_flat_ended(part, terminals) for part in parts]
        covers[flag] = (STRtree(polys), polys)
    return covers


def split_by_drawn(line, covers):
    """Cut `line` (meters) where routes draw it: [(LineString, flags), ...].

    `flags` is the sorted tuple of bucket flags drawing that piece, empty
    for the part no route draws.
    """
    pieces = [(line, ())]
    # The whole way, not the piece: a leftover of an earlier bucket's
    # cut is short without being a short way.
    floor = min(DRAWN_MIN_LENGTH_M, line.length - DRAWN_WHOLE_SLACK_M)
    for flag, (tree, polys) in covers.items():
        nxt = []
        for piece, flags in pieces:
            near = [polys[i] for i in tree.query(piece)]
            if not near:
                nxt.append((piece, flags))
                continue
            cover = unary_union(near)
            inside = [g for g in _lines(piece.intersection(cover)) if g.length >= floor]
            if not inside:
                nxt.append((piece, flags))
                continue
            drawn = unary_union(inside)
            nxt += [(g, tuple(sorted(flags + (flag,)))) for g in inside]
            # buffer(0.01): the difference of a line with a piece of
            # itself leaves zero-length slivers at the cut points
            nxt += [
                (g, flags) for g in _lines(piece.difference(drawn.buffer(0.01))) if g.length > 0.05
            ]
        pieces = nxt
    return pieces


def build_features(ways, trails_geojson, bounds, minzoom, maxzoom, merge=True):
    """GeoJSON features for tippecanoe, plus counters for the build log.

    `bounds` is the extract's requested bbox. Features are emitted one
    tile zoom at a time, each zoom clipped to the whole tiles that bbox
    touches at that zoom, which is exactly the extract's tile set. A
    path left running past it would make tippecanoe write a tile the
    extract does not have, holding paths and nothing else, and MapLibre
    would show that in place of the overscaled parent tile: white lines
    on bare background along the map's edge.
    """
    w, s, e, n = bounds
    plane = _Plane((s + n) / 2.0)
    covers = drawn_covers(trails_geojson, plane)
    first_zoom = max(minzoom, PATHS_MIN_TILE_ZOOM)

    def frame_at(z):
        fw, fs, fe, fn = tile_cover_bounds(bounds, z)
        return box(fw * plane.kx, fs * plane.ky, fe * plane.kx, fn * plane.ky)

    outer = frame_at(first_zoom)
    stats = {"ways": len(ways), "drawn_m": 0.0, "pieces": 0, "lines": 0}
    pieces = []  # (props, LineString in meters)
    for way_id in sorted(ways):
        tags, coords = ways[way_id]
        way_props = to_props(tags)
        for part in _lines(LineString(plane.to_m(coords)).intersection(outer)):
            for piece, flags in split_by_drawn(part, covers) if covers else [(part, ())]:
                props = dict(way_props)
                for flag in flags:
                    props[flag] = 1
                if flags:
                    stats["drawn_m"] += piece.length
                pieces.append((props, piece))

    features = []
    for z in range(first_zoom, maxzoom + 1):
        frame = frame_at(z)
        groups = {}
        for props, piece in pieces:
            # maxzoom tiles also serve every zoom above them
            if props["min_zoom"] - 1 > z and z < maxzoom:
                continue
            shown = props
            if z < NAME_TILE_ZOOM:
                shown = {k: v for k, v in props.items() if k not in ("name", "ref")}
            for g in _lines(piece.intersection(frame)):
                groups.setdefault(json.dumps(shown, sort_keys=True), []).append(g)
        for key in sorted(groups):
            lines = groups[key]
            # Exclusion has already happened, so merging cannot hide it;
            # line labels need the run, not the fragments.
            merged = _lines(linemerge(lines)) if merge and len(lines) > 1 else lines
            # One multi-line feature per attribute group, which is how
            # Protomaps packs its own roads: a tile then carries the
            # group's tags once, not once per trail. A feature per line
            # made River Bends' basemap 9.3 percent larger than the
            # plain extract; this makes it 1.9. No feature id either:
            # nothing reads one, and it is bytes per feature per tile.
            features.append(
                {
                    "type": "Feature",
                    "properties": json.loads(key),
                    "tippecanoe": {"layer": "roads", "minzoom": z, "maxzoom": z},
                    "geometry": {
                        "type": "MultiLineString",
                        "coordinates": [
                            [[round(x, 7), round(y, 7)] for x, y in plane.to_deg(g.coords)]
                            for g in merged
                        ],
                    },
                }
            )
            stats["lines"] += len(merged)
    stats["pieces"] = len(features)
    return features, stats


# ---------------------------------------------------------------------------
# Tiles
# ---------------------------------------------------------------------------


def _run(cmd, cwd):
    # TMPDIR too: tippecanoe and tile-join keep their own scratch files
    # wherever it points, and that must be the work directory's disk,
    # not /tmp (see tile_and_join).
    # The timeout is generous (a large map tiles in well under a minute);
    # it only turns a hung tool into a soft basemap failure.
    name = os.path.basename(cmd[0])
    try:
        proc = subprocess.run(
            cmd,
            cwd=cwd,
            capture_output=True,
            text=True,
            env={**os.environ, "TMPDIR": cwd},
            timeout=TOOL_TIMEOUT_S,
        )
    except subprocess.TimeoutExpired:
        raise BasemapPathsError(f"{name} timed out after {TOOL_TIMEOUT_S} s") from None
    except OSError as e:
        raise BasemapPathsError(f"{name} could not run: {e}") from None
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip().splitlines()[-5:]
        raise BasemapPathsError(f"{name} failed: " + " | ".join(tail))


def archive_ok(path):
    """True when `pmtiles verify` accepts the archive at `path`.

    tile-join exits 0 after running out of disk, leaving a complete
    header over a body that stops short (drvg and riverbends,
    2026-09-21, 1.0 of 7.2 MB and 3.3 of 4.7 MB). Nothing downstream
    notices until a tile past the cut is read, which for a rider is a
    basemap that goes blank partway across the map. The check reads the
    directories, not the tiles: 14 ms on a 20 MB archive.
    """
    cli = find_pmtiles_cli()
    if not cli or not os.path.exists(path):
        return False
    try:
        proc = subprocess.run([cli, "verify", path], capture_output=True, timeout=TOOL_TIMEOUT_S)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return proc.returncode == 0


def tile_and_join(
    features, extract_path, output_path, bounds, minzoom, maxzoom, work_root=None, water_joins=None
):
    """Fold `features` into a copy of the Protomaps extract at `output_path`.

    `water_joins`, when given, is called with the path of the extract's
    working copy and returns the shoreline and river funnel features to
    fold into the `water` layer (basemap_water_joins.generate). Each
    carries the tile zooms it belongs to.

    Runs in a temp directory with bare file names, because tippecanoe
    and tile-join write their command lines into the archive metadata
    and would otherwise publish this machine's paths in every map.

    `work_root` is where that directory is made, and build.py points it
    into the cache dir. The system temp dir is the wrong place: on many
    Linux boxes /tmp is a RAM disk of a few GB shared with everything
    else, and this step writes several copies of a basemap there.
    """
    tippecanoe, tile_join, pmtiles = require_tools()
    paths_min = max(minzoom, PATHS_MIN_TILE_ZOOM)
    if work_root:
        os.makedirs(work_root, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="basemap-paths-", dir=work_root) as tmp:
        with open(os.path.join(tmp, "paths.geojson"), "w", encoding="utf-8") as f:
            json.dump({"type": "FeatureCollection", "features": features}, f)
        shutil.copy2(extract_path, os.path.join(tmp, "protomaps.pmtiles"))
        # The feature and size limits drop and thin features to meet a
        # tile budget, which is wrong for a layer this small.
        _run(
            [
                tippecanoe,
                "-q",
                "-f",
                "-o",
                "paths.pmtiles",
                f"-Z{paths_min}",
                f"-z{maxzoom}",
                "-l",
                "roads",
                "--no-feature-limit",
                "--no-tile-size-limit",
                "paths.geojson",
            ],
            tmp,
        )
        # tippecanoe also writes the neighbors of every edge tile, for
        # the sliver of path inside their margin. Those tiles are not in
        # the Protomaps extract, and a tile holding paths and nothing
        # else is what MapLibre would then show out there in place of
        # the overscaled parent. The same `pmtiles extract --bbox` that
        # cut the Protomaps extract cuts this one to the same tile set.
        _run(
            [
                pmtiles,
                "extract",
                "paths.pmtiles",
                "paths-cut.pmtiles",
                "--bbox=" + ",".join(f"{v}" for v in bounds),
                f"--minzoom={paths_min}",
                f"--maxzoom={maxzoom}",
            ],
            tmp,
        )
        # The shoreline and river funnels, tiled and cut the same way,
        # into `water`.
        joined_inputs = ["stripped.pmtiles", "paths-cut.pmtiles"]
        joins = water_joins(os.path.join(tmp, "protomaps.pmtiles")) if water_joins else []
        joins_min = minzoom
        if joins:
            with open(os.path.join(tmp, "joins.geojson"), "w", encoding="utf-8") as f:
                json.dump({"type": "FeatureCollection", "features": joins}, f)
            # Tiny-polygon reduction turns a funnel too small for its
            # zoom into a square placeholder, which here would be a
            # blue pixel block beside the river. And nothing is
            # simplified: the shoreline must land on the tile
            # coordinates of the water areas it outlines, which
            # Protomaps has already simplified for each zoom.
            _run(
                [
                    tippecanoe,
                    "-q",
                    "-f",
                    "-o",
                    "joins.pmtiles",
                    f"-Z{joins_min}",
                    f"-z{maxzoom}",
                    "-l",
                    "water",
                    "--no-feature-limit",
                    "--no-tile-size-limit",
                    "--no-tiny-polygon-reduction",
                    "--no-line-simplification",
                    "joins.geojson",
                ],
                tmp,
            )
            _run(
                [
                    pmtiles,
                    "extract",
                    "joins.pmtiles",
                    "joins-cut.pmtiles",
                    "--bbox=" + ",".join(f"{v}" for v in bounds),
                    f"--minzoom={joins_min}",
                    f"--maxzoom={maxzoom}",
                ],
                tmp,
            )
            joined_inputs.append("joins-cut.pmtiles")
        # Two steps: -j applies to every input, so stripping in the same
        # call as the join would strip the generated paths too.
        _run(
            [
                tile_join,
                "-q",
                "-f",
                "-pk",
                "-j",
                STRIP_GENERATED_FILTER,
                "-o",
                "stripped.pmtiles",
                "protomaps.pmtiles",
            ],
            tmp,
        )
        _run(
            [
                tile_join,
                "-q",
                "-f",
                "-pk",
                "-n",
                "Protomaps Basemap with generated paths",
                "-N",
                "Protomaps basemap layers; path, service road and minor street "
                "features generated from OpenStreetMap",
                "-o",
                "joined.pmtiles",
                *joined_inputs,
            ],
            tmp,
        )
        staged = output_path + ".tmp"
        shutil.copy2(os.path.join(tmp, "joined.pmtiles"), staged)
        # Verified where it will be served from, after the last copy,
        # and only then moved into place.
        if not archive_ok(staged):
            os.remove(staged)
            raise BasemapPathsError(
                "the generated basemap failed `pmtiles verify` (a truncated write, "
                f"usually a full disk under {work_root or tempfile.gettempdir()}); "
                "nothing was replaced. Free some space and build again."
            )
        os.replace(staged, output_path)


# ---------------------------------------------------------------------------
# Entry point for build.py
# ---------------------------------------------------------------------------


def trails_digest(trails_geojson):
    """What the flags depend on: each route's line and its buckets.

    Not the file on disk, which also carries build dates and stats that
    change without moving a trail.
    """
    routes = (trails_geojson.get("metadata") or {}).get("routes") or {}
    h = hashlib.sha256()
    for rid in sorted(routes, key=str):
        h.update(json.dumps([rid, [bool(routes[rid].get(b)) for b, _ in BUCKET_FLAGS]]).encode())
    for feature in trails_geojson.get("features", []):
        h.update(
            json.dumps([feature["properties"].get("route_id"), feature.get("geometry")]).encode()
        )
    return h.hexdigest()[:16]


def input_signature(bbox_signature, trails_geojson, ways_cache_path, osm_file_path=None,
                    exclude_way_ids=frozenset()):
    """What the generated basemap depends on, as one string.

    The Overpass snapshot and the local file are identified by size and
    mtime rather than content: they are large, and both only change
    when something rewrites them.

    ``exclude_way_ids`` is named only when there are any, so a map with
    no event relation keeps the signature it has. With it, adding or
    dropping ``event_mode.relation`` over an untouched .osm file
    regenerates the paths.
    """
    parts = [f"paths-v{SCHEMA_VERSION}", str(bbox_signature), trails_digest(trails_geojson)]
    for path in (ways_cache_path, osm_file_path):
        if path and os.path.exists(path):
            st = os.stat(path)
            parts.append(f"{os.path.basename(path)}:{st.st_size}:{int(st.st_mtime)}")
    if exclude_way_ids:
        digest = hashlib.sha256(json.dumps(sorted(exclude_way_ids)).encode()).hexdigest()[:16]
        parts.append(f"without:{digest}")
    return "|".join(parts)


def generate(
    trails_geojson,
    extract_path,
    output_path,
    cache_dir,
    bounds,
    minzoom,
    maxzoom,
    refresh=False,
    osm_file_path=None,
    exclude_way_ids=frozenset(),
):
    """Write the basemap with generated paths, service roads and streets to `output_path`."""
    require_tools()
    cover = tile_cover_bounds(bounds)
    ways = fetch_ways(cover, cache_dir, refresh=refresh)
    fetched = len(ways)
    local = 0
    if osm_file_path:
        nodes, file_ways, _ = osm_parser.parse_osm_file(osm_file_path)
        from_file = local_file_ways(nodes, file_ways, exclude_ids=exclude_way_ids)
        local = len(from_file)
        ways = merge_sources(ways, from_file)
        # An event member that is also a way in OSM comes back from the
        # fetch under the same id, and the merge would keep that copy.
        for way_id in exclude_way_ids:
            ways.pop(way_id, None)
    features, stats = build_features(ways, trails_geojson, bounds, minzoom, maxzoom)
    funnels = 0

    def water_joins(extract):
        nonlocal funnels
        try:
            joins, funnels = basemap_water_joins.generate(extract, minzoom, maxzoom)
        except basemap_water_joins.WaterJoinsError as e:
            raise BasemapPathsError(str(e)) from None
        return joins

    tile_and_join(
        features,
        extract_path,
        output_path,
        bounds,
        minzoom,
        maxzoom,
        work_root=os.path.join(cache_dir, "basemap", "work"),
        water_joins=water_joins,
    )
    stats["river_funnels"] = funnels
    source = f"{fetched} ways from Overpass" + (
        f", {local} from {os.path.basename(osm_file_path)}" if local else ""
    )
    console.detail(
        f"Basemap paths, service roads and streets: {source}; {stats['lines']} lines in "
        f"{stats['pieces']} features, "
        f"{stats['drawn_m'] / 1000:.1f} km flagged as drawn by this map"
    )
    if funnels:
        console.detail(f"Basemap water: {funnels} river funnels where a river line meets an area")
    return stats
