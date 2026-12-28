#!/usr/bin/env python3
"""Fetch trail data from OpenStreetMap via Overpass API.

Queries the Overpass API for the configured relations (any mix of leaf
routes and super-relations), fetches all member ways with geometry,
merges consecutive ways that share the same set of relations, and
outputs a GeoJSON file.

Internal build sub-stage: build.py imports and calls fetch_trails()
directly; the ``__main__`` CLI exists only for standalone debugging and
ad-hoc data refreshes.
"""

import json
import math
import os
import sys
from collections import Counter, defaultdict
from datetime import UTC, datetime

import cli
import console
from compute_route_stats import repeat_meters

# Shared narrow-resolution loader (handles ``osm_file:`` only - the
# full path-resolution path lives in build.py for the standard
# pipeline).
from config_io import load_config_for_fetch
from enrichment import resolve_color_modes
from event_relation import resolve_into_config, reverse_ride_warnings
from geodesy import COORD_PRECISION
from osm_parser import (
    extract_relations,
    extract_ways,
    parse_osm_file,
    relation_info,
    resolve_relations,
)
from overpass import describe_outcomes, drain_outcomes
from overpass import query as overpass_query
from route_walk import WalkError, ambiguous_start
from route_walk import rides as rides_by_way
from route_walk import walk as walk_members
from validate_config import DIFFICULTY_OSM_KEYS, RATING_RANGES


def _expand_through_supers(relation_ids, expansions):
    """Replace any super-relation IDs in `relation_ids` with their
    children, leaving leaf IDs alone. Returns a set."""
    out = set()
    for rid in relation_ids:
        if rid in expansions:
            out.update(expansions[rid])
        else:
            out.add(rid)
    return out


def _parse_relations(data):
    """Parse relation elements from an Overpass response into a dict.

    Entries are the shared info dict (osm_parser.relation_info
    - same shape as the local-.osm path) plus `members`, preserved so
    super-relation expansion can identify type=relation member
    references. Members are present only when the query ends in
    `out body;` (or equivalent).
    """
    relations = {}
    for element in data.get("elements", []):
        if element["type"] == "relation":
            info = relation_info(element["id"], element.get("tags", {}))
            info["members"] = element.get("members", [])
            relations[element["id"]] = info
    return relations


def fetch_all_relations(relation_ids, clipped_ids=None, cache_dir=None, refresh=False):
    """Fetch relation metadata for every entry in `relation_ids` and
    `clipped_ids` in a single Overpass query.

    Each input ID may be a leaf route or a super-relation, expanded one
    level deep (see osm_parser.resolve_relations): the parent is
    dropped and its children take its slot.

    Returns (members, clipped, expansions, osm_base):
        members:    {rel_id: info} for every leaf route resolved from
                    `relation_ids` (and the children of any super-
                    relations therein).
        clipped:    {rel_id: info} same shape, but resolved from
                    `clipped_ids` (these get clipped to the core trail
                    bbox downstream).
        expansions: {parent_id: [child_id, ...]} for any input IDs
                    (from either list) that expanded as super-relations.
                    Empty when every input was a leaf. Used by the
                    caller to propagate per-list semantics (winter /
                    summer / emergency tagging) from parent slot to
                    children.
        osm_base:   the response's osm3s.timestamp_osm_base ("...Z" UTC
                    string), "" when absent. Unlike a file mtime, it is
                    durable across rebuilds because it lives inside the
                    cached response body.
    """
    relation_ids = list(relation_ids or [])
    clipped_ids = list(clipped_ids or [])
    all_input_ids = relation_ids + clipped_ids

    if not all_input_ids:
        return {}, {}, {}, ""

    # Build a single Overpass query covering every input ID. Each entry
    # gets `(relation(R);rel(r);)` so super-relations expand to their
    # children inline. Wrapping each in `()` makes them independent
    # union members of the outer `({...})`.
    union = ";".join(f"(relation({rid});rel(r);)" for rid in all_input_ids) + ";"

    # `out body;` rather than `out tags;`, because super-relation
    # detection below needs the type=relation members.
    query = f"""
[out:json][timeout:120];
({union});
out body;
"""
    data = overpass_query(query, cache_dir, label="relations", require_elements=True, refresh=refresh)
    osm_base = data.get("osm3s", {}).get("timestamp_osm_base") or ""
    all_rels = _parse_relations(data)

    # Warn per missing input ID, or a relation deleted upstream (or a
    # typo'd ID) would vanish silently. osm_parser.py does the same for
    # local files; keep the two in lockstep.
    for rid in all_input_ids:
        if rid not in all_rels:
            console.warn(
                f"Relation {rid} not returned by Overpass - deleted "
                f"upstream, or a typo in the config? Its route will be "
                f"missing from the map."
            )

    # Shared with the local-.osm path. It keeps all_rels' (response)
    # order, which orders the ways query's ids and so its cache key.
    members, clipped, expansions = resolve_relations(relation_ids, clipped_ids, all_rels)
    return members, clipped, expansions, osm_base


def fetch_all_ways_bulk(relation_ids, cache_dir=None, refresh=False):
    """Fetch ways for all relations in a single Overpass query using foreach.

    Uses Overpass's foreach to iterate over relations server-side, emitting
    a sentinel relation element before each group of ways so we can split
    the flat response back into per-relation buckets.

    Returns (all_ways, osm_base):
        all_ways: dict of {relation_id: {way_id: way_dict, ...}, ...}
        osm_base: the response's osm3s.timestamp_osm_base ("...Z" UTC
                  string), "" when absent - see fetch_all_relations.
    """
    if not relation_ids:
        return {}, ""

    id_union = ";".join(f"relation({rid})" for rid in relation_ids)
    query = f"""
[out:json][timeout:300];
({id_union};);
foreach -> .rel(
  .rel out ids;
  way(r.rel);
  out geom;
);
"""
    data = overpass_query(query, cache_dir, label="ways", require_elements=True, refresh=refresh)
    osm_base = data.get("osm3s", {}).get("timestamp_osm_base") or ""

    # Parse the flat element list.  The foreach emits a relation element
    # (with just an id) followed by its member ways, then the next relation, etc.
    all_ways = {rid: {} for rid in relation_ids}
    current_rel_id = None

    for element in data.get("elements", []):
        if element["type"] == "relation":
            current_rel_id = element["id"]
            continue

        if element["type"] == "way" and "geometry" in element and current_rel_id is not None:
            coords = [[node["lon"], node["lat"]] for node in element["geometry"]]
            if len(coords) >= 2:
                way = {
                    "id": element["id"],
                    "coords": coords,
                    "tags": element.get("tags", {}),
                }
                if current_rel_id in all_ways:
                    all_ways[current_rel_id][element["id"]] = way

    return all_ways, osm_base


