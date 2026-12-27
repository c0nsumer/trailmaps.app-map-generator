"""Diff two OSM trail snapshots so a refresh can be vetted before deploy.

Production maps are never auto-regenerated: the curator re-fetches OSM data
only when they intend to, then personally vets it. A ``--refresh-trails``
overwrites ``trails.src.geojson`` in place, and this module answers "what
actually changed upstream?" without eyeballing the rendered map.

Three deliberate choices about WHAT gets compared:

* **Keyed on OSM way IDs, never on merged features.**
  ``fetch_trails.merge_consecutive_ways`` fuses consecutive ways sharing a
  signature of ``(relation membership, name, mtb:scale:imba, resolved
  oneway, freeride)``. So a way that merely gains a name or a rating migrates between
  merged features, and a feature-level diff would report wholesale churn for
  a one-tag edit. ``way_ids`` is tracked through the merge and is stable.

* **Length is the only geometry signal; there is no vertex comparison.**
  OSM contributors nudge geometry constantly. Diffing coordinates would make
  every refresh look catastrophic while burying the tag and topology changes
  that actually matter. Per-trail length deltas below ``_LENGTH_NOISE_M`` are
  suppressed for the same reason. The one exception is the DIRECTION of a
  one-way: the fetch stores ``oneway=-1`` as ``yes`` with the line
  reversed, so a flipped flow trail changes no tag and no length, and only
  its start and end trading places shows it (:func:`_direction_reversed`).
  A directed route turned around by its member order changes nothing else
  either, so its riding order is compared too (:func:`_course_change`).

* **Relation membership is compared at two levels, both churn-suppressed.**
  Which relations carry a way, and which super-relation a route hangs off,
  both change what the map renders without touching any way, name, tag, or
  length. Neither is visible in the other sections, so both are diffed
  directly. A relation that is itself added or removed moves every way it
  carries, so those relation IDs are excluded from the membership comparison
  and their routes are skipped in the parentage comparison; otherwise one
  new relation would report as one line per way it contains.

Everything here except :func:`write_report` is pure: :func:`diff_snapshots`
takes two already-parsed snapshot dicts and returns a plain dict, which keeps
the test suite offline.
"""

import json
import os

import console
from geodesy import haversine_m, natural_key
from validate_config import RATING_OSM_KEYS

# Per-trail length changes smaller than this are dropped as vertex noise
# rather than reported as edits. A contributor nudging a vertex a couple of
# metres moves a trail's length by well under this; a genuine extension or
# truncation clears it easily.
_LENGTH_NOISE_M = 20.0

# A feature whose ends are this close is a closed loop: its direction is
# read from the sign of its area, since its ends say nothing.
_LOOP_CLOSED_M = 5.0

# Caps on how many items any one section lists. Anything dropped is stated
# explicitly in the output - a silently truncated list reads as "that's
# everything" when it isn't.
_MAX_LIST = 40
_MAX_CONSOLE = 5
# Trail / route names shown inline on one aggregated membership line before
# it spills into a "+N more" tail. The line is a pointer, not the full list.
_MAX_INLINE_NAMES = 6

_ROUTE_FIELDS = ("name", "colour", "ref", "seasonal")
# Way-level tag fields, mapped to the label used in output.
# "freeride" tracks only whether mtb:type names freeride (the one value the
# map draws), so a change reports as "" <-> "freeride". "bike_only" likewise
# tracks the one access combination an ITRS map paints yellow, "" <-> "bike-only".
_WAY_TAG_FIELDS = (("imba", RATING_OSM_KEYS["imba_difficulty"]),
                   ("itrs_difficulty", RATING_OSM_KEYS["itrs_difficulty"]),
                   ("freeride", "mtb:type"), ("bike_only", "bicycle/foot/horse"),
                   ("oneway", "oneway"))


