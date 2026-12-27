"""Tests for validate_config.py - a representative slice of the config linter.

The validator is large and was previously untested; these cover the core
contract (clean config passes; common mistakes are caught) rather than every
rule.

Run from repo root:
    python -m pytest scripts/tests/test_validate_config.py -v
"""

import contextlib
import os
import shutil
import tempfile

import pytest
from validate_config import (
    _RETIRED_KEYS,
    EVENT_KINDS,
    assert_spec_coverage,
    validate_config,
)

import build

# A minimal valid LineString FeatureCollection, used to satisfy the
# geometry path-existence + content checks in route-only test configs.
_GEOJSON = (
    '{"type":"FeatureCollection","features":[{"type":"Feature","properties":{},'
    '"geometry":{"type":"LineString","coordinates":[[-85.3,42.3],[-85.31,42.31]]}}]}'
)


@contextlib.contextmanager
def _geojson_file():
    """Yield the path to a temp .json holding a valid LineString FC."""
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        f.write(_GEOJSON)
        path = f.name
    try:
        yield path
    finally:
        os.unlink(path)

# Smallest config the validator accepts cleanly (identity + one relation).
BASE = {"name": "T", "slug": "t", "title": "T Map", "relations": [12345678]}


def _errors(**overrides):
    cfg = dict(BASE)
    cfg.update(overrides)
    errors, _warnings = validate_config(cfg)
    return errors


def _warnings(**overrides):
    cfg = dict(BASE)
    cfg.update(overrides)
    _errors, warnings = validate_config(cfg)
    return warnings


def test_minimal_config_is_valid():
    errors, _ = validate_config(dict(BASE))
    assert errors == [], errors


def test_unknown_top_level_key_rejected():
    assert any("totally_unknown_key" in e for e in _errors(totally_unknown_key=1))


def test_reversed_bbox_rejected():
    # west must be < east; a reversed bbox should be flagged.
    assert any("bbox" in e for e in _errors(bbox=[10.0, 20.0, 5.0, 25.0]))


def test_wrong_scalar_type_rejected():
    assert any("show_distance" in e for e in _errors(show_distance="yes"))


# --- geometry source: relations | custom_routes | event_mode.routes -------

def test_event_mode_routes_without_relations_is_valid():
    # A race/event map can ship a GeoJSON route alone, no OSM relations.
    with _geojson_file() as geom:
        cfg = {
            "name": "E",
            "slug": "e",
            "title": "E Map",
            "event_mode": {
                "routes": [
                    {"id": "course", "name": "Course", "color": "#d00", "geometry": geom}
                ]
            },
        }
        errors, _ = validate_config(cfg)
    assert errors == [], errors


def test_custom_routes_without_relations_is_valid():
    with _geojson_file() as geom:
        cfg = {
            "name": "C",
            "slug": "c",
            "title": "C Map",
            "custom_routes": [
                {"id": "loop", "name": "Loop", "color": "#08c", "geometry": geom}
            ],
        }
        errors, _ = validate_config(cfg)
    assert errors == [], errors


def test_custom_route_oneway_reversible_rejected():
    # 'reversible' needs a direction_schedule.per_route entry, which is
    # keyed by OSM relation id; a custom route can never satisfy it, so
    # blessing it here guaranteed a template_inject build failure.
    with _geojson_file() as geom:
        base = {"id": "loop", "name": "Loop", "color": "#08c", "geometry": geom}
        for ow, ok in (("yes", True), ("-1", True), ("", True), ("reversible", False)):
            cfg = {
                "name": "C",
                "slug": "c",
                "title": "C Map",
                "custom_routes": [dict(base, oneway=ow)],
            }
            errors, _ = validate_config(cfg)
            if ok:
                assert errors == [], (ow, errors)
            else:
                assert any("reversible" in e for e in errors), errors


def test_no_geometry_source_rejected():
    # No relations, no custom_routes, no event_mode.routes → nothing to render.
    cfg = {"name": "N", "slug": "n", "title": "N Map"}
    errors, _ = validate_config(cfg)
    assert any("relations" in e or "geometry source" in e for e in errors), errors


def test_empty_relations_without_other_source_rejected():
    # The structurally-useless `relations: []` still fails on its own.
    assert any("relations" in e for e in _errors(relations=[]))


# --- relation_names (per-route display-name overrides) ---------------------

def test_relation_names_valid():
    assert _errors(relation_names={12345678: "Mountain Bike Trail"}) == []


