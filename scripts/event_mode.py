"""Event-mode config transforms.

Applies "event mode" (feature a subset of routes, mute the rest) to the
config and trail geometry: background styling, inline/featured route sets,
and custom-route / relation / oneway rewrites.
"""

import console

_EVENT_MODE_DEFAULT_BG = {
    "color": "gray",
    "pattern": [0, 2],
    "cap": "round",
}


def _event_mode_background_style(config):
    """Resolve the background_style for event mode (override + default)."""
    em = config.get("event_mode") or {}
    bg = dict(_EVENT_MODE_DEFAULT_BG)
    # validate_config has already rejected a pattern that is not a
    # non-empty list of numbers.
    bg.update(em.get("background_style") or {})
    return bg


def _event_mode_inline_route_ids(config):
    """Set of stringified IDs declared inline under event_mode.routes."""
    em = config.get("event_mode") or {}
    routes = em.get("routes") or []
    out = set()
    for entry in routes:
        if isinstance(entry, dict):
            cid = entry.get("id")
            if isinstance(cid, str) and cid:
                out.add(cid)
    return out


def _event_mode_featured_set(config, super_expansions):
    """Resolve the complete set of featured route IDs (stringified).

    Combines:
      - Every event_mode.routes[i].id (inline; featured by definition).
      - Every entry in event_mode.featured (string ids pass through;
        int ids resolve to themselves OR fan out via super_expansions).
    """
    em = config.get("event_mode") or {}
    out = _event_mode_inline_route_ids(config)
    for ref in em.get("featured") or []:
        if isinstance(ref, bool):
            continue
        if isinstance(ref, str):
            out.add(ref)
        elif isinstance(ref, int):
            sref = str(ref)
            if sref in super_expansions:
                out.update(str(c) for c in super_expansions[sref])
            else:
                out.add(sref)
    return out


def _apply_event_mode_to_custom_routes(config):
    """Pre-enrichment event-mode pass.

    Folds event_mode.routes into config["custom_routes"] so they
    participate in the standard geometry bake-in inside
    _enrich_trails_geojson. Overrides non-featured custom routes'
    `color` and `dashed` fields so the muted background style flows
    through that bake-in into trails.geojson metadata.

    Also handles `event_mode.direction_arrows`: when true, every
    inline event route gets `oneway: "yes"` (so the bake-in
    propagates it to features as the existing arrow renderer
    expects), and `direction_arrows` is added to `forced_visible`
    so the rider toggle disappears + arrows always render.

    Mutates `config` in place (and returns it). No-op when event_mode
    is absent.
    """
    em = config.get("event_mode")
    if not em:
        return config

    inline_routes = list(em.get("routes") or [])
    inline_ids = _event_mode_inline_route_ids(config)

    # direction_arrows: see the docstring.
    if em.get("direction_arrows"):
        for entry in inline_routes:
            if isinstance(entry, dict) and not entry.get("oneway"):
                entry["oneway"] = "yes"
        # forced_visible: "all" already covers direction_arrows - and
        # list() on the STRING would explode it into
        # ['a','l','l','direction_arrows'], corrupting the config (the
        # injector's == "all" check then misses and every genuinely
        # forced layer silently un-forces).
        if config.get("forced_visible") != "all":
            existing_forced = list(config.get("forced_visible") or [])
            if "direction_arrows" not in existing_forced:
                existing_forced.append("direction_arrows")
                config["forced_visible"] = existing_forced

    # Fold inline event_mode.routes into top-level custom_routes.
    # Validator already checked id-uniqueness across both lists, so
    # we don't need to dedupe here.
    if inline_routes:
        existing = list(config.get("custom_routes") or [])
        config["custom_routes"] = existing + inline_routes

    # Only custom-route string ids matter for this pass; the OSM-int side
    # resolves later, once super_expansions is available.
    featured_strings = set(inline_ids)
    for ref in em.get("featured") or []:
        if isinstance(ref, str):
            featured_strings.add(ref)

    bg = _event_mode_background_style(config)
    bg_color = bg["color"]
    bg_pattern = bg["pattern"]
    bg_cap = bg.get("cap", "round")

    for entry in config.get("custom_routes") or []:
        if not isinstance(entry, dict):
            continue
        cid = entry.get("id")
        if not isinstance(cid, str):
            continue
        if cid in featured_strings:
            # Featured: leave declared color + dashed alone.
            continue
        # Non-featured custom route: overwrite to background style.
        # `dashed` accepts a list-form pattern (see _enrich_trails_geojson),
        # so we push the background pattern + cap directly onto the entry
        # and the bake-in picks them up.
        entry["color"] = bg_color
        entry["dashed"] = list(bg_pattern)
        entry["dashCap"] = bg_cap

    return config