def _feature_length_m(feature):
    """Great-circle length of a Line/MultiLineString feature, in metres."""
    geom = feature.get("geometry") or {}
    gtype = geom.get("type")
    coords = geom.get("coordinates") or []
    if gtype == "LineString":
        lines = [coords]
    elif gtype == "MultiLineString":
        lines = coords
    else:
        return 0.0
    total = 0.0
    for line in lines:
        for i in range(1, len(line)):
            try:
                total += haversine_m(line[i - 1][0], line[i - 1][1],
                                     line[i][0], line[i][1])
            except (TypeError, IndexError):
                # Malformed coordinate pair - skip the segment rather than
                # abort the whole report over one bad vertex.
                continue
    return total


def _direction(feature):
    """``(start, end, signed_area)`` of a LineString feature, else None.

    The signed area (shoelace, in degrees: only its sign is used) is what
    tells a closed loop's direction, where start and end are one point.
    """
    geom = feature.get("geometry") or {}
    coords = geom.get("coordinates") or []
    if geom.get("type") != "LineString" or len(coords) < 2:
        return None
    try:
        area = sum(coords[i - 1][0] * coords[i][1] - coords[i][0] * coords[i - 1][1]
                   for i in range(1, len(coords)))
        return (coords[0][0], coords[0][1]), (coords[-1][0], coords[-1][1]), area
    except (TypeError, IndexError):
        return None


def _direction_reversed(old, new):
    """True when two readings of one way's feature run opposite ways.

    Each is a :func:`_direction` tuple for the merged feature carrying the
    way. A re-merge moves one end and a nudge moves both a little, so the
    test is which pairing of the ends is closer, old start to new start or
    old start to new end, and the reversed pairing must win by half: a
    doubtful case reports nothing.
    """
    if not old or not new:
        return False
    (s0, e0, a0), (s1, e1, a1) = old, new

    def d(p, q):
        return haversine_m(p[0], p[1], q[0], q[1])

    if d(s0, e0) < _LOOP_CLOSED_M and d(s1, e1) < _LOOP_CLOSED_M:
        return a0 * a1 < 0
    return (d(s0, e1) + d(e0, s1)) * 2 < d(s0, s1) + d(e0, e1)


def _ridden_steps(passes):
    """A directed route as the ``(from, to)`` vertex pairs a rider covers, in
    order. ``passes`` is ``[(first, direction, coords), ...]``.

    This reads the ground, not way ids: a fused feature does not say which
    way was glued on reversed, and one stored from ``oneway=-1`` has its
    coordinates turned but not its ``way_ids``. The line ridden is the same
    however the fetch cut or turned the features.
    """
    steps = []
    for _first, direction, coords in sorted(passes, key=lambda p: p[0]):
        line = [tuple(c[:2]) for c in coords[::direction]]
        steps.extend((p, q) for p, q in zip(line, line[1:], strict=False) if p != q)
    return steps


def _course_change(old, new):
    """``"reversed"``, ``"changed"`` or None for a directed route's riding.

    Each side is a :func:`_ridden_steps` list. Only the steps whose two
    vertices are in both are compared, so a nudged vertex or a way that
    joins or leaves the route does not read as a new riding order. A course
    redrawn without one step in common reports nothing.
    """
    shared = {frozenset(s) for s in old} & {frozenset(s) for s in new}
    old = [s for s in old if frozenset(s) in shared]
    new = [s for s in new if frozenset(s) in shared]
    if old == new:
        return None
    return "reversed" if new == [(q, p) for p, q in reversed(old)] else "changed"


def _ends_key(feature):
    """A feature's two end points, rounded and in either order, so the
    same run emitted once per route keys the same however it was drawn."""
    coords = (feature.get("geometry") or {}).get("coordinates") or []
    if (feature.get("geometry") or {}).get("type") != "LineString" or len(coords) < 2:
        return None
    try:
        ends = [(round(p[0], 7), round(p[1], 7)) for p in (coords[0], coords[-1])]
    except (TypeError, IndexError):
        return None
    return tuple(sorted(ends))


