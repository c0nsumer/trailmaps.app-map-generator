"""Build cache signatures and staleness checks.

Sidecar bbox/zoom signatures for PMTiles, plus the trail-data fetch
fingerprint and content hash that decide whether trails need re-fetching.
Pure I/O + hashing; extracted from build.py so the orchestrator stays lean.
"""

import hashlib
import json
import os

import console
from enrichment import resolve_color_modes


def _bbox_signature(bbox, maxzoom, minzoom=0):
    """Stable text signature for a (bbox, minzoom, maxzoom) extraction
    request. A sidecar written without the minzoom field mismatches,
    which is intended: a change to the minimum zoom must re-extract, or
    the archive keeps carrying unreachable low-zoom tiles."""
    sig = f"bbox={','.join(f'{v:.4f}' for v in bbox)};maxzoom={maxzoom}"
    return sig + f";minzoom={minzoom}"


def _signature_path(output_path):
    return output_path + ".sig"


def _load_signature(output_path):
    sig_path = _signature_path(output_path)
    if not os.path.exists(sig_path):
        return None
    try:
        with open(sig_path, encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return None


def _save_signature(output_path, signature):
    try:
        with open(_signature_path(output_path), "w", encoding="utf-8") as f:
            f.write(signature + "\n")
    except OSError as e:
        console.warn(f"could not write {_signature_path(output_path)}: {e}")


def _clear_signature(output_path):
    """Remove the sidecar. Call at the START of a regen, before any
    fetching: a signature must only ever vouch for the file the SAME
    run wrote. Without this, an interrupted regen could leave the
    previous build's sidecar next to whatever state the interruption
    left behind - e.g. the user deletes basemap.pmtiles to force a
    refetch (sidecar remains), the regen dies, and the next build sees
    file-plus-matching-sig and accepts it indefinitely."""
    try:
        os.remove(_signature_path(output_path))
    except FileNotFoundError:
        pass
    except OSError as e:
        console.warn(f"could not remove {_signature_path(output_path)}: {e}")


# Format of the trails base fetch_trails() writes. Bump it whenever the
# fetch starts writing something new into trails.src.geojson (a metadata
# field, a property), so every existing base refetches once from the
# cached Overpass responses, offline, instead of being reused without the
# new field until the curator happens to pass --refresh-trails.
#   2: route metadata carries repeat_m and repeated_ways (2026-10-06)
#   3: ways carry freeride (mtb:type names freeride) (2026-10-12)
#   4: ways carry itrs_difficulty and itrs_exposure (2026-10-31)
#   5: ways carry bike_only; the ITRS fields are read on ITRS maps only (2026-10-31)
#   6: direction_schedule leaves the fingerprint; the sidecar records the
#      format so a format-only re-derive is told apart (2026-11-01)
#   7: the fingerprint hashes the fetch inputs alone and the format rides
#      its own sidecar line, so the two compare directly (2026-11-01)
#   8: itrs_exposure leaves the features and the merge signature, so
#      exposure-only splits merge back (2026-Nov-02)
#   9: ways fuse from the lowest way id, so a shared trail fuses the same
#      way under every relation (2026-Nov-10)
#  10: a clipped route's isolated piece, cut at both ends, is dropped
#      when the route is drawn elsewhere on the map (2026-Dec-09)
#  11: a directed route's features carry ride, and its metadata carries
#      directed (2026-Dec-27)
TRAILS_BASE_FORMAT = 11


def _trails_fetch_fingerprint(config):
    """Stable hash of every config key fetch_trails() consumes. When this
    changes between builds, the cached trails.src.geojson is stale even
    though it exists on disk - adding a relation to clipped_relations or
    swapping osm_file flips the hash and forces a refetch. The base
    format is NOT in the hash: it rides its own sidecar line
    (trails_sidecar), so _trails_needs_refetch can tell a format-only
    re-derive (no OSM diff to report) from a config change by comparing
    each directly, whatever inputs a format bump adds or removes.

    direction_schedule is NOT in the fingerprint: nothing the fetch
    writes depends on it (template_inject and enrichment read it on every
    build), so a scheduling edit must not re-derive the base or write an
    OSM diff record over the last real refresh.

    The color modes are NOT in it either, so a styling edit reuses the
    base. They matter only to a relation tagged oneway=yes, which
    _course_modes_changed checks on its own.

    custom_routes is intentionally NOT in the fingerprint:
    _enrich_trails_geojson runs idempotently on every build and folds
    custom routes into the (cached or fresh) trails.geojson, so adding
    a custom route doesn't require an Overpass refetch.

    osm_file hashes the path plus the file's size and mtime when it
    exists, so a saved edit re-derives the trails with no network (the
    file is local). The basemap paths and the POI stage already re-read
    the same file on every build; leaving the trails keyed to the path
    alone paired their new data with stale trails. A missing file hashes
    as the path alone, leaving the "not found" report to the build.
    """
    inputs = {
        "relations": sorted(config.get("relations") or []),
        "clipped_relations": sorted(config.get("clipped_relations") or []),
        "winter_relations": sorted(config.get("winter_relations") or []),
        "summer_relations": sorted(config.get("summer_relations") or []),
        "emergency_access_relations": sorted(config.get("emergency_access_relations") or []),
        "osm_file": config.get("osm_file") or "",
        # The scale decides whether the ITRS fields join the merge
        # signature, so flipping it re-derives the base (offline, from the
        # cached Overpass data; no refetch).
        "difficulty_scale": config.get("difficulty_scale") or "imba",
    }
    try:
        st = os.stat(inputs["osm_file"]) if inputs["osm_file"] else None
    except (OSError, ValueError):
        st = None
    if st is not None:
        # Only for an existing file, so every Overpass map keeps the
        # fingerprint it already has and none refetches.
        inputs["osm_file_stat"] = [st.st_size, st.st_mtime_ns]
    event_relation = (config.get("event_mode") or {}).get("relation")
    if event_relation:
        # Only when set, so every other map keeps the fingerprint it has.
        inputs["event_relation"] = event_relation
    blob = json.dumps(inputs, sort_keys=True, default=str)
    return "trails-fp=" + hashlib.sha256(blob.encode("utf-8")).hexdigest()[:16]


def _trails_content_hash(trails_path):
    """SHA-256 of trails.src.geojson exactly as it sits on disk.

    Recorded in the sidecar when the base is fetched and re-checked at
    the start of every later build. Lets the build notice when the base
    was changed out from under it (truncated, reverted by a backup/sync
    restore, hand-edited, half-written) and refetch instead of silently
    reusing a bad file.
    """
    h = hashlib.sha256()
    try:
        with open(trails_path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 16), b""):
                h.update(chunk)
    except OSError:
        return None
    return h.hexdigest()