def build_way_to_relations_map(all_ways):
    """Build a mapping of way_id -> set of relation_ids that use it."""
    way_relations = defaultdict(set)
    for rel_id, ways in all_ways.items():
        for way_id in ways:
            way_relations[way_id].add(rel_id)
    return way_relations


def _resolve_oneway(tags):
    """Return the effective oneway value for direction-arrow purposes.

    OSM uses two relevant tags:
      * ``oneway``         - generic restriction, traditionally for vehicles
      * ``oneway:bicycle`` - bicycle-specific override

    For an MTB map, ``oneway:bicycle`` is the more authoritative signal:
    it lets curators mark MTB-only direction without affecting hikers
    (e.g., a flow trail that's hiked uphill but ridden downhill), or
    suppress a generic ``oneway`` that doesn't apply to bikes.

    Resolution: ``oneway:bicycle`` wins when set (any non-empty value,
    including ``"no"``); otherwise fall back to ``oneway``. Both tags
    share the same value vocabulary: ``""``, ``"yes"``, ``"no"``,
    ``"-1"``, ``"reversible"``. Returns ``""`` when neither is set.
    """
    bike = tags.get("oneway:bicycle", "")
    return bike if bike else tags.get("oneway", "")


def _is_freeride(tags):
    """Whether a way's ``mtb:type`` list names ``freeride``.

    ``mtb:type`` is a semicolon list in practice (``allmountain;freeride``),
    so this tests membership, not equality. ``downhill`` is deliberately not
    counted: the NSAA sign set ties the orange oval to freeride trails and
    shows DH trails both with and without it.
    """
    values = tags.get("mtb:type", "").split(";")
    return "freeride" in (v.strip().lower() for v in values)


# Access values that let a mode onto the way for the bike-only test.
_ALLOWS = {"yes", "designated", "permissive"}


def _is_bike_only(tags):
    """Whether a way is open to bikes and closed to walkers and horses.

    ITRS marks bike-only trails with a yellow background behind the symbol,
    so an ITRS map paints the plate yellow for these ways. The test is
    deliberately narrow: bicycle allowed (yes, designated, or permissive),
    ``foot=no`` tagged explicitly, and horse not allowed by the same set (an
    absent horse tag counts as not allowed, which is how Copper Harbor tags
    its bike-only trails). A way with no access tags stays white, the safe
    failure.
    """
    return (tags.get("bicycle", "").strip().lower() in _ALLOWS
            and tags.get("foot", "").strip().lower() == "no"
            and tags.get("horse", "").strip().lower() not in _ALLOWS)


def _extend_rides(run_rides, way_rides, turn, at_end):
    """The run's rides once a way is glued on, or None if a pass breaks there.

    ``run_rides`` is ``{relation_id: [[first, last, direction], ...]}`` against
    the run's coordinates; ``way_rides`` is ``{relation_id: [(position,
    direction), ...]}`` against the way's own. ``turn`` is -1 when the way is
    glued on reversed. ``at_end`` says which end of the run it joins.
    """
    extended = {}
    for rel_id, run_passes in run_rides.items():
        way_passes = way_rides[rel_id]
        if len(way_passes) != len(run_passes):
            return None
        extended[rel_id] = []
        for (first, last, direction), (position, way_direction) in zip(
                run_passes, way_passes, strict=True):
            # A pass along the coords reaches the run's end last, and one
            # against them reaches it first.
            follows = (direction == 1) == at_end
            if (way_direction * turn != direction
                    or position != (last + 1 if follows else first - 1)):
                return None
            extended[rel_id].append([min(first, position), max(last, position), direction])
    return extended


