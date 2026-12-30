"""The event relation: a private ``type=event`` relation in a map's .osm file.

Its members' roles say what the event is made of: ``course`` and
``no_preride`` route relations, ``point`` nodes, ``zone`` and ``line``
ways. This is the only module that knows those roles and their tags.

The parsing half is pure: a problem the build can carry on from goes in
the result's ``warnings``, and the rest raise EventRelationError. The
resolving half (resolve_into_config) turns the parsed event into config
keys the build already understands, so the fetch, lanes, key, and
event-mode passes need no event-relation case of their own.

The file is not OSM canon and must never be uploaded.
"""

import copy
import math
import os
import sys

import console
from colors import _best_text_color
from geodesy import M_PER_DEG_LNG_EQUATOR
from osm_parser import (
    detect_super_expansions,
    parse_osm_file,
    plain_css_color,
    upload_policy,
)
from PIL import ImageColor
from validate_config import EVENT_GROUPS, EVENT_KIND_GROUPS, EVENT_KINDS, _is_line_color

_ROUTE_ROLES = ("course", "no_preride")

# The member type each drawn role takes.
_DRAWN_ROLES = {"point": "node", "zone": "way", "line": "way"}

# The group of a zone or line that names none. Tents, parking, and start lanes
# are infield things, and a shape has no kind to say otherwise.
_SHAPE_GROUP = "infield"

# The colors of a way ridden on race day only, unless the config restyles it:
# diagonal hazard stripes, on the route's own lane or down the sides of a
# course that rides that way.
NO_PRERIDE_COLORS = ["black", "#FFD400"]
# The rest of the dash such a route draws as instead, where the config's
# no_preride_style sets a part of a dash.
NO_PRERIDE_DASH = {"pattern": [2, 1], "cap": "butt"}


class EventRelationError(Exception):
    """The event can't be built from this file; the message says why."""


def _event_relations(relations):
    return [rel for rel in relations.values() if rel["tags"].get("type") == "event"]


def _all_member_ids(relations):
    """The node and way members of every event relation, whatever their role."""
    ids = {"node": set(), "way": set()}
    for rel in _event_relations(relations):
        for member in rel["members"]:
            if member["type"] in ids:
                ids[member["type"]].add(member["ref"])
    return ids


def _listing(rels):
    return ", ".join(
        f"ref={rel['tags'].get('ref') or '(none)'} "
        f"({rel['tags'].get('name') or 'no name'})"
        for rel in rels
    )


def find_event_relation(relations, selector):
    """The one event relation ``selector`` names.

    ``selector`` is ``"auto"`` or a ``ref=`` value. Relation ids are not
    accepted: JOSM renumbers negative ids on every save.
    """
    selector = selector.strip()
    events = _event_relations(relations)
    if not events:
        raise EventRelationError("the .osm file has no type=event relation")
    if selector == "auto":
        found = events
    else:
        found = [rel for rel in events if rel["tags"].get("ref") == selector]
    if len(found) == 1:
        return found[0]
    if not found:
        raise EventRelationError(
            f"no type=event relation has ref={selector}; the file has: {_listing(events)}")
    if selector == "auto":
        raise EventRelationError(
            f"the file has {len(found)} type=event relations, so set event_mode.relation "
            f"to one's ref=: {_listing(found)}")
    raise EventRelationError(
        f"{len(found)} type=event relations share ref={selector}: {_listing(found)}")


def _coords(way, nodes):
    return [[nodes[n][0], nodes[n][1]] for n in way["nd_refs"] if n in nodes]


def _label(kind, ref, tags):
    name = tags.get("name")
    return f"{kind} {ref} ({name})" if name else f"{kind} {ref}"


def _group(label, tags, warnings):
    """A member's group= when the map knows it, else ""."""
    value = tags.get("group", "")
    if not value or value in EVENT_GROUPS:
        return value
    # Quoted, or a trailing space would leave nothing to see.
    warnings.append(
        f"{label}: group='{value}' ignored, the map knows {' and '.join(EVENT_GROUPS)}")
    return ""


