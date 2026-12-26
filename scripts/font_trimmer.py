#!/usr/bin/env python3
"""Automatic font trimming for the trailmaps.app Map Generator.

Scans basemap PMTiles and GeoJSON data to determine which Unicode
character ranges are actually used, then copies only the needed
PBF glyph files. This is fully data-driven: a US trail map gets
only Latin ranges (~1 MB), while a map in Japan would automatically
include CJK ranges.

Usage as standalone dry-run:
    python scripts/font_trimmer.py build/ramba/
"""

import argparse
import gzip
import json
import mmap
import os
import shutil
from typing import NamedTuple

import console
from pmtiles_util import EXTRACT_MINZOOM

# Font faces always needed by the Protomaps basemap style.
BASEMAP_FACES = {
    "Noto Sans Regular",
    "Noto Sans Medium",
    "Noto Sans Italic",
}

# Script-specific font faces and the Unicode blocks they cover.
# A face is included only when characters from its blocks appear in the data.
SCRIPT_FONT_BLOCKS = {
    "Noto Sans Devanagari Regular v1": [
        (0x0900, 0x097F),  # Devanagari
        (0xA8E0, 0xA8FF),  # Devanagari Extended
        (0x1CD0, 0x1CFF),  # Vedic Extensions
    ],
    # Add more script-specific faces here as they are added to assets/fonts/
}

# Basemap label layers render only a small set of name fields (see the
# `o()` text-field builder in vendor/basemaps.js): the localized name for
# the configured language, the generic `name`, and the secondary
# `name2`/`name3` slots. The app pins lang="en" (app.js), so these are the
# only fields whose glyphs can ever be requested at runtime. Scanning ONLY
# these - instead of every tile property - stops untranslated `name:ko` /
# `name:ja` / `pgf:name:hi` fields (present in planet-extract basemaps for
# i18n but never rendered here) from dragging in whole CJK / Hangul /
# Devanagari glyph ranges, and the Devanagari face, that no client ever
# fetches. For a typical English map this is the single biggest deploy-size
# lever (~6.6 MB -> ~1.8 MB of glyphs). If the app's basemap `lang` ever
# changes from "en", add the matching `name:<lang>` entries here.
RENDERED_NAME_FIELDS = {
    "name",
    "name:en",
    "name2",
    "name2:en",
    "name3",
    "name3:en",
}


def collect_text_from_geojson(path):
    """Extract all string property values from a GeoJSON file."""
    chars = set()
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        for feat in data.get("features", []):
            for v in feat.get("properties", {}).values():
                if isinstance(v, str):
                    chars.update(v)
    except (FileNotFoundError, json.JSONDecodeError):
        pass
    return chars


def collect_text_from_config(config):
    """Extract every string value from a (nested) config structure.

    Feeds the webfont coverage check: curator-authored config strings
    (brand name, welcome text, route names, ...) all surface in DOM
    chrome. Over-collects on purpose - a file path or internal key that
    never renders costs nothing to scan, and in practice those are
    ASCII, while missing a rendered string would silence the warning
    this exists to raise.
    """
    chars = set()
    if isinstance(config, str):
        chars.update(config)
    elif isinstance(config, dict):
        for v in config.values():
            chars |= collect_text_from_config(v)
    elif isinstance(config, (list, tuple)):
        for v in config:
            chars |= collect_text_from_config(v)
    return chars


def collect_text_from_pmtiles(path, rendered_fields=RENDERED_NAME_FIELDS, minzoom=0):
    """Extract rendered-label text from a PMTiles vector tile archive.

    Only the name fields the style actually renders (``rendered_fields``)
    are scanned; other localized `name:*` / `pgf:*` tile properties exist
    for i18n but are never painted, so counting them would keep glyph
    ranges no client ever fetches. See RENDERED_NAME_FIELDS.

    ``minzoom`` skips tiles below the zoom the app can reach (the camera
    clamps to pmtiles_util.MIN_ZOOM). Extraction already drops those tiles
    (pmtiles_util.EXTRACT_MINZOOM), but a cached pre-bound archive still
    carries z0-z5 world tiles whose place names would drag global-script
    glyph ranges into the trim; the guard keeps the scan honest either
    way.
    """
    result = _scan_pmtiles(path, rendered_fields, minzoom)
    return None if result is None else result[0]


