# Configuration

Every map is described by a single YAML file. This document is the canonical
reference for every supported key. It also holds deep dives on the features
that need more than a one-line description: custom routes, direction schedules,
route buckets, dash patterns, the About and Welcome modals, logo
and icon assets, and privacy posture.

Two starter YAML files live under `configs/reference/`:

- `reference-minimal.yaml`: the template for a new map. Section headers plus
  every supported key on a commented-out line at its default value. Copy it, set
  the required keys, and uncomment only the lines you want to change.
  The `default_visible` and `forced_labels` lines are placeholders, not defaults.
  Leave them commented out unless you want to set them.
- `reference.yaml`: the same structure and key order with a one-line comment on
  each key, for quick in-editor lookup. This document holds the full prose.

Both files stay in identical key order, so you can diff them at any time. Use
`tools/clean_config.py` to re-align a production config against either template.

## Contents

- [Asset layout convention](#asset-layout-convention)
- [Quick start: minimal map config](#quick-start-minimal-map-config)
- [Config reference](#config-reference)
  - [Identity](#identity)
  - [Data sources](#data-sources)
  - [Custom routes](#custom-routes)
  - [Map view geometry](#map-view-geometry)
  - [Build-time data gates](#build-time-data-gates)
  - [Per-route style overrides](#per-route-style-overrides)
  - [Direction schedules](#direction-schedules)
  - [Display](#display)
  - [Marker and accent colors](#marker-and-accent-colors)
  - [Branding](#branding)
  - [User-supplied points](#user-supplied-points)
  - [About modal](#about-modal)
  - [Welcome modal](#welcome-modal)
- [Route buckets](#route-buckets-1)
- [Custom routes (full guide)](#custom-routes-full-guide)
- [Routes panel](#routes-panel)
- [Units](#units)
- [Trail finder](#trail-finder)
- [Trail difficulty](#trail-difficulty)
- [Direction arrows](#direction-arrows)
- [Dash patterns](#dash-patterns)
- [Trailhead and parking entries](#trailhead-and-parking-entries)
- [About this map block](#about-this-map-block)
- [Logo and icon assets](#logo-and-icon-assets)
- [Privacy](#privacy)

## Asset layout convention

Every map lives in its own folder under `configs/`, where the folder name
matches the config's `slug` field verbatim:

```
configs/<slug>/
  <slug>.yaml                 the map's config file (name matches the folder)
  logo.<ext>                  optional: source logo (png / webp / jpeg)
  icon.<ext>                  optional: square source image for favicon + PWA icons
  osm.osm                     optional: offline OSM snapshot for `osm_file:`
  <route-id>.geojson          optional: one file per entry in custom_routes
```

Each folder is self-contained: everything the build needs for that map lives in
one place. Copy `configs/example/` somewhere else, rename it, and you have the
scaffold for a new map.

Asset paths in the config are resolved relative to the config's directory. Bare
filenames like `logo: logo.webp` and `geometry: race-2025.geojson` pick up files
sitting next to the YAML. Absolute paths are passed through unchanged. This is
useful for shared assets kept outside the repo.

The two starter templates share one folder:

```
configs/reference/
  reference-minimal.yaml      canonical-order skeleton, most keys commented out
  reference.yaml              verbose annotated reference; same key order
```

Only source artifacts live in `configs/<slug>/`. Build-time-generated files (PWA
icons, manifests, favicons, vendor libraries) land in `build/<slug>/...` and are
never committed. The validator checks that every referenced asset file exists.
If one is missing, the build fails fast with a clear error naming the config
and the missing file.

## Quick start: minimal map config

The shortest valid config. Every key not shown takes the framework default:

```yaml
name: My Trails
slug: mytrails
relations: [12425503]
```

`name` and `slug` are always required. Beyond those, a config needs
**at least one geometry source**: `relations`, `custom_routes`,
`event_mode.routes`, or `event_mode.relation`. The example above uses
`relations` (an OSM trail system).
A route-only map, such as a race course with no surrounding network, can
instead supply only `custom_routes` or `event_mode.routes` and omit `relations`
entirely. See [Custom routes](#custom-routes-full-guide) and
[Event mode](event-mode.md).

To start a new map, copy `configs/reference/reference-minimal.yaml` into
`configs/<your-slug>/<your-slug>.yaml`. Set the required identity keys plus a
geometry source. Drop your `logo.webp` / `icon.png` / any custom-route GeoJSONs
into the same folder, and reference them by bare filename in the config.

## Config reference

### Identity

| Key | Required | Default | Description |
|-----|----------|---------|-------------|
| `name` | Yes | : | Short name used in build logs and as the PWA icon label on mobile home screens. |
| `slug` | Yes | : | URL-safe identifier. Used for the map's config folder (`configs/<slug>/`), the build output directory (`build/<slug>/`), and the deploy destination subdirectory. Must match `[a-z0-9_-]+`. By convention it matches the folder holding the YAML; the `build_and_deploy.sh` wrapper discovers configs via the `configs/<name>/<name>.yaml` pattern. The validator does not require the slug and folder to match. |
| `title` | No | `"{name} Map"` | Full title used for the browser tab, share-card `og:title`, the in-app brand, and the PWA install dialog. When omitted, it is derived from `name`. Set it only where a curated string carries information the derivation can't (a race course, a route map). Because the derivation appends " Map", a `name` that already ends in " Map" would double it. |

### Data sources

| Key | Required | Default | Description |
|-----|----------|---------|-------------|
| `relations` | Conditional | : | Non-empty list of OSM relation IDs to render as routes. **Required unless the map supplies geometry via `custom_routes`, `event_mode.routes`, or `event_mode.relation`**; a route-only or event map can omit it. **Each entry may be a leaf route relation or a super-relation.** A super-relation is auto-expanded into its child routes one level deep at fetch time. The parent itself is dropped since it has no ways. Order doesn't matter. Multi-system maps list every entry-point relation. |
| `osm_file` | No | : | Path to local `.osm` XML file; when set, uses this instead of the Overpass API. Required with `event_mode.relation`. See [Building](building.md#local-osm-file-support). |
| `clipped_relations` | No | `[]` | OSM relation IDs to include but clip to the core trail bounding box (eg: rail trails). Super-relations are auto-expanded the same way as `relations`. If a clipped route crosses back inside the box for a short stretch that meets no other trail, that stretch is left out as long as the route is drawn elsewhere on the map. A rider-facing distance for a clipped relation, or for a trail cut at the map edge, carries "shown" after the number. The tap popup instead relabels its row "Length shown:", because the shown distance is the map's window onto the trail, not the trail's full length. |
| `event_mode` | No | : | Optional event-mode block. Feature one or more routes prominently while every other route renders as muted context. Also carries `gpx:`, downloadable course files offered via a download FAB. See [Event mode](event-mode.md) for the schema and worked examples ([GPX downloads](event-mode.md#gpx-downloads)). |
| `event_mode.relation` | No | : | `auto`, or the `ref=` tag of a `type=event` relation in `osm_file`. The map's event courses, points, zones, and lines come from that relation. Requires `osm_file`. Quote a `ref` that is all digits. A relation ID is not accepted, because JOSM renumbers negative IDs on every save. See [The event relation](event-mode.md#the-event-relation). |
| `event_mode.no_preride_style` | No | `{pattern: [2, 1], cap: butt, colors: [black, "#FFD400"]}` | Dash for the event relation's `no_preride` routes. Takes `pattern`, `cap`, and `colors`. `colors` also sets the tape drawn where a course rides the same way. A part you leave out keeps its default. |
| `event_mode.hidden_groups` | No | `[]` | Event group names that are off at a rider's first visit. Every other group starts on. A name the map doesn't have stops the build. It is a separate list from `default_visible`, which would replace the built-in layer set. See [Groups](event-mode.md#groups). |
| `event_mode.forced_groups` | No | `[]` | Event group names that are always on and have no Options row. A name the map doesn't have stops the build. A group can't be in both this list and `hidden_groups`. |
| `event_mode.pois[].kind` | No | : | One of `start`, `finish`, `aid`, `water`, `toilet`, `medical`, `parking`, `location`, `token`, `food`, `info`, `lap`, `neutral_support`, `split`, or `merge`. Picks how the POI draws. An unknown kind draws with the flag glyph. See [Points and kinds](event-mode.md#points-and-kinds). |
| `event_mode.pois[].group` | No | : | Name of the event group the POI belongs to. A grouped POI shows and hides with its group. |

### Route buckets

See [Route buckets](#route-buckets-1) for how the Summer / Winter / Emergency
flags are computed from these lists plus OSM tags.

Each list below accepts either leaf route relation IDs or super-relation IDs. A
super-relation in any of these keys propagates the bucket assignment to every
child route. Listing one super-relation in `winter_relations` marks all its
children as winter without enumerating them.

| Key | Required | Default | Description |
|-----|----------|---------|-------------|
| `winter_relations` | No | `[]` | Relation IDs to flag `winter=true`. Use for winter-only routes not already tagged `seasonal=winter` in OSM (snowshoe relations, fatbike loops, etc.). Being in this list removes the route from Summer unless also in `summer_relations`. |
| `summer_relations` | No | `[]` | Relation IDs to flag `summer=true`. Use to re-add a route to Summer that would otherwise be pulled out of it. Examples: OSM `seasonal=winter` year-round routes like a Snow Bike Route, or emergency routes also used year-round. Overlap with `winter_relations` is how you express a route that lives in both buckets. |
| `emergency_access_relations` | No | `[]` | Relation IDs to flag `emergency=true`. Rendered only when the rider toggles the Emergency Access overlay on, regardless of season mode. |

### Custom routes

See [Custom routes (full guide)](#custom-routes-full-guide) for the complete
schema and rules.

| Key | Required | Default | Description |
|-----|----------|---------|-------------|
| `custom_routes` | No | `[]` | List of user-defined non-OSM routes with inline metadata (id, name, color, bucket flags) and a GeoJSON geometry file reference. |

### Map view geometry

| Key | Required | Default | Description |
|-----|----------|---------|-------------|
| `bbox` | No | auto | Bounding box `[west, south, east, north]` used for the **initial view fit**. If omitted, it is auto-computed from trail geometry with a ~3% proportional buffer. |
| `pan_bbox` | No | computed | Explicit pan envelope `[west, south, east, north]`; overrides `pan_padding` when set. Usually unnecessary: use `pan_padding` unless the auto-symmetric expansion is wrong for your site (eg: asymmetric pan room to cover a parking lot north of the trails but nothing south). |
| `pan_padding` | No | `0.5` | How much looser the pan wall is than `bbox`, as a fraction of the bbox's greater dimension added on each side. `0.5` is about 4x the pannable area; `0` pins the wall to `bbox`. Also widens basemap and terrain tile extraction to match. See the notes below. |

The zoom range is fixed. The camera runs from zoom 10 to 18. Basemap tiles are extracted up to zoom 15, and terrain tiles up to zoom 12.

#### Pan area: `bbox` vs. `pan_bbox`

`bbox` frames the trails on first paint. `pan_bbox` is the wall the rider hits
when panning; it comes from `bbox` widened by `pan_padding`, or you set it
directly. The pan wall is looser than the initial frame because the map clamps
on its center. Without the extra room, a rider zoomed in near a tight edge
would see little beyond it. Widening `pan_padding` also expands basemap and
terrain extraction to match. The edges still show real map, and the tile files
grow accordingly.

Tune `pan_padding` per map:

- `0.5` (default): room for the surrounding roads and landmarks at trail-detail
  zoom.
- `1.0`: about twice the pan room, for an access road or parking lot well
  outside the trail footprint. Roughly doubles tile size.
- `0.25` or lower: less surrounding basemap, smaller tiles.
- `0`: pins the pan wall to `bbox`.

For asymmetric room (more on one side than another), set `pan_bbox` directly
instead of `pan_padding`.

#### The basemap's path and service-road lines

The Protomaps basemap draws every path in the area as a pale line, every service road as a thin road, and every minor street (residential and unclassified) as a road. That includes the ones this map draws as routes, where the line would show beside the lanes and through dashed routes. The build replaces those lines with ones it generates from OpenStreetMap. A stretch that a route draws is hidden while that route is on. A hidden path, service road, or street loses its name label with its line. Every path, service road, and street the map does not draw over keeps its label. A stretch drawn only by a winter or emergency route is still a plain line when that mode is off. Major roads (tertiary and up) and every other basemap feature keep the lines Protomaps made.

A basemap label never draws under a route. Where a road name, a road shield, a one-way arrow, a waterway or lake name, or a contour label would overlap the lanes of a route that is on, the map leaves that label out. This covers major roads too, so a route along a county road does not run over the road's name. The road is still named beside the route and where the route leaves it. Place names and POI names are not affected.

OpenStreetMap maps a river as a way down the middle and, where someone has traced them, as its banks. The basemap draws the way as a thin line and the banks at their true width. Where the traced banks stop, the river would step from wide to thin, with a shoreline across it. The build adds a short funnel at each of those places, so the river narrows into its line and reads as one waterway. A river that leaves a lake gets a small flare the same way. The funnels are generated shapes, not surveyed ones.

The build also generates the shoreline. It is one outline around the water areas and the funnels taken together, so no line crosses a river where its traced banks stop or where two traced sections meet. A stream or canal mapped as a way alone is drawn as a narrow ribbon of water with the same edge, from zoom 15 up, so it does not read as a contour line.

This step needs `tippecanoe`, `tile-join`, and `tippecanoe-decode`, and it makes one Overpass query for the area. That query is cached like the trail data and refreshes with `--refresh` or `--refresh-trails`. For a map built from a local `.osm` file, a way that the file contains is taken from the file, so the basemap agrees with the routes where the file has been edited.

#### The basemap's ground colors

The basemap's woods, water, and open ground are not fixed colors. Each map picks them when it opens, from the colors its trails draw in: the most colorful ground under which no more of the map's trail segments fall below 1.5:1 or 3:1 contrast than on a plain pale ground (one percentage point of slack). The dark scheme also darkens the ground as far as that check allows. So two maps can have slightly different greens and blues, and a map's ground can shift when its route colors or its trail data change. A map with a near-black route keeps a lighter ground in the dark scheme. There is no config key for this.

### Build-time data gates

These keys control **which data and assets a map contains**. A `false` value
leaves that data type out of the map. One Overpass query serves every POI
type. The build skips it only when every POI gate is false and the map has no
event POIs. The corresponding UI toggle is hidden automatically when the
underlying data or sprite is absent. First-visit toggle state is a separate
concern, handled by `default_visible` in the [Display](#display) section.

| Key | Required | Default | Description |
|-----|----------|---------|-------------|
| `show_markers` | No | `true` | When false, trail markers (guideposts and emergency-access points, merged) are left out of the map, and the Trail Markers toggle is hidden. |
| `show_features` | No | `true` | When false, `tourism=attraction` feature nodes are left out of the map. |
| `show_parking` | No | `true` | When false, parking markers from the config are not rendered. |
| `show_trailheads` | No | `true` | When false, trailhead markers from the config are not rendered. |
| `show_hubs` | No | `true` | When false, trail-hub markers from the config are not rendered. The Hubs toggle auto-hides when the map defines no hubs. See [Trailhead and parking entries](#trailhead-and-parking-entries). |
| `show_toilets` | No | `true` | When false, `amenity=toilets` nodes are left out of the map. The Toilets toggle auto-hides when none were found. |
| `show_drinking_water` | No | `true` | When false, `amenity=drinking_water` nodes are left out of the map. The Drinking Water toggle auto-hides when none were found. |
| `show_bicycle_repair_stations` | No | `true` | When false, `amenity=bicycle_repair_station` nodes are left out of the map. The Bicycle Repair toggle auto-hides when none were found. |
| `show_terrain` | No | `true` | When false, terrain tiles are not fetched, and the hillshade and contour-line layers are omitted. Contour lines are computed in the browser from the same terrain tiles as the hillshade. They are labeled in the rider's [units](#units). |
| `show_difficulty` | No | `true` | When false, no difficulty sprite is generated and no symbols appear. The toggle also auto-hides when no way carries a rating for the map's `difficulty_scale`. First-visit state comes from `default_visible` (include `difficulty`, or use `all`); the rider's later choice persists. |
| `difficulty_scale` | No | `"imba"` | Which difficulty scale the map reads and draws: `"imba"` (`mtb:scale:imba`) or `"itrs"` (`mtb:scale:itrs:technical_difficulty` on ways, plus `mtb:scale:itrs:exposure` on nodes). Pick the one the trail system's signs use. A map reads one scale and has no fallback: on an ITRS map, ways with only an IMBA rating are Unrated, and the reverse. Flipping the scale re-derives the trails from the cached Overpass data, so it needs no refetch. See [ITRS ratings](#itrs-ratings). |
| `show_trails` | No | `true` | When false, hides the Finder's Trails section and the Trails label mode. Use where routes and trails overlap so heavily that listing both adds noise (eg: DTE). Routes are always surfaced (a geometry source is required), so the Finder and the Labels control never disappear entirely. |
| `show_direction_arrows` | No | `true` | When false, no direction arrows are placed and the toggle is hidden. This gate wins even when `direction_arrows` is in `forced_visible`. The OSM oneway data stays on features for the finder; only the arrows are suppressed. Use for maps that should never show directional indicators. |
| `show_current_trail` | No | `true` | If on, the Options **Highlight Current Trail** row is shown, and it starts on. While that row and Locate are both on, a chip at the bottom of the map names the trail the rider is on, and that trail gets a blue glow. An unnamed way reads "Unnamed trail". The chip names a trail only when the fix is accurate to 25 m or better. If a coarser fix (up to 100 m) persists and a drawn trail lies inside its accuracy circle, the chip reads "Trail unknown" over "Low GPS accuracy". The rider's choice in the Options row persists per-map. Set `false` to remove the chip, the glow, and the Options row. |
| `suppress_basemap_pois` | No | `true` | Hide POI labels and `place=locality` labels (neighborhoods, clearings, hamlets) from the Protomaps basemap. Higher-tier place labels stay visible. Set `false` to show them. |
| `suppress_basemap_oneway_arrows` | No | `false` | Hide the one-way direction arrows the Protomaps basemap stamps on any `oneway=yes` road or path (its `roads_oneway` layer). Independent of `show_direction_arrows`, which governs the framework's own trail arrows. |
| `show_distance` | No | `true` | Computes distance at build time. For route-mode relations this shows per-route distance in the Finder rows and highlight chip. For difficulty-mode relations it also gates the per-rating totals in the key and the per-trail distance in the finder and the trail popup. It is shown in the rider's [units](#units). The finder's trail rows show each named trail's visible length in both color modes. The trail popup shows the same length after a finder pick. After a tap on the map, it shows the length of the tapped section of the trail. For an unnamed way, the popup shows the length of the tapped segment. Route distance counts each repeated member way, so an out-and-back route measures as ridden. Per-trail, per-rating, and tapped-section lengths measure the ground once. Set `false` to hide every distance. |
| `poi_proximity_m` | No | `50` | Maximum distance (m) from a visible trail at which a feature or trail-marker POI renders. Tight (~10m) keeps only on-trail POIs; loose (~75m+) admits nearby attractions but risks bbox-incidental ones. The Features toggle auto-hides when no feature POI qualifies. |

### Per-route style overrides

| Key | Required | Default | Description |
|-----|----------|---------|-------------|
| `relation_colors` | No | `{}` | Map of relation ID to color (hex or a CSS color name). Line colors must be opaque, so `transparent` and the `#RRGGBBAA` form are rejected here, in `default_trail_color`, and in `dashed_relations` colors (a clear fill does not hide a line; the casing under it still draws). On a route-mode relation it overrides the OSM `colour` tag and colors the whole route. On a difficulty-mode relation the entry is ignored, and the build warns. |
| `relation_names` | No | `{}` | Map of relation ID to display name. Overrides the OSM `name` tag everywhere the route name appears: routes panel, on-map route labels, popups, search, alphabetical panel ordering. Useful when the OSM name is formally correct but unwieldy on a map (eg: renaming "Pontiac Lake Recreation Area Mountain Bike Trail" to "Mountain Bike Trail"). Keys must be *leaf* route relation IDs. When a super-relation is listed in `relations:`, rename its child routes rather than the parent. If you key the parent, the build warns and lists the child IDs. Applied at build time post-cache: adding, changing, or removing an override takes effect on the next plain rebuild, no `--refresh-trails` refetch needed. Custom routes are unaffected; they set `name` inline. |
| `dashed_relations` | No | `{}` | Map of relation ID to dash config. See [Dash patterns](#dash-patterns). |
| `color_by` | No | `"route"` | The default color mode for every relation. `"route"` colors a relation's lanes by its route color, with parallel lanes where routes share a trail. `"difficulty"` colors ways by their own rating on the map's `difficulty_scale`, one lane per way. `color_by_route` and `color_by_difficulty` list the exceptions. See [Color modes](#color-modes) for the keys that change meaning, are ignored, or are rejected. |
| `color_by_route` | No | `[]` | Relations drawn in route mode when `color_by` is `"difficulty"`. Takes OSM relation IDs, super-relation IDs, and custom-route IDs. A super-relation ID fans out to its child routes, as it does for `winter_relations`. A relation in both lists is an error. A relation in the list for the default mode gets a "redundant" warning. |
| `color_by_difficulty` | No | `[]` | Relations drawn in difficulty mode when `color_by` is `"route"`. Same kinds of IDs as `color_by_route`. `event_mode` is rejected while any relation is in difficulty mode. |
| `route_key` | No | `true` | Whether the bottom-right panel shows the key: one row per visible route-mode relation and one row per rating for difficulty-mode relations, each with its swatch, name and stats. Set `false` for a trail system dense enough that a full key is a wall. Then the panel is a Search button alone, with no key card and no collapsed chip. Search still finds every route (or trail) and place. |
| `default_trail_color` | No | `"#808080"` | Fallback trail color. For route-mode relations: used when a relation has no OSM `colour` tag. For difficulty-mode relations: used for ways with no rating on the map's `difficulty_scale`. Accepts a CSS color string or an object with `color`, `pattern` (dash array), and `cap` (`"round"`, `"square"`, or `"butt"`) for dashed uncolored trails. The pattern, cap, and casing rules are the ones in [Dash patterns](#dash-patterns). |

### Direction schedules

See [Direction arrows](#direction-arrows) for the full model.

| Key | Required | Default | Description |
|-----|----------|---------|-------------|
| `direction_schedule` | No | `{}` | When and how arrows flip 180° (day-of-week / date-parity). One hierarchical key. Top-level `reverse_days:` is the system-wide schedule applied to every route. Nested `per_route:` is a dict of per-relation overrides keyed by OSM relation ID. **Required** (system-wide or per-route) for any way tagged `oneway=reversible` to render. A [directed route](osm-mapping.md#directed-routes) ignores it. See [Direction schedules](#direction-schedules-day-of-week--date-parity-reversal) for the full schema and examples. |

### Display

| Key | Required | Default | Description |
|-----|----------|---------|-------------|
| `default_visible` | No | _(see description)_ | First-visit visibility for layer toggles. Four accepted forms. If unset, these layers default on: `trail_markers`, `trailheads`, `hubs`, `parking`, `toilets`, `drinking_water`, `bicycle_repair_stations`, `direction_arrows`, plus `exposure_points` on an ITRS map. The rest (`features`, `difficulty`, `emergency`) default off. An empty list (`[]`) is the bare-map opt-out: everything off, riders opt in via Options. `"all"`: every supported layer on. A list of layer names: only those layers on. Valid layer names: `parking`, `trailheads`, `hubs`, `features`, `trail_markers`, `toilets`, `drinking_water`, `bicycle_repair_stations`, `difficulty`, `emergency`, `direction_arrows`, `exposure_points`. Once a rider toggles a layer in Options, their preference persists per-map in `localStorage`. That preference overrides the default on subsequent visits. **Safety note:** an unset `forced_visible` already forces `direction_arrows` on. If you set `forced_visible` without `direction_arrows`, keep `direction_arrows` in `default_visible`, or leave `default_visible` unset. Then riders still see the arrows. The build prints a warning when one-way trails exist and neither list covers `direction_arrows`. |
| `forced_visible` | No | `[direction_arrows]` | Layers rendered on regardless of `localStorage` or `default_visible`. Their toggle is hidden, so the rider cannot turn them off. Same forms and layer names as `default_visible`. If unset, `direction_arrows` is forced. Set `[]` to force nothing. Use for safety-critical layers (`direction_arrows` on flow trails) or any layer that must always show. Subordinate to the `show_*` gates: a layer suppressed by `show_X: false`, or with no data, has nothing to force on. |
| `default_labels` | No | `"none"` | Initial label mode for first-visit riders: `"routes"` (route names), `"trails"` (trail names), or `"none"`. Defaults to `"none"`, so a fresh visit produces a clean map. If no relation is in route mode, the default is `"trails"` instead, since the trail name is the only name there is. On an event map, the default is `"routes"`. Event maps label only the featured routes' ways; see [Labels in event mode](event-mode.md#labels-in-event-mode). `"routes"` is rejected when no relation is in route mode. The rider opts into labels via the Labels segmented control. The in-UI Labels control reflects `show_trails`; the Trails option is removed when trails are hidden. |
| `forced_labels` | No | _(unset)_ | Locks the label mode to `"routes"`, `"trails"`, or `"none"` and hides the Labels control, ignoring any persisted preference. Distinct from `default_labels`, which only seeds the initial value. Rejected at build time if it names a hidden category (`"trails"` with `show_trails: false`), or if it is `"routes"` when no relation is in route mode. |
| `default_color_scheme` | No | `"light"` | First-visit color scheme: `"light"`, `"dark"`, or `"auto"` (follows the rider's OS `prefers-color-scheme`). Riders override via the Options Appearance control; the choice persists per-map. The correct scheme is applied before first paint, so there is no light-to-dark flash. The Protomaps basemap, trail labels, direction arrows, and POI shadows have per-scheme variants; trail line colors are scheme-independent. |
| `invert_logo_dark` | No | `false` | Whether the brand logo auto-inverts in dark mode. If the logo is monochrome or limited-palette and needs inverting on the dark sheet, set `true`. Colorful and photographic logos look right without inversion. For a logo the invert can't handle, set `logo_dark` instead. The two can't be combined. |

The bottom-right routes panel (the map's key) has no config knob for its boot state. Set `route_key: false` to remove the key. See [Routes panel](#routes-panel) below.

Routes that share a path are drawn as parallel lanes. This has no config key. Every map ships maplibre-gl-lanes. The browser orders and draws the lanes at load time, with crossing-minimized lane order and curved junctions. Route-name labels and the highlights ride the lanes. Direction arrows are drawn on the lanes. With nothing selected, neighboring lanes share one row of arrows. A selected route has its arrows on its own lane. See [Direction arrows](#direction-arrows). The lanes need WebGL2, as MapLibre GL JS itself does. On a device without WebGL2, the page says that the map cannot start there. See [Troubleshooting](troubleshooting.md#the-page-says-the-map-has-not-started).

### Marker and accent colors

Each POI type follows the same three-knob pattern: fill color, glyph or dot
color, halo or ring color. Values flow to CSS custom properties on `:root`.
The Options swatch, the on-map marker, and any popup badge all read the same
hex: one source of truth per color. The accent color works differently: one
base color resolves into a per-mode light / dark palette (see the `accent_color`
row).

| Key | Required | Default | Description |
|-----|----------|---------|-------------|
| `marker_color` | No | `"#795548"` | Trail-marker chip fill (merged guideposts + emergency-access points). The fill colors for markers, parking, trailheads, and hubs also accept `transparent`, which leaves a clear chip with only its border and text. |
| `marker_text_color` | No | `"white"` | Trail-marker glyph color. Applies to the `ref` or `name` text on the chip, and to the `#` on the Options key. A marker with neither value renders as an empty chip at about half size, so it reads as a lesser sign and not as a missing number. |
| `marker_border_color` | No | `"white"` | Trail-marker outer halo border color. |
| `marker_shape` | No | `"box"` | Trail-marker chip shape: `box` (rounded rect), `pill`, `circle`, or `diamond`. `box` and `pill` size the chip to fit the ref text. A short ref (`"23"`) renders `pill` as a true circle; a longer ref (`"EAP-1"`) renders it as a rounded pill. `circle` and `diamond` are fixed-size and 1:1 for every marker, and truncate the ref text to the first two characters to fit (`"EAP-1"` shows `"EA"`). `diamond` is a square rotated 45 degrees with sharp points. All four shapes use the same `marker_color`, `marker_text_color`, and `marker_border_color`. |
| `parking_color` | No | `"#2980b9"` | Parking chip fill. |
| `parking_text_color` | No | `"white"` | Parking glyph (`P`) color. |
| `parking_border_color` | No | `"white"` | Parking outer halo border color. |
| `trailhead_color` | No | `"#27ae60"` | Trailhead chip fill. |
| `trailhead_text_color` | No | `"white"` | Trailhead glyph (`TH`) color. |
| `trailhead_border_color` | No | `"white"` | Trailhead outer halo border color. |
| `hub_color` | No | `"#f39c12"` | Trail-hub hexagonal chip fill. Default amber/orange chosen to read distinctly from trailhead green, parking blue, and feature purple. |
| `hub_text_color` | No | `"white"` | Trail-hub glyph (`H`) color. |
| `hub_border_color` | No | `"white"` | Trail-hub outer halo border color. Rendered as a CSS drop-shadow rather than a CSS border so the halo follows the hexagonal silhouette. |
| `feature_color` | No | `"#8e44ad"` | Feature marker inner dot color. |
| `feature_ring_color` | No | `"#ffffff"` | Feature marker outer ring color. |
| `accent_color` | No | `"auto"` | UI accent color: active toggle pill, search input focus ring, link color, FAB pressed state, segmented-control active fill, etc. From one base color the build derives a per-mode palette: a deep light-mode shade and a lightened dark-mode shade. Each shade is paired with its own text color (white or near-black, whichever contrasts more), so the accent stays legible in both schemes. `style.css` selects the active pair by `data-color-scheme`. Three accepted forms. Omitted: the same as `"auto"`. A 6-digit hex (eg: `"#FF5733"`): used verbatim as the light shade, with the dark shade derived from it, so light mode is unchanged. The literal `"auto"`: derives the base from the logo via Pillow (most common saturated color, cached per source hash), then deepens and saturates it for a vivid light shade and lightens it to clear WCAG AA against the `#1c1c1e` dark sheet. SVG-only logos fall back to the `icon:` raster as the derive source. If neither is raster, `"auto"` falls back to `#1D6FA5`. A map with neither `logo:` nor `icon:` uses the bundled placeholder logo, so its accent derives from the placeholder's green. For a curator-chosen accent (explicit hex or successful `"auto"`), the build warns when the light shade fails AA against the light sheet or the dark shade fails AA against the dark sheet (the links / focus-rings role). The on-accent text color is chosen for contrast automatically and is not part of that check. |

### Branding

See [Logo and icon assets](#logo-and-icon-assets) for rendering specifics.

| Key | Required | Default | Description |
|-----|----------|---------|-------------|
| `logo` | No | : | Path (config-folder-relative) to logo image (any web format: PNG, WebP, JPEG, or SVG). A raster is resampled at build time to fit a 200x48 px box. An SVG is copied as `logo.svg`. The About modal shows the logo in a 140x56 px box. If omitted, the `icon:` source is used as the logo automatically. |
| `logo_dark` | No | : | Path (config-folder-relative) to the logo shown on the dark color scheme in place of `logo`. Same formats and pipeline as `logo`. Needs `logo` set, and can't be combined with `invert_logo_dark: true`. See [Dark logo](#dark-logo-logo_dark). |
| `icon` | No | : | Path (config-folder-relative) to source image (PNG / WebP, at least 256 px on the longer side) for automatic icon + PWA-manifest generation. Any aspect ratio works: non-square sources are auto-padded to square (centered, transparent background). If omitted, the `logo:` source is used as the icon source automatically, provided the logo is a Pillow-readable raster (PNG/WebP/JPEG/…). An SVG logo can't be rasterized into icons; if the logo is an SVG, set `icon:` explicitly to a raster. Most maps only need to set one of the two. |
| `additional_logos` | No | `[]` | Secondary brand images (an event logo, one or more sponsor logos) stacked vertically **under** the primary logo in the top-left brand mark. They render top-to-bottom in the order listed. Each entry takes `path:` (required, config-folder-relative, same image pipeline as `logo:`), `invert_dark:` (optional, default `false`; set `true` for a plain dark mark that would vanish in dark mode), and `path_dark:` (optional; a separate image for the dark color scheme, not combinable with `invert_dark: true`). Display-only: icon generation, `accent_color: auto`, the About modal image, and social-share previews all stay keyed to the primary `logo:` no matter how many logos are listed here. See [Additional logos](#additional-logos-additional_logos). |

If a map sets **neither** `logo:` nor `icon:`, the engine falls back to a bundled placeholder (a bicycle on the brand green). Every map still gets favicons, an installable PWA icon, and a brand mark. The on-page brand mark gets rounded corners, like the tile a home screen shows. The PWA icons stay square, because each platform masks them itself. An explicit `logo:` or `icon:` always takes precedence.

### User-supplied points

| Key | Required | Default | Description |
|-----|----------|---------|-------------|
| `trailheads` | No | `[]` | List of trailhead locations. See [Trailhead and parking entries](#trailhead-and-parking-entries). |
| `parking` | No | `[]` | List of parking locations. See [Trailhead and parking entries](#trailhead-and-parking-entries). |
| `hubs` | No | `[]` | List of trail-hub locations: named on-trail intersections riders use as wayfinding landmarks ("meet me at Bottle Junction"). Distinct POI type from trailheads. See [Trailhead and parking entries](#trailhead-and-parking-entries). |

### About modal

| Key | Required | Default | Description |
|-----|----------|---------|-------------|
| `about` | No | none | Object with optional `curator` and `links` keys, rendered in the About modal, the technical surface. (`about.description` was retired; the map's descriptive text is `welcome.body`.) See [About this map block](#about-this-map-block). |

### Welcome modal

| Key | Required | Default | Description |
|-----|----------|---------|-------------|
| `welcome` | No | framework default | Welcome/Help modal. It auto-opens on first visit and reopens any time from the Options overlay's **How to use this map** row. Three forms: omit (default content), `false` (suppress the first-visit auto-open; the Help row still opens it), or a dict with optional `title` / `body` (plain-text, paragraphs separated by blank lines) / `show_controls_hint` (default `true`). `body` is the map's one descriptive text. It renders in this modal, and its first paragraph doubles as the `og:description` social-preview snippet. The `title` applies to the first-visit auto-open. Opened from the Help row, the modal is titled with the map's title. Dismissal persists per-map in `localStorage` and only affects the auto-open. |

## Route buckets

Every route in the map carries three independent boolean flags:

- `summer`: rideable without snow.
- `winter`: rideable / groomed only with snow (fatbike, snowshoe).
- `emergency`: a service, rescue, or access route.

**The flags are not mutually exclusive.** A single route can sit in one bucket,
two, or all three. The canonical example: a Snow Bike Route groomed for fatbikes
in winter and rideable on knobbies in summer carries
`summer=true, winter=true`. It stays visible when you switch from Summer to
Winter mode and back.

### UI behavior

- **Summer / Winter is a mode switch.** The Options overlay has a segmented
  Season control with two options. The control is hidden unless some route
  has the `winter` flag. The app is in one mode at a time. Summer mode
  renders routes with `summer: true`; Winter mode renders routes with
  `winter: true`.
- **Emergency is an additive overlay.** A separate Emergency Access Routes
  toggle (also in Options) appears only when some route has the `emergency`
  flag. It adds routes with `emergency: true` on top of whatever
  mode is currently active, without changing the mode. Toggling Emergency off
  hides those routes again but leaves the mode untouched.
- **First-visit default is Summer.** The rider's explicit choice persists in
  localStorage (`mtb.seasonMode`, `mtb.emergencyOn`) and restores on subsequent
  visits. No month-based auto-detection.

### How the flags are computed

Each route's three flags come from its OSM `seasonal` tag plus the three
additive config lists:

| Route source | `summer` | `winter` | `emergency` |
|---|---|---|---|
| Regular route (no OSM tag, not in any list) | true | false | false |
| OSM `seasonal=winter` | false | true | false |
| In `winter_relations` only | false | true | false |
| In `emergency_access_relations` only | false | false | true |
| In `winter_relations` + `summer_relations` (the SBR pattern) | true | true | false |
| OSM `seasonal=winter` + in `summer_relations` | true | true | false |
| In `winter_relations` + `emergency_access_relations` | false | true | true |
| In all three lists | true | true | true |

The rule to remember: **being categorized Winter or Emergency removes a route
from Summer by default.** `summer_relations` is the opt-back-in list for
year-round routes that would otherwise sit only in Winter or Emergency.

Custom routes carry their three flags inline as YAML booleans and follow the
same rules.

## Custom routes (full guide)

Some routes can't live in OSM: race courses, event loops, demo routes, or any
transient route that doesn't match permanent signed infrastructure on the
ground. The framework supports these as first-class citizens via the
`custom_routes` config key.

`custom_routes` can supplement an OSM map (relations + custom routes together)
**or be the only geometry on the map**. A config with `custom_routes` (or
`event_mode.routes`) and no `relations` renders those routes alone; no
surrounding trail network is fetched. The map view is computed from the custom
geometry like any other map.

```yaml
custom_routes:
  - id: race-2025                                     # string id, unique within the map
    name: "2025 Copper Harbor Epic"
    color: "#ff00ff"
    summer: true
    winter: false
    emergency: false
    geometry: race-2025.geojson                       # path relative to configs/<slug>/
    # dashed: false                                   # optional
    # trail_name_field: name                          # optional: GeoJSON property to use as per-segment trail_name
    # oneway: "yes"                                   # optional: direction arrows ("yes" or "-1")
```

### Rules

- **`id`** is a string. It must be unique within the map and must not collide
  with any OSM relation ID in the config (`relations`, `clipped_relations`,
  `winter_relations`, etc.). Best practice: use a hyphenated slug like
  `race-2025` or `demo-loop` so it's visually distinct from the numeric OSM ids.
- **`color`** overrides any `relation_colors` / `default_trail_color` lookup for
  this route. It also becomes the swatch color in the finder.
- **`summer`, `winter`, `emergency`** are three independent booleans: same
  semantics as OSM routes. Any combination is valid, but at least one must be
  true. A custom route that's invisible in all modes is rejected at validation
  time. Defaults if all three are omitted:
  `summer: true, winter: false, emergency: false`.
- **`geometry`** is a path to a GeoJSON file, resolved relative to the config's
  directory (`configs/<slug>/`). A bare filename like `race-2025.geojson` picks
  up the file sitting next to the YAML. Absolute paths are passed through
  unchanged. The file must be a FeatureCollection or a single Feature,
  containing LineString or MultiLineString geometry only. Points, Polygons, and
  other geometry types are rejected with a clear error.
- **`trail_name_field`** is optional. If the GeoJSON features carry a
  per-feature property whose value should become the trail name, name that
  property here. Individual named segments of the custom route then show up
  in the trail finder. If omitted, features pass through with no per-segment
  trail name.
- **`oneway`** is optional: `"yes"` directs the route along the
  GeoJSON's digitized direction and `"-1"` reverses it. A custom route with
  `oneway` is a [directed route](osm-mapping.md#directed-routes), so its
  arrows show only where the [direction arrow rules](#direction-arrows) allow.
  Omit it for a route with no set direction. If the route is
  [drawn by rating](#color-modes), it has no lane of its own and gets no
  route arrows. Its `oneway` then counts as a one-way tag on its line, so
  arrows show where no mapped way runs under it. On an event map without
  `event_mode.direction_arrows`, the `oneway` of a custom route that is not
  featured also counts as a one-way tag when nothing is selected. Direction schedules attach to OSM
  relation IDs, so custom routes cannot use `"reversible"`; the build fails if
  one does.

### Generating custom-route GeoJSON

The `geometry` file is a plain GeoJSON FeatureCollection or Feature containing
LineString / MultiLineString geometry. Common sources:

- **Hand-drawn**: [geojson.io](https://geojson.io). Draw the route in a browser,
  export GeoJSON.
- **GPS recording (GPX)**: `gpsbabel -i gpx -f ride.gpx -o geojson -F
  ride.geojson`, or `ogr2ogr -f GeoJSON ride.geojson ride.gpx tracks`.
- **OSM XML extract (.osm)**: `ogr2ogr -f GeoJSON route.geojson route.osm
  lines`. Useful if you've drafted the route in JOSM without uploading to OSM.
- **QGIS**: draw / edit a LineString layer and export as GeoJSON (EPSG:4326).

If your GeoJSON features carry a `name` (or similar) property per segment, add
`trail_name_field: name` in the config so those segments appear in the trail
finder alongside OSM-sourced trails.

### Participation in buckets, the finder, and highlights

Custom routes are indistinguishable from OSM routes in every runtime behavior:

- They follow the bucket model via their inline `summer` / `winter` /
  `emergency` flags.
- They appear in the **Routes** section of the finder (filtered to
  currently-visible routes just like OSM routes).
- Tapping a custom-route row in the finder lifts the whole route with the yellow
  halo and dims the other routes (same as any OSM route).
- If `trail_name_field` points at per-segment names, those trails also appear in
  the **Trails** section of the finder and can be picked individually.

## Routes panel

The bottom-right corner always shows the **routes panel**, the map's key.
Its boot state has no config knob: every map gets it, and `route_key: false`
removes the key. A geometry source is required, so there is always at least
one route. It lists every currently-visible route as
a color swatch + name + optional stats. A **Search** button pinned at the
bottom opens the [finder](#trail-finder), the panel's expanded search state.

- **The swatch keys the line.** It reuses the route's own on-map style: a
  solid bar for solid routes, a dashed, dotted, or two-color ribbon for
  dashed ones (see [Dash patterns](#dash-patterns)). Same-shaped colored
  loops can be told apart straight from the key. The finder's route rows use
  the identical swatch.
- **The rows mirror what's visible**, following the rider's season / emergency
  toggles exactly like the finder; event maps list featured routes only.
- **Tapping a row** highlights that route (tap again to clear), the same
  behavior as a finder route row.
- **Row stats** follow `show_distance` and
  are shown in the rider's [units](#units).
- **Boot state.** The panel opens either as the key card or as a compact round
  list-icon chip. The choice depends on how many rows there are and whether
  the card would swamp the viewport: roughly, it starts expanded when the card
  would fit within a third of the screen height, chip otherwise. The rider's
  expand / collapse choice then persists per-map (`mtb.routePanelExpanded`)
  and beats that default. When the panel boots collapsed, a first-visit
  **Route key** label points the chip out (the expanded card explains itself).

For [difficulty-mode relations](#color-modes), the panel adds a difficulty key
headed **Difficulty**. It lists one row per rating on the map, easiest first.
Each row shows the rating's symbol and name. If freeride ways carry a rating
on this map, that rating gets a second row. It has the same name and line
color, with the oval symbol, and tapping it highlights only the freeride ways
of that rating. The plain row covers only plain ways. An **Unrated** row
follows when unrated difficulty-mode ways are visible. On a map with both
modes, the panel is headed **Key**. The rows of the default mode come first, then the other
mode's rows, and **Unrated** comes last. If `show_distance` is on, each row shows that rating's
visible length. Tapping a row highlights every visible way that row covers.
The map fits to those ways. The first-visit chip label reads **Difficulty key**,
or **Key** on a map with both modes.

## Units

Units are the rider's choice, not a config setting. The Options **Units** row
switches between miles and kilometers. The choice covers everything the app
computes: route distance, the map scale, the off-screen distance
to the rider's location, and contour labels. Miles pairs with feet for short
distances and contours. Kilometers pairs with meters.

Names in the trail data are never converted. A guidepost named "Mile 5.0"
keeps that name under either setting.

Until a rider picks, the device's region decides. Regions that use miles day
to day (the US, Liberia, and Myanmar) get miles. Every other region gets
kilometers, including the UK. A web page can only see the browser's language
tag, such as `en-US`, not the phone's measurement-system setting. The Options
row covers riders whose tag doesn't match what they use.

The choice is stored per map (`mtb.units`), like every other preference. See
[Privacy](#privacy).

The former `distance_units` config key is removed. The build rejects a config
that still sets it, with a message to delete the line.

## Trail finder

The Search overlay (opened via the routes panel's **Search** row at
bottom-right; the finder is that panel's expanded state) contains a combined
routes / trails / places finder with one search input, type-filter chips, and
sectioned results:

```
[mdi:magnify] Search routes, trails, places…

ROUTES
  [swatch]  Blue Loop              12 mi
  [swatch]  Red Loop                8 mi
  [swatch]  Race 2025              20 mi

TRAILS
            Alpine Traverse        Blue
            Bear Creek             Blue, Red
            Birch Hollow           Red
```

This example is a routes map. Difficulty-mode relations differ as described in
[Color modes](#color-modes).

- **One scrollable list with section headers.** Routes on top, trails below. A Places section follows when the map has places to match.
- **Single search input** filters both sections (case-insensitive substring
  match against route names and trail names).
- **The list always mirrors what's currently visible on the map.** In Summer
  mode with Emergency off, you see summer routes and the trails that belong to
  them. Toggle Emergency on and emergency routes / trails appear in the list.
  Switch to Winter mode and the list live-refilters to winter content.
- **Route rows** show a swatch in the route's own on-map style (solid, or a
  dashed, dotted, or two-color ribbon for dashed routes; the same swatch the
  routes panel uses) plus the name. OSM and custom routes appear together and
  behave identically.
- **Trail rows** show the trail name and the parent route(s) underneath.
- **Tapping a route row** highlights the route on the map. A soft yellow halo
  lifts the route off the map, and the other routes dim. It also pans / zooms
  to its extent,
  collapses the sheet, and shows a floating chip at the top of the map. Tap
  the chip to clear.
- **Tapping a trail row** fits the map to the trail and collapses the sheet.
  The trail's popup then opens on the middle of the trail. A soft yellow glow
  lifts the trail off the map. The finder lists each name once, so a finder
  pick lifts and measures every stretch of that name. A tap on the map is
  narrower: it lifts and measures only the contiguous section of the named
  road or trail under the tap. A section also ends where the lanes change:
  where the trail starts or stops being one-way, or where the rating the lanes are
  colored by changes (the technical rating on an ITRS map, the difficulty and
  the freeride pill on an IMBA map). A fact the glow does not
  hold uniform, such as bike-only access, reads
  "Varies" in the popup. The glow shows what the popup's length covers. If the name runs
  on past the lit section, the row reads as a part of a whole, "Length: 0.4
  of 2.1 mi". The first number is the lit section. The second is the name's
  whole visible length, the finder row's number.
  The row reads "Length shown:" if the map edge cuts that section or the trail.
  The popup closes on the next tap elsewhere. A trail pick clears any highlighted route or place first.
- **One thing at a time.** Picking a new route, trail or place replaces the
  previous one. Everything else stays visible; the highlight only adds
  emphasis.

If no relation is in route mode, the finder lists trails and places only. It
has no Routes section and no Routes chip. On a map with difficulty-mode
relations, a trail row shows the symbol
of the rating that most of the trail's visible length carries. An unrated trail
shows the unrated line instead. If the main rating is carried by freeride
ways, the symbol sits in the orange oval. The row names every rating on the
trail, such as "Easy, More Difficult", then the trail's visible route-mode parents, if
any. If `show_distance` is on, the row also shows the
trail's visible length. Tapping a trail row fits the map to the trail and
opens the trail's popup, as on a routes map.

## Trail difficulty

When `show_difficulty: true`, the map displays IMBA trail difficulty rating
symbols along trail segments. Ratings are read from the `mtb:scale:imba` OSM tag
on individual ways. Segments without this tag show no symbols. This section
describes the default IMBA scale. For `difficulty_scale: itrs`, see
[ITRS ratings](#itrs-ratings).

| Rating | Symbol | Color |
|--------|--------|-------|
| 0 | Circle | White (Easiest) |
| 1 | Circle | Green (Easy) |
| 2 | Square | Blue (More Difficult) |
| 3 | Diamond | Black (Very Difficult) |
| 4 | Double diamond | Black (Extremely Difficult) |
| 5 | Double diamond | Orange (Pro-Only) |

If a way's `mtb:type` list contains `freeride`, its symbol draws inside an
orange oval. Rating 5 keeps its look inside the oval, and its white halo
separates it from the orange. `downhill` does not count. The oval only wraps a
rated way, so an unrated freeride way shows no symbol. The engine reads
`mtb:type` from ways only; a route relation's `mtb:type` does not count. The
tap popup, the key, and the finder show the plain rating name beside the oval
symbol. The only "Freeride" text is the key strip's legend entry, described
below.

The symbols use ski-trail-style iconography. They are always oriented
vertically (not rotated to follow the trail line). On the map, each symbol
sits on a white plate with a soft shadow, like a POI marker's chip. The plate
keeps it readable on a line of its own color, eg: a blue square on a
difficulty-colored blue line. The freeride oval's plate follows the oval's
shape. The toggle appears under "Trails" in the Options overlay as "Difficulty
Symbols". On an ITRS map the row reads "Rating Symbols", since its plates carry
the technical rating and the bike-only ground. The key strip under the row shows while
the toggle is on. First-visit visibility is controlled by
`default_visible` (include `difficulty` to default on; otherwise off). The
rider's choice persists in localStorage (`mtb.difficulty`). If no trail in the
map carries an `mtb:scale:imba` value, the toggle is hidden entirely, since
there is nothing to display. The key strip under the toggle is a two-column
legend. It lists the plain symbol for every rating on the map, whether plain or
freeride ways carry it. If the map has rated freeride ways, a last entry shows
an empty orange oval named "Freeride".
That entry is the only place the app uses the word: everywhere else, the oval
stands for itself next to the plain rating name.

Difficulty symbols only appear on segments of visible trails.
If you hide a trail (for example, by switching season), its difficulty symbols disappear too.

### Difficulty is a way-level tag

The `mtb:scale:imba` tag is read from individual **ways** only. Tags on the
parent **relation** are ignored, including for difficulty-mode coloring.

This matches OpenStreetMap's tagging convention (`mtb:scale:imba` is a per-way
tag) and reflects the reality that real trails often vary in difficulty along
their length:

| Way tag | Relation tag | What renders |
|---|---|---|
| `4` | `2` | Black diamond (4): way value wins |
| (none) | `2` | Nothing: segment is unrated; in difficulty mode it falls back to `default_trail_color` |
| `4` | (none) | Black diamond (4) |

### ITRS ratings

With `difficulty_scale: itrs`, the map reads the International Trail Rating
System ([itrs.bike](https://itrs.bike)) instead of IMBA. It reads two OSM tags
on individual ways and one on nodes. `mtb:scale:itrs:technical_difficulty` is a
way tag and takes 1 to 5. `mtb:scale:itrs:exposure` is a node tag and takes 2
to 4. On an IMBA map, neither tag is read at all.

| Level | Technical difficulty | Symbol | Exposure | Color |
|---|---|---|---|---|
| 1 | Beginner | Circle | Normal injury risk | Green `#72bf44` |
| 2 | Intermediate | Square | High risk of serious injury | Blue `#0080c6` |
| 3 | Advanced | Triangle | Life threatening consequences | Red `#ee3124` |
| 4 | Expert | Diamond | Fatal consequences | Black `#000000` |
| 5 | Extreme | Double diamond | (none) | Orange `#f68b1f` |

The symbols are flat, with no outline, and sit on the same white plate as the
IMBA symbols. The technical rating colors the trail lines and draws the plate
symbol. Exposure never colors a line and never sits on those plates.

ITRS rates exposure for single spots along a trail, typically 5 to 30 m long.
So the map shows exposure where the spot is: an OSM node tagged
`mtb:scale:itrs:exposure`. The node draws as a cliff-edge pictogram in the
level's color on a white card with a tip. The tip touches the node, so the
card says "right here" where a rating plate on the line says "this stretch".
The bike-only yellow backs the difficulty plates only. There is no popup,
as with trail markers.

Levels 2 to 4 draw. Level 1 is dropped, since ITRS draws nothing for it. A
value outside 1 to 4 is dropped with a build note that names the node. The
engine ignores the exposure tag on ways. A node attaches to the trail whose
vertex it sits on. If a node sits on no trail of the map, the build drops it
and says so. Nodes newer than the cached trail geometry need
`--refresh-trails` to attach. The nodes come down with the POI fetch, on ITRS
maps only, so `--refresh-pois` picks up new ones.

The Options overlay has an **Exposure Points** row in the "Trails" section,
under Rating Symbols. It is one On/Off pill. It starts on when
`default_visible` is unset or `all`. If `default_visible` is a list, add
`exposure_points` to it, or the row starts off. While it is on, a
legend lists the levels the map carries by their full ITRS names ("High risk
of serious injury", "Life threatening consequences", "Fatal consequences"),
one per line, closed by the note "(...of a fall off the trail.)". The legend
draws the plate without the map marker's tip. ITRS asks that the names never
be shortened. The row is hidden on IMBA maps and on a map with no exposure
points. The rider's choice is stored per map (`mtb.poi.exposure`). In
`default_visible` and `forced_visible`, the layer name is `exposure_points`.

The tap popup has a **Difficulty** row. The finder's trail rows show the
technical levels only; exposure belongs to spots, and the callouts on the map
say where. The Options key strip for Rating Symbols lists the technical levels
under a "Difficulty" caption.

ITRS marks bike-only trails with a yellow plate (`#ffeb33`) behind the symbol.
A way counts as bike-only when `bicycle` is `yes`, `designated`, or
`permissive`, `foot=no` is tagged, and `horse` is none of those three values.
An absent `horse` tag counts as not allowed. A way with no access tags keeps the white
plate. When any way qualifies, the key strip adds a "Bike-only trail" entry
under an "Access" caption, marked with the yellow plate, and the tap popup has an **Access: Bike only**
row. IMBA maps never paint a plate yellow.

There is no freeride oval on an ITRS map, because ITRS has no freeride
marker. A way's `mtb:type` changes nothing there.

The rating is a way-level tag on ITRS maps too. Tags on the parent relation
are ignored, as described under
[Difficulty is a way-level tag](#difficulty-is-a-way-level-tag).

The names, colors, and symbols are ITRS material, used with permission. They
are not under this project's MIT license. See the
[README credits](../README.md#credits).

### Color modes

Each relation, and each custom route, draws in one of two color modes.

- **Route mode** colors the relation's lanes by route. The color is the
  `relation_colors` entry, else the OSM `colour` tag, else
  `default_trail_color`. `dashed_relations` sets the dash.
- **Difficulty mode** colors ways by their own rating on the map's
  `difficulty_scale`. An unrated way takes the `default_trail_color` look.
  On an ITRS map, the colors follow the technical rating. See
  [ITRS ratings](#itrs-ratings).

`color_by` sets the default mode for every relation. `color_by_route` and
`color_by_difficulty` list the exceptions. Both lists take relation IDs,
super-relation IDs, and custom-route IDs. A super-relation ID fans out to its
child routes. An ID listed directly beats a fan-out from a super-relation.

```yaml
color_by: difficulty
color_by_route: [6157604, 11140515]   # drawn as routes, beside the rating lanes
```

A way draws one lane for each distinct color key among its visible parent
relations. Two route-mode parents give two lanes. A route-mode parent and a
difficulty-mode parent give two lanes, the route's color beside the rating.
Two difficulty-mode parents give one rating lane, because the rating is a tag
on the way.

A map where every relation is in route mode is a routes map. Choose
difficulty mode for a trail system with named trails and `mtb:scale:imba`
tags but no route colors worth keying, such as Copper Harbor. Choose a mix for
a system such as NTN Marquette, where long routes cross a rated trail network.

The bottom-right key lists a row for each route-mode relation and a row for
each rating, with a separate row for the freeride ways of a rating. An
**Unrated** row follows when unrated difficulty-mode ways are visible. The
finder has a Routes section and a Routes filter chip when any relation is in
route mode. Labels show trail names, and the `"routes"` label
mode is offered when any relation is in route mode. The tap popup lists the
way's route-mode parents. The popup's yellow glow lifts the trail it describes and
changes nothing else. On a map tap, that is the tapped section of the trail,
as described under [Trail finder](#trail-finder). If the tapped way has no name, the popup is titled
"Unnamed". The title is muted, since the map does not know what kind of way it
is.

Several config keys depend on the color modes:

| Key | Effect |
|-----|--------|
| `event_mode` | Rejected while any relation is in difficulty mode. Event maps are routes maps. |
| `default_labels` / `forced_labels` | `"routes"` is rejected when no relation is in route mode. |
| `default_labels` | If unset, defaults to `"trails"` when no relation is in route mode. On an event map it defaults to `"routes"`. Otherwise it defaults to `"none"`. |
| `show_trails` | Rejected if `false` when no relation is in route mode. The map then lists trails only. |
| `relation_colors` / `dashed_relations` | Apply to route-mode relations. On a difficulty-mode relation the entry is ignored, and the build warns. |
| `clipped_relations` | Honored. Continuation arrows at the map edge take the lane's key color: the route's color, or the rating's color. The arrow of a single-color dashed route draws without an outline, as its lanes do. Distances for a clipped relation or a truncated trail carry "shown"; the tap popup says "Length shown:". |
| `route_key` | Same meaning: `false` hides the key, Search only. |
| `show_distance` | Gates per-route distances for route-mode relations, per-rating distances for difficulty-mode relations, and per-trail distances. Route distance counts repeated member ways. The other lengths measure the ground once. |

The validator compares only the literal IDs in the lists. It cannot see
a super-relation's children before the fetch, so a child that reaches the wrong
mode through a fan-out is not reported.

## Direction arrows

The map draws direction-of-travel arrows for two reasons:

- The trail is one-way: its way is tagged `oneway:bicycle=*` or `oneway=*` in
  OpenStreetMap.
- The route has a set direction: its relation is tagged `oneway=yes`.

An arrow means "ride this way". All arrows look the same, so their color and
outline carry no meaning.

With nothing selected, a stretch of trail shows arrows only where everything
drawn there agrees on one direction. A tagged one-way trail always shows its
arrows ([one exception](#reversible-is-required-to-pair-with-a-schedule)). They
point the trail's own way, except where the courses of an event map ride it in
reverse (see [Event mode](event-mode.md#direction-arrows)). On a
two-way trail, a stretch shows none where routes disagree, or where a directed
route rides it both ways. A route with no set direction counts as
going both ways there. On an event map, only featured routes count. With
`event_mode.direction_arrows: true`, a one-way trail that no featured route uses
shows none.

Selecting a route shows that route's direction on its own lane. On a directed
route's out-and-back stretch, the arrows point both ways, alternating. A route
with no set direction shows arrows only on its one-way trails, pointing the way
they do with nothing selected. Stretches that
the selected route does not use show no arrows.

A two-way way gets no arrows unless a directed route uses it.
Arrows render as a row of small arrowheads repeating along the line itself at
a constant on-screen spacing (roughly every 80 px at any zoom). Each arrowhead
is rotated to follow the line's local bearing. Arrows are always on where the
layer is visible. With nothing selected, a stretch with parallel route lanes has
one arrowhead row, centered on the lanes, rather than one per route. They're
sized to read as a subtle directional cue rather than compete with the trail
casing. Trail or route name text always draws over them.

The one-way arrows follow the same **per-way** model as IMBA difficulty: the tag
is read from individual ways.

**Directed routes.** A route relation tagged `oneway=yes` is ridden in the order of
its way members. Its arrows say how that route is ridden, not that the trail is
one-way. If it rides a one-way trail against the tag, the trail's arrows show
with nothing selected, and selecting the route shows the route's direction. On an
event map, a featured route's direction can show with nothing selected too (see
[Event mode](event-mode.md#direction-arrows)). A
directed route [drawn by rating](#color-modes) gets no route arrows. See
[Directed routes](osm-mapping.md#directed-routes) for how to map one, and for when
the build draws a tagged route without its direction.

**Tag resolution: on a way, `oneway:bicycle` wins over `oneway`.** This matters on trails
that ride one-way for bikes but allow foot traffic both ways. The
bicycle-specific tag describes the rule that matters; a bare `oneway=*`
(often inherited from non-bike use) is the fallback. Either tag takes the same
accepted values:

| Tag value | What renders |
|---|---|
| `yes` | Arrows along the way's digitized direction |
| `-1` | Arrows along the reverse direction (normalized at build time) |
| `reversible` | Arrows that **must** flip on a schedule (see below) |
| `no` or absent | No one-way arrows |

So a way tagged `oneway:bicycle=yes` renders forward arrows even if its generic
`oneway` is unset. `oneway:bicycle=no` suppresses the one-way arrows even if `oneway=yes`
exists. And `oneway:bicycle=reversible` requires a schedule the same way bare
`oneway=reversible` does.

### Show / hide on a per-map basis

Three keys interact, from outermost to innermost:

1. `show_direction_arrows: false` suppresses arrows entirely: none are placed,
   the toggle is hidden, and the rider cannot surface them. The OSM oneway tags
   stay on features for the finder; only the arrows are suppressed. Use for maps
   that should never show directional indicators.
2. `forced_visible: [direction_arrows]` (the default) forces arrows always-on and
   hides the toggle. Set `forced_visible: []` to force nothing. Subordinate to
   `show_direction_arrows`: if arrows are suppressed there is nothing to force on. Use for safety-critical maps where wrong-way travel on
   flow trails would be dangerous.
3. `default_visible` controls the toggle's initial state when neither list above
   names `direction_arrows`. If `default_visible` is unset, arrows start on.
   An empty list (`[]`) or an explicit list that omits `direction_arrows`
   starts them off instead. Include `direction_arrows` in the list (or use
   `default_visible: all`) to start them on. The rider can flip the toggle,
   and that choice persists.

The default behavior (no keys set) is: arrows allowed and forced on, with
no toggle in Options. Set `forced_visible: []` to bring the toggle back, on at
first visit.

The toggle row also hides when the map has no oneway-tagged trail features and no
directed route, since no arrows would render anyway. This runtime gate is driven by the trails
data itself; it applies regardless of `default_visible` or `forced_visible`,
and no config key controls it.

When the row shows, its help line reads "Shown on one-way trails." If the map has
a directed route, it reads "Shown on one-way trails and along routes with a set
direction." If a direction schedule is in use, "Some reverse by day." follows.

### Direction schedules (day-of-week / date-parity reversal)

Some trail systems are signed as one-way with the direction alternating by day
of week (eg: clockwise Mon/Wed/Fri, counter-clockwise Tue/Thu/Sat) or by
calendar-date parity (one direction on even days, the other on odd). OSM has no
canonical schema for the schedule itself. The framework supplies it via the
single `direction_schedule:` key. The key has two optional parts: a top-level
`reverse_days:` for the system-wide default, and a nested `per_route:` block for
per-relation overrides.

**System-wide schedule.** The common case for parks where every route
alternates on the same days:

```yaml
direction_schedule:
  reverse_days: [tuesday, thursday, saturday]
```

Every route in the map adopts that schedule.

**Per-route overrides.** Set entries only for routes that differ from the
system-wide schedule. An empty `reverse_days: []` opts a specific route out:

```yaml
direction_schedule:
  reverse_days: [tuesday, thursday, saturday]   # default for every route
  per_route:
    12425503:
      reverse_days: [sunday]                    # this route uses a different schedule
    98765432:
      reverse_days: []                          # this route opts out
```

**Per-route only.** Set just the `per_route:` block when there is no system-wide
default and only specific routes have schedules:

```yaml
direction_schedule:
  per_route:
    12425503:
      reverse_days: [tuesday, thursday, saturday]
```

**Super-relation overrides.** A `per_route:` key whose ID is a super-relation
fans out to every child route. This is useful for multi-system maps where a
whole second trail system should not reverse:

```yaml
relations:
  - 12345678                          # primary super-relation
  - 99999999                          # super-relation for "the system across town"

direction_schedule:
  reverse_days: [tuesday, thursday, saturday]   # default
  per_route:
    99999999:
      reverse_days: []                # whole second system opts out
    87654321:
      reverse_days: [tuesday]         # one specific child of 99999999 still reverses
```

Rules:

- Keys under `per_route:` are OSM relation IDs. Each may be a leaf route
  relation or a super-relation; super-relations are auto-expanded to their child
  routes the same way as `relations`.
- The relation serves only as a grouping handle for "the ways under this
  relation share this schedule". It doesn't give the route a direction.
- A [directed route](osm-mapping.md#directed-routes) ignores its schedule, because
  it has the same riding order on every day. If a `per_route` entry gives it
  reverse days, by its own ID or through a super-relation, the build warns that the
  entry is ignored. If only the system-wide `reverse_days:` reaches it, there is no
  warning. On a one-way way that it shares with a scheduled route, the way's
  one-way arrows still flip.
- `reverse_days` lists day tokens. Tokens are case-insensitive and any prefix
  of three or more characters parses (`monday`, `Monday`, and `mon` are all
  accepted). Two parity tokens are also accepted: `even_days` matches even
  calendar dates and `odd_days` matches odd dates. Weekday and parity tokens can
  coexist in one list, and any match triggers reversal.
- A `per_route` entry always wins over the top-level system-wide
  `reverse_days:`. An entry with `reverse_days: []` is the way to opt one route
  out of the default. **An explicit per-child entry always wins over a
  super-relation entry** that would otherwise fan out to that child.
- On a reverse day, a way's arrows rotate 180 degrees when two conditions
  hold. Its resolved oneway value (see
  [Tag resolution](#direction-arrows): `oneway:bicycle` first, `oneway` as
  fallback) is `yes`, `-1`, or `reversible`. And it belongs to a relation
  whose schedule lists today.
- Setting a schedule never makes an untagged way one-way; OSM tagging still
  controls which ways get one-way arrows. The schedule only controls rotation.
- The trail popup follows the schedule, not the tag. If a one-way way belongs
  to a relation with a schedule, the popup reads "One-way (reverses by day)".
  Other one-way ways read "One-way".

### `reversible` is required to pair with a schedule

A `reversible` resolved oneway value (from either `oneway:bicycle=
reversible` or bare `oneway=reversible`) means "the direction is alternating per
ground signage". A way with this tag and no schedule cannot be rendered
correctly: the build would silently pick OSM digitization order, which would be
wrong half the time. The build therefore **fails** if any way resolves to
`reversible` and no schedule covers it. A schedule covers a way via the
top-level `direction_schedule.reverse_days` or a `direction_schedule.per_route`
entry on a parent relation. The error lists each offending way with a clickable
OSM URL and its parent relation IDs, so you can pick where to attach the
schedule. A [directed route](osm-mapping.md#directed-routes) ignores its schedule,
so that schedule covers a way only if every route on the way is directed. If any
ordinary routes share the way, at least one of them needs a schedule too.

If only an ignored schedule covers a `reversible` way, the way has no direction
of its own. The directed routes on it decide its arrows. It shows none where
they disagree or ride it both ways.

By contrast, `yes` and `-1` resolved values have an inherent direction in OSM,
so a schedule for them is optional. Without one they render statically forward;
with one they flip on the configured days.

The day-of-week and calendar date are read from the visitor's local clock at
page load and rechecked every 5 minutes. A tab left open across midnight
stays correct.

## Dash patterns

The `dashed_relations` config supports two formats.

**Simple format**: a `[dash, gap]` array with values in line-width multiples:

```yaml
dashed_relations:
  13213211: [0, 2]  # dots
  55555555: [4, 2]  # long dashes
```

Common patterns: `[0, 2]` dots, `[2, 2]` short dashes, `[4, 2]` long dashes,
`[6, 2]` extra-long dashes.

**Object format**: for more control over cap style and colors:

```yaml
dashed_relations:
  13213211:
    pattern: [4, 2]                  # dash pattern (optional, default [2, 2])
    cap: butt                        # "round" (default), "square", or "butt" line ends
    colors: ["#000000", "#FF0000"]   # two-color alternating dashes
```

| Key | Required | Default | Description |
|---|---|---|---|
| `pattern` | No | `[2, 2]` | `[dash, gap]` in line-width multiples |
| `cap` | No | `"round"` | Line cap style: `"round"`, `"square"`, or `"butt"` |
| `colors` | No | : | One or two CSS colors. One color overrides the route's normal color; two colors produce alternating dash colors (see below). |

Both formats can be mixed in the same config.

A two-color dashed route keeps its casing along the whole line. A single-color
dashed route gets a casing around each dash, so a pale dash still shows on
water or woods. Two kinds of single-color pattern draw with no casing:

- Dots (a dash of `0`).
- A pattern with less than one line width of open space between dashes. The
  casing would fill that space and the line would draw solid. With `cap: butt`
  the open space is the gap. With `round` or `square` it is the gap minus 1
  (see the cap note below), so `[1, 1.5]` with the default cap draws bare.

### Alternating-color dashes

Two colors in `colors` produce dashes of color A interleaved with color B
along the trail. This is useful for trails that share signage from two routes,
hazard stripes, emergency-access markings, or any case where one solid color
isn't enough.

Color A is the dash and color B is what shows in the gap, so pattern sizing
controls the visual proportion directly:

```yaml
dashed_relations:
  12345678:
    pattern: [4, 4]                  # equal dash and gap
    colors: ["#000000", "#ff0000"]   # color A = black, color B = red
    cap: butt
```

| Pattern | colors `[black, red]` produces |
|---|---|
| `[4, 4]` | Equal-width black and red segments |
| `[6, 2]` | Mostly black, with narrow red showing through 2-wide gaps |
| `[2, 6]` | Mostly red, with narrow 2-wide black dashes on top |
| `[0, 2]` (dots) | Solid red line with **black dots** on top (because dash width is 0) |
| `[4, 0]` | Solid black line: no gap means color B never shows |

Pattern values are in line-width multiples, so the absolute size scales
naturally with zoom.

**Cap style interacts with the effect.** With `cap: round` (the default) the
dashes have semicircular ends that bulge slightly past the dash bounds and
visually soften the boundary between A and B. With `cap: butt` the boundaries
are crisp, and each dash is exactly as long as the pattern says. That is
generally what you want for an obvious alternating look. `cap: square` is as
crisp, but like `round` it reaches half a line width into the gap at each end.
With `square` or `round`, a gap of 1 or less closes, and the line draws solid:

```yaml
dashed_relations:
  12345678:
    pattern: [4, 4]
    colors: ["#000000", "#ffffff"]   # crisp black/white hazard stripe
    cap: butt
```

**One color vs. two.** A single-element `colors: ["#ff0000"]` overrides the
route's color entirely (equivalent to setting `relation_colors`) and applies
dashes from `pattern`. Two elements activates the alternating-color path. Three
or more colors are not supported; the build fails validation.

**Interaction with other features.** Alternating-color dashes work with
direction arrows, labels, and the route visibility rules exactly like any other
dashed route. They are *not* compatible with difficulty mode: on a difficulty-mode relation the
`dashed_relations` entry is ignored.

## Trailhead and parking entries

### Trailheads

Trailheads are shown as green "TH" markers by default (configurable via
`trailhead_color`, `trailhead_text_color`, `trailhead_border_color`). Each entry
supports:

| Key | Required | Description |
|---|---|---|
| `name` | No | Display name shown in popup. Defaults to "Trailhead" |
| `coordinates` | Yes | `[longitude, latitude]` |
| `directions_url` | No | Custom directions URL; if omitted, auto-generates based on browser |

**Tip:** If a trailhead has parking, use a single trailhead entry with a
`directions_url` rather than adding both a trailhead and a parking entry at the
same location. Use separate parking entries only for lots that aren't at a
trailhead (eg: overflow parking down the road).

### Trail Hubs

Trail Hubs are *named on-trail intersections*: landmarks riders use for
wayfinding mid-ride ("meet me at the Saddle", "turn right at Bottle
Junction"). Distinct POI type from Trailheads:

- **Visual:** hexagonal "H" chip with the hub's name rendered as a
  permanent inline label below the chip. The hexagonal silhouette reads
  differently from the square TH and P chips at a glance, so riders can
  tell hubs apart even without reading the letter. Default amber/orange
  fill (configurable via `hub_color`, `hub_text_color`, `hub_border_color`).
- **No popup, no directions link.** Riders can't drive to a hub, so a
  "Get Directions" link would only mislead them into routing toward a forest
  junction. The inline name is the entire signal a rider needs.
- **Options toggle:** independent from Trailheads (`Hubs`). Auto-hides
  when no hubs are configured for the map. Hubs default on when
  `default_visible` is unset. An empty list or a list that omits `hubs`
  starts them off instead. The rider's choice persists in localStorage
  (`mtb.poi.hubs`).
- **Search integration:** hubs appear in the Search overlay's POI scope
  alongside trailheads and parking; tap a result to pan and ring-pulse the
  marker (no popup, since there is none).

Each entry supports:

| Key | Required | Description |
|---|---|---|
| `name` | No | Display name shown inline under the on-map chip and in search results. Defaults to "Hub", which defeats the point of a hub |
| `coordinates` | Yes | `[longitude, latitude]` |

Example:

```yaml
hubs:
  - name: "Bottle Junction"
    coordinates: [-87.500, 46.510]
  - name: "The Saddle"
    coordinates: [-87.495, 46.515]
```

### Parking

Parking areas are shown as blue "P" markers by default (configurable via
`parking_color`, `parking_text_color`, `parking_border_color`). Each entry
supports:

| Key | Required | Description |
|---|---|---|
| `name` | No | Display name shown in popup. Defaults to "Parking" |
| `coordinates` | Yes | `[longitude, latitude]` |
| `directions_url` | No | Custom directions URL; if omitted, auto-generates a link based on browser (see below) |

When `directions_url` is omitted, the app auto-detects the browser and generates
the appropriate link:

| Browser | UA identifier | Result |
|---|---|---|
| Safari (any platform) | `Safari` | Apple Maps |
| Chrome on iOS | `CriOS` | Google Maps |
| Firefox on iOS | `FxiOS` | Google Maps |
| Chrome on desktop | `Chrome` | Google Maps |
| Edge | `Edg` | Google Maps |
| Firefox on desktop | `Firefox` | Google Maps |
| Opera | `OPR` | Google Maps |

## About this map block

The Options overlay includes an **About this map** action row (below Share,
Install, and **How to use this map**, when those are visible). Tapping it opens
the map's technical modal, headed "About this map". When `logo:` (or `icon:`
as fallback) is configured, the brand **logo** appears on the right. The body
is a compact details block with one label:value row per fact: **Title** (the
map's title), **Curator**, **App** (the engine version and date), **Map
config** (when this map's curation last changed), **Map data** (data snapshot
date), and an **Offline** diagnostic row. The **More info** links and a
**Credits** section follow. The `about` YAML block is optional; when omitted,
the modal still renders the framework-supplied rows and Credits.

The map's descriptive prose does not live here: it's `welcome.body`, rendered
in the Welcome/Help modal. That modal is the first-visit greeting, reopenable
from the **How to use this map** row. The map is described once, and the
descriptive and technical surfaces stay distinct. `about.description` was the
old home; the validator rejects it with a migration hint.

```yaml
about:
  curator:
    name: "Your Name"
    url: "https://yoursite.example.com"
  links:
    - label: "Trail Association"
      url: "https://example.org"
    - label: "Trail Conditions"
      url: "https://example.org/conditions"
    - label: "Source on GitHub"
      url: "https://github.com/you/your-fork"
```

| Key | Required | Description |
|---|---|---|
| `curator` | No | Single `{name, url}` object rendered as the "Curator" details row, as a hyperlink when `url` is set and plain text otherwise. |
| `links` | No | List of `{label, url}` entries rendered as a bulleted list under a "More info" header: trail-system pages, club pages, a source repo, and so on. YAML order is the render order. |

The framework-supplied rows and sections, always shown:

- **App** row: `v<N> (<date>)`: the engine's commit count as of the last
  commit that touched `templates/` or `scripts/vendor_libs.py`, plus that
  commit's date. The version only advances when the shipped app code or a
  pinned library changes. The row is omitted when
  the build can't consult git (eg: a tarball checkout).
- **Map config** row: `<date HH:MM>`: the newest mtime of the config YAML and
  the per-map assets it references (logo, icon, additional logos, custom-route
  geometry). Moves when the map's curation changes, independently of the App
  version and the data date. A styling/schedule/asset edit is therefore
  visible in About. A `buildDate` value (the same inputs plus the engine
  templates) is still injected into `CONFIG` for the landing page's "Updated"
  line, but is not displayed here.
- **Map data** row: `<date HH:MM>` (`_data_date`). This is the OSM snapshot
  timestamp recorded when the trail data was last actually fetched, or the
  `.osm` file's mtime for local-file maps. It is rendered in the build
  machine's local time.
- **Offline** row: a diagnostic line that always states something a
  troubleshooting user can relay. When the service worker is active, it reads
  "Saved for offline use." or "Saving for offline use, N% done." Otherwise it
  gives an explicit reason offline isn't working:
  "Requires a secure (HTTPS) connection.", "Not supported by
  this browser.", "Not active for this page load." (first visit before the
  worker activates, or a hard refresh), "Status unavailable." (worker didn't
  answer).
- **Credits** section: a "Generated by trailmaps.app Map Generator." line
  (the name links to the engine repo), then one credit line per data source
  and library. OSM, Protomaps, PMTiles (BSD-3-Clause), Material Design Icons, MapLibre GL JS,
  maplibre-gl-lanes, uqr, and SIL Open Font License always appear; Mapterhorn
  and maplibre-contour when terrain is enabled; ITRS when
  `difficulty_scale: itrs`.
  See the framework-level credit list in [`README.md`](../README.md#credits).

Any curator-supplied row or section whose source data is absent is omitted
entirely.

## Logo and icon assets

The framework uses two separate image assets configured via `logo` and `icon`.
They serve different purposes and have different requirements.

### Logo (`logo`)

The logo is displayed as an overlay in the top-left corner of the map and at
the top-right of the **About this map** modal header. At build time the
framework opens the source with Pillow. It picks the binding axis from the
source's aspect ratio, resamples to ~2x the display size with LANCZOS for
retina sharpness, and writes a single normalized `logo.webp` into the output.
Source files can be PNG, WebP, JPEG, or any format Pillow can open. An SVG
source is copied as `logo.svg` instead, and it gets pixel dimensions from its
`viewBox` if it has none. Only `icon:` needs a raster.

| Property | Detail |
|---|---|
| **Purpose** | Map overlay branding; also shown in the About modal header |
| **Map overlay render** | A raster is built to fit a 200x48 px box. The overlay displays it at up to 200x48 px on mobile, and up to 280x64 px on desktop (≥768px). |
| **About modal render** | Inside a 140x56 px box (all screen sizes) |
| **Binding axis** | Wide wordmarks (aspect wider than ~4.17:1, the 200:48 box) land at 200 px wide; square or tall logos land at 48 px tall |
| **Pre-resize target** | Source is resampled to ~2x the render size (max longer side ~400 px on desktop). Never upscaled; smaller sources are preserved. |
| **Recommended source** | At least 2x the expected render size on its long side (eg: 400+ px wide for a wordmark); higher is fine, the framework resizes down |
| **Recommended format** | Any Pillow-readable raster format; output is always WebP |
| **Transparency** | Supported: the logo floats over the map with a subtle drop shadow |

The logo can be any shape: the bounding-box render handles wordmarks, square
badges, and tall marks cleanly. Wide horizontal wordmarks produce the most
brand-prominent result in the top-left overlay.

#### Color guidance

The logo is displayed on top of the map. For best legibility across varying
terrain colors, use dark artwork on a transparent background (eg: a black or
near-black wordmark). Multi-color or photographic logos work too. If you need
to ensure contrast against busy map areas, design them with a built-in outline
or soft background.

If `logo` is omitted but `icon` is set, the icon source is used as the logo
automatically. Square icons render as ~80x80 badges in the overlay and ~56x56
in the About modal. If neither `logo` nor `icon` is set, the engine's bundled
placeholder becomes the icon source and therefore the logo too. The overlay
then shows the placeholder bicycle badge rather than being hidden.

### Dark logo (`logo_dark`)

`invert_logo_dark: true` works well for a plain black mark, but it flips
everything. A colored logo with black text comes out with the colors washed
pale, and a club or sponsor with an official reversed logo would rather you
used that. For those, supply a second file:

```yaml
logo: club-logo.png
logo_dark: club-logo-reversed.png
```

The map shows `logo` on the light color scheme and `logo_dark` on the dark
one, in the top-left overlay and in the About modal. The dark file goes
through the same pipeline as `logo` and is written as `logo-dark.webp` (or
`logo-dark.svg`).

- `logo_dark` needs `logo` set. It doesn't stand in for an `icon` shown as the logo.
- `logo_dark` and `invert_logo_dark: true` together are a validation error. Pick one.
- Draw both files the same shape. If the aspect ratios differ by more than 5%,
  the build warns, as the brand mark would change size when the scheme toggles.
- Favicons, PWA icons, `accent_color: auto`, and social-share previews still
  come from `logo` / `icon` alone.

### Icon (`icon`)

The icon is a single source image used to generate all favicon and PWA icon
variants at build time. It is **also used as the logo source when `logo:` is
omitted**, so a map that only needs a single brand asset can configure `icon:`
alone.

| Property | Detail |
|---|---|
| **Purpose** | Favicons, PWA home screen icon, browser tab icon; logo fallback when `logo:` is not set |
| **Required format** | PNG or WebP |
| **Required dimensions** | At least 256 px on the longer side |
| **Recommended dimensions** | 512x512 or 1024x1024 for best quality at all sizes |
| **Aspect ratio** | Any: non-square sources are auto-padded to square (centered, transparent background) |
| **Transparency** | Supported on most platforms; the Apple touch icon variant is composited onto a white background since iOS does not support transparent home screen icons |

The build generates the following files from the source image:

| File | Size | Notes |
|---|---|---|
| `icons/apple-touch-icon.png` | 180x180 | Composited on white background for iOS |
| `icons/android-chrome-192x192.png` | 192x192 | Android home screen |
| `icons/android-chrome-512x512.png` | 512x512 | Android home screen (Chrome WebAPK) |
| `icons/android-chrome-maskable-512x512.png` | 512x512 | Maskable PWA tile (Android). Content sits in the inner 80% safe zone; the margin bleeds the icon's own field color so it fills any OEM mask shape (circle, squircle, …) |
| `icons/favicon-32x32.png` | 32x32 | Standard browser tab icon |
| `icons/favicon-16x16.png` | 16x16 | Small browser tab icon |
| `favicon.ico` | 16, 32, 48 | Multi-resolution ICO for legacy browsers |
| `icons/safari-pinned-tab.svg` | : | Auto-traced silhouette (requires `potrace`) |
| `icons/site.webmanifest` | : | PWA manifest (`name`/`title` from config). Its `background_color` (the launch-splash field) is set to a full-bleed icon's detected color, defaulting to white for transparent/white-backplate sources |

If a map sets neither `icon` nor `logo`, the engine falls back to a bundled
placeholder icon (`assets/placeholder-logo.png`, a bicycle on the brand green).
Favicons and the PWA manifest are still generated, and the map stays
installable. An explicit `icon:` or `logo:` always takes precedence.

**Tip:** Use a simple, high-contrast design for the icon: it needs to be
recognizable at 16x16 pixels. Avoid fine text or thin lines.

### Additional logos (`additional_logos`)

Secondary brand images, typically an event logo plus one or more sponsor
logos, stacked vertically under the primary logo in the top-left brand mark:

```yaml
logo: club-logo.webp
additional_logos:
  - path: event-logo.svg
    invert_dark: true              # plain dark mark; invert in dark mode
  - path: sponsor-acme.webp
    path_dark: sponsor-acme-reversed.webp   # separate file for dark mode
```

Each entry's `path:` goes through the same pipeline as the primary `logo:`
(raster sources → normalized WebP, SVG sources → dimensioned SVG). Output
files are written as `logo-2`, `logo-3`, … in listed order. Secondaries share
the primary logo's bounding box, rendered a touch smaller, so the stack reads
as one consistently-scaled brand column. Each image still keeps its own aspect
ratio inside that box. `invert_dark:` (default `false`) controls the per-logo
dark-mode auto-invert, the same default as `invert_logo_dark` on the primary.
`path_dark:` names a separate image for the dark color scheme instead, written
as `logo-2-dark`, `logo-3-dark`, … (it works like [`logo_dark`](#dark-logo-logo_dark),
and can't be combined with `invert_dark: true`).

These are display-only. Favicon / PWA icon generation, `accent_color: auto`
derivation, the About-modal image, and social-share previews are all keyed to
the primary `logo:` / `icon:` and ignore this list entirely. Like the primary
logo, the stack is click-through: taps pass to the map underneath.

## Privacy

A generated map is entirely client-side. It sets no cookies, runs no analytics,
loads no third-party scripts, and makes no network calls beyond fetching its own
static files (HTML, CSS, JS, tiles, fonts) from the server you deploy to. Nothing
a visitor does is reported anywhere.

The app stores a small set of UI preferences in the browser's `localStorage`.
Each key is prefixed with the map's `slug` so several maps on one origin stay
independent (for example, `<slug>.mtb.colorScheme`). No key is shared across
maps:

| Key | Value |
|---|---|
| `mtb.seasonMode` | `"summer"` or `"winter"` |
| `mtb.emergencyOn` | Boolean: Emergency overlay on or off |
| `mtb.poi.<kind>` | Boolean per POI category (`parking`, `trailheads`, `hubs`, `features`, `markers`, `toilets`, `drinking_water`, `bicycle_repair_stations`, `exposure`) |
| `mtb.event.group.<name>` | Boolean per [event group](event-mode.md#groups): on or off |
| `mtb.labels` | `"routes"`, `"trails"`, or `"none"` |
| `mtb.difficulty` | Boolean: difficulty symbols on or off |
| `mtb.directionArrows` | Boolean: direction arrows on or off |
| `mtb.currentTrail` | Boolean: Highlight Current Trail row on or off |
| `mtb.colorScheme` | `"light"`, `"dark"`, or `"auto"` |
| `mtb.units` | `"mi"` or `"km"` |
| `mtb.savedView` | JSON: the last map view (center and zoom, plus the selected route, rating, point, trail, or tapped spot if any) and a timestamp. A relaunched map opens on it if it is less than six hours old. A share link wins over it |
| `mtb.fabsLabeled` | Boolean: whether the on-map buttons show text labels |
| `mtb.welcomed` | Boolean: welcome modal already dismissed |
| `mtb.routePanelExpanded` | Boolean: the routes panel's docked state (`true` = expanded key card, `false` = minimized chip). Only set on an explicit rider toggle; the open search overlay is never persisted |

These persist a returning visitor's own choices and are never transmitted. A
visitor can clear them at any time through their browser.

The saved view expires six hours after the last map move.

While Locate is on, the chip that names the trail under the rider is resolved on
the device from the position fix the map already has for the Locate dot.

A share link carries the camera plus an optional highlight, eg: `d/3` for a
rating. Share links carry the technical rating only. An older `d/x2` link, from
when exposure was a rating key, opens with no highlight.

On an event map with [groups](event-mode.md#groups), a link can also name
groups to turn on, as `#groups=<name>,<name>`. A share link names only the
`hidden_groups` that are on. A position link follows as `&share=...`.

The highlight, if any, is one token and its value after the camera, as `#share=<zoom>/<lat>/<lon>/<token>/<value>`. A share link carries at most one:

| Token | Highlights | Value |
|---|---|---|
| `r/` | A route | The route relation ID. A link to a relation that is not in route mode opens with no highlight |
| `d/` | A rating key | The rating (`3`), a freeride rating (`3f`), or `unrated` for ways with no rating |
| `t/` | A trail | The trail name |
| `p/` | A POI, a name group, or a POI category | The finder row's reference |
| `s/` | A tapped spot | The section and anchor point the rider tapped |
| `w/` | Nothing: it opens the map in its winter season | No value. It sits right after the camera, before any highlight token, eg: `<lon>/w/r/<id>`. A link without it opens in summer, unless only winter shows what it highlights. A map with no season switch ignores it |

A link sent with Emergency Access Routes on carries an `e` on the zoom, eg: `#share=14.5e/<lat>/<lon>`, and opens with them on. A link without it leaves the visitor's setting alone, unless only the emergency routes show what it highlights. A map with no emergency routes ignores it.

The map never writes its position to the address bar. The **Share this map**
action builds a position link on demand, and only when the visitor chooses to
share. That path does not involve the server: the position lives only in the
URL the visitor passes along.