def _parents_by_child(supers):
    """Invert ``{parent: {children}}`` into ``{child: {parents}}``.

    A child route can sit under more than one config-listed super-relation,
    so the value is a set rather than a single parent.
    """
    out = {}
    for parent, children in supers.items():
        for child in children:
            out.setdefault(child, set()).add(parent)
    return out


def _index_snapshot(snap):
    """Reduce a snapshot to the comparable facts.

    Returns ``{routes, supers, ways, trails, passes, total_length_m,
    data_timestamp}`` where ``ways`` maps way id to its way-level tags, the
    routes carrying it and, for a one-way, its feature's direction, ``trails`` maps trail name to its way set and
    total length, ``supers`` maps super-relation id to its child route
    ids, and ``passes`` maps a directed route's id to its passes as
    :func:`_ridden_steps` takes them.
    """
    meta = snap.get("metadata") or {}
    routes = {str(k): (v or {}) for k, v in (meta.get("routes") or {}).items()}
    supers = {
        str(parent): {str(c) for c in (children or [])}
        for parent, children in
        (meta.get("super_relation_expansions") or {}).items()
    }

    ways = {}
    trails = {}
    passes = {}
    # A run shared by N routes is emitted once per route (that's how the
    # runtime draws parallel lanes), so length must be counted against the
    # way set, not per feature, or shared trails inflate the total. The
    # run's ends join the key because a clipped route that leaves the bbox
    # and comes back yields several pieces carrying one way set.
    counted_geom = set()
    total_length = 0.0

    for f in snap.get("features") or []:
        props = f.get("properties") or {}
        way_ids = [str(w) for w in (props.get("way_ids") or [])]
        trail = str(props.get("trail_name") or "").strip()
        route_id = str(props.get("route_id") or "").strip()
        tags = {
            "trail": trail,
            "imba": str(props.get("imba_difficulty") or "").strip(),
            # None when the snapshot predates the field (TRAILS_BASE_FORMAT
            # 3), so the first refresh after the upgrade does not report
            # every freeride way as newly tagged.
            "freeride": (None if "freeride" not in props
                         else "freeride" if props["freeride"] is True else ""),
            "oneway": str(props.get("oneway") or "").strip(),
        }
        # Same rule for the ITRS rating (TRAILS_BASE_FORMAT 4) and bike-only
        # (format 5). A snapshot from before format 8 still carries
        # itrs_exposure; nothing reads it, so it produces no diff lines.
        tags["itrs_difficulty"] = (None if "itrs_difficulty" not in props
                                   else str(props["itrs_difficulty"] or "").strip())
        tags["bike_only"] = (None if "bike_only" not in props
                             else "bike-only" if props["bike_only"] is True else "")

        direction = _direction(f) if tags["oneway"] else None
        for wid in way_ids:
            entry = ways.setdefault(wid, {**tags, "routes": set(),
                                          "direction": direction})
            # Tags are way-level so every route's copy agrees; the first
            # write stands and only route membership accumulates.
            if route_id:
                entry["routes"].add(route_id)

        for first, _last, turn in props.get("ride") or []:
            passes.setdefault(route_id, []).append(
                (first, turn, f["geometry"]["coordinates"]))

        if trail:
            trails.setdefault(trail, {"ways": set(), "length_m": 0.0})
            trails[trail]["ways"].update(way_ids)

        geom_key = (frozenset(way_ids), _ends_key(f))
        if way_ids and geom_key in counted_geom:
            continue
        if way_ids:
            counted_geom.add(geom_key)
        length = _feature_length_m(f)
        total_length += length
        if trail:
            trails[trail]["length_m"] += length

    return {
        "routes": routes,
        "supers": supers,
        "ways": ways,
        "trails": trails,
        "passes": passes,
        "total_length_m": total_length,
        "data_timestamp": meta.get("data_timestamp") or "",
    }


