"""An OSM-file map whose config names relations the file does not hold
stops at the parse with a message about the ids, instead of writing an
empty trails file and failing later on the bounding box. The usual
cause is a JOSM save renumbering its negative ids."""


import contextlib
import io
import json
import os
from pathlib import Path

import pytest
from fetch_trails import fetch_trails
from osm_parser import parse_osm_file

TINY_OSM = """<?xml version='1.0' encoding='UTF-8'?>
<osm version='0.6' generator='JOSM'>
  <node id='-1' lat='46.5' lon='-87.6' />
  <node id='-2' lat='46.51' lon='-87.61' />
  <way id='-3'>
    <nd ref='-1' />
    <nd ref='-2' />
    <tag k='highway' v='path' />
  </way>
  <relation id='-190'>
    <member type='way' ref='-3' role='' />
    <tag k='type' v='route' />
    <tag k='route' v='mtb' />
    <tag k='name' v='Massive Fallout 2026' />
  </relation>
</osm>
"""


def test_missing_relation_ids_stop_at_the_parse(tmp_path, capsys):
    osm = tmp_path / "mfo.osm"
    osm.write_text(TINY_OSM)
    config = {"name": "MFO", "slug": "mfo", "relations": [-70], "osm_file": str(osm)}
    with pytest.raises(SystemExit):
        fetch_trails(config, str(tmp_path / "trails.geojson"), cache_dir=str(tmp_path / "c"))
    out = capsys.readouterr()
    assert "None of the relations [-70]" in out.out + out.err
    assert not (tmp_path / "trails.geojson").exists()


def test_present_relation_id_resolves(tmp_path):
    osm = tmp_path / "mfo.osm"
    osm.write_text(TINY_OSM)
    config = {"name": "MFO", "slug": "mfo", "relations": [-190], "osm_file": str(osm)}
    fetch_trails(config, str(tmp_path / "trails.geojson"), cache_dir=str(tmp_path / "c"))
    assert (tmp_path / "trails.geojson").exists()


# S1 (1) holds S2 (2) and C1 (10); S2 holds C2 (20); 30 is a plain leaf.
_RELS = {1: ([2, 10], []), 2: ([20], []), 10: ([], [100]), 20: ([], [200]), 30: ([], [300])}
# Way 100 lies well outside the bbox of 30's way, so clipping route 10 drops it.
_WAYS = {100: (0.05, 0.0), 200: (0.001, 0.0), 300: (0.002, 0.0)}


def _osm_text():
    out = ["<osm version='0.6'>"]
    for wid, (lon, lat) in _WAYS.items():
        out.append(f"<node id='{wid}1' lat='{46 + lat}' lon='{-87 + lon}' />")
        out.append(f"<node id='{wid}2' lat='{46.001 + lat}' lon='{-87 + lon}' />")
        out.append(f"<way id='{wid}'><nd ref='{wid}1' /><nd ref='{wid}2' /></way>")
    for rid, (children, ways) in _RELS.items():
        out.append(f"<relation id='{rid}'><tag k='name' v='R{rid}' />")
        out += [f"<member type='relation' ref='{c}' role='' />" for c in children]
        out += [f"<member type='way' ref='{w}' role='' />" for w in ways]
        out.append("</relation>")
    out.append("</osm>")
    return "".join(out)


def _overpass(query, cache_dir, **kw):
    if kw["label"] == "relations":
        return {"elements": [
            {"type": "relation", "id": rid, "tags": {"name": f"R{rid}"},
             "members": [{"type": "relation", "ref": c, "role": ""} for c in ch]
             + [{"type": "way", "ref": w, "role": ""} for w in ws]}
            for rid, (ch, ws) in _RELS.items()]}
    elements = []
    for rid, (_ch, ws) in _RELS.items():
        if f"relation({rid})" not in query:
            continue
        elements.append({"type": "relation", "id": rid})
        for w in ws:
            lon, lat = _WAYS[w]
            elements.append({"type": "way", "id": w, "geometry": [
                {"lon": -87 + lon, "lat": 46 + lat}, {"lon": -87 + lon, "lat": 46.001 + lat}]})
    return {"elements": elements}


