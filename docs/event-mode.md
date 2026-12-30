# Event mode

Event mode is a presentation mode that flips the map's information hierarchy.
One or more "featured" routes display prominently in their declared colors.
Every other route on the map renders as muted background context, typically a
gray dotted line. A trail that is in no route draws as a plain basemap path.
POIs (parking, trailheads, water, toilets, features, trail markers) all render
normally so riders can still find facilities.

An event can be described in two ways. An [event relation](#the-event-relation)
in the map's `.osm` file holds the courses, points, zones, and lines.
**The event relation is this generator's own tagging for a local file. It is not
OpenStreetMap tagging, and it must never be uploaded to OpenStreetMap.**
The [`featured`, `routes`, and `pois`](#quick-start-without-an-event-relation)
keys in the YAML are the lighter alternative, for a map with no `.osm` file.

Use event mode for:

- Race courses (single class or multi-class).
- Group rides crossing one or more parks.
- Demo loops, training rides, or any event-specific publication where one route
  is the focus.

Event mode is mostly visual. On its own it doesn't change data fetching, POI
rendering, or search. An event relation adds routes, points, zones, and lines
to the map. At build time, the featured route(s) and background
style are translated into per-route style overrides. At runtime, an event map
differs from a normal map in four places. It changes
[labels](#labels-in-event-mode),
[routes panel](#routes-panel-in-event-mode) rows, and
[direction arrows](#direction-arrows), and it draws no difficulty symbols.

## Contents

- [The event relation](#the-event-relation)
- [Making the file in JOSM](#making-the-file-in-josm)
- [Pointing the config at it](#pointing-the-config-at-it)
- [Points and kinds](#points-and-kinds)
- [Zones and lines](#zones-and-lines)
- [Groups](#groups)
- [Trails the event doesn't use](#trails-the-event-doesnt-use)
- [The park's own markers](#the-parks-own-markers)
- [Schema](#schema)
- [How featuring works](#how-featuring-works)
- [Background style application](#background-style-application)
- [Direction arrows](#direction-arrows)
- [Event POIs](#event-pois)
- [GPX downloads](#gpx-downloads)
- [Quick start without an event relation](#quick-start-without-an-event-relation)
- [Worked examples](#worked-examples)
- [Branding](#branding)
- [Welcome modal](#welcome-modal)
- [Labels in event mode](#labels-in-event-mode)
- [Routes panel in event mode](#routes-panel-in-event-mode)
- [What event mode leaves unchanged](#what-event-mode-leaves-unchanged)
- [Build checks](#build-checks)
- [Cross-references](#cross-references)

## The event relation

The event relation is a relation with `type=event` in the map's `osm_file`. Its
members' roles say what the event is made of.

> **Warning: this is not OpenStreetMap tagging, and it must never be uploaded.**
> The `type=event` relation, its roles, and the tags on its members (`kind=`,
> `group=`, `directions=`, and the rest) are made up for this map generator. They
> are not part of the OpenStreetMap tagging schema, and the
> [OSM Wiki](https://wiki.openstreetmap.org/) does not document them. No other
> OSM software reads them. An event is also temporary, private data that does not
> belong on the public map.
>
> So an event file is for local use only, as the input to a build:
>
> - Never upload it to the public OpenStreetMap servers, in whole or in part.
> - Mark the file against upload. The easy way is JOSM's **Discourage upload**
>   layer option, which writes `upload='false'` on the root `<osm>` element.
>   JOSM then asks before it uploads the file. The stricter way is to edit that
>   to `upload='never'` by hand: JOSM then refuses to upload the file at all.
>   The build warns when the file has neither.
> - If you find something to fix in the real trail data, make that edit in a
>   separate, ordinary OSM session, not from the event file.

The roles are:

- `course`: a route relation. It is featured, as an ID in `event_mode.featured`
  is. Its color comes from its own `colour=` tag, which follows the same rule as
  a zone's or line's [`colour=`](#zones-and-lines).
- `no_preride`: a route relation for a segment ridden on race day only. It is
  featured like a course. Where a course rides the same way, the course gets a
  yellow and black tape border. Elsewhere the segment draws as a strip of
  the same tape.
- `point`: a node. It reads `name`, `kind`, `colour`, `description`,
  `directions=yes`, and `group`.
- `zone`: a closed way, drawn as a filled area. It reads `name`, `colour`,
  `description`, and `group`.
- `line`: a way, drawn as a plain event line (eg: a start lane or a chute). It
  reads `name`, `colour`, and `group`.

An example, with the members' tags beside them:

```text
relation  type=event  name=Example Race  ref=example-race
  role=course      relation    name=Long Course          colour=#7A1F5C  oneway=yes
  role=course      relation    name=Short Course         colour=#F08A1C  oneway=yes
  role=no_preride  relation    name=Race Day Only
  role=line        way         name=Start / Finish Line
  role=zone        closed way  name=Team Tents           colour=#2E6FD9  group=infield
  role=zone        closed way  name=Spectator Parking
  role=point       node        name=M1                   kind=post       group=course
  role=point       node        name=First Aid            kind=medical    group=infield
  role=point       node        name=Start / Finish       kind=start
```

That is part of the event in [`configs/example/`](../configs/example/), which is
there to open in JOSM or copy from. `example-event.osm` holds the whole event at
an invented venue, and `example-event.yaml` points at it. Build it like any
other map:

```bash
python scripts/build.py configs/example/example-event.yaml
python scripts/serve.py build/example-event
```

What a `no_preride` stretch looks like depends on whether a course rides it:

- Where a course rides it, the course keeps its color, and diagonal yellow and
  black tape runs along both outer sides. The `no_preride` route has no line or
  name of its own there.
- Where no course rides it, the `no_preride` route's own line is a strip of the
  same diagonal tape.

Tapping a taped stretch of a course shows "Race day only" in the popup. If only
part of the highlighted trail is race day only, the popup says "Race day only in
part". Tapping the `no_preride` route's own line lists the route by its name, as
any route is listed, with no "Race day only" row above it.
Selecting the `no_preride` route highlights both kinds.

The tape follows the ways that both relations list. A course from
`event_mode.routes` has a line of its own and no OSM ways, so it gets no tape,
and the `no_preride` route's own line draws beside it.

The striped line keeps direction arrows and trail labels, and the route's row in
the [routes panel](#routes-panel-in-event-mode) shows the stripes. To change the
colors, set `event_mode.no_preride_style.colors`. The default is
`[black, "#FFD400"]`. It sets the line and the tape together. If you give one
color, both are solid. The width and the stripes are fixed.

To draw the line as a dash instead, set `pattern` or `cap` in
`no_preride_style`. The one you leave out keeps its default, which is
`pattern: [2, 1]` or `cap: butt`. A `dashed_relations` entry for the same route
wins over `no_preride_style`, so the line draws as that dash with no diagonal
stripes. Neither dash changes the tape. The stripes and
the `no_preride_style` dash bring their own colors, so neither uses a `colour=`
tag on the `no_preride` route.

If a course is tagged `oneway=yes`, it is ridden in the order of its members, and
selecting the course shows that direction with arrows on its lane. The same tag
works on a `no_preride` route. Don't use it on a `no_preride` route that covers a
one-way trail ridden in reverse: the course carries the direction there, and a
`no_preride` route made of a single way would be read in the direction that way
was drawn, which disagrees with the course.

See [Directed routes](osm-mapping.md#directed-routes) for member ordering and
warnings, and [Direction arrows](#direction-arrows) for how course and way arrows
combine. The roles of a course's own members (eg: `forward`) are not read, and
`event_mode.direction_arrows` does not add arrows to a course. In the example,
both courses are directed, and the Long Course rides Short Cut down and back.

The routes panel lists the `course` and `no_preride` routes by name, whatever
their order in the relation.

## Making the file in JOSM

> **Never upload this file to OpenStreetMap.** Event relation tags are local and
> specific to this generator, not part of the OpenStreetMap schema or Wiki. See
> the [full warning](#the-event-relation) before you start.

The quickest way in is to open `example-event.osm` in JOSM and look at its
`type=event` relation.

A tagging preset, a map paint style, and validator rules for JOSM are in
[`tools/josm/`](../tools/josm/README.md). The preset, the style, and their
icons are also in one ready-made file,
[`trailmaps-event-josm.zip`](../tools/josm/trailmaps-event-josm.zip). The
preset fills in the tags and offers the roles. The paint style draws the event's members as the built map
does by default, and marks a member under a wrong role. The validator rules
list what the build would warn about, drop, or stop on. None of them is needed
to make a file, but they save typing and catch mistakes before a build.

To make a file of your own:

1. Start from an `.osm` file of the venue. Download the whole park area in
   JOSM, not only the trails: the build reads the park's parking, toilets, and
   trail markers from this file too. Save the file beside the map's YAML. See
   [Local .osm file support](building.md#local-osm-file-support).
2. Mark the file against upload. The easy way: right-click the layer in JOSM's
   Layers panel, choose **Discourage upload**, and save. (JOSM shows that
   option when Expert mode is on, under View.) JOSM writes `upload='false'` on
   the `<osm>` line at the top of the file, and asks before it uploads the
   layer. The stricter way: open the file in a text editor and make that
   `upload='never'`, as the example has it. JOSM then refuses to upload the
   file at all. The build warns when the file has neither, so you'll know if
   the mark gets lost.
3. Make a route relation for each course, tagged `type=route`, `route=mtb`,
   `name=`, and `colour=`. Add the course's ways in riding order (JOSM's relation
   editor then shows whether the course is unbroken), and add a way once for
   each time the course rides it (the course's distance counts each pass). You
   can also draw a way that isn't in OpenStreetMap (eg: a connector across a
   field), and it stays in this file. If the course has a set direction, add
   `oneway=yes` to the relation.
4. If part of a course is ridden on race day only, put those ways in a route
   relation of their own. If you leave them out of the course relation, the tape
   fills the gap in the course line (the example does this). That stretch is
   then not counted in the course's distance, and it stays dim when the course
   is highlighted. If you keep them in the course relation too, the course's
   distance and highlight cover them, and the course gets the yellow and black
   tape there. If the course is tagged `oneway=yes` and the
   race-day-only part is in the middle, keep those ways in the course relation.
   A gap there means the course's ways don't connect in order, so the course
   draws without its direction. If the course rides a one-way trail in reverse,
   keep that way in the course relation and add it to the race-day-only relation
   too. With nothing selected, the map then shows the race direction there, and
   the tape warns riders not to pre-ride it. The example does this with Orchard
   Flow.
5. Draw each point as a new node, each zone as a new closed way, and each line
   as a new way. Don't reuse one of the park's own nodes or ways: an event
   member is left out of the basemap paths and the park's ordinary markers.
   Points, zones, and lines need no tags besides the ones listed for their
   role.
6. Make the event relation, tagged `type=event`, `name=`, and `ref=`. Add each
   course, `no_preride` route, point, zone, and line as a member with its role.
   The `ref` is what `event_mode.relation` matches when the file holds more
   than one event. The build's messages call the event by its `ref`, or by its
   `name` if it has no `ref`.

## Pointing the config at it

```yaml
name: Example Race
slug: example-race
osm_file: venue.osm

event_mode:
  relation: auto                   # or the relation's ref= tag, eg: example-race
  # no_preride_style:              # recolor the no_preride line and tape
  #   colors: [black, orange]
```

`relation: auto` picks the file's one `type=event` relation. If the file holds
more than one, set `relation` to the `ref=` tag of the one you want. If the
`ref` is all digits, quote it (`relation: "2027"`). `event_mode.relation` needs
`osm_file`.

The YAML never names the relation by ID. JOSM renumbers negative IDs on every
save, so an ID would break each time the file is edited.

The `course` and `no_preride` routes don't need to be listed in `relations` or
`event_mode.featured`. `relations` is normally omitted.
`event_mode.routes`, `event_mode.featured`, and `event_mode.pois` still work
alongside the relation.

The automatic map bounds cover the courses and every point, zone, and line.

## Points and kinds

A point's `kind` picks how it draws. The `post` kind draws as a bordered label holding
the point's name, with its left edge on the point. Every other kind draws as an
icon chip with the name under it, and each kind has its own glyph.

A point's color comes from the first of these that is set:

1. The point's `colour=` tag.
2. `event_mode.poi_color`.
3. The built-in deep red.

The color fills the chip, or borders a `post` label. The label's text and
background don't change. The same color is a strip on the left edge of the
point's popup. If a point's `colour=` is pale, its glyph is dark
instead of white. A point's `colour=` also shows in its Search result. A Search
row that groups same-named points with different colors shows the event color. A
point's `colour=` follows the same rule as a zone's or line's
[`colour=`](#zones-and-lines). Points listed in `event_mode.pois` have no color
of their own.

Each of the sixteen kinds has a default [group](#groups), `infield` or `course`.
A point is in its kind's group unless its own `group` says otherwise. The group
doesn't change how a point draws.

In the table below, the name is what Search knows the kind by. The icon is the
kind's glyph, from [Material Design Icons](https://pictogrammers.com/library/mdi/):

| Kind | Default group | Draws as | Name | Icon |
|---|---|---|---|---|
| `start` | `course` | icon chip | "Start" | `flag-variant` |
| `finish` | `course` | icon chip | "Finish" | `flag-checkered` |
| `aid` | `course` | icon chip | "Aid Station" | `food-apple` |
| `water` | `course` | icon chip | "Water" | `water` |
| `toilet` | `infield` | icon chip | "Toilets" | `human-male-female` |
| `medical` | `infield` | icon chip | "Medical" | `plus-thick` |
| `parking` | `infield` | icon chip | "Parking" | `parking` |
| `post` | `course` | name label | "Post" | `map-marker` |
| `token` | `course` | icon chip | "Token" | `ticket` |
| `food` | `infield` | icon chip | "Food" | `food` |
| `info` | `infield` | icon chip | "Info" | `information-outline` |
| `awards` | `infield` | icon chip | "Awards" | `medal` |
| `lap` | `course` | icon chip | "Lap" | `repeat-variant` |
| `neutral_support` | `course` | icon chip | "Neutral Support" | `tools` |
| `split` | `course` | icon chip | "Course Split" | `call-split` |
| `merge` | `course` | icon chip | "Course Merge" | `call-merge` |

A point with an unknown kind, or no kind, gets `flag`. `split` and `merge` are
drawn 1.25 times the icon's own size, as their thin lines were hard to see.
`water` and `toilet` share their glyphs with the map's drinking water and toilet
markers. A `post` has no chip on the map, and its Search row shows its label.
Its glyph is what JOSM draws for it.

`lap` marks where a course splits between another lap and the finish.
`awards` marks where the awards podium sits.

`post` is a named spot where event staff are stationed (eg: a marshal at a road
crossing). It doesn't need anything standing at it. There is no config key for adding or
restyling a kind. A point with no name goes by its kind's name.

Points from the relation behave as [event POIs](#event-pois) do. A point with a
`description` or `directions=yes` has a popup with its name and the
`description`. A point with neither has none. `directions=yes` adds the
"Get Directions" link. Points show however far they are from a trail.

Search finds a point by its name, its kind's name, or its group's name. So "aid"
finds every aid station, "infield" finds every point in the infield, and
"course" or "on course" finds every point out on the course.

A point's Search result states its kind beside its name (eg: "aid station"), as
a toilet or a water point does on any map. A point with no known kind states
"place" if it has a `group`, and "event marker" if it has none. Points with the
same name and the same kind share one result, with a count. "Infield" and "On
Course" results can also stand for a whole group. Picking one highlights all of
its points. An "Event Markers" result does the same for the points in neither
group.

## Zones and lines

A zone is a closed way. It draws as a translucent fill with a solid outline, in
its `colour=` tag. A zone with no `colour` is neutral gray. Zones draw under the
trails and points.

A zone's name is its label. The label is hidden until the zone is wide enough on
screen to hold it. The map's maximum zoom is 18, so a very small zone never shows
its label. Tapping a zone that has a `description` shows its name and the
`description`. A zone with no `description` has no popup, as a point has none.

A line draws above the zones and below the trails, in its `colour=` tag. A line
with no `colour` draws in a theme color: dark in light mode, and light in dark
mode. A line never joins the parallel lanes and has no label on the map.
Tapping a line shows its name and `description`.

A course's, zone's, line's, or point's `colour` is a CSS color name or an opaque hex color.
If it is anything else, the build drops it, draws the default color, and warns:
`zone <member>: colour=<value> is not a CSS color name or an opaque hex color, ignored`.

Zones and lines are not in Search.

Draw each point as its own node, and each zone and line as its own way. The
members of every `type=event` relation in the file are left out of the basemap
paths and the POI scan. So a park way reused as a zone or line loses its basemap
path, and a park node reused as a point (eg: the park's `amenity=toilets`) loses
its ordinary marker. The same happens to a way or node left in the relation
under a mistyped role.

## Groups

An event has two groups, and a rider can turn each one on and off:

| `group` | Shown as | Holds |
|---|---|---|
| `infield` | "Infield" | Things around the start, finish, and parking (eg: registration or team tents) |
| `course` | "On Course" | Things out on the course (eg: aid stations and marshal posts) |

`group=` takes only those two values, in lowercase. In the `.osm` file, any other
value is ignored with a build warning. In `event_mode.pois`, any other value is
a validation error.

A member's group comes from the first of these that applies:

1. Its own `group`.
2. For a point, its kind's default group (see [Points and kinds](#points-and-kinds)).
3. For a zone or line, `infield`.

A point with no known kind and no `group` is in neither group. It is always
shown.

Each group gets one row in Options, at the top of Places: "Infield", then "On
Course". A row appears only if the map has a point, zone, or line in that group.
Each row's swatch is the group's own glyph in the event color: `account-group` for
Infield and `ray-vertex` for On Course. The group's row in Search wears the same
swatch.

Turning a group off hides its points, zones, and lines. Both groups are on at a
first visit. The rider's own choices are saved per map. Groups don't go in
`default_visible` or `forced_visible`, which take the built-in layers.

If a point is in a group that is off, Search still finds it. Picking it shows its
group until the selection clears.

## Trails the event doesn't use

To draw unused trails as plain background lines, leave the venue's trail network
out of `relations`. The event relation is then the map's only route source. Trails
that no course uses draw as basemap paths. They have no route color, no key row,
and no entry in Search's Routes section.

If you want a named, searchable background network, list it in `relations`. Those
routes get the [background style](#background-style-application).

## The park's own markers

The park's posted markers (mile markers and numbered intersection posts) are
ordinary trail markers in the `.osm` file. They need no event role. They are not
event points, so they take no `kind` or `group`, and they keep their own row in
Options.

A marker farther than `poi_proximity_m` (default 50 m) from a visible trail is
hidden. If the event's routes are the map's only routes, the markers along the
course show and the ones on unused trails don't.

## Schema

```yaml
event_mode:
  relation: auto                   # optional; "auto" or a type=event
                                   # relation's ref= in osm_file
  no_preride_style:                # optional; line and tape style
    colors: [black, "#FFD400"]     # two colors = stripes, one = solid
    # pattern: [2, 1]              # draws the line as a dash instead
    # cap: butt                    # likewise

  routes:                          # optional, list
    - id: <string>                 # required if entry present
      name: <string>               # required
      color: <css color>           # required
      geometry: <path>             # required; relative to this YAML
      # dashed: false              # optional; defaults to false
      # oneway: "yes"              # optional; "yes" or "-1" draws arrows
      # trail_name_field: ""       # optional; per-feature trail name property
      # summer: true               # optional bucket flags (default: summer-only)
      # winter: false
      # emergency: false

  featured: [<id>, ...]            # optional, list of references
                                   # string id  -> matches a top-level
                                   #               custom_routes entry
                                   # int id     -> matches an OSM relation
                                   #               id present in this map

  background_style:                # optional, default: dotted gray
    color: gray                    # CSS color or hex
    pattern: [0, 2]                # dash pattern (line-width multiples)
    cap: round                     # "round" (default), "square", or "butt"

  direction_arrows: false          # optional; when true, inline event
                                   # routes get a direction; rider can't
                                   # disable arrows.

  pois:                            # optional list of event POIs; always
                                   # on, unless in a group by its
                                   # kind or its group
    - name: <string>               # required; shown on the map
      coordinates: [<lon>, <lat>]  # required
      # description: <string>      # optional; shown below name in popup
      # directions: <bool>         # optional; "Get Directions" link in
                                   # the popup (default false)
      # kind: <kind>               # optional; see Points and kinds
      # group: <group>             # optional; infield or course

  poi_color: <css color>           # optional; color of event POIs and
                                   # points (default: deep red #D32F2F).
                                   # A point's own colour= wins.

  gpx:                             # optional; downloadable GPX files
    routes:                        # required, non-empty list
      - name: <string>             # required; label in the download sheet
        file: <path>               # required; .gpx relative to this YAML
```

**Required**: set at least one of `relation`, `routes`, or `featured`. See
[Pointing the config at it](#pointing-the-config-at-it) for `relation` and
`no_preride_style`.

**`routes`**: inline-defined featured routes. Each entry is the same shape as a
top-level [`custom_routes`](configuration.md#custom-routes-full-guide) entry.
Entries are featured by definition; their declared `color` is what displays on
the map. The routes flow through the same `custom_routes` pipeline downstream.
They appear in Search's Routes section, can be highlighted via
tap, and respect the bucket model.

**`featured`**: references to existing routes. Each entry resolves in one of
two ways. A string ID matches a top-level
[`custom_routes`](configuration.md#custom-routes-full-guide) entry. An
integer OSM relation ID must appear literally in `relations`, `clipped_relations`,
`winter_relations`, `summer_relations`, or `emergency_access_relations`. A child
of a listed super-relation does not count: list the child's own ID too. Use
this when:

- The route you want to feature already exists at top-level `custom_routes`.
- You're featuring a route that's already in OSM (no inline definition needed;
  point at the relation ID).
- You want to feature an entire OSM super-relation: list its parent ID and every
  child route fans out as featured.

**`background_style`**: visual treatment applied to every non-featured route.
Default if omitted:

```yaml
background_style:
  color: gray
  pattern: [0, 2]    # dots
  cap: round
```

Pattern values are in line-width multiples (same convention as
`dashed_relations`). `[0, 2]` is dots; `[2, 2]` short dashes; `[4, 2]` long
dashes. Cap controls dash end-shape.

**Featured rendering**: line widths and parallel-lane spacing are identical to
a regular map. Featured routes read as foreground through the muted
backgrounds and the labels. Their solid colors stand out against the dotted,
soft background trails.

**ID uniqueness**: an `event_mode.routes[].id` must be distinct from every
top-level `custom_routes[].id` and every OSM relation ID anywhere in the
config. The validator enforces this and points at the collision.

## How featuring works

The framework computes a featured set at build time:

1. Every `course` and `no_preride` member of `event_mode.relation` joins the set.
2. Every `event_mode.routes[].id` joins the set (inline routes are featured by
   definition).
3. Every entry in `event_mode.featured` joins the set:
   - String references add their literal ID.
   - Int references add the literal ID. If the int is a super-relation in this
     map, they fan out to every child route ID instead.

For each route that flows through the build:

- If its ID is in the featured set: **render with declared color and dash
  style**. OSM-sourced featured routes use their OSM `colour=` tag (or
  `relation_colors` override). Inline featured routes use the `color` declared
  on the entry.
- Otherwise: **apply background_style**. The route's metadata is rewritten so
  the runtime renders it muted.

A featured OSM super-relation expands to its children: each child gets its
normal color. The parent itself is dropped. Super-relations have no ways of
their own; the children carry the visual.

## Background style application

The background style is applied to every non-featured route on the map,
regardless of source:

- OSM-sourced routes (from `relations:`).
- Clipped routes (from `clipped_relations:`).
- Bucket-flagged routes (winter / summer / emergency).
- Top-level `custom_routes` not listed in `event_mode.featured`.

A curator may want to keep one specific route visible at full prominence even
though it's not the event route. Examples: an emergency-access loop kept
distinct for safety marshals, or a demo loop next to the race course. There
are two options:

- Add the route's ID to `event_mode.featured` (treat it as a second featured
  route, render in its own color).
- Add an explicit `relation_colors` and `dashed_relations` entry for the route.
  **Curator's explicit overrides win**, one property at a time:
  `relation_colors` keeps the route's color, and `dashed_relations` keeps its
  dash. Set both to keep the background style off the route altogether.

## Direction arrows

Featured OSM relations keep their normal OSM-tag-driven arrow behavior. That
covers the IDs in `event_mode.featured` and an event relation's `course` and
`no_preride` routes. Arrows render on ways tagged `oneway=yes` /
`oneway=-1` / `oneway=reversible` per the standard rules, and `oneway:bicycle`
wins over `oneway` where a way has both. A featured relation that is itself tagged
`oneway=yes` is also directed, along the order it is ridden (see
[Directed routes](osm-mapping.md#directed-routes)).

An arrow means "ride this way", and all arrows look the same. With nothing
selected, only featured routes count. A stretch shows arrows only where they
agree on one direction. A tagged one-way way keeps its own arrows
([one exception](configuration.md#reversible-is-required-to-pair-with-a-schedule)),
unless a directed featured route rides it in reverse. If all the directed featured
routes on it ride it in one and the same direction, its arrows show that direction.
If they disagree, or one of them rides it both ways, it keeps its own arrows. The
tap popup says "One-way" either way. Selecting a route shows its direction on its
own lane. On a directed route's out-and-back stretch, the arrows alternate both
ways. A selected route with no direction of its own (eg: a `no_preride` route)
shows arrows only on its one-way trails and its taped stretches. They point the
same way as with nothing selected, so they show the race direction where the
courses ride the trail in reverse.

A `no_preride` route has no line on a taped stretch, so it has no say in the
arrows there. They follow the courses, also while the `no_preride` route is
selected.

To strip arrows from background routes, hide the rider's arrow toggle, or give
direction to inline GeoJSON routes, set `event_mode.direction_arrows: true`:

```yaml
event_mode:
  routes:
    - id: race-2026
      name: "2026 Race"
      color: "#C44035"
      geometry: race-2026.geojson
  direction_arrows: true
```

Effect:

- Any inline `event_mode.routes[i]` with no `oneway` of its own gets
  `oneway: "yes"`. This makes it a
  [directed route](osm-mapping.md#directed-routes), ridden in its digitized
  direction.
- Unless the config sets `forced_visible`, `direction_arrows` is forced on by
  default. That hides the rider's arrow-toggle row, so riders can't disable
  event-route arrows. If `forced_visible` is set without `direction_arrows`,
  the flag adds it.
- **Arrows render only on the event route.** An OSM-tagged oneway way that
  no featured route uses has its `oneway` property stripped at build time. The
  arrow renderer then skips it. Without this, an event map sitting on top
  of a trail system with OSM oneway flow trails would clutter with arrows on
  every flow segment. Those arrows would drown out the event-route arrows that
  actually matter. The build log prints a line such as
  ``Event mode: stripped `oneway` from 32 non-featured feature(s) ...`` so you
  can see the change.
- **A route relation tagged `oneway=yes` is directed only if it is featured.** The
  other tagged relations draw as ordinary background routes, without arrows of
  their own. The build log says how many.

`direction_arrows: true` doesn't add arrows to a relation or a way without the
`oneway` tags described above. If every featured route is an OSM relation, it
still does its other two jobs: it strips the arrows from the background routes,
and it keeps the rider from turning arrows off.

The arrows on an inline route follow the order of coordinates in your GeoJSON LineString. If the
arrows point the wrong way, reverse the coord array. A tool like geojson.io's
"reverse direction" action works too.

For per-route control (eg: one inline route is one-way, another is two-way),
set `oneway` on each one-way entry and leave `direction_arrows` out.
`direction_arrows: true` gives a direction to every inline route that has no
`oneway` of its own. Without it, one-way trails in the background network keep
their arrows. If `forced_visible` is set without `direction_arrows` (eg:
`forced_visible: []`), the rider can also turn arrows off.

```yaml
event_mode:
  routes:
    - id: race-class-a
      name: "Class A"
      color: "#FF0000"
      geometry: class-a.geojson
      oneway: "yes"             # arrows along digitized direction
    - id: open-loop
      name: "Open Loop"
      color: "#FF8800"
      geometry: open-loop.geojson
      # no oneway, no arrows on this one
```

## Event POIs

Event POIs mark race-day fixtures such as start / finish, aid stations, support
areas, and registration. On a map with an
[event relation](#the-event-relation), add them as `point` members. Without one
(or alongside one), define them inline in `event_mode.pois`. A POI with
no `kind` and no `group` is always visible (no rider toggle). With no `kind`, it
renders as a red chip with the flag glyph.

```yaml
event_mode:
  routes: [...]
  pois:
    - name: "Start / Finish"
      coordinates: [-83.123, 42.456]
    - name: "Aid Station 1"
      coordinates: [-83.124, 42.457]
      description: "Water + bananas. Mechanic on site."
    - name: "Support Vehicle"
      coordinates: [-83.125, 42.458]
      description: "First aid + sag wagon."
    - name: "Event Parking"
      coordinates: [-83.121, 42.455]
      directions: true              # riders drive here
  poi_color: "#D32F2F"            # optional; defaults to this red
```

Each entry needs:

- **`name`** (required): shown on the map and as the popup title, and used by
  Search. A POI has a popup only if it has a `description` or `directions`.
- **`coordinates`** (required): `[longitude, latitude]`.
- **`description`** (optional): one-line context shown below the name in the
  popup. Shown as plain text. HTML is escaped, so markup appears literally.
- **`directions`** (optional, default `false`): when `true`, the popup gains
  the same "Get Directions" link that parking and trailhead popups have. The
  link opens Apple Maps in Safari and Google Maps elsewhere, with the POI as
  the destination. Leave it off for places a rider reaches on the course, such
  as the start, the finish and the aid stations. Those need no directions link.
  Turn it on for a place riders drive to, such as event parking.
- **`kind`** (optional): one of the [built-in kinds](#points-and-kinds).
- **`group`** (optional): `infield` or `course`, the [group](#groups) the POI is
  in. If it is not set, the `kind` decides.

Event POIs differ from regular POIs in four ways:

1. **Always visible, unless grouped.** A POI with no `kind` and no `group`
   has no Options row. Any other POI shows and hides with its [group](#groups).
2. **No proximity gate.** Trail markers and features hide past `poi_proximity_m`
   from visible trails. Toilets, water, and bike repair stations hide past
   500 m. Event POIs ignore both limits, so a finish-line tent 200 m off-trail
   still renders.
3. **Distinct color and glyph.** Event POIs draw in `event_mode.poi_color`
   (default `#D32F2F`) or a relation point's `colour=`, with the kind's glyph or
   the flag glyph (see [Points and kinds](#points-and-kinds)).
4. **Always-visible name label.** Each chip shows its `name` below it, and a
   `post` draws as a bordered label with no chip.

Event POIs are in Search alongside other places, so a rider
can type "start" or "aid" to find them.

## GPX downloads

Offer riders the event's official course file(s) for their bike computer,
straight from the map:

```yaml
event_mode:
  routes: [...]
  gpx:
    routes:
      - name: "Long Course"
        file: long_course_2026_prepared.gpx
      - name: "Short Course"
        file: short_course_2026_prepared.gpx
```

Each entry needs:

- **`name`** (required): the label shown in the download sheet. Display only;
  it does not affect the downloaded file.
- **`file`** (required): a curator-supplied `.gpx` file, relative to this YAML
  (same convention as `geometry:`). Copied into the build **verbatim, filename
  preserved**. A rider who downloads it from the map gets a file identical,
  name included, to one distributed by the event's official source. Entries
  must not share a filename (the validator rejects duplicates).

What the rider sees: a download FAB (down-arrow glyph) in the top-right stack
below Options, present only when `gpx:` is configured. Tapping it opens a
compact bottom sheet with one row per entry. The sheet always opens, even with
a single file. An exploratory tap shows a dismissible sheet naming the route
rather than instantly dropping a file into the rider's Downloads. The sheet
stays open across row taps, so grabbing several routes is just several taps.
There is deliberately no "download all" bundle: bike computers import one
course per file anyway.

What a row tap does depends on the device. On a phone or tablet whose browser
can share the file, the system share sheet opens with the GPX attached, so the
rider can send it straight to Garmin Connect, Komoot, Files, Mail, or whatever
else is installed. As of this writing (2026-Oct-13) that is iOS and iPadOS:
Chrome's Web Share allowlist admits neither `.gpx` nor any XML type, so Android
Chrome falls through to the download path. The files are fetched when the
sheet opens, so a tap in the first second on a slow first visit may download
instead of share. Everywhere else the file downloads through the browser, and
the app shows a short toast saying the download started. The toast exists because the browser's own signal is
unreliable: Android Chrome reports downloads only through a system
notification, which is silent when its notification permission is off, and the
installed app has no toolbar bubble.

The files land in `build/<slug>/gpx/`. The service-worker precache picks them
up automatically. Once the map has been visited, they remain downloadable
offline.

Prepare the files for head-unit compatibility before dropping them in; the
framework does not transform them. Use GPX 1.1, one course per file, a single
continuous track segment, and points ordered in the direction of travel.
Generating GPX files from the map's own route data (OSM relations / GeoJSON)
is planned but not yet implemented; the validator reserves `relation:` and
`route:` source keys for that.

## Quick start without an event relation

`featured`, `routes`, and `pois` in the YAML are the lighter alternative to an
[event relation](#the-event-relation), for a map with no `.osm` file. They also
work alongside one.

The shortest possible event-mode config:

```yaml
name: My Race
slug: my-race
title: "2026 My Race Map"
relations: [12345678]              # the OSM trail system the race runs on

event_mode:
  routes:
    - id: race-2026
      name: "2026 My Race Course"
      color: "#FF0000"
      geometry: race-2026.geojson  # path relative to this YAML
```

Drop the GeoJSON file (typically a single `LineString` or `MultiLineString`
`FeatureCollection`) next to the YAML, build, and deploy. The race course
renders bright red. Every OSM trail in relation 12345678 renders muted
gray-dotted. POIs and the rest of the chrome behave normally.

### Route-only event maps (no OSM relations)

To show the event route *alone*, with no surrounding trail network, omit
`relations` entirely. As long as `event_mode.routes` (or `custom_routes`)
supplies geometry, the map builds with just those routes:

```yaml
name: My Race
slug: my-race
title: "2026 My Race Map"

event_mode:
  routes:
    - id: race-2026
      name: "2026 My Race Course"
      color: "#FF0000"
      geometry: race-2026.geojson
```

With no `relations` there's no background network to mute, so only the course
renders. The map view (center / zoom / bounds) is computed from the route
geometry. For a single route alone, `custom_routes` on its own is equivalent.
Use `event_mode` when you also want featured-only
[direction arrows](#direction-arrows), [event POIs](#event-pois), or
[GPX downloads](#gpx-downloads). To hide the OSM POIs that would otherwise be
fetched within the map's bounding box, set the relevant `show_*` gates to
`false` (see [Build-time data gates](configuration.md#build-time-data-gates)).

## Worked examples

The first example uses an [event relation](#the-event-relation). The rest use the
[YAML keys](#quick-start-without-an-event-relation), for a map with no `.osm`
file.

### A race from an event relation

This is the shipped example, `configs/example/example-event.yaml`. It is a
starter file: copy it and `example-event.osm` to begin an event map. Its event
part only points at the `.osm` file. The rest sets the logo, icon, About links,
and welcome text.

```yaml
name: "Example: Event Relation"
slug: example-event
title: "Example Event Map"

osm_file: example-event.osm
event_mode:
  relation: auto                   # the file's one type=event relation
```

The courses, the `no_preride` route, the points, the zones, and the line are all
members of the event relation in `example-event.osm` (see
[The event relation](#the-event-relation)). The `infield` and `course`
groups both start on. The `no_preride` route covers Orchard Flow,
which the Long Course also rides, and Field Crossing, which no course rides.

### Multi-class race (two classes, different colors)

This example and the ones after it describe the event in the YAML, with no
event relation.

```yaml
name: Trail Cup 2026
slug: trail-cup-2026
title: "2026 Trail Cup"
relations: [12345678]

event_mode:
  routes:
    - id: tc-class-a
      name: "Class A: Long Course (40 mi)"
      color: "#FF0000"
      geometry: tc-class-a.geojson
    - id: tc-class-b
      name: "Class B: Short Course (20 mi)"
      color: "#FF8800"
      geometry: tc-class-b.geojson

logo: TrailCup-2026-Logo.png
```

Both class courses render in their own colors; the underlying OSM trails are
muted. Riders can tap either course in Search to highlight it.

### Featuring an existing OSM loop

For a "ride the entire Wolf Den loop" group ride where Wolf Den is already in
OSM as a relation:

```yaml
name: Wolf Den Group Ride 2026
slug: wolf-den-2026
title: "2026 Wolf Den Group Ride"
relations: [12425503, 8467566]    # RAMBA super-relation, then Wolf Den itself

event_mode:
  featured: [8467566]              # Wolf Den (Al Quaal Loop), a child of RAMBA
```

Wolf Den renders in its OSM color, and every other RAMBA child route is muted.
Both IDs are needed in `relations` because a child of a super-relation must also
be listed to be featured.

### Mixed inline + referenced

A race that follows a custom course, with one OSM emergency-access loop kept
visible at full prominence for safety marshals:

```yaml
relations: [12345678]
emergency_access_relations: [99999999]

event_mode:
  routes:
    - id: race-2026
      name: "2026 Race"
      color: "#FF0000"
      geometry: race-2026.geojson
  featured: [99999999]             # also feature the emergency loop
```

The race course displays in red, and everything else is muted. When the rider
turns on Emergency Access (or `default_visible` or `forced_visible` includes
`emergency`), the emergency loop displays in its OSM color.

### Adjusting the background style

If the default dotted gray feels too subtle and you want darker context:

```yaml
event_mode:
  routes:
    - id: race-2026
      name: "2026 Race"
      color: "#FF0000"
      geometry: race-2026.geojson
  background_style:
    color: "#444444"               # darker gray
    pattern: [4, 2]                # long dashes
    cap: butt                      # crisp dash ends, each dash as long as the pattern says
```

## Branding

Event maps usually want event-specific logo and icon:

```yaml
logo: 2026-Race-Logo.png
icon: 2026-Race-Logo.png           # optional: same source for both
accent_color: auto                 # derive UI accent from the logo
```

When `logo:` is omitted, the `icon:` key is also used as the logo source. Most
event maps only need to set one of the two. See
[Logo and icon assets](configuration.md#logo-and-icon-assets) in the
configuration guide.

`accent_color: auto` (the default when omitted) derives the light-mode and
dark-mode UI accent colors from the logo at build time. See
[configuration.md](configuration.md).

Event maps often carry co-branding: the organizing club's mark plus the
event's own logo, or a title sponsor. Use
[`additional_logos:`](configuration.md#additional-logos-additional_logos) to
stack secondary images under the primary logo in the brand mark:

```yaml
icon: sponsor_logo.webp            # primary: drives icons + accent
additional_logos:
  - path: club_logo.webp
    invert_dark: true              # plain dark mark; invert in dark mode
```

These are display-only; icons, accent derivation, and share previews stay
keyed to the primary `logo:` / `icon:`.

## Welcome modal

Use the existing [`welcome:`](configuration.md#welcome-modal) block to write
event-specific intro copy:

```yaml
welcome:
  title: "Welcome to the 2026 Race"
  body: |
    The race course is shown in red. Everything else is muted
    context for orientation.

    Aid stations: marked as drinking water and toilets.
    Parking: marked as P.

    Race day: April 15. Briefing 8am at the start area.
  show_controls_hint: false        # we already explained the visuals above
```

## Labels in event mode

Event mode does not lock the label mode. Labels follow `forced_labels`, then
the rider's choice, then `default_labels`, as on any other map. The Labels
segmented control stays in the Options overlay unless `forced_labels` is set.

Event mode restricts which ways get labels. Only featured routes get route
labels. Only ways that a featured route runs on get trail labels. Background
routes get no labels in any mode, because the event route is the focus rather
than the underlying trail network.

If `default_labels` is unset, an event map reads it as `routes`. A first visit
then shows the featured route's name.

`default_labels: trails` puts the road and trail names along the course on the
map. This suits a gravel or road event, where riders navigate by road names.

Custom routes (`event_mode.routes` and top-level `custom_routes`) carry no OSM
way names. If every featured route is custom, the Trails option is absent from
the Labels control. On such a map, the build warns if `default_labels` or
`forced_labels` is `trails`.

## Routes panel in event mode

The routes panel is the bottom-right key card + Search entry; see
[Routes panel](configuration.md#routes-panel) in the configuration guide. On
event maps it keys **featured routes only**: the muted background network
isn't a course a rider chooses between, so it doesn't earn a key row. This
mirrors the label restriction above: featured routes are the map's subject,
everything else is context. The panel's Search row still opens Search,
where featured and background routes both appear.

For the common two-course event (a full and a short route), the key is the
first-glance answer to "which color am I riding?". A map with a couple of
featured routes boots with the card expanded; the panel starts expanded
whenever the card fits comfortably in the viewport. The card shows each
course's color and name. When
[`show_distance`](configuration.md#build-time-data-gates) is on, it also
shows distance. The distance counts repeated member ways, so an out-and-back
course measures as ridden (see [Relation members](osm-mapping.md#relation-members)).
Tapping a row highlights that course and fits it in view.

## What event mode leaves unchanged

Event mode is intentionally narrow. Everything below behaves exactly as it
does on a normal map:

- **POI rendering**: parking, trailheads, water, toilets, features, trail
  markers all render with their normal colors and toggles.
- **Search**: featured and background routes both appear in the Routes
  section. Tap either to highlight.
- **Bucket toggles**: if the curator enables them, Season switching
  (Summer / Winter) and the Emergency overlay work normally.
- **Basemap, terrain, fonts, and the rest of the framework.**

One thing is always off. An event map draws no difficulty symbols and hides the
Difficulty Symbols (or Rating Symbols) row in Options, whatever
`show_difficulty`, `default_visible`, or `forced_visible` say. The symbols sit on
OSM ways, which span every background route, so they cannot be limited to the
course.

Event mode works only with route coloring (`color_by: route`). If
`color_by: difficulty` or a non-empty `color_by_difficulty` is set alongside
`event_mode`, validation fails.

To hide controls that don't fit your event map (eg: the Season toggle), use the
existing config keys:

- Omit `winter_relations` / `summer_relations` / `emergency_access_relations` to
  skip the Season + Emergency toggles.
- `default_labels: routes` (or `trails` or `none`) to set the initial label
  mode. On an event map, an unset value reads as `routes`. See
  [Labels in event mode](#labels-in-event-mode).
- `default_visible: all` (or a specific list) to set first-visit layer
  visibility.

These are independent of event mode; they apply to any map.

## Build checks

The build reads the `.osm` file, so it runs the checks on the relation.
`validate_config.py` and `--dry-run` check the YAML only.

In the messages below, `<member>` is the member type and ID, plus the name if it
has one (eg: `way -21 (Team Tents)`). `<list>` is the event relations found, each
by `ref` and `name`.

These errors stop the build:

- ``event_mode.relation needs `osm_file`: the event relation is read from that file``
- `the .osm file has no type=event relation`
- `the file has <n> type=event relations, so set event_mode.relation to one's ref=: <list>`
  (`relation: auto` with more than one)
- `no type=event relation has ref=<ref>; the file has: <list>`
- `<n> type=event relations share ref=<ref>: <list>`
- `course member <member> is not a route relation in the file` (also for
  `no_preride`)
- `zone <member> is not a closed way`
- `event relation "<ref>" has no course member and the config features no other route; event mode needs something to feature`
  (a `no_preride` member counts as a route here; a relation with no `ref` goes
  by its `name`)

These warnings let the build carry on:

- `<member>: unknown role '<role>', member skipped`
- `<member>: role '<role>' takes a <type>, skipped` (`point` takes a node, and
  `zone` and `line` take a way)
- `point <member>: not in the file, skipped` (also for `zone` and `line`)
- `<member>: unknown kind=<kind>, drawn with the flag glyph`
- `<member>: no kind=, drawn with the flag glyph`
- `course <member>: group= is ignored on a course` (also for `no_preride`)
- `point <member>: group='<value>' ignored, the map knows infield and course`
  (also for `zone` and `line`)
- `zone <member>: some of its nodes are not in the file, skipped`
- `zone <member>: fewer than 4 nodes, skipped`
- `line <member>: fewer than 2 nodes, skipped`
- `zone <member>: colour=<value> is not a CSS color name or an opaque hex color, ignored`
  (also for `line`, `point`, and `course`)
- `tagged like event objects but in no event relation: <list of objects>` (a
  hand-drawn node or way with `kind=` or `group=`, eg: a zone you drew but didn't
  add to the relation)
- `course <member>: rides against the one-way tag of <ways>, so the map shows the race direction there where the courses agree; if riders must not pre-ride it, add it to a no_preride route too`
  (only for a course tagged `oneway=yes`, and only for ways that are in no
  `no_preride` route of the event). If riders may pre-ride the way in that
  direction, there is nothing to fix. The build prints this one only when it
  reads the trails from the `.osm` file again, eg: after you save the file.
- `<file> has neither upload='never' nor upload='false'; the event relation is private and must not be uploaded to OpenStreetMap`

The YAML checks report these against the key they name:

- ``at least one of `routes`, `featured`, or `relation` must be given (event mode needs something to feature)``
- `event maps are routes maps; set color_by: route and empty color_by_difficulty, or remove event_mode`
- `must be auto, or an event relation's ref= as a non-empty string` (the message
  goes on to show how to quote a number)
- ``needs `osm_file`: the event relation is read from that file``
- `expected dict, got <type>` (on `event_mode.no_preride_style`; its `pattern`,
  `cap`, and `colors` get the same checks as in
  [Dash patterns](configuration.md#dash-patterns))
- `must be infield or course, got <value>` (on `event_mode.pois[].group`)
- `unknown kind '<kind>', drawn with the flag glyph; built-in kinds: <kinds>`
  (a warning, on `event_mode.pois`)
- `inline event routes carry no way names, so trail labels show nothing along the course`
  (a warning, on `default_labels` or `forced_labels`)

A successful build logs one line about the event, eg:
`Event "example-race": 2 courses, 16 points (13 kinds), 2 zones, 1 line, 2 groups`.
The course count covers `course` members only. The line count appears only if
the event has lines.

## Cross-references

- [`configuration.md`](configuration.md) for the general config reference.
- [`configuration.md#custom-routes-full-guide`](configuration.md#custom-routes-full-guide)
  for the per-route schema (inline `event_mode.routes` shares this
  shape).
- [`configuration.md#dash-patterns`](configuration.md#dash-patterns)
  for the dash-pattern primitives that `background_style` uses.
- [`configuration.md#logo-and-icon-assets`](configuration.md#logo-and-icon-assets)
  for branding asset specs.
- [`configs/reference/reference.yaml`](../configs/reference/reference.yaml)
  for the canonical annotated YAML reference.
- [`tools/josm/README.md`](../tools/josm/README.md) for the JOSM preset, map
  paint style, and validator rules.
- [`osm-mapping.md#directed-routes`](osm-mapping.md#directed-routes) for ordering
  directed route members and reading build warnings.