def diff_snapshots(prev, cur):
    """Compare two parsed snapshots. Pure; returns a plain dict."""
    a = _index_snapshot(prev)
    b = _index_snapshot(cur)

    ra, rb = a["routes"], b["routes"]
    routes_added = [(r, rb[r].get("name") or "")
                    for r in sorted(set(rb) - set(ra), key=natural_key)]
    routes_removed = [(r, ra[r].get("name") or "")
                      for r in sorted(set(ra) - set(rb), key=natural_key)]
    route_changes = []
    for rid in sorted(set(ra) & set(rb), key=natural_key):
        for field in _ROUTE_FIELDS:
            old = str(ra[rid].get(field) or "")
            new = str(rb[rid].get(field) or "")
            if old != new:
                route_changes.append({
                    "id": rid,
                    "name": rb[rid].get("name") or "",
                    "field": field,
                    "old": old,
                    "new": new,
                })
        # A route that starts or stops being drawn with course direction is
        # recut and gains or loses its arrows and second lanes, yet none of
        # the fields above move. The flag is written only when true, so it
        # reads as yes / no here and never as an empty value.
        was, now = bool(ra[rid].get("directed")), bool(rb[rid].get("directed"))
        if was != now:
            route_changes.append({
                "id": rid,
                "name": rb[rid].get("name") or "",
                "field": "directed",
                "old": "yes" if was else "no",
                "new": "yes" if now else "no",
            })
        elif now:
            change = _course_change(_ridden_steps(a["passes"].get(rid, [])),
                                    _ridden_steps(b["passes"].get(rid, [])))
            if change:
                route_changes.append({
                    "id": rid,
                    "name": rb[rid].get("name") or "",
                    "field": "direction",
                    "old": "previous",
                    "new": change,
                })

    # A relation that appears or vanishes moves every way it carries, which
    # would swamp the handful of ways that genuinely changed relation. Those
    # relation IDs are dropped from both membership comparisons below; the
    # routes_added / routes_removed sections already report the event.
    churn_routes = ({r for r, _ in routes_added}
                    | {r for r, _ in routes_removed})

    wa, wb = a["ways"], b["ways"]
    ways_added = sorted(set(wb) - set(wa), key=natural_key)
    ways_removed = sorted(set(wa) - set(wb), key=natural_key)
    surviving = sorted(set(wa) & set(wb), key=natural_key)

    # Trail renames read off surviving ways, which is what makes them
    # renames rather than a coincidental add plus remove: the same physical
    # way changed its name tag.
    renames = {}
    tag_changes = []
    # Keyed on the (old routes, new routes) transition, not on the way: a
    # relation reshuffle touches every way the same way, and forty identical
    # lines bury the fact that it was one edit.
    memberships = {}
    for wid in surviving:
        old_trail = wa[wid].get("trail") or ""
        new_trail = wb[wid].get("trail") or ""
        if old_trail != new_trail:
            renames[(old_trail, new_trail)] = renames.get((old_trail, new_trail), 0) + 1
        for key, label in _WAY_TAG_FIELDS:
            if wa[wid].get(key, "") is None or wb[wid].get(key, "") is None:
                continue
            old = wa[wid].get(key) or ""
            new = wb[wid].get(key) or ""
            if old != new:
                tag_changes.append({
                    "way_id": wid,
                    "trail": new_trail or old_trail,
                    "tag": label,
                    "old": old,
                    "new": new,
                })
        oneway = wb[wid].get("oneway") or ""
        if (oneway and oneway == (wa[wid].get("oneway") or "")
                and _direction_reversed(wa[wid].get("direction"),
                                        wb[wid].get("direction"))):
            tag_changes.append({
                "way_id": wid,
                "trail": new_trail or old_trail,
                "tag": "oneway",
                "old": oneway,
                "new": f"{oneway}, direction reversed",
            })
        old_routes = frozenset(wa[wid].get("routes") or ()) - churn_routes
        new_routes = frozenset(wb[wid].get("routes") or ()) - churn_routes
        if old_routes != new_routes:
            mkey = (tuple(sorted(old_routes, key=natural_key)),
                    tuple(sorted(new_routes, key=natural_key)))
            entry = memberships.setdefault(mkey, {"ways": [], "trails": set()})
            entry["ways"].append(wid)
            if new_trail or old_trail:
                entry["trails"].add(new_trail or old_trail)

    membership_changes = [
        {
            "old": list(old),
            "new": list(new),
            "ways": len(entry["ways"]),
            "way_ids": entry["ways"],
            "trails": sorted(entry["trails"]),
        }
        for (old, new), entry in sorted(memberships.items())
    ]

    # Super-relation parentage. A child route moving between two parents
    # keeps its id, name, ways, tags, and length, so nothing above sees it -
    # yet the config fans winter/summer/emergency membership and
    # direction_schedule.per_route entries from a parent slot out to whatever
    # children it has at fetch time (fetch_trails._expand_through_supers and
    # the same table re-read in build.py). Re-parenting silently moves a
    # route between those buckets.
    sa, sb = a["supers"], b["supers"]
    super_relations_added = sorted(set(sb) - set(sa), key=natural_key)
    super_relations_removed = sorted(set(sa) - set(sb), key=natural_key)

    pa, pb = _parents_by_child(sa), _parents_by_child(sb)
    reparented = {}
    for child in sorted(set(pa) | set(pb), key=natural_key):
        if child in churn_routes:
            continue
        old_parents = frozenset(pa.get(child) or ())
        new_parents = frozenset(pb.get(child) or ())
        if old_parents == new_parents:
            continue
        skey = (tuple(sorted(old_parents, key=natural_key)),
                tuple(sorted(new_parents, key=natural_key)))
        name = (rb.get(child) or ra.get(child) or {}).get("name") or ""
        reparented.setdefault(skey, []).append((child, name))
    super_changes = [
        {"old": list(old), "new": list(new), "children": children}
        for (old, new), children in sorted(reparented.items())
    ]

    renamed_from = {old for old, _new in renames}
    renamed_to = {new for _old, new in renames}
    ta, tb = a["trails"], b["trails"]
    trails_added = sorted(n for n in set(tb) - set(ta) if n not in renamed_to)
    trails_removed = sorted(n for n in set(ta) - set(tb)
                            if n not in renamed_from)

    length_changes = []
    for name in sorted(set(ta) & set(tb)):
        delta = tb[name]["length_m"] - ta[name]["length_m"]
        if abs(delta) >= _LENGTH_NOISE_M:
            length_changes.append({
                "trail": name,
                "delta_m": delta,
                "old_m": ta[name]["length_m"],
                "new_m": tb[name]["length_m"],
            })
    length_changes.sort(key=lambda c: abs(c["delta_m"]), reverse=True)

    diff = {
        "routes_added": routes_added,
        "routes_removed": routes_removed,
        "route_changes": route_changes,
        "ways_added": ways_added,
        "ways_removed": ways_removed,
        "way_count_old": len(wa),
        "way_count_new": len(wb),
        "trails_added": trails_added,
        "trails_removed": trails_removed,
        "trail_renames": [
            {"old": old, "new": new, "ways": n}
            for (old, new), n in sorted(renames.items())
        ],
        "tag_changes": tag_changes,
        "membership_changes": membership_changes,
        "super_changes": super_changes,
        "super_relations_added": super_relations_added,
        "super_relations_removed": super_relations_removed,
        "length_changes": length_changes,
        "total_length_old_m": a["total_length_m"],
        "total_length_new_m": b["total_length_m"],
        "data_timestamp_old": a["data_timestamp"],
        "data_timestamp_new": b["data_timestamp"],
    }
    diff["changed"] = any(
        diff[k] for k in (
            "routes_added", "routes_removed", "route_changes",
            "ways_added", "ways_removed", "trails_added", "trails_removed",
            "trail_renames", "tag_changes", "length_changes",
            "membership_changes", "super_changes",
            "super_relations_added", "super_relations_removed",
        )
    )
    return diff


