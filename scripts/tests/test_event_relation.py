"""The type=event relation in a hand-drawn .osm file, parsed into the
courses, points, zones, lines, and groups the build works from."""

import copy
import os
import re
from pathlib import Path

import event_relation
import pytest
from basemap_paths import local_file_ways
from conftest import MINIMAL_CONFIG, inject_config
from osm_parser import extract_pois, parse_osm_file, upload_policy
from validate_config import EVENT_GROUPS, EVENT_KIND_GROUPS, EVENT_KINDS

import build
from build import load_config

REPO_ROOT = Path(__file__).resolve().parents[2]
FIX = os.path.join(os.path.dirname(__file__), "event_fixture.osm")
FIXTURE_YAML = os.path.join(os.path.dirname(__file__), "event_fixture.yaml")


def _event(selector="auto"):
    return event_relation.parse_event(parse_osm_file(FIX), selector)


def _parse(tmp_path, body):
    osm = tmp_path / "event.osm"
    osm.write_text(f"<osm version='0.6' upload='never'>{body}</osm>")
    return parse_osm_file(str(osm))


def _rel(rel_id, members="", **tags):
    out = [f"<relation id='{rel_id}'>", members]
    out += [f"<tag k='{k}' v='{v}' />" for k, v in tags.items()]
    out.append("</relation>")
    return "".join(out)


def _member(kind, ref, role):
    return f"<member type='{kind}' ref='{ref}' role='{role}' />"


def _nodes(*ids):
    return "".join(f"<node id='{i}' lat='42.8' lon='-83.18' />" for i in ids)


def _way(way_id, refs, **tags):
    out = [f"<way id='{way_id}'>"]
    out += [f"<nd ref='{r}' />" for r in refs]
    out += [f"<tag k='{k}' v='{v}' />" for k, v in tags.items()]
    out.append("</way>")
    return "".join(out)


def test_auto_finds_the_one_event_relation():
    ev = _event()
    assert (ev["id"], ev["ref"], ev["name"]) == (-200, "race3-2027", "Test Race")


def test_ref_selects_the_relation():
    assert _event("race3-2027")["id"] == -200


def test_courses_and_no_preride_keep_member_order():
    ev = _event()
    assert ev["courses"] == [-101, -102] and ev["no_preride"] == [-103]


def test_points_carry_kind_and_group():
    pts = {p["name"]: p for p in _event()["points"]}
    assert pts["ALPHA"]["kind"] == "post" and pts["ALPHA"]["group"] == "course"
    assert pts["Start"]["group"] == ""
    assert pts["Mystery"]["kind"] == ""          # unknown kind: flag glyph, noted
    assert len(_event()["points"]) == 6          # -31 listed twice draws once


def test_zones_and_lines():
    ev = _event()
    tents = next(z for z in ev["zones"] if z["name"] == "Team Tents")
    assert tents["color"] == "#2E6FD9" and tents["ring"][0] == tents["ring"][-1]
    assert next(z for z in ev["zones"] if z["name"] == "Closed Parking")["color"] == ""
    assert [ln["name"] for ln in ev["lines"]] == ["Start/Finish lane"]


def test_groups_come_in_row_order():
    assert _event()["groups"] == ["infield", "course"]


def test_member_ids_cover_points_zones_and_lines():
    ids = _event()["member_ids"]
    assert ids["way"] == {-21, -22, -23} and ids["node"] == {-31, -32, -33, -34, -35, -36}


def test_warnings_name_the_problem():
    text = "\n".join(_event()["warnings"])
    assert "banner" in text            # unknown role, member skipped
    assert "banana" in text            # unknown kind
    assert "Beginner Course" in text   # group= on a course is ignored


def test_strays_are_listed():
    parsed = parse_osm_file(FIX)
    assert any("Stray" in s for s in event_relation.stray_event_objects(parsed))


def test_auto_with_no_event_relation(tmp_path):
    parsed = _parse(tmp_path, _rel(-1, type="route"))
    with pytest.raises(event_relation.EventRelationError, match="no type=event relation"):
        event_relation.parse_event(parsed, "auto")


def test_auto_with_two_event_relations_lists_them(tmp_path):
    parsed = _parse(tmp_path, _rel(-1, type="event", ref="spring", name="Spring Race")
                    + _rel(-2, type="event", ref="fall", name="Fall Race"))
    with pytest.raises(event_relation.EventRelationError) as err:
        event_relation.parse_event(parsed, "auto")
    for text in ("spring", "Spring Race", "fall", "Fall Race"):
        assert text in str(err.value)


def test_unknown_ref_lists_what_the_file_has(tmp_path):
    parsed = _parse(tmp_path, _rel(-1, type="event", ref="spring", name="Spring Race"))
    with pytest.raises(event_relation.EventRelationError, match="spring.*Spring Race"):
        event_relation.parse_event(parsed, "winter")