@pytest.mark.parametrize("relations, clipped", [
    ([1, 2], []),        # nested supers listed together
    ([30, 10], [10]),    # a relation in both lists
])
def test_the_file_and_overpass_paths_give_the_same_routes(tmp_path, monkeypatch,
                                                          relations, clipped):
    import fetch_trails

    monkeypatch.setattr(fetch_trails, "overpass_query", _overpass)
    base = {"name": "M", "slug": "m", "relations": relations, "clipped_relations": clipped}
    via_api = fetch_trails.fetch_trails(base, str(tmp_path / "a.geojson"),
                                        cache_dir=str(tmp_path / "c"))
    osm = tmp_path / "t.osm"
    osm.write_text(_osm_text(), encoding="utf-8")
    via_file = fetch_trails.fetch_trails(dict(base, osm_file=str(osm)),
                                         str(tmp_path / "b.geojson"),
                                         cache_dir=str(tmp_path / "c"))

    def routes(gj):
        return (sorted(gj["metadata"]["routes"]),
                sorted((f["properties"]["route_id"], f["geometry"]["coordinates"])
                       for f in gj["features"]))

    assert routes(via_file) == routes(via_api)


def test_a_relation_cycle_in_a_file_stops_like_overpass(tmp_path, capsys):
    osm = tmp_path / "t.osm"
    osm.write_text(
        "<osm version='0.6'>"
        "<relation id='1'><member type='relation' ref='2' role='' /></relation>"
        "<relation id='2'><member type='relation' ref='1' role='' /></relation>"
        "</osm>", encoding="utf-8")
    config = {"name": "M", "slug": "m", "relations": [1, 2], "osm_file": str(osm)}
    with pytest.raises(SystemExit):
        fetch_trails(config, str(tmp_path / "trails.geojson"), cache_dir=str(tmp_path / "c"))
    out = capsys.readouterr()
    assert "resolved to no routes" in out.out + out.err
    assert not (tmp_path / "trails.geojson").exists()


def test_a_file_without_the_member_ways_stops_the_fetch(tmp_path, capsys):
    osm = tmp_path / "t.osm"
    osm.write_text(
        "<osm version='0.6'><relation id='-5'><member type='way' ref='-9' role='' />"
        "<tag k='name' v='Loop' /></relation></osm>", encoding="utf-8")
    config = {"name": "M", "slug": "m", "relations": [-5], "osm_file": str(osm)}
    with pytest.raises(SystemExit):
        fetch_trails(config, str(tmp_path / "trails.geojson"), cache_dir=str(tmp_path / "c"))
    out = capsys.readouterr()
    assert "No ways of relations [-5]" in out.out + out.err
    assert not (tmp_path / "trails.geojson").exists()


# Relation 40 rides way 400 out and back, so it lists the way twice;
# relation 50 lists it once.
_OUT_BACK = {40: [400, 400], 50: [400]}
_OUT_BACK_WAY = [[-87.0, 46.0], [-87.0, 46.001]]


def _out_back_osm():
    (lon1, lat1), (lon2, lat2) = _OUT_BACK_WAY
    out = ["<osm version='0.6'>",
           f"<node id='4001' lat='{lat1}' lon='{lon1}' />",
           f"<node id='4002' lat='{lat2}' lon='{lon2}' />",
           "<way id='400'><nd ref='4001' /><nd ref='4002' /></way>"]
    for rid, ways in _OUT_BACK.items():
        out.append(f"<relation id='{rid}'><tag k='name' v='R{rid}' />")
        out += [f"<member type='way' ref='{w}' role='' />" for w in ways]
        out.append("</relation>")
    out.append("</osm>")
    return "".join(out)


def _out_back_overpass(query, cache_dir, **kw):
    if kw["label"] == "relations":
        return {"elements": [
            {"type": "relation", "id": rid, "tags": {"name": f"R{rid}"},
             "members": [{"type": "way", "ref": w, "role": ""} for w in ways]}
            for rid, ways in _OUT_BACK.items()]}
    elements = []
    for rid in _OUT_BACK:
        if f"relation({rid})" not in query:
            continue
        elements.append({"type": "relation", "id": rid})
        elements.append({"type": "way", "id": 400, "geometry": [
            {"lon": lon, "lat": lat} for lon, lat in _OUT_BACK_WAY]})
    return {"elements": elements}