def test_relation_names_non_int_key_rejected():
    errors = _errors(relation_names={"not-an-id": "Trail"})
    assert any("relation_names" in e and "not an OSM relation ID" in e for e in errors), errors


def test_relation_names_empty_value_rejected():
    errors = _errors(relation_names={12345678: "  "})
    assert any("relation_names[12345678]" in e for e in errors), errors


def test_relation_names_non_string_value_rejected():
    errors = _errors(relation_names={12345678: 42})
    assert any("relation_names[12345678]" in e for e in errors), errors


# --- event_mode.gpx (downloadable course files) ----------------------------

@contextlib.contextmanager
def _gpx_file():
    """Yield the path to a temp .gpx file (content irrelevant - the
    validator only checks existence; files are copied verbatim)."""
    with tempfile.NamedTemporaryFile("w", suffix=".gpx", delete=False) as f:
        f.write("<gpx/>")
        path = f.name
    try:
        yield path
    finally:
        os.unlink(path)


def _gpx_errors(gpx):
    """Validate BASE + an event_mode block carrying `gpx`. `featured`
    satisfies event mode's routes-or-featured requirement so the only
    errors under test are the gpx ones."""
    return _errors(event_mode={"featured": [12345678], "gpx": gpx})


def test_event_gpx_valid():
    with _gpx_file() as p:
        assert _gpx_errors({"routes": [{"name": "Course", "file": p}]}) == []


def test_event_gpx_missing_name_rejected():
    with _gpx_file() as p:
        errors = _gpx_errors({"routes": [{"file": p}]})
    assert any("gpx.routes[0].name" in e for e in errors), errors


def test_event_gpx_reserved_source_key_rejected():
    # `relation:` / `route:` are reserved for the deferred generation
    # feature - rejected with a forward-looking message, not silently
    # accepted or treated as a generic unknown key.
    errors = _gpx_errors({"routes": [{"name": "Course", "relation": -129}]})
    assert any("not implemented" in e for e in errors), errors


def test_event_gpx_duplicate_basename_rejected():
    # Filenames are preserved into the build's gpx/ dir, so two entries
    # sharing a basename would silently overwrite each other.
    with _gpx_file() as p:
        errors = _gpx_errors(
            {"routes": [{"name": "A", "file": p}, {"name": "B", "file": p}]}
        )
    assert any("duplicate filename" in e for e in errors), errors


def test_event_gpx_missing_file_rejected():
    errors = _gpx_errors(
        {"routes": [{"name": "Course", "file": "/nonexistent/course.gpx"}]}
    )
    assert any("file not found" in e for e in errors), errors


# ---------------------------------------------------------------------------
# Nested-dict sub-schemas (invalid nested input must be reported)
# ---------------------------------------------------------------------------


def test_title_optional():
    # `title` is an optional override; build.load_config derives
    # "{name} Map" when it is absent.
    cfg = dict(BASE)
    del cfg["title"]
    errors, _ = validate_config(cfg)
    assert errors == [], errors


def test_hub_colors_validated():
    assert any("hub_color" in e for e in _errors(hub_color="#zzzzzz"))
    assert any("hub_text_color" in e for e in _errors(hub_text_color="#zzzzzz"))
    assert any("hub_border_color" in e for e in _errors(hub_border_color="#zzzzzz"))


def test_color_names_checked_against_the_css_set():
    errs = _errors(relation_colors={12345678: "notacolor"})
    assert any("relation_colors" in e and "'notacolor'" in e and "hex color" in e for e in errs)
    # Case-insensitive, and the same check covers the other color keys.
    assert _errors(relation_colors={12345678: "RebeccaPurple"}) == []
    assert any("hub_color" in e for e in _errors(hub_color="wite"))
    assert any("default_trail_color" in e for e in _errors(default_trail_color="grayy"))
    assert any("event_mode.poi_color" in e for e in _errors(
        event_mode={"featured": [12345678], "poi_color": "nope"}))
    assert _errors(hub_color="transparent") == []
    assert _errors(hub_color="currentcolor") != []


def test_line_colors_must_be_opaque():
    # A clear fill lets the casing show through, so a line draws gray
    # instead of vanishing. Marker fills keep both forms.
    for bad in ("transparent", "#F0C04080"):
        assert any("relation_colors" in e for e in _errors(relation_colors={12345678: bad})), bad
        assert any("default_trail_color" in e for e in _errors(default_trail_color=bad)), bad
        assert _errors(marker_color=bad) == [], bad
    assert _errors(relation_colors={12345678: "#F0C040"}) == []
    # Nine letters, like the hex-with-alpha form, but a plain name.
    assert _errors(relation_colors={12345678: "royalblue"}) == []