def _length(metres, signed=False):
    # Both units: a map carries no unit setting (the app follows each
    # viewer's choice), so the report can't pick one for its reader.
    fmt = "+.2f" if signed else ".2f"
    return f"{metres / 1609.344:{fmt}} mi / {metres / 1000.0:{fmt}} km"


def _capped(items, cap=_MAX_LIST):
    """Return up to `cap` items and the count of the ones dropped."""
    shown = list(items)[:cap]
    dropped = len(items) - len(shown)
    return shown, dropped


def _count_noun(n, noun):
    """"1 way" / "2 ways". Every count in this report is curator-facing."""
    return f"{n} {noun}" if n == 1 else f"{n} {noun}s"


def _id_list(ids):
    """Render a relation-id list, naming the empty set explicitly.

    An empty side is a real outcome (a way left every relation, a route left
    every super-relation), and a blank there would read as a formatting bug.
    """
    return ", ".join(ids) if ids else "(none)"


def _inline_names(names):
    """Comma-joined name sample for one aggregated line, with a count tail."""
    shown = [n or "(unnamed)" for n in names[:_MAX_INLINE_NAMES]]
    dropped = len(names) - len(shown)
    if not shown:
        return ""
    tail = f", +{dropped} more" if dropped else ""
    return ": " + ", ".join(shown) + tail