def _point_group(point):
    """The group a point is in: its own, else its kind's, else "" for a point
    that is always shown. app.js decides the same way (eventPointGroup)."""
    group, kind = point.get("group"), point.get("kind")
    if group in EVENT_GROUPS:
        return group
    return EVENT_KIND_GROUPS[kind] if kind in EVENT_KINDS else ""


def _in_order(groups):
    return [group for group in EVENT_GROUPS if group in groups]


def _color(label, tags, warnings):
    """A point's, zone's, or line's colour= when the map can draw it, else "" for the
    default look. plain_css_color alone lets any bare word through, and
    MapLibre can't parse one that names no color."""
    value = tags.get("colour", "")
    if not value or (plain_css_color(value) and _is_line_color(value)):
        return value
    warnings.append(
        f"{label}: colour={value} is not a CSS color name or an opaque hex color, ignored")
    return ""


def _point(ref, node, warnings):
    lon, lat, tags = node
    kind = tags.get("kind", "")
    if kind not in EVENT_KINDS:
        found = f"unknown kind={kind}" if kind else "no kind="
        warnings.append(f"{_label('node', ref, tags)}: {found}, drawn with the flag glyph")
        kind = ""
    color = _color(f"point {_label('node', ref, tags)}", tags, warnings)
    # Decided here by the accent color's rule, so the app holds no copy of it.
    text_color = _best_text_color(ImageColor.getrgb(color)) if color else ""
    return {
        "id": ref,
        "lon": lon,
        "lat": lat,
        "name": tags.get("name", ""),
        "kind": kind,
        "color": color,
        "text_color": text_color,
        "description": tags.get("description", ""),
        "directions": tags.get("directions") == "yes",
        "group": _group(f"point {_label('node', ref, tags)}", tags, warnings),
    }


def _zone(ref, way, nodes, warnings):
    tags = way["tags"]
    refs = way["nd_refs"]
    label = _label("way", ref, tags)
    if refs and refs[0] != refs[-1]:
        raise EventRelationError(f"zone {label} is not a closed way")
    ring = _coords(way, nodes)
    # A ring with a hole in its node list would draw a different shape from
    # the one in JOSM, so it is left out rather than patched.
    if len(ring) != len(refs):
        warnings.append(f"zone {label}: some of its nodes are not in the file, skipped")
        return None
    if len(ring) < 4:
        warnings.append(f"zone {label}: fewer than 4 nodes, skipped")
        return None
    return {
        "id": ref,
        "name": tags.get("name", ""),
        "color": _color(f"zone {label}", tags, warnings),
        "description": tags.get("description", ""),
        "group": _group(f"zone {label}", tags, warnings) or _SHAPE_GROUP,
        "ring": ring,
    }


def _line(ref, way, nodes, warnings):
    tags = way["tags"]
    coords = _coords(way, nodes)
    if len(coords) < 2:
        warnings.append(f"line {_label('way', ref, tags)}: fewer than 2 nodes, skipped")
        return None
    return {
        "id": ref,
        "name": tags.get("name", ""),
        "color": _color(f"line {_label('way', ref, tags)}", tags, warnings),
        "group": _group(f"line {_label('way', ref, tags)}", tags, warnings) or _SHAPE_GROUP,
        "coords": coords,
    }


