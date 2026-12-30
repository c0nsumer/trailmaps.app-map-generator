"""River funnels and the shoreline (basemap_water_joins): synthetic water, in meters."""

import json
import math

import basemap_water_joins as wj
from shapely.geometry import GeometryCollection, LineString, MultiPolygon, Point, Polygon
from shapely.ops import unary_union


def _rect(x0, y0, x1, y1):
    return [(x0, y0), (x1, y0), (x1, y1), (x0, y1), (x0, y0)]


# Traced banks 12 m wide from x=0 to x=200, squarely cut at both ends.
BANKS = _rect(0, -6, 200, 6)
# A river way down the middle that runs on 300 m past the east end.
RIVER = [(-0.0, 0), (100, 0), (200, 0), (500, 0)]


# Two far-off ponds, so the extract is much larger than the river and
# nothing under test is near its edge.
FRAME = [_rect(-2000, -2000, -1990, -1990), _rect(2000, 2000, 2010, 2010)]


def _water(rings, frame=True):
    """Water areas for ring lists, with the far-off frame unless told not to."""
    return [Polygon(r) for r in rings + (FRAME if frame else [])]


def _funnels(lines, rings, frame=True):
    polys = _water(rings, frame)
    return polys, wj.build_funnels(lines, polys)


def _funnel(lines, rings):
    """The funnels as they show: without their overlap into the areas."""
    polys, funnels = _funnels(lines, rings)
    if not funnels:
        return Polygon()
    return unary_union(funnels).difference(unary_union(polys))


def _shore(lines, rings):
    """The shoreline near the river (the frame's ponds left out)."""
    polys, funnels = _funnels(lines, rings)
    near = Point(0, 0).buffer(1500)
    return unary_union([g for g in wj.shoreline(polys, funnels) if g.intersects(near)])


def test_a_river_leaving_traced_banks_narrows_into_its_line():
    funnel = _funnel([RIVER], [BANKS])
    # As wide as the banks where it starts...
    assert funnel.contains(Point(201, 5)) and funnel.contains(Point(201, -5))
    # ...and thinner than any ribbon where it stops.
    reach = wj.TAPER_RATIO * 12
    assert not funnel.intersects(Point(200 + reach + 2, 0).buffer(0.1))
    assert not funnel.contains(Point(200 + reach - 1, 2))
    assert funnel.contains(Point(200 + reach - 1, 0))


def test_the_funnel_narrows_all_the_way_along():
    funnel = _funnel([RIVER], [BANKS])
    widths = [
        LineString([(x, -40), (x, 40)]).intersection(funnel).length for x in range(201, 218, 2)
    ]
    assert widths == sorted(widths, reverse=True)
    assert widths[-1] < 3 < 10 < widths[0]


def test_a_slanted_bank_end_is_met_corner_to_corner():
    # The banks end on a slant: one corner at x=200, the other at x=188.
    slanted = [(0, -6), (188, -6), (200, 6), (0, 6), (0, -6)]
    funnel = _funnel([[(0, 0), (500, 0)]], [slanted])
    # No wider than the banks anywhere, so no shoulder past the corner
    # that is behind...
    assert funnel.bounds[1] >= -6.01 and funnel.bounds[3] <= 6.01
    # ...and the side on that corner runs on from the bank's own edge.
    assert funnel.contains(Point(190, -5.5))
    assert not funnel.intersects(Point(186, -7).buffer(0.5))


def test_wide_banks_are_left_through_a_flare_not_a_funnel_their_whole_width():
    funnel = _funnel([[(0, 0), (500, 0)]], [_rect(0, -20, 200, 20)])
    minx, miny, maxx, maxy = funnel.bounds
    assert maxy - miny <= 2 * wj.MOUTH_HALF_MAX_M + 0.5


def test_a_river_leaving_a_lake_gets_a_small_flare_not_the_lake_s_width():
    lake = _rect(-400, -300, 0, 300)
    funnel = _funnel([[(-200, 0), (0, 0), (300, 0)]], [lake])
    minx, miny, maxx, maxy = funnel.bounds
    assert maxy - miny <= 2 * wj.MOUTH_HALF_MAX_M + 0.5
    assert wj.TAPER_MIN_M <= maxx <= 2 * wj.TAPER_RATIO * wj.MOUTH_HALF_MAX_M + 0.5


