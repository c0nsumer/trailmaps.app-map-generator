"""Generated basemap paths (scripts/basemap_paths.py).

Offline: no Overpass, and the one test that tiles skips where
tippecanoe, tile-join or the pmtiles CLI is not installed.
"""

import json
import os
import subprocess

import basemap_paths as bp
import basemap_water_joins as wj
import pytest
from osm_parser import parse_osm_file
from pmtiles_util import find_pmtiles_cli

# About 1 m per 0.00001 degree of latitude here, which keeps the
# distances below readable.
LAT, LON = 46.5, -87.6
STEP = 0.0001  # about 11 m north, 7.7 m east


def _line(*pts):
    return [[LON + x * STEP, LAT + y * STEP] for x, y in pts]


def _trails(features, routes):
    return {"type": "FeatureCollection", "features": features, "metadata": {"routes": routes}}


def _route_feature(route_id, coords):
    return {
        "type": "Feature",
        "geometry": {"type": "LineString", "coordinates": coords},
        "properties": {"route_id": route_id},
    }


SUMMER = {"summer": True, "winter": False, "emergency": False}
WINTER = {"summer": False, "winter": True, "emergency": False}
BOUNDS = (LON - 0.01, LAT - 0.01, LON + 0.02, LAT + 0.02)


def test_to_props_follows_the_protomaps_schema():
    assert bp.to_props({"highway": "path", "name": "Cheese Grater"}) == {
        "kind": "path",
        "kind_detail": "path",
        "min_zoom": 14,
        "name": "Cheese Grater",
    }
    assert bp.to_props({"highway": "track"})["min_zoom"] == 13
    sidewalk = bp.to_props({"highway": "footway", "footway": "sidewalk"})
    assert (sidewalk["kind_detail"], sidewalk["min_zoom"]) == ("sidewalk", 15)
    private = bp.to_props({"highway": "track", "access": "private"})
    assert (private["access"], private["min_zoom"]) == ("private", 16)
    assert bp.to_props({"man_made": "pier"})["kind_detail"] == "pier"


def test_service_roads_follow_the_protomaps_minor_road_schema():
    service = bp.to_props({"highway": "service", "name": "Suicide Bowl Service Road"})
    assert service == {
        "kind": "minor_road",
        "kind_detail": "service",
        "sort_rank": 400,
        "min_zoom": 14,
        "name": "Suicide Bowl Service Road",
    }
    # Protomaps does not emit the subtag, and it does not move the zoom.
    assert "service" not in bp.to_props({"highway": "service", "service": "driveway"})
    assert bp.to_props({"highway": "service", "service": "driveway"})["min_zoom"] == 14
    gated = bp.to_props({"highway": "service", "access": "private"})
    assert (gated["access"], gated["min_zoom"]) == ("private", 16)


def test_minor_streets_follow_the_protomaps_minor_road_schema():
    street = bp.to_props({"highway": "residential", "name": "East New York Street"})
    assert street == {
        "kind": "minor_road",
        "kind_detail": "residential",
        "sort_rank": 400,
        "min_zoom": 13,
        "name": "East New York Street",
    }
    assert bp.to_props({"highway": "unclassified"})["kind_detail"] == "unclassified"
    private = bp.to_props({"highway": "unclassified", "access": "private"})
    assert (private["access"], private["min_zoom"]) == ("private", 16)


def test_generated_classes_stop_at_minor_streets():
    assert bp.is_generated_class({"highway": "service"})
    assert bp.is_generated_class({"highway": "track"})
    assert bp.is_generated_class({"man_made": "pier"})
    assert bp.is_generated_class({"highway": "residential"})
    assert bp.is_generated_class({"highway": "unclassified"})
    # Major roads are left to Protomaps: a lane cannot stand in for a
    # highway at low zoom. living_street's filing is unverified.
    assert not bp.is_generated_class({"highway": "tertiary"})
    assert not bp.is_generated_class({"highway": "secondary"})
    assert not bp.is_generated_class({"highway": "living_street"})
    query = bp.overpass_query(BOUNDS)
    assert "service" in query and "residential" in query and "unclassified" in query
    assert "tertiary" not in query


