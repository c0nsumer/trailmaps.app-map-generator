#!/usr/bin/env python3
"""Fetch points of interest from OpenStreetMap.

Queries the Overpass API for six POI categories within the configured
bounding box (guideposts, emergency access points, attractions, toilets,
drinking water, bicycle repair stations - see fetch_pois_from_osm),
merges in the config-specified POIs (parking, trailheads, hubs,
event-mode POIs), and outputs a GeoJSON file.

Parking areas are defined entirely in the YAML config, not fetched from OSM.

Internal build sub-stage: build.py imports and calls fetch_pois() directly;
the ``__main__`` CLI exists only for standalone debugging and ad-hoc data
refreshes.
"""

import json
import os

import cli
import console
from config_io import load_config_for_fetch
from event_relation import group_name, points_as_pois, resolve_into_config
from geodesy import haversine_m
from osm_parser import EXPOSURE_TAG, POI_TAG_FILTERS
from overpass import describe_outcomes, drain_outcomes
from overpass import query as overpass_query
from validate_config import EVENT_KINDS, EXPOSURE_POINT_MIN, EXPOSURE_POINT_RANGE

# Every show_* flag that gates a POI category in build_pois_geojson.
# build.py iterates this same tuple for its skip-the-fetch gate and the
# dry-run summary, so a POI type added here is reflected there.
POI_SHOW_FLAGS = (
    "show_markers",
    "show_features",
    "show_parking",
    "show_trailheads",
    "show_hubs",
    "show_toilets",
    "show_drinking_water",
    "show_bicycle_repair_stations",
)


def fetch_pois_from_osm(bbox, cache_dir=None, refresh=False, itrs=False, standard=True):
    """Fetch trail-relevant POI nodes and ways from Overpass API.

    Categories collected:
      - guideposts (tourism=information + information=guidepost)
      - emergency access points (highway=emergency_access_point)
      - tourism attractions (tourism=attraction)
      - toilets (amenity=toilets)
      - drinking water (amenity=drinking_water)
      - bicycle repair stations (amenity=bicycle_repair_station)

    The three amenities drop access=private|no at build, in _is_open_amenity.

    Each maps to a distinct ``poi_type`` in the output GeoJSON; runtime
    toggle visibility per category.

    The amenity categories are queried as both nodes AND ways - OSM
    mappers commonly tag the amenity's building polygon (a closed
    way) rather than placing a node. Any way with a segment in the
    bbox matches, open or closed. ``out center;`` asks Overpass for
    the center of each way's bounding box so the rest of the
    pipeline can treat them as point POIs.

    With ``itrs``, one more node statement collects ITRS exposure points
    (EXPOSURE_TAG). It goes after the others so an IMBA map's query text,
    which is its cache key, is unchanged. ``standard=False`` leaves out the
    categories above, for an ITRS map that hides every other POI layer.
    """
    south, west, north, east = bbox[1], bbox[0], bbox[3], bbox[2]
    # The query text is the cache key: keep the line order stable.
    statements = []
    for pairs, as_way in POI_TAG_FILTERS if standard else ():
        tag_filter = "".join(f'["{k}"="{v}"]' for k, v in pairs)
        for element_type in ("node", "way") if as_way else ("node",):
            statements.append(f"  {element_type}{tag_filter}({south},{west},{north},{east});\n")
    if itrs:
        statements.append(f'  node["{EXPOSURE_TAG}"]({south},{west},{north},{east});\n')
    q = f"""
[out:json][timeout:60];
(
{"".join(statements)});
out center;
"""
    return overpass_query(q, cache_dir, label="POIs", refresh=refresh)


def _is_open_amenity(tags, amenity):
    """The amenity, less access=private|no: a rider cannot use it. access=customers
    stays, since a rider can stop and buy something. This is a filter on the
    response, not on the Overpass query: the query text is the cache key, so a
    filter there would refetch every map, and the access tag is already cached."""
    return tags.get("amenity") == amenity and tags.get("access") not in ("private", "no")