def test_featured_child_of_super_relation_error_explains_itself():
    errs = _errors(event_mode={"featured": [99999999]})
    assert any("is not present in" in e and "add the id to `relations`" in e for e in errs), errs


def test_marker_shape_validated():
    assert any("marker_shape" in e for e in _errors(marker_shape="triangle"))
    assert _errors(marker_shape="box") == []
    assert _errors(marker_shape="pill") == []
    assert _errors(marker_shape="circle") == []
    assert _errors(marker_shape="diamond") == []


def test_default_trail_color_dict_shape_validated():
    errs = _errors(default_trail_color={"colour": "#123456", "pattern": "2 2", "cap": "rond"})
    assert any("default_trail_color.colour" in e and "'color'" in e for e in errs), errs
    assert any("default_trail_color.pattern" in e for e in errs), errs
    assert any("default_trail_color.cap" in e for e in errs), errs
    assert (
        _errors(default_trail_color={"color": "#123456", "pattern": [2, 2], "cap": "round"}) == []
    )


def test_per_route_spec_shape_validated():
    errs = _errors(direction_schedule={"per_route": {123: {"reverse_day": ["monday"]}}})
    assert any("reverse_day" in e and "did you mean" in e for e in errs), errs
    # A spec whose reverse_days didn't parse becomes an EMPTY override
    # (disabling reversal for the route) - so its absence is an error...
    assert any("missing reverse_days" in e for e in errs), errs
    # ...while an explicit empty list is the documented opt-out.
    assert _errors(direction_schedule={"per_route": {123: {"reverse_days": []}}}) == []


def test_dashed_relations_dict_shape_validated():
    errs = _errors(dashed_relations={456: {"pattern": [4, 2], "colors": "#000000", "colurs": 1}})
    assert any("colurs" in e for e in errs), errs
    assert any("dashed_relations[456].colors" in e for e in errs), errs
    assert (
        _errors(dashed_relations={456: {"pattern": [4, 2], "colors": ["#000000", "#ffffff"]}})
        == []
    )


def test_about_description_rejected_with_migration_hint():
    """`about.description` was retired for `welcome.body` when the About
    modal became a purely technical surface; the error must say where
    the text goes so a curator can fix the config without archaeology."""
    errors = _errors(about={"description": "An unofficial map."})
    assert any("about.description" in e and "welcome.body" in e for e in errors), errors


def test_about_curator_and_links_still_accepted():
    errors = _errors(
        about={
            "curator": {"name": "A Curator", "url": "https://example.com"},
            "links": [{"label": "Trail Org", "url": "https://example.org"}],
        }
    )
    assert errors == [], errors


def test_welcome_body_accepted():
    errors = _errors(welcome={"body": "An unofficial map of the trails."})
    assert errors == [], errors


def test_route_key_is_a_boolean():
    assert not any("route_key" in e for e in _errors(route_key=False))
    assert any("route_key" in e for e in _errors(route_key="no"))


# --- event_mode.pois[].directions ------------------------------------------


def _event_poi_errors(**poi):
    entry = {"name": "Event Parking", "coordinates": [-83.1, 42.4], **poi}
    return _errors(event_mode={"featured": [12345678], "pois": [entry]})


def test_event_poi_directions_is_optional_and_boolean():
    assert not any("pois" in e for e in _event_poi_errors())
    assert not any("pois" in e for e in _event_poi_errors(directions=True))
    assert not any("pois" in e for e in _event_poi_errors(directions=False))
    assert any("directions" in e for e in _event_poi_errors(directions="yes"))
    assert any("directions" in e for e in _event_poi_errors(directions=1))


# --- event_mode.relation and the keys that go with it -----------------------

_FIXTURE_YAML = os.path.join(os.path.dirname(os.path.abspath(__file__)), "event_fixture.yaml")


# Only its existence is checked: the validator never reads it.
_FIXTURE_OSM = os.path.join(os.path.dirname(_FIXTURE_YAML), "event_fixture.osm")


def _event_config(**event_mode):
    # No `relations` and no `featured`: the event relation is the only source.
    return {"name": "E", "slug": "e", "osm_file": _FIXTURE_OSM,
            "event_mode": {"relation": "auto", **event_mode}}