def test_the_strip_filter_names_exactly_the_generated_classes():
    assert json.loads(bp.STRIP_GENERATED_FILTER) == {
        "roads": [
            "none",
            ["==", "kind", "path"],
            ["all", ["==", "kind", "minor_road"], ["==", "kind_detail", "service"]],
            ["all", ["==", "kind", "minor_road"], ["==", "kind_detail", "residential"]],
            ["all", ["==", "kind", "minor_road"], ["==", "kind_detail", "unclassified"]],
        ]
    }
    bridge = bp.to_props({"highway": "path", "bridge": "yes", "oneway": "yes", "tunnel": "no"})
    assert bridge["is_bridge"] is True and bridge["oneway"] == "yes" and "is_tunnel" not in bridge


def test_tile_cover_grows_outward_to_whole_tiles():
    w, s, e, n = bp.tile_cover_bounds(BOUNDS, 12)
    assert w <= BOUNDS[0] and s <= BOUNDS[1] and e >= BOUNDS[2] and n >= BOUNDS[3]
    for value in (bp._tile_x(w, 12), bp._tile_x(e, 12), bp._tile_y(s, 12), bp._tile_y(n, 12)):
        assert value == pytest.approx(round(value), abs=1e-6), "edges sit on z12 tile lines"
    # no more than one tile of growth on any side
    assert bp._tile_x(BOUNDS[0], 12) - bp._tile_x(w, 12) < 1
    assert bp._tile_x(e, 12) - bp._tile_x(BOUNDS[2], 12) <= 1


def test_local_file_keeps_service_roads_and_streets_and_drops_major_roads():
    nodes = {1: (LON, LAT), 2: (LON, LAT + STEP)}
    ways = {
        10: {"tags": {"highway": "service"}, "nd_refs": [1, 2]},
        11: {"tags": {"highway": "residential"}, "nd_refs": [1, 2]},
        12: {"tags": {"highway": "tertiary"}, "nd_refs": [1, 2]},
    }
    assert set(bp.local_file_ways(nodes, ways)) == {10, 11}


def test_local_file_wins_per_way_and_adds_its_own():
    fetched = {
        1: ({"highway": "path"}, [(0, 0), (1, 1)]),
        2: ({"highway": "track"}, [(2, 2), (3, 3)]),
    }
    nodes = {10: (0.0, 0.0, {}), 11: (5.0, 5.0, {}), 12: (6.0, 6.0, {})}
    ways = {
        1: {"id": 1, "nd_refs": [10, 11], "tags": {"highway": "path", "name": "Moved"}},
        -7: {"id": -7, "nd_refs": [11, 12], "tags": {"highway": "path"}},
        99: {"id": 99, "nd_refs": [10, 12], "tags": {"highway": "tertiary"}},
    }
    merged = bp.merge_sources(fetched, bp.local_file_ways(nodes, ways))
    assert merged[1] == ({"highway": "path", "name": "Moved"}, [(0.0, 0.0), (5.0, 5.0)])
    assert merged[2] == fetched[2], "a way the file lacks keeps live OSM's version"
    assert -7 in merged, "a trail mapped locally and not uploaded is a path too"
    assert 99 not in merged, "only generated-class ways"


def _flag_lengths(features, zoom=15):
    """Meters per flag set among the features emitted for one tile zoom."""
    plane = bp._Plane(LAT)
    out = {}
    for f in features:
        if f["tippecanoe"]["minzoom"] != zoom:
            continue
        flags = tuple(k for k in ("tm_s", "tm_w", "tm_e") if k in f["properties"])
        assert f["geometry"]["type"] == "MultiLineString"
        length = sum(
            bp.LineString(plane.to_m(part)).length for part in f["geometry"]["coordinates"]
        )
        out[flags] = out.get(flags, 0) + length
    return out