def test_a_way_listed_twice_adds_repeat_m(tmp_path):
    from geodesy import haversine_m

    osm = tmp_path / "t.osm"
    osm.write_text(_out_back_osm(), encoding="utf-8")
    config = {"name": "M", "slug": "m", "relations": [40, 50], "osm_file": str(osm)}
    gj = fetch_trails(config, str(tmp_path / "trails.geojson"), cache_dir=str(tmp_path / "c"))
    routes = gj["metadata"]["routes"]
    assert routes["40"]["repeat_m"] == round(haversine_m(*_OUT_BACK_WAY[0], *_OUT_BACK_WAY[1]))
    assert "repeat_m" not in routes["50"]
    assert routes["40"]["repeated_ways"] == {"400": 2}
    assert "repeated_ways" not in routes["50"]


def test_overpass_repeat_m_matches_the_file(tmp_path, monkeypatch):
    import fetch_trails

    monkeypatch.setattr(fetch_trails, "overpass_query", _out_back_overpass)
    base = {"name": "M", "slug": "m", "relations": [40, 50]}
    via_api = fetch_trails.fetch_trails(base, str(tmp_path / "a.geojson"),
                                        cache_dir=str(tmp_path / "c"))
    osm = tmp_path / "t.osm"
    osm.write_text(_out_back_osm(), encoding="utf-8")
    via_file = fetch_trails.fetch_trails(dict(base, osm_file=str(osm)),
                                         str(tmp_path / "b.geojson"),
                                         cache_dir=str(tmp_path / "c"))
    assert via_api["metadata"]["routes"] == via_file["metadata"]["routes"]
    assert via_api["metadata"]["routes"]["40"]["repeat_m"] > 0


def test_winter_relations_reaches_the_children_of_a_listed_super(tmp_path):
    # Super-relation 2 is replaced by its child 20 at fetch time, so the
    # seasonal tag has to land on the child. Route 10 is outside the list.
    osm = tmp_path / "t.osm"
    osm.write_text(_osm_text(), encoding="utf-8")
    config = {"name": "M", "slug": "m", "relations": [1], "winter_relations": [2],
              "osm_file": str(osm)}
    fetch_trails(config, str(tmp_path / "t.geojson"), cache_dir=str(tmp_path / "c"))
    routes = json.loads((tmp_path / "t.geojson").read_text())["metadata"]["routes"]
    assert sorted(routes) == ["10", "20"]
    assert routes["20"]["seasonal"] == "winter"
    assert routes["10"]["seasonal"] != "winter"


# --- Directed routes (relations tagged oneway=yes) ---------------------------

DIRECTED_OSM = os.path.join(os.path.dirname(__file__), "directed_fixture.osm")


def _fetch_directed(tmp_path, **config):
    """(trails.geojson as written, console output) for the directed fixture."""
    config = {"name": "D", "slug": "d", "relations": [-101, -102, -103],
              "osm_file": DIRECTED_OSM, **config}
    out = tmp_path / "trails.geojson"
    log = io.StringIO()
    with contextlib.redirect_stdout(log):
        fetch_trails(config, str(out), cache_dir=str(tmp_path / "c"))
    return json.loads(out.read_text(encoding="utf-8")), log.getvalue()


def _of(geojson, rid):
    return [f for f in geojson["features"] if f["properties"]["route_id"] == rid]


def _rides(geojson, rid):
    """``{way_ids: (coordinates, ride)}`` of a directed route's features.

    Keyed on the ways, since two ways of the fixture share a name, and with
    the coordinates, since a ride's direction is relative to them.
    """
    return {tuple(f["properties"]["way_ids"]):
            (f["geometry"]["coordinates"], f["properties"]["ride"])
            for f in _of(geojson, rid)}


STEM = [[-87.6, 46.5], [-87.6, 46.502]]
LOOP_OUT = [[-87.6, 46.502], [-87.598, 46.503], [-87.6, 46.504]]
LOOP_BACK = [[-87.6, 46.504], [-87.602, 46.503], [-87.6, 46.502]]
COURSE_RIDES = {
    (-21,): (STEM, [[0, 0, 1], [3, 3, -1]]),
    (-22,): (LOOP_OUT, [[1, 1, 1]]),
    (-23,): (LOOP_BACK, [[2, 2, 1]]),
}


def _assert_not_directed(geojson, rid):
    features = _of(geojson, rid)
    assert features and all("ride" not in f["properties"] for f in features)
    assert "directed" not in geojson["metadata"]["routes"][str(rid)]


@pytest.fixture
def directed_fetch(tmp_path):
    return _fetch_directed(tmp_path)


@pytest.fixture
def directed(directed_fetch):
    return directed_fetch[0]