def test_a_short_gap_between_two_pieces_of_bank_is_bridged_not_pinched():
    west, east = _rect(0, -6, 200, 6), _rect(210, -6, 400, 6)
    funnel = _funnel([[(0, 0), (400, 0)]], [west, east])
    # Close to the full bank width right across the 10 m gap.
    assert LineString([(205, -40), (205, 40)]).intersection(funnel).length > 9


def test_a_river_that_stays_inside_its_banks_gets_nothing():
    assert _funnels([[(10, 0), (190, 0)]], [BANKS])[1] == []


def test_the_edge_of_the_extract_is_not_a_river_mouth():
    # Without the frame, the banks' east end is 20 m from where the
    # data stops: the extract's cut, with a sliver of line past it.
    _, funnels = _funnels([[(0, 0), (220, 0)]], [_rect(0, -200, 200, 200)], frame=False)
    assert funnels == []


def test_an_area_cut_into_tiles_is_one_area():
    # Two tile pieces that meet at x=100 leave no meeting there.
    funnel = _funnel([RIVER], [_rect(0, -6, 100, 6), _rect(100, -6, 200, 6)])
    assert funnel.bounds[0] > 150


def test_a_ragged_bank_end_leaves_no_ground_in_the_water():
    # The end of the banks has a notch cut back into it between the
    # corners, the way a traced shore dips where the river way leaves.
    ragged = [(0, -6), (200, -6), (200, -2), (197, 0), (200, 2), (200, 6), (0, 6), (0, -6)]
    funnel = _funnel([[(0, 0), (500, 0)]], [ragged])
    water = unary_union([Polygon(ragged), funnel])
    # The notch is water: no sliver of ground between banks and funnel.
    assert water.contains(Point(199, 0))
    assert not water.interiors


def test_a_shore_that_bows_in_behind_a_corner_is_not_filled_out():
    # The north bank bows in half a meter just behind its corner. The
    # funnel must not straighten it: that is a second shoreline beside
    # the first.
    bowed = [(0, -6), (200, -6), (200, 6), (196, 5.5), (190, 6), (0, 6), (0, -6)]
    funnel = _funnel([[(0, 0), (500, 0)]], [bowed])
    assert not funnel.intersects(Point(196, 5.8).buffer(0.05))


# ---------------------------------------------------------------------------
# The shoreline
# ---------------------------------------------------------------------------


def test_the_shoreline_does_not_cross_the_river_where_its_banks_stop():
    shore = _shore([RIVER], [BANKS])
    # The banks' east end is open from corner to corner...
    assert shore.distance(Point(200, 0)) > 5
    assert not shore.intersects(LineString([(200, -5.5), (200, 5.5)]))
    # ...their sides are outlined, and so are the funnel's, as one line
    # that carries on from the bank through the corner.
    assert shore.distance(Point(100, 6)) < 0.01 and shore.distance(Point(100, -6)) < 0.01
    assert shore.distance(Point(200, 6)) < 0.01 and shore.distance(Point(200, -6)) < 0.01
    assert shore.distance(Point(205, 0)) < 6.5
    # The west end, where the river way does not carry on, stays closed.
    assert shore.distance(Point(0, 0)) < 0.01


def test_the_shoreline_keeps_the_areas_own_vertices():
    # The line is drawn over the areas' fill: every corner of the banks
    # that is still shore is a vertex of it, to the last digit.
    shore = _shore([RIVER], [BANKS])
    points = {c for g in getattr(shore, "geoms", [shore]) for c in g.coords}
    assert {(0.0, -6.0), (0.0, 6.0), (200.0, 6.0), (200.0, -6.0)} <= points


def test_two_areas_that_share_an_edge_have_no_line_between_them():
    # A river's banks traced in two sections, and a lake cut by a tile.
    shore = _shore([], [_rect(0, -6, 100, 6), _rect(100, -6, 200, 6)])
    assert not shore.intersects(LineString([(100, -5), (100, 5)]))
    assert math.isclose(shore.length, 2 * 200 + 2 * 12, abs_tol=0.01)


