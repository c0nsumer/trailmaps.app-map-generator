# Tools

Helper scripts for building and deploying trail maps, and for maintaining the repo.

## build_and_deploy.sh

A convenience wrapper for the **SSH/rsync** deploy workflow.
Builds and/or rsyncs one or more trail map configs. By default, it
processes all YAML configs in `configs/`. It skips the `example/` and
`reference/` folders.

This is *one* way to deploy, not the only one. The build pipeline
itself (`scripts/build.py`) produces production-quality output by
default. If you deploy via S3, Netlify, GitHub Pages, Cloudflare
Pages, or manual upload, call `python scripts/build.py <config>`
directly and ship the resulting `build/<slug>/` tree with whichever
tool fits your host. See [`docs/deployment.md#deploying-by-other-means`](../docs/deployment.md#deploying-by-other-means)
for recipes.

The script reads the deploy destination from the
`TRAILMAPS_DEPLOY_DEST` environment variable. Set it in your shell
rc (`~/.zshrc` / `~/.bashrc`):

```bash
export TRAILMAPS_DEPLOY_DEST=user@host:/var/www/your-maps
```

Override per-run with `--dest <ssh-path>`. If neither is set, the
script exits with an error and a clear hint.

### Usage

```bash
# Build and deploy all configs
./tools/build_and_deploy.sh

# Build and deploy specific configs (use YAML filename without extension)
./tools/build_and_deploy.sh example
./tools/build_and_deploy.sh example northpark rivertrail

# Build only (no deploy)
./tools/build_and_deploy.sh --build-only example

# Deploy only (skip build, use existing output)
./tools/build_and_deploy.sh --deploy-only example

# Re-fetch all remote data (passes --refresh to build.py)
./tools/build_and_deploy.sh --refresh example

# Pass extra flags to build.py after a -- separator
./tools/build_and_deploy.sh example -- --no-basemap --no-terrain
```

### Options

| Flag | Description |
|------|-------------|
| `--all` | Build and deploy all configs (default if no args given) |
| `--build-only` | Build but skip deploy |
| `--deploy-only` | Deploy existing builds without rebuilding |
| `--validate-only` | Run config validation, no fetch/build/deploy |
| `--refresh` | Pass `--refresh` to `build.py` (re-fetch all OSM and tile data) |
| `--dry-run` | Show what would happen; don't build or transfer |
| `--dest <ssh-path>` | Override deploy destination (default: `$TRAILMAPS_DEPLOY_DEST`) |
| `--skip-ssh-check` | Skip the pre-flight SSH connectivity probe |
| `--` | Separator; everything after this is passed directly to `build.py` |

### Notes

- The YAML filename locates the config, but the `slug` field inside it determines the build output directory and deploy path. These do not need to match.
- When no configs are specified, the script processes every per-map config under `configs/<slug>/<slug>.yaml` and skips the `configs/example/` and `configs/reference/` folders.
- At the end, the script prints a summary showing which maps succeeded and which failed.

## clean_config.py

Re-align a production map YAML against the canonical template
(`configs/reference/reference-minimal.yaml` by default). Production configs
accumulate cruft over time as they're hand-maintained: keys reordered,
comments edited, sections renamed, drift from the template's structure.
This tool produces a sibling `<input>-cleaned.yaml` that adopts the
template's structure (section dividers, key ordering, default-value
documentation comments). It preserves every value the production
file explicitly set, and every curator comment along with it.

The tool never modifies the original file. Review the cleaned output
and swap it in manually when satisfied. One behavior worth knowing
before swapping: if the production file doesn't set a live template
key, the output comments that key out rather than inheriting it. A
custom-route-only map that omits `relations:` therefore never picks
up the template's placeholder ID.

### Usage

```bash
# Default template (configs/reference/reference-minimal.yaml)
python tools/clean_config.py configs/example/example.yaml

# Custom template (e.g. the verbose annotated reference)
python tools/clean_config.py configs/foo/foo.yaml \
    --template configs/reference/reference.yaml

# Custom output path
python tools/clean_config.py configs/foo/foo.yaml -o /tmp/foo-clean.yaml
```

### Behavior

- Set keys are spliced, not re-serialized: for each key the
  production file sets, the tool copies that file's own lines
  verbatim into the template's position for that key. Key lines are
  matched against `validate_config.KNOWN_KEYS`. Inline comments
  (`- 20502171 # Addison Connector`), comment lines inside a block,
  and the curator's own formatting all survive by construction.
- Full-line comments sitting directly above a set key travel with it.
- A commented-out known-key block (a stashed alternative like
  `# forced_labels: routes` or a whole `#trailheads:` block) replaces
  the template's generic `# key: default` line for that key. This
  way, saved alternatives keep their place instead of being flattened
  back to the default.