def test_unclosed_zone_names_the_way(tmp_path):
    parsed = _parse(tmp_path, _nodes(-1, -2, -3, -4)
                    + _way(-10, [-1, -2, -3, -4], name="Pit Area")
                    + _rel(-20, _member("way", -10, "zone"), type="event"))
    with pytest.raises(event_relation.EventRelationError, match="Pit Area"):
        event_relation.parse_event(parsed, "auto")


def test_course_member_missing_from_the_file(tmp_path):
    parsed = _parse(tmp_path, _rel(-20, _member("relation", -999, "course"), type="event"))
    with pytest.raises(event_relation.EventRelationError, match="-999"):
        event_relation.parse_event(parsed, "auto")


def test_course_member_that_is_not_a_relation(tmp_path):
    parsed = _parse(tmp_path, _nodes(-1, -2) + _way(-10, [-1, -2])
                    + _rel(-20, _member("way", -10, "no_preride"), type="event"))
    with pytest.raises(event_relation.EventRelationError, match="way -10"):
        event_relation.parse_event(parsed, "auto")


def test_point_node_not_in_the_file(tmp_path):
    parsed = _parse(tmp_path, _rel(-20, _member("node", -999, "point"), type="event"))
    ev = event_relation.parse_event(parsed, "auto")
    assert ev["points"] == [] and "-999" in "\n".join(ev["warnings"])


def test_zone_with_too_few_nodes(tmp_path):
    parsed = _parse(tmp_path, _nodes(-1, -2)
                    + _way(-10, [-1, -2, -1], name="Sliver", group="infield")
                    + _rel(-20, _member("way", -10, "zone"), type="event"))
    ev = event_relation.parse_event(parsed, "auto")
    assert ev["zones"] == [] and "Sliver" in "\n".join(ev["warnings"])
    # A group with nothing to draw would be a toggle that does nothing.
    assert ev["groups"] == []
    # Still a member: it must not reach the basemap or be called a stray.
    assert ev["member_ids"]["way"] == {-10}
    assert event_relation.stray_event_objects(parsed) == []


def test_zone_with_a_node_not_in_the_file(tmp_path):
    parsed = _parse(tmp_path, _nodes(-1, -2, -3, -4)
                    + _way(-10, [-1, -2, -3, -999, -4, -1], name="Torn")
                    + _rel(-20, _member("way", -10, "zone"), type="event"))
    ev = event_relation.parse_event(parsed, "auto")
    assert ev["zones"] == [] and "Torn" in "\n".join(ev["warnings"])


def test_line_too_short_or_missing(tmp_path):
    parsed = _parse(tmp_path, _nodes(-1) + _way(-10, [-1, -999], name="Stub")
                    + _rel(-20, _member("way", -10, "line") + _member("way", -11, "line"),
                           type="event"))
    ev = event_relation.parse_event(parsed, "auto")
    text = "\n".join(ev["warnings"])
    assert ev["lines"] == [] and "Stub" in text and "-11" in text


def test_objects_of_another_event_are_not_strays(tmp_path):
    parsed = _parse(tmp_path, "<node id='-1' lat='42.8' lon='-83.18'>"
                    "<tag k='kind' v='aid' /></node>"
                    + _rel(-20, type="event", ref="spring")
                    + _rel(-21, _member("node", -1, "point"), type="event", ref="fall"))
    assert event_relation.stray_event_objects(parsed) == []


def test_a_skipped_member_is_not_a_stray(tmp_path):
    # A role typo and a wrong member type: each already has its own warning.
    parsed = _parse(tmp_path, "<node id='-1' lat='42.8' lon='-83.18'>"
                    "<tag k='kind' v='aid' /></node>"
                    + _way(-10, [-1], group="infield")
                    + _rel(-20, _member("node", -1, "pont") + _member("way", -10, "point"),
                           type="event"))
    assert event_relation.stray_event_objects(parsed) == []


def _tagged_point(ref, **tags):
    return (f"<node id='{ref}' lat='42.8' lon='-83.18'>"
            + "".join(f"<tag k='{k}' v='{v}' />" for k, v in tags.items()) + "</node>")


def _groups_of_point(tmp_path, **tags):
    parsed = _parse(tmp_path, _tagged_point(-1, **tags)
                    + _rel(-20, _member("node", -1, "point"), type="event"))
    return event_relation.parse_event(parsed, "auto")["groups"]


@pytest.mark.parametrize(("kind", "group"), EVENT_KIND_GROUPS.items())
def test_a_kind_has_a_default_group(tmp_path, kind, group):
    assert _groups_of_point(tmp_path, kind=kind) == [group]
    # The point's own group wins.
    other = next(g for g in EVENT_GROUPS if g != group)
    assert _groups_of_point(tmp_path, kind=kind, group=other) == [other]


def test_a_point_with_no_known_kind_is_in_a_group_only_by_its_tag(tmp_path):
    assert _groups_of_point(tmp_path, kind="banana") == []
    # The kind posts had before, which is no alias.
    assert _groups_of_point(tmp_path, kind="location") == []
    assert _groups_of_point(tmp_path, name="Stage", group="infield") == ["infield"]