def _dedup_osm_pois(features):
    """Collapse OSM-derived POIs of the same type within ~10m of each
    other into a single feature.

    OSM often tags one amenity twice: a way (the building footprint,
    whose Overpass center we use) and a node at the entrance. Overpass
    returns both, so without dedup the search overlay reports a doubled
    count while only one marker is visible, the second stacking on the
    first.

    Two POIs are duplicates iff they share a poi_type, the type is one of
    the building-footprint amenities (toilet / drinking_water /
    bicycle_repair_station), and they lie within 10m. Other types never
    collapse: distinct guideposts stand <10m apart at junction clusters,
    and merging dropped their ref numbers. The survivor inherits the
    first non-empty value of each property, so a tagged-once name
    survives its untagged twin.

    10m catches the center-vs-node offset (typically 0-5m) without
    merging distinct facilities (two outhouses at a trailhead are
    usually 15m+ apart). The O(n²) cost is negligible at 5-50 POIs per
    type.

    Logs a one-line count of collapsed duplicates.
    """
    DEDUP_M = 10.0
    # Everything else (trail_marker, feature) can legitimately have
    # distinct instances <10m apart.
    DEDUP_TYPES = {"toilet", "drinking_water", "bicycle_repair_station"}
    out = []
    collapsed = 0
    for f in features:
        ptype = f["properties"].get("poi_type")
        lng, lat = f["geometry"]["coordinates"]
        merged_into = None
        if ptype not in DEDUP_TYPES:
            out.append(f)
            continue
        for existing in out:
            if existing["properties"].get("poi_type") != ptype:
                continue
            elng, elat = existing["geometry"]["coordinates"]
            if haversine_m(lng, lat, elng, elat) <= DEDUP_M:
                merged_into = existing
                break
        if merged_into is not None:
            for k, v in f["properties"].items():
                if v and not merged_into["properties"].get(k):
                    merged_into["properties"][k] = v
            collapsed += 1
        else:
            out.append(f)
    if collapsed:
        console.detail(
            f"Collapsed {collapsed} duplicate OSM POI(s) within "
            f"{DEDUP_M:.0f}m (typical pattern: amenity tagged on both "
            f"a building way and an entrance node)."
        )
    return out


# Official ITRS exposure level names, shown as the marker's name.
EXPOSURE_LEVEL_NAMES = {
    1: "Normal injury risk",
    2: "High risk of serious injury",
    3: "Life threatening consequences",
    4: "Fatal consequences",
}

# Trail vertices are matched at this many decimals. trails.geojson is written
# at COORD_PRECISION (6, geodesy.py) while Overpass nodes carry 7, so exact
# float equality never holds on the render output; rounding both sides to 6
# (~0.1 m) matches the node to its own vertex, and only that one.
_VERTEX_KEY_DECIMALS = 6


def _vertex_key(lon, lat):
    return (round(lon, _VERTEX_KEY_DECIMALS), round(lat, _VERTEX_KEY_DECIMALS))


def _trail_vertex_names(trails_path):
    """Map every trail vertex to its feature's name, from trails.geojson.

    The trails fetch keeps no node ids, so an exposure node finds its trail by
    coordinate: it is a vertex of the way it rates. itrs-to-osm never tags a
    junction node, but a hand-tagged one can sit where two named trails
    meet, so a shared vertex resolves by a fixed rule rather than file
    order: the trail the vertex is interior to (a trail passing through
    beats one that ends there), then the first name alphabetically.
    Returns {} when the file is unreadable.
    """
    try:
        with open(trails_path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, json.JSONDecodeError):
        return {}
    best = {}  # vertex key -> (rank, name); a higher rank wins, then a lower name
    for feat in data.get("features", []):
        geom = feat.get("geometry") or {}
        coords = geom.get("coordinates") or []
        if geom.get("type") == "LineString":
            lines = [coords]
        elif geom.get("type") == "MultiLineString":
            lines = coords
        else:
            continue
        name = str((feat.get("properties") or {}).get("trail_name") or "").strip()
        for line in lines:
            last = len(line) - 1
            for i, pt in enumerate(line):
                key = _vertex_key(pt[0], pt[1])
                rank = (2 if 0 < i < last else 1) if name else 0
                cur = best.get(key)
                if cur is None or rank > cur[0] or (rank == cur[0] and name < cur[1]):
                    best[key] = (rank, name)
    return {key: name for key, (_rank, name) in best.items()}


