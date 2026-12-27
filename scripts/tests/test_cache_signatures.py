"""Tests for the trail-data refetch decision in cache_signatures.py.

Contract: a config edit that changes what fetch_trails() consumes
(relations, osm_file, scale) forces a refetch, a styling or
direction_schedule edit never does, and a trails.geojson changed behind the build's back is refetched.
"""

import cache_signatures
import pytest
from cache_signatures import (
    BASE_FORMAT_CHANGED,
    COURSE_MODE_CHANGED,
    _pmtiles_needs_regen,
    _save_signature,
    _trails_content_hash,
    _trails_fetch_fingerprint,
    _trails_needs_refetch,
    trails_sidecar,
)

CONFIG = {
    "relations": [3, 1, 2],
    "bbox": [-83.5, 42.6, -83.4, 42.7],
    "relation_colors": {1: "#ff0000"},
}


@pytest.fixture
def built(tmp_path):
    """A trails.geojson with the sidecar a successful build would leave."""
    path = str(tmp_path / "trails.src.geojson")
    with open(path, "w", encoding="utf-8") as f:
        f.write('{"features": []}')
    _save_signature(path, trails_sidecar(CONFIG, path))
    return path


def test_fingerprint_ignores_relation_order():
    shuffled = dict(CONFIG, relations=[2, 3, 1])
    assert _trails_fetch_fingerprint(shuffled) == _trails_fetch_fingerprint(CONFIG)


def test_fingerprint_changes_with_every_fetch_input():
    base = _trails_fetch_fingerprint(CONFIG)
    for key, value in (
        ("relations", [1, 2, 3, 4]),
        ("clipped_relations", [1]),
        ("winter_relations", [1]),
        ("summer_relations", [2]),
        ("emergency_access_relations", [3]),
        ("osm_file", "trails.osm"),
    ):
        assert _trails_fetch_fingerprint(dict(CONFIG, **{key: value})) != base, key


def test_fingerprint_ignores_styling_and_custom_routes():
    base = _trails_fetch_fingerprint(CONFIG)
    edited = dict(
        CONFIG,
        relation_colors={1: "#0000ff"},
        custom_routes=[{"name": "x"}],
        # Resolved at inject and enrich time; the fetch never reads it.
        direction_schedule={"reverse_days": ["tuesday"]},
    )
    assert _trails_fetch_fingerprint(edited) == base


def test_content_hash_of_a_missing_file_is_none(tmp_path):
    assert _trails_content_hash(str(tmp_path / "nope.geojson")) is None


def test_unchanged_config_and_file_reuse_the_cache(built):
    assert _trails_needs_refetch(built, CONFIG) == (False, None)


def test_changed_relations_trigger_a_refetch(built):
    needs, reason = _trails_needs_refetch(built, dict(CONFIG, relations=[1, 2, 3, 4]))
    assert needs
    assert "fetch inputs changed" in reason


def test_styling_edit_does_not_trigger_a_refetch(built):
    config = dict(CONFIG, relation_colors={1: "#0000ff"})
    assert _trails_needs_refetch(built, config) == (False, None)


def test_bbox_edit_leaves_trails_alone_but_re_extracts_tiles(built, tmp_path):
    # Trails are fetched by relation id, so the bbox only keys the tiles.
    moved = dict(CONFIG, bbox=[-84.0, 42.6, -83.4, 42.7])
    assert _trails_needs_refetch(built, moved) == (False, None)

    tiles = str(tmp_path / "basemap.pmtiles")
    with open(tiles, "wb") as f:
        f.write(b"x")
    _save_signature(tiles, "bbox=-83.5000,42.6000,-83.4000,42.7000;maxzoom=14;minzoom=0")
    assert _pmtiles_needs_regen(tiles, CONFIG["bbox"], 14) == (False, None)
    assert _pmtiles_needs_regen(tiles, moved["bbox"], 14)[0] is True


def test_file_changed_behind_the_build_triggers_a_refetch(built):
    with open(built, "w", encoding="utf-8") as f:
        f.write('{"features": [{"truncated": true}]}')
    needs, reason = _trails_needs_refetch(built, CONFIG)
    assert needs
    assert "changed on disk" in reason


def test_missing_file_triggers_a_refetch(tmp_path):
    assert _trails_needs_refetch(str(tmp_path / "gone.geojson"), CONFIG) == (True, "file missing")


def test_missing_sidecar_triggers_a_refetch(tmp_path):
    # Without the sidecar neither the fingerprint nor the content guard
    # can vouch for the base, so a relation added since would be missed.
    path = tmp_path / "trails.src.geojson"
    path.write_text("{}", encoding="utf-8")
    needs, reason = _trails_needs_refetch(str(path), CONFIG)
    assert needs
    assert "sidecar missing" in reason


def test_sidecar_without_a_content_line_is_trusted(tmp_path):
    path = str(tmp_path / "trails.src.geojson")
    with open(path, "w", encoding="utf-8") as f:
        f.write("{}")
    _save_signature(path, _trails_fetch_fingerprint(CONFIG)
                    + f"\ntrails-format={cache_signatures.TRAILS_BASE_FORMAT}")
    assert _trails_needs_refetch(path, CONFIG) == (False, None)