def _event_errors(**event_mode):
    errors, _ = validate_config(_event_config(**event_mode))
    return errors


def test_event_relation_is_a_geometry_source():
    errors, warnings = validate_config(build.load_config(_FIXTURE_YAML),
                                       config_path=_FIXTURE_YAML)
    assert errors == [], errors
    assert warnings == [], warnings


def test_event_relation_needs_an_osm_file():
    cfg = _event_config()
    del cfg["osm_file"]
    errors, _ = validate_config(cfg)
    assert len(errors) == 1, errors
    assert "event_mode.relation" in errors[0] and "osm_file" in errors[0]


def test_event_relation_must_be_a_nonempty_string():
    for value in (5, "", None):
        errors = _event_errors(relation=value)
        assert len(errors) == 1, (value, errors)
        assert "event_mode.relation" in errors[0], errors
    # An unquoted ref parses as an int; the message has to say how to fix it.
    assert "quote" in _event_errors(relation=2027)[0]


def test_no_preride_style_takes_the_dash_shape():
    good = {"pattern": [2, 1], "cap": "butt", "colors": ["black", "red"]}
    assert _event_errors(no_preride_style=good) == []
    for bad in ({"pattern": [0, 0]}, {"cap": "wavy"}, {"colors": ["red", "red", "red"]},
                {"color": "red"}, [2, 1]):
        errors = _event_errors(no_preride_style=bad)
        assert len(errors) == 1, (bad, errors)
        assert "event_mode.no_preride_style" in errors[0], errors


def test_group_lists_are_lists_of_names():
    assert _event_errors(default_groups=["Infield"], forced_groups=["Parking"]) == []
    for key in ("default_groups", "forced_groups"):
        for bad in ("Infield", ["Infield", ""], [5]):
            errors = _event_errors(**{key: bad})
            assert any(f"event_mode.{key}" in e for e in errors), (key, bad, errors)
    errors = _event_errors(default_groups=["Infield"], forced_groups=["Infield"])
    assert len(errors) == 1, errors
    assert "event_mode.forced_groups" in errors[0] and "Infield" in errors[0]
    # The same group, whitespace aside.
    assert len(_event_errors(default_groups=["Infield "], forced_groups=["Infield"])) == 1


def test_poi_kind_and_group():
    def check(**poi):
        entry = {"name": "Tent", "coordinates": [-83.1, 42.4], **poi}
        return validate_config(_event_config(pois=[entry]))

    assert check(kind="aid", group="Infield") == ([], [])
    for kind in ("medical", "lap", "neutral_support"):
        assert check(kind=kind) == ([], []), kind
    # The name `medical` replaced, with no alias. Joined so that a search
    # of the tree for the retired kind stays empty.
    errors, warnings = check(kind="_".join(("first", "aid")))
    assert errors == [] and len(warnings) == 1, (errors, warnings)
    assert all(kind in warnings[0] for kind in EVENT_KINDS), warnings
    errors, warnings = check(kind="banana")
    assert errors == [], errors
    assert len(warnings) == 1 and "pois[0].kind" in warnings[0], warnings
    assert all(kind in warnings[0] for kind in EVENT_KINDS), warnings
    for bad in ("", 5):
        errors, _ = check(group=bad)
        assert any("pois[0].group" in e for e in errors), (bad, errors)


def test_trails_labels_do_not_warn_with_an_event_relation():
    cfg = _event_config()
    cfg["default_labels"] = "trails"
    assert validate_config(cfg) == ([], [])


def test_dry_run_passes_on_the_fixture(tmp_path):
    build.main([_FIXTURE_YAML, "--dry-run", "--output-dir", str(tmp_path)])
    assert list(tmp_path.iterdir()) == []


def test_dry_run_never_opens_the_osm_file(tmp_path):
    # Part of the CLI contract the orchestrator relies on: a dry run checks
    # the YAML alone, so a file it could not parse must not stop it.
    config = tmp_path / "event_fixture.yaml"
    shutil.copy(_FIXTURE_YAML, config)
    (tmp_path / "event_fixture.osm").write_text("not XML <<<", encoding="utf-8")
    before = sorted(tmp_path.rglob("*"))
    build.main([str(config), "--dry-run", "--output-dir", str(tmp_path / "out")])
    assert sorted(tmp_path.rglob("*")) == before