def test_an_unknown_group_warns_once_and_is_ignored(tmp_path):
    parsed = _parse(tmp_path, _nodes(-1, -2, -3)
                    + _tagged_point(-4, name="M1", kind="post", group="Marshals")
                    + _tagged_point(-5, name="M2", kind="post", group="course ")
                    + _way(-10, [-1, -2, -3, -1], name="Tents", group="Infield")
                    + _way(-11, [-1, -2], name="Chute", group="Finish")
                    + _rel(-20, _member("node", -4, "point") + _member("node", -5, "point")
                           + _member("way", -10, "zone") + _member("way", -11, "line"),
                           type="event"))
    ev = event_relation.parse_event(parsed, "auto")
    assert ev["warnings"] == [
        f"{member}: group='{value}' ignored, the map knows infield and course"
        for member, value in (
            ("point node -4 (M1)", "Marshals"), ("point node -5 (M2)", "course "),
            ("zone way -10 (Tents)", "Infield"), ("line way -11 (Chute)", "Finish"))]
    # Each then goes where it would with no group at all.
    assert [p["group"] for p in ev["points"]] == ["", ""]
    assert ev["zones"][0]["group"] == ev["lines"][0]["group"] == "infield"
    assert ev["groups"] == ["infield", "course"]


def test_a_zone_or_line_is_in_the_infield_unless_tagged(tmp_path):
    parsed = _parse(tmp_path, _nodes(-1, -2, -3) + _way(-10, [-1, -2, -3, -1])
                    + _way(-11, [-1, -2], group="course") + _way(-12, [-1, -2])
                    + _rel(-20, _member("way", -10, "zone") + _member("way", -11, "line")
                           + _member("way", -12, "line"), type="event"))
    ev = event_relation.parse_event(parsed, "auto")
    assert ev["zones"][0]["group"] == "infield"
    assert [ln["group"] for ln in ev["lines"]] == ["course", "infield"]
    assert ev["warnings"] == []


def test_every_events_members_stay_off_the_map(tmp_path):
    toilet = ("<node id='{}' lat='42.8' lon='-83.18'>"
              "<tag k='amenity' v='toilets' /></node>")
    parsed = _parse(tmp_path, _nodes(-1, -2) + toilet.format(-4) + toilet.format(-5)
                    + _way(-10, [-1, -2], highway="service")
                    + _way(-11, [-1, -2], highway="service")
                    + _rel(-20, _member("node", -4, "point") + _member("way", -10, "line"),
                           type="event", ref="spring")
                    + _rel(-21, _member("node", -5, "pont") + _member("way", -11, "line"),
                           type="event", ref="fall"))
    ev = event_relation.parse_event(parsed, "spring")
    assert ev["member_ids"] == {"node": {-4}, "way": {-10}}
    assert extract_pois(parsed, [-180, -90, 180, 90],
                        exclude=ev["all_member_ids"])["elements"] == []
    nodes, ways, _ = parsed
    assert local_file_ways(nodes, ways, exclude_ids=ev["all_member_ids"]["way"]) == {}


def test_extent_points_are_every_point_and_vertex():
    ev = _event()
    points = event_relation.extent_points(ev)
    assert len(points) == (len(ev["points"]) + sum(len(z["ring"]) for z in ev["zones"])
                           + sum(len(line["coords"]) for line in ev["lines"]))
    assert (-83.1760, 42.8000) in points  # the far point
    assert (-83.1832, 42.8005) in points  # a zone corner
    assert (-83.1824, 42.8002) in points  # a line end


# ---- what the runtime is sent ----

def test_points_as_pois_match_the_yaml_shape():
    pois = {p["name"]: p for p in event_relation.points_as_pois(_event())}
    assert pois["ALPHA"] == {
        "name": "ALPHA", "coordinates": [-83.1811, 42.8016], "description": "",
        "directions": False, "kind": "post", "group": "course"}


def test_relation_points_come_before_the_yaml_ones(tmp_path):
    from fetch_pois import fetch_pois

    config = _resolved(pois=[{"name": "Lot", "coordinates": [-83.18, 42.8]}])
    config["bbox"] = [-83.2, 42.7, -83.1, 42.9]
    pois = fetch_pois(config, str(tmp_path / "pois.geojson"))["features"]
    names = [f["properties"]["name"] for f in pois if f["properties"]["poi_type"] == "event"]
    assert names == [*(p["name"] for p in _event()["points"]), "Lot"]


def test_shapes_geojson():
    feats = {f["properties"]["name"]: f
             for f in event_relation.shapes_geojson(_event())["features"]}
    parking = feats["Closed Parking"]
    assert parking["geometry"]["type"] == "Polygon"
    ring = parking["geometry"]["coordinates"][0]
    assert len(ring) == 5 and ring[0] == ring[-1]
    assert parking["properties"] == {
        "shape": "zone", "name": "Closed Parking", "color": "",
        "description": "Closed on race day", "group": "infield",
        "label_minzoom": parking["properties"]["label_minzoom"]}
    line = feats["Start/Finish lane"]
    assert line["geometry"] == {
        "type": "LineString", "coordinates": [[-83.1830, 42.8002], [-83.1824, 42.8002]]}
    assert line["properties"] == {
        "shape": "line", "name": "Start/Finish lane", "color": "", "group": "infield"}