def test_a_base_format_bump_refetches_an_existing_base(built, monkeypatch):
    assert _trails_needs_refetch(built, CONFIG) == (False, None)
    monkeypatch.setattr(cache_signatures, "TRAILS_BASE_FORMAT",
                        cache_signatures.TRAILS_BASE_FORMAT + 1)
    assert _trails_needs_refetch(built, CONFIG) == (True, BASE_FORMAT_CHANGED)


def test_a_base_from_before_directed_routes_is_stale(tmp_path):
    # Format 10 bases carry no `ride`.
    path = str(tmp_path / "trails.src.geojson")
    with open(path, "w", encoding="utf-8") as f:
        f.write("{}")
    _save_signature(path, _trails_fetch_fingerprint(CONFIG) + "\ntrails-content="
                    + _trails_content_hash(path) + "\ntrails-format=10")
    assert _trails_needs_refetch(path, CONFIG) == (True, BASE_FORMAT_CHANGED)


def test_a_color_mode_edit_is_stale_only_where_a_relation_is_tagged_oneway(built):
    # A course is directed in route mode only, so its mode shapes the base.
    difficulty = dict(CONFIG, color_by_difficulty=[1])
    assert _trails_needs_refetch(built, difficulty) == (False, None)

    _save_signature(built, trails_sidecar(CONFIG, built, [1], {"9": ["1"]}))
    assert _trails_needs_refetch(built, CONFIG) == (False, None)
    assert _trails_needs_refetch(built, dict(CONFIG, color_by_difficulty=[2])) == (False, None)
    assert _trails_needs_refetch(built, difficulty) == (True, COURSE_MODE_CHANGED)
    # A super-relation's entry reaches the course as it does at fetch time
    assert _trails_needs_refetch(
        built, dict(CONFIG, color_by_difficulty=[9])) == (True, COURSE_MODE_CHANGED)


@pytest.mark.parametrize("record", [
    '{"modes": null, "expansions": {}}',
    '{"modes": {"1": "route"}, "expansions": 1}',
    '{"modes": {"1": "route"}, "expansions": null}',
    '{"modes": {"1": "route"}, "expansions": {"9": 1}}',
    '[]',
    '{"modes": {"1": "rou',
])
@pytest.mark.parametrize("edit", [{}, {"color_by_difficulty": [9]}])
def test_a_damaged_course_modes_line_is_stale(built, record, edit):
    # Every shape is stale whatever the config lists: some shapes only fail
    # once a color list is looked up in them.
    config = dict(CONFIG, **edit)
    _save_signature(built, trails_sidecar(config, built) + "\ntrails-course-modes=" + record)
    assert _trails_needs_refetch(built, config) == (True, COURSE_MODE_CHANGED)


def test_a_map_without_a_tagged_relation_keeps_its_sidecar_text(built):
    assert trails_sidecar(CONFIG, built, [], {"9": ["1"]}) == (
        _trails_fetch_fingerprint(CONFIG)
        + "\ntrails-content=" + _trails_content_hash(built)
        + f"\ntrails-format={cache_signatures.TRAILS_BASE_FORMAT}")


def test_a_format_bump_with_a_config_edit_is_a_real_change(built, monkeypatch):
    # Only an unchanged config at an older format skips the diff report;
    # a relation added in the same build must still be reported.
    monkeypatch.setattr(cache_signatures, "TRAILS_BASE_FORMAT",
                        cache_signatures.TRAILS_BASE_FORMAT + 1)
    needs, reason = _trails_needs_refetch(built, dict(CONFIG, relations=[1, 2, 3, 4]))
    assert needs and reason != BASE_FORMAT_CHANGED


def test_a_sidecar_from_before_the_format_line_is_a_format_change(tmp_path):
    # Format 5 sidecars carry no format line and are stale on format alone.
    path = str(tmp_path / "trails.src.geojson")
    with open(path, "w", encoding="utf-8") as f:
        f.write("{}")
    _save_signature(path, "trails-fp=0123456789abcdef\ntrails-content=" + _trails_content_hash(path))
    assert _trails_needs_refetch(path, CONFIG) == (True, BASE_FORMAT_CHANGED)


def test_fingerprint_changes_with_the_difficulty_scale():
    # The scale decides whether the ITRS fields join the merge signature, so
    # flipping it must re-derive the base. Unset means imba.
    base = _trails_fetch_fingerprint(CONFIG)
    assert _trails_fetch_fingerprint(dict(CONFIG, difficulty_scale="itrs")) != base
    assert _trails_fetch_fingerprint(dict(CONFIG, difficulty_scale="imba")) == base


def test_event_relation_is_in_the_fingerprint():
    a = {"osm_file": "", "event_mode": {"relation": "race1"}}
    b = {"osm_file": "", "event_mode": {"relation": "race2"}}
    assert _trails_fetch_fingerprint(a) != _trails_fetch_fingerprint(b)


def test_maps_without_an_event_relation_keep_their_fingerprint():
    plain = {"relations": [1]}
    assert _trails_fetch_fingerprint(plain) == _trails_fetch_fingerprint(
        {"relations": [1], "event_mode": {"featured": [1]}})