def parse_event(parsed, selector):
    """The event ``selector`` names, as one plain dict.

    ``parsed`` is osm_parser.parse_osm_file's (nodes, ways, relations).
    ``courses`` and ``no_preride`` keep member order, repeats included,
    because course direction will be read from that order.
    """
    nodes, ways, relations = parsed
    rel = find_event_relation(relations, selector)
    routes = {role: [] for role in _ROUTE_ROLES}
    drawn = {role: [] for role in _DRAWN_ROLES}
    member_ids = {"node": set(), "way": set()}
    warnings = []
    seen = set()

    for member in rel["members"]:
        kind, ref, role = member["type"], member["ref"], member["role"]
        source = {"node": nodes, "way": ways, "relation": relations}.get(kind, {})
        entry = source.get(ref)
        tags = {} if entry is None else entry[2] if kind == "node" else entry["tags"]
        label = _label(kind, ref, tags)

        if role in _ROUTE_ROLES:
            if kind != "relation" or entry is None:
                raise EventRelationError(
                    f"{role} member {label} is not a route relation in the file")
            if tags.get("group"):
                warnings.append(f"{role} {label}: group= is ignored on a course")
            routes[role].append(ref)
            continue

        if role not in _DRAWN_ROLES:
            warnings.append(f"{label}: unknown role '{role}', member skipped")
            continue
        if kind != _DRAWN_ROLES[role]:
            warnings.append(f"{label}: role '{role}' takes a {_DRAWN_ROLES[role]}, skipped")
            continue
        # Recorded before the checks below: a member too broken to draw
        # still must not reach the basemap or be reported as a stray.
        member_ids[kind].add(ref)
        if (kind, ref) in seen:
            continue
        seen.add((kind, ref))
        if entry is None:
            warnings.append(f"{role} {label}: not in the file, skipped")
            continue

        if role == "point":
            item = _point(ref, entry, warnings)
        elif role == "zone":
            item = _zone(ref, entry, nodes, warnings)
        else:
            item = _line(ref, entry, nodes, warnings)
        if item is None:
            continue
        drawn[role].append(item)

    return {
        "id": rel["id"],
        "ref": rel["tags"].get("ref", ""),
        "name": rel["tags"].get("name", ""),
        "courses": routes["course"],
        "no_preride": routes["no_preride"],
        "points": drawn["point"],
        "zones": drawn["zone"],
        "lines": drawn["line"],
        "groups": _in_order(
            {_point_group(p) for p in drawn["point"]}
            | {shape["group"] for shape in drawn["zone"] + drawn["line"]}),
        "member_ids": member_ids,
        # A venue file can hold several events, and another event's pieces
        # are no more the park's POIs or paths than this one's.
        "all_member_ids": _all_member_ids(relations),
        "warnings": warnings,
    }


def reverse_ride_warnings(event, relations, all_ways, rides, oneways, expansions):
    """One warning per course that rides a one-way trail against its tag
    where no ``no_preride`` route covers it.

    Such a trail shows the race direction with nothing selected, so a rider
    who comes early could follow the arrows into oncoming traffic. A
    ``no_preride`` route marks the stretch as race day only.

    ``relations`` and ``all_ways`` are the fetch's, with every super-relation
    already replaced by its routes, which ``expansions`` lists. ``rides`` is
    ``{relation_id: {way_id: [(position, direction), ...]}}`` (see
    route_walk.rides), so an undirected course is not in it. ``oneways`` is
    each way's resolved oneway value.
    """
    def leaves(rel_ids):
        return dict.fromkeys(
            leaf for rel_id in rel_ids for leaf in expansions.get(rel_id) or [rel_id])

    race_day_only = set().union(*(all_ways.get(r, {}) for r in leaves(event["no_preride"])))
    tagged = {"yes": 1, "-1": -1}  # along the way's nodes, or against them
    warnings = []
    for course in leaves(event["courses"]):
        against = [
            way_id for way_id, passes in rides.get(course, {}).items()
            if way_id not in race_day_only
            and any(direction == -tagged.get(oneways.get(way_id), 0) for _, direction in passes)
        ]
        if against:
            ways = ", ".join(
                _label("way", w, all_ways[course][w].get("tags", {})) for w in against)
            warnings.append(
                f"course {_label('relation', course, relations[course])}: rides against "
                f"the one-way tag of {ways}, so the map shows the race direction there where "
                "the courses agree; if riders must not pre-ride it, add it to a no_preride "
                "route too")
    return warnings


def extent_points(event):
    """Every (lon, lat) the event draws, for the map's bounds: a parking
    zone or a start line can lie well off the trails."""
    points = [(p["lon"], p["lat"]) for p in event["points"]]
    for zone in event["zones"]:
        points += [tuple(c) for c in zone["ring"]]
    for line in event["lines"]:
        points += [tuple(c) for c in line["coords"]]
    return points


def points_as_pois(event):
    """The event's points, shaped like ``event_mode.pois`` entries."""
    return [
        {"coordinates": [p["lon"], p["lat"]],
         **{k: p[k] for k in ("name", "description", "directions", "kind", "group")},
         # Only when set: an event_mode.pois entry has no such keys.
         **({k: p[k] for k in ("color", "text_color")} if p["color"] else {})}
        for p in event["points"]
    ]