def test_label_minzoom_is_where_the_name_fits():
    def minzoom(name, width_deg):
        ring = [[0, 0], [width_deg, 0], [width_deg, 0.001], [0, 0.001], [0, 0]]
        return event_relation._label_minzoom(name, ring)

    # 78 px of label over 0.01 degrees (1113 m): log2(78 * 78271.517 / 1113.2) = 12.42.
    assert minzoom("Team Tents", 0.01) == 12.5
    assert minzoom("Team Tents", 1) == 10.0
    assert minzoom("Team Tents", 0) == 19.0    # no width at all still has an answer


def test_a_hostile_zone_color_is_dropped(tmp_path):
    parsed = _parse(tmp_path, _nodes(-1, -2, -3)
                    + _way(-10, [-1, -2, -3, -1], colour="url(http://x/y.png)")
                    + _rel(-20, _member("way", -10, "zone"), type="event"))
    ev = event_relation.parse_event(parsed, "auto")
    assert event_relation.shapes_geojson(ev)["features"][0]["properties"]["color"] == ""


def test_a_color_the_map_cannot_draw_is_dropped_with_a_warning(tmp_path):
    def colors(value):
        parsed = _parse(tmp_path, _nodes(-1, -2, -3)
                        + _way(-10, [-1, -2, -3, -1], name="Tents", colour=value)
                        + _way(-11, [-1, -2], name="Chute", colour=value)
                        + _rel(-20, _member("way", -10, "zone") + _member("way", -11, "line"),
                               type="event"))
        ev = event_relation.parse_event(parsed, "auto")
        return ev["zones"][0]["color"], ev["lines"][0]["color"], ev["warnings"]

    for bad in ("blurple", "transparent"):
        zone, line, warnings = colors(bad)
        assert zone == line == ""
        assert warnings == [
            f"zone way -10 (Tents): colour={bad} is not a CSS color name or an opaque "
            "hex color, ignored",
            f"line way -11 (Chute): colour={bad} is not a CSS color name or an opaque "
            "hex color, ignored"]
    for good in ("#2E6FD9", "rebeccapurple"):
        assert colors(good) == (good, good, [])


def _colored_point(tmp_path, value=None):
    tag = "" if value is None else f"<tag k='colour' v='{value}'/>"
    parsed = _parse(tmp_path, "<node id='-1' lat='42.8' lon='-83.18'>"
                    f"<tag k='name' v='Tent'/><tag k='kind' v='info'/>{tag}</node>"
                    + _rel(-20, _member("node", -1, "point"), type="event"))
    return event_relation.parse_event(parsed, "auto")


# The text color is colors._best_text_color's answer: white when white
# contrasts at least as well as the near-black token, else the token.
@pytest.mark.parametrize("value, text", [
    ("#2E6FD9", "#FFFFFF"), ("rebeccapurple", "#FFFFFF"), ("#000", "#FFFFFF"),
    ("yellow", "#14140F"), ("Yellow", "#14140F"), ("#FFFFFF", "#14140F"),
    ("#fc0", "#14140F"),
])
def test_a_points_colour_comes_with_its_text_color(tmp_path, value, text):
    event = _colored_point(tmp_path, value)
    point = event["points"][0]
    assert (point["color"], point["text_color"], event["warnings"]) == (value, text, [])
    poi = event_relation.points_as_pois(event)[0]
    assert (poi["color"], poi["text_color"]) == (value, text)


def test_a_point_without_a_colour_takes_none(tmp_path):
    event = _colored_point(tmp_path)
    point = event["points"][0]
    assert (point["color"], point["text_color"], event["warnings"]) == ("", "", [])
    # Unset, so an uncolored map's pois.geojson is what it was.
    assert not {"color", "text_color"} & set(event_relation.points_as_pois(event)[0])


@pytest.mark.parametrize("bad", ["bogus", "transparent", "#11223344"])
def test_a_points_bad_colour_is_dropped_with_a_warning(tmp_path, bad):
    event = _colored_point(tmp_path, bad)
    assert (event["points"][0]["color"], event["points"][0]["text_color"]) == ("", "")
    assert event["warnings"] == [
        f"point node -1 (Tent): colour={bad} is not a CSS color name or an opaque "
        "hex color, ignored"]


def test_a_points_colour_reaches_pois_geojson(tmp_path):
    from fetch_pois import fetch_pois

    # A YAML point has no color key, and gets none written for it.
    config = _resolved(pois=[{"name": "Lot", "coordinates": [-83.18, 42.8]}])
    config["bbox"] = [-83.2, 42.7, -83.1, 42.9]
    features = fetch_pois(config, str(tmp_path / "pois.geojson"))["features"]
    by = {f["properties"]["name"]: f["properties"] for f in features}
    assert (by["Toilets"]["color"], by["Toilets"]["text_color"]) == ("yellow", "#14140F")
    assert (by["BRAVO"]["color"], by["BRAVO"]["text_color"]) == ("#2E6FD9", "#FFFFFF")
    for name in ("ALPHA", "Lot"):
        assert not {"color", "text_color"} & set(by[name])