def _scan_pmtiles(path, rendered_fields, minzoom):
    """collect_text_from_pmtiles' scan, also saying whether it read every
    tile: (chars, complete), or None when the libraries are missing."""
    try:
        import mapbox_vector_tile
        import pmtiles.reader as pmreader
    except ImportError:
        return None  # Signal that scanning is unavailable

    chars = set()
    complete = False
    try:
        with open(path, "rb") as f:
            mm = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
            try:

                def get_bytes(offset, length):
                    return mm[offset : offset + length]

                count = 0
                skipped = 0
                for zxy, data in pmreader.all_tiles(get_bytes):
                    if zxy[0] < minzoom:
                        skipped += 1
                        continue
                    try:
                        raw = gzip.decompress(data)
                    except (gzip.BadGzipFile, OSError):
                        raw = data
                    try:
                        decoded = mapbox_vector_tile.decode(raw)
                    except Exception:
                        continue
                    for layer in decoded.values():
                        for feat in layer.get("features", []):
                            props = feat.get("properties", {})
                            for k in rendered_fields:
                                v = props.get(k)
                                if isinstance(v, str):
                                    chars.update(v)
                    count += 1
                below = f" (skipped {skipped} below zoom {minzoom})" if skipped else ""
                console.detail(f"Scanned {count} basemap tiles{below}")
                complete = True
            finally:
                mm.close()
    except Exception as e:
        # The scan is best-effort, and a basemap cut short by a failed
        # fetch must not crash it: mmap refuses a zero-byte file with
        # ValueError, and the reader rejects other damage with errors
        # of its own (a bad magic number, a short directory). Fall
        # through with whatever chars we have.
        console.warn(f"Could not read basemap for font scan: {type(e).__name__}: {e}")
    return chars, complete


# The basemap's character set, kept beside the archive. The scan decodes
# every tile in pure Python (seconds on a large map) and its answer only
# changes when the basemap step rewrites the archive. The .sig suffix
# keeps it out of the service worker, precompression and every deploy
# exclude list, like the archive's own signature.
GLYPH_SCAN_SUFFIX = ".glyphs.sig"


def _glyph_scan_key(path, minzoom):
    """What the scan's answer depends on, or None when the archive has no
    signature to vouch for its inputs (then the scan always runs)."""
    try:
        with open(path + ".sig", encoding="utf-8") as f:
            sig = f.read().strip()
        st = os.stat(path)
    except OSError:
        return None
    return {
        "sig": sig,
        "size": st.st_size,
        "mtime_ns": st.st_mtime_ns,
        "minzoom": minzoom,
        "fields": sorted(RENDERED_NAME_FIELDS),
    }


def basemap_chars(path, minzoom=0):
    """collect_text_from_pmtiles for the build's basemap, reusing the
    last scan's answer while the archive, its signature and the scan
    bounds are unchanged. Falls back to a fresh scan otherwise."""
    key = _glyph_scan_key(path, minzoom)
    sidecar = path + GLYPH_SCAN_SUFFIX
    if key is not None:
        try:
            with open(sidecar, encoding="utf-8") as f:
                saved = json.load(f)
            if saved.get("key") == key and isinstance(saved.get("chars"), str):
                console.detail("Basemap characters: reused the previous scan")
                return set(saved["chars"])
        except (OSError, ValueError, AttributeError):
            pass
    result = _scan_pmtiles(path, RENDERED_NAME_FIELDS, minzoom)
    if result is None:
        return None
    chars, complete = result
    # A partial scan (a damaged archive) is never remembered, so the
    # next build tries again.
    if key is not None and complete:
        tmp = sidecar + ".tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"key": key, "chars": "".join(sorted(chars))}, f)
            os.replace(tmp, sidecar)
        except OSError as e:
            console.warn(f"could not write {sidecar}: {e}")
    else:
        try:
            os.remove(sidecar)
        except OSError:
            pass
    return chars