def merge_consecutive_ways(ways_dict, way_relation_ids, itrs=False, rides=None):
    """Merge consecutive ways that share relations, name, difficulty, oneway, freeride.

    Given a dict of ways belonging to one relation and a mapping of
    ``{way_id: set(relation_ids)}``, merge consecutive ways where the
    relation membership, way name, IMBA difficulty AND resolved oneway
    value are identical.

    Returns a list of merged segments, each being a dict with:
    - coords: merged coordinate list
    - shared_routes: sorted list of route (relation) IDs sharing this segment
    - trail_name: name of the trail segment (from the way's name tag)
    - imba_difficulty: IMBA difficulty rating (0-5) or empty string
    - itrs_difficulty: ITRS technical rating as tagged, or empty string
    - bike_only: True when bikes are allowed and foot and horse are not

    The two ITRS properties are read, and join the signature, only when
    ``itrs`` is set (the map's difficulty_scale is itrs). An IMBA map never
    displays them, so letting them split its features would move arrows and
    labels on maps that must not change; there they are always "" / False.
    - freeride: True when the way's mtb:type list names freeride
    - oneway: the resolved oneway value (see _resolve_oneway)
    - way_ids: the source OSM way IDs fused into the segment

    ``rides`` is ``{relation_id: {way_id: [(position, direction), ...]}}`` for
    the map's directed relations (see route_walk.rides). Each relation in it
    must cover every way that ``way_relation_ids`` gives to that relation; a
    missing way raises KeyError. With it, ways fuse only where every directed
    parent rides them as consecutive members on every pass, and each segment
    also carries:
    - rides: ``{relation_id: [[first, last, direction], ...]}`` for its
      directed parents, with direction relative to the segment's coords
    """
    if not ways_dict:
        return []

    # Build adjacency: node -> list of (way_id, is_start)
    # A way's first node is its "start", last node is its "end"
    node_to_ways = defaultdict(list)
    way_endpoints = {}

    for way_id, way in ways_dict.items():
        coords = way["coords"]
        start_node = tuple(coords[0])
        end_node = tuple(coords[-1])
        way_endpoints[way_id] = (start_node, end_node)
        node_to_ways[start_node].append(way_id)
        node_to_ways[end_node].append(way_id)

    # Group ways by their relation-membership signature + way name + IMBA
    # difficulty + oneway tag. Including `oneway` in the signature ensures
    # one-way and two-way ways never merge together, and that ways with
    # opposing oneway values (yes / -1 / reversible / no) stay separate
    # features so each retains its own digitization order.
    way_signatures = {}
    for way_id, way in ways_dict.items():
        sig = tuple(sorted(way_relation_ids.get(way_id, set())))
        name = way.get("tags", {}).get("name", "")
        imba = way.get("tags", {}).get("mtb:scale:imba", "")
        # Resolve effective oneway state. Bicycle-specific tag takes
        # precedence so curators can mark MTB-only direction without
        # affecting hikers (or restrict bikes from a way that's
        # generically two-way). Both tags follow the same value
        # vocabulary: "" | "yes" | "no" | "-1" | "reversible".
        oneway = _resolve_oneway(way.get("tags", {}))
        # Freeride joins the signature so the oval glyph never spreads
        # from a freeride way onto a same-named, same-rated neighbor.
        freeride = _is_freeride(way.get("tags", {}))
        # On an ITRS map the technical rating joins the signature so a rating
        # change along a trail splits the feature the way an IMBA change does,
        # and bike-only joins too, so the yellow plate stops where walkers are
        # let back on. Exposure is deliberately absent: it rates single spots
        # (the nodes fetch_pois reads), and the way tag is only their max.
        tags = way.get("tags", {})
        itrs_difficulty = tags.get("mtb:scale:itrs:technical_difficulty", "") if itrs else ""
        bike_only = _is_bike_only(tags) if itrs else False
        way_signatures[way_id] = (
            sig, name, imba, oneway, freeride, itrs_difficulty, bike_only)

    # Merge consecutive ways with the same signature
    # (relations + name + difficulty + oneway + freeride + ITRS rating + bike-only)
    visited = set()
    merged_segments = []
    if rides:
        way_rides = {
            wid: {rel_id: rides[rel_id][wid]
                  for rel_id in way_relation_ids.get(wid, ()) if rel_id in rides}
            for wid in ways_dict
        }

    # Chains start from the lowest way id and take the lowest-id candidate at
    # each step, so the fusion depends only on the ways and their signatures,
    # never on a relation's member order. Two relations that share a trail
    # must fuse it identically, or the runtime (which keys a run by its way
    # ids and end points) counts the trail's ground once per distinct fusion.
    # Way ids are unique ints, so the order is total.
    # Rides keep to that rule: every directed parent is asked, not only the
    # relation being merged, so an undirected route sharing the ways is cut
    # at the same nodes.
    for start_way_id in sorted(ways_dict):
        if start_way_id in visited:
            continue
        visited.add(start_way_id)

        full_sig = way_signatures[start_way_id]
        (sig, name, imba, oneway, freeride,
         itrs_difficulty, bike_only) = full_sig
        # `reversible` ways have a direction-of-travel (just one that flips by
        # schedule), so they must not be glued to a neighbor in reversed
        # orientation any more than `yes`/`-1` ways can.
        is_oneway = oneway in ("yes", "-1", "reversible")
        coords = list(ways_dict[start_way_id]["coords"])
        # Track every source way fused into this segment so the
        # unscheduled oneway=reversible check in template_inject can point
        # users at specific OSM ways on a rebuild from the cached base.
        member_way_ids = [start_way_id]
        if rides:
            run_rides = {
                rel_id: [[position, position, direction] for position, direction in passes]
                for rel_id, passes in way_rides[start_way_id].items()
            }

        # Extend forward from the end of the current chain
        while True:
            end_node = tuple(coords[-1])
            candidates = [
                wid
                for wid in node_to_ways[end_node]
                if wid not in visited and way_signatures.get(wid) == full_sig
            ]
            if rides:
                # Before the lowest id is taken: where a course crosses
                # itself, the way it rides next need not be the lowest.
                extended = {
                    wid: _extend_rides(
                        run_rides, way_rides[wid],
                        1 if tuple(ways_dict[wid]["coords"][0]) == end_node else -1,
                        at_end=True)
                    for wid in candidates
                }
                candidates = [wid for wid in candidates if extended[wid] is not None]
            if not candidates:
                break
            next_way_id = min(candidates)
            next_coords = ways_dict[next_way_id]["coords"]
            # Check orientation: if the next way starts at our end, append as-is
            if tuple(next_coords[0]) == end_node:
                visited.add(next_way_id)
                coords.extend(next_coords[1:])  # skip duplicate junction node
                member_way_ids.append(next_way_id)
            elif tuple(next_coords[-1]) == end_node:
                # Need to reverse the next way to glue on; for one-way ways
                # this would invert their tagged direction, so leave them
                # as a separate feature instead.
                if is_oneway:
                    break
                visited.add(next_way_id)
                coords.extend(list(reversed(next_coords))[1:])
                member_way_ids.append(next_way_id)
            else:
                break
            if rides:
                run_rides = extended[next_way_id]

        # Extend backward from the start of the current chain
        while True:
            start_node = tuple(coords[0])
            candidates = [
                wid
                for wid in node_to_ways[start_node]
                if wid not in visited and way_signatures.get(wid) == full_sig
            ]
            if rides:
                # Before the lowest id is taken: where a course crosses
                # itself, the way it rides next need not be the lowest.
                extended = {
                    wid: _extend_rides(
                        run_rides, way_rides[wid],
                        1 if tuple(ways_dict[wid]["coords"][-1]) == start_node else -1,
                        at_end=False)
                    for wid in candidates
                }
                candidates = [wid for wid in candidates if extended[wid] is not None]
            if not candidates:
                break
            prev_way_id = min(candidates)
            prev_coords = ways_dict[prev_way_id]["coords"]
            # Check orientation: if the previous way ends at our start, prepend
            if tuple(prev_coords[-1]) == start_node:
                visited.add(prev_way_id)
                coords = prev_coords[:-1] + coords
                member_way_ids.insert(0, prev_way_id)
            elif tuple(prev_coords[0]) == start_node:
                # Reversal would invert direction - keep one-way ways separate.
                if is_oneway:
                    break
                visited.add(prev_way_id)
                coords = list(reversed(prev_coords))[:-1] + coords
                member_way_ids.insert(0, prev_way_id)
            else:
                break
            if rides:
                run_rides = extended[prev_way_id]

        merged_segments.append(
            {
                "coords": coords,
                "shared_routes": sorted(sig),
                "trail_name": name,
                "imba_difficulty": imba,
                "freeride": freeride,
                "itrs_difficulty": itrs_difficulty,
                "bike_only": bike_only,
                "oneway": oneway,
                "way_ids": member_way_ids,
            }
        )
        if rides:
            merged_segments[-1]["rides"] = run_rides

    # Emit in the order the relation lists its ways (first member of each
    # segment), as before, so unaffected maps keep their feature order.
    position = {wid: i for i, wid in enumerate(ways_dict)}
    merged_segments.sort(key=lambda seg: min(position[w] for w in seg["way_ids"]))
    return merged_segments