# --- color_by: route | difficulty --------------------------------------------


def test_color_by_route_and_difficulty_are_valid():
    assert _errors(color_by="route") == []
    assert _errors(color_by="difficulty") == []


def test_color_by_legacy_values_rejected_as_ordinary_junk():
    # 1: no alias, no special message - the same "must be one of" error
    # any other unknown value gets.
    for value in ("relation", "trail"):
        errors = [e for e in _errors(color_by=value) if "color_by" in e]
        assert len(errors) == 1
        assert "must be one of" in errors[0], errors


# --- show_distance ---------------------------------------------------------


def test_show_distance_is_valid():
    assert _errors(show_distance=True) == []


# --- difficulty-map-only validation rules -----------------------------------


def test_difficulty_map_rejects_event_mode():
    errors = _errors(color_by="difficulty", event_mode={"featured": [12345678]})
    assert any("event_mode" in e for e in errors), errors


def test_routes_map_allows_event_mode():
    assert _errors(event_mode={"featured": [12345678]}) == []


def test_difficulty_map_rejects_default_labels_routes():
    errors = _errors(color_by="difficulty", default_labels="routes")
    assert any("default_labels" in e for e in errors), errors


def test_difficulty_map_rejects_forced_labels_routes():
    errors = _errors(color_by="difficulty", forced_labels="routes")
    assert any("forced_labels" in e for e in errors), errors


def test_difficulty_map_allows_trails_and_none_labels():
    assert _errors(color_by="difficulty", default_labels="trails") == []
    assert _errors(color_by="difficulty", default_labels="none") == []
    assert _errors(color_by="difficulty", forced_labels="trails") == []


def test_difficulty_map_rejects_show_trails_false():
    errors = _errors(color_by="difficulty", show_trails=False)
    assert any("show_trails" in e for e in errors), errors


def test_routes_map_allows_show_trails_false():
    assert _errors(show_trails=False) == []


def test_difficulty_map_empty_relation_colors_does_not_warn():
    warnings = _warnings(color_by="difficulty", relation_colors={})
    assert not any("relation_colors" in w for w in warnings), warnings


def test_routes_map_relation_colors_no_difficulty_warning():
    warnings = _warnings(relation_colors={12345678: "#ff0000"})
    assert not any("relation_colors" in w for w in warnings), warnings


# --- color_by_route / color_by_difficulty ------------------------------------


def test_color_mode_lists_are_valid_keys():
    custom = [{"id": "my-route", "name": "Mine", "color": "#888888", "geometry": "mine.geojson"}]
    errors = _errors(color_by="difficulty", color_by_route=[12345678, "my-route"],
                     custom_routes=custom)
    assert not any("color_by_route" in e for e in errors), errors
    assert _errors(color_by_difficulty=[12345678]) == []


def test_color_mode_list_string_must_name_a_custom_route():
    errors = _errors(color_by="difficulty", color_by_route=["paved"])
    assert any("not a custom_routes" in e for e in errors), errors
    inline = {"routes": [{"id": "paved", "name": "Paved", "color": "#888888",
                          "geometry": "paved.geojson"}]}
    errors = _errors(color_by="difficulty", color_by_route=["paved"], event_mode=inline)
    assert not any("not a custom_routes" in e for e in errors), errors


def test_color_mode_lists_reject_non_list():
    assert any("color_by_route" in e for e in _errors(color_by_route=12345678))


def test_id_in_both_color_mode_lists_is_an_error():
    errors = _errors(color_by_route=[12345678], color_by_difficulty=[12345678])
    assert any("12345678" in e and "color_by" in e for e in errors), errors


def test_id_in_default_mode_list_is_redundant_warning():
    warnings = _warnings(color_by="difficulty", color_by_difficulty=[12345678])
    assert any("color_by_difficulty" in w and "redundant" in w for w in warnings), warnings
    warnings = _warnings(color_by_route=[12345678])
    assert any("color_by_route" in w and "redundant" in w for w in warnings), warnings


def test_exception_list_entry_is_not_redundant():
    warnings = _warnings(color_by="difficulty", color_by_route=[12345678])
    assert not any("redundant" in w for w in warnings), warnings


def test_relation_colors_on_difficulty_mode_relation_warns():
    warnings = _warnings(color_by="difficulty", relation_colors={12345678: "#ff0000"})
    assert any("relation_colors" in w and "ignored" in w for w in warnings), warnings
    warnings = _warnings(color_by_difficulty=[12345678], dashed_relations={12345678: [2, 2]})
    assert any("dashed_relations" in w and "ignored" in w for w in warnings), warnings