def test_a_drawn_stretch_is_flagged_and_the_rest_is_not():
    # One 10-step way; the route draws its first 6 steps (about 66 m).
    ways = {1: ({"highway": "path"}, [tuple(c) for c in _line((0, 0), (0, 10))])}
    trails = _trails([_route_feature(5, _line((0, 0), (0, 6)))], {"5": SUMMER})
    features, stats = bp.build_features(ways, trails, BOUNDS, 9, 15)
    lengths = _flag_lengths(features)
    assert lengths[("tm_s",)] == pytest.approx(66, abs=4)
    assert lengths[()] == pytest.approx(44, abs=4)
    assert stats["drawn_m"] == pytest.approx(66, abs=4)


def _pieces(features, flagged, zoom=15):
    """The emitted line parts (meters) that do or do not carry tm_s."""
    plane = bp._Plane(LAT)
    return [
        bp.LineString(plane.to_m(part))
        for f in features
        if f["tippecanoe"]["minzoom"] == zoom and ("tm_s" in f["properties"]) == flagged
        for part in f["geometry"]["coordinates"]
    ]


def test_the_path_carries_on_from_exactly_where_a_route_stops():
    # A round buffer cap hid the 2 m of path past a route's end, which
    # showed as a hole between a clipped route and the line beyond it.
    ways = {1: ({"highway": "path"}, [tuple(c) for c in _line((0, 0), (0, 10))])}
    trails = _trails([_route_feature(5, _line((0, 0), (0, 6)))], {"5": SUMMER})
    features, _ = bp.build_features(ways, trails, BOUNDS, 9, 15)
    route_end = bp.Point(bp._Plane(LAT).to_m(_line((0, 6)))[0])
    (rest,) = _pieces(features, flagged=False)
    assert rest.distance(route_end) < 0.1
    (drawn,) = _pieces(features, flagged=True)
    assert drawn.length == pytest.approx(route_end.distance(bp.Point(drawn.coords[0])), abs=0.1)


def test_a_joint_between_two_parts_of_a_route_stays_covered():
    # Flat ends are for a route's OWN ends. Where two features of it meet
    # on a bend, the round caps are what cover the outside of the corner.
    bend = [(0, 0), (0, 5), (4, 8)]
    ways = {1: ({"highway": "path"}, [tuple(c) for c in _line(*bend)])}
    trails = _trails(
        [_route_feature(5, _line(*bend[:2])), _route_feature(5, _line(*bend[1:]))], {"5": SUMMER}
    )
    features, _ = bp.build_features(ways, trails, BOUNDS, 9, 15)
    assert _pieces(features, flagged=False) == []
    assert len(_pieces(features, flagged=True)) == 1


def test_buckets_flag_independently():
    ways = {1: ({"highway": "path"}, [tuple(c) for c in _line((0, 0), (0, 10))])}
    trails = _trails(
        [_route_feature(5, _line((0, 0), (0, 6))), _route_feature(6, _line((0, 4), (0, 10)))],
        {"5": SUMMER, "6": WINTER},
    )
    lengths = _flag_lengths(bp.build_features(ways, trails, BOUNDS, 9, 15)[0])
    assert set(lengths) == {("tm_s",), ("tm_s", "tm_w"), ("tm_w",)}
    # steps 4 to 6 are drawn by both, and no further: a cover is flat at
    # the end of the route it follows
    assert lengths[("tm_s", "tm_w")] == pytest.approx(22, abs=0.5)


def test_a_crossing_or_a_junction_touch_is_not_a_drawn_stretch():
    # The route runs north; a footway crosses it at right angles and a
    # side trail leaves from it. Each is within 2 m of the route for a
    # few meters only.
    ways = {
        1: ({"highway": "footway"}, [tuple(c) for c in _line((-3, 5), (3, 5))]),
        2: ({"highway": "path"}, [tuple(c) for c in _line((0, 2), (8, 2))]),
    }
    trails = _trails([_route_feature(5, _line((0, 0), (0, 10)))], {"5": SUMMER})
    features, stats = bp.build_features(ways, trails, BOUNDS, 9, 15)
    assert stats["drawn_m"] == 0
    assert set(_flag_lengths(features)) == {()}