# The reason _trails_needs_refetch gives for a base with no sidecar. The
# build reads it: that refetch rebuilds the same data from the cache, so
# it is not a refresh to report.
SIDECAR_MISSING = "fingerprint sidecar missing"

# The reason for a base whose fetch inputs are unchanged but whose format
# is older than this engine's. Like SIDECAR_MISSING, the re-derive reads
# the cached Overpass responses, so it is not a refresh to report.
BASE_FORMAT_CHANGED = "trails base format changed; re-deriving from the cached data"


# The reason for a base whose oneway=yes relation has since moved between
# route and difficulty mode. The data is the same and is read from the cache,
# so this is not a refresh to report either.
COURSE_MODE_CHANGED = (
    "color mode of a oneway=yes relation changed; re-deriving from the cached data")


_COURSE_MODES_LINE = "trails-course-modes="


def _course_modes_changed(stored, config):
    """True when a relation tagged oneway=yes is no longer drawn in the color
    mode the base was derived for. ``stored`` is the sidecar line's value."""
    try:
        record = json.loads(stored)
        modes, expansions = record["modes"], record["expansions"]
    except (ValueError, KeyError, TypeError):
        return True  # A damaged line vouches for nothing
    # Nor does one that parses into something else
    if not (isinstance(modes, dict) and isinstance(expansions, dict)
            and all(isinstance(children, list) for children in expansions.values())):
        return True
    return modes != resolve_color_modes(config, modes, expansions)