@pytest.fixture
def directed_log(directed_fetch):
    return directed_fetch[1]


def _directed_overpass(drop_member=None):
    """An overpass_query stand-in that serves the directed fixture."""
    nodes, ways, relations = parse_osm_file(DIRECTED_OSM)

    def query(text, cache_dir, **kw):
        if kw["label"] == "relations":
            return {"elements": [
                {"type": "relation", "id": rid, "tags": rel["tags"],
                 "members": [m for m in rel["members"] if m["ref"] != drop_member]}
                for rid, rel in relations.items()]}
        elements = []
        for rid, rel in relations.items():
            if f"relation({rid})" not in text:
                continue
            elements.append({"type": "relation", "id": rid})
            # Overpass answers with the ways by id, not in member order
            for wid in sorted({m["ref"] for m in rel["members"] if m["type"] == "way"}):
                elements.append({
                    "type": "way", "id": wid, "tags": ways[wid]["tags"],
                    "geometry": [{"lon": nodes[n][0], "lat": nodes[n][1]}
                                 for n in ways[wid]["nd_refs"]]})
        return {"elements": elements}

    return query


def test_a_directed_route_gets_ride_and_the_flag(directed):
    # The relation's node member takes no position in the riding order
    assert _rides(directed, -101) == COURSE_RIDES
    assert directed["metadata"]["routes"]["-101"]["directed"] is True
    # Build bookkeeping (the color modes) stays out of the shipped file
    assert set(directed["metadata"]) == {"routes", "super_relation_expansions", "data_timestamp"}


def test_an_ordinary_route_gets_neither(directed):
    _assert_not_directed(directed, -102)


def test_the_sharing_route_is_cut_like_the_course(directed):
    def cuts(rid):
        return sorted(tuple(f["properties"]["way_ids"]) for f in _of(directed, rid)
                      if f["properties"]["trail_name"] == "Stem")
    assert cuts(-101) == cuts(-102) == [(-22,), (-21,)]


def test_a_broken_order_falls_back_with_a_warning(directed, directed_log):
    _assert_not_directed(directed, -103)
    assert ("Broken (-103) is tagged oneway=yes but its ways do not connect in order: "
            "way -31 does not connect to way -32; drawn without course direction"
            ) in directed_log


def test_a_clipped_directed_route_is_not_directed(tmp_path):
    geojson, log = _fetch_directed(tmp_path, relations=[-102], clipped_relations=[-101])
    _assert_not_directed(geojson, -101)
    assert ("Course (-101) is tagged oneway=yes but is clipped at the map edge; "
            "drawn without course direction") in log


@pytest.mark.parametrize("color", [
    {"color_by_difficulty": [-101]},
    {"color_by": "difficulty"},
])
def test_a_directed_route_in_difficulty_mode_is_not_directed(tmp_path, color):
    geojson, log = _fetch_directed(tmp_path, **color)
    _assert_not_directed(geojson, -101)
    assert ("Course (-101) is tagged oneway=yes but is drawn in difficulty mode; "
            "drawn without course direction") in log


@pytest.mark.parametrize("lat", [
    "46.504",
    # About 1 cm away: two positions in OSM, one in the shipped file
    "46.5040001",
], ids=["same place", "1 cm"])
def test_a_zero_length_way_drops_course_direction(tmp_path, lat):
    # The walk connects through it, but the plugin drops a pass over a line
    # of no length. The riding order would have a hole there, where the lane
    # would end and restart.
    osm = tmp_path / "zero.osm"
    osm.write_text(Path(DIRECTED_OSM).read_text(encoding="utf-8").replace("</osm>", f"""
      <node id='-10' lat='{lat}' lon='-87.600' />
      <way id='-24'>
        <nd ref='-4' />
        <nd ref='-10' />
        <tag k='highway' v='path' />
      </way>
      <relation id='-105'>
        <member type='way' ref='-22' role='' />
        <member type='way' ref='-24' role='' />
        <tag k='type' v='route' />
        <tag k='route' v='mtb' />
        <tag k='name' v='Stub' />
        <tag k='oneway' v='yes' />
      </relation></osm>"""), encoding="utf-8")
    geojson, log = _fetch_directed(tmp_path, relations=[-101, -105], osm_file=str(osm))
    _assert_not_directed(geojson, -105)
    assert ("Stub (-105) is tagged oneway=yes but its ways do not connect in order: "
            "way -24 has no length; drawn without course direction") in log
    assert geojson["metadata"]["routes"]["-101"]["directed"] is True


