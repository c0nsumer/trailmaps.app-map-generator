# Building

How the build pipeline works, the CLI flags it accepts, the caching
behavior you can rely on, and the tools that wrap it for everyday
use. Everything in this document runs on your local machine. For
hosting the output, see [`deployment.md`](deployment.md).

## Contents

- [Prerequisites](#prerequisites)
- [Building a map](#building-a-map)
- [Build options](#build-options)
- [Local preview](#local-preview)
- [Convenience wrapper: build_and_deploy.sh](#convenience-wrapper-build_and_deploysh)
  - [Template lint (contributors only)](#template-lint-contributors-only)
- [Validate a config without building](#validate-a-config-without-building)
- [Re-aligning a production config: clean_config.py](#re-aligning-a-production-config-clean_configpy)
- [Data cache](#data-cache)
- [Local .osm file support](#local-osm-file-support)
- [Vendor bundling](#vendor-bundling)
- [Font trimming](#font-trimming)
- [Project structure](#project-structure)

## Prerequisites

- Python 3.11 or newer (tested through 3.14) with
  `pip install -r requirements.txt`. Versions are pinned for
  reproducible builds; see the file header for upgrade notes.
- [`pmtiles`](https://github.com/protomaps/go-pmtiles) CLI, a Go binary.
  Download the one for your platform from the
  [go-pmtiles releases](https://github.com/protomaps/go-pmtiles/releases)
  and put it on your PATH (eg: `~/.local/bin`). If you have a Go toolchain,
  `go install github.com/protomaps/go-pmtiles/cmd/pmtiles@latest` works too.
  It puts the binary in `~/go/bin`, which the build also checks if the
  binary isn't on your PATH. The Python `pmtiles` package in
  `requirements.txt` is a different thing and doesn't provide this CLI.
  The versions tested here are pmtiles 1.31 and tippecanoe 2.53.
- [`tippecanoe`](https://github.com/felt/tippecanoe), which also
  provides `tile-join` and `tippecanoe-decode`. The build needs all
  three to generate the basemap's path, service-road and minor-street
  lines, its shoreline, and its river funnels.
  - Debian and Ubuntu: `apt install tippecanoe`
  - macOS: `brew install tippecanoe`
  - If they are not installed, the build stops with an error.
- The [Protomaps basemap assets](https://github.com/protomaps/basemaps-assets/releases)
  (fonts + sprites) are already in `assets/`. No setup step is needed.
- Optional: [`potrace`](http://potrace.sourceforge.net/) for Safari
  pinned-tab SVG icon generation.
  - macOS: `brew install potrace`
  - Linux: `apt install potrace`
  - Other systems: download from
    [potrace.sourceforge.net](http://potrace.sourceforge.net/#downloading)
  - If not installed, the build skips `safari-pinned-tab.svg` with a
    warning. Everything else works normally.
- Optional, contributors only: Node.js for the template lint (see
  [Template lint](#template-lint-contributors-only)). **Not needed to
  build maps.** The `package.json` at the repo root is dev tooling,
  not a build dependency. There is no JS build step.

## Building a map

```bash
# Create and activate virtual environment
python3 -m venv .venv
source .venv/bin/activate

# Install Python dependencies
pip install -r requirements.txt

# Build the example map (first run fetches all data)
python scripts/build.py configs/example/example.yaml

# Preview locally
python scripts/serve.py build/example
# Open http://localhost:8090
```

A first-ever build of a new map takes ~5 to 10 minutes (downloads
basemap, terrain, vendor libraries). Subsequent rebuilds with cached data
finish in under 30 seconds.

## Build options

```bash
python scripts/build.py configs/example/example.yaml                 # Full build (uses caches)
python scripts/build.py configs/example/example.yaml --refresh        # Re-fetch all remote data (OSM, basemap, terrain)
python scripts/build.py configs/example/example.yaml --refresh-trails # Re-fetch trail data from OSM
python scripts/build.py configs/example/example.yaml --refresh-pois   # Re-fetch POI data from OSM
python scripts/build.py configs/example/example.yaml --no-terrain     # Skip terrain tile generation
python scripts/build.py configs/example/example.yaml --no-basemap     # Skip basemap extraction
python scripts/build.py configs/example/example.yaml --dry-run        # Validate + print the plan, write nothing
python scripts/build.py configs/example/example.yaml --verbose        # Print the full build log
```

Remote data never updates on its own. The build uses cached
responses regardless of age, so an unflagged rebuild is fully
offline and reproducible. Picking up OSM edits always takes an
explicit `--refresh` flag. Config edits still trigger the relevant
re-fetch automatically: changed relation IDs re-fetch trails, a
changed bbox re-extracts tiles.

- `--refresh` re-fetches all of this map's remote data: trails and
  POIs from Overpass, plus basemap and terrain tiles. It bypasses
  the cached Overpass responses. Other maps' shared-cache entries
  are untouched.
- `--refresh-trails` re-fetches trail data from Overpass. Useful when
  you want to refresh trail geometry or pick up an OSM edit.
  YAML-only changes never need it: per-route style overrides
  (`dashed_relations`, `relation_colors`, `winter_relations`,
  `summer_relations`, `color_by_route`, `color_by_difficulty`,
  `custom_routes`, `event_mode.routes`,
  `event_mode.featured`, `event_mode.background_style`) flow
  through every build's enrichment pass automatically.
- `--refresh-pois` re-fetches OSM POI data (guideposts, toilets,
  drinking water, bicycle repair stations, attractions, and on ITRS maps the
  exposure points) from Overpass. On an ITRS map, an exposure point on no map
  trail is dropped with a build note. Nodes newer than the cached trail geometry
  also need `--refresh-trails`. YAML-only changes
  never need it: `parking:`, `trailheads:`, `event_mode.pois`,
  and the related color overrides flow through `fetch_pois.py` on
  every build automatically.
- `--no-terrain` and `--no-basemap` skip the corresponding tile
  extraction steps. Useful for faster rebuilds when only templates or
  config options have changed.
- `--dry-run` validates the config and prints what would be fetched and
  generated, then exits: no Overpass calls, no tile downloads, no file
  writes.
- `--output-dir DIR` and `--cache-dir DIR` redirect the build output and
  the data cache away from the repo-relative `build/<slug>/` and `cache/`
  defaults. The package form (`python -m map_generator build …`) forwards
  both unchanged.
- `--no-minify` and `--no-precompress` opt out of the default-on
  minification and `.gz`/`.br` precompression for fast local iteration.
  A `--no-precompress` build also deletes the sidecars left by an earlier build.
  Leave both on for deploys (see [Building unminified output](#building-unminified-output-for-local-debug)).
- `--quiet` suppresses step and progress output. Only warnings and
  errors remain.
- Color marks the `warn:`, `error:` and `note:` prefixes and the OSM data
  notes heading. It appears only when stdout is a terminal. Set `NO_COLOR`
  to turn it off, or `FORCE_COLOR` to keep it in a log viewer that renders
  ANSI. Piped or captured output is always plain text.
- `--verbose` prints the full build log. It adds the per-relation
  listing, every file written, the cache file behind each Overpass
  response, and the final table of output files. It does not replay
  the `pmtiles` progress bar, which prints only if an extract fails.
  The default output condenses these into one line per stage. `--quiet`
  and `--verbose` cannot be combined.

### Reading the build output

By default, the build prints one line per pipeline stage, plus every
note, warning, and error. A cached rebuild looks like this:

```
Building RAMBA Trails Map → build/ramba
  Trails: 14 relations → 494 features (cached 8h ago)
  POIs: 15 features (cached 8h ago)
OSM data notes
    2 possible unconnected way pairs
    4 relations with no colour
    details: cache/osm_diff/ramba/data-notes.md
  Basemap: paths regenerated (1.2 MB)
  Terrain: extracted from Mapterhorn (3.1 MB)
Built in 38s: 8.8 MB
```

The final size counts only what a deploy ships. It leaves out the
`.gz` and `.br` sidecars and the build-only files (`.sig`,
`trails.src.geojson`).

Each stage line says where its data came from. "cached 8h ago" means
the build read a cached Overpass response of that age. "fetched" means
it queried Overpass. Basemap and terrain lines say whether the build
reused the existing file, regenerated it, or skipped it.

Network activity always stays visible: Overpass queries, retries, and
vendor library downloads print their own lines. Notes that a default-on
layer has no data (for example, `show_hubs` is on but no hubs are
defined) print only with `--verbose`.

The basemap extraction automatically detects the latest available
[Protomaps planet build](https://maps.protomaps.com/builds/), so
there's no URL to update by hand. To override this, set the
`PROTOMAPS_PLANET_URL` environment variable.

### Reviewing what an OSM refresh changed

A build re-fetches trail data on an explicit `--refresh` /
`--refresh-trails`, or automatically when the config's relation IDs or
bbox changed. Any such build compares the new data against the previous
snapshot and prints a summary:

```
OSM data diff vs previous snapshot
    routes added: 1
    trails renamed: 2
    tag changes: 4
    ways 128 → 130, total length 15.73 mi → 15.86 mi (+0.13 mi)
      ~ trail Easy Option (old name) → Easier Option (3 ways)
```

The build writes the full report to
`cache/osm_diff/<slug>/last-refresh.md`, overwriting it each refresh.
The report lists routes added, removed, renamed, recolored, or
reseasoned; routes that start or stop being
[directed](osm-mapping.md#directed-routes), and directed routes whose riding
direction changed; trails added, removed, or renamed; per-way `mtb:scale:imba`,
`mtb:type`, and `oneway` changes (plus `mtb:scale:itrs:technical_difficulty`
and bike-only status on ITRS maps) with `openstreetmap.org/way/<id>` links;
and per-trail length changes. The previous snapshot itself is kept beside
it as `trails.prev.geojson`.

Both live under the cache directory, never under `build/<slug>/`, so there is
no chance of an internal file reaching a deploy.

Two things the diff deliberately does not do:

- **It never diffs merged features.** `merge_consecutive_ways` fuses
  consecutive ways sharing a `(relation membership, name, mtb:scale:imba,
  resolved oneway, freeride)` signature, so a way that merely gains a rating
  moves between features. Freeride is true when the way's `mtb:type` list
  contains `freeride`, so consecutive ways only fuse when they agree on it. A
  way that gains or loses `freeride` reports as an `mtb:type` change. On an
  ITRS map the signature also carries the ITRS technical rating and the bike-only
  flag; an IMBA map's signature carries neither, so tags it does
  not draw never re-segment it. Under a directed route, ways also only fuse where
  every directed route that uses them rides them one after the other on every
  pass. The diff keys on OSM way IDs, which survive
  the merge. The ITRS technical rating reports
  under its OSM key. Bike-only reports as "" to "bike-only" under the label
  `bicycle/foot/horse`. A snapshot from before those fields existed reports no
  change for them. A one-tag edit therefore reports as one tag change rather than
  wholesale churn.
- **It never reports moved vertices.** Contributors nudge geometry constantly.
  Length is the only geometry signal, apart from direction. A one-way trail that
  was turned around, or a directed route that is now ridden in another order,
  changes no length, so the diff checks for both. A directed route's change reads
  ``direction: `previous` → `reversed` ``, or `changed` for any other new riding order. A
  route that becomes directed reads `directed: no → yes`. Per-trail changes under 20 m are
  treated as noise, so real extensions and truncations aren't buried.

Nothing here needs a flag, and nothing changes when no re-fetch happens.
A first build has no previous snapshot and reports nothing.

### OSM data notes

Every build also audits the OSM data for genuine gaps and writes
`cache/osm_diff/<slug>/data-notes.md`. It prints only when it finds
something, so an unremarkable build stays quiet:

```
OSM data notes
    3 possible unconnected way pairs
    3 named trails with no difficulty rating
    3 relations with no colour
    1 relation with a way listed more than once
```

This is **not** a "make the render look better" checklist.
[Mapping for this framework](osm-mapping.md) is explicit that adding tags to
manipulate a renderer degrades the dataset for every other consumer.
Every check therefore has to stand on its own as a data problem. What
that rules out:

- **Unnamed ways are never flagged.** Connectors and spurs are legitimately
  nameless, and "name it so a label appears" is the anti-pattern itself.
- **Missing difficulty ratings are only reported on maps with *partial*
  coverage.** If nothing on the map is rated, nobody has tagged difficulty
  there. Listing every named trail would be asking for tags purely so this
  renderer has something to draw. (The Difficulty control auto-hides on such
  maps anyway.) The list reads the map's own scale: `mtb:scale:imba` on an IMBA
  map, `mtb:scale:itrs:technical_difficulty` on an ITRS map. An out-of-range
  value like `mtb:scale:imba=7` is always reported, because that's wrong on its
  own terms. The checks cover every rating key the fetch read, under the
  section title "Out-of-range rating values".
- **Parking, trailheads, and hubs are never checked for distance from a
  trail.** They are curator-placed, and being off-trail is the point of a
  parking lot. Only guideposts and emergency-access points, which are
  definitionally on the trail, get the distance check.
- **`oneway:bicycle` coverage is not checked**, although it would be useful.
  The snapshot stores the resolved `oneway` value, so which tag it came from
  isn't recoverable without changing what `fetch_trails` emits. Better to omit
  a check than imply coverage that isn't there.

The most valuable check is **possible unconnected ways**: two of a route's ways
ending within 10 m of each other without sharing a node, so they look joined
but aren't. It breaks routing for every consumer of the data. Each finding links to
the spot on openstreetmap.org. Ordinary branch junctions share a node exactly and
are excluded, so the check stays quiet on healthy data.

The **relations that list a way more than once** check lists every route
relation with a repeated member, with a link to each repeated way. A relation
describes the signed route, so each way normally appears once. An out-and-back
event course lists a way twice on purpose. Such a course appears in this list
on every build. Every other repeat is usually a mapping error.
To list the repeats from every built map in one worklist, run
`python tools/list_repeated_members.py`.

The audit reads the pre-enrichment snapshot, so custom routes (not OSM's to
fix) never reach it.

Each audit also writes `cache/osm_diff/<slug>/data-notes.json` next to the
markdown. It holds the slug, the finding total, the console summary lines
verbatim, a per-check count, and the relation and way ids behind the
repeated-member check. A clean map writes it too, with a total of
zero. An orchestrator that builds many maps in one run can read each file
after its engine call and print one aggregated block at the end.

Flags can be combined: `--refresh-trails --no-basemap --no-terrain`
re-processes trail data and rebuilds templates without touching
tiles.

### Expected build times

- First-ever build of a new map: 5 to 10 min (downloads basemap,
  terrain, vendor libraries).
- Re-build with cached data, no `--refresh`: under 30 seconds.
- `--refresh` on a large map: 10 to 20 min.

If a build takes much longer, the slowest steps are usually terrain
extraction (Mapterhorn HTTP fetches over a wide bbox) and Overpass
(depends on relation size + Overpass server load).

## Local preview

A development server with HTTP Range request support lives at
`scripts/serve.py`:

```bash
python scripts/serve.py build/example
# Open http://localhost:8090 (change the port with --port/-p)
```

This is the fastest way to test changes without a production deploy.
The server listens on all interfaces, so a phone on the same network can
open it at this machine's address.
That's plain HTTP on a LAN address, though, and browsers only allow
geolocation, service workers, and PWA install on HTTPS or on `localhost`.
So the phone shows the map, but Locate, offline use, and Install don't
work, and the error Locate shows may blame permissions. To test those,
deploy to an HTTPS host (see [`deployment.md`](deployment.md)).
The server honors Range requests properly so PMTiles work end-to-end.

## Convenience wrapper: build_and_deploy.sh

`tools/build_and_deploy.sh` is a convenience wrapper for the common
SSH/rsync deploy workflow. It validates every config first. It then
builds via `scripts/build.py` and `rsync`s each map to a remote
host. It is one of several ways to deploy. If you deploy via
a different mechanism (S3, Netlify, GitHub Pages, manual upload),
run `python scripts/build.py <config>` directly and ship the
resulting `build/<slug>/` tree. The output is production-quality by
default, with no flag needed: minified `app.js` / `style.css`, a
content-hashed service worker, and a trimmed font set. See
[`deployment.md`](deployment.md) for recipes targeting other
static hosts.

Run `./tools/build_and_deploy.sh --help` for full usage. Common
patterns:

```bash
# Build and deploy every map under configs/ (excluding configs/example/ and configs/reference/)
./tools/build_and_deploy.sh

# Build and deploy a subset
./tools/build_and_deploy.sh example northpark

# Build but skip deploy
./tools/build_and_deploy.sh --build-only example

# Re-fetch all data and rebuild
./tools/build_and_deploy.sh --refresh example

# Pass extra flags through to build.py
./tools/build_and_deploy.sh example -- --no-basemap --no-terrain
```

The script reads the deploy destination from the
`TRAILMAPS_DEPLOY_DEST` environment variable. Set it in your shell rc
once:

```bash
# in ~/.zshrc or ~/.bashrc
export TRAILMAPS_DEPLOY_DEST=user@host:/var/www/your-maps
```

Day-to-day runs then need no extra flags. Override per run with
`--dest <ssh-path>`. If neither the env var nor `--dest` is set, the
script errors out with a clear hint rather than shipping to a wrong
or empty target.

See [`tools/README.md`](../tools/README.md) for the full option table.

### Building unminified output for local debug

The default build path produces minified `app.js` and `style.css`
(faster page loads, smaller cache footprint). If you need readable
output for in-browser debugging:

```bash
# Direct: produces unminified output in build/<slug>/
python scripts/build.py configs/<slug>/<slug>.yaml --no-minify

# Through the wrapper (rare; usually you'd call build.py directly):
./tools/build_and_deploy.sh --build-only <slug> -- --no-minify
```

The original `app.js` / `style.css` sources under `templates/`
are unminified in the repo, so most debug work is on those rather
than on the build output anyway.

### Template lint (contributors only)

The runtime templates (`templates/app.js`, `templates/sw.js`) are
plain JavaScript with no build step, so nothing ever compiles them.
A reference to an identifier that doesn't exist parses fine, ships
silently, and throws at runtime. (Say, a refactor removed a helper
another code path still calls.) One runtime exception can take out
the whole app boot. An ESLint pass catches that class of mistake
statically. It runs `no-undef` and a few rules of the same kind (a
duplicate key, unreachable code, a `let` read above its declaration
in the same scope).

This is optional dev tooling for people editing the templates. It is
**never required to build maps**, and the Python test suite passes
without it.

```bash
# One-time setup (either package manager works)
corepack pnpm install    # or: npm install

# Run it
corepack pnpm lint       # or: npm run lint
```

Once installed, it also runs automatically as part of
`python -m pytest scripts/tests/` (via `test_eslint.py`). On machines
without Node.js or without the install step, that test skips cleanly.
The rule set is deliberately minimal (bug rules only, configured in
`eslint.config.mjs`), so it never argues about style. `CONFIG` and
`SW_CONFIG` are declared there as known globals because the build
injects them into the templates at build time.

A second test, `scripts/tests/test_boot_smoke.py`, boots the built example
map in headless Chromium. It fails on any uncaught page error or console
error, and it checks that the route panel, the Options button, and the
finder rows appeared. This catches an exception inside the `style.load`
handler, which lint cannot see and which silently stops the rest of boot.
The test skips if Node.js, `node_modules/playwright-core`, or a Chromium
that Playwright already cached under `~/.cache/ms-playwright` is missing.
It never downloads a browser. Set `TRAILMAPS_CHROMIUM` to use a specific
executable. The same one-time `corepack pnpm install` installs
`playwright-core`.

A third, `scripts/tests/test_runtime_behaviors.py`, drives that same build
through the behaviors only a browser can check. It covers Android Back and
Escape closing one layer at a time, dimmed markers across a light/dark
switch, the off-screen arrow's flight, Search in a very short
window, and the toast's close button. It skips under the same
conditions, and adds about half a minute to the test run.

Two more run the map as a deploy ships it. `scripts/tests/test_offline_update.py`
is the only test that runs the service worker. It walks a first visit, a
visit with no network through a link carrying `?utm_source=`, an update
that applies by itself, an update taken from the toast's Reload, and a
Reload tapped before the new build has downloaded. It takes about 45
seconds. `scripts/tests/test_production_boot.py` boots a minified build
with real basemap and terrain archives in light and in dark. It fails on a
failed request, a content security policy refusal, or a map that did not
draw. It needs the archives a full build of the example leaves in
`build/example`, and skips without them.

Both run in Chromium by default. `TRAILMAPS_BROWSER=webkit` runs them in
Playwright's WebKit, the closest thing to Safari on Linux. Install it once
with `node node_modules/playwright-core/cli.js install webkit`, then
`sudo node node_modules/playwright-core/cli.js install-deps webkit` for
its system libraries.

The browser tests are most of the suite's run time. They carry the
`browser` marker, so `python -m pytest scripts/tests/ -q -m "not browser"`
is the quick run for a change that cannot reach the built page. Run the
whole suite before committing.

## Validate a config without building

```bash
./tools/build_and_deploy.sh --validate-only          # all configs
./tools/build_and_deploy.sh --validate-only example    # just one
```

Or invoke the validator directly:

```bash
python scripts/validate_config.py configs/example/example.yaml
```

Validation is fast and catches every YAML / value error in one pass
before any expensive fetch or build work starts. The validator
checks:

- Top-level key spelling against `KNOWN_KEYS`, and nested-dict keys
  against each block's allowed set (both suggest close matches for
  typos).
- Value types and allowed enums (`default_labels`, `color_by`,
  `default_color_scheme`, `reverse_days` tokens, etc.).
- Asset file existence (`logo:`, `icon:`, `osm_file:`,
  `custom_routes[].geometry`).
- Custom-route bucket sanity (at least one of summer / winter /
  emergency must be true; ID must not collide with any OSM relation
  ID in the config).
- Slug format: must match `[a-z0-9_-]+`.

## Re-aligning a production config: clean_config.py

Production configs accumulate cruft over time as they're maintained
by hand: keys reordered, comments edited, sections renamed, drift
from the template's structure. `tools/clean_config.py` produces a
sibling `<input>-cleaned.yaml` that adopts the canonical template's
structure (section dividers, key ordering, default-value
documentation comments). It preserves every value the production
file explicitly set.

```bash
# Default template (configs/reference/reference-minimal.yaml)
python tools/clean_config.py configs/example/example.yaml

# Custom template (e.g. the verbose annotated reference)
python tools/clean_config.py configs/foo/foo.yaml \
    --template configs/reference/reference.yaml
```

The original file is never modified. Review the cleaned output and
swap it in manually when satisfied. See
[`tools/README.md`](../tools/README.md) for behavior and
output-formatting notes.

## Data cache

The build pipeline caches Overpass API responses in the `cache/`
directory to avoid redundant network requests. For when cached data
is re-fetched, see [Build options](#build-options).

Each successful build records the cache entries it used in
`cache/manifests/<slug>.json`. When a config change makes one of a
map's own entries obsolete (for example, an edited relation list
produces a new Overpass query), the next build deletes the stale
entry and logs it. Entries used by other maps are never touched.

### Checking cache age

Every build prints the age of the cached data it used on the Trails
and POIs lines. With `--verbose`, it also logs the date, age, and file
of each cached response:

```
Using cached response (2026-04-07 22:45, 2d ago): cache/overpass_798bc0f14a88.json
```

You can also check cache ages manually:

```bash
ls -la cache/
```

### Refreshing cached data

To update the cached OSM data (for example, after trail edits in
OpenStreetMap), pass `--refresh`, `--refresh-trails`, or `--refresh-pois`.
[Build options](#build-options) explains each flag.

The trails base (the merged ways before enrichment) carries a format number,
`TRAILS_BASE_FORMAT`, which is 9 now. Version 4 added the ITRS rating fields.
Version 5 added `bike_only` and limited all three to ITRS maps. Version 6
took `direction_schedule` out of the trails fingerprint, since the fetch never
reads it. Version 7 moved the format number out of the fingerprint and onto
its own line of the `trails.src.geojson.sig` sidecar. A build that finds an
older base re-derives it from the cached Overpass data, so a format bump needs
no refetch. That re-derive leaves the OSM diff report alone, so the report
still describes the last real refresh. Version 8 stopped reading the way tag
`mtb:scale:itrs:exposure`, so exposure no longer splits or merges features.
Version 9 made way merging start each chain from the lowest way id, so the
merged lines and their direction come out the same on every fetch.

The map's `difficulty_scale` is part of the trails fingerprint. If you flip it
between `imba` and `itrs`, the next build re-derives the trails base offline
from the cached data. No refresh flag is needed, because the ITRS way tags come
down with every fetch.

To refresh trail data without touching tiles:

```bash
python scripts/build.py configs/example/example.yaml --refresh-trails --no-basemap --no-terrain
```

### When trails change

If you edited OSM (a new trail, a changed tag), wait a few minutes for
Overpass to catch up. Then run the build with `--refresh-trails`:

```bash
python scripts/build.py configs/<slug>/<slug>.yaml --refresh-trails
```

That queries Overpass again for the trails and regenerates the basemap's path
lines. It doesn't re-download the basemap or terrain tiles. If you changed
POIs (guideposts, toilets, etc), add `--refresh-pois`. `--refresh` re-fetches
everything, tiles included, and is rarely needed. Then upload `build/<slug>/`
again. Riders are offered the update the next time they open the map.

Keep `cache/` and `build/` between builds. A build on another machine starts
with an empty cache and downloads everything again.

### Build and data dates

The About modal shows the App version date, the Map config date, and
the Map data date, so visitors can see how current the trail information
is.

## Local .osm file support

Instead of fetching data from the Overpass API, you can build maps
from a local `.osm` XML file. This is useful for:

- Non-public trail data maintained locally in JOSM.
- Offline map generation without internet access (see the note below).
- Testing edits before uploading to OpenStreetMap.

Add `osm_file` to your config. The path resolves relative to the
config's directory. A bare filename like `osm.osm` picks up the
file sitting next to the YAML:

```yaml
# configs/mytrails/mytrails.yaml
osm_file: osm.osm              # resolves to configs/mytrails/osm.osm
relations: [12345678]          # omit if event_mode.relation supplies the routes
```

The `.osm` file must contain every entry in `relations`, all of their
child relations (when any entry is a super-relation), every member
way, and all referenced nodes with coordinates. This is the default
when saving from JOSM.

Trails and POIs then come from the file, with no Overpass queries. The
basemap and terrain tiles still download on the first build. After that,
rebuilds are offline. For a build with no network at all, add
`--no-basemap --no-terrain`.

If you save the `.osm` file, the next build re-reads it. You don't need
`--refresh-trails`, as the build notices the file's new size or
modification time.

All other config options (`clipped_relations`, `winter_relations`,
`summer_relations`, `emergency_access_relations`, `dashed_relations`,
etc.) work the same way: they reference IDs found in the file instead
of Overpass.

Objects you haven't uploaded have negative IDs in JOSM. Use them as they
are (eg: `relations: [-100]`). JOSM can renumber them when you save, so if a
build says a relation is missing, check the IDs in the config first.

### Downloading from Overpass

You can download a complete `.osm` file for a super-relation from the
Overpass API. This fetches the super-relation, all child relations,
their member ways, and all referenced nodes with full geometry:

```bash
curl -o configs/mytrails/osm.osm "https://overpass-api.de/api/interpreter" \
  --data-urlencode "data=[out:xml][timeout:300];
    relation(12345678);
    rel(r);
    (._; way(r););
    (._;>;);
    out meta;"
```

Replace `12345678` with your super-relation ID. The query works as
follows:

1. `relation(12345678)`: fetches the super-relation.
2. `rel(r)`: fetches all child relations.
3. `way(r)`: fetches all ways referenced by those relations.
4. `(._;>;)`: recursively resolves all node references to get
   coordinates.
5. `out meta`: outputs full XML with coordinates and metadata.

You can open and edit the resulting file in JOSM, then use it
directly with the build pipeline.

You can preview what the parser finds without building:

```bash
python scripts/osm_parser.py configs/mytrails/osm.osm 12345678
```

## Vendor bundling

The build downloads all JavaScript and CSS dependencies (MapLibre GL
JS, PMTiles, Protomaps basemaps, maplibre-contour, maplibre-gl-lanes, uqr)
from their CDNs and bundles them into `vendor/` in the output directory.
The generated map has
**no runtime CDN dependency**. Everything is served from your own
server. This ensures the map continues to work even if upstream CDNs
go offline or change.

MapLibre GL JS 6 ships as two module files: `maplibre-gl.mjs` and
`maplibre-gl-worker.mjs`. They must keep their upstream names, because
`maplibre-gl.mjs` starts the worker by that name.

## Font trimming

The Protomaps basemap assets include fonts covering every world
script (Latin, CJK, Devanagari, etc.) across 256 Unicode range files
per font face. That is roughly 20 MB total. Most maps only need a
small subset of these.

The build pipeline trims fonts automatically. It scans the basemap
tiles, trail data, and POI data for every text character that
actually appears. It then copies only the PBF glyph ranges containing
those characters. Script-specific font faces (eg: Devanagari) are
included only when the map data contains characters from that
script.

This is fully data-driven: a US trail map gets only Latin ranges,
while a map in Japan would automatically include CJK ranges. No
configuration is needed.

You can preview font trimming results without building:

```bash
python scripts/font_trimmer.py build/example/
```

## Project structure

```
configs/
  <slug>/
    <slug>.yaml         The map's config
    logo.<ext>          Optional: source logo
    icon.<ext>          Optional: source square icon for favicons + PWA icons
    osm.osm             Optional: offline OSM snapshot
    *.geojson           Optional: custom-route geometries (one per custom_routes entry)
  example/
    example.yaml        A worked example map (build it as a smoke test)
    example_logo.png    Example logo, also used as the icon
  reference/
    reference-minimal.yaml  Bare template; copy this to start a new map
    reference.yaml          Annotated reference, same key order

scripts/            (abridged; supporting modules not listed)
  build.py            Build orchestrator
  fetch_trails.py     OSM trail data via Overpass API or local .osm file
  fetch_pois.py       Trail markers (guideposts + emergency-access points, merged), features, toilets, drinking water, bicycle repair stations
  osm_parser.py       Parser for local .osm XML files
  fetch_basemap.py    Protomaps basemap PMTiles extraction
  fetch_terrain.py    Mapterhorn terrain PMTiles extraction
  generate_icons.py   Icon generation from source image (Pillow)
  font_trimmer.py     Automatic font subsetting based on map data
  validate_config.py  Pre-flight YAML validation
  serve.py            Dev server with Range request support
  compute_route_stats.py     Per-route distance
  osm_diff.py         Diff a trail re-fetch against the previous snapshot
  tagging_report.py   OSM data-quality notes (gaps, not style preferences)

templates/
  index.html          Map viewer page
  app.js              MapLibre GL JS application
  style.css           Theme styles (light + dark via [data-color-scheme])
  sw.js               Service worker template for offline / PWA support

assets/
  placeholder-logo.png/.svg  Logo used when a map sets neither `logo:` nor `icon:`
  fonts/              Protomaps basemap fonts (PBF glyph ranges, auto-trimmed at build time)
  sprites/            Protomaps basemap sprites (PNG + JSON, all flavors)
  webfonts/           Inter (latin subset, woff2) for the DOM chrome
  extras/             Clip-arrow SDF images and the script that generates them

build/<slug>/         Generated output (deployable static site)
cache/                Cached Overpass API responses
  basemap/            Basemap extracts and their work files
  derive_accent/      Cached accent colors derived from logos (accent_color: auto)
  precompress/        .gz and .br sidecars keyed by content, copied into builds that ship the same bytes
  vendor/             Downloaded vendor JS and CSS, copied into each build
  manifests/<slug>.json  Cache entries the map's last build used (drives stale-entry pruning)
  osm_diff/<slug>/    Previous trail snapshot, refresh diff, OSM data notes

tools/
  build_and_deploy.sh Convenience wrapper: validate then build then optional rsync deploy
  clean_config.py     Re-align a production YAML against the canonical template
  list_relations.py   Diagnostic: list the OSM relations a map is built from
  list_repeated_members.py  Worklist of relations that repeat a way, across built maps
  update_webfont_coverage.py  Regenerate the committed coverage sidecar for each bundled webfont
  josm/               JOSM tagging preset, map paint style, and validator rules for event relations (own README)
  README.md           Tool documentation

docs/                 Documentation (this folder)
```