def test_a_hairline_gap_between_two_areas_is_not_a_shore():
    # The sections' shared edge does not share its vertices: a gap a
    # few centimeters wide, whose two faces are outline of the merged
    # water.
    west = [(0, -6), (100, -6), (100.05, 0), (100, 6), (0, 6), (0, -6)]
    east = [(100.1, -6), (200, -6), (200, 6), (100.1, 6), (100.1, -6)]
    shore = _shore([], [west, east])
    assert not shore.intersects(LineString([(99, -4), (101, 4)]))
    # Right up to the banks: no stub of the gap's faces is left at
    # either end, and the outer shore is whole but for the gap's width.
    assert not shore.intersects(LineString([(100.07, -5.9), (100.07, 5.9)]))
    assert shore.length > 2 * 200 + 2 * 12 - 0.5


def test_a_gap_of_a_tile_unit_is_a_seam_at_the_zoom_it_was_read_at():
    # At a shallow zoom a unit is meters across, and the same two
    # sections sit a whole unit apart.
    west, east = _rect(0, -60, 100, 60), _rect(101.4, -60, 200, 60)
    apart = unary_union(wj.shoreline([Polygon(west), Polygon(east)]))
    assert apart.intersects(LineString([(99, 0), (101, 0)]))
    joined = unary_union(wj.shoreline([Polygon(west), Polygon(east)], unit_m=1.6))
    assert not joined.intersects(LineString([(100.7, -59), (100.7, 59)]))


def test_a_short_wide_gap_across_a_narrow_river_is_still_a_gap():
    # Five units of river, most of a unit of gap: nothing like a
    # hairline in its proportions, and still two faces across the water.
    west, east = _rect(0, -4, 100, 4), _rect(101.4, -4, 200, 4)
    shore = unary_union(wj.shoreline([Polygon(west), Polygon(east)], unit_m=1.6))
    assert not shore.intersects(LineString([(100.7, -3.5), (100.7, 3.5)]))


def test_a_dam_two_units_wide_keeps_both_its_faces():
    west, east = _rect(0, -40, 100, 40), _rect(103.2, -40, 200, 40)
    shore = unary_union(wj.shoreline([Polygon(west), Polygon(east)], unit_m=1.6))
    assert math.isclose(shore.length, 2 * (200 + 160) - 6.4, abs_tol=0.01)


def test_an_island_keeps_its_shore():
    lake = Polygon(_rect(0, 0, 100, 100), [_rect(40, 40, 60, 60)])
    shore = unary_union(wj.shoreline([lake]))
    assert math.isclose(shore.length, 400 + 80, abs_tol=0.01)


def test_islands_and_spits_keep_their_shore_at_a_shallow_zoom():
    # Proud Lake at tile zoom 12: closing the water with mitred joins
    # dropped whole islands, and their shores went with them. And land
    # only a unit or two wide, which the closing does take, keeps its
    # outline: an island, a spit, the point of a spit.
    holes = [_rect(x, y, x + 30, y + 20) for x in range(50, 900, 60) for y in (100, 300, 500)]
    holes.append(_rect(950, 100, 953, 140))
    ring = [(0, 0), (1000, 0), (1000, 340), (950, 340), (950, 344), (1000, 344)]
    ring += [(1000, 600), (960, 650), (1000, 700), (0, 700), (0, 0)]
    lake = Polygon(ring, holes)
    shore = unary_union(wj.shoreline([lake], unit_m=2.6))
    assert math.isclose(shore.length, lake.length, abs_tol=0.01)


def test_a_long_thin_spit_keeps_its_shore_at_a_shallow_zoom():
    # Santos at tile zoom 12: land a unit and a half wide and forty
    # times as long, joined to the bank at one end, is open over so
    # little of its outline that it read as a gap between two areas.
    ring = [(0, 0), (400, 0), (400, 100), (250, 100), (250, 104), (400, 104)]
    ring += [(400, 200), (0, 200), (0, 0)]
    lake = Polygon(ring)
    shore = unary_union(wj.shoreline([lake], unit_m=2.6))
    assert math.isclose(shore.length, lake.length, abs_tol=0.01)