def test_relation_colors_on_route_mode_exception_does_not_warn():
    warnings = _warnings(
        color_by="difficulty",
        color_by_route=[12345678],
        relation_colors={12345678: "#ff0000"},
    )
    assert not any("relation_colors" in w for w in warnings), warnings


def test_event_mode_rejected_with_difficulty_exception_list():
    errors = _errors(color_by_difficulty=[12345678], event_mode={"featured": [12345678]})
    assert any("event_mode" in e for e in errors), errors


def test_route_mode_relation_lifts_the_no_route_mode_checks():
    kwargs = dict(
        color_by="difficulty",
        color_by_route=[12345678],
        default_labels="routes",
        forced_labels="routes",
        show_trails=False,
    )
    assert _errors(**kwargs) == []


def test_trail_labels_on_an_inline_only_event_map_warn():
    # Inline event routes are bare geometry with no way names.
    with _geojson_file() as geom:
        routes = [{"id": "course", "name": "Course", "color": "#d00", "geometry": geom}]
        for key in ("default_labels", "forced_labels"):
            cfg = {"name": "E", "slug": "e", "title": "E Map",
                   "event_mode": {"routes": routes}, key: "trails"}
            errors, warnings = validate_config(cfg)
            assert errors == [], errors
            assert any(key in w and "no way names" in w for w in warnings), warnings


def test_trail_labels_on_an_event_map_with_a_featured_relation_do_not_warn():
    warnings = _warnings(event_mode={"featured": [12345678]}, default_labels="trails")
    assert not any("no way names" in w for w in warnings), warnings


def test_every_known_key_reaches_the_runtime_or_is_declared_build_only():
    # Catches a key added to the validator that never reaches the template
    # injector, which otherwise breaks silently in the browser.
    assert assert_spec_coverage() is True


@pytest.mark.parametrize("key", sorted(_RETIRED_KEYS))
def test_every_retired_key_gets_its_own_message_once(key):
    # The retired check runs apart from the type check, so a dummy value
    # is never rejected for another reason.
    errors = [e for e in _errors(**{key: 1}) if key in e]
    assert len(errors) == 1, errors
    assert "unknown top-level key" not in errors[0], errors[0]


# --- a key with no value ------------------------------------------------

def test_a_key_with_no_value_is_an_error():
    # `pan_padding:` parses as null. config.get(key, default) answers None
    # for a present key, which would crash the build or silently turn a
    # feature off, so a bare key is a validation error.
    for key in ("pan_padding", "bbox", "trailheads", "show_distance", "event_mode"):
        errors = _errors(**{key: None})
        assert len(errors) == 1, (key, errors)
        assert key in errors[0] and "has no value" in errors[0]


def test_a_required_key_with_no_value_is_reported_once():
    errors = _errors(name=None)
    assert len(errors) == 1
    assert "required" in errors[0]


# --- malformed shapes ------------------------------------

def test_dash_pattern_is_exactly_two_non_negative_numbers():
    for bad in ([2], [], [-1, 2], [0, 0], [2, 2, 2], ["2", 2]):
        assert any("dashed_relations[456]" in e for e in _errors(dashed_relations={456: bad})), bad
        assert any("pattern" in e for e in _errors(dashed_relations={456: {"pattern": bad}})), bad
        assert any("default_trail_color.pattern" in e
                   for e in _errors(default_trail_color={"pattern": bad})), bad
    for good in ([2, 2], [0, 2], [4, 0], [1.5, 3]):
        assert _errors(dashed_relations={456: good}) == [], good


def test_a_non_string_top_level_key_is_a_validation_error():
    errors, _ = validate_config({**BASE, 2024: "oops"})
    assert len(errors) == 1 and "2024" in errors[0], errors


def test_a_whitespace_only_name_is_missing():
    errors = _errors(name="   ")
    assert any("name" in e and "missing or empty" in e for e in errors), errors


def test_about_curator_and_links_reject_unknown_keys():
    errors = _errors(about={"curator": {"name": "A", "uri": "x"},
                            "links": [{"label": "L", "url": "https://e.org", "href": 1}],
                            "link": []})
    assert any("about.curator.uri" in e for e in errors), errors
    assert any("about.links[0].href" in e for e in errors), errors
    assert any("about.link" in e and "did you mean" in e for e in errors), errors
    # A retired key keeps its own message and is not reported twice.
    assert len(_errors(about={"author": {"name": "A"}})) == 1