def test_a_stale_event_geojson_is_removed(tmp_path):
    path = tmp_path / "event.geojson"
    config = {"_event": _event()}
    build._stage_event_shapes(config, str(tmp_path))
    assert path.exists() and config["_shipped"] == {"event.geojson"}
    # Points alone, then no event relation at all: neither draws a shape.
    for later in ({"_event": {**_event(), "zones": [], "lines": []}}, {}):
        path.write_text("{}")
        build._stage_event_shapes(later, str(tmp_path))
        assert not path.exists() and "_shipped" not in later


def test_config_keys_follow_the_event():
    def keys(**config):
        c = inject_config({**MINIMAL_CONFIG, **config})
        return c["hasEventPois"], c["hasEventShapes"], c["eventGroups"]

    assert keys() == (False, False, [])
    assert keys(_event={**_event(), "zones": [], "lines": []}, event_mode={})[:2] == (True, False)
    lot = {"name": "Lot", "coordinates": [0, 0]}
    # As every event map had its points before kinds and groups.
    assert keys(event_mode={"featured": [1], "pois": [lot]}) == (True, False, [])
    for extra, groups in (({"kind": "parking"}, ["infield"]), ({"group": "course"}, ["course"]),
                          ({"kind": "banana"}, []), ({"kind": ["aid"]}, [])):
        pois = [{**lot, **extra}]
        assert keys(event_mode={"featured": [1], "pois": pois})[2] == groups, extra


def test_the_basemap_stage_leaves_out_event_ways(monkeypatch, tmp_path):
    seen = []
    monkeypatch.setattr(build.basemap_paths, "generate",
                        lambda *a, **k: seen.append(k["exclude_way_ids"]))
    monkeypatch.setattr(build, "_save_signature", lambda *a: None)
    monkeypatch.setattr(build.basemap_paths, "input_signature", lambda *a: "sig")
    out = str(tmp_path / "basemap.pmtiles")
    for config in ({"_event": _event()}, {}):
        build._do_basemap(config, False, False, False, {}, out, out, str(tmp_path),
                          [0, 0, 1, 1], 10, 15, "sig", out)
    assert seen == [{-21, -22, -23}, frozenset()]


def test_a_relation_without_an_osm_file_stops_the_build(capsys):
    # A standalone fetch run skips validation.
    with pytest.raises(SystemExit):
        event_relation.resolve_into_config({"event_mode": {"relation": "auto"}})
    assert ("event_mode.relation needs `osm_file`: the event relation is read from that file"
            in capsys.readouterr().out)


# ---- resolving the relation into the config ----

def _resolved(**em):
    config = load_config(FIXTURE_YAML)
    config["event_mode"].update(em)
    event_relation.resolve_into_config(config)
    return config


def _config_for(tmp_path, body, root="<osm version='0.6' upload='never'>", **em):
    osm = tmp_path / "event.osm"
    osm.write_text(f"{root}{body}</osm>")
    return {"osm_file": str(osm), "event_mode": {"relation": "auto", **em}}


def test_a_config_without_an_event_relation_is_untouched():
    for config in ({"relations": [1]}, {"relations": [1], "event_mode": {"featured": [1]}}):
        before = copy.deepcopy(config)
        assert event_relation.resolve_into_config(config) is None
        assert config == before


def test_courses_become_featured_relations():
    c = _resolved()
    assert c["relations"] == [-101, -102, -103]
    assert c["event_mode"]["featured"] == [-101, -102, -103]


def test_ids_the_config_already_has_are_not_repeated(tmp_path):
    config = _config_for(
        tmp_path,
        _rel(-1, type="route") + _rel(-2, type="route")
        + _rel(-20, _member("relation", -2, "course") + _member("relation", -1, "course")
               + _member("relation", -2, "course"), type="event"),
        featured=["bonus"])
    config["relations"] = [-1]
    ev = event_relation.resolve_into_config(config)
    assert config["relations"] == [-1, -2]
    assert config["event_mode"]["featured"] == ["bonus", -2, -1]
    assert ev["courses"] == [-2, -1, -2]


@pytest.mark.parametrize("style, colors", [
    ({}, ["black", "#FFD400"]),
    ({"colors": ["white", "blue"]}, ["white", "blue"]),
    ({"colors": ["blue"]}, ["blue", "blue"]),
])
def test_no_preride_lane_is_tape_and_not_a_dash(style, colors):
    c = _resolved(no_preride_style=style)
    assert -103 not in c["dashed_relations"]
    assert c["_no_preride"] == {"routes": [-103], "tape_lanes": [-103], "colors": colors}


@pytest.mark.parametrize("style, dash", [
    ({"pattern": [3, 3]}, {"pattern": [3, 3], "cap": "butt", "colors": ["black", "#FFD400"]}),
    ({"cap": "round", "colors": ["blue"]},
     {"pattern": [2, 1], "cap": "round", "colors": ["blue"]}),
])
def test_a_no_preride_style_with_a_part_of_a_dash_is_a_dash(style, dash):
    c = _resolved(no_preride_style=style)
    assert c["dashed_relations"][-103] == dash
    assert c["_no_preride"]["tape_lanes"] == []