def test_a_nearly_straight_shore_keeps_its_outline_at_a_shallow_zoom():
    # Santos at tile zoom 9: the closing gives back a shore whose
    # vertices are nearly in line a hair off, and the piece between the
    # two, all length and no width, read as a gap closed in by water.
    unit = 16.74
    top = [(0, 400), (100, 401), (201, 402), (300, 403), (402, 404), (500, 405), (601, 406)]
    lake = Polygon([(x * unit, y * unit) for x, y in [(0, 0), (601, 0), *top[::-1]]])
    shore = unary_union(wj.shoreline([lake], unit_m=unit))
    assert math.isclose(shore.length, lake.length, abs_tol=0.01)


def test_a_berm_between_two_lakes_keeps_both_shores():
    west, east = _rect(0, 0, 200, 200), _rect(215, 0, 415, 200)
    shore = unary_union(wj.shoreline([Polygon(west), Polygon(east)], unit_m=6.76))
    assert math.isclose(shore.length, 1600, abs_tol=0.01)


def test_geometry_inside_a_collection_is_not_lost():
    nested = GeometryCollection([MultiPolygon([Polygon(_rect(0, 0, 1, 1))]), Point(5, 5)])
    assert len(wj._parts(nested, Polygon)) == 1


# ---------------------------------------------------------------------------
# The extract's edge
# ---------------------------------------------------------------------------


def _unit_to_lng(unit, zoom):
    return unit / ((1 << zoom) * wj.TILE_EXTENT) * 360.0 - 180.0


def _unit_to_lat(unit, zoom):
    n = (1 << zoom) * wj.TILE_EXTENT
    return math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * unit / n))))


def _ring(zoom, x0, y0, x1, y1):
    """A rectangle given in tile units, as a closed ring in degrees."""
    west, east = _unit_to_lng(x0, zoom), _unit_to_lng(x1, zoom)
    north, south = _unit_to_lat(y0, zoom), _unit_to_lat(y1, zoom)
    return [[west, south], [east, south], [east, north], [west, north], [west, south]]


E = wj.TILE_EXTENT


def test_a_tile_s_water_is_cut_to_its_own_square():
    # Out to the buffer on the east, as a tile carries it.
    zoom = 15
    rings = [_ring(zoom, 9000 * E + 3000, 5000 * E + 100, 9001 * E + 128, 5000 * E + 900)]
    (clipped,) = wj.clip_to_tile(rings, wj._tile_box(zoom, 9000, 5000))
    east = max(p[0] for p in clipped[0])
    assert east == _unit_to_lng(9001 * E, zoom)
    # Water wholly inside the square is left as it came.
    inside = [_ring(zoom, 9000 * E + 10, 5000 * E + 10, 9000 * E + 90, 5000 * E + 90)]
    assert wj.clip_to_tile(inside, wj._tile_box(zoom, 9000, 5000)) == [inside]
    # ...and water wholly in the buffer is another tile's.
    beyond = [_ring(zoom, 9001 * E + 10, 5000 * E + 10, 9001 * E + 90, 5000 * E + 90)]
    assert wj.clip_to_tile(beyond, wj._tile_box(zoom, 9000, 5000)) == []


def test_two_tiles_that_disagree_in_their_buffers_leave_no_outline_past_the_water():
    # Copper Harbor: each tile simplifies the shore for itself, so the
    # west tile's buffer reached 8 units farther south than the east
    # tile's own water, and its outline ran there over dry ground.
    zoom = 15
    west = [_ring(zoom, 9000 * E + 3000, 5000 * E + 100, 9001 * E + 128, 5000 * E + 908)]
    east = [_ring(zoom, 9001 * E - 128, 5000 * E + 100, 9001 * E + 500, 5000 * E + 900)]
    rings = wj.clip_to_tile(west, wj._tile_box(zoom, 9000, 5000))
    rings += wj.clip_to_tile(east, wj._tile_box(zoom, 9001, 5000))
    lat0 = rings[0][0][0][1]
    kx = wj.M_PER_DEG_LNG_EQUATOR * math.cos(math.radians(lat0))
    polys = wj.polygons_m(rings, lambda cs: [(p[0] * kx, p[1] * wj.M_PER_DEG_LAT) for p in cs])
    water = unary_union(polys)
    # One body, with its step on the tiles' shared side and nowhere else.
    assert water.geom_type == "Polygon"
    edge = _unit_to_lng(9001 * E, zoom) * kx
    assert all(x <= edge + 1e-6 for x, y in polys[0].exterior.coords)
    shore = unary_union(wj.shoreline(polys, unit_m=0.2))
    assert math.isclose(shore.length, water.length, rel_tol=1e-6)