def _render_membership(change):
    line = (f"routes {_id_list(change['old'])} → {_id_list(change['new'])} "
            f"({_count_noun(change['ways'], 'way')}"
            f"{_inline_names(change['trails'])})")
    # Way IDs are the handle for actually checking the edit in OSM, but only
    # while the list is short enough to scan; past that the trail names are
    # the usable pointer and the IDs are noise.
    if change["ways"] <= _MAX_INLINE_NAMES:
        noun = "way" if change["ways"] == 1 else "ways"
        line += f" - {noun} " + ", ".join(change["way_ids"])
    return line


def _render_super(change):
    names = [f"`{cid}` {name or '(unnamed)'}" for cid, name in
             change["children"][:_MAX_INLINE_NAMES]]
    dropped = len(change["children"]) - len(names)
    tail = f", +{dropped} more" if dropped else ""
    return (f"super-relation {_id_list(change['old'])} → "
            f"{_id_list(change['new'])} "
            f"({_count_noun(len(change['children']), 'route')}: "
            f"{', '.join(names)}{tail})")


def summarize(diff):
    """Short console summary: a few lines, no item dumps."""
    if not diff.get("changed"):
        return ["OSM data is unchanged since the previous snapshot."]
    lines = []

    def _count(label, key):
        n = len(diff[key])
        if n:
            lines.append(f"{label}: {n}")

    _count("routes added", "routes_added")
    _count("routes removed", "routes_removed")
    _count("route field changes", "route_changes")
    _count("ways added", "ways_added")
    _count("ways removed", "ways_removed")
    _count("trails added", "trails_added")
    _count("trails removed", "trails_removed")
    _count("trails renamed", "trail_renames")
    _count("tag changes", "tag_changes")
    _count("trails with length changes", "length_changes")
    if diff["membership_changes"]:
        moved = sum(c["ways"] for c in diff["membership_changes"])
        lines.append(f"ways changed route membership: {moved} (in "
                     f"{_count_noun(len(diff['membership_changes']), 'transition')})")
    if diff["super_changes"]:
        moved = sum(len(c["children"]) for c in diff["super_changes"])
        lines.append(f"routes changed super-relation: {moved} (in "
                     f"{_count_noun(len(diff['super_changes']), 'transition')})")
    _count("super-relations added", "super_relations_added")
    _count("super-relations removed", "super_relations_removed")

    lines.append(
        f"ways {diff['way_count_old']} → {diff['way_count_new']}, "
        f"total length "
        f"{_length(diff['total_length_old_m'])} → "
        f"{_length(diff['total_length_new_m'])} "
        f"({_length(diff['total_length_new_m'] - diff['total_length_old_m'], signed=True)})"
    )

    # A couple of concrete examples so the counts mean something without
    # opening the report.
    for name in diff["trails_added"][:_MAX_CONSOLE]:
        lines.append(f"  + trail {name}")
    for name in diff["trails_removed"][:_MAX_CONSOLE]:
        lines.append(f"  - trail {name}")
    for r in diff["trail_renames"][:_MAX_CONSOLE]:
        lines.append(f"  ~ trail {r['old'] or '(unnamed)'} → "
                     f"{r['new'] or '(unnamed)'} ({_count_noun(r['ways'], 'way')})")
    for m in diff["membership_changes"][:_MAX_CONSOLE]:
        lines.append(f"  ~ {_render_membership(m)}")
    for s in diff["super_changes"][:_MAX_CONSOLE]:
        lines.append(f"  ~ {_render_super(s)}")
    return lines


