"""Runtime config injection + template/asset assembly.

Builds the CONFIG object the browser app reads (CONFIG_SPEC drives the
straightforward keys; routes / about / logo / etc. get custom handling),
substitutes it into the templates, and copies processed assets (logo,
icons, fonts, sprites) into the build output.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import urllib.parse
from datetime import datetime
from html import escape as _html_escape

import console
from colors import FRAMEWORK_DEFAULT_ACCENT
from enrichment import resolve_color_modes
from event_mode import _apply_event_mode_to_relations
from event_relation import event_groups, has_points, has_shapes
from font_trimmer import (
    check_webfont_coverage,
    collect_text_from_config,
    collect_text_from_geojson,
    copy_trimmed_fonts,
)
from generate_icons import generate_icons
from inject_clip_arrow import inject_clip_arrow
from logo import (
    DEFAULT_BRAND_CORNER_RATIO,
    aspect_mismatch,
    brand_logo_heights,
    logo_output_filename,
    process_logo,
    resolve_icon_source,
    resolve_logo_dark_source,
    resolve_logo_source,
)
from osm_parser import plain_css_color
from pmtiles_util import EXTRACT_MINZOOM
from validate_config import (
    DEFAULT_FIRST_VISIT_LAYERS,
    DEFAULT_VISIBLE_LAYERS,
    RATING_RANGES,
    VALID_DAYS,
    match_day_token,
)

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))


# Every filename copy_assets can write for a brand or sponsor logo.
_LOGO_FILE_RE = re.compile(r"logo(-\d+)?(-dark)?\.(svg|webp)")


def ship(config, *rel_paths):
    """Record output paths this build produced for the map to use.

    The service worker precaches and hashes only what is recorded here,
    never whatever else sits in output_dir: the orchestrator writes its
    own files there after the engine runs (social card, poster, QR), and
    a file an earlier build wrote but this one did not would otherwise
    ship forever. A path ending in "/" claims the whole directory, which
    is right only for directories the build clears before writing.
    """
    config.setdefault("_shipped", set()).update(rel_paths)

# The rating ranges the runtime can draw a glyph for live in
# validate_config.RATING_RANGES (IMBA 0-5, ITRS difficulty 1-5), mirroring the
# scheme table in templates/app.js. ITRS exposure is not a way rating: it
# arrives as POI nodes and is summarized in CONFIG.exposureLevels below. The
# scan below uses the ranges to reject out-of-range tag values from
# CONFIG.difficultyRatings so the key strip never asks the runtime for a glyph
# that doesn't exist. Keep in step with app.js if a rating set ever changes.

# Protomaps ships five basemap sprite flavors, but templates/app.js only ever
# requests two (see basemapFlavor()). The other three are ~80 KB per map of
# atlas that no code path can reach - and because the service worker precaches
# all of sprites/, that was bandwidth every rider spent, not just server disk.
#
# DRIFT WARNING, in both directions:
#   * Adding a flavor to basemapFlavor() in app.js REQUIRES adding it to
#     _SPRITE_FLAVORS_USED here. Otherwise the atlas 404s at runtime and the
#     basemap loses every icon - offline, permanently.
#   * This is a DROP-list, not a keep-list: a file whose name doesn't match a
#     known flavor is always copied. So a new upstream flavor ships unused
#     (harmless, caught at the next size review) rather than some needed file
#     being silently dropped.
_SPRITE_FLAVORS_USED = ("light", "dark")
_SPRITE_FLAVORS_ALL = ("light", "dark", "grayscale", "black", "white")


def _unused_sprite_files(directory, names):
    """`shutil.copytree` ignore hook: skip atlases for unrequested flavors.

    Sprite files are named ``<flavor>[@2x].{png,json}``. Directories always
    pass through so the version subdirectory is still walked.
    """
    drop = set()
    for name in names:
        if not os.path.isfile(os.path.join(directory, name)):
            continue
        flavor = name.split(".", 1)[0].split("@", 1)[0]
        if flavor in _SPRITE_FLAVORS_ALL and flavor not in _SPRITE_FLAVORS_USED:
            drop.add(name)
    return drop


def _engine_app_version():
    """Return the engine's app version as ("<count>", "YYYY-MM-DD").

    <count> is the repo's commit count as of the last commit that touched
    templates/ or scripts/vendor_libs.py (the shipped app code and the
    pinned libraries it runs on), and the date is that commit's commit
    date. Keying off those paths rather than HEAD means the version
    only advances when the app a rider runs actually changes - a
    scripts-only engine commit leaves every map's app.js bytes (and
    therefore the content-hashed CACHE_VERSION) untouched, so installed
    riders aren't forced through a full re-precache for deploys that
    changed nothing they run. Both values are derived from git history,
    not wall clock or mtimes, so rebuilds stay deterministic.

    Returns ("", "") when the version can't be determined (no git binary,
    or a .git-less tree such as a tarball download of the public repo);
    the About modal omits its version line in that case and the build
    proceeds normally.
    """
    root = os.path.dirname(SCRIPTS_DIR)

    def _git(*args):
        proc = subprocess.run(
            ["git", "-C", root, *args],
            capture_output=True,
            text=True,
            timeout=10,
        )
        return proc.stdout.strip() if proc.returncode == 0 else ""

    try:
        commit, _, date = _git(
            "log", "-1", "--format=%H|%cs", "--", "templates/", "scripts/vendor_libs.py"
        ).partition("|")
        if not (commit and date):
            return "", ""
        count = _git("rev-list", "--count", commit)
        if not count.isdigit():
            return "", ""
        return count, date
    except (OSError, subprocess.SubprocessError):
        return "", ""


# Declarative config spec: (yaml_key, js_key, default).
# Hoisted to module scope so validate_config.py's `--check-spec` drift
# lint can import it. Simple entries flow through `inject_config_into
# _template` automatically; the keys with custom logic (routes,
# directionSchedules, defaultTrailColor,
# about, logoUrl) are handled in a separate block right after the
# loop and intentionally do NOT appear in CONFIG_SPEC. The set
# `validate_config.HANDLED_SPECIALLY` lists those YAML keys so the
# drift lint accepts the omission.
#
# Most `show_*` fields gate build-time data: a false one leaves that
# layer's data out of the map. show_trails, show_difficulty,
# show_direction_arrows and show_current_trail are runtime gates that
# hide map layers and UI instead.
CONFIG_SPEC = [
    # Identity
    ("name", "name", None),
    ("slug", "slug", None),
    ("title", "title", None),
    # View geometry: `bbox` frames the initial view, `pan_bbox` (derived
    # from `bbox` + `pan_padding`) drives maxBounds.
    ("bbox", "bbox", None),
    ("pan_bbox", "panBbox", None),
    # Build-time data gates. `show_markers` covers guideposts and
    # emergency access points, which render identically.
    ("show_markers", "showMarkers", True),
    ("show_features", "showFeatures", True),
    ("show_parking", "showParking", True),
    ("show_trailheads", "showTrailheads", True),
    ("show_hubs", "showHubs", True),
    ("show_toilets", "showToilets", True),
    ("show_drinking_water", "showDrinkingWater", True),
    ("show_bicycle_repair_stations", "showBicycleRepairStations", True),
    ("show_terrain", "showTerrain", True),
    ("show_difficulty", "showDifficulty", True),
    ("difficulty_scale", "difficultyScale", "imba"),
    # Meters from the nearest visible trail within which a trail-marker
    # or feature POI renders. 50 surfaces typical `tourism=attraction`
    # features (often 10-50 m off-trail); ~75 m+ risks bbox-incidental
    # POIs.
    ("poi_proximity_m", "poiProximityMeters", 50),
    # False hides the Trails Finder section and the Trails Labels option,
    # for maps where routes and trails overlap heavily. Routes always
    # show.
    ("show_trails", "showTrails", True),
    # False places no arrows on any oneway trail and hides the Options
    # toggle row, even if `direction_arrows` is in `forced_visible`
    # (the show gate wins).
    ("show_direction_arrows", "showDirectionArrows", True),
    # False drops the "You are on" chip and the on-trail glow that ride
    # Locate, and hides their Options row.
    ("show_current_trail", "showCurrentTrail", True),
    # Display
    # Default "none" gives a first visit a clean map; the rider opts into
    # labels via the Labels control.
    ("default_labels", "defaultLabels", "none"),
    # Labels mode lock ("routes" / "trails" / "none"): hides the Labels
    # control and ignores the rider's persisted choice. Default "" rather
    # than None, because None is the "required key" sentinel for
    # inject_config_into_template's loop; the runtime treats "" as unset.
    ("forced_labels", "forcedLabels", ""),
    # First-visit color scheme: "light" / "dark" / "auto" (resolves
    # prefers-color-scheme). The rider's stored choice wins afterward.
    # Also injected into the inline <head> bootstrap script so first
    # paint already has the right scheme.
    ("default_color_scheme", "defaultColorScheme", "light"),
    # True for monochrome logos that need inverting on the dark sheet.
    ("invert_logo_dark", "invertLogoDark", False),
    ("color_by", "colorBy", "route"),
    # False: the bottom-right panel is a Search button alone. For a trail
    # system whose relations are the trails themselves (Copper Harbor:
    # 75), a key that lists every one is a wall; search still finds them.
    ("route_key", "routeKey", True),
    # Also a build-time gate (compute_route_stats.py writes per-route
    # distance_m). A difficulty map sums per-rating distances at runtime,
    # so the runtime needs the flag itself.
    ("show_distance", "showDistance", True),
    ("suppress_basemap_pois", "suppressBasemapPois", True),
    ("suppress_basemap_oneway_arrows", "suppressBasemapOnewayArrows", False),
    # Marker colors flow to CSS custom properties on :root, so the
    # peek-bar swatch, the on-map marker and the popup badge stay in
    # lockstep.
    ("marker_color", "markerColor", "#795548"),
    ("marker_text_color", "markerTextColor", "white"),
    ("marker_border_color", "markerBorderColor", "white"),
    ("marker_shape", "markerShape", "box"),
    ("parking_color", "parkingColor", "#2980b9"),
    ("parking_text_color", "parkingTextColor", "white"),
    ("parking_border_color", "parkingBorderColor", "white"),
    ("trailhead_color", "trailheadColor", "#27ae60"),
    ("trailhead_text_color", "trailheadTextColor", "white"),
    ("trailhead_border_color", "trailheadBorderColor", "white"),
    ("hub_color", "hubColor", "#f39c12"),
    ("hub_text_color", "hubTextColor", "white"),
    ("hub_border_color", "hubBorderColor", "white"),
    ("feature_color", "featureColor", "#8e44ad"),
    ("feature_ring_color", "featureRingColor", "#ffffff"),
]


# Punctuation a browser leaves unescaped when it serializes a URL path
# (beyond the letters, digits and "_.-~" that quote() always keeps).
_URL_PATH_SAFE = "/!$&'()*+,;=:@[]|"


def url_path(rel_path):
    """A shipped file's path as the URL the page and the service worker use.

    The Cache API matches on the serialized URL, so every request for a
    file must spell it the way its precache entry does. That takes two
    things. The result is what a browser makes of the raw path, because
    MapLibre asks for "light@2x.png" and "Noto Sans Regular/0-255.pbf"
    by their raw names: escaping "@" or "(" here would name a different
    cache key, and the file would miss the cache offline although it
    was precached. And "#", "?" and "%" are escaped, which a browser
    would read as a fragment, a query or an escape, so a filename may
    carry them.
    """
    return urllib.parse.quote(rel_path, safe=_URL_PATH_SAFE)


def gpx_download_entries(config):
    """Resolve event_mode.gpx.routes into [(src_path, basename, meta)].

    Single source of truth for the GPX-download pipeline: copy_assets
    copies src → gpx/<basename> in the build output, and
    inject_config_into_template emits each meta dict ({name, url}) as
    CONFIG.gpxDownloads. Filenames are preserved verbatim so riders get
    a file identical - name included - to one distributed by the
    event's official source; the url is that path through url_path, the
    spelling the service worker precaches it under. Entries are assumed
    validated (validate_config._validate_event_gpx) and paths resolved
    to absolute (build.load_config).
    """
    em = config.get("event_mode") or {}
    gpx = em.get("gpx") if isinstance(em, dict) else None
    out = []
    for entry in (gpx or {}).get("routes") or []:
        if not isinstance(entry, dict):
            continue
        src = entry.get("file")
        name = entry.get("name")
        if not src or not name:
            continue
        base = os.path.basename(src)
        out.append((src, base, {"name": name, "url": url_path("gpx/" + base)}))
    return out


def _normalize_days(days_in, error_label):
    """Return the canonical day tokens in days_in, sorted and de-duplicated;
    exit naming error_label on an unknown token."""
    days_norm = []
    for d in days_in or []:
        match = match_day_token(d)
        if match is None:
            console.error(
                f"{error_label} contains unknown day token {d!r}; "
                f"valid: {sorted(VALID_DAYS)}"
            )
            sys.exit(1)
        days_norm.append(match)
    return sorted(set(days_norm))


def _resolve_direction_schedules(config, routes, trails_geojson):
    """Return ``(schedules, ignored)``, both {route_id: {"reverse_days": [...]}}.

    ``schedules`` holds every OSM route with a non-empty effective direction
    schedule. ``ignored`` holds the ones a schedule would have reached if
    they were not directed: a course is ridden one way on every day. Warns
    about each of those that per_route names, itself or through a
    super-relation; a system-wide rule names no route.
    """
    # Direction schedule controls when ways tagged oneway=yes/-1/reversible
    # have their arrows rotated 180° (day-of-week alternation). Single
    # hierarchical key with two parts:
    #
    #   direction_schedule:
    #     reverse_days: [...]    # system-wide default for every route
    #     per_route:             # per-relation overrides (optional)
    #       <rel_id>:
    #         reverse_days: [...]
    #
    # An explicit per-route entry always wins, even if its reverse_days is
    # empty - that's the way to opt one route out of the system-wide
    # default. Relations NOT mentioned under per_route fall back to the
    # default.
    #
    # Relations are just the grouping handle here: a schedule turns the
    # arrows of a relation's one-way member ways. A directed relation
    # (oneway=yes) has its own riding order, so it takes no schedule.
    #
    # Day-token vocabulary (weekdays + even_days/odd_days parity tokens,
    # accept-prefix matching, canonical snake_case emitted into
    # CONFIG.directionSchedules) is shared with the validator via
    # validate_config.match_day_token - single source of truth, so the
    # injector can't accept a token the validator rejects or vice versa.

    # Pull the schedule block. Both halves are optional; an absent
    # block means no rotation anywhere on the map.
    sched_block = config.get("direction_schedule") or {}

    # System-wide default. Stored as None when unset OR when explicitly
    # set with empty reverse_days (degenerate; treated the same as unset).
    def_sched_days = _normalize_days(
        sched_block.get("reverse_days"),
        "direction_schedule.reverse_days",
    )
    def_sched_norm = {"reverse_days": def_sched_days} if def_sched_days else None

    # Per-relation overrides. Two-pass processing so super-relation
    # entries (auto-expanded via metadata.super_relation_expansions)
    # propagate to children, but explicit per-child entries always win:
    #   Pass 1 - process every entry whose key is a LEAF (or absent
    #            from the expansion table). These take precedence.
    #   Pass 2 - process super-relation entries, fanning out to
    #            children only if the child wasn't already set in
    #            Pass 1.
    # This lets a curator write `per_route: { 99999999: { reverse_days:
    # [] } }` for a whole second trail system that doesn't reverse,
    # while still individually overriding one of its child routes if
    # needed.
    super_expansions = trails_geojson.get("metadata", {}).get("super_relation_expansions", {}) or {}
    per_route_raw = sched_block.get("per_route") or {}
    sched_processed = {}

    # Pass 1: explicit leaves and any keys not in the expansion table.
    deferred_supers = []
    for rel_id, spec in per_route_raw.items():
        rel_id_str = str(rel_id)
        if rel_id_str in super_expansions:
            deferred_supers.append((rel_id, spec))
            continue
        days = _normalize_days(
            (spec or {}).get("reverse_days"),
            f"direction_schedule.per_route[{rel_id}].reverse_days",
        )
        # Even an empty list is recorded - that's how a user opts a single
        # route out of the system-wide default.
        sched_processed[int(rel_id)] = {"reverse_days": days}

    # Pass 2: super-relations fan out to children (without clobbering
    # an explicit per-child entry from Pass 1).
    for rel_id, spec in deferred_supers:
        days = _normalize_days(
            (spec or {}).get("reverse_days"),
            f"direction_schedule.per_route[{rel_id}].reverse_days",
        )
        for child_id in super_expansions[str(rel_id)]:
            child_int = int(child_id)
            if child_int not in sched_processed:
                sched_processed[child_int] = {"reverse_days": days}

    # Resolve the effective schedule for each route: per-relation override if
    # present (whether empty or not), else the default if any.
    def effective_schedule(rel_id):
        if rel_id in sched_processed:
            return sched_processed[rel_id]
        return def_sched_norm  # None if no default set

    effective_schedules = {}
    ignored = {}
    for route_id_str, route_info in routes.items():
        # Custom routes have non-numeric string ids and no direction
        # schedules. Skip them so int() doesn't blow up.
        if route_info.get("isCustom"):
            continue
        rid = int(route_id_str)
        eff = effective_schedule(rid)
        if not (eff and eff.get("reverse_days")):
            continue
        if route_info.get("directed"):
            ignored[rid] = eff
            # Here and not in the fetch, so that a build that reuses the
            # trails base says it too.
            if rid in sched_processed:
                console.warn(f"{route_info['name']} ({rid}) is tagged oneway=yes, "
                             "so its direction_schedule entry is ignored")
            continue
        effective_schedules[rid] = eff
    return effective_schedules, ignored


def _check_reversible_ways_scheduled(trails_geojson, effective_schedules, ignored_schedules,
                                     routes):
    """Exit with a curator-facing error when no direction schedule covers an
    oneway=reversible way.

    A schedule that a directed route ignores (``ignored_schedules``) covers
    only a way whose routes are all directed. An ordinary route draws the
    way's own arrows, and nothing would turn those.
    """
    # Validate oneway=reversible features against the resolved schedules.
    # This is the only home of the check: it runs on every build, so a
    # config edit that drops a schedule fails the build even when the
    # trails were not refetched.
    if trails_geojson and trails_geojson.get("features"):
        # scheduled_ids is compared against feature `shared_routes`, which are
        # stringified in the enriched GeoJSON. Stringify the keys to match.
        scheduled_ids = set(str(k) for k in effective_schedules.keys())
        ignored_ids = set(str(k) for k in ignored_schedules)
        directed_ids = {str(k) for k, info in routes.items() if info.get("directed")}
        ignored_in_vain = False
        unscheduled = []  # list of (way_id, parent_route_ids)
        seen = set()
        for feat in trails_geojson["features"]:
            props = feat.get("properties", {})
            if props.get("oneway") != "reversible":
                continue
            parents = set(props.get("shared_routes") or [])
            if parents & scheduled_ids:
                continue
            if parents & ignored_ids:
                if parents <= directed_ids:
                    continue
                ignored_in_vain = True
            for wid in props.get("way_ids") or []:
                if wid in seen:
                    continue
                seen.add(wid)
                unscheduled.append((wid, sorted(parents)))
        if unscheduled:
            lines = [
                "Found oneway=reversible way(s) without a direction",
                "         schedule covering them. Reversible trails change",
                "         direction by schedule and cannot render correctly",
                "         without one.",
                "",
                "         Either set a system-wide schedule that covers every route:",
                "",
                "           direction_schedule:",
                "             reverse_days: [tuesday, thursday, saturday]",
                "",
                "         …or schedule the specific parent relation:",
                "",
                "           direction_schedule:",
                "             per_route:",
                "               <relation_id>:",
                "                 reverse_days: [tuesday, thursday, saturday]",
                "",
            ]
            if ignored_in_vain:
                lines += [
                    "         A directed route (a relation tagged oneway=yes) ignores its schedule.",
                    "         If a way is also on an ordinary route, schedule that route.",
                    "",
                ]
            lines.append("         Offending ways (way_id → parent relation IDs):")
            for way_id, parents in unscheduled[:20]:
                lines.append(
                    f"           https://www.openstreetmap.org/way/{way_id}  →  {parents}"
                )
            if len(unscheduled) > 20:
                lines.append(f"           ... and {len(unscheduled) - 20} more")
            console.error("\n".join(lines))
            sys.exit(1)


def _trail_census(config, trails_geojson, modes):
    """How many trail segments draw in each color source, for the
    basemap, which picks its ground against the trail colors
    (basemapGround in app.js).

    The app builds its style before trails.geojson has loaded, so the
    counts have to be in CONFIG. Only counts: the colors themselves are
    resolved in the app, by the functions that draw the lanes, so the
    rating palette and the override rules live in one place.

    `routes` counts a route-mode relation's segments under its id.
    `ratings` counts a difficulty-mode relation's segments under the
    way's raw rating value (the app decides whether it is on the scale),
    and `unrated` those with none. A way under several difficulty-mode
    relations draws one rating lane, so its copies share one count.
    """
    scale = config.get("difficulty_scale", "imba")
    prop = next(iter(RATING_RANGES.get(scale, RATING_RANGES["imba"])))
    by_route, by_rating, unrated = {}, {}, 0.0

    def is_route(rid):
        return modes.get(str(rid)) == "route"

    for f in (trails_geojson.get("features") or []) if trails_geojson else []:
        props = f.get("properties") or {}
        rid = str(props.get("route_id"))
        if is_route(rid):
            by_route[rid] = by_route.get(rid, 0) + 1
            continue
        sharing = sum(1 for other in props.get("shared_routes") or [] if not is_route(other))
        weight = 1 / max(1, sharing)
        raw = props.get(prop)
        if isinstance(raw, float) and raw.is_integer():
            raw = int(raw)
        if raw is None or isinstance(raw, bool) or str(raw) == "":
            unrated += weight
        else:
            by_rating[str(raw)] = by_rating.get(str(raw), 0) + weight
    # Rounded so float noise in the thirds and halves cannot change
    # app.js bytes between two builds of the same data.
    return {
        "routes": dict(sorted(by_route.items())),
        "ratings": {k: round(v, 3) for k, v in sorted(by_rating.items())},
        "unrated": round(unrated, 3),
    }


def inject_config_into_template(template_content, config, trails_geojson):
    """Replace the CONFIG placeholder in templates with actual config data."""
    # Extract route metadata from the trails GeoJSON
    routes = {}
    if trails_geojson and "metadata" in trails_geojson:
        routes = trails_geojson["metadata"].get("routes", {})

    # Event-mode pre-pass on the relations side. Synthesizes
    # relation_colors and dashed_relations entries for every
    # non-featured OSM route so the override loop below applies the
    # background style. No-op when event_mode is absent. Curator's
    # explicit per-relation entries WIN.
    _apply_event_mode_to_relations(config, trails_geojson)

    effective_schedules, ignored_schedules = _resolve_direction_schedules(
        config, routes, trails_geojson)
    _check_reversible_ways_scheduled(
        trails_geojson, effective_schedules, ignored_schedules, routes)

    # Apply route overrides (color, dash) in a single pass. YAML keys
    # keep their original "relation" names since they take OSM
    # relation IDs as input; the values populate route info on the JS
    # side. (winter_relations is consumed earlier, in enrichment's
    # bucket-flag pass - the runtime reads bucket flags, not a
    # per-route season field.)
    relation_colors = config.get("relation_colors") or {}
    dashed_relations = config.get("dashed_relations") or {}

    # A custom or inline event route's `oneway` says how the route is ridden,
    # as oneway=yes does on a relation, and nothing about the trail under it.
    # Read from the features and not the config, since event mode takes it
    # off the routes that are to have no arrows.
    directed_lines = {
        f["properties"]["route_id"] for f in (trails_geojson or {}).get("features") or []
        if f["properties"].get("isCustom") and f["properties"].get("oneway")
    }

    for route_id_str, route_info in routes.items():
        # Custom routes carry their own style + flags (set at enrichment
        # time) and don't participate in the int-keyed OSM overrides.
        if route_info.get("isCustom"):
            # Still normalize dashed to a concrete value so the runtime
            # can assume the field is present.
            if "dashed" not in route_info:
                route_info["dashed"] = False
            if route_id_str in directed_lines:
                route_info["directed"] = True
            continue

        route_id = int(route_id_str)

        # The runtime reads neither; enrichment has already turned
        # `seasonal` into the bucket flags.
        route_info.pop("ref", None)
        route_info.pop("seasonal", None)

        # Color override
        color_override = relation_colors.get(route_id)
        if color_override:
            route_info["colour"] = color_override
        elif "colour" in route_info:
            # Also checked here: a cached trails snapshot predates the
            # check in relation_info and is reused without a refetch.
            route_info["colour"] = plain_css_color(route_info["colour"])
            # An event course whose colour= the build turned down draws
            # as a route with no colour tag does.
            if route_id in (config.get("_event_uncolored") or ()):
                route_info["colour"] = None

        # Dash pattern override
        raw = dashed_relations.get(route_id)
        if raw:
            if isinstance(raw, list):
                route_info["dashed"] = raw
            elif isinstance(raw, dict):
                route_info["dashed"] = raw.get("pattern", [2, 2])
                if raw.get("cap"):
                    route_info["dashCap"] = raw["cap"]
                if raw.get("colors"):
                    route_info["dashColors"] = raw["colors"]
            else:
                route_info["dashed"] = False
        else:
            route_info["dashed"] = False

        # The runtime tapes the stretches such a route shares with a course.
        no_preride = config.get("_no_preride")
        if no_preride and route_id in no_preride["routes"]:
            route_info["noPreride"] = True
            route_info["tapeColors"] = no_preride["colors"]
            if route_id in no_preride["tape_lanes"]:
                # The colors stand for the route everywhere, over a tag or
                # a relation_colors entry, as a dash's own colors do.
                route_info["colour"] = no_preride["colors"][0]
                if no_preride["colors"][0] != no_preride["colors"][1]:
                    route_info["tapeLane"] = True

        # Mark routes that have an effective direction schedule (per-relation
        # override or system-wide default) so the runtime can find them quickly
        # without scanning the schedule map.
        if route_id in effective_schedules:
            route_info["hasDirectionSchedule"] = True

    config_obj = {}
    for yaml_key, js_key, default in CONFIG_SPEC:
        if default is None:
            config_obj[js_key] = config[yaml_key]  # required keys
        else:
            config_obj[js_key] = config.get(yaml_key, default)

    # Each route (custom routes included) carries its resolved color mode,
    # so the runtime reads CONFIG.routes[id].colorBy and never resolves
    # lists or super-relations itself.
    modes = resolve_color_modes(
        config,
        routes.keys(),
        trails_geojson.get("metadata", {}).get("super_relation_expansions") if trails_geojson else None,
    )
    for rid, info in routes.items():
        info["colorBy"] = modes[str(rid)]

    # With no route-mode relation the trail name is the only name there
    # is (no route to label instead), so an unset default_labels shows it
    # on a first visit. A map with any route-mode relation keeps the
    # "none" default set above. A map with no routes at all reads its
    # default mode, so a config-only test sees the same rule.
    has_route_mode = "route" in modes.values() if routes else config.get("color_by", "route") == "route"
    # An event map's unset default_labels reads as "routes", so the featured
    # course is named on a first visit as it was when event mode locked the
    # mode. Checked last so it wins over the no-route-mode rule; the
    # validator keeps the two from meeting today.
    if "default_labels" not in config:
        if config.get("event_mode"):
            config_obj["defaultLabels"] = "routes"
        elif not has_route_mode:
            config_obj["defaultLabels"] = "trails"

    # Keys with custom logic
    config_obj["routes"] = routes
    config_obj["trailCensus"] = _trail_census(config, trails_geojson, modes)
    config_obj["directionSchedules"] = {
        # JSON object keys must be strings; the runtime parses them to Number.
        # We emit the *resolved* per-route schedules (default expanded out for
        # every route it applies to, with per-relation overrides honored) so
        # the runtime doesn't need to know about the default/override layering.
        str(rel_id): spec
        for rel_id, spec in effective_schedules.items()
    }

    # Event-mode runtime hints. The runtime uses these to:
    #   - eventModeActive: gate the always-on event-mode UX changes
    #     (labels only on featured routes and their ways, no
    #     difficulty symbols, only featured routes in the routes panel).
    #   - eventPoiColor: chip background for the always-on event POIs.
    #   - hasEventPois: presence flag so addEventPoiMarkers runs at boot.
    #   - hasEventShapes: whether event.geojson exists, so a map without
    #     one never requests it.
    #   - eventGroups: the groups (infield, course) with anything in them,
    #     in the order of their Options rows.
    em = config.get("event_mode") or {}
    config_obj["eventModeActive"] = bool(em)
    config_obj["eventPoiColor"] = em.get("poi_color", "")
    config_obj["hasEventPois"] = has_points(config)
    config_obj["hasEventShapes"] = has_shapes(config)
    config_obj["eventGroups"] = event_groups(config)
    # gpxDownloads: entries for the GPX download sheet ({name, url}).
    # Empty on maps without event_mode.gpx - the FAB markup is stripped
    # from index.html at build time in that case (see copy_templates),
    # so the runtime only reads this when the FAB exists.
    config_obj["gpxDownloads"] = [meta for _src, _base, meta in gpx_download_entries(config)]
    # default_trail_color: string or object with color/pattern/cap
    dtc = config.get("default_trail_color", "#808080")
    if isinstance(dtc, dict):
        config_obj["defaultTrailColor"] = dtc.get("color", "#808080")
        config_obj["defaultTrailDash"] = dtc.get("pattern", False)
        config_obj["defaultTrailCap"] = dtc.get("cap", "round")
    else:
        config_obj["defaultTrailColor"] = dtc
        config_obj["defaultTrailDash"] = False
        config_obj["defaultTrailCap"] = "round"

    # buildDate answers "when did this map's app last change": the engine
    # templates plus the map's own inputs (config YAML and referenced
    # assets). It is not displayed in About; the website repo's
    # build-pages.py reads it, with dataDate and appVersionDate, for each
    # landing-page card's "Updated" date and the sitemap <lastmod>. OSM
    # data is not an input; dataDate covers that.
    #
    # Derived from input mtimes, NOT datetime.now(): a wall-clock stamp
    # would change app.js bytes on every rebuild, bust the content-hashed
    # CACHE_VERSION and force a full re-precache (up to ~30 MB) on every
    # rider after a no-op deploy.
    templates_dir = os.path.join(os.path.dirname(SCRIPTS_DIR), "templates")
    template_inputs = [
        os.path.join(templates_dir, name)
        for name in ("app.js", "index.html", "style.css", "sw.js")
    ]
    # Map-side inputs, stamped separately as configDate for About's "Map
    # config" row: curation moves independently of the engine (App row)
    # and the OSM fetch (Map data row). Same mtime derivation, and the
    # same fresh-clone caveat, as buildDate.
    map_inputs = [config.get("_config_path")]
    map_inputs += [config.get(k) for k in ("logo", "logo_dark", "icon")]
    for e in config.get("additional_logos") or []:
        map_inputs += [(e or {}).get("path"), (e or {}).get("path_dark")]
    map_inputs += [(e or {}).get("geometry") for e in config.get("custom_routes") or []]

    def _max_mtime_date(paths):
        mtimes = [
            os.path.getmtime(p) for p in paths if isinstance(p, str) and os.path.isfile(p)
        ]
        return (
            datetime.fromtimestamp(max(mtimes)).strftime("%Y-%m-%d %H:%M") if mtimes else ""
        )

    config_obj["buildDate"] = _max_mtime_date(template_inputs + map_inputs)
    config_obj["configDate"] = _max_mtime_date(map_inputs)
    config_obj["dataDate"] = config.get("_data_date", "")
    # Engine app version (bare commit count, commit date), shown in the
    # About modal's App row as "v294 (2026-07-17)". See
    # _engine_app_version for the derivation and why it keys off
    # templates/ and scripts/vendor_libs.py instead of HEAD. Empty strings (git unavailable) make
    # the runtime omit the row.
    config_obj["appVersion"], config_obj["appVersionDate"] = _engine_app_version()
    config_obj["hasClipEndpoints"] = bool(config.get("_has_clip_endpoints"))
    # True when this build's output contains terrain.pmtiles (stashed by
    # build.py after the fetch step). addTerrainLayers skips its HEAD
    # probe when true; when false it still probes, so a directly-driven
    # build that bypasses the stash degrades to the old probe behavior
    # instead of losing hillshade.
    config_obj["hasTerrain"] = bool(config.get("_has_terrain"))
    # Build-time scan for trail-property gates that surface Options
    # toggles. Done at build time (rather than counting placed
    # decorations at runtime) because the first computeDecorations()
    # pass is deferred to map.once('idle', …) for first-paint perf,
    # so a runtime count would race the deferral and read 0 at gate
    # time. Currently scans for:
    #   - any oneway-tagged feature, or any directed route (its arrows
    #     need no tag on the ways) → CONFIG.hasOnewayTrails →
    #     direction-arrow toggle
    #   - any mtb:scale:imba-tagged feature → CONFIG.hasDifficultyTrails
    #     → difficulty toggle
    #   - the SET of in-range imba values → CONFIG.difficultyRatings →
    #     the rating key rendered under the difficulty toggle, so a map
    #     whose trails are all green and blue doesn't advertise double
    #     blacks it has none of.
    #   - split by the way's freeride flag: plain ways fill
    #     difficultyRatings, freeride ways CONFIG.freerideRatings (the
    #     oval glyphs), so a rating whose only ways are freeride never
    #     lists a plain glyph the map doesn't draw.
    #   - on `difficulty_scale: itrs` the scan reads the ITRS keys instead:
    #     difficultyRatings from itrs_difficulty, freerideRatings empty (no
    #     freeride pill on ITRS maps). An IMBA-only way contributes nothing
    #     there. hasBikeOnlyTrails
    #     says whether any way gets the ITRS yellow (bike-only) plate, so the
    #     key strip explains it only when one exists; always false on IMBA
    #     maps, which have no such convention.
    # See setupFloatingChrome() in app.js where these are read.
    #
    # No early exit: the rating set needs every feature, and one pass
    # over already-parsed JSON is cheap next to enrichment's own passes.
    #
    # hasDifficultyTrails stays deliberately looser than the rating set
    # (any non-empty value, in range or not). A map tagged
    # mtb:scale:imba=7 keeps its working toggle; only the key strip goes
    # away, because there's no glyph to show for a rating that isn't one.
    scale = config.get("difficulty_scale", "imba")
    has_oneway = any(info.get("directed") for info in routes.values())
    has_difficulty = False
    ratings = set()
    freeride_ratings = set()
    has_bike_only = False

    def _in_range(raw, prop):
        """The int value of a rating property when it is a drawable one."""
        try:
            n = int(str(raw).strip())
        except (TypeError, ValueError):
            return None
        lo, hi = RATING_RANGES[scale][prop]
        return n if lo <= n <= hi else None

    for f in (trails_geojson.get("features") or []) if trails_geojson else []:
        props = f.get("properties") or {}
        if not has_oneway:
            ow = props.get("oneway")
            if ow in ("yes", True, "-1", "reversible"):
                has_oneway = True
        if scale == "itrs":
            raw_n = props.get("itrs_difficulty")
            # Same rule as IMBA below: any non-empty value keeps the toggle.
            # Exposure alone never does; it has its own toggle.
            if raw_n is not None and str(raw_n).strip():
                has_difficulty = True
            n = _in_range(raw_n, "itrs_difficulty")
            if n is not None:
                ratings.add(n)
            if props.get("bike_only") is True:
                has_bike_only = True
            continue
        imba = props.get("imba_difficulty")
        if imba is not None and str(imba).strip():
            has_difficulty = True
            n = _in_range(imba, "imba_difficulty")
            if n is not None:
                (freeride_ratings if props.get("freeride") is True else ratings).add(n)
    config_obj["hasOnewayTrails"] = has_oneway
    config_obj["hasDifficultyTrails"] = has_difficulty
    config_obj["difficultyRatings"] = sorted(ratings)
    config_obj["freerideRatings"] = sorted(freeride_ratings)
    # Exposure points are POIs, so the levels come from the same parsed
    # pois.geojson as poiCounts (build.py stashes them). The scale gates the
    # Options row; the levels only say which legend entries exist.
    config_obj["exposureLevels"] = sorted(config.get("_exposure_levels") or [])
    config_obj["showExposurePoints"] = scale == "itrs"
    config_obj["hasBikeOnlyTrails"] = has_bike_only
    config_obj["about"] = config.get("about") or None
    # Welcome/Help modal config. Three forms accepted: omitted (None →
    # framework default), false (first-visit auto-open suppressed), or
    # a dict with title/body/show_controls_hint. Distinguish
    # "explicitly false" from "omitted" - `or` would collapse both to
    # None, which the runtime would interpret as "use defaults" and
    # still auto-open.
    #
    # `welcome.body` is the map's one descriptive text. Its ancestor
    # `about.description` was retired when About became a purely
    # technical surface (the validator rejects it with a migration
    # error), so there is no defaulting between keys anymore.
    welcome = config.get("welcome") if "welcome" in config else None
    if welcome is not False:
        # An empty dict means "nothing configured" - emit None so the
        # runtime takes the framework default rather than an object
        # that says nothing.
        welcome = welcome if isinstance(welcome, dict) and welcome else None
    config_obj["welcome"] = welcome
    # default_visible: list of layer names that default to ON for
    # first-visit riders. Four accepted YAML forms:
    #   - omitted (or null): the DEFAULT_FIRST_VISIT_LAYERS set, so a
    #     first-visit rider sees markers, trailheads, hubs, parking,
    #     toilets, water, repair stations, and direction arrows without
    #     opening Options. `features`, `difficulty`, and `emergency`
    #     stay off (map-specific or rare-use, not wayfinding-critical).
    #   - []:      explicit bare-map opt-out, everything off
    #   - "all":   expand to the full layer list
    #   - list:    pass through (validator already checked names)
    # Runtime always sees a list, so isDefaultVisible() can do a
    # plain .includes() check.
    raw_default_visible = config.get("default_visible")
    if raw_default_visible == "all":
        config_obj["defaultVisible"] = sorted(DEFAULT_VISIBLE_LAYERS)
    elif isinstance(raw_default_visible, list):
        config_obj["defaultVisible"] = list(raw_default_visible)
    elif raw_default_visible is None:
        config_obj["defaultVisible"] = sorted(DEFAULT_FIRST_VISIT_LAYERS)
    else:
        config_obj["defaultVisible"] = []
    # forced_visible: list of layer names whose toggle row is hidden
    # AND whose layer is force-rendered ON regardless of LS state /
    # default_visible. Same shape + accepted-name set as
    # default_visible. Runtime checks isForcedVisible(name) before
    # any toggle wiring; matched layers skip the toggle and are
    # rendered visible at boot.
    raw_forced_visible = config.get("forced_visible")
    if raw_forced_visible == "all":
        config_obj["forcedVisible"] = sorted(DEFAULT_VISIBLE_LAYERS)
    elif isinstance(raw_forced_visible, list):
        config_obj["forcedVisible"] = list(raw_forced_visible)
    elif raw_forced_visible is None:
        # Resolved here so the runtime always receives an explicit list.
        # An explicit `forced_visible: []` still means nothing forced.
        config_obj["forcedVisible"] = ["direction_arrows"]
    else:
        config_obj["forcedVisible"] = []
    # Accent palette: resolved at build time (see _accent_palette
    # stash in build.py). The build always produces a 4-value palette -
    # a deep light-mode shade + a lightened dark-mode shade, each with
    # its best on-accent text color - from the logo pick / explicit
    # hex / framework default. app.js sets the four BASE vars on :root
    # and style.css maps --accent / --on-accent per [data-color-scheme],
    # so the accent reads correctly in both schemes.
    accent_palette = config.get("_accent_palette") or {}
    config_obj["accentLight"] = accent_palette.get("light")
    config_obj["accentDark"] = accent_palette.get("dark")
    config_obj["onAccentLight"] = accent_palette.get("onLight")
    config_obj["onAccentDark"] = accent_palette.get("onDark")
    config_obj["linkLight"] = accent_palette.get("link")

    # Per-type POI counts (computed from pois.geojson at build
    # time - see _poi_counts stash). Drives the dynamic Welcome
    # Search line so it only mentions place types actually present
    # on this map.
    config_obj["poiCounts"] = config.get("_poi_counts") or {}

    # Logo: processed in copy_assets() into a normalized `logo.webp`
    # (raster) or `logo.svg` (vector). The shared resolver keeps logoUrl
    # null whenever copy_assets would write no logo file.
    logo_source = resolve_logo_source(config)
    config_obj["logoUrl"] = logo_output_filename(logo_source) if logo_source else None
    # The dark scheme's logo, when the map supplies one: the About modal
    # builds its header image from these two at runtime.
    logo_dark_source = resolve_logo_dark_source(config)
    config_obj["logoDarkUrl"] = (
        logo_output_filename(logo_dark_source, "logo-dark") if logo_dark_source else None
    )

    config_json = json.dumps(config_obj, indent=2)
    return template_content.replace("/*__CONFIG__*/", f"const CONFIG = {config_json};")


def _process_index_html(content, config):
    """Return index.html with its build-time placeholders substituted and
    the marker-delimited blocks this config does not use stripped."""
    # Dynamic page title. `title` is resolved by build.load_config
    # ("{name} Map" unless the curator overrode it). The engine
    # emits it unbranded; a deploying site that wants a brand tail
    # on the <title> appends it in its own post-processing (the
    # trailmaps.app orchestrator does this in inject-og-meta.py),
    # keeping the engine output identical for every consumer.
    page_title = config.get("title") or config.get("name") or "Trail Map"
    title_text = _html_escape(page_title, quote=False)

    # Open Graph + Twitter Card metadata. Always-on (no gate) -
    # benefits search engines and the Share-button preview cards
    # equally. Values are HTML-attribute-escaped to survive
    # quotes / ampersands in trail-system names + descriptions.
    og_title = page_title
    # The map's one descriptive text lives at welcome.body
    # (about.description was retired). `welcome: false` and
    # omitted both leave no prose - fall through to the title.
    welcome_cfg = config.get("welcome")
    welcome_cfg = welcome_cfg if isinstance(welcome_cfg, dict) else {}
    og_description_raw = (welcome_cfg.get("body") or "").strip()
    # First paragraph only (split on the first double-newline);
    # cap at ~200 chars to avoid runaway snippet length in
    # share previews.
    og_description = og_description_raw.split("\n\n", 1)[0].strip()
    if len(og_description) > 200:
        og_description = og_description[:197].rstrip() + "..."
    # If no description configured, fall back to the title so
    # OG previews still have something readable instead of an
    # empty `content=""` attribute.
    if not og_description:
        og_description = og_title
    # html.escape with quote=True turns " into &quot; so the
    # value is safe inside the `content="..."` attribute.
    # (Substituted at the end of this function: see there.)

    # Strip the GPX download FAB + sheet when the map has no
    # event_mode.gpx entries (the common case), so non-event
    # maps carry no dead markup.
    if not gpx_download_entries(config):
        content = re.sub(
            r"\s*<!-- GPX start -->.*?<!-- GPX end -->\n",
            "",
            content,
            flags=re.DOTALL,
        )

    # Brand title - substitute the map's title text into both
    # the alt= on the brand-img (used by screen readers + as a
    # fallback when the image is missing) AND the brand-title
    # span text (shown when no logo is configured at all). Same
    # value as the OG title.
    # (Also substituted at the end of this function.)

    # Brand-img CLS-prevention dimensions. process_logo() stashes
    # the actual written pixel dimensions on config["_brand_img_dims"]
    # (or (None, None) when it couldn't determine them - Pillow
    # missing, SVG without viewBox, etc.). Substitute width/height
    # into the <img> tag when known; otherwise emit the empty
    # string so the tag stays valid HTML and we accept a small
    # CLS hit rather than emit wrong dimensions. The CSS
    # (style.css #brand-img: max-width 200px, max-height 48px,
    # width/height auto) still controls actual render size; the
    # HTML attrs only set the aspect ratio used by the browser
    # to reserve layout box before image bytes arrive.
    #
    # fetchpriority="high" is unconditional in the template - it
    # makes the brand-img the LCP image regardless of whether we
    # could determine dims. Browsers without fetchpriority support
    # ignore the attribute (no regression).
    def _dims_attr(dims):
        w, h = dims or (None, None)
        return f' width="{w}" height="{h}"' if w and h else ""

    # The main logo's height caps for its shape, as custom properties
    # that style.css reads. Unknown dimensions leave the fixed caps.
    def _brand_attrs(dims):
        w, h = dims or (None, None)
        if not (w and h):
            return ""
        phone, desktop = brand_logo_heights(w, h)
        return (f'{_dims_attr(dims)} style="--brand-logo-h:{phone}px;'
                f'--brand-logo-h-wide:{desktop}px"')

    content = content.replace("__BRAND_IMG_DIMS__", _brand_attrs(config.get("_brand_img_dims")))

    # Dark-scheme logo. A map with `logo_dark:` gets a second brand img
    # beside the first, and style.css shows one of the pair per
    # [data-color-scheme]. Two imgs and CSS rather than <picture media>:
    # the scheme is the rider's toggle, not only the OS preference, and
    # the <head> bootstrap sets the attribute before first paint.
    logo_dark_chosen = resolve_logo_dark_source(config)
    if logo_dark_chosen:
        dark_name = logo_output_filename(logo_dark_chosen, "logo-dark")
        content = content.replace("__BRAND_IMG_CLASS__", ' class="logo-light"')
        content = content.replace(
            "__BRAND_IMG_DARK__",
            f'\n        <img src="{dark_name}" alt="__BRAND_TITLE__" id="brand-img-dark"'
            f' class="logo-dark"{_brand_attrs(config.get("_brand_img_dark_dims"))}>',
        )
    else:
        content = content.replace("__BRAND_IMG_CLASS__", "")
        content = content.replace("__BRAND_IMG_DARK__", "")

    # Inline color-scheme bootstrap script. Runs synchronously
    # in <head> BEFORE the stylesheet, so first paint already
    # has the right data-color-scheme attribute on <html> and
    # CSS variables resolve to the correct values without FOUC.
    # Slug + default-scheme are baked in at build time; the
    # snippet reads LS / falls back to the default / resolves
    # "auto" against prefers-color-scheme.
    slug = config.get("slug", "")
    default_scheme = config.get("default_color_scheme", "light")
    bootstrap_slug = json.dumps(slug)  # JS string-safe
    bootstrap_default = json.dumps(default_scheme)
    # Accent base vars, baked into the pre-paint bootstrap so the
    # per-map accent is correct on the FIRST frame - before app.js
    # (which carries CONFIG) has downloaded. Without this, a slow
    # first load paints accent-colored chrome (notably the
    # initial-load progress bar) with style.css's default
    # --accent-light blue until app.js patches it: a visible color
    # flash. Inline style on <html> beats the stylesheet :root
    # defaults; app.js still sets the same four vars later
    # (idempotent). style.css maps --accent / --on-accent from
    # these per [data-color-scheme], so a missing palette here just
    # falls back to the stylesheet defaults (accent_js empty).
    _accent_palette = config.get("_accent_palette") or {}
    # theme-color hexes for the browser chrome (Android PWA
    # status bar): the per-scheme accent shades. build.py always
    # resolves a palette; the literals mirror style.css's
    # framework defaults for any direct caller that didn't.
    _tc_light = _accent_palette.get("light") or FRAMEWORK_DEFAULT_ACCENT
    _tc_dark = _accent_palette.get("dark") or "#258cd0"
    accent_js = ""
    for _av_name, _av_val in (
        ("--accent-light", _accent_palette.get("light")),
        ("--accent-dark", _accent_palette.get("dark")),
        ("--on-accent-light", _accent_palette.get("onLight")),
        ("--on-accent-dark", _accent_palette.get("onDark")),
        ("--link-color-light", _accent_palette.get("link")),
    ):
        if _av_val:
            accent_js += (
                f"d.style.setProperty({json.dumps(_av_name)},{json.dumps(_av_val)});"
            )
    # The runtime stores LS values JSON-stringified (see
    # LS.set in app.js: setItem(..., JSON.stringify(value))),
    # so a stored "dark" preference is on disk as the
    # 6-char string `"dark"` (with literal quote marks).
    # The bootstrap parses it back; on parse failure (older
    # raw values, or future schema drift) it falls through
    # to the curator default rather than blocking on a
    # broken LS entry.
    bootstrap_script = (
        "<script>"
        "(function(){"
        "try{"
        "var d=document.documentElement;"
        f'var raw=localStorage.getItem({bootstrap_slug}+".mtb.colorScheme");'
        "var stored=null;"
        "if(raw){try{stored=JSON.parse(raw);}catch(e){stored=raw;}}"
        f"var s=stored||{bootstrap_default};"
        'if(s==="auto"){'
        's=matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";'
        "}"
        'document.documentElement.setAttribute("data-color-scheme",s);'
        + accent_js +
        # Sync the meta theme-color tag in the same pass so
        # the Android Chrome PWA status bar paints the per-map
        # accent for the resolved scheme on first frame (the
        # static value in the template is just a fallback;
        # without this update the status bar would keep the
        # manifest's light-accent color until applyColorScheme
        # runs much later in app.js).
        "var m=document.querySelector('meta[name=\"theme-color\"]');"
        "if(!m){m=document.createElement('meta');m.setAttribute('name','theme-color');document.head.appendChild(m);}"
        f'm.setAttribute(\'content\',s==="dark"?{json.dumps(_tc_dark)}:{json.dumps(_tc_light)});'
        "}catch(e){}"
        "})();"
        "</script>"
    )
    content = content.replace("__COLOR_SCHEME_BOOTSTRAP__", bootstrap_script)
    # Static brand-color substitutions: the theme-color meta
    # (no-JS fallback - the bootstrap re-points it per scheme
    # on first frame) and the Safari pinned-tab mask-icon tint
    # both take the light accent shade. replace() catches every
    # occurrence. No-op when the icons block (which carries
    # both tags) was stripped for icon-less maps.
    content = content.replace("__THEME_COLOR__", _tc_light)
    # Inject or remove brand image. Raster sources are normalized
    # to `logo.webp` in copy_assets() while SVG sources are
    # copied as `logo.svg`. The template ships the brand-img
    # with src="logo.webp"; rename to .svg if the source is
    # vector. Strip the brand-img tag entirely when there is no
    # usable source (the same resolver copy_assets uses, so the
    # tag never points at a file that was not written), and the
    # brand element falls back to the title span only.
    logo_chosen = resolve_logo_source(config)
    if logo_chosen:
        out_name = logo_output_filename(logo_chosen)
        if out_name != "logo.webp":
            content = content.replace("logo.webp", out_name)
    else:
        content = re.sub(
            r"\s*<!-- Brand img start -->.*?<!-- Brand img end -->\n",
            "",
            content,
            flags=re.DOTALL,
        )

    # Additional (secondary) brand images - event + sponsor logos
    # stacked under the primary logo in #brand. Rendered in
    # copy_assets() into logo-N.webp / logo-N.svg with per-logo
    # dark-mode invert. Build the <img> tags here (alt="" - these
    # are decorative co-branding; the primary logo/alt already
    # names the map for screen readers), or strip the placeholder
    # block entirely when no additional logos are configured.
    rendered_additional = config.get("_additional_logos_rendered") or []
    if rendered_additional:
        tags = []
        for extra in rendered_additional:
            cls = "brand-logo-secondary"
            if extra.get("dark_url"):
                # Same light/dark pair as the primary; the validator
                # keeps a dark file and the invert apart.
                cls += " logo-light"
            elif extra.get("invert_dark", False):
                cls += " invert-dark"
            dims = _dims_attr((extra.get("width"), extra.get("height")))
            tags.append(
                f'<img src="{extra["url"]}" alt="" class="{cls}"{dims} decoding="async">'
            )
            if extra.get("dark_url"):
                dims = _dims_attr((extra.get("dark_width"), extra.get("dark_height")))
                tags.append(
                    f'<img src="{extra["dark_url"]}" alt=""'
                    f' class="brand-logo-secondary logo-dark"{dims} decoding="async">'
                )
        content = content.replace(
            "__ADDITIONAL_LOGOS__", "\n        " + "\n        ".join(tags) + "\n        "
        )
    else:
        # [ \t]* (not \s*) so we consume only this line's own
        # indentation, not the newline after the preceding doc
        # comment - otherwise the stripped block would pull the
        # <span> up onto the comment's line.
        content = re.sub(
            r"[ \t]*<!-- Additional logos start -->.*?<!-- Additional logos end -->\n",
            "",
            content,
            flags=re.DOTALL,
        )

    # Strip icon links when no icon source is resolvable.
    # Uses the same fallback logic as copy_assets so a config
    # with `logo:` set but no `icon:` keeps the manifest /
    # apple-touch / theme-color links - the icons get
    # generated from the logo and the HTML correctly points
    # at them. (Without this consistency, the HTML strip
    # would remove the manifest link even though copy_assets
    # would happily generate a manifest from the logo,
    # leaving a build with icons on disk but no PWA install.)
    if not resolve_icon_source(config):
        content = re.sub(
            r"\s*<!-- Icons start -->.*?<!-- Icons end -->\n",
            "",
            content,
            flags=re.DOTALL,
        )
    elif not config.get("_has_pinned_tab"):
        content = re.sub(r"\n\s*<link rel=\"mask-icon\"[^>]*>", "", content)

    # Curator text goes in last, in one pass. Substituted earlier, a
    # title or welcome body containing one of the engine's own
    # __PLACEHOLDER__ tokens (or "logo.webp") would be rewritten by the
    # later steps, splicing engine markup into the page.
    curator_text = {
        "OG_TITLE": _html_escape(og_title, quote=True),
        "OG_DESCRIPTION": _html_escape(og_description, quote=True),
        "BRAND_TITLE": _html_escape(page_title, quote=True),
    }
    content = re.sub(
        r"__(OG_TITLE|OG_DESCRIPTION|BRAND_TITLE)__",
        lambda m: curator_text[m.group(1)],
        content,
    )
    return re.sub(
        r"<title>.*?</title>",
        # Callable replacement: a title containing a backslash
        # escape (\1, \g) would be read as a group reference in
        # a plain replacement string.
        lambda _m: f"<title>{title_text}</title>",
        content,
    )


def copy_templates(config, output_dir, trails_geojson):
    """Copy and process HTML/JS/CSS templates."""
    project_root = os.path.dirname(SCRIPTS_DIR)
    templates_dir = os.path.join(project_root, "templates")

    for filename in ["index.html", "app.js", "style.css", "maplibre-global.mjs"]:
        src = os.path.join(templates_dir, filename)
        if not os.path.exists(src):
            console.warn(f"Template not found: {src}")
            continue

        with open(src, encoding="utf-8") as f:
            content = f.read()

        # Inject config into JS files
        if filename.endswith(".js"):
            content = inject_config_into_template(content, config, trails_geojson)

        if filename == "index.html":
            content = _process_index_html(content, config)

        dst = os.path.join(output_dir, filename)
        with open(dst, "w", encoding="utf-8") as f:
            f.write(content)
        ship(config, filename)
        console.detail(f"Copied {filename}")


def copy_assets(config, output_dir):
    """Copy logo, icons, fonts, and sprites."""
    project_root = os.path.dirname(SCRIPTS_DIR)

    # Logo: resampled to a bounding-box render size and written as logo.webp.
    # If `logo:` is omitted but `icon:` is set, the icon source is used as the
    # logo automatically (square icons render as ~48x48 badges).
    logo_path = config.get("logo", "")
    logo_src = resolve_logo_source(config)
    if logo_path and not logo_src:
        console.warn(f"Logo not found: {logo_path}")
    elif logo_src and not logo_path:
        console.detail("No logo configured - using icon as logo")
    if logo_src:
        out_name = logo_output_filename(logo_src)
        out_path = os.path.join(output_dir, out_name)
        # Capture the written logo's pixel dimensions so copy_templates
        # can substitute them into the brand-img element's HTML
        # width/height attributes (CLS prevention - browsers reserve
        # layout box from these before image bytes arrive). Returns
        # (None, None) for unrecognized SVGs / Pillow-missing / etc.;
        # copy_templates falls back to omitting the attributes in that
        # case, accepting the small CLS risk over emitting wrong dims.
        config["_brand_img_dims"] = process_logo(
            logo_src, out_path,
            corner_ratio=DEFAULT_BRAND_CORNER_RATIO if config.get("_default_brand") else None,
            brand=True,
        )
        ship(config, out_name)

    def _process_dark(dark_src, stem, light_dims, label):
        """Write a logo's dark-scheme file. Returns (name, (w, h))."""
        name = logo_output_filename(dark_src, stem)
        dims = process_logo(dark_src, os.path.join(output_dir, name), brand=stem == "logo-dark")
        ship(config, name)
        if aspect_mismatch(light_dims, dims):
            console.warn(
                f"{label} is a different shape than its light logo "
                f"({dims[0]}×{dims[1]} against {light_dims[0]}×{light_dims[1]}), "
                "so the brand mark changes size when the color scheme toggles"
            )
        return name, dims

    logo_dark_path = config.get("logo_dark", "")
    logo_dark_src = resolve_logo_dark_source(config)
    if logo_dark_path and not logo_dark_src:
        console.warn(f"Dark logo not used (file or `logo:` missing): {logo_dark_path}")
    if logo_dark_src:
        _, config["_brand_img_dark_dims"] = _process_dark(
            logo_dark_src, "logo-dark", config["_brand_img_dims"], "logo_dark"
        )

    # Secondary brand images (event + sponsor logos). Each is processed
    # through the SAME pipeline as the primary logo (raster → WebP,
    # SVG → dimensioned SVG) into logo-2 / logo-3 / … and stacked under
    # the primary in the #brand element by copy_templates. Display-only:
    # they never feed icon generation, accent derivation, the About modal,
    # or og:image - all of that stays keyed to the primary `logo:`.
    rendered_additional = []
    for idx, entry in enumerate(config.get("additional_logos") or [], start=2):
        if not isinstance(entry, dict):
            continue
        src_rel = entry.get("path")
        if not isinstance(src_rel, str) or not src_rel:
            continue
        candidate = src_rel
        if not os.path.isfile(candidate):
            console.warn(f"Additional logo not found: {candidate}")
            continue
        ext = os.path.splitext(candidate)[1].lower()
        out_name = f"logo-{idx}.svg" if ext == ".svg" else f"logo-{idx}.webp"
        w, h = process_logo(candidate, os.path.join(output_dir, out_name))
        ship(config, out_name)
        rendered = {
            "url": out_name,
            "width": w,
            "height": h,
            # Per-logo dark-mode invert, default false to match
            # invert_logo_dark on the primary: most sponsor marks are
            # colored, and a plain dark one opts in.
            "invert_dark": entry.get("invert_dark", False),
        }
        dark = entry.get("path_dark")
        if isinstance(dark, str) and dark:
            if os.path.isfile(dark):
                rendered["dark_url"], (rendered["dark_width"], rendered["dark_height"]) = (
                    _process_dark(
                        dark, f"logo-{idx}-dark", (w, h), f"additional_logos[{idx - 2}].path_dark"
                    )
                )
            else:
                console.warn(f"Additional dark logo not found: {dark}")
        rendered_additional.append(rendered)
    config["_additional_logos_rendered"] = rendered_additional

    # Unlike gpx/ and webfonts/, the logos land loose in the output root, so
    # nothing clears them. A dropped sponsor, a dropped dark variant, or a
    # switch between .svg and raster would leave the old file in place, and
    # the deploy mirrors it to the public server. Sweep only the logo naming
    # scheme. Precompressed sidecars of a removed file go with the build's
    # clear_precompressed_sidecars pass, which runs after this.
    shipped = config.get("_shipped") or set()
    for fname in os.listdir(output_dir):
        if _LOGO_FILE_RE.fullmatch(fname) and fname not in shipped:
            os.remove(os.path.join(output_dir, fname))

    # Icons - generated from the resolved source image. Source resolution
    # (icon: → logo: → none) is shared with the HTML icons-block strip in
    # copy_templates via resolve_icon_source(); the manifest is written
    # inside generate_icons().
    icon_path = resolve_icon_source(config)
    if icon_path and icon_path != config.get("icon", ""):
        # The fallback fired - the resolved source is the logo, not
        # an explicit icon: setting. Log it so the curator knows.
        console.info("No icon configured - using logo as icon source")
    if icon_path:
        icons_written = generate_icons(icon_path, output_dir, config)
        ship(config, *icons_written)
        # Read by _process_index_html: without potrace there is no
        # pinned-tab SVG to link.
        config["_has_pinned_tab"] = "icons/safari-pinned-tab.svg" in icons_written
    else:
        console.info("No icon configured - skipping icon generation")

    # GPX downloads - curator-supplied course files, copied verbatim
    # with filenames preserved (riders get a file identical, name
    # included, to one distributed by the event's official source).
    # Stale gpx/ from a prior build is removed first so deleting the
    # config key cleanly drops the files from the output.
    gpx_dst = os.path.join(output_dir, "gpx")
    if os.path.isdir(gpx_dst):
        shutil.rmtree(gpx_dst)
    gpx_entries = gpx_download_entries(config)
    if gpx_entries:
        os.makedirs(gpx_dst, exist_ok=True)
        for gpx_src, gpx_base, _meta in gpx_entries:
            shutil.copy2(gpx_src, os.path.join(gpx_dst, gpx_base))
        ship(config, "gpx/")
        console.detail(f"Copied {len(gpx_entries)} GPX download file(s)")

    # Fonts (trimmed based on map data)
    fonts_src = os.path.join(project_root, "assets", "fonts")
    copy_trimmed_fonts(output_dir, fonts_src, minzoom=EXTRACT_MINZOOM)
    ship(config, "fonts/")

    # Self-hosted UI webfont - DOM chrome text (the PBF fonts above are
    # map-canvas glyphs; these are @font-face files for HTML/CSS). Copied
    # verbatim minus the .coverage.json sidecars, which are build-side
    # metadata for the coverage check below and must not ship. Stale dir
    # removed first so renaming/removing an asset drops it from output.
    webfonts_src = os.path.join(project_root, "assets", "webfonts")
    webfonts_dst = os.path.join(output_dir, "webfonts")
    if os.path.isdir(webfonts_dst):
        shutil.rmtree(webfonts_dst)
    if os.path.isdir(webfonts_src):
        os.makedirs(webfonts_dst)
        copied = 0
        for item in sorted(os.listdir(webfonts_src)):
            if item.endswith(".coverage.json"):
                continue
            src_path = os.path.join(webfonts_src, item)
            if os.path.isfile(src_path):
                shutil.copy2(src_path, os.path.join(webfonts_dst, item))
                copied += 1
        ship(config, "webfonts/")
        console.detail(f"Copied {copied} webfont file(s)")

        # Chrome-font coverage check. Every string that can reach DOM
        # chrome is build-time-known: trail/POI names (popups, routes
        # panel, marker chips) plus curator config strings (brand,
        # welcome, About). Basemap tile text is excluded on purpose -
        # canvas labels render from the PBF glyphs, not the webfont
        # (copy_trimmed_fonts warns for that side).
        chrome_chars = set()
        for geojson_name in ("trails.geojson", "pois.geojson"):
            chrome_chars |= collect_text_from_geojson(
                os.path.join(output_dir, geojson_name))
        chrome_chars |= collect_text_from_config(config)
        check_webfont_coverage(chrome_chars, webfonts_src)
    else:
        console.warn(
            f"Webfonts not found at {webfonts_src} - UI chrome falls back to system fonts")

    # Sprites - only copy the version referenced by app.js. Parse the
    # version from the TEMPLATE source (templates/app.js), not the
    # output dir: copy_assets runs before copy_templates (a hard
    # ordering constraint - see the call site in build.py), so the
    # output's app.js at this point is the PREVIOUS build's. Reading it
    # meant one broken deploy after every sprite-version bump: v4
    # sprites copied alongside an app.js referencing v5.
    sprites_src = os.path.join(project_root, "assets", "sprites")
    sprites_dst = os.path.join(output_dir, "sprites")
    app_js_template = os.path.join(project_root, "templates", "app.js")
    sprite_version = None
    if os.path.exists(app_js_template):
        with open(app_js_template, encoding="utf-8") as f:
            m = re.search(r"sprites/(v\d+)/", f.read())
            if m:
                sprite_version = m.group(1)
    sprites_injected_dirs = []  # collect for clip-arrow injection below
    if sprite_version:
        ver_src = os.path.join(sprites_src, sprite_version)
        ver_dst = os.path.join(sprites_dst, sprite_version)
        if os.path.exists(ver_src):
            if os.path.exists(sprites_dst):
                shutil.rmtree(sprites_dst)
            os.makedirs(sprites_dst, exist_ok=True)
            shutil.copytree(ver_src, ver_dst, ignore=_unused_sprite_files)
            console.detail(
                f"Copied sprites ({sprite_version}, "
                f"{'/'.join(_SPRITE_FLAVORS_USED)})")
            sprites_injected_dirs.append(ver_dst)
        else:
            console.warn(f"Sprites {sprite_version} not found at {ver_src}")
            console.info("Download from: https://github.com/protomaps/basemaps-assets")
    elif os.path.exists(sprites_src) and os.listdir(sprites_src):
        if os.path.exists(sprites_dst):
            shutil.rmtree(sprites_dst)
        shutil.copytree(sprites_src, sprites_dst, ignore=_unused_sprite_files)
        console.detail(
            f"Copied sprites (all versions, {'/'.join(_SPRITE_FLAVORS_USED)})")
        # Inject into every version directory found.
        for entry in sorted(os.listdir(sprites_dst)):
            sub = os.path.join(sprites_dst, entry)
            if os.path.isdir(sub):
                sprites_injected_dirs.append(sub)
    else:
        console.warn(f"Sprites not found at {sprites_src}")
        console.info("Download from: https://github.com/protomaps/basemaps-assets")
    if sprites_injected_dirs:
        ship(config, "sprites/")

    # Inject the SDF clip-continuation arrowhead into each copied atlas so
    # the renderer can tint it per-route via icon-color. Idempotent - a no-op
    # on rebuilds where the icon is already present.
    sdf_1x = os.path.join(project_root, "assets", "extras", "clip-arrow.sdf.png")
    sdf_2x = os.path.join(project_root, "assets", "extras", "clip-arrow.sdf@2x.png")
    if os.path.exists(sdf_1x) and os.path.exists(sdf_2x):
        for sprite_dir in sprites_injected_dirs:
            inject_clip_arrow(sprite_dir, sdf_1x, sdf_2x)
    else:
        console.warn(
            "clip-arrow SDF assets missing - continuation "
            "arrowheads will not render. Run "
            "`python assets/extras/generate_clip_arrow.py` to regenerate."
        )