def test_the_cut_at_the_extract_s_edge_is_not_drawn():
    # A lake that runs off the data to the east: no tile 9001.
    zoom = 15
    ring = _ring(zoom, 9000 * E + 3000, 5000 * E + 100, 9001 * E, 5000 * E + 900)
    runs = wj.drop_tile_cuts(ring, zoom, {(9000, 5000)})
    # The outline starts and ends mid-shore, and comes back as one run
    # from the cut's far end round to its near end.
    assert runs == [[ring[2], ring[3], ring[0], ring[1]]]


def test_a_shore_on_a_tile_s_side_inside_the_data_is_kept():
    # The same lake with a tile across the side it ends on: the
    # renderer shows the water ending there, so that is its shore.
    zoom = 15
    ring = _ring(zoom, 9000 * E + 3000, 5000 * E + 100, 9001 * E, 5000 * E + 900)
    assert wj.drop_tile_cuts(ring, zoom, {(9000, 5000), (9001, 5000)}) == [ring]


def test_the_edge_of_a_ragged_tile_set_is_found_tile_by_tile():
    # Two rows of tiles, the lower one a tile shorter. The lake's east
    # side lies on a tile's side in both: a shore in the upper row,
    # where there is a tile across it, and the data's edge in the lower.
    zoom = 15
    tiles = {(9000, 5000), (9001, 5000), (9000, 5001)}
    ring = _ring(zoom, 9000 * E + 3000, 5000 * E + 100, 9001 * E, 5001 * E + 900)
    east, row = ring[1][0], _unit_to_lat(5001 * E, zoom)
    # As the tiles hold it: with a vertex where the side crosses rows.
    ring = [ring[0], ring[1], [east, row], *ring[2:]]
    assert wj.drop_tile_cuts(ring, zoom, tiles) == [[*ring[2:], ring[1]]]


def test_a_cut_along_the_top_of_the_data_is_not_drawn_either():
    zoom = 14
    ring = _ring(zoom, 4000 * E + 100, 5800 * E, 4000 * E + 900, 5800 * E + 700)
    runs = wj.drop_tile_cuts(ring, zoom, {(4000, 5800)})
    assert runs == [[ring[3], ring[4], ring[1], ring[2]]]


# ---------------------------------------------------------------------------
# Water that is near a river and not its mouth
# ---------------------------------------------------------------------------


def test_a_river_that_only_grazes_a_pond_gets_no_funnel():
    pond = _rect(50, 0, 150, 50)
    assert _funnel([[(0, -0.01), (100, 0), (200, -0.01)]], [pond]).is_empty
    # ...nor one that ends beside it.
    assert _funnel([[(-200, -2), (100, -2)]], [pond]).is_empty


def test_a_pond_beside_the_mouth_is_not_part_of_it():
    pond = _rect(180, 8, 230, 25)
    funnel = _funnel([RIVER], [BANKS, pond])
    assert funnel.bounds[3] <= 6.01
    assert not funnel.contains(Point(200.5, 7))


def test_an_island_behind_the_mouth_is_not_filled_in():
    lake = Polygon(_rect(-400, -300, 0, 300), [_rect(-3, -2, -0.5, 2)])
    funnels = wj.build_funnels([[(-200, 0), (0, 0), (300, 0)]], [lake, *_water([])])
    assert not unary_union(funnels).intersects(Point(-1.75, 0))