- Other template lines (section dividers, prose comments, commented
  defaults for unset keys, blank lines) pass through verbatim, so
  every supported option stays visible at its default.
- Production keys with no corresponding template line are appended at
  the end under a `# --- Keys not in template ---` header. This
  catches drift in either direction: a key the template forgot, or a
  key the curator added that the template doesn't model, usually a
  sign the template needs updating too.
- Comments the placement heuristics can't attach anywhere (eg: a
  commented-out chunk trailing below a set block) are appended under a
  `# --- Unplaced comments carried from the previous file
  (review/relocate) ---` header: misplaced but kept, never lost.
  Relocate them by hand while reviewing the output.

### Verification

After writing, the tool re-parses both files and compares: if the
cleaned output would parse to different data than the original, it
deletes the output and exits non-zero. The gate is always on: the
tool cannot hand back a config that behaves differently. The output
should also pass `validate_config.py` and build via `build.py`. Any
gate failure means the cleaner mishandled something; file an issue.

## list_relations.py

Diagnostic that lists every OpenStreetMap relation (route) a map is
built from, one per line as `<id>\t<name>`. Super-relations are
expanded to their child routes (the leaves that actually produce
geometry), exactly as the build does. Clipped relations are marked
`[clipped]`.

Operates purely from the local cache by default: it calls the same
`fetch_trails` code the build runs to build the Overpass queries, and
reads the matching `cache/overpass_<hash>.json`. Unless `--fetch` is given, it never
touches the network. For maps that read a local `osm_file:`, the tool
parses that file directly; no cache is needed.

### Usage

```bash
# By slug or config path
python tools/list_relations.py example
python tools/list_relations.py configs/example/example.yaml

# Member ways instead of relations
python tools/list_relations.py example --ways

# Allow a live Overpass query on cache miss
python tools/list_relations.py example --fetch
```

Two more flags are available:

- `--override-template` formats each line as `<id>: "XX" # <name>`. The
  output is a config override block with placeholder values to fill in.
- `--cache-dir` sets the Overpass cache directory. The default is
  `<repo>/cache`.

## list_repeated_members.py

Lists every relation that repeats a member way, across all the maps you
have built. Each build writes the repeats to
`cache/osm_diff/<slug>/data-notes.md` for people and to its JSON twin,
`data-notes.json`, for tools. This tool reads the JSON files and prints one
worklist, grouped by map. Use it to clean up the OSM data by
hand. Out-and-back routes repeat a way on purpose, so confirm each repeat
before you remove it. [Mapping for this framework](../docs/osm-mapping.md#relation-members)
explains when a repeat is correct.

For each relation, the worklist shows the relation name, an openstreetmap.org
link, an iD edit link, and a JOSM link. Each repeated way follows, with a
multiplier when the relation lists it more than twice. Relations and ways with
a negative id come from an unuploaded local OSM file. They have no
openstreetmap.org page, so the tool prints them as-is and marks them
`[local]`.

The JOSM link needs JOSM running with remote control enabled. Enable it under
Preferences > Remote Control. Opening the link in a browser tells JOSM to
download the relation and its members.

The tool works purely from the local cache. It never builds or fetches.
If a map's `data-notes.json` was written before it carried the repeated-way
ids, the tool names that map on stderr and skips it. Rebuild the map to
refresh the file (no `--refresh` needed, as the audit runs on every build).

### Usage

```bash
# Every map with a data-notes.json
python tools/list_repeated_members.py

# Only these slugs
python tools/list_repeated_members.py bloomer drvg

# Machine-readable output
python tools/list_repeated_members.py --json

# Read a different cache directory
python tools/list_repeated_members.py --cache-dir /path/to/cache
```

## update_webfont_coverage.py

Regenerates the `.coverage.json` sidecar for each `.woff2` or `.woff` file in
`assets/webfonts/`. A sidecar lists the Unicode codepoints that its font
contains. The build reads the sidecars to warn about characters that would
fall back to a system font. The sidecars are committed with the fonts and
never ship in build output.

Run it whenever you add or replace a webfont file. The build's own
warning names it too.

The script needs `fonttools` and `brotli`. Neither is a build dependency, so
install them by hand first:

```bash
.venv/bin/pip install fonttools brotli
python tools/update_webfont_coverage.py
```

## josm/

A tagging preset, a map paint style, and validator rules for [JOSM](https://josm.openstreetmap.de/),
for editing the private `.osm` file that holds an event map's `type=event`
relation. They are support files for [event mode](../docs/event-mode.md), not
part of the build. See [`josm/README.md`](josm/README.md) for how to load them.