def test_no_preride_tape_reaches_a_super_relations_routes(tmp_path):
    config = _config_for(
        tmp_path,
        _rel(-1, type="route") + _rel(-2, type="route")
        + _rel(-3, _member("relation", -1, "") + _member("relation", -2, ""), type="superroute")
        + _rel(-20, _member("relation", -3, "no_preride"), type="event"))
    config["dashed_relations"] = {-2: [4, 4]}
    event_relation.resolve_into_config(config)
    # The curator's dash wins for that route's own lane, and leaves the tape alone.
    assert config["dashed_relations"] == {-2: [4, 4]}
    assert config["_no_preride"] == {
        "routes": [-1, -2], "tape_lanes": [-1], "colors": ["black", "#FFD400"]}


def test_resolving_twice_changes_nothing(capsys):
    c = _resolved()
    before = copy.deepcopy(c)
    capsys.readouterr()
    assert event_relation.resolve_into_config(c) is c["_event"]
    assert c == before
    assert capsys.readouterr().out == ""


def test_nothing_to_feature_stops_the_build(tmp_path, capsys):
    body = _rel(-20, type="event", ref="spring")
    with pytest.raises(SystemExit):
        event_relation.resolve_into_config(_config_for(tmp_path, body))
    assert ('event relation "spring" has no course member and the config features no other '
            "route; event mode needs something to feature") in capsys.readouterr().out
    # A route the config features itself is enough.
    event_relation.resolve_into_config(_config_for(tmp_path, body, featured=[5]))


def test_a_bad_relation_stops_the_build(capsys):
    with pytest.raises(SystemExit):
        _resolved(relation="winter")
    assert "ref=winter" in capsys.readouterr().out


def test_groups_of_yaml_points_join_the_relations():
    config = {"_event": {"groups": ["course"]},
              "event_mode": {"pois": [{"kind": "aid"}, {"group": "infield"}, {}]}}
    assert event_relation.event_groups(config) == ["infield", "course"]


def test_summary_line(capsys):
    _resolved()
    assert 'Event "race3-2027": 2 courses, 6 points (4 kinds), 2 zones, 1 line, 2 groups' \
        in capsys.readouterr().out


def test_summary_falls_back_to_the_name_and_drops_missing_lines(tmp_path, capsys):
    event_relation.resolve_into_config(_config_for(
        tmp_path, _rel(-1, type="route")
        + _rel(-20, _member("relation", -1, "course"), type="event", name="Spring Race")))
    out = capsys.readouterr().out
    assert 'Event "Spring Race": 1 course,' in out and "line" not in out


def test_upload_policy_reads_the_root_element(tmp_path):
    assert upload_policy(FIX) == "never"
    bare = tmp_path / "bare.osm"
    bare.write_text("<osm version='0.6' />")
    assert upload_policy(str(bare)) is None


@pytest.mark.parametrize("attr, warns", [
    (" upload='never'", False),   # JOSM refuses to upload the file
    (" upload='false'", False),   # JOSM's "Discourage upload" layer option
    ("", True),
])
def test_the_file_must_be_marked_against_upload(tmp_path, capsys, attr, warns):
    text = ("event_fixture.osm has neither upload='never' nor upload='false'; the event "
            "relation is private and must not be uploaded to OpenStreetMap")
    with open(FIX, encoding="utf-8") as f:
        source = f.read()
    assert source.count(" upload='never'") == 1
    osm = tmp_path / "event_fixture.osm"
    osm.write_text(source.replace(" upload='never'", attr), encoding="utf-8")
    config = load_config(FIXTURE_YAML)
    config["osm_file"] = str(osm)
    event_relation.resolve_into_config(config)
    assert (text in capsys.readouterr().out) == warns


def test_strays_warn_once(tmp_path, capsys):
    stray = "<node id='{}' lat='42.8' lon='-83.18'><tag k='name' v='{}' /><tag k='kind' v='aid' /></node>"
    event_relation.resolve_into_config(_config_for(
        tmp_path, stray.format(-1, "Lost") + stray.format(-2, "Found") + _rel(-3, type="route")
        + _rel(-20, _member("relation", -3, "course"), type="event", ref="spring")))
    warned = [ln for ln in capsys.readouterr().out.splitlines() if "warn:" in ln]
    assert len(warned) == 1 and "Lost" in warned[0] and "Found" in warned[0]


def test_runtime_kinds_and_groups_match_the_schema():
    src = (REPO_ROOT / "templates" / "app.js").read_text(encoding="utf-8")
    block = re.search(r"const EVENT_KINDS = \{(.*?)\n\};", src, re.S).group(1)
    assert tuple(re.findall(r"^\s{4}(\w+):", block, re.M)) == EVENT_KINDS
    assert dict(re.findall(r'^\s{4}(\w+): \{ group: "(\w+)",', block, re.M)) == EVENT_KIND_GROUPS
    names = re.search(r"const EVENT_GROUP_NAMES = \{(.*?)\};", src).group(1)
    assert tuple(re.findall(r"(\w+):", names)) == EVENT_GROUPS