def _osm_link(kind, osm_id):
    """openstreetmap.org link for an object. A negative id is a JOSM
    object not yet uploaded, which has no page to link to."""
    if str(osm_id).startswith("-"):
        return f"{kind} `{osm_id}` (not uploaded)"
    return f"https://www.openstreetmap.org/{kind}/{osm_id}"


def format_report(diff, slug):
    """Full Markdown report. Pure."""
    out = [f"# OSM refresh diff - {slug}", ""]
    out.append(f"- Previous data timestamp: `{diff['data_timestamp_old'] or 'unknown'}`")
    out.append(f"- New data timestamp: `{diff['data_timestamp_new'] or 'unknown'}`")
    out.append(f"- Ways: {diff['way_count_old']} → {diff['way_count_new']}")
    out.append(
        f"- Total mapped length: "
        f"{_length(diff['total_length_old_m'])} → "
        f"{_length(diff['total_length_new_m'])} "
        f"({_length(diff['total_length_new_m'] - diff['total_length_old_m'], signed=True)})"
    )
    out.append("")

    if not diff.get("changed"):
        out.append("No route, membership, way, trail, or tag changes.")
        out.append("")
        return "\n".join(out)

    out.append("Geometry is compared by length only; there is no vertex")
    out.append("comparison, and per-trail changes under "
               f"{_LENGTH_NOISE_M:.0f} m are treated as noise.")
    out.append("")

    if diff["super_changes"]:
        out.append("Route parentage drives config fan-out. A "
                   "`winter_relations` entry,")
        out.append("a summer or emergency bucket, and a "
                   "`direction_schedule.per_route` entry")
        out.append("keyed on a super-relation all apply to whichever children "
                   "that")
        out.append("relation has at fetch time, so a re-parented route "
                   "changes buckets")
        out.append("without changing its name, ways, or length.")
        out.append("")

    def section(title, items, render):
        if not items:
            return
        shown, dropped = _capped(items)
        out.append(f"## {title} ({len(items)})")
        out.append("")
        for item in shown:
            out.append(f"- {render(item)}")
        if dropped:
            out.append(f"- …and {dropped} more not listed "
                       f"(cap {_MAX_LIST}).")
        out.append("")

    section("Routes added", diff["routes_added"],
            lambda t: f"`{t[0]}` {t[1] or '(unnamed)'}")
    section("Routes removed", diff["routes_removed"],
            lambda t: f"`{t[0]}` {t[1] or '(unnamed)'}")
    section("Route field changes", diff["route_changes"],
            lambda c: f"`{c['id']}` {c['name'] or '(unnamed)'} - "
                      f"{c['field']}: `{c['old']}` → `{c['new']}`")
    section("Route membership changes", diff["membership_changes"],
            _render_membership)
    section("Route parentage changes", diff["super_changes"], _render_super)
    section("Super-relations added", diff["super_relations_added"],
            lambda r: _osm_link("relation", r))
    section("Super-relations removed", diff["super_relations_removed"],
            lambda r: _osm_link("relation", r))
    section("Trails added", diff["trails_added"], lambda n: n)
    section("Trails removed", diff["trails_removed"], lambda n: n)
    section("Trails renamed", diff["trail_renames"],
            lambda r: f"{r['old'] or '(unnamed)'} → "
                      f"{r['new'] or '(unnamed)'} ({_count_noun(r['ways'], 'way')})")
    section("Tag changes", diff["tag_changes"],
            lambda c: f"way `{c['way_id']}` "
                      f"({c['trail'] or 'unnamed'}) - {c['tag']}: "
                      f"`{c['old'] or '(none)'}` → `{c['new'] or '(none)'}`")
    section("Length changes", diff["length_changes"],
            lambda c: f"{c['trail']}: "
                      f"{_length(c['old_m'])} → "
                      f"{_length(c['new_m'])} "
                      f"({_length(c['delta_m'], signed=True)})")
    section("Ways added", diff["ways_added"], lambda w: _osm_link("way", w))
    section("Ways removed", diff["ways_removed"], lambda w: _osm_link("way", w))

    return "\n".join(out)