def clip_line_to_bbox(coords, bbox):
    """Clip a LineString's coordinates to a bounding box.

    Uses Liang-Barsky line-segment clipping. Returns a list of
    (coords, start_clipped, end_clipped) triples - one LineString may produce
    multiple segments when it exits and re-enters the bbox. The boolean
    flags indicate whether the start/end of each output segment was created
    by the clip (i.e. that endpoint coincides with the bbox boundary because
    the original line continued past it). Used downstream to render
    "continues off-map" arrowheads only at clip-created endpoints.

    bbox is [west, south, east, north].
    """
    west, south, east, north = bbox

    def intersect_segment(x1, y1, x2, y2):
        """Clip one segment to the bbox.

        Returns (cx1, cy1, cx2, cy2, start_clipped, end_clipped) on success,
        or None when the segment lies entirely outside. The flags are True
        when the corresponding endpoint was moved by the clip (i.e. the
        original endpoint sat outside the bbox).
        """
        # Liang-Barsky algorithm
        dx = x2 - x1
        dy = y2 - y1
        t0, t1 = 0.0, 1.0

        for p, q in [(-dx, x1 - west), (dx, east - x1), (-dy, y1 - south), (dy, north - y1)]:
            if p == 0:
                if q < 0:
                    return None  # parallel and outside
            else:
                t = q / p
                if p < 0:
                    t0 = max(t0, t)
                else:
                    t1 = min(t1, t)
                if t0 > t1:
                    return None

        cx1 = x1 + t0 * dx
        cy1 = y1 + t0 * dy
        cx2 = x1 + t1 * dx
        cy2 = y1 + t1 * dy
        return (cx1, cy1, cx2, cy2, t0 > 0.0, t1 < 1.0)

    # Walk through the coordinate pairs and build clipped segments. Each
    # entry in `segments` is (coords, start_clipped, end_clipped).
    segments = []
    current = []  # accumulator coords for in-progress segment
    current_start_clipped = False  # was current[0] clip-created?
    last_end_clipped = False  # was current[-1] clip-created? (tracked
    # so the loop-exit flush knows what to do)

    def same_point(a, b):
        return abs(a[0] - b[0]) <= 1e-9 and abs(a[1] - b[1]) <= 1e-9

    def flush(end_clipped):
        # A line that only touches the boundary clips to one repeated
        # point: no length to draw, and no bearing for an arrowhead.
        if len(current) >= 2 and not all(same_point(p, current[0]) for p in current):
            segments.append((list(current), current_start_clipped, end_clipped))

    for i in range(len(coords) - 1):
        x1, y1 = coords[i]
        x2, y2 = coords[i + 1]

        result = intersect_segment(x1, y1, x2, y2)
        if result is None:
            # Segment entirely outside - flush current. The accumulator's
            # last coord must be on the bbox (since the next original vertex
            # was outside), so its end is clip-created.
            flush(end_clipped=True)
            current = []
            current_start_clipped = False
            last_end_clipped = False
            continue

        cx1, cy1, cx2, cy2, this_start_clipped, this_end_clipped = result
        if not current:
            current.append([cx1, cy1])
            current_start_clipped = this_start_clipped
        elif not same_point(current[-1], (cx1, cy1)):
            # Discontinuity - flush and start a new segment. The flushed
            # tail's end and the new segment's start are both clip-created
            # (the gap traversed the bbox boundary).
            flush(end_clipped=True)
            current = [[cx1, cy1]]
            current_start_clipped = this_start_clipped

        # A repeated point would hand the arrowhead a zero-length bearing.
        if not same_point(current[-1], (cx2, cy2)):
            current.append([cx2, cy2])
        last_end_clipped = this_end_clipped

    flush(end_clipped=last_end_clipped)
    return segments