def test_a_way_shorter_than_the_floor_is_flagged_when_a_route_draws_all_of_it():
    # Lakeshore Park, way 278929707: an 8 m link the route draws from
    # end to end stayed on the basemap, a white line through the dashes.
    # The route's features follow the ways, so the link is its own part.
    link = [(0, 5), (0, 5.75)]  # about 8 m
    ways = {
        1: ({"highway": "path"}, [tuple(c) for c in _line((0, 0), (0, 5))]),
        2: ({"highway": "path"}, [tuple(c) for c in _line(*link)]),
        3: ({"highway": "path"}, [tuple(c) for c in _line((-5, 5.75), (5, 5.75))]),
    }
    trails = _trails(
        [
            _route_feature(5, _line((0, 0), (0, 5))),
            _route_feature(6, _line(*link)),
            _route_feature(6, _line((-5, 5.75), (5, 5.75))),
        ],
        {"5": SUMMER, "6": SUMMER},
    )
    features, _ = bp.build_features(ways, trails, BOUNDS, 9, 15, merge=False)
    assert _pieces(features, flagged=False) == []
    assert any(p.length < bp.DRAWN_MIN_LENGTH_M for p in _pieces(features, flagged=True))


def test_a_short_way_a_route_only_touches_is_not_a_drawn_stretch():
    # An 8 m spur leaving the route: under the floor, and not drawn whole.
    ways = {1: ({"highway": "path"}, [tuple(c) for c in _line((0, 5), (1, 5))])}
    trails = _trails([_route_feature(5, _line((0, 0), (0, 10)))], {"5": SUMMER})
    assert bp.build_features(ways, trails, BOUNDS, 9, 15)[1]["drawn_m"] == 0


def test_a_route_beside_a_path_does_not_flag_it():
    # 7.7 m east of the route: a sidewalk beside a road the route follows.
    ways = {1: ({"highway": "footway"}, [tuple(c) for c in _line((1, 0), (1, 10))])}
    trails = _trails([_route_feature(5, _line((0, 0), (0, 10)))], {"5": SUMMER})
    assert bp.build_features(ways, trails, BOUNDS, 9, 15)[1]["drawn_m"] == 0


def test_names_start_at_tile_zoom_14_and_zooms_follow_min_zoom():
    ways = {
        1: ({"highway": "track", "name": "Old Grade"}, [tuple(c) for c in _line((0, 0), (0, 10))]),
        2: (
            {"highway": "footway", "footway": "sidewalk"},
            [tuple(c) for c in _line((2, 0), (2, 10))],
        ),
    }
    features, _ = bp.build_features(ways, _trails([], {}), BOUNDS, 9, 15)
    track = {
        f["tippecanoe"]["minzoom"]: f["properties"]
        for f in features
        if f["properties"]["kind_detail"] == "track"
    }
    assert sorted(track) == [12, 13, 14, 15]
    assert "name" not in track[12] and "name" not in track[13]
    assert track[14]["name"] == track[15]["name"] == "Old Grade"
    sidewalk = sorted(
        f["tippecanoe"]["minzoom"] for f in features if f["properties"]["kind_detail"] == "sidewalk"
    )
    assert sidewalk == [14, 15], "min_zoom 15 first appears in tile zoom 14"
    assert all(f["tippecanoe"]["minzoom"] == f["tippecanoe"]["maxzoom"] for f in features)


def test_service_roads_start_at_tile_zoom_13_and_flag_like_paths():
    ways = {
        1: (
            {"highway": "service", "name": "Gate Road"},
            [tuple(c) for c in _line((0, 0), (0, 10))],
        )
    }
    trails = _trails([_route_feature(5, _line((0, 0), (0, 6)))], {"5": SUMMER})
    features, stats = bp.build_features(ways, trails, BOUNDS, 9, 15)
    assert sorted({f["tippecanoe"]["minzoom"] for f in features}) == [13, 14, 15]
    assert all(f["properties"]["kind"] == "minor_road" for f in features)
    z15 = [f["properties"] for f in features if f["tippecanoe"]["minzoom"] == 15]
    assert sorted("tm_s" in p for p in z15) == [False, True]
    assert all(p["sort_rank"] == 400 and p["name"] == "Gate Road" for p in z15)
    assert 60 < stats["drawn_m"] < 70


