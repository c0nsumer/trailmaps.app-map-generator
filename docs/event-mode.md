# Event mode

Event mode is a presentation mode that flips the map's information hierarchy.
One or more "featured" routes display prominently in their declared colors.
Every other trail on the map renders as muted background context, typically a
gray dotted line. POIs (parking, trailheads, water, toilets, features, trail
markers) all render normally so riders can still find facilities.

Use event mode for:

- Race courses (single class or multi-class).
- Group rides crossing one or more parks.
- Demo loops, training rides, or any event-specific publication where one route
  is the focus.

Event mode is mostly visual. It doesn't change data fetching, POI
rendering, or search. At build time, the featured route(s) and background
style are translated into per-route style overrides. At runtime, an event map
differs from a normal map in three places: its
[labels](#labels-in-event-mode), its key rows, and difficulty symbols, which
an event map does not draw.

## Contents

- [Quick start](#quick-start)
- [Schema](#schema)
- [How featuring works](#how-featuring-works)
- [Background style application](#background-style-application)
- [Direction arrows](#direction-arrows)
- [Event POIs](#event-pois)
- [GPX downloads](#gpx-downloads)
- [Worked examples](#worked-examples)
- [Branding](#branding)
- [Welcome modal](#welcome-modal)
- [Labels in event mode](#labels-in-event-mode)
- [Routes panel in event mode](#routes-panel-in-event-mode)
- [What event mode leaves unchanged](#what-event-mode-leaves-unchanged)
- [Cross-references](#cross-references)

## Quick start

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
geometry. Event mode's featuring transform still runs, but with nothing to push
to the background it's effectively a no-op. For a single route alone,
`custom_routes` on its own is equivalent. Reach for `event_mode` when you also
want featured-only [direction arrows](#direction-arrows) or always-on
[event POIs](#event-pois). To suppress the OSM POIs/amenities that would
otherwise be fetched within the map's bounding box, set the relevant `show_*`
gates to `false` (see
[Build-time data gates](configuration.md#build-time-data-gates)).

## Schema

```yaml
event_mode:
  routes:                          # optional, list
    - id: <string>                 # required if entry present
      name: <string>               # required
      color: <css color>           # required
      geometry: <path>             # required; relative to this YAML
      # dashed: false              # optional; defaults to false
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

  direction_arrows: false          # optional; when true, arrows along
                                   # inline event routes; rider can't
                                   # disable.

  pois:                            # optional list of always-on POIs
    - name: <string>               # required; shown in popup
      coordinates: [<lon>, <lat>]  # required
      # description: <string>      # optional; shown below name in popup
      # directions: <bool>         # optional; "Get Directions" link in
                                   # the popup (default false)

  poi_color: <css color>           # optional; chip color for event
                                   # POIs (default: deep red #D32F2F).

  gpx:                             # optional; downloadable GPX files
    routes:                        # required, non-empty list
      - name: <string>             # required; label in the download sheet
        file: <path>               # required; .gpx relative to this YAML
```

**Required**: at least one of `routes` or `featured` must be non-empty.

**`routes`**: inline-defined featured routes. Each entry is the same shape as a
top-level [`custom_routes`](configuration.md#custom-routes-full-guide) entry.
Entries are featured by definition; their declared `color` is what displays on
the map. The routes flow through the same `custom_routes` pipeline downstream.
They appear in the Search overlay's Routes section, can be highlighted via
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
  just point at the relation ID).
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

1. Every `event_mode.routes[].id` joins the set (inline routes are featured by
   definition).
2. Every entry in `event_mode.featured` joins the set:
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
  **Curator's explicit overrides win**: event mode leaves alone any route
  covered by the curator's `relation_colors` or `dashed_relations`.

## Direction arrows

For races and group rides where direction matters (one-way race courses, signed
loops, etc.), set `event_mode.direction_arrows: true`:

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

- Every inline `event_mode.routes[i]` has its features stamped with
  `oneway: "yes"`. The existing direction-arrow renderer then draws arrows
  along the route in its digitized direction.
- Unless the config sets `forced_visible`, `direction_arrows` is forced on by
  default. That hides the rider's arrow-toggle row, so riders can't disable
  event-route arrows. If `forced_visible` is set without `direction_arrows`,
  the flag adds it.
- **Arrows render only on the event route.** Any OSM-tagged oneway ways on the
  underlying trail system have their `oneway` property stripped at build time.
  The arrow renderer then skips them. Without this, an event map sitting on top
  of a trail system with OSM oneway flow trails would clutter with arrows on
  every flow segment. Those arrows would drown out the event-route arrows that
  actually matter. The build log shows eg:
  `Event mode: stripped oneway from 32 non-featured feature(s) ...` to make the
  behavior visible.

The arrows follow the order of coordinates in your GeoJSON LineString. If the
arrows point the wrong way, reverse the coord array. A tool like geojson.io's
"reverse direction" action works too.

For per-route control (eg: one inline route is one-way, another is two-way),
set `oneway` directly on each route entry:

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
  direction_arrows: true        # stamps oneway on inline routes, strips OSM oneway elsewhere
```

Featured OSM relations (referenced via `event_mode.featured: [int]`) keep their
normal OSM-tag-driven arrow behavior. Arrows render on ways tagged `oneway=yes`
/ `oneway=-1` / `oneway=reversible` per the standard rules. The
`direction_arrows: true` flag doesn't add arrows where the OSM tags don't
already.

## Event POIs

Race-day fixtures: start / finish, aid stations, support areas, mechanical aid,
registration, and similar. Event POIs are defined inline in `event_mode.pois`.
They are always visible (no rider toggle) and render with a distinctive
saturated red chip and flag glyph.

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

- **`name`** (required): shown as the popup title and used by the search
  overlay.
- **`coordinates`** (required): `[longitude, latitude]`.
- **`description`** (optional): one-line context shown below the name in the
  popup. Shown as plain text. HTML is escaped, so markup appears literally.
- **`directions`** (optional, default `false`): when `true`, the popup gains
  the same "Get Directions" link that parking and trailhead popups have. The
  link opens Apple Maps in Safari and Google Maps elsewhere, with the POI as
  the destination. Leave it off for places a rider reaches on the course, such
  as the start, the finish and the aid stations. Those stay plain flags. Turn
  it on for a place riders drive to, such as event parking.

Event POIs differ from regular POIs in four ways:

1. **Always visible.** No toggle row, no rider control. Race-day fixtures are
   essential to the map's purpose; hiding them under any condition would defeat
   that.
2. **No proximity gate.** Trail-marker / feature / toilet / water markers get
   hidden when they're far from any visible trail (`poi_proximity_m` etc.).
   Event POIs ignore that rule entirely; a finish-line bivouac 200m off-trail
   still renders.
3. **Distinct color + glyph.** Saturated red chip (`event_mode.poi_color`,
   default `#D32F2F`) with a white flag glyph (MDI `flag`). A race fixture
   is visually unmistakable among the regular OSM POIs.
4. **Always-visible name label.** A small white pill below each chip shows the
   POI's `name`. Other POI categories rely on the tap-to-popup interaction; for
   race-day fixtures, the label-on-sight reading is more important than visual
   quietness.

Event POIs are indexed in the search overlay alongside other places, so a rider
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

## Worked examples

### Single race on a single trail system

```yaml
name: Big Bang 2026
slug: big-bang-2026
title: "Shelden's Big Bang 2026"
relations: [11298864]              # Shelden Trails

event_mode:
  routes:
    - id: bb-2026
      name: "2026 Big Bang Course"
      color: "#C44035"
      geometry: 2026_big_bang.json

logo: BigBang-2026-Logo.png        # event-specific branding
accent_color: auto                 # derive UI accent from the logo

# Optional: keep parking + trailheads visible (they're on by default).
# Toilets / water also default-on if OSM has them.
default_visible: all
```

Result: the race course displays bright red over a Shelden Trails backdrop where
every trail is gray dotted. Trailheads, parking, and any toilets / water in the
bbox render with their normal swatches.

### Multi-class race (two classes, different colors)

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
muted. Riders can tap either course in the Search overlay to highlight it.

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

Validation requires the featured ID to appear in `relations`. Listing only the
RAMBA super-relation fails, because Wolf Den is a child and not itself listed.
Wolf Den renders in its OSM color; every other RAMBA child route goes muted. No
GeoJSON needed; we're spotlighting an existing OSM loop.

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

The race course (red) and the emergency loop (its OSM color) both display
prominently; everything else is muted.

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

Or if you want crisp short dashes instead of dots:

```yaml
event_mode:
  routes: [...]
  background_style:
    pattern: [2, 2]                # short dashes (override only the pattern)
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

The optional `accent_color: auto` runs a build-time Pillow analysis of the
logo. It derives the UI accent palette from the logo's dominant saturated
color. The palette is a vivid light-mode shade plus a lightened dark-mode
shade, each with its own text color. This lets the whole UI feel branded for
the event without manually picking a hex value.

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

Inline routes (`event_mode.routes`) carry no way names. If every featured route
is inline, the Trails option is absent from the Labels control. The build warns
if `default_labels` or `forced_labels` is `trails` on such a map.

## Routes panel in event mode

The routes panel is the bottom-right key card + Search entry; see
[Routes panel](configuration.md#routes-panel) in the configuration guide. On
event maps it keys **featured routes only**: the muted background network
isn't a course a rider chooses between, so it doesn't earn a key row. This
mirrors the label restriction above: featured routes are the map's subject,
everything else is context. The panel's Search row still opens the full
finder, where featured and background routes both appear.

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
- **Search / finder**: featured and background routes both appear in the Routes
  section. Tap either to highlight.
- **Bucket toggles**: if the curator enables them, Season switching
  (Summer / Winter) and the Emergency overlay work normally.
- **Basemap, terrain, fonts, and the rest of the framework.**

One thing is always off. An event map draws no difficulty symbols and has no
Difficulty Symbols row in Options, whatever `show_difficulty` and `default_visible`
say. The symbols sit on OSM ways, which span every background route, so they
cannot be limited to the course.

If you want to suppress UI affordances that don't fit your event map (eg: the
Season toggle), use the existing per-key knobs:

- Omit `winter_relations` / `summer_relations` / `emergency_access_relations` to
  skip the Season + Emergency toggles.
- `default_labels: routes` (or `trails` or `none`) to set the initial label
  mode. On an event map, an unset value reads as `routes`. See
  [Labels in event mode](#labels-in-event-mode).
- `default_visible: all` (or a specific list) to set first-visit layer
  visibility.

These are independent of event mode; they apply to any map.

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