def test_the_kinds_out_on_the_course():
    assert {kind for kind, group in EVENT_KIND_GROUPS.items() if group == "course"} == {
        "start", "finish", "lap", "split", "merge", "token", "aid", "water", "post",
        "neutral_support"}
    assert set(EVENT_KIND_GROUPS.values()) == set(EVENT_GROUPS)


@pytest.mark.parametrize(("kind", "label", "icon"), [
    ("medical", "Medical", "plus-thick"),
    ("post", "Post", "map-marker"),
    ("info", "Info", "information-outline"),
    ("awards", "Awards", "medal"),
    ("token", "Token", "ticket"),
    ("lap", "Lap", "repeat-variant"),
    ("neutral_support", "Neutral Support", "tools"),
    ("split", "Course Split", "call-split"),
    ("merge", "Course Merge", "call-merge"),
])
def test_runtime_kind_has_its_name_and_glyph(kind, label, icon):
    src = (REPO_ROOT / "templates" / "app.js").read_text(encoding="utf-8")
    assert re.search(
        rf'// mdi:{icon}\n {{4}}{kind}: {{ group: "\w+", label: "{label}", '
        r'path: "M[^"]+" },', src)


EXAMPLE = Path(__file__).parents[2] / "configs" / "example" / "example-event.osm"


def test_the_shipped_example_is_a_clean_event():
    # The docs point readers at this file to copy, so it must show no
    # mistakes: every member used, nothing warned about.
    assert upload_policy(str(EXAMPLE)) == "never"
    parsed = parse_osm_file(str(EXAMPLE))
    event = event_relation.parse_event(parsed, "auto")
    assert event["warnings"] == [] and not event_relation.stray_event_objects(parsed)
    assert event["ref"] == "example-race"
    assert (len(event["courses"]), len(event["no_preride"])) == (2, 1)
    assert (len(event["points"]), len(event["zones"]), len(event["lines"])) == (16, 2, 1)
    kinds = {p["kind"] for p in event["points"]}
    assert kinds <= set(EVENT_KINDS)
    assert {"medical", "lap", "neutral_support", "split", "merge", "post"} <= kinds
    assert {p["kind"]: p["color"] for p in event["points"] if p["color"]} == {
        "neutral_support": "#2E6FD9"}
    assert event["groups"] == ["infield", "course"]


def test_the_example_courses_are_directed(tmp_path, capsys):
    from fetch_trails import fetch_trails

    config = load_config(str(EXAMPLE.with_suffix(".yaml")))
    trails = fetch_trails(config, str(tmp_path / "trails.geojson"), cache_dir=str(tmp_path / "c"))
    printed = capsys.readouterr()
    assert "oneway=yes" not in printed.out + printed.err
    routes = trails["metadata"]["routes"]
    assert [bool(routes[r].get("directed")) for r in ("-101", "-102", "-103")] == [
        True, True, False]

    def rides(rid):
        return {tuple(f["properties"]["way_ids"]): f["properties"].get("ride")
                for f in trails["features"] if str(f["properties"]["route_id"]) == rid}

    # The Long Course rides the Short Cut down and back up; the Short
    # Course rides it up only.
    assert rides("-101") == {
        (-11,): [[0, 0, 1]], (-12,): [[1, 1, 1]], (-13,): [[2, 2, 1]],
        (-19,): [[3, 3, -1]], (-20,): [[4, 4, 1]],  # up Orchard Flow, against its tag
        (-14,): [[5, 5, -1], [6, 6, 1]], (-15,): [[7, 7, 1]]}
    assert rides("-102") == {
        (-11,): [[0, 0, 1]], (-12,): [[1, 1, 1]], (-14,): [[2, 2, 1]],
        (-15,): [[3, 3, 1]], (-16,): [[4, 4, 1]]}
    # Its two ways are in different places, so it has no direction.
    assert rides("-103") == {(-17,): None, (-19,): None}


# --- A course that rides a one-way trail in reverse --------------------------

# Three ways end to end, drawn west to east: -1, then -2 (Flow), then -3.
LINE_NODES = "".join(
    f"<node id='-{i}' lat='42.8' lon='-83.{20 - i}' />" for i in range(1, 5))