def compute_needed_ranges(chars):
    """Compute the set of PBF range tuples needed for the given characters.

    Each PBF file covers 256 Unicode codepoints (e.g. 0-255, 256-511).
    Always includes 0-255 (Basic Latin) as a baseline.
    """
    ranges = {(0, 255)}  # Always include Basic Latin
    for c in chars:
        cp = ord(c)
        start = (cp // 256) * 256
        ranges.add((start, start + 255))
    return ranges


def determine_needed_faces(chars, available_faces):
    """Determine which font face directories to include.

    Basemap faces are always included. Script-specific faces are included
    only when the data contains characters from their Unicode blocks.
    """
    needed = set()
    codepoints = {ord(c) for c in chars}

    for face in available_faces:
        # Always include basemap faces
        if face in BASEMAP_FACES:
            needed.add(face)
            continue

        # Check script-specific faces against their Unicode blocks
        blocks = SCRIPT_FONT_BLOCKS.get(face)
        if blocks:
            for block_start, block_end in blocks:
                if any(block_start <= cp <= block_end for cp in codepoints):
                    needed.add(face)
                    break
        else:
            # Unknown face not in basemap or script list - skip with warning
            console.warn(
                f"Unknown font face '{face}' - skipping "
                f"(add to SCRIPT_FONT_BLOCKS in font_trimmer.py if needed)"
            )

    return needed


def load_webfont_coverage(webfonts_src):
    """Union of codepoints covered by the bundled UI webfonts.

    Reads the committed .coverage.json sidecars (regenerated by
    tools/update_webfont_coverage.py whenever a .woff2 changes) rather
    than parsing the WOFF2 itself, so the build needs no font-parsing
    dependencies. Returns None when no sidecar exists, which callers
    treat as "coverage unknown - skip the check".
    """
    if not os.path.isdir(webfonts_src):
        return None
    ranges = []
    for fname in sorted(os.listdir(webfonts_src)):
        if not fname.endswith(".coverage.json"):
            continue
        try:
            with open(os.path.join(webfonts_src, fname), encoding="utf-8") as f:
                ranges.extend(json.load(f)["codepoint_ranges"])
        except (OSError, ValueError, KeyError, TypeError) as e:
            console.warn(f"Unreadable webfont coverage sidecar {fname}: {e}")
    if not ranges:
        return None
    covered = set()
    for start, end in ranges:
        covered.update(range(start, end + 1))
    return covered


def check_webfont_coverage(chars, webfonts_src):
    """Warn about characters the bundled UI webfont cannot render.

    DOM chrome text (popups, routes panel, marker chips, config-driven
    strings) renders in the self-hosted webfont; a character outside its
    subset silently falls back to the platform system font, re-introducing
    exactly the per-OS rendering drift the bundle exists to remove. This
    makes that fallback visible at build time. Warn-only by design: a
    stray character in one OSM name shouldn't block a deploy.

    Returns the set of uncovered characters (empty when fully covered,
    None when no coverage sidecar is available to check against).
    """
    covered = load_webfont_coverage(webfonts_src)
    if covered is None:
        console.info("No webfont coverage sidecar - skipping UI font coverage check")
        return None
    # Controls and whitespace never draw visible glyphs; spaces in
    # particular are in every fallback font at identical advance.
    missing = {c for c in chars if ord(c) not in covered and not c.isspace() and ord(c) >= 0x20}
    if missing:
        sample = ", ".join(f"'{c}' (U+{ord(c):04X})" for c in sorted(missing)[:10])
        more = f" (+{len(missing) - 10} more)" if len(missing) > 10 else ""
        console.warn(
            f"{len(missing)} character(s) in map text fall outside the bundled UI font "
            f"and will render in platform system fonts: {sample}{more}. "
            f"Consider vendoring a covering subset in assets/webfonts/ "
            f"(then run tools/update_webfont_coverage.py)."
        )
    return missing


def warn_uncovered_canvas_ranges(all_chars, needed_ranges, needed_faces, fonts_src):
    """Warn about needed glyph ranges that exist in NO shipped face.

    The trimmer adapts to whatever characters the data contains, but it
    can only ship ranges that exist under assets/fonts/ - a script with
    no vendored face (e.g. CJK) previously sailed through silently and
    rendered as tofu boxes on the map canvas at runtime.
    """
    available = set()
    for face in needed_faces:
        face_src = os.path.join(fonts_src, face)
        try:
            available.update(f for f in os.listdir(face_src) if f.endswith(".pbf"))
        except OSError:
            continue
    missing = sorted(
        (start, end) for start, end in needed_ranges if f"{start}-{end}.pbf" not in available
    )
    if not missing:
        return missing
    examples = []
    for start, end in missing[:5]:
        sample = "".join(c for c in sorted(all_chars) if start <= ord(c) <= end)[:3]
        examples.append(f"U+{start:04X}-{end:04X} ('{sample}')")
    more = f" (+{len(missing) - 5} more ranges)" if len(missing) > 5 else ""
    console.warn(
        f"{len(missing)} glyph range(s) needed by map text exist in no shipped font "
        f"face - those characters will render as boxes on the map canvas: "
        f"{', '.join(examples)}{more}. Add a covering face to assets/fonts/ and "
        f"SCRIPT_FONT_BLOCKS in font_trimmer.py."
    )
    return missing


class TrimPlan(NamedTuple):
    """What copy_trimmed_fonts will copy. ``copy_all`` means the basemap
    could not be scanned, so every face and range ships; ``chars``,
    ``ranges`` and ``faces`` are then unused."""

    copy_all: bool
    chars: set
    ranges: set
    faces: set
    available_faces: list


def plan_trim(output_dir, fonts_src, minzoom=0):
    """Decide which faces and PBF ranges a build into ``output_dir`` keeps.

    Shared by copy_trimmed_fonts and the dry-run CLI, so the dry run
    reports what the build would actually do (including the copy-all
    fallback). The basemap scan goes through basemap_chars, so it reuses
    (and may refresh) the archive's ``.glyphs.sig`` scan cache.
    ``minzoom`` bounds the basemap scan (see collect_text_from_pmtiles).
    """
    available_faces = [
        d for d in os.listdir(fonts_src) if os.path.isdir(os.path.join(fonts_src, d))
    ]
    console.detail("Scanning map data for font trimming...")
    all_chars = set()

    # No basemap (a --no-basemap build into a fresh directory) means no
    # basemap labels can render, so trails, POIs, event shapes and the
    # 0-255 baseline cover every glyph the page needs.
    basemap_path = os.path.join(output_dir, "basemap.pmtiles")
    if os.path.exists(basemap_path):
        found = basemap_chars(basemap_path, minzoom=minzoom)
        if found is None:
            return TrimPlan(True, set(), set(), set(available_faces), available_faces)
        all_chars.update(found)
    else:
        console.detail("No basemap - font scan covers trails and POIs only")

    for geojson_name in ["trails.geojson", "pois.geojson", "event.geojson"]:
        all_chars.update(collect_text_from_geojson(os.path.join(output_dir, geojson_name)))

    return TrimPlan(
        False,
        all_chars,
        compute_needed_ranges(all_chars),
        determine_needed_faces(all_chars, available_faces),
        available_faces,
    )


def copy_trimmed_fonts(output_dir, fonts_src, minzoom=0):
    """Copy only the needed font face directories and PBF range files.

    Scans basemap PMTiles and GeoJSON data to determine which Unicode
    ranges are actually used, then copies only matching PBF files.
    ``minzoom`` bounds the basemap scan (see collect_text_from_pmtiles).
    """
    if not os.path.exists(fonts_src) or not os.listdir(fonts_src):
        console.warn(f"Fonts not found at {fonts_src}")
        console.info("Download from: https://github.com/protomaps/basemaps-assets/releases")
        return

    fonts_dst = os.path.join(output_dir, "fonts")
    if os.path.exists(fonts_dst):
        shutil.rmtree(fonts_dst)

    plan = plan_trim(output_dir, fonts_src, minzoom)
    if plan.copy_all:
        # PMTiles libraries not available - fall back to full copy
        console.warn("pmtiles/mapbox-vector-tile not installed - copying all fonts")
        shutil.copytree(fonts_src, fonts_dst)
        return
    all_chars = plan.chars
    needed_ranges = plan.ranges
    available_faces = plan.available_faces
    needed_faces = plan.faces

    # Copy only needed PBF files from needed faces. The directory is made
    # here, not by the face loop, so the license copy below has a target
    # even when no face is needed.
    os.makedirs(fonts_dst, exist_ok=True)
    total_original = 0
    total_copied = 0
    range_filenames = {f"{s}-{e}.pbf" for s, e in needed_ranges}

    for face in sorted(needed_faces):
        face_src = os.path.join(fonts_src, face)
        face_dst = os.path.join(fonts_dst, face)
        os.makedirs(face_dst, exist_ok=True)

        all_pbfs = [f for f in os.listdir(face_src) if f.endswith(".pbf")]
        copied = 0
        for pbf in all_pbfs:
            src_path = os.path.join(face_src, pbf)
            total_original += os.path.getsize(src_path)
            if pbf in range_filenames:
                shutil.copy2(src_path, os.path.join(face_dst, pbf))
                total_copied += os.path.getsize(src_path)
                copied += 1

        console.detail(f"Font: {face} - {copied}/{len(all_pbfs)} ranges")

    # Also copy non-font files (like OFL.txt license)
    for item in os.listdir(fonts_src):
        src_path = os.path.join(fonts_src, item)
        if os.path.isfile(src_path):
            shutil.copy2(src_path, os.path.join(fonts_dst, item))

    # Count original total including skipped faces
    for face in available_faces:
        if face not in needed_faces:
            face_src = os.path.join(fonts_src, face)
            for pbf in os.listdir(face_src):
                if pbf.endswith(".pbf"):
                    total_original += os.path.getsize(os.path.join(face_src, pbf))

    skipped_faces = set(available_faces) - needed_faces
    saved_mb = (total_original - total_copied) / (1024 * 1024)
    console.detail(
        f"Fonts: {total_copied / (1024 * 1024):.1f} MB "
        f"(trimmed {saved_mb:.1f} MB, "
        f"{len(needed_faces)}/{len(available_faces)} faces, "
        f"{len(needed_ranges)}/256 ranges)"
    )
    if skipped_faces:
        console.detail(f"Skipped faces: {', '.join(sorted(skipped_faces))}")

    warn_uncovered_canvas_ranges(all_chars, needed_ranges, needed_faces, fonts_src)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description="Dry-run: scan a build dir and report which fonts/ranges would be kept."
    )
    parser.add_argument("output_dir", help="Build output directory to scan")
    parser.add_argument(
        "fonts_src",
        nargs="?",
        default=os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "assets", "fonts"
        ),
        help="Fonts source directory (default: assets/fonts)",
    )
    args = parser.parse_args()

    output_dir = args.output_dir
    fonts_src = args.fonts_src

    console.step(f"Scanning: {output_dir}")
    console.step(f"Fonts source: {fonts_src}")
    console.blank()

    if not os.path.isdir(fonts_src) or not os.listdir(fonts_src):
        console.error(f"Fonts not found at {fonts_src}")
        raise SystemExit(1)
    plan = plan_trim(output_dir, fonts_src, EXTRACT_MINZOOM)
    available_faces = plan.available_faces
    if plan.copy_all:
        # The build's fallback when the basemap cannot be scanned.
        console.step("Basemap scan unavailable: the build would copy every font")
        needed_faces = set(available_faces)
    else:
        all_chars = plan.chars
        console.step(f"\nUnique characters: {len(all_chars)}")
        needed_ranges = plan.ranges
        console.step(f"PBF ranges needed: {len(needed_ranges)}/256")
        needed_faces = plan.faces
        console.step(f"Font faces needed: {len(needed_faces)}/{len(available_faces)}")
        console.info(f"Included: {', '.join(sorted(needed_faces))}")
        skipped = set(available_faces) - needed_faces
        if skipped:
            console.info(f"Skipped: {', '.join(sorted(skipped))}")
        warn_uncovered_canvas_ranges(all_chars, needed_ranges, needed_faces, fonts_src)

    # Estimate size savings
    range_filenames = {f"{s}-{e}.pbf" for s, e in plan.ranges}
    total_original = 0
    total_kept = 0
    for face in available_faces:
        face_dir = os.path.join(fonts_src, face)
        for pbf in os.listdir(face_dir):
            if not pbf.endswith(".pbf"):
                continue
            size = os.path.getsize(os.path.join(face_dir, pbf))
            total_original += size
            if face in needed_faces and (plan.copy_all or pbf in range_filenames):
                total_kept += size

    console.step(f"\nOriginal: {total_original / (1024 * 1024):.1f} MB")
    console.step(f"Trimmed:  {total_kept / (1024 * 1024):.1f} MB")
    console.step(
        f"Savings:  {(total_original - total_kept) / (1024 * 1024):.1f} MB "
        f"({100 * (1 - total_kept / total_original):.0f}%)"
    )