def orphan_clip_pieces(pieces, core_lines):
    """Indexes of clipped pieces that would draw as a stray stub.

    A clipped route that wanders across the box's edge, or cuts a
    corner of it, leaves a short stretch with a continuation arrow at
    each end and nothing around it. It reads as a trail of its own.

    Pieces are grouped by the lines they meet (lines meet where they
    share a vertex, which is how OSM ways join). A group floats when it
    holds no unclipped trail and every loose end in it was made by the
    clip: no junction with the map's own trails, and no real trail end.
    A route's floating pieces are dropped when the route is drawn
    somewhere that does not float.

    A route that floats everywhere (a rail trail that only passes
    through) keeps the group holding most of its length, so it is never
    dropped whole.

    ``pieces`` is a list of (route_id, coords, start_clipped,
    end_clipped); ``core_lines`` is the coords of every unclipped
    feature. Two relations sharing a way give two pieces with the same
    coords, so ends are judged by the vertex graph, not per piece.
    """
    def key(pt):
        return (round(pt[0], 7), round(pt[1], 7))

    n = len(pieces)
    lines = [c for _, c, _, _ in pieces] + list(core_lines)
    parent = list(range(len(lines)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    seen = {}
    neighbors = {}
    for i, coords in enumerate(lines):
        keys = [key(pt) for pt in coords]
        for k in keys:
            j = seen.setdefault(k, i)
            if j != i:
                parent[find(i)] = find(j)
        for a, b in zip(keys, keys[1:]):
            if a != b:
                neighbors.setdefault(a, set()).add(b)
                neighbors.setdefault(b, set()).add(a)

    cut = set()
    for _, coords, start_clipped, end_clipped in pieces:
        if start_clipped:
            cut.add(key(coords[0]))
        if end_clipped:
            cut.add(key(coords[-1]))

    # A group is anchored by a core line, by a loose end the clip did
    # not make, or by having no cut end at all (a detached part of the
    # route that lies whole inside the box).
    anchored = {find(n + k) for k in range(len(core_lines))}
    has_cut = set()
    for i, (_, coords, _, _) in enumerate(pieces):
        g = find(i)
        for k in (key(pt) for pt in coords):
            if k in cut:
                has_cut.add(g)
            elif len(neighbors.get(k, ())) == 1:
                anchored.add(g)
    floating = has_cut - anchored

    def length(coords):
        return sum(math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(coords, coords[1:]))

    # Per route: the length it has in each floating group, and whether
    # it is drawn anywhere else.
    floating_len = {}
    drawn_elsewhere = set()
    for i, (route_id, coords, _, _) in enumerate(pieces):
        g = find(i)
        if g in floating:
            by_group = floating_len.setdefault(route_id, {})
            by_group[g] = by_group.get(g, 0.0) + length(coords)
        else:
            drawn_elsewhere.add(route_id)

    keep = {
        (route_id, max(by_group, key=by_group.get))
        for route_id, by_group in floating_len.items()
        if route_id not in drawn_elsewhere
    }
    return {
        i
        for i, (route_id, _, _, _) in enumerate(pieces)
        if find(i) in floating and (route_id, find(i)) not in keep
    }


def _compass_bearing(p1, p2):
    """Compass bearing (degrees clockwise from north) FROM p1 TO p2.

    Inputs are [lon, lat] pairs. Uses a simple equirectangular approximation
    (Δlon · cos(lat)) - at trail scale this is within fractions of a degree
    of the true great-circle bearing, plenty for orienting an arrowhead.
    Returns a value in [0, 360).
    """
    lon1, lat1 = p1
    lon2, lat2 = p2
    mean_lat = math.radians((lat1 + lat2) / 2.0)
    dx = (lon2 - lon1) * math.cos(mean_lat)
    dy = lat2 - lat1
    # atan2(east, north) → 0 = north, 90 = east, …
    bearing = math.degrees(math.atan2(dx, dy))
    if bearing < 0:
        bearing += 360.0
    return bearing


def build_geojson(relations, all_ways, way_relations, itrs=False, rides=None):
    """Build GeoJSON FeatureCollection from merged trail segments.

    ``itrs`` says whether the ITRS properties are read, and ``rides`` how the
    directed relations are ridden (see merge_consecutive_ways for both). Only
    a directed relation's own features gain ``ride``.
    """
    features = []

    for rel_id, rel_info in sorted(relations.items(), key=lambda x: x[1]["name"]):
        ways = all_ways.get(rel_id, {})
        if not ways:
            # _log_way_counts has already warned about it.
            continue

        # Build per-way relation membership lookup for this relation's ways
        way_rel_lookup = {way_id: way_relations.get(way_id, {rel_id}) for way_id in ways}

        merged = merge_consecutive_ways(ways, way_rel_lookup, itrs=itrs, rides=rides)

        for segment in merged:
            # Normalize oneway=-1 to oneway=yes with reversed coordinates so
            # the runtime only ever has to handle a single canonical case for
            # static one-ways. `reversible` is passed through unchanged: its
            # default arrow direction is the OSM digitization order, and the
            # day-of-week schedule (direction_schedule) flips it.
            oneway = segment.get("oneway", "")
            coords = segment["coords"]
            ride = segment.get("rides", {}).get(rel_id)
            if oneway == "-1":
                coords = list(reversed(coords))
                oneway = "yes"
                if ride is not None:
                    ride = [[first, last, -direction] for first, last, direction in ride]

            feature = {
                "type": "Feature",
                "geometry": {
                    "type": "LineString",
                    "coordinates": coords,
                },
                "properties": {
                    "route_id": rel_id,
                    "route_name": rel_info["name"],
                    "route_colour": rel_info["colour"],
                    "trail_name": segment.get("trail_name", ""),
                    "shared_routes": segment["shared_routes"],
                    "imba_difficulty": segment.get("imba_difficulty", ""),
                    "freeride": segment.get("freeride", False),
                    "itrs_difficulty": segment.get("itrs_difficulty", ""),
                    "bike_only": segment.get("bike_only", False),
                    "oneway": oneway,
                    # Source OSM way IDs fused into this segment. Used by
                    # template_inject's reversible-without-schedule check so
                    # cached-GeoJSON rebuilds still produce actionable errors
                    # pointing at specific OSM ways.
                    "way_ids": segment.get("way_ids", []),
                },
            }
            if ride is not None:
                feature["properties"]["ride"] = ride
            features.append(feature)

    return {
        "type": "FeatureCollection",
        "features": features,
    }


def compute_bbox_from_features(features, buffer=0.005):
    """Compute [west, south, east, north] bbox from GeoJSON features."""
    min_lon = float("inf")
    min_lat = float("inf")
    max_lon = float("-inf")
    max_lat = float("-inf")
    for f in features:
        for lon, lat in f.get("geometry", {}).get("coordinates", []):
            min_lon = min(min_lon, lon)
            min_lat = min(min_lat, lat)
            max_lon = max(max_lon, lon)
            max_lat = max(max_lat, lat)
    return [min_lon - buffer, min_lat - buffer, max_lon + buffer, max_lat + buffer]


def _log_relation_list(relations, *, clipped=False):
    """Print one indented line per relation (name, id, colour), with an
    optional ``[clipped]`` marker. Shared by the local-.osm and Overpass
    fetch paths so the two stay in lockstep."""
    suffix = " [clipped]" if clipped else ""
    for rel_id, info in sorted(relations.items(), key=lambda x: x[1]["name"]):
        colour = info["colour"] or "(no tag)"
        console.detail(f"  {info['name']} ({rel_id}) colour={colour}{suffix}")


def _log_way_counts(relations, all_ways):
    """Print each relation's extracted way count, warning on any relation
    that resolved to zero ways (a likely bad relation ID or an
    over-aggressive clip). Shared by both fetch paths."""
    for rel_id, info in sorted(relations.items(), key=lambda x: x[1]["name"]):
        way_count = len(all_ways.get(rel_id, {}))
        console.detail(f"{info['name']}: {way_count} ways")
        if way_count == 0:
            console.warn(f"No ways found for {info['name']} ({rel_id})")


def gather_relation_ids(config):
    """Return (relation_ids, clipped_ids): the relations the fetch queries.

    The winter / summer / emergency lists carry bucket semantics on top,
    but for fetching they all mean "pull this relation", so they fold
    into the main set; any overlap is harmless. The order is set
    iteration order, and the Overpass queries (so their cache keys) are
    built from it: changing the construction refetches every map.
    tools/list_relations.py calls this to find the same cache entries.
    """
    relation_ids = list(
        {
            *(config.get("relations") or []),
            *set(config.get("winter_relations") or []),
            *set(config.get("summer_relations") or []),
            *set(config.get("emergency_access_relations") or []),
        }
    )
    clipped_ids = list(config.get("clipped_relations") or [])
    return relation_ids, clipped_ids


def _resolve_rides(relations, clipped_relations, all_ways, member_way_ids, modes):
    """Return ``{relation_id: {way_id: [(position, direction), ...]}}`` for
    the relations that can be drawn with a course direction.

    A relation tagged oneway=yes that cannot be gets one warning and is left
    out, so it builds as an ordinary route. One whose members fit both
    directions is kept, with a warning that says which way it is drawn: only
    the mapper knows whether that is the right one. ``modes`` is
    enrichment.resolve_color_modes' result.
    """
    rides = {}
    for rel_id, info in relations.items():
        ways = all_ways.get(rel_id)
        # A relation without ways has nothing to ride, and has been warned about
        if not info["directed"] or not ways:
            continue
        label = f"{info['name']} ({rel_id}) is tagged oneway=yes"
        if rel_id in clipped_relations:
            console.warn(f"{label} but is clipped at the map edge; "
                         "drawn without course direction")
            continue
        if modes[str(rel_id)] == "difficulty":
            console.warn(f"{label} but is drawn in difficulty mode; "
                         "drawn without course direction")
            continue
        members = member_way_ids[rel_id]
        try:
            # Members and ways come from two Overpass responses, whose
            # snapshots can differ. The walk sees a member without a way;
            # only this sees a way without a member.
            for way_id, way in ways.items():
                if way_id not in members:
                    raise WalkError(f"way {way_id} is not among its members")
                # The walk passes through a way of no length, but the plugin
                # drops a pass over one. The riding order would have a hole
                # there, where the lane would end and restart. Judged as
                # shipped: rounding can put close nodes in one place.
                if len({tuple(round(v, COORD_PRECISION) for v in c)
                        for c in way["coords"]}) < 2:
                    raise WalkError(f"way {way_id} has no length")
            rides[rel_id] = rides_by_way(walk_members(members, ways))
        except WalkError as error:
            console.warn(f"{label} but its ways do not connect in order: {error}; "
                         "drawn without course direction")
            continue
        if ambiguous_start(members, ways):
            console.warn(f"{label} but its members fit both directions; "
                         f"it is drawn in the direction of way {members[0]}. "
                         "Reverse that way, or split it, to turn the course around.")
    return rides


def _has_custom_geometry(config):
    """True when the config supplies route geometry without OSM relations:
    top-level `custom_routes` or inline `event_mode.routes`. Lets a
    race/event map render a GeoJSON route with no `relations:` at all."""
    if config.get("custom_routes"):
        return True
    em = config.get("event_mode")
    return bool(isinstance(em, dict) and em.get("routes"))


def _write_empty_trails(output_path, map_name):
    """Write + return an empty-but-well-formed trails.geojson skeleton.

    Used for relation-free maps: enrichment later folds the custom /
    event-route geometry into this structure, so the `metadata` skeleton
    must match the normal fetch path (`routes`, `super_relation_expansions`)
    for downstream readers (build.py, enrichment.py, event_mode.py).
    """
    console.step(
        f"No relations for {map_name}: writing empty trail base (route-only map)", detail=True)
    console.summary("Trails: none (route-only map)")
    geojson = {
        "type": "FeatureCollection",
        "features": [],
        "metadata": {"routes": {}, "super_relation_expansions": {}, "data_timestamp": ""},
    }
    os.makedirs(os.path.dirname(output_path) or ".", exist_ok=True)
    with open(output_path, "w", encoding="utf-8") as f:
        json.dump(geojson, f, separators=(",", ":"))
    _write_clip_endpoints(output_path, [])
    return geojson


def _write_clip_endpoints(output_path, clip_endpoints):
    """Write the clip_endpoints.geojson sibling of ``output_path``.

    The renderer reads it, when present, to draw continuation arrowheads
    at clip-created endpoints. With no endpoints, a stale file from an
    earlier build is removed instead, so a config that drops
    `clipped_relations` (or a route-only map) draws no phantom arrows.
    """
    endpoints_path = os.path.join(os.path.dirname(output_path) or ".", "clip_endpoints.geojson")
    if clip_endpoints:
        endpoints_geojson = {
            "type": "FeatureCollection",
            "features": clip_endpoints,
        }
        with open(endpoints_path, "w", encoding="utf-8") as f:
            json.dump(endpoints_geojson, f, separators=(",", ":"))
        console.detail(f"Wrote {endpoints_path} ({len(clip_endpoints)} points)")
    elif os.path.exists(endpoints_path):
        os.remove(endpoints_path)
        console.detail(f"Removed stale {endpoints_path}")


def fetch_trails(config_or_path, output_path, cache_dir="cache", refresh=False,
                 oneway_ids=None):
    """Main entry point: fetch trails and write GeoJSON.

    ``refresh=True`` (build.py --refresh / --refresh-trails) bypasses cached Overpass
    responses for this map's queries without touching the shared
    cache directory's other entries.

    ``oneway_ids``, when given, is a list that receives the ids of the
    relations tagged oneway=yes, directed for the build or not. The build
    records them in the base's sidecar, not in the file riders download.
    """
    config = (config_or_path if isinstance(config_or_path, dict)
              else load_config_for_fetch(config_or_path))
    # Already done in a build; a standalone run needs the courses too.
    resolve_into_config(config)
    source_ids = list(config.get("relations") or [])
    if not source_ids:
        # No OSM relations. A race/event or route-only map supplies its
        # geometry via custom_routes / event_mode.routes, which enrichment
        # folds into trails.geojson AFTER this fetch. Emit a well-formed
        # empty skeleton so the build proceeds; if there's no custom
        # geometry either, there's genuinely nothing to build.
        if _has_custom_geometry(config):
            return _write_empty_trails(output_path, config["name"])
        console.error(
            "config must specify `relations:` (a non-empty list of "
            "OSM relation IDs) or supply `custom_routes` / "
            "`event_mode.routes` / `event_mode.relation` geometry."
        )
        sys.exit(1)
    # Discard outcomes from any earlier query so the summary below describes this fetch only.
    drain_outcomes()
    winter_relation_ids = set(config.get("winter_relations") or [])
    relation_ids, clipped_relation_ids = gather_relation_ids(config)

    osm_file = config.get("osm_file")
    if osm_file:
        console.step(f"Loading trails for {config['name']} from {osm_file}...", detail=True)
    else:
        console.step(
            f"Fetching trails for {config['name']} (relations {sorted(source_ids)})...", detail=True
        )

    # Tracks any super-relation IDs that get expanded during fetch.
    # Both code paths populate this; it's persisted to trails.geojson
    # metadata so enrichment can apply the same expansion when computing
    # winter / summer / emergency bucket flags from the config.
    super_relation_expansions = {}

    # "...Z" UTC string recording where this data is from in time: the
    # Overpass osm3s snapshot timestamp (or the .osm file's mtime for
    # local-file maps). Persisted to metadata so build.py's dataDate
    # survives rebuilds that re-expand from cached responses.
    data_timestamp = ""

    def _log_expansions(label, expansions):
        for parent_id, child_ids in sorted(expansions.items()):
            console.detail(
                f"  {label}: super-relation {parent_id} → {len(child_ids)} child route(s)")

    if osm_file:
        # load_config has already made osm_file absolute against the config dir.
        # The .osm file IS the data source, so its mtime is the honest
        # "data as of" record (and, like buildDate's inputs, survives
        # rebuilds and machine moves that preserve mtimes).
        data_timestamp = datetime.fromtimestamp(os.path.getmtime(osm_file), tz=UTC).strftime(
            "%Y-%m-%dT%H:%M:%SZ"
        )

        console.step("Stage A: Parsing .osm file...", detail=True)
        parsed = parse_osm_file(osm_file)
        console.detail(
            f"Parsed {len(parsed[0])} nodes, {len(parsed[1])} ways, {len(parsed[2])} relations"
        )

        relations, clipped_relations, super_relation_expansions = extract_relations(
            parsed, relation_ids, clipped_relation_ids
        )
        # Stop here, not at the bbox step downstream, whose message blames
        # Overpass. The usual cause is a JOSM save: it hands every new
        # object a fresh negative id, so a config written against the
        # previous save names relations the file no longer holds.
        if relation_ids and not any(rid in parsed[2] for rid in relation_ids):
            console.error(
                f"None of the relations {relation_ids} is in {osm_file}. A file saved "
                "from JOSM renumbers its negative ids on every save; read the current "
                "ids from the file and update the config."
            )
            sys.exit(1)
        if not relations and not clipped_relations:
            console.error(f"Relations {sorted(source_ids)} resolved to no routes in {osm_file}.")
            sys.exit(1)
        _log_expansions("expanded", super_relation_expansions)
        console.detail(f"Found {len(relations)} relation(s):")
        _log_relation_list(relations)

        if clipped_relations:
            console.detail(f"Found {len(clipped_relations)} clipped relation(s):")
            _log_relation_list(clipped_relations, clipped=True)
            relations.update(clipped_relations)

        console.step(f"Stage B: Extracting ways for {len(relations)} relations...", detail=True)
        all_ways = extract_ways(parsed, list(relations.keys()))
        member_lists = {rid: parsed[2].get(rid, {}).get("members") or [] for rid in relations}
        _log_way_counts(relations, all_ways)
        if not any(all_ways.values()):
            console.error(
                f"No ways of relations {sorted(relations)} are in {osm_file}. Download "
                "the relations' member ways in the editor and save the file again."
            )
            sys.exit(1)
    else:
        # Stage A: Fetch all relation metadata in a single query
        console.step("Stage A: Fetching relation metadata...", detail=True)
        members, clipped_relations, super_relation_expansions, relations_osm_base = (
            fetch_all_relations(relation_ids, clipped_relation_ids, cache_dir, refresh=refresh)
        )
        _log_expansions("expanded", super_relation_expansions)

        if not members and not clipped_relations:
            console.blank()
            console.error(f"Relations {sorted(source_ids)} returned no usable data.")
            console.info("Check that the relation IDs are correct and exist:")
            for rid in sorted(source_ids):
                console.info(f"  https://www.openstreetmap.org/relation/{rid}")
            console.blank()
            sys.exit(1)

        console.detail(f"Found {len(members)} relation(s):")
        _log_relation_list(members)

        relations = dict(members)

        if clipped_relations:
            console.detail(f"Found {len(clipped_relations)} clipped relation(s):")
            _log_relation_list(clipped_relations, clipped=True)
            relations.update(clipped_relations)

        # Stage B: Fetch ways for all relations in a single bulk query
        console.step(
            f"Stage B: Fetching ways for {len(relations)} relations (bulk query)...", detail=True
        )
        all_ways, ways_osm_base = fetch_all_ways_bulk(
            list(relations.keys()), cache_dir, refresh=refresh
        )
        member_lists = {rid: info.get("members") or [] for rid, info in relations.items()}
        _log_way_counts(relations, all_ways)
        # Same guard as the relations stage. overpass.py does not cache an
        # empty response so that a hiccup is retried, but an empty trail
        # set written here would become the reused base: stop first.
        if not any(all_ways.values()):
            console.blank()
            console.error(f"The ways query for relations {sorted(relations)} returned no ways.")
            console.info("Overpass may have answered empty. Rebuild to retry, and add "
                         "--refresh-trails if it repeats.")
            console.blank()
            sys.exit(1)

        # The two responses' snapshots normally match to the minute (both
        # queries key off the same relation set, so they refresh together);
        # min() takes the conservative claim if they ever diverge. ISO "Z"
        # strings order lexicographically = chronologically.
        data_timestamp = min(
            [t for t in (relations_osm_base, ways_osm_base) if t], default=""
        )

    # Apply winter_relations config override (marks relations as winter
    # even if they don't have seasonal=winter in OSM). Expand through
    # the fetch-time super-relation map BEFORE tagging, so a curator
    # listing one super-relation in `winter_relations` propagates
    # seasonal=winter to every child route - the parent itself is gone
    # (replaced by children in `relations`). Enrichment applies the same
    # logic to summer/emergency bucket flags via the persisted expansion
    # mapping. Shared by both fetch paths.
    winter_relation_ids = _expand_through_supers(winter_relation_ids, super_relation_expansions)
    for rel_id in winter_relation_ids:
        if rel_id in relations:
            relations[rel_id]["seasonal"] = "winter"

    member_way_ids = {
        rel_id: [m["ref"] for m in member_lists.get(rel_id, []) if m.get("type") == "way"]
        for rel_id in relations
    }

    # The ways dicts are keyed by way id, so a way a relation lists twice
    # (an out-and-back) survives only once; measure the extra passes now,
    # while the member list is at hand. Written only when nonzero, so a
    # map without repeats keeps byte-identical metadata. The repeated way
    # ids ride along for the OSM data notes, which list each one for the
    # curator to confirm.
    repeat_m = {}
    repeated_ways = {}
    for rel_id in relations:
        way_refs = member_way_ids[rel_id]
        extra = round(repeat_meters(way_refs, all_ways.get(rel_id, {})))
        if extra > 0:
            repeat_m[rel_id] = extra
        repeats = {str(wid): n for wid, n in Counter(way_refs).items() if n >= 2}
        if repeats:
            repeated_ways[rel_id] = repeats

    # Build way-to-relations mapping
    way_relations = build_way_to_relations_map(all_ways)
    shared_count = sum(1 for wids in way_relations.values() if len(wids) > 1)
    console.detail(f"{shared_count} ways are shared by multiple relations")

    # String ids, as the metadata carries them and resolve_color_modes reads them
    expansions_by_str = {
        str(parent_id): [str(c) for c in child_ids]
        for parent_id, child_ids in super_relation_expansions.items()
    }
    modes = resolve_color_modes(config, relations, expansions_by_str)
    rides = _resolve_rides(relations, clipped_relations, all_ways, member_way_ids, modes)
    # Judged here, where the ways still have their own node order. The trails
    # file has a oneway=-1 way turned around, and fused ways.
    event = config.get("_event")
    if event:
        oneways = {way_id: _resolve_oneway(way.get("tags", {}))
                   for ways in all_ways.values() for way_id, way in ways.items()}
        for warning in reverse_ride_warnings(
                event, relations, all_ways, rides, oneways, super_relation_expansions):
            console.warn(warning)
    if oneway_ids is not None:
        oneway_ids.extend(rid for rid, info in relations.items() if info["directed"])

    # Stage C: Merge ways and build GeoJSON
    console.step("Stage C: Merging ways and building GeoJSON...", detail=True)
    geojson = build_geojson(
        relations, all_ways, way_relations,
        itrs=config.get("difficulty_scale", "imba") == "itrs",
        rides=rides)

    # Stage D: Clip features for clipped_relations to the core trail bbox.
    # Always initialize the endpoints accumulator so the writer below has a
    # well-defined value when the map has no clipped relations.
    clip_endpoints = []
    if clipped_relations:
        clipped_ids = set(clipped_relations.keys())
        core_features = [
            f for f in geojson["features"] if f["properties"]["route_id"] not in clipped_ids
        ]
        clip_features = [
            f for f in geojson["features"] if f["properties"]["route_id"] in clipped_ids
        ]

        bbox = compute_bbox_from_features(core_features)
        console.detail(
            f"Clipping {len(clip_features)} features to bbox {[round(v, 4) for v in bbox]}..."
        )

        pieces = []
        for feature in clip_features:
            for seg_coords, start_clipped, end_clipped in clip_line_to_bbox(
                feature["geometry"]["coordinates"], bbox
            ):
                pieces.append((feature, seg_coords, start_clipped, end_clipped))
        orphans = orphan_clip_pieces(
            [(f["properties"]["route_id"], c, s, e) for f, c, s, e in pieces],
            [f["geometry"]["coordinates"] for f in core_features],
        )
        if orphans:
            console.detail(f"Dropped {len(orphans)} isolated piece(s) cut at both ends")

        clipped_features = []
        for i, (feature, seg_coords, start_clipped, end_clipped) in enumerate(pieces):
            if i in orphans:
                continue
            route_id = feature["properties"]["route_id"]
            clipped_feature = {
                "type": "Feature",
                "geometry": {"type": "LineString", "coordinates": seg_coords},
                "properties": dict(feature["properties"]),
            }
            clipped_features.append(clipped_feature)

            # Record continuation arrowhead points for any clip-created
            # endpoints. Bearing points OUTWARD (the direction the
            # trail is heading as it leaves the map).
            if start_clipped and len(seg_coords) >= 2:
                clip_endpoints.append(
                    {
                        "type": "Feature",
                        "geometry": {"type": "Point", "coordinates": list(seg_coords[0])},
                        "properties": {
                            "route_id": route_id,
                            "bearing": _compass_bearing(seg_coords[1], seg_coords[0]),
                        },
                    }
                )
            if end_clipped and len(seg_coords) >= 2:
                clip_endpoints.append(
                    {
                        "type": "Feature",
                        "geometry": {"type": "Point", "coordinates": list(seg_coords[-1])},
                        "properties": {
                            "route_id": route_id,
                            "bearing": _compass_bearing(seg_coords[-2], seg_coords[-1]),
                        },
                    }
                )

        # Dedup endpoints that coincide (same coord + bearing). Two clipped
        # relations sharing a boundary-crossing way produce identical points
        # and would otherwise stack as overlapping arrows. We collapse them
        # into a single feature whose `route_ids` array lists every sharing
        # route - the renderer's filter uses `in` against the array so the
        # arrow stays visible as long as ANY of its routes is shown.
        groups = {}
        for ep in clip_endpoints:
            lon, lat = ep["geometry"]["coordinates"]
            key = (round(lon, 7), round(lat, 7), round(ep["properties"]["bearing"], 1))
            g = groups.get(key)
            if g is None:
                g = {
                    "coord": ep["geometry"]["coordinates"],
                    "bearing": ep["properties"]["bearing"],
                    "route_ids": [],
                }
                groups[key] = g
            rid = ep["properties"]["route_id"]
            if rid not in g["route_ids"]:
                g["route_ids"].append(rid)
        # Also emit route_ids as a pipe-delimited string. MapLibre's `in`
        # expression on an array property is fragile (it conflicts with the
        # legacy `["in", key, ...]` filter form); using `in` against a string
        # haystack is unambiguous, so the renderer filters on this field.
        clip_endpoints = [
            {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": g["coord"]},
                "properties": {
                    # Strings, because the runtime compares against a Set of
                    # string ids; ints would never match.
                    "route_ids": [str(r) for r in g["route_ids"]],
                    "route_ids_str": "|" + "|".join(str(r) for r in g["route_ids"]) + "|",
                    "bearing": g["bearing"],
                },
            }
            for g in groups.values()
        ]

        console.detail(
            f"{len(clip_features)} features clipped to {len(clipped_features)} segments "
            f"({len(clip_endpoints)} continuation arrowheads)"
        )
        geojson["features"] = core_features + clipped_features

    console.detail(f"Generated {len(geojson['features'])} features")

    # Warn when show_difficulty is enabled but no way carries an
    # mtb:scale:imba tag - same posture as the POI fetch's
    # show_* warnings in fetch_pois.py. The runtime auto-hides
    # the Difficulty toggle anyway (CONFIG.hasDifficultyTrails),
    # but the build-time note tells the curator "the toggle you
    # might expect to see won't appear, and here's why."
    if config.get("show_difficulty", True):
        scale = config.get("difficulty_scale", "imba")
        scale_props = RATING_RANGES.get(scale, RATING_RANGES["imba"])
        tagged = sum(
            1
            for f in geojson["features"]
            if any((f.get("properties") or {}).get(k) for k in scale_props)
        )
        if tagged == 0:
            keys = " or ".join(DIFFICULTY_OSM_KEYS.get(scale, DIFFICULTY_OSM_KEYS["imba"]))
            console.note(
                f"show_difficulty is enabled but no {keys} tags found in data", detail=True
            )

    # Also embed route (relation) metadata for the viewer + the
    # super-relation expansion mapping so enrichment can apply the
    # same parent→children expansion to its summer/winter/emergency
    # config sets when computing per-route bucket flags.
    geojson["metadata"] = {
        "routes": {
            str(rel_id): {
                "name": info["name"],
                "colour": info["colour"],
                "ref": info["ref"],
                "seasonal": info.get("seasonal", ""),
                **({"repeat_m": repeat_m[rel_id]} if rel_id in repeat_m else {}),
                **({"repeated_ways": repeated_ways[rel_id]}
                   if rel_id in repeated_ways else {}),
                **({"directed": True} if rel_id in rides else {}),
            }
            for rel_id, info in relations.items()
        },
        "super_relation_expansions": expansions_by_str,
        # UTC "...Z" record of where the trail data is from in time (see
        # the assignment sites above). build.py derives dataDate from
        # this, NOT from file mtimes, so the About modal's "Trail data"
        # date stays put across rebuilds / checkouts / machine moves and
        # only advances on a genuine refetch.
        "data_timestamp": data_timestamp,
    }

    # Write output
    os.makedirs(os.path.dirname(output_path) or ".", exist_ok=True)
    with open(output_path, "w", encoding="utf-8") as f:
        json.dump(geojson, f, separators=(",", ":"))

    size_kb = os.path.getsize(output_path) / 1024
    console.detail(f"Wrote {output_path} ({size_kb:.1f} KB)")

    _write_clip_endpoints(output_path, clip_endpoints)
    source = f"from {os.path.basename(osm_file)}" if osm_file else describe_outcomes(
        drain_outcomes())
    console.summary(
        f"Trails: {len(relations)} relations → {len(geojson['features'])} features ({source})"
    )
    return geojson


if __name__ == "__main__":
    parser = cli.config_output_parser("Fetch trail data from OpenStreetMap via Overpass.")
    cli.add_cache_dir_arg(parser)
    args = parser.parse_args()
    console.set_verbosity(verbose=True)

    config = load_config_for_fetch(args.config)
    output = args.output or cli.repo_path("build", config["slug"], "trails.geojson")
    fetch_trails(config, output, args.cache_dir)