def snapshot_backup_path(cache_dir, slug):
    """Where the pre-refresh snapshot copy lives.

    The cache dir, deliberately, not the output dir: everything under
    ``build/<slug>/`` is deployed unless explicitly excluded, and adding a
    fourth exclusion pattern that has to stay in sync between
    ``_is_build_only_artifact`` and the rsync flags in
    ``tools/build_and_deploy.sh`` is a standing footgun for an internal file
    no rider ever fetches. The snapshot also tracks "the OSM data this map
    last fetched", which is per-config rather than per-output-dir.
    """
    return os.path.join(cache_dir, "osm_diff", slug, "trails.prev.geojson")


def report_path(cache_dir, slug):
    """Where the full Markdown report is written (overwritten per refresh)."""
    return os.path.join(cache_dir, "osm_diff", slug, "last-refresh.md")


def stash_previous_snapshot(trails_src_path, cache_dir, slug):
    """Copy the current snapshot aside before a refetch overwrites it.

    Returns the parsed previous snapshot, or None when there's nothing to
    compare against (first build, or an unreadable/absent prior snapshot).
    Never raises: a diff is a convenience and must not be able to fail a
    build.
    """
    if not os.path.exists(trails_src_path):
        return None
    try:
        with open(trails_src_path, encoding="utf-8") as f:
            prev = json.load(f)
    except (OSError, ValueError):
        return None
    try:
        dest = snapshot_backup_path(cache_dir, slug)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "w", encoding="utf-8") as f:
            json.dump(prev, f)
    except OSError as e:
        console.warn(f"could not stash previous trail snapshot: {e}")
    return prev


def report_refresh_diff(prev, cur, cache_dir, slug):
    """Print a summary and write the full report. Never raises."""
    if prev is None:
        return
    try:
        diff = diff_snapshots(prev, cur)
    except Exception as e:
        console.warn(f"OSM diff failed: {e}")
        return

    console.step("OSM data diff vs previous snapshot")
    for line in summarize(diff):
        console.info(f"  {line}")

    try:
        path = report_path(cache_dir, slug)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(format_report(diff, slug))
        if diff.get("changed"):
            console.info(f"  full report: {console.rel_path(path)}")
    except OSError as e:
        console.warn(f"could not write OSM diff report: {e}")
