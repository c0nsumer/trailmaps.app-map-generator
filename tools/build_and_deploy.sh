#!/bin/bash
#
# Build and deploy trail maps.
#
# Each map lives in its own folder: configs/<slug>/<slug>.yaml + assets.
# By default, this processes every such folder except configs/example/
# and configs/reference/.
# Pass one or more slugs to limit the run to a subset.
#
# See --help for full usage.

set -euo pipefail

# ── Default configuration ─────────────────────────────────────
# The default deploy destination is read from the
# TRAILMAPS_DEPLOY_DEST environment variable. If unset, the script
# errors out with a clear hint when --dest also isn't passed (see
# the deploy-dest check after argument parsing). Set this in your
# shell rc, e.g.
#   export TRAILMAPS_DEPLOY_DEST=user@host:/var/www/maps
# so daily `./tools/build_and_deploy.sh <slug>` invocations Just
# Work. Forkers see no hardcoded server address in the script.
DEFAULT_DEPLOY_DEST="${TRAILMAPS_DEPLOY_DEST:-}"
# ──────────────────────────────────────────────────────────────

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
PYTHON="${PROJECT_ROOT}/.venv/bin/python"
CONFIGS_DIR="${PROJECT_ROOT}/configs"

usage() {
    cat <<EOF
Usage: $(basename "$0") [options] [slug ...] [-- build-flag ...]

Builds and deploys trail map(s). Each map lives in configs/<slug>/.
Without a slug list, processes every configs/<slug>/ folder except
configs/example/ and configs/reference/.

Options:
  --all              Process every config (default if no names given)
  --build-only       Build but skip deploy
  --deploy-only      Deploy existing builds without rebuilding
  --validate-only    Only run config validation (no fetch/build/deploy)
  --refresh          Pass --refresh to build.py (re-fetch all remote data)
  --dry-run          Show what would happen; don't build or transfer
  --dest <path>      Override deploy destination: host:path over ssh,
                     or a local directory
                     (default: \$TRAILMAPS_DEPLOY_DEST env var;
                     required if the env var isn't set)
  --skip-ssh-check   Skip the pre-flight SSH connectivity check
  -h, --help         Show this help

Anything after a literal -- is forwarded to build.py:
  $(basename "$0") ramba -- --no-basemap --no-terrain

Examples:
  $(basename "$0")                      # build & deploy everything
  $(basename "$0") ramba                # one map
  $(basename "$0") --build-only ramba dte
  $(basename "$0") --validate-only      # lint every config
  $(basename "$0") --dry-run --refresh ramba
EOF
}

# ── Parse arguments ───────────────────────────────────────────
BUILD=true
DEPLOY=true
VALIDATE_ONLY=false
DRY_RUN=false
SKIP_SSH_CHECK=false
REFRESH=""
DEPLOY_DEST="$DEFAULT_DEPLOY_DEST"
configs=()
build_extra_args=()
past_separator=false

while [ $# -gt 0 ]; do
    arg="$1"
    if $past_separator; then
        build_extra_args+=("$arg")
        shift; continue
    fi
    case "$arg" in
        --)              past_separator=true ;;
        --all)           ;; # default behavior, no-op
        --build-only)    DEPLOY=false ;;
        --deploy-only)   BUILD=false ;;
        --validate-only) VALIDATE_ONLY=true; BUILD=false; DEPLOY=false ;;
        --refresh)       REFRESH="--refresh" ;;
        --force)         echo "ERROR: --force is gone; use --refresh." >&2; exit 1 ;;
        --dry-run)       DRY_RUN=true ;;
        --dest)          shift; DEPLOY_DEST="${1:?--dest needs a value}" ;;
        --dest=*)        DEPLOY_DEST="${arg#--dest=}" ;;
        --skip-ssh-check) SKIP_SSH_CHECK=true ;;
        -h|--help)       usage; exit 0 ;;
        --*)             build_extra_args+=("$arg") ;;
        *)               configs+=("$arg") ;;
    esac
    shift
done

# ── Sanity checks ─────────────────────────────────────────────
cd "$PROJECT_ROOT"

# A deploy always uploads build/<slug>. A build sent elsewhere would
# leave that directory stale, and rsync --delete would then mirror the
# old build to the server.
if $DEPLOY; then
    for a in "${build_extra_args[@]+"${build_extra_args[@]}"}"; do
        case "$a" in
            --output-dir|--output-dir=*)
                echo "ERROR: --output-dir cannot be combined with a deploy (it uploads build/<slug>)." >&2
                echo "       Use --build-only to build elsewhere." >&2
                exit 1 ;;
        esac
    done