def test_minor_streets_start_at_tile_zoom_12_and_flag_like_paths():
    ways = {
        1: (
            {"highway": "residential", "name": "East New York Street"},
            [tuple(c) for c in _line((0, 0), (0, 10))],
        )
    }
    trails = _trails([_route_feature(5, _line((0, 0), (0, 6)))], {"5": SUMMER})
    features, stats = bp.build_features(ways, trails, BOUNDS, 9, 15)
    # min_zoom 13 first appears in tile zoom 12, the paths floor
    assert sorted({f["tippecanoe"]["minzoom"] for f in features}) == [12, 13, 14, 15]
    assert all(f["properties"]["kind_detail"] == "residential" for f in features)
    z15 = [f["properties"] for f in features if f["tippecanoe"]["minzoom"] == 15]
    assert sorted("tm_s" in p for p in z15) == [False, True]
    assert all(p["name"] == "East New York Street" for p in z15)
    assert 60 < stats["drawn_m"] < 70


def test_signature_follows_trails_and_buckets_not_stats():
    base = _trails([_route_feature(5, _line((0, 0), (0, 6)))], {"5": dict(SUMMER, distance_m=100)})
    same = _trails([_route_feature(5, _line((0, 0), (0, 6)))], {"5": dict(SUMMER, distance_m=999)})
    moved = _trails([_route_feature(5, _line((0, 0), (0, 7)))], {"5": SUMMER})
    winter = _trails([_route_feature(5, _line((0, 0), (0, 6)))], {"5": WINTER})
    sig = lambda t: bp.input_signature("bbox", t, "/nonexistent")  # noqa: E731
    assert sig(base) == sig(same)
    assert sig(base) != sig(moved)
    assert sig(base) != sig(winter)
    assert sig(base).startswith(f"paths-v{bp.SCHEMA_VERSION}|")


def test_missing_tools_say_how_to_install_them(monkeypatch):
    monkeypatch.setattr(bp.shutil, "which", lambda name: None)
    with pytest.raises(bp.BasemapPathsError) as e:
        bp.require_tools()
    assert "tippecanoe" in str(e.value) and "apt install" in str(e.value)


@pytest.mark.skipif(
    not all(bp.find_tools()) or not find_pmtiles_cli(),
    reason="needs tippecanoe, tile-join and the pmtiles CLI",
)
def test_join_replaces_paths_and_keeps_everything_else(tmp_path):
    # A stand-in "Protomaps extract": one road, one path, one lake.
    # Built with bare names from inside tmp_path, as the module does,
    # because tile-join carries its inputs' command lines forward.
    src = tmp_path / "src.geojson"
    road = {"kind": "major_road", "kind_detail": "tertiary", "name": "Division Street"}
    old_street = {"kind": "minor_road", "kind_detail": "residential", "name": "Protomaps' own street"}
    old_service = {"kind": "minor_road", "kind_detail": "service", "name": "Protomaps' own service"}
    old_path = {"kind": "path", "name": "Protomaps' own path"}
    feats = [
        {
            "type": "Feature",
            "properties": road,
            "tippecanoe": {"layer": "roads"},
            "geometry": {"type": "LineString", "coordinates": _line((-5, -5), (5, 5))},
        },
        {
            "type": "Feature",
            "properties": old_service,
            "tippecanoe": {"layer": "roads"},
            "geometry": {"type": "LineString", "coordinates": _line((3, 0), (3, 10))},
        },
        {
            "type": "Feature",
            "properties": old_street,
            "tippecanoe": {"layer": "roads"},
            "geometry": {"type": "LineString", "coordinates": _line((6, 0), (6, 10))},
        },
        {
            "type": "Feature",
            "properties": old_path,
            "tippecanoe": {"layer": "roads"},
            "geometry": {"type": "LineString", "coordinates": _line((0, 0), (0, 10))},
        },
        {
            "type": "Feature",
            "properties": {"kind": "lake"},
            "tippecanoe": {"layer": "water"},
            "geometry": {"type": "Polygon", "coordinates": [_line((2, 2), (4, 2), (4, 4), (2, 2))]},
        },
    ]
    src.write_text(json.dumps({"type": "FeatureCollection", "features": feats}))
    extract = tmp_path / "extract.pmtiles"
    subprocess.run(
        [bp.find_tools()[0], "-q", "-f", "-o", "extract.pmtiles", "-Z12", "-z15", "src.geojson"],
        check=True,
        cwd=tmp_path,
    )

    ways = {
        1: ({"highway": "path", "name": "Generated"}, [tuple(c) for c in _line((0, 0), (0, 10))]),
        2: (
            {"highway": "service", "name": "Generated service"},
            [tuple(c) for c in _line((3, 0), (3, 10))],
        ),
        3: (
            {"highway": "residential", "name": "Generated street"},
            [tuple(c) for c in _line((6, 0), (6, 10))],
        ),
    }
    trails = _trails([_route_feature(5, _line((0, 0), (0, 6)))], {"5": SUMMER})
    features, _ = bp.build_features(ways, trails, BOUNDS, 12, 15)
    out = tmp_path / "basemap.pmtiles"
    bp.tile_and_join(features, str(extract), str(out), BOUNDS, 12, 15)

    decoded = subprocess.run(
        ["tippecanoe-decode", "-z15", "-Z15", str(out)], capture_output=True, text=True, check=True
    ).stdout
    names = set()
    layers = set()

    def walk(node):
        if node.get("type") == "Feature":
            names.add(node["properties"].get("name") or node["properties"].get("kind"))
        else:
            if "layer" in node.get("properties", {}):
                layers.add(node["properties"]["layer"])
            for child in node.get("features", []):
                walk(child)

    walk(json.loads(decoded))
    assert "Generated" in names and "Generated service" in names and "Generated street" in names
    assert "Division Street" in names and "lake" in names, "major roads are left alone"
    assert "Protomaps' own path" not in names and "Protomaps' own service" not in names
    assert "Protomaps' own street" not in names
    assert layers == {"roads", "water"}, "generated paths join the existing roads layer"
    meta = subprocess.run(
        [find_pmtiles_cli(), "show", str(out)], capture_output=True, text=True
    ).stdout
    assert str(tmp_path) not in meta, "no local path leaks into the archive metadata"