def _apply_event_mode_to_feature_oneway(config, trails_geojson):
    """Restrict direction arrows to featured routes only.

    Without this pass, `event_mode.direction_arrows: true` would make
    every OSM-tagged oneway way render arrows alongside the featured
    route's arrows (because the runtime arrow emitter checks
    `way.oneway === "yes"` on every way regardless of route). That
    clutters an event map with OSM oneway clutter.

    Solution: strip the `oneway` property from any feature whose
    routes are ALL non-featured. A way shared between a featured
    route and a non-featured route keeps its `oneway` (the featured
    route still wants the arrows on its shared geometry).

    A directed route that is not featured stops being directed. That is
    decided by route, not by feature: the lanes plugin treats a route
    with `ride` on only some of its features as not directed, and warns.

    Mutates trails_geojson in place. Returns True if anything
    was changed (caller writes back to disk). No-op (returns
    False) when event_mode is absent or `direction_arrows: false`.
    """
    em = config.get("event_mode") or {}
    if not em.get("direction_arrows"):
        return False

    super_expansions = trails_geojson.get("metadata", {}).get("super_relation_expansions", {}) or {}
    featured = _event_mode_featured_set(config, super_expansions)

    stripped = 0
    for feat in trails_geojson.get("features") or []:
        props = feat.get("properties") or {}
        if not props.get("oneway"):
            continue
        # Collect every route ID this feature contributes to: its
        # primary route_id plus any shared_routes (a way borrowed
        # by multiple routes shows up in all of them).
        rids = set()
        rid = props.get("route_id")
        if rid is not None:
            rids.add(str(rid))
        for sr in props.get("shared_routes") or []:
            rids.add(str(sr))
        # If any of the feature's routes is featured, keep oneway.
        if rids & featured:
            continue
        # No featured route uses this way: drop arrows on it.
        props["oneway"] = ""
        stripped += 1

    undirected = set()
    for rid, info in (trails_geojson.get("metadata", {}).get("routes") or {}).items():
        if info.get("directed") and str(rid) not in featured:
            del info["directed"]
            undirected.add(str(rid))
    if undirected:
        for feat in trails_geojson.get("features") or []:
            props = feat.get("properties") or {}
            if str(props.get("route_id")) in undirected:
                props.pop("ride", None)
        console.info(
            f"Event mode: {len(undirected)} non-featured route(s) drawn "
            f"without course direction."
        )

    if stripped:
        console.info(
            f"Event mode: stripped `oneway` from {stripped} non-featured "
            f"feature(s) so arrows render on the featured route(s) only."
        )
    return stripped > 0 or bool(undirected)


def _apply_event_mode_to_relations(config, trails_geojson):
    """Pre-injection event-mode pass.

    Synthesizes relation_colors and dashed_relations entries for every
    non-featured route ID in trails_geojson.metadata.routes. Curator's
    explicit entries WIN: a route already covered by config[
    "relation_colors"] or config["dashed_relations"] is left alone.

    Mutates `config` in place (and returns it). No-op when event_mode
    is absent.
    """
    em = config.get("event_mode")
    if not em:
        return config

    routes = trails_geojson.get("metadata", {}).get("routes", {}) or {}
    super_expansions = trails_geojson.get("metadata", {}).get("super_relation_expansions", {}) or {}

    featured = _event_mode_featured_set(config, super_expansions)

    bg = _event_mode_background_style(config)
    bg_color = bg["color"]
    bg_pattern = list(bg["pattern"])
    bg_cap = bg.get("cap", "round")

    explicit_relation_colors = config.get("relation_colors") or {}
    explicit_dashed = config.get("dashed_relations") or {}

    new_relation_colors = dict(explicit_relation_colors)
    new_dashed = dict(explicit_dashed)

    for rid_str, info in routes.items():
        if rid_str in featured:
            # Mark featured so the runtime can sort it on top of
            # background routes and restrict labels to it. The
            # flag flows through to CONFIG.routes via the metadata
            # passthrough in inject_config_into_template.
            info["featured"] = True
            continue
        # Custom routes (string ids) were already handled in the
        # pre-enrichment pass via direct mutation of custom_routes
        # entries; their per-route metadata was set during bake-in.
        if info.get("isCustom"):
            continue
        # OSM route: use int key for relation_colors / dashed_relations
        # (matches the existing config conventions; lookups in
        # inject_config_into_template use int keys).
        try:
            rid_int = int(rid_str)
        except ValueError:
            continue
        if rid_int not in explicit_relation_colors:
            new_relation_colors[rid_int] = bg_color
        if rid_int not in explicit_dashed:
            entry = {"pattern": bg_pattern, "cap": bg_cap}
            # The runtime reads a dash entry's first color before the
            # relation color, so a curator's relation_colors entry must
            # not be shadowed by the background gray. Without `colors`
            # the route draws in its relation color, which is bg_color
            # above when the curator gave none.
            if rid_int not in explicit_relation_colors:
                entry["colors"] = [bg_color]
            new_dashed[rid_int] = entry

    config["relation_colors"] = new_relation_colors
    config["dashed_relations"] = new_dashed
    return config