def _exposure_features(osm_data, trail_vertices):
    """Point features for the ITRS exposure nodes in osm_data.

    Values below EXPOSURE_POINT_MIN are dropped silently (the design). Values
    that are not an integer in EXPOSURE_POINT_RANGE, and nodes on no map
    trail, are dropped with one note each naming the node ids.
    """
    lo, hi = EXPOSURE_POINT_RANGE
    bad_values = []
    off_trail = []
    out = []
    for element in osm_data.get("elements", []):
        raw = (element.get("tags") or {}).get(EXPOSURE_TAG)
        if raw is None or element.get("type") != "node":
            continue
        try:
            level = int(str(raw).strip())
        except ValueError:
            level = None
        if level is None or not lo <= level <= hi:
            bad_values.append(element["id"])
            continue
        if level < EXPOSURE_POINT_MIN:
            continue
        lon, lat = element["lon"], element["lat"]
        key = _vertex_key(lon, lat)
        if key not in trail_vertices:
            off_trail.append(element["id"])
            continue
        out.append({
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [lon, lat]},
            "properties": {
                "poi_type": "exposure",
                "level": level,
                "name": EXPOSURE_LEVEL_NAMES[level],
                "trail": trail_vertices[key],
                "osm_id": element["id"],
            },
        })
    if bad_values:
        console.note(
            f"{len(bad_values)} exposure point(s) with a value outside {lo}-{hi} "
            f"ignored (node ids {', '.join(str(i) for i in bad_values)})")
    if off_trail:
        # Two causes, which the note cannot tell apart: a trail outside
        # the map's relations (a neighboring system in the bbox, a
        # relation left out on purpose), or a node newer than the cached
        # trail geometry (itrs-to-osm inserts a vertex for a point that
        # lands between existing nodes, which the way lacks until the
        # trails are refetched).
        console.note(
            f"{len(off_trail)} exposure point(s) on no trail of this map "
            f"(node ids {', '.join(str(i) for i in off_trail)}): a trail outside "
            "the map's relations, or nodes newer than the cached trail geometry "
            "(--refresh-trails)")
    return out


