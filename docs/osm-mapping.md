# Mapping and tagging trails in OpenStreetMap

This framework reads its trail data straight from
[OpenStreetMap](https://www.openstreetmap.org/) via Overpass. The better the
OSM data is, the better the rendered map is. This document describes the tags
this renderer reads and offers general advice on mapping trail systems well.

## Don't tag for the renderer

Everything below is "tag what the trail actually is, in standard OSM
conventions, and a sensible renderer will surface it." Nothing here is specific
to this map framework. Adding tags purely to manipulate how this (or any)
renderer draws something is an anti-pattern. It degrades the OSM dataset for
every other consumer:

- [OSM Wiki: Tagging for the renderer](https://wiki.openstreetmap.org/wiki/Tagging_for_the_renderer)

If something doesn't show up the way you'd like, the right fix is almost always
one of:

1. The OSM data is wrong or incomplete, so fix it correctly.
2. The OSM data is fine but the renderer doesn't read that tag, so file an issue
   (or a PR) on this framework instead of working around it in OSM.

The tags listed here are the ones this renderer happens to consume. They are all
standard, widely-used OSM tags: there are no custom keys, no `trailmaps:*`
namespace, nothing specific to this project. Mapping a trail system using these
conventions also makes the data useful in OsmAnd, OpenAndroMaps, Trailforks,
Komoot, and every other OSM consumer.

## Trail system structure: relations

The framework expects each trail system (or each named route within a system) to
be a **relation** of
[`type=route`](https://wiki.openstreetmap.org/wiki/Relation:route). A
super-relation grouping multiple route relations is also supported. The
renderer expands it one level deep at fetch time.

### Required on the relation

| Tag | Value | Notes |
|---|---|---|
| [`type`](https://wiki.openstreetmap.org/wiki/Key:type) | [`route`](https://wiki.openstreetmap.org/wiki/Relation:route) | Identifies the relation as a route relation. |
| [`route`](https://wiki.openstreetmap.org/wiki/Key:route) | [`mtb`](https://wiki.openstreetmap.org/wiki/Tag:route%3Dmtb) / [`bicycle`](https://wiki.openstreetmap.org/wiki/Tag:route%3Dbicycle) / [`hiking`](https://wiki.openstreetmap.org/wiki/Tag:route%3Dhiking) / [`foot`](https://wiki.openstreetmap.org/wiki/Tag:route%3Dfoot) / [`ski`](https://wiki.openstreetmap.org/wiki/Tag:route%3Dski) / [`snowmobile`](https://wiki.openstreetmap.org/wiki/Tag:route%3Dsnowmobile) / etc. | The activity type. The framework doesn't filter on this (any `type=route` relation works), but it's standard OSM and helps other consumers. |

### Recommended on the relation

| Tag | Used by | What this renderer does with it |
|---|---|---|
| [`name`](https://wiki.openstreetmap.org/wiki/Key:name) | name | Route's display name, shown in the search/finder, in tap popups, and as a label on the map when labels are set to "routes." Falls back to `Route <id>` if missing. |
| [`ref`](https://wiki.openstreetmap.org/wiki/Key:ref) | short code | Short reference / number for the route. This renderer does not display it. |
| [`colour`](https://wiki.openstreetmap.org/wiki/Key:colour) | line color | A CSS-compatible color string (`#RRGGBB`, named colors like `red`, `rgb(...)`, etc.). Falls back to the per-map `default_trail_color` (typically `#808080`) when unset. The hex form is preferred; named colors render but vary slightly between consumers. |
| [`network`](https://wiki.openstreetmap.org/wiki/Key:network) | (not consumed) | Standard OSM network tag (eg: `mtb` / `lcn` / `rcn`). Not used by this renderer but useful elsewhere, so set it. |
| [`oneway`](https://wiki.openstreetmap.org/wiki/Key:oneway) | route direction | `oneway=yes` says the route is ridden in the order of its members. See [Directed routes](#directed-routes). Other values are ignored on a relation, and so is `oneway:bicycle`. |
| [`seasonal`](https://wiki.openstreetmap.org/wiki/Key:seasonal) | Winter bucket | `seasonal=winter` puts the route in the Winter bucket, as `winter_relations` does. Other values are ignored. |

### Relation members

Each route relation's members should be the **ways** that make up the trail. The
framework follows the standard OSM convention: member ways, in any order, with
no role. The renderer reconstructs trail order via shared endpoints when it
needs to (for label placement, IMBA-tier sequencing, etc.). A route tagged
`oneway=yes` is the exception: its members must be in riding order. See
[Directed routes](#directed-routes).

A single physical trail can belong to multiple routes, for example a connector
segment shared between two loops. Tag it as a member of **every** route
relation it belongs to. The renderer collapses duplicates by way ID. It tracks
the "shared routes" set on each geometry feature so taps surface the right
thing. The map draws each way once however many relations list it. Route
distance is the one exception, described next.

A relation describes the signed route, so it normally lists each way once.
An out-and-back event course is the exception: it lists the way it rides out
and back twice. The route distance counts both passes, so the route measures
as ridden. Per-trail lengths, per-rating totals,
and the tapped-section length still measure the ground once. If the route turns
around partway along a way, repeating the member cannot express that. Split the
way at the turnaround point, and repeat only the ridden part. The build's
[OSM data notes](building.md#osm-data-notes) list every repeated member, so you
can confirm each one is intended.

Do not repeat a way in a relation unless the relation documents a posted
route with out-and-back sections. A repeated member is usually a mapping
mistake, such as a way added twice by accident. The build flags every
relation that lists a way more than once, so you can check each one and
either remove the duplicate or confirm it is intended. To list all of them
across a set of generated maps, run `python tools/list_repeated_members.py`
after a build. It reads each map's OSM data notes and prints a worklist
grouped by map, with an iD link and a JOSM link for each relation.

### Super-relations (multi-loop trail systems)

A trail system organized as several named loops or sub-routes under one
umbrella is best mapped as a **super-relation**. That is a `type=route`
relation whose members are the individual sub-route relations. Each sub-route
is itself `type=route` with its own ways. This is standard OSM, the same
convention used by long-distance hiking networks, regional bike networks, etc.

A super-relation lets the curator point this framework's `relations:` config key
at a single ID and have every constituent loop come along automatically. When
the framework fetches a super-relation, it **expands one level deep**:

- The super-relation itself is dropped from the result (no umbrella "route"
  appears in the finder; it has no geometry of its own).
- Each child sub-route becomes a route the rider can highlight, search, and
  toggle individually.
- Tags on the super-relation (`name`, `colour`, etc.) are **not** inherited by
  children: each child needs its own tags. This is important: a child without a
  `name` falls back to `Route <id>`. A child without a `colour` falls back to
  the per-map `default_trail_color`.

Only one level of nesting is supported. A super-relation containing
super-relations would need to be flattened in OSM (or every leaf listed
individually in the per-map `relations:` config).

#### Example: DTE Energy Foundation Trail

The [DTE map](https://trailmaps.app/dte/) is a real-world example. The per-map
config lists a single OSM relation:

```yaml
relations: [6364861]
```

[Relation `6364861`](https://www.openstreetmap.org/relation/6364861) is the
super-relation `DTE Energy Foundation Trail`. At fetch time it expands into
seven child route relations. Each child has its own `name=`, `colour=`, member
ways, and (where appropriate) IMBA / oneway tagging on those ways:

| Child relation | Name |
|---|---|
| `12255871` | Big Kame Loop |
| `12255870` | Sugar Loop |
| `12255872` | Winn Loop |
| `12255873` | Green Lake Loop |
| `12255869` | Connectors |
| `13291234` | Winter Grooming |
| `13291235` | Emergency Access |

Each of those is a `type=route` relation in OSM, with the super-relation as its
parent. Tagging-wise the super-relation carries the umbrella identity
(`name=DTE Energy Foundation Trail`, plus the area's tagging). The children
carry the per-loop colors and names that the rider sees when they highlight a
route in the finder.

When you set up a new multi-loop trail system, follow the same shape: one
super-relation per system, each loop as its own child relation with its own
color and name. Tag ways at the way level.

## Directed routes

A route relation tagged `oneway=yes` is a directed route: it is ridden in the
order of its way members. This works on any map, and for the `course` and
`no_preride` routes of an [event relation](event-mode.md). Use the tag only
when the route itself has a set direction (eg: a race course, or a loop signed
for one direction).

An arrow means "ride this way". With nothing selected, a stretch of trail shows
arrows only where everything drawn there agrees on one direction. Selecting a
route shows its direction on its own lane. See
[Direction arrows](configuration.md#direction-arrows) for the full rules.

A directed route's arrows say how this route is ridden. They do not say that the
trail is one-way, and the tap
popup shows "One-way" only where the way itself is tagged. If the trail is
one-way for everyone, tag the way too (see
[Direction (one-way trails)](#direction-one-way-trails)). A tagged one-way trail
always shows its own arrows with nothing selected. [Event
mode](event-mode.md#direction-arrows) has two exceptions: a one-way trail that the
courses ride in reverse, and one that no featured route uses. A
[`reversible` way with no schedule](configuration.md#reversible-is-required-to-pair-with-a-schedule) is another.

To make a route directed:

1. Tag the route relation `oneway=yes`.
2. Put its way members in riding order. Each way must share an end node with the
   one before it. If the route joins or leaves a way partway along, split
   the way there.
3. If the route rides a way more than once, list the way once for each time. For
   an out-and-back, that is once going out and once coming back. The route still
   has one lane there. With the route selected, its arrowheads there alternate
   between the two directions. With nothing selected, a two-way trail shows no
   arrows there.

The direction each way was drawn in doesn't matter, because the build works out
the riding direction from how the ways connect. Member roles (eg: `forward`) are
not read. There are two cases where the order can't decide the direction:

- A closed way (a loop drawn as one way) is ridden in the order of its own
  nodes. The route must enter it at its first node. The build prints no warning
  about the direction, so check the arrows on the map. If they are wrong, split
  the loop into three ways and list them in riding order.
- A route of one open way (listed once, or out and back), or of two ways that
  form a ring, fits both directions. It is drawn in the direction of its first way, and the build prints
  a warning.

When the build warns about a tagged route, the warning starts with the route's
name and ID, then `is tagged oneway=yes`. The rest says what happened. If it ends
with `drawn without course direction`, the build draws the route as an ordinary
route. Arrows from the `oneway` tags on its ways still show. After the other two
warnings, the route is still directed.

- `but its ways do not connect in order: ...; drawn without course direction`:
  The middle part names the way where the build stopped.
  - `way 12 does not connect to way 34`: The two ways are out of order, a way
    between them is missing, or they don't share an end node. Reorder the
    members, add the missing way, or join or split the ways.
  - `way 12 is a closed way entered away from its first node; split it there`:
    Split the closed way at the node where the route enters it and at one more
    node. Then list the pieces in riding order.
  - `way 12 is not in the data`: The relation lists a way that the build doesn't
    have. If the map uses a local `.osm` file, download the relation's members in
    JOSM and save the file. Otherwise, build again with `--refresh-trails`.
  - `way 12 is not among its members`: The relation and its ways came from
    different versions of the data. Build again with `--refresh-trails`.
  - `way 12 has no length`: All of the way's nodes are at one point. Fix the way,
    or take it out of the relation.
- `but is clipped at the map edge; drawn without course direction`: The route is
  in the config's `clipped_relations`. To direct it, list it in `relations`
  instead. The route then draws in full.
- `but is drawn in difficulty mode; drawn without course direction`: The route's
  lanes are colored by rating. To direct it, put it in
  [route mode](configuration.md#color-modes).
- `but its members fit both directions; it is drawn in the direction of way 12.
  Reverse that way, or split it, to turn the course around.`: If the arrows are
  right, there is nothing to fix. If they are wrong,
  split the named way and list the pieces in riding order. You can also reverse
  the way, but that changes the meaning of any direction tag on it (eg:
  `oneway`).
- `, so its direction_schedule entry is ignored`: The config gives this route
  reverse days, but a directed route has the same riding order on every day. Take
  the entry out of `per_route`, unless a `oneway=reversible` way needs it. See
  [Direction schedules](configuration.md#direction-schedules-day-of-week--date-parity-reversal).

An event map with `event_mode.direction_arrows: true` directs only its featured
routes. See [Direction arrows](event-mode.md#direction-arrows) in the event mode
guide. A directed route also ignores the config's
[direction schedule](configuration.md#direction-schedules-day-of-week--date-parity-reversal).

## Trail-segment (way) tags

These belong on the individual ways that the route relation references rather
than on the relation itself.

### Mountain-bike difficulty

| Tag | Value | What this renderer does with it |
|---|---|---|
| [`mtb:scale:imba`](https://wiki.openstreetmap.org/wiki/Key:mtb:scale:imba) | `0` / `1` / `2` / `3` / `4` / `5` | Drives the IMBA difficulty diamond glyphs, the trail's line color (in difficulty mode), and the difficulty symbol beside the trail name in the tap popup (the tapped segment's rating). |
| `mtb:scale:itrs:technical_difficulty` | `1` / `2` / `3` / `4` / `5` | Read only when the map sets `difficulty_scale: itrs`. Drives the ITRS technical symbol, the line color in difficulty mode, and the popup's Difficulty row. |
| `mtb:scale:itrs:exposure` | `2` / `3` / `4` | Read only on ITRS maps, and only on nodes. A node says where the exposed spot is, and it drives the exposure point callout for levels 2 to 4. Level 1 and out-of-range values are dropped. On ways, this tag is not read. |
| `bicycle` + `foot` + `horse` | `bicycle=yes`, `designated`, or `permissive`; `foot=no`; and `horse` absent or anything but those three values | Read only on ITRS maps. A way with this combination gets the ITRS yellow bike-only plate behind its symbol. |
| [`mtb:type`](https://wiki.openstreetmap.org/wiki/Key:mtb:type) | semicolon list, eg: `allmountain;freeride` | If the list contains `freeride`, the way's difficulty symbol draws inside an orange oval. Other values, including `downhill`, change nothing. |

A map reads one scale, set by `difficulty_scale` in its config. On an ITRS map,
a way tagged only with `mtb:scale:imba` is unrated, and the reverse. The
ITRS tags are per-way like the IMBA tag: tags on the route relation are
ignored. The ITRS names, colors, and symbols are listed in
[Configuration](configuration.md#itrs-ratings).

The IMBA-rating scale, condensed:

| Rating | Glyph | Difficulty |
|---|---|---|
| `0` | white circle | Easiest (rolling, smooth, gentle grades) |
| `1` | green circle | Easy |
| `2` | blue square | More Difficult |
| `3` | black diamond | Very Difficult |
| `4` | double black diamond | Extremely Difficult |
| `5` | double black with orange highlight | Pro-Only / extreme features |

A way whose `mtb:type` list contains `freeride` draws its difficulty symbol
inside an orange oval, as on the NSAA freeride sign set. The renderer tests
list membership, so `allmountain;freeride` counts. It does not count
`downhill`, because the NSAA set ties the oval to freeride trails and shows
downhill trails both with and without it. The oval only wraps a rated way. A
freeride way with no `mtb:scale:imba` value shows no symbol. The popup, key,
and finder show the plain rating name beside the oval symbol. The word
"Freeride" appears only once, in the Options key strip that explains the oval.

The engine reads `mtb:type` from the trail's ways, not from its route
relation. Many networks tag `mtb:type` only on the relation (Copper Harbor
does), and those tags change nothing on the map. To get the oval, tag
`freeride` on the ways of the freeride line itself. That's also more precise:
a relation tag would mark the whole route, not the one section that is a
freeride line.

Tag the segment's actual difficulty rather than what you wish were on the map. A
segment without a rating renders as the default trail color (so it's still
visible, just unflagged).

The rider-facing **Difficulty** toggle in Options surfaces automatically
whenever at least one way in the map carries a rating for the map's scale
(`mtb:scale:imba`, or the ITRS technical tag). Maps
with no tagging for their scale anywhere don't show the toggle at all. The build pipeline
scans `trails.geojson` and skips the control when there's nothing to display.

### Direction (one-way trails)

| Tag | Value | What this renderer does with it |
|---|---|---|
| [`oneway`](https://wiki.openstreetmap.org/wiki/Key:oneway) | `yes` / `no` / `-1` / `reversible` | When `yes`, the renderer places direction arrows along the trail, shows a "One-way" line in the tap popup ("One-way (reverses by day)" when a `direction_schedule` covers the way). `-1` draws the arrows in the reverse direction. `reversible` is supported via `direction_schedule:` in the per-map config (alternating direction by day-of-week or parity). |
| [`oneway:bicycle`](https://wiki.openstreetmap.org/wiki/Key:oneway:bicycle) | `yes` / `no` / `-1` / `reversible` | Wins over `oneway` when both are present. Use this when a trail is one-way for bikes but two-way for hikers (or vice versa). This is the same standard OSM convention used everywhere. |

These tags describe the trail. For a route that has a direction of its own, on
trails that may be two-way, see [Directed routes](#directed-routes).

### Names on individual ways (optional)

| Tag | Value | What this renderer does with it |
|---|---|---|
| [`name`](https://wiki.openstreetmap.org/wiki/Key:name) | string | Way-level trail name ("Pipe Dreams," "Old Camp Ridge"). Surfaced in the search/finder under "Trails" and in tap popups. |

A trail system where each named singletrack is a separate way (or set of
contiguous ways) with a `name=` tag gives the richest experience. Riders can
search for individual trails by name. If only the parent route has a name and
the member ways are unnamed, the search still works at route granularity.

### Highway type, surface, and access

The renderer doesn't gate on these. They're standard OSM tags worth setting
correctly so the data is useful elsewhere:

- [`highway=path`](https://wiki.openstreetmap.org/wiki/Tag:highway%3Dpath)
  is the typical value for singletrack;
  [`highway=track`](https://wiki.openstreetmap.org/wiki/Tag:highway%3Dtrack)
  for fire-road / two-track surfaces.
- [`bicycle=designated`](https://wiki.openstreetmap.org/wiki/Tag:bicycle%3Ddesignated)
  / [`foot=designated`](https://wiki.openstreetmap.org/wiki/Tag:foot%3Ddesignated)
  / etc. as appropriate (see also [`Key:bicycle`](https://wiki.openstreetmap.org/wiki/Key:bicycle)
  and [`Key:foot`](https://wiki.openstreetmap.org/wiki/Key:foot)).
- [`surface`](https://wiki.openstreetmap.org/wiki/Key:surface) = `ground` /
  `dirt` / `gravel` / `compacted` / etc.
- [`access`](https://wiki.openstreetmap.org/wiki/Key:access) = `permissive` /
  `private` / `customers` etc. when there's permission tagging to convey.

## POIs (points of interest)

The framework fetches a small set of POI categories via an Overpass query over
the map's bounding box. That is the config's `bbox` when set, and the box around the routes otherwise. The query is independent of the
relations' member lists. They render as markers on the map when the
corresponding `show_*` config gate is on.

| OSM tagging | Category | What this renderer does with it |
|---|---|---|
| [`tourism=information`](https://wiki.openstreetmap.org/wiki/Tag:tourism%3Dinformation) + [`information=guidepost`](https://wiki.openstreetmap.org/wiki/Tag:information%3Dguidepost) | trail markers / guideposts | Renders as small numbered markers along trails. The marker shows the [`ref`](https://wiki.openstreetmap.org/wiki/Key:ref) value. If there is no `ref`, it shows the [`name`](https://wiki.openstreetmap.org/wiki/Key:name). A marker has no popup. If the map sets `marker_shape: circle` or `marker_shape: diamond`, only the first two characters of `ref` are shown. A guidepost with neither `ref` nor `name` renders as an empty chip, since OSM holds no value to show. |
| [`highway=emergency_access_point`](https://wiki.openstreetmap.org/wiki/Tag:highway%3Demergency_access_point) | emergency access points | Merged into the trail markers layer and drawn exactly like guideposts: `ref`, or else `name`, on the marker. Used for "the point you're closest to if you need rescue." The tag stands alone; no guidepost tags are needed. |
| [`tourism=attraction`](https://wiki.openstreetmap.org/wiki/Tag:tourism%3Dattraction) | features | Scenic viewpoints, named rocks, monuments, etc. Shown as a dot with the [`name`](https://wiki.openstreetmap.org/wiki/Key:name) beside it. Only the name is used; a feature has no popup. |
| [`amenity=toilets`](https://wiki.openstreetmap.org/wiki/Tag:amenity%3Dtoilets) | toilets | Renders the toilet marker. A toilet tagged [`access=private`](https://wiki.openstreetmap.org/wiki/Tag:access%3Dprivate) or [`access=no`](https://wiki.openstreetmap.org/wiki/Tag:access%3Dno) is left off the map. |
| [`amenity=drinking_water`](https://wiki.openstreetmap.org/wiki/Tag:amenity%3Ddrinking_water) | drinking water | Renders the water marker. A water source tagged [`access=private`](https://wiki.openstreetmap.org/wiki/Tag:access%3Dprivate) or [`access=no`](https://wiki.openstreetmap.org/wiki/Tag:access%3Dno) is left off the map. |
| [`amenity=bicycle_repair_station`](https://wiki.openstreetmap.org/wiki/Tag:amenity%3Dbicycle_repair_station) | bicycle repair stations | Renders the repair-station marker (a tools glyph on a black chip). `name` shows in search when present. A repair station tagged [`access=private`](https://wiki.openstreetmap.org/wiki/Tag:access%3Dprivate) or [`access=no`](https://wiki.openstreetmap.org/wiki/Tag:access%3Dno) is left off the map. |

Parking and trailheads aren't fetched from OSM by default. The framework
expects them to be supplied per-map in the YAML (`trailheads:` / `parking:`
blocks). Curators usually have specific points they want to surface. If
they exist as
[`amenity=parking`](https://wiki.openstreetmap.org/wiki/Tag:amenity%3Dparking)
in OSM, you can still reference them by their lat/lon in the YAML.

## Example: a minimal MTB route

Way `123` (a singletrack):
```
highway=path
bicycle=designated
mtb:scale:imba=2
oneway:bicycle=yes
surface=ground
name=Old Camp Ridge
```

Relation `456` (the named route this way belongs to):
```
type=route
route=mtb
name=NTN Marquette South Trails
ref=NTN-S
colour=#0074D9
network=mtb
```

The relation lists way 123 (and any others) as members with empty roles. The
framework picks the relation up via Overpass, walks its member ways, applies the
IMBA / oneway tagging to each segment, and renders.

## Where to learn more about OSM tagging

- [OSM Wiki: Mountain biking](https://wiki.openstreetmap.org/wiki/Mountain_biking)
- [OSM Wiki: Tag:mtb:scale:imba=*](https://wiki.openstreetmap.org/wiki/Key:mtb:scale:imba)
- [OSM Wiki: Relation:route](https://wiki.openstreetmap.org/wiki/Relation:route)
- [OSM Wiki: Key:oneway](https://wiki.openstreetmap.org/wiki/Key:oneway)
- [OSM Wiki: Tagging for the renderer](https://wiki.openstreetmap.org/wiki/Tagging_for_the_renderer)