def _label_minzoom(name, ring):
    """The zoom from which ``name`` fits across the zone, in half steps.

    Precomputed because the runtime's label filter can compare a number
    but can't measure a polygon.
    """
    lons = [c[0] for c in ring]
    cos_lat = math.cos(math.radians(sum(c[1] for c in ring) / len(ring)))
    width_m = (max(lons) - min(lons)) * M_PER_DEG_LNG_EQUATOR * cos_lat
    # Roughly 7 px a character plus padding: tuned by eye, not measured.
    label_px = 7 * len(name) + 8
    # 78271.517 m/px at zoom 0 for MapLibre's 512 px tiles.
    z = math.log2(label_px * 78271.517 * cos_lat / max(width_m, 0.1))
    return min(19.0, max(10.0, math.ceil(z * 2) / 2))


def shapes_geojson(event):
    """The event's zones and lines as the FeatureCollection the runtime draws."""
    features = [
        {
            "type": "Feature",
            "geometry": {"type": "Polygon", "coordinates": [zone["ring"]]},
            "properties": {
                "shape": "zone",
                "name": zone["name"],
                "color": zone["color"],
                "description": zone["description"],
                "group": zone["group"],
                "label_minzoom": _label_minzoom(zone["name"], zone["ring"]),
            },
        }
        for zone in event["zones"]
    ]
    features += [
        {
            "type": "Feature",
            "geometry": {"type": "LineString", "coordinates": line["coords"]},
            "properties": {
                "shape": "line",
                "name": line["name"],
                "color": line["color"],
                "group": line["group"],
            },
        }
        for line in event["lines"]
    ]
    return {"type": "FeatureCollection", "features": features}


def stray_event_objects(parsed):
    """Hand-drawn nodes and ways that look like event pieces but are in no
    event relation: the JOSM slip of drawing one and not adding it.

    Every event relation in the file counts, since one venue file can hold
    more than one event. So does every member, whatever its role: one that
    parse_event skipped already has a warning of its own.
    """
    nodes, ways, relations = parsed
    used = _all_member_ids(relations)

    candidates = [("node", ref, node[2]) for ref, node in nodes.items()]
    candidates += [("way", ref, way["tags"]) for ref, way in ways.items()]
    strays = []
    for kind, ref, tags in candidates:
        looks = ", ".join(f"{k}={tags[k]}" for k in ("kind", "group") if k in tags)
        if ref < 0 and looks and ref not in used[kind]:
            strays.append(f"{_label(kind, ref, tags)}: {looks}")
    return strays


def event_groups(config):
    """The groups the map has anything in, from the relation or
    ``event_mode.pois``, in the order Options lists them."""
    pois = (config.get("event_mode") or {}).get("pois") or []
    return _in_order({*((config.get("_event") or {}).get("groups") or []),
                      *(_point_group(p) for p in pois)})


def has_points(config):
    """Whether the map has any event point, from the relation or the YAML."""
    return bool((config.get("_event") or {}).get("points")
                or (config.get("event_mode") or {}).get("pois"))


def has_shapes(config):
    """Whether the map has a zone or a line to draw."""
    event = config.get("_event") or {}
    return bool(event.get("zones") or event.get("lines"))


def _exit_with(message):
    console.error(message)
    sys.exit(1)


def _with_new(existing, ids):
    # dict.fromkeys keeps member order, and the curator's own ids first.
    return list(dict.fromkeys([*(existing or []), *ids]))


def _count(n, noun):
    return f"{n} {noun}{'' if n == 1 else 's'}"


def _summary(event, label):
    kinds = {p["kind"] for p in event["points"] if p["kind"]}
    parts = [
        _count(len(event["courses"]), "course"),
        f"{_count(len(event['points']), 'point')} ({_count(len(kinds), 'kind')})",
        _count(len(event["zones"]), "zone"),
    ]
    if event["lines"]:
        parts.append(_count(len(event["lines"]), "line"))
    parts.append(_count(len(event["groups"]), "group"))
    return f'Event "{label}": {", ".join(parts)}'


