"""The type=event relation in a hand-drawn .osm file, parsed into the
courses, points, zones, lines, and groups the build works from."""

import os

import event_relation
import pytest
from osm_parser import parse_osm_file

FIX = os.path.join(os.path.dirname(__file__), "event_fixture.osm")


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
    assert pts["ALPHA"]["kind"] == "location" and pts["ALPHA"]["group"] == "Marshals"
    assert pts["Start"]["group"] == ""
    assert pts["Mystery"]["kind"] == ""          # unknown kind: flag glyph, noted
    assert len(_event()["points"]) == 6          # -31 listed twice draws once


def test_zones_and_lines():
    ev = _event()
    tents = next(z for z in ev["zones"] if z["name"] == "Team Tents")
    assert tents["color"] == "#2E6FD9" and tents["ring"][0] == tents["ring"][-1]
    assert next(z for z in ev["zones"] if z["name"] == "Closed Parking")["color"] == ""
    assert [ln["name"] for ln in ev["lines"]] == ["Start/Finish lane"]


def test_groups_in_first_appearance_order():
    assert _event()["groups"] == ["Infield", "Marshals"]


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
    assert any("Stray" in s for s in event_relation.stray_event_objects(parsed, _event()))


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
                    + _way(-10, [-1, -2, -1], name="Sliver", group="Ghost")
                    + _rel(-20, _member("way", -10, "zone"), type="event"))
    ev = event_relation.parse_event(parsed, "auto")
    assert ev["zones"] == [] and "Sliver" in "\n".join(ev["warnings"])
    # A group with nothing to draw would be a toggle that does nothing.
    assert ev["groups"] == []
    # Still a member: it must not reach the basemap or be called a stray.
    assert ev["member_ids"]["way"] == {-10}
    assert event_relation.stray_event_objects(parsed, ev) == []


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
    ev = event_relation.parse_event(parsed, "spring")
    assert event_relation.stray_event_objects(parsed, ev) == []