def _reverse_warnings(tmp_path, capsys, flow_tags, courses, no_preride=(), *,
                      directed=True, extra=""):
    """The reverse-ride warnings of an event whose courses and no_preride
    routes list the given ways. Every course is tagged oneway=yes unless
    ``directed`` is False."""
    from fetch_trails import fetch_trails

    body = LINE_NODES + _way(-1, [-1, -2]) + _way(-2, [-2, -3], name="Flow", **flow_tags)
    body += _way(-3, [-3, -4])
    members = ""
    for role, routes, first_id in (("course", courses, 101), ("no_preride", no_preride, 151)):
        for i, ways in enumerate(routes):
            tags = {"type": "route", "name": f"{role} {i + 1}"}
            if role == "course" and directed:
                tags["oneway"] = "yes"
            body += _rel(-first_id - i, "".join(_member("way", w, "") for w in ways), **tags)
            members += _member("relation", -first_id - i, role)
    config = _config_for(tmp_path, body + extra + _rel(-200, members, type="event", ref="r"))
    config.setdefault("name", "Test")
    fetch_trails(config, str(tmp_path / "trails.geojson"), cache_dir=str(tmp_path / "c"))
    return [ln for ln in capsys.readouterr().out.splitlines() if "one-way tag" in ln]


WITH, AGAINST = [-1, -2, -3], [-3, -2, -1]


def test_a_course_against_a_one_way_trail_warns_once(tmp_path, capsys):
    (line,) = _reverse_warnings(tmp_path, capsys, {"oneway": "yes"}, [AGAINST])
    assert "warn:" in line
    assert ("course relation -101 (course 1): rides against the one-way tag of way -2 (Flow), "
            "so the map shows the race direction there where the courses agree; if riders must "
            "not pre-ride it, add it to a no_preride route too") in line


def test_each_course_against_the_tag_gets_its_own_warning(tmp_path, capsys):
    lines = _reverse_warnings(tmp_path, capsys, {"oneway": "yes"}, [AGAINST, AGAINST, WITH])
    assert ["relation -101" in lines[0], "relation -102" in lines[1], len(lines)] == [
        True, True, 2]


def test_an_out_and_back_rides_against_the_tag_too(tmp_path, capsys):
    out_and_back = [-1, -2, -2, -1]
    assert len(_reverse_warnings(tmp_path, capsys, {"oneway": "yes"}, [out_and_back])) == 1


@pytest.mark.parametrize(("flow_tags", "ways", "warned"), [
    ({"oneway": "-1"}, WITH, 1),
    ({"oneway": "-1"}, AGAINST, 0),
    ({"oneway": "yes"}, WITH, 0),
    ({"oneway:bicycle": "yes"}, AGAINST, 1),
    ({"oneway": "yes", "oneway:bicycle": "no"}, AGAINST, 0),
    ({}, AGAINST, 0),
])
def test_against_is_judged_by_the_tag_in_force(tmp_path, capsys, flow_tags, ways, warned):
    assert len(_reverse_warnings(tmp_path, capsys, flow_tags, [ways])) == warned


def test_a_no_preride_route_answers_the_warning(tmp_path, capsys):
    assert not _reverse_warnings(tmp_path, capsys, {"oneway": "yes"}, [AGAINST], [[-2]])
    # One that covers some other way does not.
    assert _reverse_warnings(tmp_path, capsys, {"oneway": "yes"}, [AGAINST], [[-3]])


def test_a_course_with_no_direction_of_its_own_does_not_warn(tmp_path, capsys):
    assert not _reverse_warnings(
        tmp_path, capsys, {"oneway": "yes"}, [AGAINST], directed=False)


def test_a_super_relations_routes_are_judged_as_courses(tmp_path, capsys):
    from fetch_trails import fetch_trails

    def body(no_preride):
        return (LINE_NODES + _way(-1, [-1, -2]) + _way(-2, [-2, -3], name="Flow", oneway="yes")
                + _rel(-101, _member("way", -2, "") + _member("way", -1, ""),
                       type="route", name="Leg", oneway="yes")
                + _rel(-102, _member("way", -2, ""), type="route", name="Closed")
                + _rel(-110, _member("relation", -101, ""), type="superroute")
                + _rel(-111, _member("relation", -102, ""), type="superroute")
                + _rel(-200, _member("relation", -110, "course") + no_preride, type="event"))

    def warned(text):
        config = _config_for(tmp_path, text)
        config.setdefault("name", "Test")
        fetch_trails(config, str(tmp_path / "trails.geojson"), cache_dir=str(tmp_path / "c"))
        return "relation -101 (Leg): rides against" in capsys.readouterr().out

    assert warned(body(""))
    assert not warned(body(_member("relation", -111, "no_preride")))


def test_only_an_events_courses_warn(tmp_path, capsys):
    from fetch_trails import fetch_trails

    osm = tmp_path / "plain.osm"
    osm.write_text(
        "<osm version='0.6' upload='never'>" + LINE_NODES + _way(-1, [-1, -2])
        + _way(-2, [-2, -3], oneway="yes")
        + _rel(-101, _member("way", -2, "") + _member("way", -1, ""),
               type="route", name="Loop", oneway="yes") + "</osm>", encoding="utf-8")
    for em in ({}, {"event_mode": {"featured": [-101]}}):
        config = {"name": "T", "slug": "t", "relations": [-101], "osm_file": str(osm), **em}
        trails = fetch_trails(config, str(tmp_path / "t.geojson"), cache_dir=str(tmp_path / "c"))
        assert trails["metadata"]["routes"]["-101"]["directed"] is True
    assert "one-way tag" not in capsys.readouterr().out