def test_overpass_directed_routes_match_the_file(tmp_path, monkeypatch, directed):
    import fetch_trails as module

    monkeypatch.setattr(module, "overpass_query", _directed_overpass())
    via_api, _log = _fetch_directed(tmp_path, osm_file=None)

    # Features follow the order the ways arrive in, which differs by source
    def by_ways(geojson):
        return sorted(geojson["features"], key=lambda f: (
            f["properties"]["route_id"], f["properties"]["way_ids"]))
    assert by_ways(via_api) == by_ways(directed)
    assert via_api["metadata"]["routes"] == directed["metadata"]["routes"]


def test_a_way_missing_from_the_member_list_is_a_failed_walk(tmp_path, monkeypatch):
    # The two Overpass responses can come from different snapshots.
    import fetch_trails as module

    monkeypatch.setattr(module, "overpass_query", _directed_overpass(drop_member=-23))
    geojson, log = _fetch_directed(tmp_path, osm_file=None)
    _assert_not_directed(geojson, -101)
    assert ("Course (-101) is tagged oneway=yes but its ways do not connect in order: "
            "way -23 is not among its members; drawn without course direction") in log


def test_a_course_that_fits_both_directions_stays_directed_with_a_warning(tmp_path):
    osm = tmp_path / "ring.osm"
    osm.write_text(Path(DIRECTED_OSM).read_text(encoding="utf-8").replace("</osm>", """
      <relation id='-104'>
        <member type='way' ref='-23' role='' />
        <member type='way' ref='-22' role='' />
        <tag k='type' v='route' />
        <tag k='route' v='mtb' />
        <tag k='name' v='Ring' />
        <tag k='oneway' v='yes' />
      </relation></osm>"""), encoding="utf-8")
    geojson, log = _fetch_directed(tmp_path, relations=[-101, -104], osm_file=str(osm))
    # Along way -23, as the warning says
    assert _rides(geojson, -104) == {
        (-23,): (LOOP_BACK, [[0, 0, 1]]), (-22,): (LOOP_OUT, [[1, 1, 1]])}
    assert geojson["metadata"]["routes"]["-104"]["directed"] is True
    assert ("Ring (-104) is tagged oneway=yes but its members fit both directions; "
            "it is drawn in the direction of way -23. "
            "Reverse that way, or split it, to turn the course around.") in log
    # The lollipop's stem decides its start
    assert log.count("fit both directions") == 1


def _super_osm(tmp_path):
    """The directed fixture plus super-relation -200 over -101 and -102."""
    text = Path(DIRECTED_OSM).read_text(encoding="utf-8")
    osm = tmp_path / "super.osm"
    osm.write_text(text.replace("</osm>", """
      <relation id='-200'>
        <member type='relation' ref='-101' role='' />
        <member type='relation' ref='-102' role='' />
        <tag k='name' v='System' />
        <tag k='oneway' v='yes' />
      </relation></osm>"""), encoding="utf-8")
    return str(osm)


def test_the_children_of_a_super_relation_are_directed_one_by_one(tmp_path):
    osm = _super_osm(tmp_path)
    geojson, _log = _fetch_directed(tmp_path, relations=[-200], osm_file=osm)
    assert geojson["metadata"]["routes"]["-101"]["directed"] is True
    assert _rides(geojson, -101) == COURSE_RIDES
    _assert_not_directed(geojson, -102)

    # The parent's color mode reaches the child here as it does at injection
    geojson, log = _fetch_directed(tmp_path, relations=[-200], osm_file=osm,
                                   color_by_difficulty=[-200])
    _assert_not_directed(geojson, -101)
    assert ("Course (-101) is tagged oneway=yes but is drawn in difficulty mode; "
            "drawn without course direction") in log


def test_a_map_without_a_tagged_relation_writes_nothing_new(tmp_path):
    geojson, log = _fetch_directed(tmp_path, relations=[-102])
    assert set(geojson["metadata"]) == {"routes", "super_relation_expansions", "data_timestamp"}
    assert set(geojson["metadata"]["routes"]["-102"]) == {"name", "colour", "ref", "seasonal"}
    assert [f["properties"]["way_ids"] for f in geojson["features"]] == [[-21, -22]]
    assert "oneway" not in log