fi

if [ ! -x "$PYTHON" ]; then
    echo "ERROR: Python interpreter not found at $PYTHON" >&2
    echo "       Create the venv with: python3 -m venv .venv && .venv/bin/pip install -r requirements.txt" >&2
    exit 1
fi

# If no slugs specified, discover every configs/<slug>/<slug>.yaml except
# configs/example/ (the smoke-test map) and configs/reference/ (which
# holds the reference + reference-minimal templates).
if [ ${#configs[@]} -eq 0 ]; then
    for d in "${CONFIGS_DIR}"/*/; do
        name="$(basename "$d")"
        [ "$name" = "example" ] && continue
        # reference.yaml validates cleanly (it's the annotated schema),
        # so without this skip a bare run would build the placeholder
        # relation and rsync a junk "reference" map to production.
        [ "$name" = "reference" ] && continue
        # Each map folder is expected to contain <slug>.yaml; skip any
        # stray directory that doesn't.
        [ -f "${CONFIGS_DIR}/${name}/${name}.yaml" ] || continue
        configs+=("$name")
    done
fi

if [ ${#configs[@]} -eq 0 ]; then
    echo "ERROR: No config files found in ${CONFIGS_DIR}/" >&2
    exit 1
fi

# ── Helpers ───────────────────────────────────────────────────

# Resolve the build output directory for a config: always `build/<slug>`,
# which is where build.py writes when no --output-dir is given. Uses
# Python+yaml rather than grep so quoting variants and comments are
# handled correctly.
resolve_output_dir() {
    local cfg="$1"
    "$PYTHON" - "$cfg" <<'PY'
import os, sys, yaml
with open(sys.argv[1]) as f:
    c = yaml.safe_load(f) or {}
slug = c.get("slug") or os.path.splitext(os.path.basename(sys.argv[1]))[0]
print(os.path.join("build", slug))
PY
}

# The slug a config deploys under, falling back to the config's name.
# Both arrive as argv, never pasted into the Python source.
resolve_slug() {
    "$PYTHON" - "$1" "$2" <<'PY'
import sys, yaml
with open(sys.argv[1]) as f:
    c = yaml.safe_load(f) or {}
print(c.get("slug", sys.argv[2]))
PY
}

# True for an scp-style remote destination (user@host:path or host:path).
# A local path that happens to contain a dot or a colon is not one.
is_remote_dest() {
    local dest="$1"
    [[ "$dest" != /* && "$dest" != .* && "$dest" =~ ^([^@/:]+@)?[^@/:]+: ]]
}

format_seconds() {
    local s="$1"
    if [ "$s" -ge 60 ]; then
        printf '%dm%02ds' $((s / 60)) $((s % 60))
    else
        printf '%ds' "$s"
    fi
}

# Quick SSH connectivity probe - saves you from finding out an hour into a
# rebuild that the key isn't loaded. Hits the deploy host with BatchMode so
# it fails fast instead of prompting.
ssh_precheck() {
    local dest="$1"
    if ! is_remote_dest "$dest"; then
        return 0
    fi
    local host="${dest%%:*}"
    if ! ssh -o BatchMode=yes -o ConnectTimeout=5 \
            -o StrictHostKeyChecking=accept-new \
            "$host" true 2>/dev/null; then
        echo "ERROR: SSH connectivity check failed for $host" >&2
        echo "       Add your key with ssh-add, or pass --skip-ssh-check to bypass." >&2
        return 1
    fi
}

# Ensure the deploy destination directory exists before rsync runs. rsync
# creates the innermost leaf directory on its own, but bails out if any
# intermediate path component is missing - and even the leaf case is only
# reliable with certain rsync versions. An explicit `mkdir -p` covers both
# (and is a no-op when the directory already exists), which matters most on
# the first deploy of a newly-added map.
#
# Works for both remote (user@host:/path) and local destinations.
ensure_dest_dir() {
    local dest_prefix="$1"    # e.g. user@host:/path/to/dest  OR  /path/to/dest
    local subdir="$2"         # e.g. ramba
    if is_remote_dest "$dest_prefix"; then
        local host="${dest_prefix%%:*}"
        local path="${dest_prefix#*:}"
        local remote_full="${path%/}/${subdir}"
        if $DRY_RUN; then
            echo "[dry-run] ssh ${host} mkdir -p ${remote_full}"
            return 0
        fi
        # Quoted for the remote shell, except a leading ~/ which must
        # stay bare so the remote shell expands it, as rsync does.
        local quoted="'${remote_full}'"
        if [[ "$remote_full" == "~/"* ]]; then
            quoted="~/'${remote_full#\~/}'"
        fi
        ssh -o BatchMode=yes "$host" "mkdir -p ${quoted}"
    else
        local local_full="${dest_prefix%/}/${subdir}"
        if $DRY_RUN; then
            echo "[dry-run] mkdir -p ${local_full}"
            return 0
        fi
        mkdir -p "$local_full"
    fi
}

# ── Pre-flight ────────────────────────────────────────────────

# Always validate up-front. The validator is fast and surfaces every
# config error at once before any expensive fetch/build work starts.
echo "━━━ Validating ${#configs[@]} config(s) ━━━"
validate_args=()
for name in "${configs[@]}"; do
    validate_args+=("${CONFIGS_DIR}/${name}/${name}.yaml")
done
if ! "$PYTHON" "${PROJECT_ROOT}/scripts/validate_config.py" "${validate_args[@]}"; then
    echo "Aborting: fix config errors above and rerun." >&2
    exit 1
fi
echo ""

# Syntax-check the template JS. app.js and sw.js are hand-edited and
# copied verbatim into every build (no bundler or lint step between),
# so a typo would only surface as a broken app in the browser. Parse
# them up-front with `node --check`; skip with a warning if node isn't
# installed so forkers without it aren't blocked.
echo "━━━ Checking template JS syntax ━━━"
if command -v node >/dev/null 2>&1; then
    for js in "${PROJECT_ROOT}/templates/app.js" "${PROJECT_ROOT}/templates/sw.js"; do
        if ! node --check "$js"; then
            echo "Aborting: fix the JS syntax error above and rerun." >&2
            exit 1
        fi
    done
    echo "OK"
else
    echo "warn: node not found - skipping JS syntax check"
fi
echo ""

if $VALIDATE_ONLY; then
    echo "All ${#configs[@]} config(s) validated successfully."
    exit 0
fi

# Deploy-destination resolution. We need a destination if we're
# going to deploy at all. Surface the missing-config case with a
# helpful "set this env var or pass --dest" hint rather than
# silently failing later inside rsync.
if $DEPLOY && [ -z "$DEPLOY_DEST" ]; then
    cat >&2 <<EOF
ERROR: No deploy destination set.

Either pass --dest <user@host:/path> on this invocation, or set
TRAILMAPS_DEPLOY_DEST in your shell environment:

    export TRAILMAPS_DEPLOY_DEST=user@host:/var/www/your-maps

(Add the export to your ~/.zshrc or ~/.bashrc to persist it.)

To build without deploying, pass --build-only.
EOF
    exit 1
fi

if $DEPLOY && ! $SKIP_SSH_CHECK && ! $DRY_RUN; then
    echo "━━━ Checking SSH connectivity to ${DEPLOY_DEST%%:*} ━━━"
    ssh_precheck "$DEPLOY_DEST" || exit 1
    echo "OK"
    echo ""
fi

# ── Main loop ─────────────────────────────────────────────────

echo "Maps: ${configs[*]}"
$DRY_RUN && echo "(dry-run mode - nothing will be built or transferred)"
echo ""

succeeded=()
failed=()
overall_start=$(date +%s)

for name in "${configs[@]}"; do
    config_file="${CONFIGS_DIR}/${name}/${name}.yaml"
    if [ ! -f "$config_file" ]; then
        echo "ERROR: Config not found: ${config_file}" >&2
        failed+=("$name")
        continue
    fi

    map_start=$(date +%s)

    # Build
    if $BUILD; then
        echo "━━━ Building ${name} ━━━"
        # scripts/build.py produces ready-to-deploy artifacts by
        # default (minification on, etc.) - quality-posture
        # decisions live in the build pipeline, not in this helper.
        # If you need unminified output for local debug via this
        # script (rare; usually you'd just call build.py directly),
        # pass `-- --no-minify` after the slug list:
        #   ./tools/build_and_deploy.sh --build-only ramba -- --no-minify
        if $DRY_RUN; then
            echo "[dry-run] $PYTHON scripts/build.py $config_file $REFRESH ${build_extra_args[*]:-}"
        else
            # The "${arr[@]+...}" expansion is the standard workaround for
            # nounset (set -u) tripping on empty arrays in older Bash.
            if ! "${PYTHON}" scripts/build.py "$config_file" $REFRESH \
                    "${build_extra_args[@]+"${build_extra_args[@]}"}"; then
                echo "ERROR: Build failed for ${name}" >&2
                failed+=("$name")
                continue
            fi
        fi
        echo ""
    fi

    # Deploy
    if $DEPLOY; then
        # Resolve the build dir from the config's slug.
        if ! build_dir_rel=$(resolve_output_dir "$config_file"); then
            echo "ERROR: Could not resolve output dir from ${config_file}" >&2
            failed+=("$name")
            continue
        fi
        build_dir="${PROJECT_ROOT}/${build_dir_rel}"
        if [ ! -d "$build_dir" ] && ! $DRY_RUN; then
            echo "ERROR: Build directory not found: ${build_dir}" >&2
            failed+=("$name")
            continue
        fi
        # rsync --delete mirrors whatever is there, so an interrupted
        # build would replace the live map with a partial tree. A first
        # build killed midway has no index.html or sw.js, but a rebuild
        # killed midway leaves the previous ones beside new, empty, or
        # truncated files. build.py removes build-complete.sig first and
        # writes it last, so only a finished build has it.
        if ! $DRY_RUN && { [ ! -f "${build_dir}/build-complete.sig" ] \
                || [ ! -f "${build_dir}/index.html" ] || [ ! -f "${build_dir}/sw.js" ]; }; then
            echo "ERROR: ${build_dir} is not a finished build (no build-complete.sig, index.html, or sw.js); rebuild it" >&2
            failed+=("$name")
            continue
        fi

        # Slug for the remote path (may differ from local config name).
        if ! slug=$(resolve_slug "$config_file" "$name"); then
            echo "ERROR: Could not read the slug from ${config_file}" >&2
            failed+=("$name")
            continue
        fi

        echo "━━━ Deploying ${name} → ${DEPLOY_DEST}/${slug}/ ━━━"
        if ! ensure_dest_dir "$DEPLOY_DEST" "$slug"; then
            echo "ERROR: Could not create destination directory ${DEPLOY_DEST}/${slug}" >&2
            failed+=("$name")
            continue
        fi
        # Build-only cache artifacts (trails.src.geojson, every .sig
        # sidecar including build-complete.sig, and .tmp atomic-write
        # leftovers) are never fetched at runtime, so they don't belong
        # on the server. Exclude them from the transfer;
        # --delete-excluded also purges any that earlier deploys left
        # behind, so the server tree carries only runtime files. Keep these patterns in sync with
        # _is_build_only_artifact() in scripts/build.py.
        # --delay-updates stages every changed file and renames the lot
        # into place at the end, and --delete-delay holds deletions until
        # then. Without them rsync swaps files one at a time in sorted
        # order, so a new sw.js goes live before terrain.pmtiles and
        # trails.geojson, and a browser that checks for a service worker
        # update in that gap precaches new app code beside old trail data.
        if $DRY_RUN; then
            echo "[dry-run] rsync -avz --delete --delete-delay --delay-updates --delete-excluded --exclude='*.sig' --exclude='*.src.geojson' --exclude='*.tmp' ${build_dir}/ ${DEPLOY_DEST}/${slug}/"
        else
            if ! rsync -avz --delete --delete-delay --delay-updates --delete-excluded \
                --exclude='*.sig' --exclude='*.src.geojson' --exclude='*.tmp' \
                "${build_dir}/" "${DEPLOY_DEST}/${slug}/"; then
                echo "ERROR: rsync failed for ${name}" >&2
                failed+=("$name")
                continue
            fi
        fi
        echo ""
    fi

    map_elapsed=$(( $(date +%s) - map_start ))
    echo "  ${name} done in $(format_seconds "$map_elapsed")"
    echo ""
    succeeded+=("$name")
done

# ── Summary ───────────────────────────────────────────────────
overall_elapsed=$(( $(date +%s) - overall_start ))

echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "Total time: $(format_seconds "$overall_elapsed")"
if [ ${#failed[@]} -eq 0 ]; then
    echo "All maps processed successfully: ${succeeded[*]}"
else
    echo "Completed with errors."
    [ ${#succeeded[@]} -gt 0 ] && echo "  Succeeded: ${succeeded[*]}"
    echo "  Failed:    ${failed[*]}"
    exit 1
fi