def resolve_into_config(config):
    """Read the event relation ``event_mode.relation`` names and fold its
    routes into the config. Returns the event (see parse_event), or None
    on a map without one.

    Mutates ``config``, so it runs before anything that reads
    ``relations``, the trails fingerprint included. The event is kept at
    ``config["_event"]``, which also makes a second call a no-op: the
    build and the standalone fetch entry points each call this.
    """
    em = config.get("event_mode")
    if not isinstance(em, dict) or not em.get("relation"):
        return None
    if "_event" in config:
        return config["_event"]

    # Validation requires it, but a standalone fetch run skips validation.
    osm_file = config.get("osm_file")
    if not osm_file:
        _exit_with("event_mode.relation needs `osm_file`: the event relation is read "
                   "from that file")
    parsed = parse_osm_file(osm_file)
    try:
        event = parse_event(parsed, em["relation"])
    except EventRelationError as e:
        _exit_with(str(e))
    label = event["ref"] or event["name"]

    # Before the checks below: a skipped member is often why they fail.
    for warning in event["warnings"]:
        console.warn(warning)
    strays = stray_event_objects(parsed)
    if strays:
        console.warn(f"tagged like event objects but in no event relation: {'; '.join(strays)}")
    # 'false' is what JOSM's "Discourage upload" layer option writes: it
    # asks before an upload where 'never' refuses one. Either shows the
    # file was marked on purpose.
    if upload_policy(osm_file) not in ("never", "false"):
        console.warn(
            f"{os.path.basename(osm_file)} has neither upload='never' nor upload='false'; "
            "the event relation is private and must not be uploaded to OpenStreetMap")

    # A course's colour= is held to the rule a point's is. The route fetch
    # only keeps url() out of CSS, so a typo would otherwise reach the map
    # with no warning, and draw as whatever each renderer falls back to.
    relations = parsed[2]
    expansions = detect_super_expansions(event["courses"], relations)
    overridden = {int(k) for k in (config.get("relation_colors") or {})}
    uncolored = []
    for rel_id in event["courses"]:
        for leaf in expansions.get(rel_id) or [rel_id]:
            tags = (relations.get(leaf) or {}).get("tags") or {}
            value = tags.get("colour", "")
            if not value or leaf in overridden or leaf in uncolored:
                continue
            if not (plain_css_color(value) and _is_line_color(value)):
                console.warn(
                    f"course {_label('relation', leaf, tags)}: colour={value} is not a CSS "
                    "color name or an opaque hex color, ignored")
                uncolored.append(leaf)
    config["_event_uncolored"] = uncolored

    route_ids = event["courses"] + event["no_preride"]
    if not (route_ids or em.get("routes") or em.get("featured")):
        _exit_with(
            f'event relation "{label}" has no course member and the config features no other '
            "route; event mode needs something to feature")

    config["_event"] = event

    config["relations"] = _with_new(config.get("relations"), route_ids)
    em["featured"] = _with_new(em.get("featured"), route_ids)

    if event["no_preride"]:
        style = em.get("no_preride_style") or {}
        colors = style.get("colors") or NO_PRERIDE_COLORS
        # A pattern or a cap says nothing about stripes, so a config that
        # sets one is asking for a dash.
        dash = None
        if "pattern" in style or "cap" in style:
            dash = {**NO_PRERIDE_DASH, **style, "colors": colors}
        dashed = dict(config.get("dashed_relations") or {})
        leaves, tape_lanes = [], []
        expansions = detect_super_expansions(event["no_preride"], parsed[2])
        for rel_id in event["no_preride"]:
            # The fetch replaces a super-relation with its routes, so a
            # dash keyed by the parent would reach nothing.
            for leaf in expansions.get(rel_id) or [rel_id]:
                leaves.append(leaf)
                if leaf in dashed:
                    continue
                if dash:
                    dashed[leaf] = copy.deepcopy(dash)
                else:
                    tape_lanes.append(leaf)
        config["dashed_relations"] = dashed
        # A one-color style makes a solid tape and a solid lane.
        config["_no_preride"] = {
            "routes": leaves, "tape_lanes": tape_lanes, "colors": [colors[0], colors[-1]]}

    msg = _summary(event, label)
    console.step(msg, detail=True)
    console.summary(msg)
    return event
