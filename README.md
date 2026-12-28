# trailmaps.app Map Generator

This framework generates static mountain bike trail maps from OpenStreetMap data
and other open data sets. Each map is plain HTML, CSS, and JavaScript. It can
be self-hosted without a database, works offline, and can be installed as a PWA.

A single YAML file describes each map. From it, the build pipeline fetches
trail data from OSM, extracts regional basemap and terrain tiles, bundles every
dependency locally, and emits a complete static site you can deploy anywhere.
The map needs no external tile services or API keys at runtime.

This is the framework that generates most of the maps at
[trailmaps.app](https://trailmaps.app).

## Screenshot
![RAMBA Map as of 2026-Oct-06](docs/screenshots/screenshot_ramba_2026-oct-06.png?raw=true
"RAMBA Map as of 2026-Oct-06") *RAMBA Map as of 2026-Oct-06*

## Map / Generator Features

- Builds standalone static site under `build/<slug>/`, deployable to any HTTP
  server that supports Range requests (Caddy, nginx, Apache).
- A fully installable Progressive Web App. After the first visit, the
  map is usable offline, including PMTiles range requests served from cache.
- Self-hosted basemap tiles (Protomaps), optional terrain hillshade with
  contour lines (Mapterhorn).
- On-map controls: Locate and Options buttons (top-right), plus
  the routes panel (bottom-right):
  - Locate: show the user's position from the device GNSS sensors.
    - While Locate is on, a chip names the trail under the rider, and that
      trail glows blue.
  - Options: toggle labels, color scheme, units, season, and POI layers;
    install the PWA; share the map as a link or a QR code; open About.
  - Routes panel: a collapsible key pairing each route's color with its name
    and stats. Tap a row to highlight that route, or use its Search row to find
    routes, trails, and POIs on the map. For difficulty-mode relations (`color_by:
    difficulty`) the key lists the map's ratings (IMBA or ITRS), and a row highlights
    every trail of that rating.
- Optional per-route distance.
- Trail markers, trailheads, trail hubs, parking, features, toilets, drinking water, and
  bicycle repair stations as configurable POI layers; direction arrows on
  one-way trails and along routes with a set direction; per-route dash patterns; per-trail difficulty symbols on the
  IMBA or ITRS scale (ITRS adds exposure points and bike-only trails).
- Compass heading indicator: on devices with a compass, the Locate dot gets
  a small pointer showing which way the rider is facing. The app reads the device
  compass, falling back to the direction field each GPS fix already carries.
  On iOS this sits behind its own permission prompt, asked once during the
  Locate tap. All readings stay on the device and the app keeps no location
  history.
- Light and dark color schemes; per-map accent color (manual or auto-derived
  from the logo); per-map branding via a logo and icon, plus optional secondary
  event / sponsor logos stacked under the primary.
- Summer and Winter modes, so systems with groomed winter routes can present
  each season's network separately.

## Stack

- [MapLibre GL JS](https://maplibre.org) for vector + raster rendering
  (BSD-3-Clause).
- [PMTiles](https://docs.protomaps.com/pmtiles/) for self-hosted tile delivery
  without a tile server (BSD-3-Clause).
- [Protomaps basemap](https://protomaps.com) for the default vector basemap
  (BSD-3-Clause; built from OpenStreetMap data).
- [Overpass API](https://overpass-api.de/) for fetching OSM trail relations at
  build time.
- Python 3.11 or newer (tested through 3.14) for the build pipeline.

## Quick start

```bash
# Set up the venv (one-time)
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

# Install pmtiles, tippecanoe, and tile-join somewhere in your path.
# See docs/building.md#prerequisites. A go-pmtiles release binary works.

# Build a map
python scripts/build.py configs/example/example.yaml

# Preview locally
python scripts/serve.py build/example
# Open http://localhost:8090
```

This project is developed and run on Linux. macOS should work. Windows is
untested.

The `pmtiles` CLI is a separate Go binary. The Python `pmtiles` package that
`requirements.txt` installs is a different thing and doesn't provide it.

A first-ever build of a new map takes ~5 to 10 minutes (downloads basemap,
terrain, vendor libraries). Subsequent rebuilds with cached data finish in under 30
seconds. See [`docs/building.md`](docs/building.md) for the full pipeline, CLI
flags, and caching behavior.

The build can also be invoked as a package. This lets the caller redirect
output and cache to arbitrary paths without touching the config file:

```bash
python -m map_generator build configs/example/example.yaml \
    --output-dir /tmp/example-build \
    --cache-dir  /tmp/example-cache
```

Both entry points are interchangeable; the package form just forwards flags
to `scripts/build.py`. If you omit `--output-dir` / `--cache-dir`, the build
uses the default `build/<slug>/` and `cache/` layout under the repo root.

## Repository layout

The project runs from a checkout as above; it is not meant to be installed
with `pip install .`. The `pyproject.toml` exists to declare the Python floor,
not to package a distribution. Likewise, the `package.json` is optional dev
tooling, not a build dependency: an ESLint check and a headless boot smoke
test for contributors editing the runtime templates. You do not need Node.js
or `npm install` to build maps
(see [Template lint](docs/building.md#template-lint-contributors-only)).

| Directory | What it is |
|---|---|
| `scripts/` | The engine itself: build pipeline, data fetchers, config validation, and the test suite. Despite the name, this is where the code lives. |
| `map_generator/` | Thin CLI facade for the `python -m map_generator build` form; forwards to `scripts/build.py`. |
| `templates/` | The web app shipped with every generated map (HTML, CSS, JS, service worker), processed at build time. |
| `assets/` | Vendored fonts and sprites, so builds are hermetic. The vendor JS bundles are cached in `cache/vendor/`, not here. |
| `tools/` | Maintainer helpers: deploy wrapper, config cleaner, diagnostics, webfont coverage, and JOSM support files for event relations. See [`tools/README.md`](tools/README.md). |
| `configs/` | Map configs. Only `example/` and `reference/` are tracked; yours stay private (see below). |
| `docs/` | Full documentation, indexed under [Documentation](#documentation). |

## Bring your own configs

The engine itself does not ship any specific trail data. The only configs
tracked in this repo are:

- [`configs/example/`](configs/example/) : a worked example with a small
  config and a logo that is also its icon. Build it as a smoke test, or copy it to
  start a new map. The same folder holds `example-event.yaml` and
  `example-event.osm`, an event map built from an event relation at an
  invented venue.
- [`configs/reference/`](configs/reference/) : the canonical schema
  references. `reference-minimal.yaml` is a terse skeleton for new maps;
  `reference.yaml` is annotated with every supported key.

The `configs/*` glob is gitignored, with explicit exceptions only for
those two folders. Any `configs/<slug>/` you create stays private to your
checkout. To keep your data fully outside this repo, point the engine at a
config anywhere on disk via the positional `config` argument plus
`--output-dir` / `--cache-dir`.

The trailmaps.app maps that originally lived in this repo now live in a
separate private orchestrator that drives this engine as a CLI tool.

## Creating a new basic map with PWA support

1. Map your trails in OpenStreetMap as route relations under a relation or
   super-relation (or pick an existing one). To check whether your trails are
   in one, click a trail on openstreetmap.org with the Query Features tool,
   open the way it lists, and look under "Part of". Follow the relation link:
   the number in `openstreetmap.org/relation/12666899` is the ID you put in
   `relations:`.
   If your trails are only ways, group them into a route relation first. See
   [`docs/osm-mapping.md`](docs/osm-mapping.md#trail-system-structure-relations).
2. Create `configs/<slug>/`. A matching folder and slug is the convention the
   `build_and_deploy.sh` wrapper expects; the engine itself only requires the
   slug to be `[a-z0-9_-]+`. Copy
   [`configs/reference/reference-minimal.yaml`](configs/reference/reference-minimal.yaml)
   into it as `configs/<slug>/<slug>.yaml`. Set `name`, `slug`, and a
   geometry source. Set `title` only if the derived "{name} Map" is wrong. The geometry source is usually `relations:`, a non-empty
   list of OSM relation IDs. Each entry may be a leaf route relation or a
   super-relation. A route-only or event map can use `custom_routes`,
   `event_mode.routes`, or `event_mode.relation` instead. Uncomment and adjust any other keys you want
   to customize.
3. Drop your `logo.<ext>` and `icon.<ext>` source files into the same
   `configs/<slug>/` folder and reference them by bare filename (eg:
   `logo: logo.webp`, `icon: icon.png`). Either key alone is fine; the framework
   uses one as a fallback for the other. The exception is SVG logos: they
   can't be rasterized into icons, so in that case set `icon:` to a PNG/WebP.
4. Run `python scripts/build.py configs/<slug>/<slug>.yaml` to generate the
   output.
5. Deploy `build/<slug>/` to your server. See
   [`docs/deployment.md`](docs/deployment.md) for a recommended Caddy
   configuration and PWA hosting notes.

The annotated reference at
[`configs/reference/reference.yaml`](configs/reference/reference.yaml) explains
every supported key in detail. The terse skeleton at
[`configs/reference/reference-minimal.yaml`](configs/reference/reference-minimal.yaml)
is useful to copy to start a new map.

## Documentation

| Document | What's in it |
|---|---|
| [`docs/configuration.md`](docs/configuration.md) | Full YAML config reference. Every key, every accepted value, and deep dives on route buckets, custom routes, direction schedules, dash patterns, the About / Welcome modals, logo / icon assets, and privacy posture. |
| [`docs/building.md`](docs/building.md) | Build pipeline: prerequisites, CLI flags, the `build_and_deploy.sh` and `clean_config.py` helpers, the data cache, local `.osm` file support, vendor bundling, font trimming, and the project layout. |
| [`docs/deployment.md`](docs/deployment.md) | Hosting the output: Caddy config, service worker update cadence, PWA install behavior by platform, PMTiles Range requests, Open Graph share previews. |
| [`docs/event-mode.md`](docs/event-mode.md) | Event-specific maps (races, group rides). Feature one or more routes prominently while every other route renders as muted context. An event relation in a local `.osm` file can supply the courses, the event's points, zones, and lines. The rider can turn the infield and the course's places on and off. |
| [`docs/osm-mapping.md`](docs/osm-mapping.md) | Mapping and tagging trail systems in OpenStreetMap: the standard tags this renderer reads (route relation `name` / `colour` / `ref` / `oneway`, way-level `mtb:scale:imba` / `mtb:scale:itrs:*` / `oneway`, POI categories), why "tagging for the renderer" is the wrong frame, and practical advice for trail-system mappers. |
| [`docs/troubleshooting.md`](docs/troubleshooting.md) | Common build and runtime issues, and known cosmetic upstream warnings. |

## Privacy

This framework is entirely client-side: there are no cookies, no analytics, no
server-side tracking, and no third-party scripts. The map renders from your own
static server, and all visitor interactions stay in the browser.

The app uses `localStorage` to persist a small set of functional UI
preferences across visits. Each key is prefixed with the map's slug (for
example, `<slug>.mtb.colorScheme`):

- `mtb.seasonMode`: "summer" or "winter"
- `mtb.emergencyOn`: boolean (Emergency overlay)
- `mtb.poi.<kind>`: one boolean per POI category (parking, trailheads, hubs,
  features, markers, toilets, drinking_water, bicycle_repair_stations, exposure)
- `mtb.event.group.<group>`: one boolean per event group (infield, course)
- `mtb.labels`: "routes", "trails", or "none"
- `mtb.difficulty`: boolean (difficulty symbols, IMBA or ITRS)
- `mtb.directionArrows`: boolean (direction arrows)
- `mtb.currentTrail`: boolean (current-trail glow and chip while Locate is on)
- `mtb.colorScheme`: "light", "dark", or "auto"
- `mtb.fabsLabeled`: boolean (text labels on the on-map buttons)
- `mtb.routePanelExpanded`: boolean (routes panel expanded/collapsed)
- `mtb.welcomed`: boolean (welcome modal dismissal)
- `mtb.units`: "mi" or "km"
- `mtb.savedView`: the last map view (center and zoom, plus the selected
  route, rating, point, trail, or tapped spot if any), kept for six hours so a relaunched
  map opens where it was left

The app also writes one flag to `sessionStorage`, which is scoped to one tab. It is the "Map updated" toast flag. The app removes it as soon as it reads it.

Nothing else is stored. No identifiers, no geolocation traces, no analytics
payloads.

## Author

Built and maintained by **Steve Vigneau**
([steve@nuxx.net](mailto:steve@nuxx.net) / [nuxx.net](https://nuxx.net)).

And yes, this was developed using Anthropic's Claude.

## Credits

This project depends on the work of many open-source projects and public data
sources. The in-app About modal of every generated map credits the data sources
and the libraries that ship in the map. The table below lists the main
components, with their licenses and origins.

| Component | Used for | License |
|---|---|---|
| [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors | Trail data, basemap source data | ODbL 1.0 |
| [Protomaps](https://protomaps.com) (basemap tiles + JS) | Self-hosted vector basemap delivery | BSD-3-Clause (code), CC0 + ODbL (data) |
| [Mapterhorn](https://mapterhorn.com) | Terrain tiles, built from about 150 open elevation sources (eg: USGS 3DEP, Copernicus GLO-30) | Varies by source: public domain for the USGS data, CC BY 4.0 and similar elsewhere. See [its source list](https://mapterhorn.com/attribution) |
| [MapLibre GL JS](https://maplibre.org) | Vector + raster map rendering | BSD-3-Clause |
| [maplibre-contour](https://github.com/onthegomap/maplibre-contour) | In-browser contour lines from the terrain tiles | BSD-3-Clause |
| [maplibre-gl-lanes](https://github.com/c0nsumer/maplibre-gl-lanes) | Routes that share a path drawn as ordered parallel lanes | MIT |
| [uqr](https://github.com/unjs/uqr) (Anthony Fu, from [Project Nayuki's QR Code generator](https://github.com/nayuki/QR-Code-generator)) | QR code for the share link, encoded on the device | MIT |
| [PMTiles](https://github.com/protomaps/PMTiles) | Single-file tile archive format and JS reader | BSD-3-Clause |
| [Material Design Icons](https://pictogrammers.com/library/mdi/) (Pictogrammers) | UI iconography (inline SVG) | Apache 2.0 |
| [ITRS, International Trail Rating System](https://itrs.bike) (Mischa Crumbach and Edoardo Melchiori) | Level names, colors, and symbols on maps with `difficulty_scale: itrs` | CC BY-NC-ND 4.0 with a CC+ agreement, used with permission |
| [SIL Open Font License](https://openfontlicense.org/) | Map label fonts (Noto Sans via Protomaps) and the self-hosted Inter UI webfont | OFL 1.1 |
| [Pillow](https://python-pillow.org/) | Build-time icon and logo image processing | HPND |
| [PyYAML](https://pyyaml.org/) | YAML config parsing | MIT |
| [requests](https://requests.readthedocs.io/) | HTTP client for Overpass fetches | Apache 2.0 |
| [shapely](https://shapely.readthedocs.io/) | Geometry operations for the generated basemap lines, and a dependency of mapbox-vector-tile | BSD-3-Clause |
| [pyclipper](https://github.com/fonttools/pyclipper) | Dependency of mapbox-vector-tile | MIT |
| [mapbox-vector-tile](https://github.com/mapbox/mapbox-vector-tile-py) | Vector tile parsing in build scripts | BSD-3-Clause |
| [potrace](http://potrace.sourceforge.net/) (optional) | Safari pinned-tab SVG generation | GPL 2.0 |
| [go-pmtiles](https://github.com/protomaps/go-pmtiles) | PMTiles CLI for tile extraction | BSD-3-Clause |

The ITRS names, colors, and symbols are not under this project's MIT license.
They carry ITRS's own terms, and this project uses them with permission. The
MIT license covers the code. If you build a map with `difficulty_scale: itrs`,
the About modal credit line must stay: "The ITRS - International Trail Rating
System is used with permission from Mischa Crumbach and Edoardo Melchiori."

Every built map carries the full license texts of its bundled JavaScript
libraries and UI icons in `vendor/LICENSES.txt`, beside the libraries. The About modal names each
library and its license but does not link the file. The texts live
in `assets/licenses/`.

If you re-deploy this framework, please preserve the in-app About modal credits
unchanged: every component above earned its place by either being free
infrastructure (Overpass), donated public data (OpenStreetMap, USGS), or
thoughtful open-source work (everyone else).

## License

This project is licensed under the [MIT License](LICENSE). The table above
describes the licenses of its dependencies and data sources, not of this
project itself. The only GPL item (potrace) is an optional external tool
invoked at build time. It is never linked or redistributed.