@pytest.mark.skipif(
    not all(bp.find_tools()) or not find_pmtiles_cli(),
    reason="needs tippecanoe, tile-join and the pmtiles CLI",
)
def test_a_truncated_archive_is_refused_and_nothing_is_replaced(tmp_path, monkeypatch):
    src = tmp_path / "src.geojson"
    feat = {
        "type": "Feature",
        "properties": {"kind": "minor_road"},
        "tippecanoe": {"layer": "roads"},
        "geometry": {"type": "LineString", "coordinates": _line((-5, -5), (5, 5))},
    }
    src.write_text(json.dumps({"type": "FeatureCollection", "features": [feat]}))
    subprocess.run(
        [bp.find_tools()[0], "-q", "-f", "-o", "extract.pmtiles", "-Z12", "-z15", "src.geojson"],
        check=True,
        cwd=tmp_path,
    )
    extract = tmp_path / "extract.pmtiles"
    assert bp.archive_ok(str(extract))

    # What a full disk leaves: the whole header over a body cut short.
    cut = tmp_path / "cut.pmtiles"
    cut.write_bytes(extract.read_bytes()[: extract.stat().st_size // 2])
    assert not bp.archive_ok(str(cut))
    assert not bp.archive_ok(str(tmp_path / "missing.pmtiles"))

    # tile-join reporting success over such a file must not reach the map.
    out = tmp_path / "basemap.pmtiles"
    out.write_bytes(b"the previous good basemap")
    real_copy = bp.shutil.copy2

    def truncating_copy(src_path, dst_path, *a, **k):
        real_copy(src_path, dst_path, *a, **k)
        if str(dst_path).endswith(".tmp"):
            data = open(dst_path, "rb").read()
            open(dst_path, "wb").write(data[: len(data) // 2])
        return dst_path

    monkeypatch.setattr(bp.shutil, "copy2", truncating_copy)
    ways = {1: ({"highway": "path"}, [tuple(c) for c in _line((0, 0), (0, 10))])}
    features, _ = bp.build_features(ways, _trails([], {}), BOUNDS, 12, 15)
    work = tmp_path / "work"
    with pytest.raises(bp.BasemapPathsError) as e:
        bp.tile_and_join(features, str(extract), str(out), BOUNDS, 12, 15, work_root=str(work))
    assert "pmtiles verify" in str(e.value)
    assert out.read_bytes() == b"the previous good basemap"
    assert not (tmp_path / "basemap.pmtiles.tmp").exists()
    assert work.is_dir() and not list(work.iterdir()), "work dir is under work_root and cleaned up"


def test_one_feature_per_attribute_group_and_no_ids():
    # Protomaps packs roads this way, and it is most of the size: a
    # feature per trail made a basemap 9 percent larger than the plain
    # extract, a feature per group under 2.
    ways = {
        i: ({"highway": "path"}, [tuple(c) for c in _line((i * 3, 0), (i * 3, 5))])
        for i in range(1, 6)
    }
    ways[9] = ({"highway": "path", "name": "Named"}, [tuple(c) for c in _line((30, 0), (30, 5))])
    features, stats = bp.build_features(ways, _trails([], {}), BOUNDS, 9, 15)
    at15 = [f for f in features if f["tippecanoe"]["minzoom"] == 15]
    assert len(at15) == 2, "five unnamed paths share one feature; the named one has its own"
    assert sorted(len(f["geometry"]["coordinates"]) for f in at15) == [1, 5]
    assert all("id" not in f for f in features)
    assert stats["lines"] > stats["pieces"]


def _water_feature(kind, gtype, coords, **zooms):
    return {
        "type": "Feature",
        "properties": {"kind": kind},
        "tippecanoe": {"layer": "water", **zooms},
        "geometry": {"type": gtype, "coordinates": coords},
    }


def _stand_in_extract(tmp_path, feats):
    (tmp_path / "src.geojson").write_text(
        json.dumps({"type": "FeatureCollection", "features": feats})
    )
    subprocess.run(
        [bp.find_tools()[0], "-q", "-f", "-o", "extract.pmtiles", "-Z12", "-z15", "src.geojson"],
        check=True,
        cwd=tmp_path,
    )
    return tmp_path / "extract.pmtiles"


def _decoded_water(path, zoom):
    out = subprocess.run(
        ["tippecanoe-decode", "-c", f"-z{zoom}", f"-Z{zoom}", "-l", "water", str(path)],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    return [json.loads(line.rstrip(",")) for line in out.splitlines() if line.startswith("{")]


@pytest.mark.skipif(
    not all(bp.find_tools()) or not find_pmtiles_cli(),
    reason="needs tippecanoe, tile-join and the pmtiles CLI",
)
def test_the_shoreline_and_the_funnels_are_tiled_into_the_water_layer(tmp_path):
    # Traced banks 11 m wide that stop at x=0, the river's line running
    # on east, and two ponds so that neither is at the edge of the data.
    ring = lambda *pts: [_line(*pts, pts[0])]  # noqa: E731
    feats = [
        _water_feature("water", "Polygon", ring((-20, -0.5), (0, -0.5), (0, 0.5), (-20, 0.5))),
        _water_feature("river", "LineString", _line((-20, 0), (0, 0), (20, 0))),
        _water_feature("water", "Polygon", ring((-30, -30), (-29, -30), (-29, -29), (-30, -29))),
        _water_feature("water", "Polygon", ring((30, 30), (31, 30), (31, 31), (30, 31))),
    ]
    extract = _stand_in_extract(tmp_path, feats)
    out = tmp_path / "basemap.pmtiles"
    seen = {}

    def water_joins(path):
        seen["features"], seen["funnels"] = wj.generate(path, 12, 15)
        return seen["features"]

    ways = {1: ({"highway": "path"}, [tuple(c) for c in _line((0, 5), (0, 15))])}
    paths, _ = bp.build_features(ways, _trails([], {}), BOUNDS, 12, 15)
    bp.tile_and_join(paths, str(extract), str(out), BOUNDS, 12, 15, water_joins=water_joins)
    assert seen["funnels"] == 1

    from shapely.geometry import LineString, shape

    def kinds(zoom):
        found = {}
        for f in _decoded_water(out, zoom):
            found.setdefault(f["properties"]["kind"], []).append(shape(f["geometry"]))
        return found

    for zoom in (12, 13, 14, 15):
        found = kinds(zoom)
        # The areas and the river's line are still there, the shoreline
        # is at every zoom, and the funnel from the zoom funnels start.
        assert {"water", "river", "shore"} <= set(found), zoom
        assert all(g.geom_type == "LineString" for g in found["shore"]), zoom
        assert ("join" in found) == (zoom >= wj.FUNNEL_MIN_TILE_ZOOM), zoom
    # No shoreline across the river where its banks stop: the outline
    # carries on round the funnel.
    found = kinds(15)
    (mid_a, mid_b) = _line((-2, 0), (1.5, 0))
    assert not any(g.intersects(LineString([mid_a, mid_b])) for g in found["shore"])
    assert all(g.geom_type == "Polygon" for g in found["join"])


@pytest.mark.skipif(not all(bp.find_tools()), reason="needs tippecanoe")
def test_water_only_in_the_shallow_tiles_still_gets_its_shoreline(tmp_path):
    # The extract's tiles cover more ground the shallower they are: a
    # lake can lie in a zoom 12 tile of a map with no water at zoom 15.
    ring = [_line((2, 2), (40, 2), (40, 40), (2, 40), (2, 2))]
    lake = _water_feature("lake", "Polygon", ring, maxzoom=13)
    road = {
        "type": "Feature",
        "properties": {"kind": "major_road"},
        "tippecanoe": {"layer": "roads"},
        "geometry": {"type": "LineString", "coordinates": _line((-5, -5), (5, 5))},
    }
    extract = _stand_in_extract(tmp_path, [lake, road])
    features, funnels = wj.generate(str(extract), 12, 15)
    assert funnels == 0
    assert {f["properties"]["kind"] for f in features} == {"shore"}
    assert {f["tippecanoe"]["minzoom"] for f in features} == {12, 13}


EVENT_FIXTURE = os.path.join(os.path.dirname(__file__), "event_fixture.osm")


def test_event_ways_stay_out_of_the_basemap():
    nodes, ways, _ = parse_osm_file(EVENT_FIXTURE)
    zones_and_lines = {-21, -22, -23}
    assert -21 in bp.local_file_ways(nodes, ways)
    kept = bp.local_file_ways(nodes, ways, exclude_ids=zones_and_lines)
    assert -21 not in kept
    assert -16 in kept  # an unused trail stays


def test_generate_keeps_excluded_ways_out(monkeypatch, tmp_path):
    seen = {}

    def build_features(ways, *args):
        seen.update(ways)
        return [], {"lines": 0, "pieces": 0, "drawn_m": 0}

    monkeypatch.setattr(bp, "require_tools", lambda: None)
    # 777 stands for an event member that is also a way in OSM: the
    # fetch returns it, whatever the file says.
    road = ({"highway": "service"}, [(-83.18, 42.8), (-83.181, 42.8)])
    monkeypatch.setattr(bp, "fetch_ways", lambda *a, **k: {777: road, 778: road})
    monkeypatch.setattr(bp, "build_features", build_features)
    monkeypatch.setattr(bp, "tile_and_join", lambda *a, **k: None)
    bp.generate(_trails([], {}), "in", "out", str(tmp_path), BOUNDS, 10, 15,
                osm_file_path=EVENT_FIXTURE, exclude_way_ids={-21, 777})
    assert -21 not in seen and 777 not in seen
    assert -16 in seen and 778 in seen


def test_signature_names_excluded_ways_only_when_there_are_any():
    plain = bp.input_signature("bbox", _trails([], {}), "/nonexistent")
    assert bp.input_signature("bbox", _trails([], {}), "/nonexistent", None, frozenset()) == plain
    with_event = bp.input_signature("bbox", _trails([], {}), "/nonexistent", None, {-21, -22})
    assert with_event != plain
    assert with_event == bp.input_signature("bbox", _trails([], {}), "/nonexistent", None, {-22, -21})
    assert with_event != bp.input_signature("bbox", _trails([], {}), "/nonexistent", None, {-21})