def build_pois_geojson(
    osm_data,
    config_parking,
    config_trailheads,
    config_hubs=None,
    config_event_pois=None,
    config=None,
    trail_vertices=None,
):
    """Build the POI GeoJSON from the OSM categories and the config-defined POIs.

    The OSM categories are those fetch_pois_from_osm collects; the config
    supplies parking, trailheads, hubs and event-mode POIs.

    Guideposts and emergency access points are merged into a single
    ``poi_type: "trail_marker"`` category. Nodes tagged as both are
    emitted as a single feature (first tag encountered wins the label
    since the rendering is uniform anyway).

    config_hubs: optional list of curator-supplied trail-hub waypoints
    (named on-trail intersections riders use as wayfinding landmarks).
    Same shape as ``config_trailheads`` but rendered as a separate POI
    type - see runtime ``addHubMarkers`` for the visual treatment.

    config: optional reference to the full per-map config dict. When
    provided, show_* flags gate each POI type at the GeoJSON-emit step
    - a type with show_X: false is excluded from the output entirely,
    so it doesn't appear in counts, search index, or anywhere else
    downstream (not just suppressed from rendering). None means "show
    everything".

    trail_vertices: ``{(lon, lat): trail name}`` from trails.geojson (see
    _trail_vertex_names). ITRS exposure points are built only when the
    config's difficulty_scale is itrs, and only for nodes that sit on a
    vertex of it; None means no trails, so every point is off-trail."""
    cfg = config or {}
    show_markers = cfg.get("show_markers", True)
    show_features = cfg.get("show_features", True)
    show_toilets = cfg.get("show_toilets", True)
    show_drinking_water = cfg.get("show_drinking_water", True)
    show_bicycle_repair_stations = cfg.get("show_bicycle_repair_stations", True)
    show_parking = cfg.get("show_parking", True)
    show_trailheads = cfg.get("show_trailheads", True)
    show_hubs = cfg.get("show_hubs", True)

    features = []

    # Trail markers (guideposts + emergency access points) from OSM
    for element in osm_data.get("elements", []):
        tags = element.get("tags", {})
        if element["type"] == "node":
            lon, lat = element["lon"], element["lat"]
        elif "center" in element:
            lon, lat = element["center"]["lon"], element["center"]["lat"]
        else:
            continue

        is_emergency = tags.get("highway") == "emergency_access_point"
        is_guidepost = (
            tags.get("tourism") == "information" and tags.get("information") == "guidepost"
        )

        if is_emergency or is_guidepost:
            if not show_markers:
                continue
            features.append(
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [lon, lat]},
                    "properties": {
                        "poi_type": "trail_marker",
                        "name": tags.get("name", ""),
                        "ref": tags.get("ref", ""),
                    },
                }
            )
        elif tags.get("tourism") == "attraction":
            if not show_features:
                continue
            features.append(
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [lon, lat]},
                    "properties": {
                        "poi_type": "feature",
                        "name": tags.get("name", ""),
                    },
                }
            )
        elif tags.get("amenity") == "toilets":
            if not show_toilets or not _is_open_amenity(tags, "toilets"):
                continue
            features.append(
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [lon, lat]},
                    "properties": {
                        "poi_type": "toilet",
                        "name": tags.get("name", ""),
                    },
                }
            )
        elif tags.get("amenity") == "drinking_water":
            if not show_drinking_water or not _is_open_amenity(tags, "drinking_water"):
                continue
            features.append(
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [lon, lat]},
                    "properties": {
                        "poi_type": "drinking_water",
                        "name": tags.get("name", ""),
                    },
                }
            )
        elif tags.get("amenity") == "bicycle_repair_station":
            if not show_bicycle_repair_stations or not _is_open_amenity(
                tags, "bicycle_repair_station"
            ):
                continue
            features.append(
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [lon, lat]},
                    "properties": {
                        "poi_type": "bicycle_repair_station",
                        "name": tags.get("name", ""),
                    },
                }
            )

    if cfg.get("difficulty_scale", "imba") == "itrs":
        features.extend(_exposure_features(osm_data, trail_vertices or {}))

    # See _dedup_osm_pois. Curator-supplied POIs are added below this
    # pass; they're hand-entered and don't need it.
    features = _dedup_osm_pois(features)

    # Parking from YAML config
    if show_parking:
        for parking in config_parking:
            plon, plat = parking["coordinates"]
            features.append(
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [plon, plat]},
                    "properties": {
                        "poi_type": "parking",
                        "name": parking.get("name", "Parking"),
                        "directions_url": parking.get("directions_url", ""),
                    },
                }
            )

    # Trailheads from YAML config
    if show_trailheads:
        for trailhead in config_trailheads:
            tlon, tlat = trailhead["coordinates"]
            features.append(
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [tlon, tlat]},
                    "properties": {
                        "poi_type": "trailhead",
                        "name": trailhead.get("name", "Trailhead"),
                        "directions_url": trailhead.get("directions_url", ""),
                    },
                }
            )

    # Trail hubs from YAML config - named on-trail intersections riders
    # use as wayfinding landmarks ("meet me at Bottle Junction"). Distinct
    # POI type from Trailheads because riders can't drive to them: the
    # runtime renders them with the name inline (no popup, no directions
    # link) so the marker IS the signal at a glance.
    if show_hubs:
        for hub in config_hubs or []:
            hlon, hlat = hub["coordinates"]
            features.append(
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [hlon, hlat]},
                    "properties": {
                        "poi_type": "hub",
                        "name": hub.get("name", "Hub"),
                    },
                }
            )

    # Event POIs from the event relation and event_mode.pois. No show_*
    # flag gates them; a group's toggle is the only thing that hides one.
    # Used for race-day fixtures: start / finish, aid stations, support
    # vehicles, etc. Distinct from OSM POIs in that they never get
    # proximity-filtered (they're race fixtures, not bbox-incidental).
    for ep in config_event_pois or []:
        elon, elat = ep["coordinates"]
        properties = {
            "poi_type": "event",
            "name": ep.get("name", "Event"),
            "description": ep.get("description", ""),
            # Whether the popup offers "Get Directions". Off
            # unless the curator asks: see validate_config.
            "directions": ep.get("directions") is True,
        }
        # Written only when set, so a map that uses neither keeps its
        # pois.geojson byte for byte.
        if ep.get("kind") in EVENT_KINDS:
            properties["kind"] = ep["kind"]
        group = group_name(ep.get("group"))
        if group:
            properties["group"] = group
        # A relation point's own colour=, already checked by event_relation.
        if ep.get("color"):
            properties["color"] = ep["color"]
            properties["text_color"] = ep["text_color"]
        features.append(
            {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [elon, elat]},
                "properties": properties,
            }
        )

    return {"type": "FeatureCollection", "features": features}