def trails_sidecar(config, trails_path, oneway_ids=(), super_expansions=None):
    """The sidecar text vouching for the trails base just written.

    ``oneway_ids`` are the relations tagged oneway=yes. Their color modes get
    a line of their own, with the super-relation expansions needed to resolve
    them again. Without such a relation there is no line, so other maps never
    re-derive on a color edit.
    """
    text = (
        _trails_fetch_fingerprint(config)
        + "\ntrails-content="
        + (_trails_content_hash(trails_path) or "")
        + f"\ntrails-format={TRAILS_BASE_FORMAT}"
    )
    if oneway_ids:
        expansions = super_expansions or {}
        text += "\n" + _COURSE_MODES_LINE + json.dumps({
            "modes": resolve_color_modes(config, oneway_ids, expansions),
            "expansions": expansions,
        })
    return text


def _trails_needs_refetch(trails_path, config):
    """True iff the cached trails.src.geojson must be refetched. Returns
    (needs_refetch, reason).

    Three independent triggers:
      1. Config inputs changed since the file was fetched (the sidecar's
         config-fingerprint line no longer matches the current config).
      2. The file's bytes no longer match the `trails-content` hash
         recorded at fetch time, meaning the base was modified,
         truncated, or reverted out from under us. This guard stops a
         reverted/partial build/site from being silently reused and
         shipped (the failure that dropped half of Addison's trails).
      3. A relation tagged oneway=yes changed color mode, which decides
         whether the base holds its course direction.

    A missing sidecar leaves none of them checkable, so it refetches;
    the refetch rebuilds from the cached Overpass responses, offline. A
    sidecar without the content line is checked on its fingerprint alone.
    """
    if not os.path.exists(trails_path):
        return True, "file missing"
    raw = _load_signature(trails_path)
    if raw is None:
        return True, SIDECAR_MISSING

    # Sidecar layout (newest format, oldest is just line 0):
    #   trails-fp=<config fingerprint>
    #   trails-content=<sha256 of trails.src.geojson as last written>
    #   trails-format=<TRAILS_BASE_FORMAT that wrote it>
    #   trails-course-modes=<JSON; only with a relation tagged oneway=yes>
    lines = [ln.strip() for ln in raw.splitlines() if ln.strip()]
    stored_fp = lines[0] if lines else ""
    stored_format = next(
        (ln[len("trails-format="):] for ln in lines[1:] if ln.startswith("trails-format=")),
        None,
    )
    # A sidecar from before the format line (format 5 and earlier) hashed
    # the format into its fingerprint, so it cannot be compared to this
    # config's; every such base is stale on format alone, so it counts as
    # format-only. A config edit landing in the same build as that
    # one-time upgrade goes unreported, the lesser loss next to writing
    # over the last real refresh record.
    if stored_format is None:
        return True, BASE_FORMAT_CHANGED
    expected_fp = _trails_fetch_fingerprint(config)
    if stored_fp != expected_fp:
        return True, (
            f"fetch inputs changed since last fetch ({stored_fp!r} → {expected_fp!r})"
        )
    if stored_format != str(TRAILS_BASE_FORMAT):
        return True, BASE_FORMAT_CHANGED

    stored_content = None
    for ln in lines[1:]:
        if ln.startswith("trails-content="):
            stored_content = ln[len("trails-content=") :]
            break
    if stored_content:
        actual_content = _trails_content_hash(trails_path)
        if actual_content and actual_content != stored_content:
            return True, (
                f"trails.src.geojson changed on disk since it was fetched "
                f"(content {stored_content[:12]}... vs {actual_content[:12]}...); "
                f"refetching so a truncated or reverted file isn't reused"
            )
    for ln in lines[1:]:
        if (ln.startswith(_COURSE_MODES_LINE)
                and _course_modes_changed(ln[len(_COURSE_MODES_LINE):], config)):
            return True, COURSE_MODE_CHANGED
    return False, None


def _pmtiles_needs_regen(output_path, bbox, maxzoom, minzoom=0):
    """True if the cached PMTiles is missing OR its (bbox, zoom-range)
    signature doesn't match what's being requested. Returns a tuple
    (needs_regen: bool, reason: str | None) so the caller can log why."""
    if not os.path.exists(output_path):
        return True, "file missing"
    expected = _bbox_signature(bbox, maxzoom, minzoom)
    actual = _load_signature(output_path)
    if actual is None:
        return True, "signature sidecar missing (legacy build)"
    if actual != expected:
        return True, f"signature changed (was {actual!r}, want {expected!r})"
    return False, None