def test_a_corner_too_far_ahead_does_not_widen_the_water_on_its_way():
    # The bank's end slants forward and the river outside it is short:
    # the far side cannot start at its corner, and waiting out at the
    # corner it bulged past the bank's end.
    slanted = [(0, -6), (194, -6), (206, 6), (0, 6), (0, -6)]
    polys, funnels = _funnels([[(0, 0), (206, 0)]], [slanted])
    water = unary_union([*polys, *funnels])
    widths = [
        LineString([(x / 2, -40), (x / 2, 40)]).intersection(water).length for x in range(388, 412)
    ]
    assert all(b <= a + 0.01 for a, b in zip(widths, widths[1:], strict=False))


def test_a_confluence_just_past_the_banks_does_not_cost_the_river_its_funnel():
    # The river's line ends at every confluence, here 1.5 m and 4 m
    # past the banks: stretches too short to narrow over on their own.
    lines = [RIVER, [(201.5, 0), (201.5, -200)], [(204, 0), (204, 200)]]
    funnel = _funnel(lines, [BANKS])
    assert funnel.contains(Point(201, 5)) and funnel.contains(Point(210, 0))
    # ...and no funnel sets off down a tributary.
    assert funnel.bounds[1] >= -6.01 and funnel.bounds[3] <= 6.01


def test_a_junction_beside_a_pond_is_not_a_mouth():
    # Santos: junctions 2.8 m from a pond, no branch in the water. A
    # way that stops short of the shore is carried on to it; one that
    # starts at a junction there stops nowhere.
    pond = _rect(0, -20, 40, 20)
    past = [(42.8, -100), (42.8, 0), (42.8, 100)]
    away = [(42.8, 0), (150, 0)]
    assert _funnels([away], [pond])[1]
    assert not _funnels([past, away], [pond])[1]


def test_a_way_that_ends_just_beside_a_pond_is_not_a_mouth():
    # Close enough to count as on the shore, and running along it.
    pond = _rect(50, 0, 150, 50)
    assert not _funnels([[(0, -0.4), (100, -0.4)]], [pond])[1]


def test_a_river_along_the_bank_s_own_edge_does_not_enter_it():
    # It shares the bank's north edge and runs on east: a point on the
    # edge is not a point in the water.
    assert not _funnels([[(0, 6), (200, 6), (500, 6)]], [BANKS])[1]


def test_a_river_leaving_through_a_notch_still_gets_its_funnel():
    # The bank's end is notched 0.8 m deep where the river leaves, so a
    # look one meter back along the river from the far side of the
    # notch... is still in the water, and one meter is not the test.
    notched = [(0, -6), (200, -6), (200, -0.4), (199.2, -0.4), (199.2, 0.4), (200, 0.4)]
    notched += [(200, 6), (0, 6), (0, -6)]
    strip = _rect(200.8, -6, 201.6, 6)
    assert _funnels([RIVER], [notched, strip])[1]


def test_a_way_that_ends_a_hair_inside_the_water_still_gets_its_funnel():
    # Hines Park: the way's last vertex is a millimeter past the shore.
    assert _funnels([[(199.999, 0), (500, 0)]], [BANKS])[1]


def test_a_swimming_pool_is_not_water(monkeypatch):
    # The extract files pools under water; the map does not draw them,
    # so they must not get a shoreline.
    def feature(kind, x):
        ring = [[x, 46.0], [x + 0.0001, 46.0], [x + 0.0001, 46.0001], [x, 46.0001], [x, 46.0]]
        rest = json.dumps({"properties": {"kind": kind},
                           "geometry": {"type": "Polygon", "coordinates": [ring]}})
        return '{ "type": "Feature", ' + rest[1:] + ","

    # The z14 tile holding 46.0 N, -87.45 E.
    out = "\n".join([
        '{ "type": "FeatureCollection", "properties": { "zoom": 14, "x": 4212, "y": 5828 },',
        feature("swimming_pool", -87.4500),
        feature("water", -87.4490),
    ])

    class Done:
        stdout, returncode, stderr = out, 0, ""

    monkeypatch.setattr(wj.shutil, "which", lambda _: "tippecanoe-decode")
    monkeypatch.setattr(wj.subprocess, "run", lambda *a, **k: Done)
    _, polygons, _ = wj.read_water("x.pmtiles", 14)
    assert len(polygons) == 1
    assert abs(polygons[0][0][0][0] - -87.4490) < 1e-6