def fetch_pois(config_or_path, output_path, cache_dir="cache", refresh=False):
    """Main entry point: fetch POIs and write GeoJSON.

    ``refresh=True`` (build.py --refresh / --refresh-pois) bypasses cached Overpass
    responses for this map's queries without touching the shared
    cache directory's other entries.
    """
    config = config_or_path if isinstance(config_or_path, dict) else load_config_for_fetch(config_or_path)
    # Already done in a build; a standalone run needs the event too.
    resolve_into_config(config)
    bbox = config["bbox"]
    config_parking = config.get("parking", [])
    config_trailheads = config.get("trailheads", [])
    config_hubs = config.get("hubs", [])
    # Not gated by show_*; if event mode is absent the list is just empty
    # and contributes nothing.
    event = config.get("_event")
    config_event_pois = (points_as_pois(event) if event else []) + (
        (config.get("event_mode") or {}).get("pois") or [])

    osm_file = config.get("osm_file")
    # Exposure points exist only on ITRS maps; the scale is their gate.
    itrs = config.get("difficulty_scale", "imba") == "itrs"
    # Whether any standard (show_*-gated) category is on at all.
    standard = any(config.get(k, True) for k in POI_SHOW_FLAGS)

    if osm_file:
        console.step(f"Loading POIs for {config['name']} from {osm_file}...", detail=True)
    else:
        console.step(f"Fetching POIs for {config['name']}...", detail=True)
    console.detail(f"Bbox: {bbox}")
    # Discard outcomes from any earlier query so the summary below describes this fetch only.
    drain_outcomes()

    if osm_file:
        from osm_parser import extract_pois, parse_osm_file

        # load_config has already made osm_file absolute against the config dir.
        parsed = parse_osm_file(osm_file)
        osm_data = extract_pois(parsed, bbox, itrs=itrs,
                                exclude=event["all_member_ids"] if event else None)
    elif not standard and not itrs:
        # Reached only for event POIs, which come from the config: with
        # every layer off there is nothing to ask Overpass for.
        osm_data = {"elements": []}
    else:
        osm_data = fetch_pois_from_osm(bbox, cache_dir, refresh=refresh, itrs=itrs,
                                       standard=standard)

    # Count by type - guideposts + emergency access points are merged
    # into a single "markers" bucket.
    marker_count = sum(
        1
        for e in osm_data.get("elements", [])
        if e.get("tags", {}).get("highway") == "emergency_access_point"
        or (
            e.get("tags", {}).get("tourism") == "information"
            and e.get("tags", {}).get("information") == "guidepost"
        )
    )
    feature_count = sum(
        1
        for e in osm_data.get("elements", [])
        if e.get("tags", {}).get("tourism") == "attraction"
        and e.get("tags", {}).get("highway") != "emergency_access_point"
    )
    elements = osm_data.get("elements", [])
    toilet_count = sum(1 for e in elements if _is_open_amenity(e.get("tags", {}), "toilets"))
    water_count = sum(1 for e in elements if _is_open_amenity(e.get("tags", {}), "drinking_water"))
    repair_count = sum(
        1 for e in elements if _is_open_amenity(e.get("tags", {}), "bicycle_repair_station")
    )
    console.detail(
        f"Found {marker_count} trail markers (guideposts + emergency access points) in OSM"
    )
    console.detail(f"Found {feature_count} features (tourism=attraction) in OSM")
    console.detail(f"Found {toilet_count} toilets (amenity=toilets) in OSM")
    console.detail(f"Found {water_count} drinking-water sources (amenity=drinking_water) in OSM")
    console.detail(
        f"Found {repair_count} bicycle repair stations (amenity=bicycle_repair_station) in OSM"
    )
    console.detail(f"Config defines {len(config_parking)} parking areas")
    console.detail(f"Config defines {len(config_trailheads)} trailheads")
    console.detail(f"Config defines {len(config_hubs)} trail hubs")
    if config_event_pois:
        console.detail(f"Event mode has {len(config_event_pois)} event POI(s)")

    # Warn when show_* is enabled but no data exists for that POI type
    if config.get("show_markers", True) and marker_count == 0:
        console.note(
            "show_markers is enabled but no guideposts or emergency access points found in data",
            detail=True,
        )
    if config.get("show_features", True) and feature_count == 0:
        console.note(
            "show_features is enabled but no tourism=attraction nodes found in data", detail=True)
    if config.get("show_toilets", True) and toilet_count == 0:
        console.note(
            "show_toilets is enabled but no amenity=toilets nodes or ways found in data",
            detail=True)
    if config.get("show_drinking_water", True) and water_count == 0:
        console.note(
            "show_drinking_water is enabled but no amenity=drinking_water nodes or ways "
            "found in data",
            detail=True,
        )
    if config.get("show_bicycle_repair_stations", True) and repair_count == 0:
        console.note(
            "show_bicycle_repair_stations is enabled but no amenity=bicycle_repair_station "
            "nodes or ways found in data",
            detail=True,
        )
    if config.get("show_parking", True) and len(config_parking) == 0:
        console.note("show_parking is enabled but no parking areas defined in config", detail=True)
    if config.get("show_trailheads", True) and len(config_trailheads) == 0:
        console.note("show_trailheads is enabled but no trailheads defined in config", detail=True)
    if config.get("show_hubs", True) and len(config_hubs) == 0:
        console.note("show_hubs is enabled but no hubs defined in config", detail=True)

    geojson = build_pois_geojson(
        osm_data,
        config_parking,
        config_trailheads,
        config_hubs=config_hubs,
        config_event_pois=config_event_pois,
        config=config,
        # build.py writes trails.geojson before this stage; nothing to match
        # against only when this runs standalone ahead of a trails build.
        trail_vertices=(
            _trail_vertex_names(os.path.join(os.path.dirname(output_path), "trails.geojson"))
            if itrs else None),
    )
    console.detail(f"Generated {len(geojson['features'])} POI features")

    os.makedirs(os.path.dirname(output_path) or ".", exist_ok=True)
    with open(output_path, "w", encoding="utf-8") as f:
        json.dump(geojson, f, separators=(",", ":"))

    size_kb = os.path.getsize(output_path) / 1024
    console.detail(f"Wrote {output_path} ({size_kb:.1f} KB)")
    source = f"from {os.path.basename(osm_file)}" if osm_file else describe_outcomes(
        drain_outcomes())
    console.summary(f"POIs: {len(geojson['features'])} features ({source})")
    return geojson


if __name__ == "__main__":
    parser = cli.config_output_parser("Fetch points of interest from OpenStreetMap via Overpass.")
    cli.add_cache_dir_arg(parser)
    args = parser.parse_args()
    console.set_verbosity(verbose=True)

    config = load_config_for_fetch(args.config)
    output = args.output or cli.repo_path("build", config["slug"], "pois.geojson")
    fetch_pois(config, output, args.cache_dir)