def test_point_entries_reject_unknown_keys_and_check_directions_url():
    pt = {"name": "P", "coordinates": [-85.3, 42.3]}
    assert _errors(trailheads=[dict(pt, directions_url="https://maps.example/x")],
                   parking=[dict(pt, directions_url="http://maps.example/y")],
                   hubs=[pt]) == []
    errors = _errors(trailheads=[dict(pt, direction_url="https://x")],
                     parking=[dict(pt, directions_url=5)],
                     hubs=[dict(pt, directions_url="https://x")])
    assert any("trailheads[0].direction_url" in e for e in errors), errors
    assert any("parking[0].directions_url" in e and "http" in e for e in errors), errors
    assert any("hubs[0].directions_url" in e for e in errors), errors
    assert any("directions_url" in e for e in _errors(parking=[dict(pt, directions_url="javascript:x")]))


def test_unquoted_custom_route_oneway_says_quote_it():
    with _geojson_file() as geom:
        cfg = {"name": "C", "slug": "c", "custom_routes": [
            {"id": "loop", "name": "Loop", "color": "#08c", "geometry": geom, "oneway": -1}]}
        errors, _ = validate_config(cfg)
    assert any("quote the value" in e for e in errors), errors


# --- difficulty_scale: imba | itrs -------------------------------------------


def test_difficulty_scale_accepts_imba_and_itrs():
    assert _errors(difficulty_scale="imba") == []
    assert _errors(difficulty_scale="itrs") == []


def test_difficulty_scale_rejects_anything_else():
    for value in ("ITRS", "sac", ""):
        errors = [e for e in _errors(difficulty_scale=value) if "difficulty_scale" in e]
        assert len(errors) == 1 and "must be one of" in errors[0], (value, errors)


def test_validate_config_file_reads_the_shape_build_reads(tmp_path):
    # The standalone validator reads through build.py's parser: an empty
    # file is {} (so the missing required keys are reported, not a
    # "not a mapping" error), and a list top level fails with the same
    # reason the build gives. Neither exits, so a multi-file run goes on.
    from config_io import ConfigReadError, parse_config_yaml
    from validate_config import validate_config_file

    empty = tmp_path / "empty.yaml"
    empty.write_text("", encoding="utf-8")
    errors, _ = validate_config_file(str(empty))
    assert any(e.startswith("  [error] name:") for e in errors)

    as_list = tmp_path / "list.yaml"
    as_list.write_text("- a\n", encoding="utf-8")
    errors, _ = validate_config_file(str(as_list))
    with pytest.raises(ConfigReadError) as exc:
        parse_config_yaml(str(as_list))
    assert errors == [f"  [error] root: {exc.value}"]


def test_default_visible_accepts_exposure_points():
    errors = _errors(default_visible=["exposure_points"], forced_visible=["exposure_points"])
    assert [e for e in errors if "exposure_points" in e] == []


def test_logo_dark_rules(tmp_path):
    # A dark logo stands in for `logo:`, and the invert and a dark file
    # are one choice, never both.
    light, dark = tmp_path / "l.png", tmp_path / "d.png"
    light.write_bytes(b"x")
    dark.write_bytes(b"x")
    assert _errors(logo=str(light), logo_dark=str(dark)) == []
    assert any("needs `logo:`" in e for e in _errors(logo_dark=str(dark)))
    assert any(
        "invert_logo_dark" in e
        for e in _errors(logo=str(light), logo_dark=str(dark), invert_logo_dark=True)
    )
    assert any(
        "file not found" in e
        for e in _errors(logo=str(light), logo_dark=str(tmp_path / "missing.png"))
    )


def test_additional_logo_path_dark_rules(tmp_path):
    light, dark = tmp_path / "l.png", tmp_path / "d.png"
    light.write_bytes(b"x")
    dark.write_bytes(b"x")
    entry = {"path": str(light), "path_dark": str(dark)}
    assert _errors(additional_logos=[entry]) == []
    assert any(
        "invert_dark" in e for e in _errors(additional_logos=[dict(entry, invert_dark=True)])
    )
    assert any(
        "file not found" in e
        for e in _errors(additional_logos=[dict(entry, path_dark=str(tmp_path / "no.png"))])
    )
