"""The event relation: a private ``type=event`` relation in a map's .osm file.

Its members' roles say what the event is made of: ``course`` and
``no_preride`` route relations, ``point`` nodes, ``zone`` and ``line``
ways. This is the only module that knows those roles and their tags.

Everything here is pure. A problem the build can carry on from goes in the
result's ``warnings``; the rest raise EventRelationError.

The file is not OSM canon and must never be uploaded.
"""

from osm_parser import plain_css_color
from validate_config import EVENT_KINDS

_ROUTE_ROLES = ("course", "no_preride")

# The member type each drawn role takes.
_DRAWN_ROLES = {"point": "node", "zone": "way", "line": "way"}


class EventRelationError(Exception):
    """The event can't be built from this file; the message says why."""


def _event_relations(relations):
    return [rel for rel in relations.values() if rel["tags"].get("type") == "event"]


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


def _point(ref, node, warnings):
    lon, lat, tags = node
    kind = tags.get("kind", "")
    if kind not in EVENT_KINDS:
        found = f"unknown kind={kind}" if kind else "no kind="
        warnings.append(f"{_label('node', ref, tags)}: {found}, drawn with the flag glyph")
        kind = ""
    return {
        "id": ref,
        "lon": lon,
        "lat": lat,
        "name": tags.get("name", ""),
        "kind": kind,
        "description": tags.get("description", ""),
        "directions": tags.get("directions") == "yes",
        "group": tags.get("group", ""),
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
        "color": plain_css_color(tags.get("colour")) or "",
        "description": tags.get("description", ""),
        "group": tags.get("group", ""),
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
        "color": plain_css_color(tags.get("colour")) or "",
        "group": tags.get("group", ""),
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
    groups = {}  # insertion-ordered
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
        if item["group"]:
            groups[item["group"]] = None

    return {
        "id": rel["id"],
        "ref": rel["tags"].get("ref", ""),
        "name": rel["tags"].get("name", ""),
        "courses": routes["course"],
        "no_preride": routes["no_preride"],
        "points": drawn["point"],
        "zones": drawn["zone"],
        "lines": drawn["line"],
        "groups": list(groups),
        "member_ids": member_ids,
        "warnings": warnings,
    }


def stray_event_objects(parsed, event):
    """Hand-drawn nodes and ways that look like event pieces but are in no
    event relation: the JOSM slip of drawing one and not adding it.

    Members of the file's other event relations are not strays, since one
    venue file can hold more than one event.
    """
    nodes, ways, relations = parsed
    used = {kind: set(ids) for kind, ids in event["member_ids"].items()}
    for rel in _event_relations(relations):
        if rel["id"] == event["id"]:
            continue
        for member in rel["members"]:
            if member["type"] in used:
                used[member["type"]].add(member["ref"])

    candidates = [("node", ref, node[2]) for ref, node in nodes.items()]
    candidates += [("way", ref, way["tags"]) for ref, way in ways.items()]
    strays = []
    for kind, ref, tags in candidates:
        looks = ", ".join(f"{k}={tags[k]}" for k in ("kind", "group") if k in tags)
        if ref < 0 and looks and ref not in used[kind]:
            strays.append(f"{_label(kind, ref, tags)}: {looks}")
    return strays
