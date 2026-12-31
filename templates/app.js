/* trailmaps.app Map Generator, Map Viewer */
/* global maplibregl, pmtiles, basemaps */

/*__CONFIG__*/

// Camera zoom bounds, the same for every map. MIN_ZOOM must match
// MIN_ZOOM in scripts/pmtiles_util.py, which derives the tile extract
// floor from it.
const MIN_ZOOM = 10;
const MAX_ZOOM = 18;

// First act: take down the static boot-failure note (index.html). It
// stays up exactly when this line never runs: JavaScript off, this file
// missing, truncated, or unparseable on an old browser. Done here and
// not on the map's load event, because waiting on tiles would show the
// note to a rider whose map is merely slow. A failure AFTER this point
// that leaves no map has its own message, showMapUnavailable.
(function removeBootFallback() {
    const note = document.getElementById("boot-fallback");
    if (note) note.remove();
})();

// Push YAML-configured POI colors onto :root as CSS custom
// properties so the Options-overlay swatches, on-map markers, and
// popup badges all read the same single source of truth. Done
// before any markers or stylesheets evaluate against the default
// values so the first paint carries the real colors.
(function setPoiColorVars() {
    const root = document.documentElement;
    // Trail markers (merged guideposts + emergency access)
    if (CONFIG.markerColor)          root.style.setProperty("--marker-color",          CONFIG.markerColor);
    if (CONFIG.markerTextColor)      root.style.setProperty("--marker-text-color",     CONFIG.markerTextColor);
    if (CONFIG.markerBorderColor)    root.style.setProperty("--marker-border-color",   CONFIG.markerBorderColor);
    // pill rounds the variable-width chip; circle additionally pins the
    // width to the chip height so every marker is the same true circle
    // regardless of ref length (labels are truncated to fit, see
    // MARKER_CIRCLE_MAX_CHARS).
    if (CONFIG.markerShape === "pill" || CONFIG.markerShape === "circle") {
        root.style.setProperty("--marker-radius", "50%");
        root.style.setProperty("--marker-radius-unlabeled", "50%");
    }
    if (CONFIG.markerShape === "circle") {
        root.style.setProperty("--marker-width", "var(--poi-marker-size-trail-marker-h)");
        root.style.setProperty("--marker-padding", "0");
    }
    // Parking
    if (CONFIG.parkingColor)         root.style.setProperty("--parking-color",         CONFIG.parkingColor);
    if (CONFIG.parkingTextColor)     root.style.setProperty("--parking-text-color",    CONFIG.parkingTextColor);
    if (CONFIG.parkingBorderColor)   root.style.setProperty("--parking-border-color",  CONFIG.parkingBorderColor);
    // Trailheads
    if (CONFIG.trailheadColor)       root.style.setProperty("--trailhead-color",       CONFIG.trailheadColor);
    if (CONFIG.trailheadTextColor)   root.style.setProperty("--trailhead-text-color",  CONFIG.trailheadTextColor);
    if (CONFIG.trailheadBorderColor) root.style.setProperty("--trailhead-border-color", CONFIG.trailheadBorderColor);
    // Hubs (named on-trail intersections, distinct from Trailheads)
    if (CONFIG.hubColor)             root.style.setProperty("--hub-color",             CONFIG.hubColor);
    if (CONFIG.hubTextColor)         root.style.setProperty("--hub-text-color",        CONFIG.hubTextColor);
    if (CONFIG.hubBorderColor)       root.style.setProperty("--hub-border-color",      CONFIG.hubBorderColor);
    // Features (inner dot + outer ring)
    if (CONFIG.featureColor)         root.style.setProperty("--feature-color",         CONFIG.featureColor);
    if (CONFIG.featureRingColor)     root.style.setProperty("--feature-ring-color",    CONFIG.featureRingColor);
    // Event POIs (always-on markers from event_mode.pois)
    if (CONFIG.eventPoiColor)        root.style.setProperty("--event-poi-color",       CONFIG.eventPoiColor);
    // Per-map UI accent (active toggle pills, focus rings, link color,
    // FAB pressed state, etc.). The build derives a 4-value palette, a
    // deep light-mode shade + a lightened dark-mode shade, each with its
    // best on-accent text color, so the accent reads correctly in
    // BOTH schemes, plus a link shade. We set the BASE vars here (not --accent
    // directly); style.css maps --accent / --on-accent from them per
    // [data-color-scheme], so the scheme toggle switches the accent for
    // free with no re-injection. Setting --accent inline would pin it
    // and defeat that mapping (inline style beats the stylesheet rule).
    if (CONFIG.accentLight)   root.style.setProperty("--accent-light",     CONFIG.accentLight);
    if (CONFIG.accentDark)    root.style.setProperty("--accent-dark",      CONFIG.accentDark);
    if (CONFIG.onAccentLight) root.style.setProperty("--on-accent-light",  CONFIG.onAccentLight);
    if (CONFIG.onAccentDark)  root.style.setProperty("--on-accent-dark",   CONFIG.onAccentDark);
    if (CONFIG.linkLight)     root.style.setProperty("--link-color-light", CONFIG.linkLight);
})();

// ============================================================
// Color scheme (light / dark) helpers
// ============================================================
//
// The data-color-scheme attribute on <html> is the single source of
// truth at runtime. It's set by the inline bootstrap script in <head>
// (see template_inject.py's __COLOR_SCHEME_BOOTSTRAP__ injection) BEFORE any
// stylesheet renders, so first paint already has the correct scheme
// and there's no light→dark FOUC.
//
// Resolution order is encoded in the bootstrap script:
//   1. localStorage <slug>.mtb.colorScheme (rider's last toggle)
//   2. CONFIG.defaultColorScheme (curator default; "light" by default)
//   3. "auto" → matchMedia(prefers-color-scheme: dark)
//
// Once the page is up, JS reads/writes through these helpers.
// ============================================================

function currentColorScheme() {
    // Always returns "light" or "dark", the bootstrap script
    // resolves "auto" before this runs, so the attribute is one of
    // those two concrete values.
    return document.documentElement.dataset.colorScheme === "dark"
        ? "dark" : "light";
}

// Per-scheme paint tokens for MapLibre layers that can't read CSS
// vars. Walked through applyMapPaintForScheme() on init AND every
// scheme change. Trail/route labels, direction arrows, and any
// future MapLibre-rendered text get their colors from here.
const MAP_PAINT_TOKENS = {
    light: {
        labelText:  "#1a1a1a",
        // Halo doubles as a knockout mask where a name crosses a
        // direction arrow (the lanes plugin draws those with no
        // collision box, so overlap is expected): opaque + 3 px wide
        // (see the text-halo-width on every trail/route label layer)
        // makes the text read in a clean pocket with the arrow passing
        // behind, no collision management involved.
        //
        // Fully opaque: any residual bleed is invisible indoors but is
        // exactly what fails in bright sun, and opaque keeps the
        // knockout pocket clean.
        labelHalo:  "#ffffff",
        // Direction arrows on the lanes (laneArrowOptions), and the
        // popup's one-way icon.
        laneArrow:     "#000000",
        laneArrowHalo: "rgba(255,255,255,0.9)",
        // Hillshade, bright highlight + dark shadow give classic
        // "lit-from-NW" 3D shading on a light basemap. The dark
        // scheme below uses a much subtler highlight; a bright one
        // on a dark basemap reads as clouds, not terrain.
        // Tinted to go with the colored ground: shadows lean
        // blue-violet and highlights warm, as on a hand-shaded relief
        // sheet (grey shading dulls a colored ground). The accent is
        // the extra darkening MapLibre adds on steep ground.
        hillshadeShadow:    "#34316e",
        hillshadeHighlight: "#fff1c2",
        hillshadeAccent:    "#2a2550",
        // Basemap-contrasting edge colors, every trail/route edge
        // treatment (casing, clip-arrow halo) contrasts the basemap the
        // same way: dark on the light basemap, light on the dark basemap.
        // Re-applied on scheme toggle by applyMapPaintForScheme.
        //
        // The casing alpha is the one the lane layer paints
        // (laneCasingColor). Light deliberately
        // runs twice as strong as dark (0.50 vs 0.30): measured across 4,145
        // colored segments, 39% fall below 1.5:1 against the light basemap's
        // vegetation, versus 2% against the dark one. Trail signage favors
        // bright saturated colors (orange is 1.13:1 on light and 7.54:1 on
        // dark; yellow, tan, and gold behave the same), which are
        // intrinsically high-luminance and so collide with any light ground
        // while separating cleanly on a dark one. At 0.30 the light casing
        // blended to a mid-tone barely distinguishable from either side
        // (1.99:1 vs the vegetation, 1.95:1 vs a gold fill); 0.50 gives the
        // edge a real step (3.51 / 3.43) without tipping into the black
        // outline around a colored core that shows up past ~0.6.
        trailCasing:      "rgba(0,0,0,0.5)",
        arrowHalo:        "rgba(0,0,0,0.85)",
        // The one arrow at an end several lines share (clip-arrow-shared):
        // the basemap's contrast ink, with the edge every arrow has
        // (arrowHalo).
        sharedArrowFill:  "rgb(28,28,30)",
        // Contour lines: warm brown at moderate alpha so they read
        // as terrain annotation under the trail network, not as
        // routes. Labels keep full contrast in both schemes; a
        // contour label you cannot read in sunlight is clutter
        // with no payoff (same reasoning as the label halos).
        contourLine:      "rgba(96,74,48,0.42)",
        contourLabelText: "#7c6144",
        contourLabelHalo: "rgba(245,242,234,0.9)",
        // An event line the file gives no color.
        eventLine:        "#333333",
    },
    dark: {
        labelText:  "#f0f0f0",
        // Opaque for the same reasons as light.
        labelHalo:  "#000000",
        laneArrow:     "#ffffff",
        laneArrowHalo: "rgba(0,0,0,0.7)",
        // A near-black shadow deepens valleys BELOW the dark basemap
        // so topography reads. The highlight is kept at low alpha
        // (~18%): a subtle lift on the lit slopes without the bright
        // "cloud-over-the-background" effect a solid one produces.
        hillshadeShadow:    "#04021c",
        hillshadeHighlight: "rgba(255,226,170,0.18)",
        hillshadeAccent:    "#000010",
        // 0.30, weaker than light on purpose. See the light
        // casing note: the dark basemap's collision rate is 2%, so a
        // stronger casing here would only fatten lines that already
        // separate cleanly.
        trailCasing:      "rgba(255,255,255,0.3)",
        arrowHalo:        "rgba(255,255,255,0.85)",
        sharedArrowFill:  "rgb(242,242,242)",
        // Lower alpha than light: pale lines on a dark ground gain
        // apparent contrast; 0.25 was judged right on-device.
        contourLine:      "rgba(214,208,190,0.25)",
        contourLabelText: "#c9c2ae",
        contourLabelHalo: "rgba(26,26,24,0.9)",
        eventLine:        "#dddddd",
    },
};

// Resolved paint tokens for the active scheme. A thin resolver rather than
// indexing MAP_PAINT_TOKENS directly at each call site: it keeps the
// light-scheme fallback in one place.
function mapPaintTokens(scheme) {
    const s = scheme || currentColorScheme();
    return MAP_PAINT_TOKENS[s] || MAP_PAINT_TOKENS.light;
}

// Basemap flavor + sprite atlas for the active scheme. Only "light" and
// "dark" are ever requested; copy_assets in template_inject.py ships exactly
// these two atlases and nothing else, so adding a flavor here means adding it
// to _SPRITE_FLAVORS_USED there too, or the atlas 404s.
function basemapFlavor(scheme) {
    const s = scheme || currentColorScheme();
    return s === "dark" ? "dark" : "light";
}

// Basemap style, judged on devices (candidates, measurements and every
// rejected alternative are in .claude/plans/style-lab-basemap.md). The
// basemap is ground, never
// figure: bright routes, lane bundles, labels and markers all draw on
// top of it, so everything here is about staying out of their way
// while still saying where you are.
//
// - Ground: picked per map from its trail colors (basemapGround),
//   urban landuse folded into it, buildings nearly gone.
// - Dark is a DUSK ground, not the stock near-black, on which road,
//   wood and water had no room to differ. How dark each map's dusk
//   goes is part of the same pick.
// - Everything built is ONE system: highways, roads, service roads and
//   paths share one fill and one edge color, and rank is carried by
//   WIDTH alone. The edge is set by what the thinnest member, the
//   path, needs to stay readable on open ground under hillshade. In
//   dusk the edge is a near-black hairline that cannot carry contrast,
//   so there it is the FILL, lighter than the ground, that does.
// - Paths are the thin end of that system (see styleBasemapLayers):
//   man-made, and visibly not one of our routes.
// Sprites and label colors stay stock in light; dusk lifts the road
// labels to match its ground.
const BASEMAP_BUILT_FILL_KEYS = [
    "highway", "major", "link", "minor_a", "minor_b", "minor_service", "other",
    "bridges_highway", "bridges_major", "bridges_link", "bridges_minor", "bridges_other",
];
const BASEMAP_BUILT_EDGE_KEYS = [
    "highway_casing_late", "highway_casing_early", "major_casing_late", "major_casing_early",
    "link_casing", "minor_casing", "minor_service_casing",
    "bridges_highway_casing", "bridges_major_casing", "bridges_link_casing",
    "bridges_minor_casing", "bridges_other_casing",
];
const BASEMAP_URBAN_KEYS = [
    "hospital", "industrial", "school", "pedestrian", "zoo", "military", "aerodrome",
];
const BASEMAP_BUILT = {
    light: { fill: "#ffffff", edge: "#b0aea6" },
    dark: { fill: "#6c6c68", edge: "#121211" },
};
// Railways take the built system's own visible grey: the road edge on
// light, the road fill on dark (a step stronger was the other
// candidate). `service` (sidings, spurs, yards)
// is that color 40% of the way to a neutral ground.
const BASEMAP_RAIL = {
    light: { line: "#b0aea6", service: "#cac9c4", text: "#8a877f" },
    dark: { line: "#6c6c68", service: "#52534f", text: "#8a8a86" },
};
// Wetlands (landuse kind "wetland"; Protomaps keeps no swamp/marsh/bog
// subtype). Wet ground matters to a rider, and the flavor draws no layer
// for that kind, so it would render as plain ground. A tint between
// the scheme's park green and water blue, plus the topo marsh sign
// (small tufts over a dash) from z12. The marks are small, light, and
// spaced well apart: at full topo size and density they read as
// wallpaper over the map. On dark
// the mark is dimmer than the water, not brighter, for the same reason.
const BASEMAP_WETLAND = {
    light: { mark: "#93b6ca", pattern: "wetland-marks-light" },
    dark: { mark: "#5b7a8b", pattern: "wetland-marks-dark" },
};

// Bare rock (landuse kind "bare_rock"), the other ground the flavor
// leaves undrawn that a rider wants to know about: slabs and outcrops
// (44 polygons around NTN Marquette). Same recipe as the
// wetlands: a tint a step greyer than the earth, and sparse outcrop
// marks (small angular stones) in the contour brown from z13, where
// OsmAnd and the topo sheets start showing rock. Sand and beach keep
// their own warmer tint, so the two stay apart.
const BASEMAP_BARE_ROCK = {
    light: { mark: "#a79e91", pattern: "bare-rock-marks-light" },
    dark: { mark: "#6e685e", pattern: "bare-rock-marks-dark" },
};

// Mark drawers, one per ground kind, over a cell whose marks sit on
// staggered rows or scattered positions so the repeat reads as
// scattered marks rather than a grid. Wetlands are large, so their
// cell is wide with two marks (the round-13 spacing). Outcrops are
// often a few tens of meters across and at that spacing most caught no
// mark at all, but two marks in a small cell repeat as a visible
// lattice at z16, so rock scatters five over the wide cell instead:
// two and a half times the wetland density, no rows.
const WETLAND_CELL = { w: 64, h: 42, at: [[14, 14], [46, 35]] };
const BARE_ROCK_CELL = { w: 64, h: 42, at: [[9, 8], [39, 5], [55, 21], [21, 27], [42, 35]] };

function drawWetlandMarks(ctx) {
    for (const [x, y] of WETLAND_CELL.at) {
        ctx.moveTo(x - 3.5, y); ctx.lineTo(x + 3.5, y);
        ctx.moveTo(x, y - 0.4); ctx.lineTo(x, y - 3.4);
        ctx.moveTo(x - 1.1, y - 0.4); ctx.lineTo(x - 2.5, y - 2.6);
        ctx.moveTo(x + 1.1, y - 0.4); ctx.lineTo(x + 2.5, y - 2.6);
    }
}

// A small boulder: a lopsided four-sided outline with one facet line,
// the topo rock-outcrop sign at the tuft's size. Each mark in the cell
// is turned a little so no two read as the same stamp.
function drawBareRockMarks(ctx) {
    const shape = [[-3, 1.5], [-2, -1.6], [1.6, -2.1], [3, 1]];
    BARE_ROCK_CELL.at.forEach(([x, y], i) => {
        const a = [0, 0.5, -0.4, 0.9, -0.8][i];
        const cos = Math.cos(a), sin = Math.sin(a);
        const pt = ([px, py]) => [x + px * cos - py * sin, y + px * sin + py * cos];
        shape.forEach((p, j) => {
            const [qx, qy] = pt(p);
            if (j === 0) ctx.moveTo(qx, qy); else ctx.lineTo(qx, qy);
        });
        ctx.closePath();
        const [fx, fy] = pt([-2, -1.6]), [gx, gy] = pt([0.3, 1.5]);
        ctx.moveTo(fx, fy); ctx.lineTo(gx, gy);
    });
}

const GROUND_PATTERNS = [
    { schemes: BASEMAP_WETLAND, cell: WETLAND_CELL, draw: drawWetlandMarks },
    { schemes: BASEMAP_BARE_ROCK, cell: BARE_ROCK_CELL, draw: drawBareRockMarks },
];

// Registered by the map's missing-image resolver: the basemap
// references the patterns from the first style, before anything else
// could add them. MapLibre 6 awaits the resolver before deciding an
// image is missing; its styleimagemissing event fires only after that
// decision and the console warning is logged regardless, so the event
// cannot stand in. Like every fill pattern, the marks grow with the
// map through a zoom level and return to size at the next one (the
// pattern is fixed to the tile, not the screen); that is MapLibre's
// behavior and was seen and accepted in the lab.
function registerGroundPattern(id) {
    const grain = Object.keys(GROUND_GRAIN).find((k) => GROUND_GRAIN[k] === id);
    if (grain) {
        if (map.hasImage(id)) return;
        const ratio = 2, size = GROUND_GRAIN_CELL;
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = size * ratio;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.scale(ratio, ratio);
        drawGroundGrain(ctx, size, grain === "dark");
        map.addImage(id, {
            width: size * ratio,
            height: size * ratio,
            data: ctx.getImageData(0, 0, size * ratio, size * ratio).data,
        }, { pixelRatio: ratio });
        return;
    }
    let scheme = null, ground = null;
    for (const kind of GROUND_PATTERNS) {
        scheme = Object.values(kind.schemes).find((s) => s.pattern === id);
        if (scheme) { ground = kind; break; }
    }
    if (!scheme || map.hasImage(id)) return;
    const ratio = 2, { w, h } = ground.cell;
    const canvas = document.createElement("canvas");
    canvas.width = w * ratio;
    canvas.height = h * ratio;
    const ctx = canvas.getContext("2d");
    ctx.scale(ratio, ratio);
    ctx.strokeStyle = scheme.mark;
    ctx.lineWidth = 0.8;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ground.draw(ctx);
    ctx.stroke();
    map.addImage(id, {
        width: w * ratio,
        height: h * ratio,
        data: ctx.getImageData(0, 0, w * ratio, h * ratio).data,
    }, { pixelRatio: ratio });
}

const _flavorKeys = (keys, color) => Object.fromEntries(keys.map((k) => [k, color]));

// The ground the color check measures against: the pale neutral the
// basemap wore until 2026-Dec, safe under any trail color and for that
// reason the same on every map. It is never drawn now; a picked color
// has to do no worse than these (basemapGround).
const BASEMAP_NEUTRAL = {
    light: { earth: "#f2f2f0", wood: "#e0e6d4", water: "#a8c5d6" },
    dark: { earth: "#2c2d2a", wood: "#31362b", water: "#33434f" },
};

// Everything but the ground, which basemapGround supplies per map.
const BASEMAP_FLAVOR_OVERRIDES = {
    light: {
        railway: BASEMAP_RAIL.light.line,
        ..._flavorKeys(BASEMAP_BUILT_FILL_KEYS, BASEMAP_BUILT.light.fill),
        ..._flavorKeys(BASEMAP_BUILT_EDGE_KEYS, BASEMAP_BUILT.light.edge),
    },
    dark: {
        railway: BASEMAP_RAIL.dark.line,
        ..._flavorKeys(BASEMAP_BUILT_FILL_KEYS, BASEMAP_BUILT.dark.fill),
        ..._flavorKeys(BASEMAP_BUILT_EDGE_KEYS, BASEMAP_BUILT.dark.edge),
        roads_label_minor: "#8a8a86", roads_label_major: "#9c9c98",
    },
};

// The stock flavor with our overrides applied. Both style builders
// (buildStyle and rebuildBasemapLayers) go through this instead of
// calling basemaps.namedFlavor directly. Returns a fresh merged
// object; never mutates the vendor flavor (the vendored basemaps
// bundle exposes its exports through getter-only properties, so
// in-place patching is a silent no-op anyway).
function resolvedNamedFlavor(name) {
    const flavor = basemaps.namedFlavor(name);
    const overrides = BASEMAP_FLAVOR_OVERRIDES[name];
    if (!overrides) return flavor;
    const g = basemapGround(name);
    const merged = Object.assign({}, flavor, overrides, {
        background: g.background, earth: g.earth,
        wood_a: g.wood, wood_b: g.wood, park_a: g.park, park_b: g.park,
        scrub_a: g.scrub, scrub_b: g.scrub,
        water: g.water, sand: g.sand, beach: g.sand,
        // Urban landuse is folded into the open ground.
        ..._flavorKeys(BASEMAP_URBAN_KEYS, g.earth),
        buildings: g.buildings,
    });
    // Dusk's road-label halos are its ground color.
    if (name === "dark") {
        merged.roads_label_minor_halo = g.earth;
        merged.roads_label_major_halo = g.earth;
    }
    merged.landcover = Object.assign({}, flavor.landcover, g.landcover);
    return merged;
}

// ============================================================
// The ground: picked per map from its trail colors
// ============================================================
// A ground that is safe under any trail color has to be a pale neutral
// (BASEMAP_NEUTRAL), the same on every map. This one commits to real
// greens and blues instead, and stays safe by CHECKING: for each
// scheme it tries a short list of woods, water and open-ground colors against the colors
// this map's trails really draw in, and keeps the most colorful one
// that hides no more trail than the neutral ground does. So a map of
// green routes gets a different green ground than a map of blue ones.
// Chosen in the Style Lab over nine maps (2026-Dec; candidates,
// measurements and every rejected idea are in
// .claude/plans/style-lab-basemap.md).
//
// "Hides no more trail" is two tests, both by segment count: the share
// of trail segments under 1.5:1 against the candidate (where a line
// and its ground start to merge) and the share under 3:1 (WCAG 1.4.11,
// the floor for graphics) may each be at most one point above the
// neutral ground's share. The trail casing is not counted, so the test
// is on the conservative side.
//
// With it come a hairline shoreline, a paper grain on the land, and a
// hillshade 1.4 times stronger and tinted to match (see
// addTerrainLayers). Dusk is drawn darker than its colors below,
// as far as the same two tests allow (GROUND_NIGHT).

// The grounds the check does not pick: they hold too little of a map,
// or carry no trails, to be worth solving. `earth` is the open ground
// at full strength; the check may pull it back toward the neutral one.
const BASEMAP_COLOR_FIXED = {
    light: {
        earth: "#f5efdd", sand: "#f2e3b1", buildings: "#e3dac6",
        buildingsNear: "#d0c5aa",
        landcover: { farmland: "#ebe8c3", barren: "#ece3cc", urban_area: "#efe9d9" },
        rock: "#e2dbcd",
    },
    dark: {
        earth: "#262b2d", sand: "#3b3729", buildings: "#21262a",
        buildingsNear: "#3d4447",
        landcover: { farmland: "#30382b", barren: "#34322b", urban_area: "#252a2d" },
        rock: "#36352f",
    },
};
// What the check tries, as HSL hues, saturations and lightnesses, in
// the order tried (a tie keeps the earlier one). Woods stay between
// yellow-green and green; water stays a calm blue, since a richer blue
// made a large lake (Lake Superior at Harlow Lake) the loudest thing
// on the map.
const GROUND_CANDIDATES = {
    light: {
        wood: { hues: [75, 90, 105, 120, 135], sats: [0.30, 0.45, 0.60], lights: [0.90, 0.86, 0.82, 0.78] },
        water: { hues: [190, 200, 210, 220], sats: [0.35, 0.50], lights: [0.80, 0.74] },
    },
    dark: {
        wood: { hues: [75, 90, 105, 120, 135], sats: [0.15, 0.25, 0.35], lights: [0.16, 0.19, 0.22] },
        water: { hues: [190, 200, 210, 220], sats: [0.25, 0.40], lights: [0.20, 0.25] },
    },
};
// Dusk's grounds are mixed this far toward near-black, so the routes
// carry the map at night. The first strength whose open ground passes
// the check is used; a map with black routes ends at 0.
const GROUND_NIGHT = [7, 9, 11];
const GROUND_NIGHT_STEPS = [0.42, 0.3, 0.2, 0.1, 0];
// How far the open ground may sit from the neutral one toward
// BASEMAP_COLOR_FIXED's, strongest first.
const GROUND_EARTH_STEPS = [1, 0.75, 0.5, 0.25, 0];

// Colors here are [r, g, b] in whole 0-255 steps. Every mix rounds, as
// the drawn color will, so a color is tested exactly as it is drawn.
const _groundMix = (a, b, t) => a.map((x, i) => Math.round(x + (b[i] - x) * t));
const _groundCss = (c) => `rgb(${c[0]},${c[1]},${c[2]})`;
function _groundHsl(h, s, l) {
    const f = (n) => {
        const k = (n + h / 30) % 12;
        return Math.round(255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
    };
    return [f(0), f(8), f(4)];
}
function _groundLuminance(c) {
    const v = c.map((x) => x / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
    return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
}
// WCAG contrast ratio.
function _groundContrast(a, b) {
    const la = _groundLuminance(a), lb = _groundLuminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
// A color's hue in degrees, or null for a near-grey, which has none to
// keep away from.
function _groundHue(c) {
    const [r, g, b] = c.map((x) => x / 255);
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    if (d < 0.15) return null;
    const h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return (h * 60 + 360) % 360;
}
// A CSS color as [r, g, b], or null. Configs and OSM use names
// ("silver", "navy") as well as hex. Plain hex is read directly, so
// the ground's own constants never depend on a canvas; anything else
// goes through one, which keeps the value it held for a color it does
// not know. Two different held values tell that case from a color
// that happens to equal one of them. A translucent color counts by its
// own channels: it is a trail on the map all the same.
let _groundColorCtx;
function _groundRgb(css) {
    if (typeof css !== "string" || !css.trim()) return null;
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(css.trim());
    if (hex) {
        const h = hex[1].length === 3 ? hex[1].replace(/./g, "$&$&") : hex[1];
        return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
    }
    if (_groundColorCtx === undefined) _groundColorCtx = document.createElement("canvas").getContext("2d");
    const ctx = _groundColorCtx;
    if (!ctx) return null;
    const resolve = (held) => { ctx.fillStyle = held; ctx.fillStyle = css.trim(); return ctx.fillStyle; };
    const v = resolve("#010203");
    if (v !== resolve("#030201")) return null;
    if (/^#[0-9a-f]{6}$/.test(v)) return [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16));
    const m = /^rgba?\((\d+), (\d+), (\d+)/.exec(v);
    return m ? [+m[1], +m[2], +m[3]] : null;
}

// The colors this map's trails draw in, as [[r, g, b], segments].
// The build counts the segments (CONFIG.trailCensus, see
// _trail_census in template_inject.py): by relation for a route-mode
// relation, by the way's rating for a difficulty-mode one. The colors
// are resolved here, by the functions the lanes use, so an override or
// a dash color counts as it draws. On a map with any difficulty-mode
// relation the whole scale counts, at one segment for a rating the
// data does not use yet, so the ground does not move the day a new
// rating first appears.
let _groundTrailColors = null;
function groundTrailColors() {
    if (_groundTrailColors) return _groundTrailColors;
    const census = CONFIG.trailCensus || {};
    const count = new Map();
    const add = (css, weight, onlyIfNew) => {
        const c = _groundRgb(css);
        if (!c) return;
        const key = c.join(",");
        const had = count.get(key);
        if (had && onlyIfNew) return;
        count.set(key, [c, (had ? had[1] : 0) + weight]);
    };
    for (const [id, n] of Object.entries(census.routes || {})) {
        const info = CONFIG.routes[id];
        // Both colors of a two-color dash are on the map, half each, and
        // so are both colors of a striped lane.
        const colors = info?.tapeLane ? info.tapeColors
            : info && Array.isArray(info.dashColors) && info.dashColors.length >= 2
                ? info.dashColors.slice(0, 2)
                : [effectiveRouteColor(info)];
        for (const c of colors) add(c, n / colors.length);
    }
    for (const [value, n] of Object.entries(census.ratings || {})) {
        add(difficultyColor(aspectLevel(TECH_ASPECT, value)), n);
    }
    if (census.unrated) add(CONFIG.defaultTrailColor, census.unrated);
    if (Object.keys(CONFIG.routes).some((id) => !isRouteMode(id))) {
        for (const k of SCHEME_KEYS.values()) add(k.def.color, 1, true);
        add(CONFIG.defaultTrailColor, 1, true);
    }
    _groundTrailColors = [...count.values()];
    return _groundTrailColors;
}

// The share of trail segments whose color is under `floor`:1 against
// a ground color.
function _groundHiddenShare(ground, floor) {
    let hidden = 0, all = 0;
    for (const [c, n] of groundTrailColors()) {
        all += n;
        if (_groundContrast(c, ground) < floor) hidden += n;
    }
    return all ? hidden / all : 0;
}
const _groundPasses = (c, neutral) =>
    _groundHiddenShare(c, 1.5) <= _groundHiddenShare(neutral, 1.5) + 0.01
    && _groundHiddenShare(c, 3) <= _groundHiddenShare(neutral, 3) + 0.01;

// The most colorful candidate that passes as drawn, or null when none
// does. Among equally colorful ones, the hue farthest from any trail's
// own hue.
function _groundPick(neutral, candidates, dark, drawn) {
    const clearance = (h) => {
        let best = 180;
        for (const [c] of groundTrailColors()) {
            const th = _groundHue(c);
            if (th !== null) best = Math.min(best, Math.abs(((h - th + 540) % 360) - 180));
        }
        return best;
    };
    let best = null;
    for (const h of candidates.hues) for (const s of candidates.sats) for (const l of candidates.lights) {
        const c = _groundHsl(h, s, l);
        if (!_groundPasses(drawn(c), neutral)) continue;
        const score = s * (dark ? l : 1 - l) * 10 + clearance(h) / 180;
        if (!best || score > best.score) best = { c, score };
    }
    return best ? best.c : null;
}

// The color style's ground for a scheme ("light" or "dark"), every
// color as it is drawn. Worked out once per scheme: nothing it reads
// changes after boot.
const _basemapGrounds = {};
function basemapGround(name) {
    if (_basemapGrounds[name]) return _basemapGrounds[name];
    const dark = name === "dark";
    const neutral = BASEMAP_NEUTRAL[name];
    const fixed = BASEMAP_COLOR_FIXED[name];
    const rgb = (css) => _groundRgb(css);
    const neutralEarth = rgb(neutral.earth);

    // Open ground and the night strength are settled together: the
    // strongest darkening under which some open ground passes, and for
    // it the open ground nearest full strength.
    let night = 0, earth = neutralEarth;
    pick:
    for (const k of dark ? GROUND_NIGHT_STEPS : [0]) {
        for (const t of GROUND_EARTH_STEPS) {
            const e = _groundMix(neutralEarth, rgb(fixed.earth), t);
            if (_groundPasses(_groundMix(e, GROUND_NIGHT, k), neutralEarth)) {
                night = k;
                earth = e;
                break pick;
            }
        }
    }
    // Each ground carries the night strength it is drawn at. When no
    // woods or water candidate passes, the neutral color stands and is
    // drawn undarkened: it is the baseline only as it is, and darkening
    // it was never checked (at Shelden that hid a near-black route on
    // the lake).
    const drawn = (c) => _groundMix(c, GROUND_NIGHT, night);
    const pick = (neutralCss, candidates) => {
        const c = _groundPick(rgb(neutralCss), candidates, dark, drawn);
        return c ? { c, k: night } : { c: rgb(neutralCss), k: 0 };
    };
    const at = (c) => ({ c, k: night });
    const land = at(earth);
    const wood = pick(neutral.wood, GROUND_CANDIDATES[name].wood);
    const water = pick(neutral.water, GROUND_CANDIDATES[name].water);
    const css = (g) => _groundCss(_groundMix(g.c, GROUND_NIGHT, g.k));
    // A step from one ground toward another, darkened once when both
    // are drawn at the same strength.
    const between = (a, b, t) => a.k === b.k
        ? css({ c: _groundMix(a.c, b.c, t), k: a.k })
        : _groundCss(_groundMix(_groundMix(a.c, GROUND_NIGHT, a.k), _groundMix(b.c, GROUND_NIGHT, b.k), t));
    const fixedCss = (v) => css(at(rgb(v)));

    // The grounds between woods and open ground are steps from one to
    // the other, and a wetland sits between woods and water.
    const scrub = between(wood, land, 0.25);
    const g = {
        night,
        background: css(land), earth: css(land),
        wood: css(wood), park: between(wood, land, 0.12), scrub,
        water: css(water), sand: fixedCss(fixed.sand), buildings: fixedCss(fixed.buildings),
        buildingsNear: fixedCss(fixed.buildingsNear),
        landcover: {
            forest: css(wood), scrub, grassland: between(wood, land, 0.45),
            farmland: fixedCss(fixed.landcover.farmland),
            barren: fixedCss(fixed.landcover.barren),
            urban_area: fixedCss(fixed.landcover.urban_area),
        },
        wetland: between(wood, water, 0.45),
        rock: fixedCss(fixed.rock),
        // The shoreline is the water's own color a step toward the
        // scheme's ink. It is a line, not a ground, and is not darkened.
        shore: _groundCss(_groundMix(water.c, dark ? [255, 255, 255] : [0, 0, 0], 0.28)),
    };
    _basemapGrounds[name] = g;
    return g;
}

// Paper grain: fine specks and a few short fibers over the land, so
// the ground reads as a printed sheet and not a flat screen fill.
// Tried against a half-strength grain, an even stipple, fibers alone,
// sparse flecks and a grain fixed to the screen; soft mottled patches
// were rejected outright, since they read as terrain that is not
// there. A fixed seed, so every device draws the same sheet. Like the
// ground marks, it is pinned to the tile (see registerGroundPattern).
const GROUND_GRAIN = { light: "ground-grain-light", dark: "ground-grain-dark" };
const GROUND_GRAIN_CELL = 96;
function drawGroundGrain(ctx, size, dark) {
    let seed = 20261222;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 2000; i++) {
        const pale = rnd() < (dark ? 0.75 : 0.3);
        ctx.fillStyle = pale
            ? `rgba(255,255,255,${(dark ? 0.02 + 0.05 * rnd() : 0.12 + 0.25 * rnd()).toFixed(3)})`
            : `rgba(50,38,16,${(dark ? 0.06 + 0.16 * rnd() : 0.025 + 0.075 * rnd()).toFixed(3)})`;
        ctx.fillRect(rnd() * size, rnd() * size, 0.5 + rnd() * 0.7, 0.5 + rnd() * 0.7);
    }
    ctx.lineWidth = 0.5;
    for (let i = 0; i < 26; i++) {
        const x = rnd() * size, y = rnd() * size, a = rnd() * Math.PI, len = 3 + rnd() * 6;
        ctx.strokeStyle = dark
            ? `rgba(255,255,255,${(0.03 + 0.04 * rnd()).toFixed(3)})`
            : `rgba(70,52,24,${(0.04 + 0.07 * rnd()).toFixed(3)})`;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x + Math.cos(a) * len, y + Math.sin(a) * len);
        ctx.stroke();
    }
}

// Layer ids the color style adds, and the ones it moves.
const BASEMAP_GRAIN_LAYER = "earth_grain";
const BASEMAP_SHORE_LAYER = "water_shore";
const BASEMAP_RIVER_SHORE_LAYER = "water_river_shore";
const BASEMAP_STREAM_SHORE_LAYER = "water_stream_shore";
// The shoreline is not the outline of the water polygons. The build
// generates it (scripts/basemap_water_joins.py) as lines of kind=shore
// in the `water` source-layer: one outline around the water areas
// taken together with the river funnels, the short polygons (kind=join)
// the build adds where a river drawn as a line meets water drawn as an
// area. Outlining the polygons drew a line across a river wherever its
// traced banks stopped or two traced sections met.
//
// Bottom to top, all under the water fill. The edges of the line
// waterways come first, so no edge crosses a ribbon where two meet.
// The shoreline is under the ribbons too: a funnel narrows to less
// than the river's ribbon, and from where the ribbon is the wider of
// the two it is the ribbon's edge that shows, not the funnel's.
const BASEMAP_WATERWAY_LAYERS = [
    BASEMAP_RIVER_SHORE_LAYER, BASEMAP_STREAM_SHORE_LAYER, BASEMAP_SHORE_LAYER,
    "water_stream", "water_river"];
// A stream's ribbon, in px by zoom. A hairline where streams first
// appear, widening to a ribbon thinner than any river's: as a hairline
// at every zoom a stream read as one more contour line.
const STREAM_WIDTH = ["interpolate", ["linear"], ["zoom"], 14, 0.5, 15, 1.5, 18, 4];
// Shoreline width by zoom. A hairline: at 0.6 and at full weight the
// outline was the heaviest line on the map.
const _shoreWidth = (k) => ["interpolate", ["linear"], ["zoom"],
    10, 0.6 * k, 14, 1.6 * k, 17, 2.6 * k];

// Edits to the flavor's layer list that colors alone cannot express.
// Both style builders (buildStyle and rebuildBasemapLayers) run the
// list through this BEFORE remembering the stock filters, so the
// generated-path season filter (applyBasemapDrawnPathFilter) covers
// the casing layer added here. Without that, a hairline would stay
// under every drawn route.
const BASEMAP_PATH_FILL_LAYERS = ["roads_other", "roads_bridges_other", "roads_tunnels_other"];
const BASEMAP_PATH_CASING_LAYER = "roads_other_casing";
const BASEMAP_RESTRICTED_MARKS_LAYER = "roads_other_restricted";
const BASEMAP_RESTRICTED_ROAD_MARKS_LAYER = "roads_minor_restricted";

function styleBasemapLayers(layers, scheme) {
    const dark = scheme === "dark";
    const name = dark ? "dark" : "light";
    const built = BASEMAP_BUILT[name];
    const g = basemapGround(name);
    // Things drawn INTO the ground take its color: the dashes inside a
    // railway line, a halo that should vanish into the ground.
    const earthColor = g.earth;
    const byId = (id) => layers.find((l) => l.id === id);

    // Buildings are part of the ground at the zooms a rider reads a
    // trail system at, where a suburb's houses would be speckle under
    // the lanes. Closer in they are landmarks (the pavilion at a
    // venue, the shop at a trailhead), so from z14 to z16 they firm up
    // and take a hairline in the built system's edge color.
    const buildings = byId("buildings");
    if (buildings) {
        buildings.paint["fill-color"] = ["interpolate", ["linear"], ["zoom"],
            14, g.buildings, 16, g.buildingsNear];
        buildings.paint["fill-opacity"] = ["interpolate", ["linear"], ["zoom"], 14, 0.5, 16, 1];
        layers.splice(layers.indexOf(buildings) + 1, 0, {
            id: "buildings_edge",
            type: "line",
            source: buildings.source,
            "source-layer": "buildings",
            filter: buildings.filter,
            minzoom: 15.5,
            paint: {
                "line-color": built.edge,
                "line-width": ["interpolate", ["linear"], ["zoom"], 16, 0.5, 19, 1],
                "line-opacity": ["interpolate", ["linear"], ["zoom"], 15.5, 0, 16.5, 0.8],
            },
        });
    }

    // County, township, and city limits (kind_detail is the OSM
    // admin_level; 4 is a state) say nothing to a rider, and in survey
    // grid country they cross the map as long straight hairlines that
    // read as a rendering fault over the hillshade.
    const boundaries = byId("boundaries");
    if (boundaries) boundaries.filter = ["all", boundaries.filter, ["<=", "kind_detail", 4]];

    // Paths and tracks: the thin end of the one built system. Same fill
    // and edge as the roads, far thinner than the flavor's own path line
    // (0.5 to 12 px), with an edge a little under the service road's.
    // The flavor gives plain paths no casing at all, and on this ground
    // a thin white line needs one: without it paths were white on white
    // on every lit slope.
    const width = ["interpolate", ["exponential", 1.6], ["zoom"], 13, 0.5, 16, 1.3, 20, 4.5];
    const other = byId("roads_other");
    if (other) {
        layers.splice(layers.indexOf(other), 0, {
            id: BASEMAP_PATH_CASING_LAYER,
            type: "line",
            source: other.source,
            "source-layer": "roads",
            filter: other.filter,
            paint: {
                "line-color": built.edge,
                "line-gap-width": width,
                "line-width": ["interpolate", ["linear"], ["zoom"], 13, 0.5, 16, 0.7, 20, 1],
            },
        });
    }
    for (const id of BASEMAP_PATH_FILL_LAYERS) {
        const l = byId(id);
        if (!l) continue;
        l.paint["line-color"] = built.fill;
        l.paint["line-width"] = width;
        delete l.paint["line-dasharray"];
    }

    // Railways. The flavor draws only faint cross hatches (50% opacity,
    // no line under them) and labels nothing, which left the ore lines
    // around RAMBA close to invisible in both themes. Drawn the way the
    // main OSM style does instead: a grey line with ground-colored
    // dashes inside it, and sidings, spurs and yards (the `service`
    // property) lighter and narrower so a yard reads as a fan of quiet
    // tracks beside the main line. Cross ticks were the other
    // candidate and meshed together in a yard.
    const rail = byId("roads_rail");
    if (rail) {
        const c = BASEMAP_RAIL[dark ? "dark" : "light"];
        const ground = earthColor;
        const byService = (main, service) => ["interpolate", ["exponential", 1.6], ["zoom"],
            ...[10, 14, 17, 20].flatMap((z, i) => [z, ["case", ["has", "service"], service[i], main[i]]])];
        delete rail.paint["line-dasharray"];
        rail.paint["line-color"] = ["case", ["has", "service"], c.service, c.line];
        rail.paint["line-opacity"] = ["case", ["has", "is_tunnel"], 0.45, 1];
        rail.paint["line-width"] = byService([1.2, 2.6, 3.6, 6], [0.8, 1.4, 2, 3.4]);
        const dashes = (id, minzoom, service, width) => ({
            id, type: "line", source: rail.source, "source-layer": "roads", minzoom,
            filter: ["all", ["==", "kind", "rail"], [service ? "has" : "!has", "service"], ["!has", "is_tunnel"]],
            paint: { "line-color": ground, "line-dasharray": [5, 5], "line-width": width },
        });
        layers.splice(layers.indexOf(rail) + 1, 0,
            dashes("roads_rail_dashes_service", 14, true,
                ["interpolate", ["exponential", 1.6], ["zoom"], 14, 0.6, 17, 0.9, 20, 1.6]),
            dashes("roads_rail_dashes", 12, false,
                ["interpolate", ["exponential", 1.6], ["zoom"], 10, 0.5, 14, 1.2, 17, 1.7, 20, 3]),
            {
                id: "roads_labels_rail", type: "symbol", source: rail.source, "source-layer": "roads",
                minzoom: 12,
                filter: ["all", ["==", "kind", "rail"], ["has", "name"], ["!has", "service"]],
                layout: {
                    "symbol-placement": "line",
                    "symbol-spacing": 350,
                    "text-field": ["coalesce", ["get", "name:en"], ["get", "name"]],
                    "text-font": ["Noto Sans Regular"],
                    "text-size": 11,
                    "text-letter-spacing": 0.05,
                    "text-max-angle": 35,
                    "text-offset": [0, -0.9],
                },
                paint: { "text-color": c.text, "text-halo-color": ground, "text-halo-width": 1.2 },
            });
    }

    // Bare rock and wetlands go after the landuse fills and just before
    // water, so hillshade, contours, water, and roads all draw over
    // them. Each is a tint plus a marks layer; the marks fade in over
    // one zoom level from `from`.
    const water = byId("water");
    // The extract files swimming pools under water. They are not
    // drawn; the build leaves them out of the shoreline to match
    // (basemap_water_joins.py KIND_POOL).
    if (water) water.filter = ["all", water.filter, ["!=", "kind", "swimming_pool"]];
    const park = byId("landuse_park");
    if (water && park) {
        const ground = (id, kind, pattern, tint, from) => [{
            id,
            type: "fill",
            source: park.source,
            "source-layer": "landuse",
            filter: ["==", "kind", kind],
            // same fade-in as the park fill under it
            paint: { "fill-color": tint, "fill-opacity": ["interpolate", ["linear"], ["zoom"], 6, 0, 11, 1] },
        }, {
            id: `${id}_marks`,
            type: "fill",
            source: park.source,
            "source-layer": "landuse",
            filter: ["==", "kind", kind],
            minzoom: from,
            paint: {
                "fill-pattern": pattern,
                "fill-opacity": ["interpolate", ["linear"], ["zoom"], from, 0, from + 1, 0.7],
            },
        }];
        layers.splice(layers.indexOf(water), 0,
            ...ground("landuse_bare_rock", "bare_rock", BASEMAP_BARE_ROCK[name].pattern, g.rock, 13),
            ...ground("landuse_wetland", "wetland", BASEMAP_WETLAND[name].pattern, g.wetland, 11.5));
    }

    if (water) {
        // The grain is a fill over the land polygons, above every
        // ground fill and mark and under the terrain. Not a background
        // layer: MapLibre never asks the missing-image resolver for a
        // background-pattern, so the image was never made and the
        // layer drew nothing.
        layers.splice(layers.indexOf(water), 0, {
            id: BASEMAP_GRAIN_LAYER,
            type: "fill",
            source: water.source,
            "source-layer": "earth",
            filter: ["==", "$type", "Polygon"],
            paint: { "fill-pattern": GROUND_GRAIN[name] },
        });

        // Shoreline. Water areas get an outline, and a river or stream
        // mapped as a way alone gets the same edge on each side of its
        // ribbon, so the two kinds of water read as one system. The
        // water fill above covers the inner half of the outline, so it
        // is drawn at twice the width it shows at.
        layers.splice(layers.indexOf(water), 0, {
            id: BASEMAP_SHORE_LAYER,
            type: "line",
            source: water.source,
            "source-layer": "water",
            filter: ["==", "kind", "shore"],
            layout: { "line-join": "round", "line-cap": "round" },
            paint: { "line-color": g.shore, "line-width": _shoreWidth(0.7) },
        });
        const stream = byId("water_stream");
        if (stream) {
            // The flavor draws no canal mapped as a way alone, and a
            // canal holds water like any stream.
            stream.filter = ["in", "kind", "stream", "canal"];
            layers.splice(layers.indexOf(stream), 0, {
                id: BASEMAP_STREAM_SHORE_LAYER,
                type: "line",
                source: stream.source,
                "source-layer": "water",
                minzoom: stream.minzoom,
                filter: stream.filter,
                layout: { "line-join": "round", "line-cap": "round" },
                paint: {
                    "line-color": g.shore,
                    "line-gap-width": STREAM_WIDTH,
                    "line-width": _shoreWidth(0.35),
                    // Fades in with the ribbon: where a stream first
                    // appears it is one hairline, not three.
                    "line-opacity": ["interpolate", ["linear"], ["zoom"], 14, 0, 15, 1],
                },
            });
            stream.layout = Object.assign({}, stream.layout, { "line-join": "round", "line-cap": "round" });
            stream.paint["line-width"] = STREAM_WIDTH;
            stream.paint["line-color"] = ["interpolate", ["linear"], ["zoom"], 14, g.shore, 15, g.water];
        }
        const river = byId("water_river");
        if (river) {
            layers.splice(layers.indexOf(river), 0, {
                id: BASEMAP_RIVER_SHORE_LAYER,
                type: "line",
                source: river.source,
                "source-layer": "water",
                filter: river.filter,
                layout: { "line-join": "round", "line-cap": "round" },
                paint: {
                    "line-color": g.shore,
                    "line-gap-width": river.paint["line-width"],
                    // The weight an area's shoreline shows at, so a
                    // river keeps one outline from its line through a
                    // funnel into its banks. (Half that, as it was,
                    // showed as a fainter edge wherever the two met.)
                    "line-width": _shoreWidth(0.35),
                },
            });
            river.layout = Object.assign({}, river.layout, { "line-join": "round", "line-cap": "round" });
            // Too thin below z13 to show a fill between two edges, so
            // there the river is the edge color.
            river.paint["line-color"] = ["interpolate", ["linear"], ["zoom"], 13, g.shore, 15, g.water];
        }
        // A river is often mapped twice: its banks as an area AND a way
        // down the middle. Drawn above the area, as the flavor orders
        // them, the way's edges showed as a channel inside the river
        // (Huron River, Island Lake). So every waterway line goes UNDER
        // the water areas: an area covers its own centerline, and a
        // stream running into a pond ends at its shore. Terrain then
        // goes under these lines too (terrainBeforeLayer), or it would
        // shade a stream.
        const lines = BASEMAP_WATERWAY_LAYERS.map(byId).filter(Boolean);
        for (const l of lines) layers.splice(layers.indexOf(l), 1);
        layers.splice(layers.indexOf(water), 0, ...lines);
    }

    // A way nobody may use (access=private|no) keeps the full path line
    // and carries small Xs along it. It must stay easy to find, because
    // in an emergency getting out trumps an access restriction, but the
    // map must not invite anyone onto it. A fainter line was tried and
    // only made the way harder to find; Xs with no line under them read
    // as noise. Upright Xs: rotated
    // with the line, an X on a diagonal stretch reads as a plus sign.
    //
    // The service roads and minor streets the build generates carry the
    // same tag (a private drive off a trailhead road, a gated street),
    // and get the same Xs, in a layer of their own above the road fills.
    // Their halo is the road's fill and not the ground, which would show
    // as a tan smudge on a white road, and on dusk's grey road the X
    // takes the road's dark edge, as the path's grey X is lost on it.
    //
    // Bridge and tunnel stretches carry the Xs too: the flavor draws
    // them in layers of their own, and a private way whose Xs stopped
    // at a bridge read as open across it. One layer per kind covers all
    // three levels, since the promote lifts every basemap symbol above
    // the road fills anyway.
    const anyLevel = (filter) => filter.filter((c) =>
        !(Array.isArray(c) && c[0] === "!has" && ["is_tunnel", "is_bridge"].includes(c[1])));
    const restrictedMarks = (id, filter, color, halo) => ({
        id,
        type: "symbol",
        source: other.source,
        "source-layer": "roads",
        filter: ["all", filter, ["in", "access", "private", "no"]],
        layout: {
            "symbol-placement": "line",
            "symbol-spacing": ["interpolate", ["linear"], ["zoom"], 14, 14, 17, 20, 20, 30],
            "text-field": "\u00d7",
            "text-font": ["Noto Sans Regular"],
            "text-size": ["interpolate", ["linear"], ["zoom"], 14, 9, 17, 12, 20, 16],
            "text-allow-overlap": true,
            "text-ignore-placement": true,
            "text-rotation-alignment": "viewport",
            "text-padding": 0,
        },
        paint: { "text-color": color, "text-halo-color": halo, "text-halo-width": 0.8 },
    });
    if (other) {
        const pathX = dark ? "#9d9d98" : "#87847c";
        layers.splice(layers.indexOf(other) + 1, 0,
            restrictedMarks(BASEMAP_RESTRICTED_MARKS_LAYER, anyLevel(other.filter), pathX, earthColor));
        const minor = byId("roads_minor");
        if (minor) {
            layers.splice(layers.indexOf(minor) + 1, 0, restrictedMarks(
                BASEMAP_RESTRICTED_ROAD_MARKS_LAYER,
                ["==", "kind", "minor_road"],
                dark ? built.edge : pathX, built.fill));
        }
    }

    // The Xs say "keep off" but not why; the name label says it in
    // words, as signage would. Folded into the one name label instead
    // of a second line label, because two labels on a short path fight
    // over placement and the name often lost. The wording follows the
    // tag: "private" often means "with the owner's permission", which
    // "No Access" would overstate. Generated ways carry a plain `name`
    // only, so the flavor's multi-script expression is not needed here.
    const labels = byId("roads_labels_minor");
    if (labels) {
        const access = ["get", "access"];
        const note = ["match", access, "private", "Private", "No Access"];
        // `case` types itself by its first branch, and the flavor's
        // branch is `formatted`, so this one must be too.
        labels.layout["text-field"] = ["case",
            ["all",
                ["match", access, ["private", "no"], true, false],
                ["match", ["get", "kind"], ["other", "path", "minor_road"], true, false]],
            ["format",
                ["case", ["has", "name"], ["concat", ["get", "name"], " (", note, ")"], note], {}],
            labels.layout["text-field"]];
    }
    return layers;
}

// Zoom stops (z10, z14, z18) for a lane's fill and for the casing that
// extends 1 to 1.5 px past it on each side. laneStyleAt turns them into
// the lane layer's width, casing and spacing, and the spacing is the
// fill plus 1 px, so adjacent lanes keep a visible seam. Anything that
// scales a width therefore scales the spacing with it; a featured-route
// width multiplier that did not would make lanes overlap, so there is
// none. Event and regular maps share identical line geometry,
// and featured routes read as foreground through muted backgrounds, draw
// order and labels instead of width.
const TRAIL_WIDTH_STOPS = {
    casingVisible: [3, 6, 10],
    fill: [2, 4, 7],
};

function applyMapPaintForScheme(scheme) {
    const t = mapPaintTokens(scheme);
    if (!map) return;
    // Overlay layers survive a scheme toggle verbatim (setStyle({diff:
    // true}) preserves them), so their scheme colors are re-applied
    // here rather than only at build time. The continuation-arrow halo
    // (basemap-contrasting, or the lift's yellow) belongs to
    // updateClipArrowsDim; without it the arrow edges would freeze at
    // the build-time scheme.
    updateClipArrowsDim();
    // The lane casing and the direction arrows belong to the lane layer,
    // so their colors are swapped through its setters.
    if (laneLayer) {
        laneLayer.setCasingColor(laneCasingColor());
        laneLayer.setArrows(laneArrowOptions());
    }
    for (const id of [TAPE_CASING_LAYER, TAPE_LANE_CASING_LAYER]) {
        if (map.getLayer(id)) map.setPaintProperty(id, "line-color", laneCasingColor());
    }
    // A highlight lives inside the lane layer (syncLaneHighlight) and
    // has no scheme-dependent color.
    if (map.getLayer("hillshade")) {
        map.setPaintProperty("hillshade", "hillshade-shadow-color", t.hillshadeShadow);
        map.setPaintProperty("hillshade", "hillshade-highlight-color", t.hillshadeHighlight);
        map.setPaintProperty("hillshade", "hillshade-accent-color", t.hillshadeAccent);
    }
    if (map.getLayer("contour-lines")) {
        map.setPaintProperty("contour-lines", "line-color", t.contourLine);
        map.setPaintProperty("contour-labels", "text-color", t.contourLabelText);
        map.setPaintProperty("contour-labels", "text-halo-color", t.contourLabelHalo);
    }
    if (map.getLayer("event-line")) {
        map.setPaintProperty("event-line", "line-color", eventShapeColor(t.eventLine));
    }
    // Name labels (decor-*-name*, trail-label-<id>): updateLabels()
    // paints every visible one in the new scheme with its highlight
    // dim, and a hidden one gets its colors when updateLabels shows it.
    updateLabels();
}

// Shared "recede the background" scrim density, used by BOTH the in-map
// highlight wash (the dim-tint layer) and the CSS overlay backdrops
// (--scrim-opacity, published in init() from this value), so the
// highlight wash and the menu backdrops read as one density.
const SCRIM_OPACITY = 0.40;

// Apply a chosen scheme to the live page. Three concerns:
//   1. Persist preference to LS so subsequent visits use it.
//   2. Resolve "auto" → "light"|"dark" via prefers-color-scheme.
//   3. Update <html data-color-scheme>, then rebuild the basemap
//      (Protomaps flavor follows scheme via rebuildBasemapLayers),
//      then re-apply the per-scheme map paint tokens once the new
//      style finishes loading.
//
// Used by the Options Appearance segmented control (rider toggle). The
// OS prefers-color-scheme listener calls showColorScheme, steps 2 and
// 3 alone: an OS flip is not the rider choosing anything, and storing
// "auto" there would pin a curator's auto default for this rider.
function applyColorScheme(rawScheme) {
    // rawScheme is the *intent*: "light", "dark", or "auto". Persist
    // intent (so "auto" stays "auto"), but resolve to a concrete
    // scheme for the data-color-scheme attribute.
    LS.set("mtb.colorScheme", rawScheme);
    showColorScheme(rawScheme);
}

function showColorScheme(rawScheme) {
    let resolved = rawScheme;
    if (resolved === "auto") {
        resolved = window.matchMedia("(prefers-color-scheme: dark)").matches
            ? "dark" : "light";
    }
    if (resolved !== "light" && resolved !== "dark") resolved = "light";
    document.documentElement.setAttribute("data-color-scheme", resolved);
    updateThemeColorMeta(resolved);

    // A plain map.setStyle(buildStyle()) would replace the WHOLE
    // style including the trail/decoration overlays, so trails would
    // vanish until the next page load. rebuildBasemapLayers extracts
    // the overlay layers
    // from the current style, swaps in the new flavor's basemap,
    // and stitches the overlays back in via setStyle({diff: true}).
    // It also re-registers icons and re-applies map paint tokens.
    if (map) {
        rebuildBasemapLayers();
        resetMarkerDimForScheme();
    }
}

// Sync the <meta name="theme-color"> tag with the current scheme so
// installed-PWA mode on Android (and any other UA that paints
// browser chrome from theme-color) flips its status bar between
// the light and dark accent shades. The static value in
// index.html is just the boot-time default; once app.js runs we
// own the value and update it on every applyColorScheme call.
function updateThemeColorMeta(resolved) {
    let meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) {
        meta = document.createElement("meta");
        meta.setAttribute("name", "theme-color");
        document.head.appendChild(meta);
    }
    // Brand the browser chrome with the per-map accent, matching the
    // resolved scheme's shade. The literal fallbacks mirror
    // style.css's framework-default accent for maps built without a
    // CONFIG palette.
    meta.setAttribute("content", resolved === "dark"
        ? (CONFIG.accentDark || "#258cd0")
        : (CONFIG.accentLight || "#1d6fa5"));
}

// Wire the OS prefers-color-scheme listener. Only takes effect when
// the rider's stored preference is "auto", explicit "light" or
// "dark" wins over OS changes. Fires e.g. on iOS sunset shift if the
// device is set to auto-switch.
function watchSystemColorScheme() {
    const mql = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = () => {
        const stored = LS.get("mtb.colorScheme",
            CONFIG.defaultColorScheme || "light");
        if (stored === "auto") showColorScheme("auto");
    };
    mql.addEventListener("change", handler);
}

// ============================================================
// localStorage helpers, UI state persists per-map under
// `<slug>.mtb.*` keys. localStorage is scoped by origin, not by
// path, so without the slug prefix every map served from the same
// domain (e.g. trailmaps.app/bloomer, trailmaps.app/dte) would
// share state, toggling winter on one would flip the other on
// next visit. Prefixing with CONFIG.slug isolates each map's UI
// prefs. All values are purely-functional UI prefs (not personal
// data); falls under the ePrivacy "strictly necessary" exemption,
// no consent banner required. Keys (each stored with the slug
// prefix): mtb.seasonMode, mtb.emergencyOn, mtb.labels,
// mtb.difficulty, mtb.directionArrows, mtb.colorScheme,
// mtb.poi.markers (merged guidepost + emergency trail-marker
// layer), mtb.poi.parking, mtb.poi.trailheads, mtb.poi.hubs,
// mtb.poi.features, mtb.poi.toilets, mtb.poi.drinking_water,
// mtb.poi.bicycle_repair_stations, mtb.routePanelExpanded,
// mtb.welcomed, mtb.fabsLabeled, mtb.currentTrail, mtb.units,
// mtb.savedView (the last camera and highlight, see saveView()). No key
// is shared across maps: every setting belongs to one map.
// ============================================================
// Per-map "what's visible by default on first visit" gate. The build
// emits CONFIG.defaultVisible as a list of layer names that should
// default to ON; everything else defaults to OFF. An unset
// `default_visible` becomes the framework's first-visit set (the
// wayfinding layers: markers, trailheads, hubs, parking, amenities,
// direction arrows), an explicit `[]` is the bare-map opt-out with
// everything off, and `default_visible: all` expands to the full layer
// list, all at build time, so the runtime always sees a clean array.
// Persistence semantics unchanged: once the rider toggles a layer,
// their LS preference wins on subsequent visits, defaults only apply
// on first visit (empty LS for that key).
function isDefaultVisible(name) {
    return (CONFIG.defaultVisible || []).includes(name);
}

// Each relation (and custom route) renders in its own color mode,
// resolved at build time into CONFIG.routes[id].colorBy: a route-mode
// relation draws a lane of its own, keyed by its id, and a
// difficulty-mode relation's ways draw one lane per way keyed by the
// way's rating. A way shared by both kinds draws both lanes.
function isRouteMode(id) {
    const info = CONFIG.routes[id];
    return !!info && info.colorBy === "route";
}

// Whether any relation on this map draws route lanes.
function hasRouteLanes() {
    return Object.keys(CONFIG.routes).some(isRouteMode);
}

// Whether trail labels can name anything along an event course. Inline
// event routes (isCustom) are bare GeoJSON with no way names, so an
// event map whose featured routes are all inline drops the Trails
// label option. Non-event maps always offer it (subject to show_trails).
function eventTrailLabelsAvailable() {
    if (!CONFIG.eventModeActive) return true;
    return Object.values(CONFIG.routes).some((info) => info.featured && !info.isCustom);
}

// Whether any relation on this map draws rating lanes. Such a map
// builds its lane graph per visibility pass (initLaneRenderer).
function hasRatingLanes() {
    return Object.values(CONFIG.routes).some((info) => info.colorBy === "difficulty");
}

// What the key's rows are, for its header, its chip and its welcome
// row: "Routes" or "Difficulty" when every relation shares one color
// mode, "Key" when route rows and rating rows share the panel.
function keyTitle() {
    if (!hasRatingLanes()) return "Routes";
    if (hasRouteLanes()) return "Key";
    return "Difficulty";
}

// The key named in a phrase, lowercase: "route key", "key" or
// "difficulty key". One derivation for the chip's
// spoken name (labelRatingKey) and its first-visit label
// (setupFabLabels), so the two cannot drift.
function keyNoun() {
    const title = keyTitle();
    if (title === "Key") return "key";
    return `${title === "Routes" ? "route" : title.toLowerCase()} key`;
}

// Curator-forced visibility: when a layer name appears in
// CONFIG.forcedVisible, the toggle row is hidden in setupFloatingChrome
// and the layer is rendered visible at boot regardless of LS state /
// default_visible. Use for safety-critical layers (direction arrows on
// flow trails, etc.) or maps where a layer must always be present.
// CONFIG.forcedVisible is the resolved list (after "all" expansion at
// build time). Same shape and accepted-name set as defaultVisible.
function isForcedVisible(name) {
    return (CONFIG.forcedVisible || []).includes(name);
}

const LS_PREFIX = (CONFIG && CONFIG.slug ? CONFIG.slug + "." : "");
const LS = {
    get(key, fallback) {
        try {
            const v = window.localStorage.getItem(LS_PREFIX + key);
            if (v === null) return fallback;
            return JSON.parse(v);
        } catch (_) { return fallback; }
    },
    set(key, value) {
        try { window.localStorage.setItem(LS_PREFIX + key, JSON.stringify(value)); }
        catch (_) { /* private mode / quota */ }
    },
};

// Miles/feet or kilometers/meters for everything the app computes and
// displays: route stats, the scale, the off-screen distance, contour
// labels. Names in the OSM data ("Mile 5.0") are never converted. The
// rider's Options choice wins; until they make one, the device's region
// decides, which is what native map apps do with the OS setting. A web
// page only sees the language tag, not the OS measurement setting, so
// the Options row covers riders whose tag says the wrong thing.
//
// The UK is deliberately metric: its road signs are in miles, but OS
// maps and trail centers work in meters and kilometers.
const IMPERIAL_REGIONS = new Set(["US", "LR", "MM"]);

function regionUnits() {
    try {
        const tag = (navigator.languages && navigator.languages[0]) || navigator.language;
        // maximize() fills in the likely region: a bare "en" is en-US.
        return IMPERIAL_REGIONS.has(new Intl.Locale(tag).maximize().region) ? "mi" : "km";
    } catch (_) {
        return "km";
    }
}

let distanceUnits = (() => {
    const stored = LS.get("mtb.units", null);
    return stored === "mi" || stored === "km" ? stored : regionUnits();
})();

// Sort comparator for route ids, handles numeric OSM ids and string
// custom ids consistently. With {numeric:true}, "2" sorts before "10",
// and string ids sort lexicographically among themselves.
const ROUTE_ID_COMPARE = (a, b) =>
    String(a).localeCompare(String(b), undefined, { numeric: true });

// ============================================================
// Difficulty scales: one scheme table
// ============================================================
// Every rating the runtime reads, names, colors, or draws comes from
// this table, so an IMBA map and an ITRS map run the same code. The
// scale is the map's (CONFIG.difficultyScale), fixed at build time:
// one scale per map, no fallback between them. The aspect is the one
// rated tag lanes are colored by; a color key is its level ("3").
//
// IMBA: names are the official rating names as printed on trailhead
// signage (title case, proper names). The colors, borders, and image
// ids are the ones every IMBA map has always drawn; changing them
// changes every built map.
//
// ITRS (https://itrs.bike): names and colors are the official ones,
// which ITRS asks displays to use unchanged, so they are not
// shortened or retinted. Shapes are flat fills with no border, as
// ITRS draws them.
const SCHEMES = {
    imba: {
        id: "imba",
        freeride: true,
        aspects: [{
            prop: "imba_difficulty",
            levels: {
                "0": { name: "Easiest", shape: "circle", color: "#ffffff", border: "#888888", image: "imba-0" },
                "1": { name: "Easy", shape: "circle", color: "#2ecc40", border: "#27ae60", image: "imba-1" },
                "2": { name: "More Difficult", shape: "square", color: "#0074D9", border: "#005fa3", image: "imba-2" },
                "3": { name: "Very Difficult", shape: "diamond", color: "#111111", border: "#000000", image: "imba-3" },
                "4": { name: "Extremely Difficult", shape: "double-diamond", color: "#111111", border: "#000000", image: "imba-4" },
                "5": { name: "Pro-Only", shape: "double-diamond", color: "#FF8C00", border: "#CC7000", image: "imba-5" },
            },
        }],
    },
    itrs: {
        id: "itrs",
        freeride: false,
        aspects: [{
            prop: "itrs_difficulty",
            levels: {
                "1": { name: "Beginner", shape: "circle", color: "#72bf44", flat: true, image: "itrs-1" },
                "2": { name: "Intermediate", shape: "square", color: "#0080c6", flat: true, image: "itrs-2" },
                "3": { name: "Advanced", shape: "triangle", color: "#ee3124", flat: true, image: "itrs-3" },
                "4": { name: "Expert", shape: "diamond", color: "#000000", flat: true, image: "itrs-4" },
                "5": { name: "Extreme", shape: "double-diamond", color: "#f68b1f", flat: true, image: "itrs-5" },
            },
        }],
    },
};

// ITRS exposure levels, which mark points (POI.EXPOSURE), not ways.
// `name` is ITRS's own, the one the feature carries, and it is shown in
// full everywhere it appears (the legend, the finder, the aria-label):
// ITRS asked that the names not be shortened (Mischa, 2026-Nov-02). The
// engine drops points below 2, as ITRS exports them only from 2, so 1
// is here only so a level never lacks a color.
const EXPOSURE_LEVELS = {
    1: { name: "Normal injury risk", color: "#72bf44" },
    2: { name: "High risk of serious injury", color: "#0080c6" },
    3: { name: "Life threatening consequences", color: "#ee3124" },
    4: { name: "Fatal consequences", color: "#000000" },
};

// A freeride way's key is its rating plus this suffix ("2f"), so its
// ways get their own lanes, key row, highlight and finder mark while
// sharing the plain rating's color and name. IMBA maps only.
const FREERIDE_KEY_SUFFIX = "f";

// Every rated color key of a scheme in the key's order: easiest first,
// each freeride key right after its plain rating. Maps each key to its
// level's entry (def) and freeride flag.
function schemeKeys(scheme) {
    const keys = new Map();
    const aspect = scheme.aspects[0];
    for (const level of Object.keys(aspect.levels)) {
        const def = aspect.levels[level];
        keys.set(level, { def, freeride: false });
        if (scheme.freeride) {
            keys.set(level + FREERIDE_KEY_SUFFIX, { def, freeride: true });
        }
    }
    return keys;
}

const SCHEME = SCHEMES[CONFIG.difficultyScale] || SCHEMES.imba;
const SCHEME_KEYS = schemeKeys(SCHEME);
const TECH_ASPECT = SCHEME.aspects[0];
// A symbol id's mark for a bike-only way on an ITRS map (waySymbol).
const BIKE_ONLY_SUFFIX = "-y";
// The way facts a rating reads, for the lane graph's uniformProperties:
// an edge ends where one changes, so a lane feature carries each.
const SCHEME_WAY_PROPS = SCHEME.freeride
    ? [TECH_ASPECT.prop, "freeride"]
    : [TECH_ASPECT.prop, "bike_only"];

// A way's level on `aspect` from its raw tag value ("2"), or "" for a
// value off the scale. Test membership, never compare: unrated ways
// carry an empty string, and "" >= 0 is true.
function aspectLevel(aspect, value) {
    if (value === undefined || value === null) return "";
    const s = String(value);
    return Object.prototype.hasOwnProperty.call(aspect.levels, s) ? s : "";
}

// ITRS symbol outlines in their 150 by 150 design box (ITRS Graphic
// Resources 26.1), centered on (75, 75). The exposure pictogram is ITRS
// material used with permission (https://itrs.bike/licensing-conditions/);
// its path data is verbatim from ITRS_Icons_26.1_RGB_exposure_N-on-transp.svg.
const ITRS_SHAPE_PATHS = {
    square: "M36.04,36.05h77.91v77.91h-77.91Z",
    triangle: "M30.6,113.95L75,36.05L119.41,113.95Z",
    diamond: "M75,31.48L119.4,75L75,118.52L30.59,75Z",
    "double-diamond": "M124.27,75L96.75,31.48L75,65.88L53.25,31.48L25.73,75L53.25,118.52L75,84.12L96.75,118.52Z",
    exposure: "M98.03,106.5l6.46,16.35H31.6V27.21l19.07-.06,11.75,29.42,15.2,7.32,5.57,25.77,14.85,16.84ZM99.47,27.21l3.91,45.51h11.11l3.91-45.51h0s-18.93,0-18.93,0ZM102.32,93.65h13.24v-13.24h-13.24v13.24Z",
};
// The ITRS diamond's tip-to-tip height in the design box. Scaling it to
// the IMBA diamond's 18 px (at a 24 px glyph) keeps the two scales'
// symbols one size, so plates, footprints, and key rows fit both.
const ITRS_DIAMOND_SPAN = 118.52 - 31.48;
// The exposure pictogram stands 95.6 units tall in that box, taller
// than the diamond and well above the square's and triangle's 78, so
// beside a technical glyph it towered (Steve, 2026-Nov-01). ITRS draws
// it that tall on purpose (its route pie sets it beside the square at
// tile scale), but here it shares the rating glyphs' 24 px box (the
// callout is a rating plate with a tip), so it draws scaled to the
// square's height, about its own center; the outline is unchanged,
// only its size. Fit to the diamond's span first, which still stood
// 12% over a square (Steve, same day).
const ITRS_EXPOSURE_HEIGHT = 122.85 - 27.21;
const ITRS_SQUARE_SIDE = 113.95 - 36.04;
const ITRS_SHAPE_FIT = { exposure: ITRS_SQUARE_SIDE / ITRS_EXPOSURE_HEIGHT };
const _itrsPathCache = {};

function itrsShapePath(shape) {
    if (!_itrsPathCache[shape]) {
        let p;
        if (shape === "circle") {
            p = new Path2D();
            p.arc(75, 75, 38.95, 0, Math.PI * 2);
        } else {
            p = new Path2D(ITRS_SHAPE_PATHS[shape]);
        }
        _itrsPathCache[shape] = p;
    }
    return _itrsPathCache[shape];
}

// A flat ITRS symbol: the white halo every glyph wears (it sits on any
// line color and basemap), then the fill, and no darker inner border,
// which ITRS's own graphics do not have.
function drawFlatShape(ctx, size, rating) {
    const k = (size - 6) / ITRS_DIAMOND_SPAN * (ITRS_SHAPE_FIT[rating.shape] || 1);
    const path = itrsShapePath(rating.shape);
    ctx.save();
    ctx.translate(size / 2, size / 2);
    ctx.scale(k, k);
    ctx.translate(-75, -75);
    ctx.strokeStyle = "rgba(255,255,255,0.9)";
    ctx.lineWidth = 4 / k;
    ctx.stroke(path);
    ctx.fillStyle = rating.color;
    ctx.fill(path);
    ctx.restore();
}

function drawDifficultyShape(ctx, size, rating) {
    if (rating.flat) {
        drawFlatShape(ctx, size, rating);
        return;
    }
    const cx = size / 2;
    const cy = size / 2;
    const r = size / 2 - 3;  // margin for outer halo

    // Trace the rating's shape centered on (x, y) with radius dr, once
    // each for halo, fill, and inner border. A double diamond is two
    // diamond traces, one per half.
    function shapePath(x = cx, y = cy, dr = r) {
        ctx.beginPath();
        if (rating.shape === "circle") {
            ctx.arc(x, y, dr, 0, Math.PI * 2);
        } else if (rating.shape === "square") {
            const half = dr * 0.75;
            ctx.rect(x - half, y - half, half * 2, half * 2);
        } else {
            ctx.moveTo(x, y - dr);
            ctx.lineTo(x + dr, y);
            ctx.lineTo(x, y + dr);
            ctx.lineTo(x - dr, y);
            ctx.closePath();
        }
    }

    if (rating.shape === "double-diamond") {
        const dr = r * 0.5;
        const gap = r * 0.52;
        // Outer white halo
        for (const xOff of [cx - gap, cx + gap]) {
            shapePath(xOff, cy, dr);
            ctx.strokeStyle = "rgba(255,255,255,0.9)";
            ctx.lineWidth = 4;
            ctx.stroke();
        }
        // Fill + inner border
        for (const xOff of [cx - gap, cx + gap]) {
            shapePath(xOff, cy, dr);
            ctx.fillStyle = rating.color;
            ctx.fill();
            shapePath(xOff, cy, dr);
            ctx.strokeStyle = rating.border;
            ctx.lineWidth = 1.5;
            ctx.stroke();
        }
    } else {
        // Outer white halo
        shapePath();
        ctx.strokeStyle = "rgba(255,255,255,0.9)";
        ctx.lineWidth = 4;
        ctx.stroke();

        // Fill
        shapePath();
        ctx.fillStyle = rating.color;
        ctx.fill();

        // Inner border
        shapePath();
        ctx.strokeStyle = rating.border;
        ctx.lineWidth = 1.5;
        ctx.stroke();
    }
}

// Canvas glyphs (difficulty icons, the one-way icon) draw at 4x for crisp
// rendering at all zoom levels; the map images and the popup data URLs
// share one render each, so the two cannot drift apart.
const GLYPH_PIXEL_RATIO = 4;
const RATING_ICON_SIZE = 24;

function glyphCanvas(w, h, draw) {
    const canvas = document.createElement("canvas");
    canvas.width = w * GLYPH_PIXEL_RATIO;
    canvas.height = h * GLYPH_PIXEL_RATIO;
    const ctx = canvas.getContext("2d");
    ctx.scale(GLYPH_PIXEL_RATIO, GLYPH_PIXEL_RATIO);
    draw(ctx);
    return canvas;
}

// A freeride way's glyph: the plain symbol inside an orange pill, as on
// the NSAA freeride signs (the orange is sampled from that art, ~2.2:1).
// The canvas is taller than the plain glyph's so the symbol keeps 90%
// of its plain size inside the pill, where fitting it into a 24 px
// height would shrink it to ~75% and blur the square/diamond/double
// distinction at overview zooms. The pill gets the same white outer
// halo as every other glyph (it sits on any basemap) plus a thin darker
// edge, and the symbol keeps its own white halo: that halo is what
// separates the orange rating-5 double diamond from the orange pill.
// A null rating draws the bare pill, the key strip's freeride entry.
const FREERIDE_ICON_H = 28;
const FREERIDE_ICON_W = 56;
const FREERIDE_INNER_SCALE = 0.9;
const FREERIDE_FILL = "#F29326";
const FREERIDE_EDGE = "#B8661A";

function drawFreerideOval(ctx, rating) {
    const w = FREERIDE_ICON_W;
    const h = FREERIDE_ICON_H;
    const m = 2;   // the halo's outer half
    const rad = (h - 2 * m) / 2;
    function pillPath() {
        ctx.beginPath();
        ctx.moveTo(m + rad, m);
        ctx.lineTo(w - m - rad, m);
        ctx.arc(w - m - rad, h / 2, rad, -Math.PI / 2, Math.PI / 2);
        ctx.lineTo(m + rad, h - m);
        ctx.arc(m + rad, h / 2, rad, Math.PI / 2, Math.PI * 1.5);
        ctx.closePath();
    }
    pillPath();
    ctx.strokeStyle = "rgba(255,255,255,0.9)";
    ctx.lineWidth = 4;
    ctx.stroke();
    pillPath();
    ctx.fillStyle = FREERIDE_FILL;
    ctx.fill();
    pillPath();
    ctx.strokeStyle = FREERIDE_EDGE;
    ctx.lineWidth = 1;
    ctx.stroke();
    if (!rating) return;

    const s = RATING_ICON_SIZE * FREERIDE_INNER_SCALE;
    ctx.save();
    ctx.translate((w - s) / 2, (h - s) / 2);
    ctx.scale(FREERIDE_INNER_SCALE, FREERIDE_INNER_SCALE);
    drawDifficultyShape(ctx, RATING_ICON_SIZE, rating);
    ctx.restore();
}

function ratingCanvas(rating, freeride = false) {
    if (freeride) {
        return glyphCanvas(FREERIDE_ICON_W, FREERIDE_ICON_H,
            (ctx) => drawFreerideOval(ctx, rating));
    }
    return glyphCanvas(RATING_ICON_SIZE, RATING_ICON_SIZE,
        (ctx) => drawDifficultyShape(ctx, RATING_ICON_SIZE, rating));
}

// What a way draws, as a symbol id: on an IMBA map its color key ("2",
// "2f" in the freeride pill); on an ITRS map its level ("3"), with
// BIKE_ONLY_SUFFIX for a bike-only way ("3-y"); "" when it draws
// nothing.
function waySymbol(props) {
    const t = aspectLevel(TECH_ASPECT, props[TECH_ASPECT.prop]);
    if (SCHEME.freeride) return t && props.freeride === true ? t + FREERIDE_KEY_SUFFIX : t;
    return t && props.bike_only === true ? t + BIKE_ONLY_SUFFIX : t;
}

// A symbol id's parts: the rating's entry (null when absent), whether
// it rides the freeride pill, and whether it sits on the bike-only
// plate. Rated color keys parse too ("2f"): a key's glyph is the
// symbol of a way that carries only that key.
function symbolParts(sym) {
    const s = String(sym);
    const bikeOnly = !SCHEME.freeride && s.endsWith(BIKE_ONLY_SUFFIX);
    const info = SCHEME_KEYS.get(bikeOnly ? s.slice(0, -BIKE_ONLY_SUFFIX.length) : s);
    return { tech: info ? info.def : null, freeride: !!info && info.freeride, bikeOnly };
}

// The map image a symbol id draws: "imba-2", "imba-2-fr" for the
// freeride key "2f", "itrs-3", and "itrs-3-y" on the bike-only plate.
function symbolImageId(sym) {
    const { tech, freeride, bikeOnly } = symbolParts(sym);
    if (!tech) return "";
    return tech.image + (freeride ? "-fr" : "") + (bikeOnly ? BIKE_ONLY_SUFFIX : "");
}

// On the map a difficulty symbol sits on a white plate, the way it's
// printed on a trail sign. In difficulty color mode the line under it
// is the symbol's own color (blue square on a blue line), and the
// glyph's thin white halo alone let it sink into the line. The plate
// separates it on any line color and basemap. A pill's plate follows
// the pill's shape. Map images only: the key, popup and lists show the
// symbol on their own sheet, where a plate would add nothing.
//
// At full size the plate is a POI marker's chip: 26px, 4px corners
// (--poi-marker-size, --poi-marker-radius) and the markers' soft drop
// shadow (--poi-marker-map-shadow, light scheme), so it reads as their
// sibling.
const PLATE_PAD = 1;              // 24px glyph + 1 a side = 26px plate
const PLATE_RADIUS = 4;
const PLATE_FILL = "#fff";
const PLATE_SHADOW = "rgba(0,0,0,0.3)";
const PLATE_SHADOW_BLUR = 4;
const PLATE_SHADOW_Y = 1;
// Room around the plate for the shadow to fall into: blur plus offset.
const PLATE_MARGIN = PLATE_SHADOW_BLUR + PLATE_SHADOW_Y;

// ITRS marks a bike-only trail with a yellow background behind its
// symbol (the palette's bike-only yellow), so on an ITRS map a bike-only
// way's plate is that yellow; the glyph and its halo stay as they are.
const BIKE_ONLY_PLATE_FILL = "#ffeb33";

// The glyph box each plate shape carries. The callout is the square
// plate with a tip below it, the exposure point's: a plate on the line
// says "this stretch", a card with its tip on the node says "right
// here" (Steve, 2026-Nov-02).
const PLATE_BOXES = {
    square: [RATING_ICON_SIZE, RATING_ICON_SIZE],
    pill: [FREERIDE_ICON_W, FREERIDE_ICON_H],
    callout: [RATING_ICON_SIZE, RATING_ICON_SIZE],
};
// The callout's tip: its height below the plate and its base width.
const PLATE_TIP_H = 6;
const PLATE_TIP_W = 10;

// A rounded-rectangle subpath. ctx.roundRect would do, but it arrived in
// Safari 16 and the plates draw during boot, so on iOS 15 it would
// throw and stop the map loading. A pill is r = h / 2. Chromium draws
// the two to identical pixels (probed 2026-Nov-01).
function roundRectPath(ctx, x, y, w, h, r) {
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
}

// The rounded rect with a tip centered under its bottom edge, one path
// so the plate's shadow wraps the tip too.
function calloutPath(ctx, x, y, w, h, r) {
    const cx = x + w / 2;
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.lineTo(cx + PLATE_TIP_W / 2, y + h);
    ctx.lineTo(cx, y + h + PLATE_TIP_H);
    ctx.lineTo(cx - PLATE_TIP_W / 2, y + h);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
}

// `drawInner` paints the symbol in plate coordinates, at the plate's
// inner corner. `shape` is a PLATE_BOXES key: the pill is the freeride
// marker's own shape, the callout the square with a tip below it (the
// canvas grows by the tip; the tip's point sits PLATE_MARGIN above the
// canvas bottom).
//
// The pill gets no pad: its plate follows its outline, so the pad and
// the pill's own 2 px inset merged into a 2.5 px white ring that read
// as a heavy border next to the one-way arrows' halo (Steve,
// 2026-Nov-04). The inset alone leaves 1.5 px, the arrows' width. A
// square plate around a diamond reads as a plate, not a ring, so the
// plain glyphs keep theirs.
function platedCanvas(shape, drawInner, fill = PLATE_FILL) {
    const [bw, bh] = PLATE_BOXES[shape];
    const pad = shape === "pill" ? 0 : PLATE_PAD;
    const pw = bw + 2 * pad;
    const ph = bh + 2 * pad;
    const m = PLATE_MARGIN;
    const tip = shape === "callout" ? PLATE_TIP_H : 0;
    return glyphCanvas(pw + 2 * m, ph + 2 * m + tip, (ctx) => {
        ctx.save();
        // Shadow sizes ignore the canvas transform, so scale them by
        // hand to stay in CSS px.
        ctx.shadowColor = PLATE_SHADOW;
        ctx.shadowBlur = PLATE_SHADOW_BLUR * GLYPH_PIXEL_RATIO;
        ctx.shadowOffsetY = PLATE_SHADOW_Y * GLYPH_PIXEL_RATIO;
        ctx.beginPath();
        if (tip) calloutPath(ctx, m, m, pw, ph, PLATE_RADIUS);
        else roundRectPath(ctx, m, m, pw, ph, shape === "pill" ? ph / 2 : PLATE_RADIUS);
        ctx.fillStyle = fill;
        ctx.fill();
        ctx.restore();
        ctx.translate(m + pad, m + pad);
        drawInner(ctx);
    });
}

// A symbol id's map image (waySymbol): its glyph on the white plate.
function platedSymbolCanvas(sym) {
    const { tech, freeride, bikeOnly } = symbolParts(sym);
    const fill = bikeOnly ? BIKE_ONLY_PLATE_FILL : PLATE_FILL;
    if (freeride) return platedCanvas("pill", (ctx) => drawFreerideOval(ctx, tech));
    return platedCanvas("square",
        (ctx) => drawDifficultyShape(ctx, RATING_ICON_SIZE, tech), fill);
}

// A symbol id's glyph with no plate, for the key, popup, chip, and
// lists, which show it on their own sheet.
function symbolCanvas(sym) {
    const { tech, freeride } = symbolParts(sym);
    return ratingCanvas(tech, freeride);
}

// Symbol ids whose map images this map has registered. An IMBA map
// registers its whole set of twelve at boot; an ITRS map registers
// only the symbols its ways carry, as the decoration pass meets them
// (ensureSymbolImage).
const _symbolImages = new Set();

function addSymbolImage(sym) {
    const id = symbolImageId(sym);
    if (!id || map.hasImage(id)) return;
    const canvas = platedSymbolCanvas(sym);
    map.addImage(id, {
        width: canvas.width,
        height: canvas.height,
        data: canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data,
    }, { pixelRatio: GLYPH_PIXEL_RATIO });
}

function ensureSymbolImage(sym) {
    if (!sym || _symbolImages.has(sym)) return;
    _symbolImages.add(sym);
    addSymbolImage(sym);
}

// The bike-only plate with nothing on it, as a data URL: the key strip's
// and the popup's mark for "bike-only trail". A hairline edge, which the
// map's plate does without (its shadow does that job), keeps the yellow
// from washing out on a light sheet.
let _bikeOnlySwatchUrl = null;
function bikeOnlySwatchDataUrl() {
    if (!_bikeOnlySwatchUrl) {
        _bikeOnlySwatchUrl = glyphCanvas(RATING_ICON_SIZE, RATING_ICON_SIZE, (ctx) => {
            ctx.beginPath();
            roundRectPath(ctx, 2.5, 2.5, RATING_ICON_SIZE - 5, RATING_ICON_SIZE - 5, PLATE_RADIUS);
            ctx.fillStyle = BIKE_ONLY_PLATE_FILL;
            ctx.fill();
            ctx.strokeStyle = "rgba(0,0,0,0.3)";
            ctx.lineWidth = 1;
            ctx.stroke();
        }).toDataURL();
    }
    return _bikeOnlySwatchUrl;
}

// At boot, and after a style rebuild drops the images.
function registerDifficultyIcons() {
    if (SCHEME.freeride) {
        for (const key of SCHEME_KEYS.keys()) _symbolImages.add(key);
    }
    for (const sym of _symbolImages) addSymbolImage(sym);
}

function difficultyToggleOn() {
    // Event mode forces difficulty off: the rider's attention belongs
    // on the featured course, and difficulty symbols are placed on the
    // underlying OSM ways (which span every background route too).
    // There's no clean way to limit them to "the course" because the
    // course is a custom polyline whose synthesized geometry doesn't
    // backflow into OSM ways' shared_routes. The toggle row is hidden
    // in setupFloatingChrome; this guard also handles initial layer
    // visibility when loadTrails adds the layers.
    if (CONFIG.eventModeActive) return false;
    // forced_visible wins over the stored choice, as for the arrows.
    if (isForcedVisible("difficulty")) return true;
    return LS.get("mtb.difficulty", isDefaultVisible("difficulty")) === true;
}

// ============================================================
// Direction arrows (one-way trails, optional day-of-week alternation)
// ============================================================
const WEEKDAY_NAMES = ["sunday", "monday", "tuesday", "wednesday",
                      "thursday", "friday", "saturday"];

// Solid notched arrowhead pointing right, drawn in canvas like the
// difficulty icons so we control color, weight, and halo. The popup's
// one-way icon; the lanes plugin draws the same shape on the map (its
// default arrow, see laneArrowOptions).
function drawArrow(ctx, size, fillColor, haloColor) {
    const cy    = size / 2;
    const tip   = size * 0.94;   // tip x
    const back  = size * 0.14;   // back-edge x (tail corners)
    const notch = size * 0.32;   // notch x, close to the back so the head
                                 // reads as a chunky triangle rather than a
                                 // thin > chevron.
    const half  = size * 0.42;   // half-height at the back corners

    function tracePath() {
        ctx.beginPath();
        ctx.moveTo(tip, cy);             // tip
        ctx.lineTo(back, cy - half);     // top-back corner
        ctx.lineTo(notch, cy);           // shallow back notch
        ctx.lineTo(back, cy + half);     // bottom-back corner
        ctx.closePath();
    }

    tracePath();
    ctx.strokeStyle = haloColor;
    ctx.lineWidth = 4;
    ctx.lineJoin = "round";
    ctx.stroke();

    tracePath();
    ctx.fillStyle = fillColor;
    ctx.fill();
}

// The icon canvas; the small margin keeps the halo unclipped at the tip.
const CHEVRON_ICON_W = 20;
const CHEVRON_ICON_H = 16;

// drawArrow renders into a square box; this centers it in the canvas.
function chevronCanvas(fill, halo) {
    return glyphCanvas(CHEVRON_ICON_W, CHEVRON_ICON_H, (ctx) => {
        ctx.translate((CHEVRON_ICON_W - CHEVRON_ICON_H) / 2, 0);
        drawArrow(ctx, CHEVRON_ICON_H, fill, halo);
    });
}

// ---- Direction arrows on the lanes ----
// The map decides which stretches show arrows and which way they point
// (stretchArrowsFor); the lanes plugin draws them, on the lanes as they
// are laid out. Every arrow has the one neutral look, since they all say
// the same thing: ride this way.
//
// 60 px between arrows read as slightly too frequent on the dev builds.
const LANE_ARROW_SPACING_PX = 80;

// The arrows' look for the scheme and the Direction Arrows choice in
// force; null draws none, whatever stretchArrowsFor answers.
function laneArrowOptions() {
    if (!directionArrowsToggleOn()) return null;
    const { laneArrow: color, laneArrowHalo: haloColor } = mapPaintTokens();
    return { color, haloColor, spacing: LANE_ARROW_SPACING_PX };
}

// Which way a graph edge's trail runs today: 1 or -1 along the edge's
// coordinates, or 0 for a trail that is not one-way. Any scheduled parent
// turns the way, also a hidden one: the trail runs the other way today
// whichever of its routes are drawn. The graph may hold an edge against
// the way as drawn in OSM, and `drawn` says so. It is absent where the
// lines on the edge disagree, as when a custom route runs against the
// trail, and then the mapped ways alone decide.
//
// Two cases leave the direction to the routes. A reversible way with no
// schedule, which builds when only directed routes ride it, has no
// direction of its own on any day. And a custom route's `oneway` is about
// the route (stampWayFacts).
function trailDirectionToday(edge) {
    const { oneway, sched_routes: scheduled, oneway_is_routes: routesOwn } = edge.properties;
    if (routesOwn) return 0;
    if (oneway !== "yes" && !(oneway === "reversible" && scheduled)) return 0;
    const along = edge.drawn || mappedDirection(edge);
    const reversed = (scheduled || "").split(",").some((id) => reverseRoutesToday.has(id));
    return reversed && along ? -along : along;
}

// Every segment of the mapped one-way ways, as "from>to". Built at first
// need: only a map with a custom route on a one-way trail reads it.
let _mappedOnewaySegments = null;
const segmentKey = (a, b) => [...a, ...b].map((v) => v.toFixed(6)).join();

// Which way the mapped one-way ways run along a graph edge, 1 or -1, or 0
// where they too disagree: no arrow is better there than a wrong one. A
// graph edge does not keep its features, so they are found again by their
// points, which the build writes to six decimals.
function mappedDirection(edge) {
    if (!_mappedOnewaySegments) {
        _mappedOnewaySegments = new Set();
        for (const { geometry, properties: p } of routesData.features) {
            if (p.isCustom || (p.oneway !== "yes" && p.oneway !== "reversible")) continue;
            const line = geometry.coordinates;
            for (let i = 1; i < line.length; i++) {
                _mappedOnewaySegments.add(segmentKey(line[i - 1], line[i]));
            }
        }
    }
    const points = [];
    for (let i = 0; i < edge.coords.length; i += 2) {
        points.push(window.maplibreLanes.mercatorToLngLat(edge.coords[i], edge.coords[i + 1]));
    }
    const runs = (line) => line.length > 1 && line.every(
        (p, i) => i === 0 || _mappedOnewaySegments.has(segmentKey(line[i - 1], p)));
    const forward = runs(points), backward = runs(points.reverse());
    return forward === backward ? 0 : forward ? 1 : -1;
}

// Whether a route is a custom route, an inline event route among them,
// with a direction and a lane of its own. It has no `ride` in the data, as
// a directed relation does: its geometry is drawn in riding order.
function isDirectedLine(id) {
    const info = CONFIG.routes[id];
    return !!info && !!info.isCustom && !!info.directed && isRouteMode(id);
}

// Whether a route has a say in the arrows with nothing selected. An event
// map exists to show its courses, so there a route that is not featured
// does not silence their arrows.
function countsAtRest(id) {
    return !CONFIG.eventModeActive || !!CONFIG.routes[id]?.featured;
}

// The lanes plugin's question about one graph edge: does it show arrows,
// and which way? The plugin keeps the answers, so whatever changes one
// must call refreshLaneArrows.
//
// A lane's key is a route id or, for a rating lane, the rating. Only a
// directed route has a ride; the edge's own direction for any other lane
// is how its line happens to be drawn. A custom route's line is its ride,
// so there the edge's direction is one, 0 where the line runs both ways.
function stretchArrowsFor(edge) {
    const routes = edge.routes.map((id) => ({
        id,
        ride: laneGraph.rides?.has(id) || isDirectedLine(id) ? edge.direction.get(id) : null,
        counts: countsAtRest(id),
        rated: !isRouteMode(id),
    }));
    // Compared with null: the unrated lanes' key is the empty string.
    // A selected race-day-only route has no lane under the tape, so the
    // arrows there stay as they are at rest.
    let lifted = liftedLaneKey();
    if (tapeStandsFor(edge, lifted)) lifted = null;
    return decideStretchArrows(
        trailDirectionToday(edge), routes, lifted === null ? null : new Set([lifted]),
        !!CONFIG.eventModeActive);
}

// Has the plugin ask about every edge again. A new graph needs no call:
// the plugin asks about its edges anyway.
function refreshLaneArrows() {
    if (laneLayer) laneLayer.setArrowsFor(stretchArrowsFor);
}

// Whether one stretch of trail shows arrows, and which way. An arrow has
// one look and means "ride this way", so it shows only where the routes
// in view agree on one direction, and stays quiet where any of them goes
// both ways or two oppose. The routes in view are the selected ones, else
// every route that has a say at rest.
//
// Two cases go beyond agreement. A one-way trail shows its own direction
// at rest, whatever rides it, except as below: those are the safety
// arrows. One selected route that rides the stretch out and back gets
// both-way arrows on its lane, the only opposing arrows that read clearly.
//
// On an event map the courses lead a one-way trail's arrows at rest, where
// they agree. The map is for the event's day, when a race can ride such a
// trail in reverse, and arrows against the race would mislead the racers.
// Where the courses don't agree, the trail's own direction stands. Routes
// with no direction follow the trail, so they don't count against a course.
// Selecting only such routes keeps the race direction, or the arrows would
// turn around under the rider. A rating is not a route: its lanes keep the
// trail's direction.
//
// trail: 1 or -1 for a one-way trail (today's direction), else 0.
// routes: [{ id, ride: 1 | -1 | 0 | null (no direction), counts, rated }];
// rated marks a rating's lane, whose id is the rating.
// inView: null with nothing selected, else a Set of selected route ids.
// eventMap: whether the map is an event map.
// Returns null or { direction: 1 | -1 | 0, route? }; route puts the
// arrows on that route's lane instead of the middle of the bundle.
function decideStretchArrows(trail, routes, inView, eventMap = false) {
    // Where the trail goes with its courses in charge; 0 on a two-way trail.
    let led = trail;
    if (eventMap && trail) {
        const courses = routes.filter((r) => r.counts && r.ride != null);
        const [ride, ...others] = new Set(courses.map((r) => r.ride));
        if (ride && !others.length) led = ride;
    }
    if (!inView && trail) return { direction: led };
    const considered = routes.filter((r) => (inView ? inView.has(r.id) : r.counts));
    if (!considered.length) return null;
    const lane = inView && considered.length === 1 ? considered[0].id : null;
    if (lane !== null && considered[0].ride === 0) return { direction: 0, route: lane };
    // A route with no direction of its own goes the trail's way.
    const follow = considered.every((r) => r.ride == null && !r.rated) ? led : trail;
    const directions = new Set(considered.map((r) => r.ride ?? (follow || "both")));
    const [direction] = directions;
    if (directions.size > 1 || direction === "both" || direction === 0) return null;
    return lane !== null ? { direction, route: lane } : { direction };
}

// ---- Glyph data-URLs ----
// The trail popup, the key strips, the lists, and the exposure markers
// embed the same canvas-drawn glyphs the map uses (difficulty symbol,
// one-way arrow, exposure callout), rendered to data-URL <img>
// sources so they match the on-map decorations.
// Cached per symbol / color scheme so repeated renders don't
// re-rasterize.
const _iconUrlCache = {};

// The open trail popup, if any. Tracked so visibility changes (season
// / emergency via applyVisibilityChange) can close it: its "Part of
// Route(s)" list was built against the previous visibleRoutes set and
// would go stale, and rebuilding needs the original tap context that's
// gone by then. Closing is the honest move.
let _trailPopup = null;

// The laneHit, anchor and scope last passed to openTrailPopup for the
// popup above, and the section it measured (trailPopupSection), so
// setDistanceUnits can re-render its Length row (see trailPopupHtml)
// without a fresh map hit test or graph walk, measuring the same
// section or whole trail it measured before. The section's edge ids
// belong to the graph in force at open, and a graph swap closes the
// popup first (applyVisibilityChange), so a kept section cannot go
// stale. Cleared alongside _trailPopup so a units change after close
// has nothing stale to redraw.
let _trailPopupHit = null;
let _trailPopupAnchor = null;
let _trailPopupScope = "section";
let _trailPopupSection = null;

// Also closed when a new highlight replaces the view (route key, finder,
// share link): those fly or fit the camera elsewhere, and MapLibre's
// closeOnClick only reacts to taps on the map itself, so the card would
// otherwise linger off-screen and reappear beside an unrelated highlight
// when the rider pans back. A finder trail popup still waiting for its
// camera (showTrail) is cancelled for the same reason.
function closeTrailPopup() {
    cancelPendingTrailPopup();
    if (_trailPopup) {
        _trailPopup.remove();
        _trailPopup = null;
    }
    _trailPopupHit = null;
    _trailPopupAnchor = null;
    _trailPopupSection = null;
}

// While a trail popup is open, the trail it describes is lifted
// off the page by a soft highlighter-yellow glow beneath its lanes
// (TAP_GLOW_LAYER). A tap that ran the finder's full selection (dim
// wash, chip) felt too heavy. The popup is a note, the lift only says
// which trail the note is about, and routes, ratings and places stay
// the selection tools, so `highlight`, the wash, the chip and the
// camera are left exactly as they are. The glow is the app's own
// highlight yellow, the same color as the route highlight halo: it
// reads the same on both basemaps, where a neutral dark blur read as a
// smudge on the light one. A finder trail result opens the same popup
// and lift after a camera fit (showTrail). On a routes map the lift
// also shows where a named trail starts and ends inside a same-color
// route.
// What is lifted follows what the popup measures. A map tap lifts the
// contiguous section of the named trail under the finger (trailSection):
// a name can run in stretches that never meet, like DRvG's Casey Road,
// and lighting a stretch across the map answered for more than the tap
// touched. A finder pick or a /t/ link asks for the name itself, so it
// lifts every feature with that trail_name.
// The geometry is the trail's lanes, not its raw ways: on a routes map
// a way's lanes are offset into a parallel bundle, and a centerline
// would not hug them. A whole-graph layout rather than the built
// area, so it stays valid while the map pans. It is laid out for one
// zoom, so it refreshes on zoomend and after a graph swap.
//
// An unnamed way has no trail to lift, so its popup lifts the graph
// edge under the tap instead: a junction-to-junction run with uniform
// way facts, the unit the plugin already draws and the one the
// popup's Length row measures, so the lit stretch and the number agree.
// A section and an unnamed edge are both a set of edge ids, which wins
// over the name for the lift; the name is still kept for a section,
// because the share title and a spot link name the trail by it.
// An edge id is an index into one graph, so the lift remembers which
// graph it came from and drops out rather than light different
// edges once that graph is replaced. (A visibility change, the one
// thing that swaps the graph under an open popup, closes the popup
// first anyway.)
let tapLiftTrail = null;
let tapLiftEdges = null;  // { ids: Set<number>, graph } for a section or an unnamed way
let tapLiftToken = 0;

function showTapLift({ trailName = null, edges = null } = {}) {
    tapLiftTrail = trailName || null;
    tapLiftEdges = edges && edges.size ? { ids: edges, graph: laneGraph } : null;
    refreshTapLift();
    refreshHereGlow();
    syncTapLiftBrightness();
}

// Runs on the popup's close event, so every way a popup goes (a tap
// elsewhere, closeTrailPopup, a replacing tap) takes the lift with it.
function clearTapLift() {
    tapLiftTrail = null;
    tapLiftEdges = null;
    refreshTapLift();
    refreshHereGlow();
    syncTapLiftBrightness();
}

// A look under a selection's dim: the rider lifted a route (the wash
// dims everything else) and tapped a trail off it to read it. The
// selection stays, and the dim says the trail is not in it, but a
// popup describing a line the rider can barely see, under a glow
// meant to lift it, reads as a contradiction. So
// while the popup is open the lifted stretch draws at full brightness,
// its lanes through the plugin's `bright` edge set (setHighlight) and
// its name labels through trailIdentityMatch, and the dim returns when
// the popup closes. Only under an active dim: with no selection there
// is nothing to exempt from.
function syncTapLiftBrightness() {
    if (highlight == null) return;
    syncLaneHighlight();
    updateLabels();
}

// The graph edges the tap lift covers: its own edge set (a section or
// an unnamed way), else every edge carrying the lifted name (a finder
// pick). Empty when the lift's graph is gone or nothing is lifted.
function tapLiftEdgeIds() {
    if (tapLiftEdges) {
        return tapLiftEdges.graph === laneGraph ? [...tapLiftEdges.ids] : [];
    }
    if (!tapLiftTrail || !laneGraph) return [];
    const ids = [];
    laneGraph.edges.forEach((e, id) => {
        if (((e.properties || {}).trail_name || "") === tapLiftTrail) ids.push(id);
    });
    return ids;
}

// Ids of the lift sources (tap lift, on-trail glow) holding features.
// Both re-lay out on every zoomend, which with nothing lifted (nearly
// always) sent an empty collection to an already-empty source: a
// worker round trip and a source reload per zoom for nothing. Style
// rebuilds and a context restore carry a source's data over, so what
// was last set is what the source holds.
const _liftSourcesHolding = new Set();

function setLiftSourceFeatures(src, features) {
    if (!features.length && !_liftSourcesHolding.has(src.id)) return;
    src.setData({ type: "FeatureCollection", features });
    if (features.length) _liftSourcesHolding.add(src.id);
    else _liftSourcesHolding.delete(src.id);
}

function refreshTapLift() {
    const src = map.getSource(TAP_LIFT_SOURCE);
    if (!src) return;
    // Clearing stays synchronous; the token drops a layout that a
    // newer popup or a clear has replaced.
    const token = ++tapLiftToken;
    const name = tapLiftTrail;
    // A section whose graph was replaced lights nothing rather than
    // falling back to the whole name it was never asked for.
    const edgeIds = tapLiftEdges ? tapLiftEdges.ids : null;
    if ((!name && !edgeIds) || !laneLayer
        || (tapLiftEdges && tapLiftEdges.graph !== laneGraph)) {
        setLiftSourceFeatures(src, []);
        return;
    }
    const keep = edgeIds
        ? (f) => edgeIds.has(f.properties.edge)
        : (f) => f.properties.trail_name === name;
    laneFeatureCollectionAsync({ extent: "full" }).then((all) => {
        if (token !== tapLiftToken) return;
        setLiftSourceFeatures(src, all.features.filter(keep));
    }).catch((e) => console.error("lanes: tap lift layout failed", e));
}

// A color key's glyph ("2", "2f" in the freeride pill) as a data URL,
// or null for a key with no glyph.
function difficultyIconDataUrl(key) {
    // The map's own test, so the popup never shows a rating glyph for
    // a way the lanes draw as unrated ("2+" parses as 2).
    if (!isRatedKey(key)) return null;
    const id = symbolImageId(key);
    if (!_iconUrlCache[id]) _iconUrlCache[id] = symbolCanvas(key).toDataURL();
    return _iconUrlCache[id];
}

// An exposure level's callout: the ITRS pictogram on the white plate
// with the tip below it (the marker), or on the plain square plate
// (the legend, where a column of tips only touched the next row and
// the "right here" cue belongs to the map; Steve, 2026-Nov-02). Always
// white, even on a bike-only trail: the yellow backs the difficulty
// plates only.
function exposureIconDataUrl(level, plate = "callout") {
    const def = EXPOSURE_LEVELS[level];
    if (!def) return null;
    const id = `exposure-${level}-${plate}`;
    if (!_iconUrlCache[id]) {
        const shape = { shape: "exposure", color: def.color, flat: true };
        _iconUrlCache[id] = platedCanvas(plate,
            (ctx) => drawDifficultyShape(ctx, RATING_ICON_SIZE, shape)).toDataURL();
    }
    return _iconUrlCache[id];
}

// The plated canvas's CSS size: the plate plus the margin its shadow
// falls into (platedCanvas). A callout is PLATE_TIP_H taller.
const PLATED_IMAGE_SIZE = RATING_ICON_SIZE + 2 * PLATE_PAD + 2 * PLATE_MARGIN;

// An <img> of a key's glyph at `height` CSS px: the freeride pill is
// wider than tall, so its width follows the canvas's aspect instead of
// squeezing the pill into the plain glyph's square.
function difficultyGlyphWidth(key, height) {
    return isFreerideKey(key)
        ? Math.round(height * FREERIDE_ICON_W / FREERIDE_ICON_H) : height;
}

// Fill in the difficulty rating key under the Options Difficulty row:
// one glyph + the scheme's official name per rating THIS map actually
// carries (CONFIG.difficultyRatings and CONFIG.freerideRatings together,
// build-time scans of the scheme's rating tags, on plain and freeride
// ways for IMBA; see the trail-property scan in template_inject.py).
// Reuses difficultyIconDataUrl so the key and the on-map symbols are the
// same canvas render and can't drift apart.
//
// Called once from setupFloatingChrome, only on the path where the
// Difficulty row is actually shown. The strip starts hidden in the
// markup and is revealed only after at least one glyph lands, so a map
// with an out-of-range tag value (imba=7 → working toggle, no drawable
// rating) shows no empty strip.
//
// The strip lives INSIDE the toggle row (wrapping onto a second line) so
// the row's hover wash and whole-row tap target cover it. It was briefly
// a sibling, to stop a tap on the key from flipping the toggle, but that
// left the key area inert on both hover and click, reading as dead
// space. Toggling from the key is the correct behavior.
//
// The glyphs are scheme-independent (fixed fills + a white halo, see
// drawDifficultyShape), so unlike chevronIconDataUrl below this needs no
// rebuild on a light/dark flip.
function buildDifficultyKey() {
    const strip = document.getElementById("difficulty-key");
    if (!strip) return;
    // Legend style: the first line lists every rating on the map as its
    // plain symbol, whether plain or freeride ways carry it, and a
    // second line explains the modifier once, as a bare orange pill
    // named "Freeride". A rating isn't listed twice, and the legend is
    // the one place that names the pill; everywhere else the pill
    // stands next to the plain rating name.
    //
    // On an ITRS map the lines are the levels, each with its official
    // name, then the bike-only plate when the map has bike-only trails.
    const freerideRatings = SCHEME.freeride ? (CONFIG.freerideRatings || []) : [];
    const keys = sortColorKeys([...new Set(
        [...(CONFIG.difficultyRatings || []), ...freerideRatings].map(String),
    )]).filter((k) => k !== "");
    if (!keys.length) return;
    strip.textContent = "";
    // Captions head each group on an ITRS map, where the row says
    // Rating Symbols and the legend has to say which: Difficulty or
    // Access. An IMBA map's strip is one group under a row already
    // named Difficulty Symbols, so it runs uncaptioned.
    if (!SCHEME.freeride) keyStripCaption(strip, "Difficulty");
    for (const key of keys) {
        const url = difficultyIconDataUrl(key);
        if (url) keyStripItem(strip, url, keyName(key));
    }
    // ITRS: what the yellow plate means, once, under Access. The
    // plate is the entry's mark, as the bare pill is the Freeride
    // entry's, so the name does not call it yellow: the tap lift is
    // yellow too, and naming the color invited reading one as the other.
    if (strip.children.length && !SCHEME.freeride && CONFIG.hasBikeOnlyTrails) {
        keyStripCaption(strip, "Access");
        keyStripItem(strip, bikeOnlySwatchDataUrl(), "Bike-only trail");
    }
    if (strip.children.length && freerideRatings.some((n) => isRatedKey(String(n)))) {
        keyStripItem(strip, glyphCanvas(FREERIDE_ICON_W, FREERIDE_ICON_H,
            (ctx) => drawFreerideOval(ctx, null)).toDataURL(), "Freeride", "is-freeride");
    }
    if (strip.children.length) strip.classList.remove("hidden");
}

// One legend entry: a glyph and its name on one line. `glyphClass` is
// the glyph's size variant (the freeride pill, a plated callout). Both
// key strips build their rows here so the markup cannot drift apart.
function keyStripItem(strip, url, name, glyphClass = "") {
    const li = document.createElement("li");
    li.className = "opt-key-item";
    const img = document.createElement("img");
    img.className = "opt-key-glyph";
    if (glyphClass) img.classList.add(glyphClass);
    img.src = url;
    // Decorative: the adjacent name text already carries the meaning.
    img.alt = "";
    li.appendChild(img);
    const label = document.createElement("span");
    label.className = "opt-key-name";
    label.textContent = name;
    li.appendChild(label);
    strip.appendChild(li);
}

function keyStripCaption(strip, text) {
    const li = document.createElement("li");
    li.className = "opt-key-caption";
    li.textContent = text;
    strip.appendChild(li);
}

// Fill in the legend under the Exposure Points row: one entry per level
// the map's points carry (CONFIG.exposureLevels), the callout as drawn
// on the map and the level's full ITRS name, under one caption in the
// ITRS captioned style, then one note that completes every name as ITRS
// phrases it, "... of a fall off the trail" (Steve, 2026-Nov-02). One
// column, since the full names do not fit two abreast on a phone. Shown
// only while the row is on, as the Rating Symbols legend is.
function buildExposureKey() {
    const strip = document.getElementById("exposure-key");
    if (!strip) return;
    const levels = (CONFIG.exposureLevels || []).filter((lv) => EXPOSURE_LEVELS[lv]);
    if (!levels.length) return;
    strip.textContent = "";
    keyStripCaption(strip, "Exposure");
    for (const lv of levels) {
        keyStripItem(strip, exposureIconDataUrl(lv, "square"), EXPOSURE_LEVELS[lv].name, "is-plated");
    }
    const note = document.createElement("li");
    note.className = "opt-key-note";
    note.textContent = "(...of a fall off the trail.)";
    strip.appendChild(note);
    strip.classList.remove("hidden");
}

function chevronIconDataUrl() {
    // A popup has no line direction to align with; the arrow just
    // brands the row as "direction arrow". Fill/halo are the on-map
    // one-way arrow's for this scheme.
    const scheme = currentColorScheme();
    const key = `chevron-${scheme}`;
    if (!_iconUrlCache[key]) {
        const t = mapPaintTokens(scheme);
        _iconUrlCache[key] = chevronCanvas(t.laneArrow, t.laneArrowHalo).toDataURL();
    }
    return _iconUrlCache[key];
}

function todaysReverseRoutes() {
    const now = new Date();
    const weekday = WEEKDAY_NAMES[now.getDay()];
    // Parity token tracks calendar day-of-month parity. Simple getDate()%2,
    // month boundaries (e.g. Mar 31 → Apr 1) can yield two odd days in a
    // row; semantics are "reverse when today's date is even/odd," not
    // "strictly alternate."
    const parityToken = (now.getDate() % 2 === 0) ? "even_days" : "odd_days";
    const out = new Set();
    const sched = CONFIG.directionSchedules || {};
    for (const [relId, spec] of Object.entries(sched)) {
        const list = spec.reverse_days || [];
        if (list.includes(weekday) || list.includes(parityToken)) {
            out.add(String(relId));
        }
    }
    return out;
}

let reverseRoutesToday = todaysReverseRoutes();

// Run on a timer (setupFloatingChrome), for a map left open past
// midnight.
function recheckReverseRoutes() {
    const next = todaysReverseRoutes();
    if (next.size === reverseRoutesToday.size
        && [...next].every((id) => reverseRoutesToday.has(id))) return;
    reverseRoutesToday = next;
    refreshLaneArrows();
}

// ============================================================
// Decoration system, placed in JS. MapLibre places line symbols PER
// TILE: the same feature gets re-anchored inside each tile bucket
// independently, so cross-layer alignment (difficulty symbols over
// labels) breaks at tile seams regardless of `symbol-spacing` math.
// Pre-computing the difficulty symbols' positions in JS, then
// rendering them as point features with `icon-allow-overlap: true`,
// sidesteps the entire collision pipeline, the layout we compute is
// exactly what the user sees. Trail and route names are pre-clipped
// line features instead, so the text follows the trail curve, with
// per-tile label-vs-label collision. (Direction arrows are not part of
// this system: the lanes plugin draws them, see laneArrowOptions.)
//
// One source (`trail-decorations`), kinds trail_name / route_name /
// diamond (+ the *_label_pt point labels), each with `min_zoom` for
// tiered density. Layer filter: `kind == X && min_zoom <= zoom`.
// ============================================================

// String enums for decoration kinds (the `kind` property on every
// trail-decorations feature) and POI types (the `poi_type` property
// on every pois.geojson feature). Centralized so a typo anywhere
// produces a missing-property reference at evaluation time instead
// of silently filtering nothing. The values are the literal strings
// MapLibre filters and the build-time POI emitter compare against,
// if you change a value here you must also update fetch_pois.py.
const KIND = Object.freeze({
    TRAIL_NAME: "trail_name",
    ROUTE_NAME: "route_name",
    DIAMOND:    "diamond",
    // Point-placed name labels shown only at overview zoom (a single
    // loop/trail name at a representative point), distinct from the
    // curve-following TRAIL_NAME/ROUTE_NAME LineString labels.
    ROUTE_LABEL_PT: "route_label_pt",
    TRAIL_LABEL_PT: "trail_label_pt",
});
const POI = Object.freeze({
    TRAIL_MARKER:    "trail_marker",
    PARKING:         "parking",
    TRAILHEAD:       "trailhead",
    HUB:             "hub",       // named on-trail intersections (curator YAML)
    FEATURE:         "feature",
    TOILET:          "toilet",
    DRINKING_WATER:  "drinking_water",
    BICYCLE_REPAIR_STATION: "bicycle_repair_station",
    EVENT:           "event",   // event_mode.pois, always rendered, no toggle
    EXPOSURE:        "exposure",  // ITRS exposure points, a warning callout
});

// Every string interpolated into an innerHTML / setHTML sink goes through
// this, OSM tags and curator YAML alike: a curator pasting from a wiki
// can carry markup as easily as an OSM name. The five characters make
// the result safe as element content and inside attribute values.
const _ESCAPE_HTML_MAP = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
};
function escapeHtml(s) {
    if (s == null) return "";
    return String(s).replace(/[&<>"']/g, (c) => _ESCAPE_HTML_MAP[c]);
}

// iPadOS 13+ Safari reports a desktop UA with platform "MacIntel"; touch
// points are what give an iPad away.
function isIOSDevice() {
    return /iP(ad|hone|od)/.test(navigator.userAgent || "")
        || (navigator.platform === "MacIntel" && (navigator.maxTouchPoints || 0) > 1);
}

const EARTH_RADIUS_M = 6378137;

function haversineMeters(lng1, lat1, lng2, lat2) {
    const φ1 = lat1 * Math.PI / 180;
    const φ2 = lat2 * Math.PI / 180;
    const dφ = (lat2 - lat1) * Math.PI / 180;
    const dλ = (lng2 - lng1) * Math.PI / 180;
    const a = Math.sin(dφ / 2) ** 2
            + Math.cos(φ1) * Math.cos(φ2) * Math.sin(dλ / 2) ** 2;
    return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(a));
}

// Initial bearing from (lng1,lat1) toward (lng2,lat2), degrees CW from north.
function bearingDeg(lng1, lat1, lng2, lat2) {
    const φ1 = lat1 * Math.PI / 180;
    const φ2 = lat2 * Math.PI / 180;
    const dλ = (lng2 - lng1) * Math.PI / 180;
    const y = Math.sin(dλ) * Math.cos(φ2);
    const x = Math.cos(φ1) * Math.sin(φ2)
            - Math.sin(φ1) * Math.cos(φ2) * Math.cos(dλ);
    return ((Math.atan2(y, x) * 180 / Math.PI) + 360) % 360;
}

// Decompose a polyline into segments with bearings + cumulative arc
// length. Returns { segments: [{lng1,lat1,lng2,lat2,lengthM,bearing,
// arcStart}], totalLength: number }. Zero-length segments are
// dropped; the resulting `arcStart` reflects only the kept segments.
// Pure in the coordinate array, which routesData never changes, so
// each way's result is kept against its array and every decorations
// pass after the first reuses it. The placer only reads it.
const _waySegmentsCache = new WeakMap();

function computeWaySegments(coords) {
    const cached = _waySegmentsCache.get(coords);
    if (cached) return cached;
    const segments = [];
    let arcStart = 0;
    for (let i = 0; i < coords.length - 1; i++) {
        const [lng1, lat1] = coords[i];
        const [lng2, lat2] = coords[i + 1];
        const lengthM = haversineMeters(lng1, lat1, lng2, lat2);
        if (lengthM === 0) continue;
        segments.push({
            lng1, lat1, lng2, lat2, lengthM,
            bearing: bearingDeg(lng1, lat1, lng2, lat2),
            arcStart,
        });
        arcStart += lengthM;
    }
    const result = { segments, totalLength: arcStart };
    _waySegmentsCache.set(coords, result);
    return result;
}

// Linear interpolation along the polyline at arc distance `arc`.
// Returns {lng, lat, bearing} or null if `arc` is out of range.
function pointAtArcLength(segments, totalLength, arc) {
    if (arc < 0 || arc > totalLength || segments.length === 0) return null;
    for (const seg of segments) {
        if (arc <= seg.arcStart + seg.lengthM) {
            const t = (arc - seg.arcStart) / seg.lengthM;
            return {
                lng: seg.lng1 + t * (seg.lng2 - seg.lng1),
                lat: seg.lat1 + t * (seg.lat2 - seg.lat1),
                bearing: seg.bearing,
            };
        }
    }
    const last = segments[segments.length - 1];
    return { lng: last.lng2, lat: last.lat2, bearing: last.bearing };
}

// Footprint radii (meters) used for placement collision suppression.
// Calibrated to zoom 15 (~3.5 m/px at lat 42°), at higher zooms the
// icons shrink in metric terms; at lower zooms they grow but the
// tiered min_zoom keeps fewer items on screen, so a static radius
// works across the visible range.
const DECOR_RADIUS_M = {
    // Sized for the bare 24px glyph. The map's plate (PLATE_PAD) adds
    // 1px a side, within this margin; scaling the radii up to match
    // cost Maybury's Central Skills Line its only pill.
    diamond:  35,
    // A freeride way's symbol is the 2:1 pill (FREERIDE_ICON_W), which
    // the map draws viewport-aligned, so along a north-south way its
    // long side lies across the line and along an east-west way it
    // runs with it. The disc covers the pill's half-width, scaled
    // from the square glyph's, so no two pills (or a pill and a
    // diamond) overlap at a junction whichever way they face. On a
    // short skills line that leaves one pill where the per-way pass
    // would place two, which reads better than two overlapping ones.
    diamond_freeride: Math.round(35 * FREERIDE_ICON_W / RATING_ICON_SIZE),
    obstacle: 30,  // POI / parking / trailhead / feature markers
    // Cap on an overview label's clear disc, which scales with the
    // name's length (emitOverviewLabel). The largest radius placed, so
    // it sizes the spatial index cell.
    label_max: 120,
    // Min distance from a line-placed label's support polyline to a
    // DOM marker center. Sized to keep the rendered glyph row clear
    // of the marker icon at typical viewing zoom (14-15). DOM markers
    // are invisible to MapLibre's WebGL collision pipeline, so we
    // chop the label support line in JS instead.
    label_line_clearance: 50,
};

// Snapshot the on-map POI markers so the decoration placer skips
// their footprint. Markers are DOM overlays (above the WebGL canvas),
// not WebGL features, so MapLibre's collision can't see them, we
// have to pre-exclude. `_map` check skips markers detached by the
// proximity filter (they're hidden right now).
//
// Cached at module scope: a single user gesture (season toggle,
// emergency mode flip) often triggers several updateDecorationsSource
// calls in a row, all asking for the same obstacle set. invalidate-
// ObstaclesCache() must be called at every site that adds/removes a
// marker (initial creation, updateMarkerProximity, layer-toggle
// handlers), otherwise stale obstacles will let labels/arrows
// render through markers that have just appeared/disappeared.
let _obstaclesCache = null;
function invalidateObstaclesCache() {
    _obstaclesCache = null;
}

function gatherObstacles() {
    if (_obstaclesCache !== null) return _obstaclesCache;
    const out = [];
    const r = DECOR_RADIUS_M.obstacle;
    // Event POIs are not obstacles for the decoration placer.
    for (const [type, arr] of Object.entries(POI_MARKER_ARRAYS)) {
        if (type === "event") continue;
        for (const m of arr) {
            if (m._map !== map) continue;
            const ll = m.getLngLat();
            out.push({ lngLat: [ll.lng, ll.lat], radiusM: r });
        }
    }
    _obstaclesCache = out;
    return out;
}

// Spatial-hash index for O(1)-expected collision lookups.
//
// computeDecorations() makes hundreds of placement attempts in its
// 4-pass loop, so a linear scan per check in placedCollides() and
// clipCoordsAroundObstacles() would be O(n²) on dense maps (200+
// POIs + dozens of decorations).
//
// The index buckets items into square cells whose side length is
// at least the largest collision-radius sum we'll ever check (two
// overview labels at the label_max disc, 2 × 120 m; 10 m on top
// gives margin). A 3×3-cell query around any candidate covers all
// possible collisions only while that holds; the worst-case query
// inspects O(items per cell) ≈ a handful on typical maps. Insertions
// are O(1).
//
// COS-of-anchor-latitude approximation for the lat→meters
// projection introduces <0.5% cell-size error within ±50 km of the
// anchor, irrelevant given the cell-size margin.
const _SPATIAL_INDEX_CELL_M = 2 * DECOR_RADIUS_M.label_max + 10;
const _LAT_M_PER_DEG = 111320;
function makeSpatialIndex(anchorLat) {
    const cosLat = Math.cos((anchorLat * Math.PI) / 180);
    const lngMPerDeg = _LAT_M_PER_DEG * cosLat;
    const grid = new Map();
    function cellKey(lng, lat) {
        const cx = Math.floor((lng * lngMPerDeg) / _SPATIAL_INDEX_CELL_M);
        const cy = Math.floor((lat * _LAT_M_PER_DEG) / _SPATIAL_INDEX_CELL_M);
        return cx * 65537 + cy;  // integer key beats string concatenation
    }
    return {
        add(item) {
            const k = cellKey(item.lngLat[0], item.lngLat[1]);
            const bucket = grid.get(k);
            if (bucket) bucket.push(item);
            else grid.set(k, [item]);
        },
        nearby(lng, lat) {
            // 3×3 cell scan with the integer key inlined: hot path, so
            // no cellKey() call or string keys per neighbor.
            const cx = Math.floor((lng * lngMPerDeg) / _SPATIAL_INDEX_CELL_M);
            const cy = Math.floor((lat * _LAT_M_PER_DEG) / _SPATIAL_INDEX_CELL_M);
            const out = [];
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    const bucket = grid.get((cx + dx) * 65537 + (cy + dy));
                    if (bucket) {
                        for (let i = 0; i < bucket.length; i++) out.push(bucket[i]);
                    }
                }
            }
            return out;
        },
    };
}

function placedCollides(lng, lat, radiusM, placedIndex) {
    const candidates = placedIndex.nearby(lng, lat);
    for (let i = 0; i < candidates.length; i++) {
        const p = candidates[i];
        const d = haversineMeters(lng, lat, p.lngLat[0], p.lngLat[1]);
        if (d < radiusM + p.radiusM) return true;
    }
    return false;
}

// Split a way's coords into safe sub-LineStrings that stay at least
// `radius` meters from every obstacle's center. Used to keep curve-
// following labels (symbol-placement: line) from rendering through
// DOM marker icons, which are outside MapLibre's WebGL collision
// pipeline. A coord vertex is "blocked" if it sits inside any
// obstacle's exclusion disc; runs of consecutive non-blocked vertices
// (length >= 2) become individual LineStrings. We don't bother
// interpolating new vertices at the disc boundary, vertex spacing on
// trail data is already fine enough that the small over/under-clip is
// invisible at viewing zooms.
//
// Uses the spatial index for O(1)-expected obstacle lookups per
// coord vertex; on a 200-vertex way against 100 obstacles, this
// drops from 20k haversine calls to a few hundred.
function clipCoordsAroundObstacles(coords, obstaclesIndex, radius) {
    if (coords.length < 2) return [coords];
    const runs = [];
    let runStart = null;
    for (let i = 0; i < coords.length; i++) {
        const [lng, lat] = coords[i];
        let blocked = false;
        const candidates = obstaclesIndex.nearby(lng, lat);
        for (let j = 0; j < candidates.length; j++) {
            const obs = candidates[j];
            if (haversineMeters(lng, lat, obs.lngLat[0], obs.lngLat[1])
                < radius) {
                blocked = true;
                break;
            }
        }
        if (!blocked) {
            if (runStart === null) runStart = i;
        } else if (runStart !== null) {
            if (i - runStart >= 2) runs.push(coords.slice(runStart, i));
            runStart = null;
        }
    }
    if (runStart !== null && coords.length - runStart >= 2) {
        runs.push(coords.slice(runStart));
    }
    return runs;
}

// Canonical-owner ways = one entry per physical way that has at
// least one currently-visible route, owned by the lowest-ranked
// visible route_id (so siblings on shared ways collapse to one).
// The geometry is kept as a segment array (with bearings + cumulative
// arc lengths) so the placer can drop decorations at exact arc
// distances along the way.
//
// A function of laneInputsKey() alone (the visible set), so the list
// is kept against it: a POI toggle or a marker proximity change
// re-runs the placer with the same ways. The caller gets its own copy
// of the list, since
// computeDecorations sorts it; the way objects are shared and only
// read.
let _canonicalWays = null;  // { key, ways }

// The relations a trails feature belongs to. Every feature carries the
// list: the fetch writes it for every way (fetch_trails.py, the feature
// writer) and enrichment writes [id] for a custom route's ways, so no
// fallback to route_id is needed. One name for every reader.
function wayParents(props) {
    return props.shared_routes;
}

function collectCanonicalWays() {
    if (!routesData) return [];
    const inputs = laneInputsKey();
    if (_canonicalWays && _canonicalWays.key === inputs) return _canonicalWays.ways.slice();

    const globalRank = routeRank();
    const ratingLanes = hasRatingLanes();

    const ways = [];
    for (const f of routesData.features) {
        const props = f.properties;
        const routeId = props.route_id;
        const shared = wayParents(props);
        const visibleShared = shared
            .filter((id) => visibleRoutes.has(id))
            .sort((a, b) => globalRank.get(a) - globalRank.get(b));
        if (visibleShared.length === 0) continue;
        if (visibleShared[0] !== routeId) continue;

        // Every trails feature is a LineString: the fetch emits one per
        // merged run and enrichment splits a custom MultiLineString.
        const coords = f.geometry.coordinates;
        const { segments, totalLength } = computeWaySegments(coords);
        if (segments.length === 0) continue;

        const soloRouteName = visibleShared.length === 1
            ? (props.route_name || "") : "";
        const soloRouteId = visibleShared.length === 1 ? routeId : "";
        // What the way draws (waySymbol), "" for nothing, parsed once
        // here rather than per placement attempt in computeDecorations.
        const symbol = waySymbol(props);

        ways.push({
            segments,
            totalLength,
            coords,
            trailName: props.trail_name || "",
            symbol,
            symbolImage: symbolImageId(symbol),
            routeId,
            sharedRoutes: shared,
            soloRouteName,
            soloRouteId,
            // Maps with rating lanes: the way's rating key, for the
            // labels a rating highlight keeps bright (ratingIdentityMatch).
            // The false stand-in marks a way with no rating lane, which
            // no rating highlight matches.
            colorKey: ratingLanes ? (featureColorKey(props) ?? false) : null,
        });
    }
    _canonicalWays = { key: inputs, ways };
    return ways.slice();
}

// Try to place a decoration of `kind` at the first candidate arc
// position that clears all already-placed items. extraPropsFn
// receives the chosen point (with .bearing) and returns the
// kind-specific properties to merge into the feature.
//
// `placedIndex` is a spatial-hash index (see makeSpatialIndex);
// successful placements add themselves to it so subsequent calls
// see them in collision checks.
function tryPlaceDecoration(way, candidateArcs, kind, minZoom,
                            decorations, placedIndex, extraPropsFn) {
    const radius = diamondRadius(way);
    for (const arc of candidateArcs) {
        if (arc < 0 || arc > way.totalLength) continue;
        const pt = pointAtArcLength(way.segments, way.totalLength, arc);
        if (!pt) continue;
        if (placedCollides(pt.lng, pt.lat, radius, placedIndex)) continue;
        const extra = extraPropsFn ? extraPropsFn(pt) : {};
        decorations.push({
            type: "Feature",
            geometry: { type: "Point", coordinates: [pt.lng, pt.lat] },
            properties: {
                kind,
                min_zoom: minZoom,
                ...extra,
            },
        });
        placedIndex.add({ lngLat: [pt.lng, pt.lat], radiusM: radius });
        return true;
    }
    return false;
}

// ---- Decoration density (min_zoom gates; eye-tunable) ----
// Difficulty diamonds use the ladder below. The overview band shows
// markers spaced along each connected run so every stretch reads at
// a glance without per-way speckle; the ladder then layers on one
// rung of markers per zoom level.
const DECOR_MZ_RUN     = 0;   // run-spaced overview markers
const DECOR_MZ_PER_WAY = 14;  // 2 diamonds per physical way

// ---- Screen-space density ladder ----
// Fixed meter cadences in a few tiers would double their on-screen
// spacing across every zoom level inside a tier, then snap back where
// the next tier gates in, a 2-4x density sawtooth that reads as
// "sometimes sparse, sometimes busy". So the ladder has one rung per
// zoom level, each rung's ground cadence chosen so
// markers sit ~DECOR_TARGET_SPACING_PX apart ON SCREEN at the zoom where
// the rung gates in. Coarse rungs place first and finer rungs nest into
// their gaps via the shared collision index, so placements stay put as
// the rider zooms in.
const DECOR_TARGET_SPACING_PX = 110;
// Finest cadence the ladder emits. Caps total feature count on big
// networks; past
// the zoom where the floor engages, on-screen spacing grows again,
// acceptable close-in, where the rider is inspecting a specific trail.
const DECOR_CADENCE_FLOOR_M = 100;

// Meters of ground per CSS pixel at the map's own latitude (Web
// Mercator), for converting a target screen spacing into a ground
// cadence per zoom level.
function decorMetersPerPixel(zoom) {
    const lat = (CONFIG.bbox[1] + CONFIG.bbox[3]) / 2;
    return 156543.03392 * Math.cos(lat * Math.PI / 180) / Math.pow(2, zoom);
}

// Build [{ minZoom, cadenceM }] rungs covering fromZoom..toZoom. Stops
// early once the floor engages, finer rungs would just repeat it.
function decorCadenceLadder(targetPx, floorM, fromZoom, toZoom) {
    const rungs = [];
    for (let z = fromZoom; z <= toZoom; z++) {
        const c = targetPx * decorMetersPerPixel(z);
        rungs.push({ minZoom: z, cadenceM: Math.max(c, floorM) });
        if (c <= floorM) break;
    }
    return rungs;
}

// Icon ladder: first rung one stop above the map minimum (the run tier
// owns the map-wide overview), last at MAX_ZOOM or wherever the cadence
// floor engages.
const DECOR_LADDER = decorCadenceLadder(DECOR_TARGET_SPACING_PX,
    DECOR_CADENCE_FLOOR_M, MIN_ZOOM + 1, MAX_ZOOM);

// Ground spacing between overview (run-tier) markers, the same screen
// target, anchored at the map's minimum zoom where the whole system is
// in view. Every run gets at least one marker unless a POI marker or
// an earlier diamond blocks it.
const DECOR_OVERVIEW_SPACING_M =
    DECOR_TARGET_SPACING_PX * decorMetersPerPixel(MIN_ZOOM);

// Zoom at which the curve-following on-path labels become ELIGIBLE
// (their minzoom). The direction arrows are collision-inert, so the
// only contention at 14 is the sparse diamond field. Starting there
// leaves no z13-15 band with trails on screen and no name anywhere:
// on-path names cover it, and the overview point label hands off at
// 15 (OVERVIEW_LABEL_MAX_ZOOM below). If 14 proves too busy against
// the diamond field, 15 is the fallback stop.
const POINT_LABEL_MAX_ZOOM = 14;

// On-path line layers' minzoom. Clamped one stop under MAX_ZOOM so the
// on-path band can never vanish into overview-only.
const LABEL_CROSSOVER_ZOOM = Math.min(POINT_LABEL_MAX_ZOOM, MAX_ZOOM - 1);

// Overview point labels (the single on-path name per route/trail) stay
// eligible until one stop INTO the on-path band, then hand off via this
// maxzoom. The one-zoom overlap with LABEL_CROSSOVER_ZOOM is intentional: on
// twisty switchbacked trails the curve-following line label can't fit a 45°
// run right at the crossover, so the overview label persists through the
// overlap instead of leaving a dead band with no label at all. On straight
// trails the line label places immediately and the overview point label
// drops out one zoom later, a brief, single-zoom co-existence, not a
// permanent double.
const OVERVIEW_LABEL_MAX_ZOOM = LABEL_CROSSOVER_ZOOM + 1;

// Endpoint key for way-connectivity matching. OSM-derived way geometry
// shares exact node coordinates at junctions; rounding to ~0.1 m guards
// against float drift from any upstream processing.
function endpointKey(lng, lat) {
    return lng.toFixed(6) + "," + lat.toFixed(6);
}

// Group ways into maximal connected runs. `isEligible(way)` selects the
// participating ways; two eligible ways join when they meet at an endpoint,
// share at least one route id (so two loops crossing at a junction stay
// separate), AND share the same `groupKey(way)`. For diamonds the key
// is the difficulty, so a black pitch inside a blue loop forms its
// own run and keeps its own overview marker. Returns one entry per
// run: { ways: [...] }.
function computeConnectedRuns(ways, isEligible, groupKey) {
    const eligible = ways.filter(isEligible);
    const parent = eligible.map((_, i) => i);
    const find = (x) => {
        while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
        return x;
    };
    const union = (a, b) => {
        const ra = find(a), rb = find(b);
        if (ra !== rb) parent[ra] = rb;
    };

    const atNode = new Map();   // endpoint key -> [{ idx, routes, gk }]
    for (let i = 0; i < eligible.length; i++) {
        const c = eligible[i].coords;
        const routes = new Set(eligible[i].sharedRoutes);
        const gk = groupKey(eligible[i]);
        for (const e of [c[0], c[c.length - 1]]) {
            const k = endpointKey(e[0], e[1]);
            let bucket = atNode.get(k);
            if (!bucket) { bucket = []; atNode.set(k, bucket); }
            for (const other of bucket) {
                if (other.gk !== gk) continue;
                for (const r of routes) {
                    if (other.routes.has(r)) { union(i, other.idx); break; }
                }
            }
            bucket.push({ idx: i, routes, gk });
        }
    }

    const runs = new Map();
    for (let i = 0; i < eligible.length; i++) {
        const root = find(i);
        let run = runs.get(root);
        if (!run) { run = { ways: [] }; runs.set(root, run); }
        run.ways.push(eligible[i]);
    }
    return Array.from(runs.values());
}

// Place run-tier overview markers: walk each run's member ways longest-
// first and drop a marker every ~spacingM of straight-line distance
// (tracked in `acceptedPts`), with at least one per run even when a
// neighbor run already sits within spacing, unless a POI marker or an
// earlier diamond blocks all three tries. Straight-line (not arc)
// spacing keeps overview density even in screen space, so tight switchback
// clusters don't each demand a marker. Each placement clears POI/marker
// footprints via the shared `placed` index and registers itself there so
// detail-tier markers don't stack on it. extraPropsFn(way, pt) supplies the
// kind-specific feature properties.
// `radius` is meters, or a function of the way for markers whose
// footprint depends on it (diamondRadius).
function placeOverviewRuns(runs, kind, radius, minZoom, spacingM,
                           decorations, placed, extraPropsFn) {
    const radiusOf = typeof radius === "function" ? radius : () => radius;
    const acceptedPts = [];
    const farEnough = (lng, lat) => {
        for (const p of acceptedPts) {
            if (haversineMeters(lng, lat, p[0], p[1]) < spacingM) return false;
        }
        return true;
    };
    const place = (w, frac, ignoreSpacing) => {
        const L = w.totalLength;
        for (const f of [frac, frac - 0.06, frac + 0.06]) {
            if (f <= 0 || f >= 1) continue;
            const pt = pointAtArcLength(w.segments, L, L * f);
            if (!pt) continue;
            if (!ignoreSpacing && !farEnough(pt.lng, pt.lat)) continue;
            const radius = radiusOf(w);
            if (placedCollides(pt.lng, pt.lat, radius, placed)) continue;
            decorations.push({
                type: "Feature",
                geometry: { type: "Point", coordinates: [pt.lng, pt.lat] },
                properties: { kind, min_zoom: minZoom, ...extraPropsFn(w, pt) },
            });
            placed.add({ lngLat: [pt.lng, pt.lat], radiusM: radius });
            acceptedPts.push([pt.lng, pt.lat]);
            return true;
        }
        return false;
    };
    for (const run of runs) {
        const members = run.ways.slice()
            .sort((a, b) => b.totalLength - a.totalLength);
        let placedAny = false;
        for (const w of members) {
            const n = Math.max(1, Math.round(w.totalLength / spacingM));
            for (let kk = 1; kk <= n; kk++) {
                if (place(w, kk / (n + 1), false)) placedAny = true;
            }
        }
        if (!placedAny && members.length) {
            place(members[0], 0.5, true);   // spacing waived, collisions still apply
        }
    }
}

// Pick a point ON `way` to anchor an overview label, preferring a stretch
// clear of already-placed obstacles (POIs / markers). Tries the arc-length
// midpoint first, then points either side, and returns the first with
// clearance; falls back to the midpoint if none are clear (the label still
// renders and MapLibre resolves any residual overlap at draw time). Returns
// null only for a degenerate, segment-less way.
function chooseOnPathLabelPoint(way, placed, radiusM) {
    const fracs = [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74];
    let fallback = null;
    for (const fr of fracs) {
        const pt = pointAtArcLength(way.segments, way.totalLength,
            way.totalLength * fr);
        if (!pt) continue;
        if (!fallback) fallback = pt;
        if (!placedCollides(pt.lng, pt.lat, radiusM, placed)) return pt;
    }
    return fallback;
}

// The color_key a decoration carries on a map with rating lanes, for
// the labels and diamonds a rating highlight keeps bright
// (ratingIdentityMatch); nothing on a map without them.
function colorKeyProp(way) {
    return way.colorKey != null ? { color_key: way.colorKey } : {};
}

// Feature properties for a difficulty diamond on `way`. color_key is
// bucketed as the lanes are, so a rated way whose only visible parents
// are route-mode (no rating lane) dims with its lane under a rating
// highlight.
function diamondProps(way) {
    return {
        // The map image decor-diamond draws.
        symbol: way.symbolImage,
        trail_name: way.trailName,
        shared_routes: way.sharedRoutes,
        ...colorKeyProp(way),
    };
}

// A way's difficulty marker footprint: the freeride pill is wider than
// the square glyph.
function diamondRadius(way) {
    return isFreerideKey(way.symbol) ? DECOR_RADIUS_M.diamond_freeride : DECOR_RADIUS_M.diamond;
}

// Build the full decoration FeatureCollection for the current visible
// route set. Order matters:
//   Pass 1: line labels (symbol-placement: line; text follows the
//              trail curve; not pre-deconflicted)
//   Pass 1.5: run-tier overview diamonds spaced along each connected
//              run, placed first so detail-tier diamonds can't
//              double up on them
//   Pass 1.7: overview point labels (one loop/trail name pinned on the
//              trail; placed AFTER the run-tier markers so those keep
//              priority, reserves its footprint so the per-way/sweep tiers
//              below deconflict around it; maxzoom hands to line labels)
//   Pass 2: per-way mandatory diamonds (2 per applicable way) so
//              even short trails get difficulty markings
//   Pass 3: density ladder: one diamond sweep per zoom rung (see
//              DECOR_LADDER), coarse to fine
// Each rung's candidates are deconflicted against everything already
// placed, including obstacle markers gathered up front. (Direction
// arrows are not placed here; the lanes plugin draws them.)
// Event mode restricts route-name labels to the featured route(s) so
// the muted background network never labels itself. Other routes maps
// label every route, so this gate is a no-op there. Mirrors the
// per-route shared-way label layers, which are only created for
// featured routes (see the trail-label-<id> addLayer loop).
//
// A difficulty-mode relation has no route label (its ways are labeled
// by trail name and read by their rating), so nothing is emitted for it
// and no footprint is reserved for a label that could never show.
function routeLabelAllowed(rid) {
    if (!isRouteMode(rid)) return false;
    if (!CONFIG.eventModeActive) return true;
    return !!(CONFIG.routes[rid] && CONFIG.routes[rid].featured);
}

// Trail-name labels follow the same event-mode rule as route labels:
// only a way that belongs to a featured route names itself, so the
// muted background network stays unlabeled in trails mode too. A way
// shared with a featured route qualifies even when its canonical owner
// is a background relation, because the course runs on it.
function trailLabelAllowed(way) {
    if (!CONFIG.eventModeActive) return true;
    return way.sharedRoutes.some((rid) => {
        const info = CONFIG.routes[String(rid)];
        return !!(info && info.featured);
    });
}

function computeDecorations() {
    const decorations = [];
    // Build a spatial-hash index of all collision targets. Seed with
    // the cached obstacle markers (POIs the placer must avoid), then
    // grow it as decorations land via tryPlaceDecoration. Anchor the
    // lat→meters projection at the map's bbox-center lat so cell
    // sizing is accurate within the visible area.
    const anchorLat = (CONFIG.bbox[1] + CONFIG.bbox[3]) / 2;
    const placed = makeSpatialIndex(anchorLat);
    const obstacleArr = gatherObstacles();
    for (let i = 0; i < obstacleArr.length; i++) placed.add(obstacleArr[i]);
    const ways = collectCanonicalWays();
    // Every symbol a placed diamond can name has its image before the
    // source takes the features.
    if (CONFIG.showDifficulty) {
        for (const way of ways) ensureSymbolImage(way.symbol);
    }

    // Process longer ways first so their labels claim space before
    // shorter ways' labels, short trails are more likely to drop
    // their label, which is the desired tradeoff.
    ways.sort((a, b) => b.totalLength - a.totalLength);

    // ---- Pass 1: labels (one or more LineString runs per way;
    //      MapLibre's symbol-placement:line auto-curves text along the
    //      trail). The way coords are clipped around DOM markers so
    //      labels never cross a marker icon. Diamonds
    //      placed in later passes don't need JS clipping, they're
    //      WebGL features and the label layer's text-allow-overlap:
    //      false + the icon layers' icon-ignore-placement: false make
    //      MapLibre's per-tile collision drop overlapping labels
    //      automatically. ----
    for (const way of ways) {
        const runs = clipCoordsAroundObstacles(way.coords, placed,
            DECOR_RADIUS_M.label_line_clearance);
        if (way.trailName && trailLabelAllowed(way)) {
            for (const run of runs) {
                decorations.push({
                    type: "Feature",
                    geometry: { type: "LineString", coordinates: run },
                    properties: {
                        kind: KIND.TRAIL_NAME,
                        min_zoom: 0,
                        text: way.trailName,
                        trail_name: way.trailName,
                        shared_routes: way.sharedRoutes,
                        ...colorKeyProp(way),
                    },
                });
            }
        }
        if (way.soloRouteName && routeLabelAllowed(way.soloRouteId)) {
            for (const run of runs) {
                decorations.push({
                    type: "Feature",
                    geometry: { type: "LineString", coordinates: run },
                    properties: {
                        kind: KIND.ROUTE_NAME,
                        min_zoom: 0,
                        text: way.soloRouteName,
                        solo_route_id: way.soloRouteId,
                        trail_name: way.trailName,
                        shared_routes: way.sharedRoutes,
                    },
                });
            }
        }
    }

    // ---- Pass 1.5: run-tier overview diamonds spaced along each
    //      connected run so every difficulty band reads when zoomed
    //      out, without the per-way speckle. Placed before the
    //      per-way passes so they seed the collision index and
    //      coincident detail-tier diamonds get suppressed. ----
    // Keyed by the symbol a way draws, so a freeride line inside a blue
    // loop keeps its own overview pill, and a bike-only stretch of an
    // ITRS trail its own yellow plate.
    const diamondRuns = computeConnectedRuns(ways,
        (w) => w.symbol !== "",
        (w) => w.symbol);
    placeOverviewRuns(diamondRuns, KIND.DIAMOND, diamondRadius,
        DECOR_MZ_RUN, DECOR_OVERVIEW_SPACING_M, decorations, placed,
        diamondProps);

    // ---- Pass 1.7: overview point labels, one name per visible route, and
    //      (trails mode) per named trail, pinned ON the trail at a low-clutter
    //      point on its longest way. Placed AFTER the run-tier overview
    //      diamonds above so those sparse, zoomed-out markers keep
    //      priority and aren't starved, but BEFORE the per-way and sweep
    //      tiers below, whose markers it reserves a footprint against so they
    //      don't drop on the label text at runtime. Only the modes the map
    //      actually supports are emitted: a routes-only map doesn't reserve
    //      trail-label discs (labels that could never show, yet would thin the
    //      marker field). The point-label layers carry a maxzoom that hands
    //      these back to the curve-following line labels up close;
    //      symbol_sort_key (negative length) lets the longest names win
    //      MapLibre's collision drop among themselves. ----
    const emitOverviewLabel = (text, way, extraProps) => {
        // Reserve a modest clear disc around the label so the per-way / sweep
        // marker passes don't drop an icon on the text. Kept small (scaled by
        // name length) so it nudges the dense tiers aside without punching
        // holes in the marker field, the run-tier markers above are already
        // placed and untouched. Meters: the on-screen clearance it buys grows
        // with zoom, biting hardest at z15-16 where the tiers are densest.
        const r = Math.min(DECOR_RADIUS_M.label_max, 45 + text.length * 6);
        const pt = chooseOnPathLabelPoint(way, placed, r);
        if (!pt) return;
        decorations.push({
            type: "Feature",
            geometry: { type: "Point", coordinates: [pt.lng, pt.lat] },
            properties: Object.assign({
                min_zoom: 0,
                text: text,
                symbol_sort_key: -Math.round(way.totalLength),
                shared_routes: way.sharedRoutes,
            }, extraProps),
        });
        placed.add({ lngLat: [pt.lng, pt.lat], radiusM: r });
    };
    // Route name labels, gated per-route by routeLabelAllowed; the
    // muted event-mode network stays unlabeled there.
    {
        const routeAgg = new Map();   // routeId -> { longest }
        for (const way of ways) {
            for (const rid of way.sharedRoutes) {
                if (!visibleRoutes.has(rid)) continue;
                let agg = routeAgg.get(rid);
                if (!agg) { agg = { longest: way }; routeAgg.set(rid, agg); }
                if (way.totalLength > agg.longest.totalLength) agg.longest = way;
            }
        }
        for (const [rid, agg] of routeAgg) {
            if (!routeLabelAllowed(rid)) continue;
            const name = (CONFIG.routes[rid] && CONFIG.routes[rid].name) || "";
            if (!name) continue;
            emitOverviewLabel(name, agg.longest,
                { kind: KIND.ROUTE_LABEL_PT, solo_route_id: rid,
                  trail_name: agg.longest.trailName });
        }
    }
    if (CONFIG.showTrails !== false) {
        const trailLongest = new Map();   // trailName -> longest way
        for (const way of ways) {
            if (!way.trailName || !trailLabelAllowed(way)) continue;
            const cur = trailLongest.get(way.trailName);
            if (!cur || way.totalLength > cur.totalLength) {
                trailLongest.set(way.trailName, way);
            }
        }
        // The rating is the one under the label (its longest way), so
        // on a rating highlight a bright name sits on a lifted lane.
        for (const [tname, way] of trailLongest) {
            emitOverviewLabel(tname, way,
                { kind: KIND.TRAIL_LABEL_PT, trail_name: tname,
                  ...colorKeyProp(way) });
        }
    }

    // ---- Pass 2: per-way mandatory diamonds, 2 per applicable way so
    //      even short trails get clear difficulty markings. ----
    for (const way of ways) {
        const L = way.totalLength;
        const hasDiamond = way.symbol !== "";

        if (hasDiamond) {
            // Two anchors: ~quarter and ~three-quarter, each with
            // local fallbacks if the primary slot collides.
            const anchors = [
                [L * 0.25, L * 0.15, L * 0.35, L * 0.10],
                [L * 0.75, L * 0.85, L * 0.65, L * 0.90],
            ];
            for (const cand of anchors) {
                tryPlaceDecoration(way, cand, KIND.DIAMOND, DECOR_MZ_PER_WAY,
                    decorations, placed, () => diamondProps(way));
            }
        }
    }
    // ---- Pass 3: density ladder, one rung per zoom level (see
    //      DECOR_LADDER). Each rung sweeps diamonds along every rated
    //      way at the rung's cadence. On finer rungs, candidates
    //      coincident with coarser placements get dropped by the
    //      collision check, so each rung fills gaps rather than
    //      stacking. ----
    for (const rung of DECOR_LADDER) {
        for (const way of ways) {
            if (way.symbol === "") continue;
            for (let arc = rung.cadenceM; arc < way.totalLength;
                 arc += rung.cadenceM) {
                tryPlaceDecoration(way, [arc], KIND.DIAMOND, rung.minZoom,
                    decorations, placed, () => diamondProps(way));
            }
        }
    }

    return { type: "FeatureCollection", features: decorations };
}

// Schedule a trail-decorations recompute: on initial load,
// route-visibility change, and marker proximity change.
// computeDecorations() is the expensive pass (50-200 ms on dense maps:
// 4-pass placement + collision-checked label clipping), and callers
// legitimately overlap: applyVisibilityChange() alone reaches here
// twice per toggle (updateTrailDisplay + updateMarkerProximity). Two
// mechanisms keep it to one real pass:
//
//   - Boot gate: the FIRST pass is deferred to map idle or 1.5 s,
//     whichever comes first (see loadTrails), so basemap + trail lines
//     paint before the placer runs. Calls arriving earlier
//     (setupFloatingChrome → applyVisibilityChange runs inside
//     style.load) are dropped, so the placer never runs on the
//     critical path.
//   - rAF coalescing: after boot, back-to-back calls within one frame
//     collapse into a single recompute on the next frame. State reads
//     (visibleRoutes, obstacle cache, toggles) happen inside the rAF
//     callback, so the pass always sees the final state of the burst.
let _decorationsReady = false;   // flipped by loadTrails at idle or 1.5 s, whichever is first
let _decorationsScheduled = false;

function updateDecorationsSource() {
    if (!_decorationsReady || _decorationsScheduled) return;
    _decorationsScheduled = true;
    requestAnimationFrame(() => {
        _decorationsScheduled = false;
        const src = map.getSource("trail-decorations");
        if (src) src.setData(computeDecorations());
    });
}

// Add the decor layers (trail-name, route-name, diamond, plus the
// -pt point variants), kind-filtered with a tier gate
// (`min_zoom <= zoom`) so density grows with zoom. Direction arrows
// are NOT decoration points - the lanes plugin draws them.
//
// Icons (diamond) use `icon-allow-overlap: true` because their
// positions were already deconflicted in computeDecorations and we
// want exactly the placements we chose. They use `icon-ignore-
// placement: false` so they DO register in MapLibre's collision index
// which lets the label layers see them and shift labels out of the
// way. Net: icons sit where JS put them; labels avoid icons.
//
// Labels (trail_name, route_name) use the default `text-allow-overlap:
// false` so they curve along the trail (symbol-placement: line) and
// MapLibre's per-tile collision drops labels that would overlap each
// other or any registered icon. The label LineStrings are pre-clipped
// in computeDecorations to skip past DOM markers (which live outside
// the WebGL collision pipeline).
// Paint comes from the scheme tokens so a layer is born with the values
// applyMapPaintForScheme would set; that function still re-applies them
// on every scheme toggle.
function nameLabelPaint() {
    const t = mapPaintTokens();
    return {
        "text-color": t.labelText,
        "text-halo-color": t.labelHalo,
        "text-halo-width": 3,
    };
}

// A curve-following name label, shown from LABEL_CROSSOVER_ZOOM up when
// labelMode matches `mode`.
function decorLineLabelLayer(id, kind, mode) {
    return {
        id,
        type: "symbol",
        source: "trail-decorations",
        minzoom: LABEL_CROSSOVER_ZOOM,
        filter: ["all",
            ["==", ["get", "kind"], kind],
            ["<=", ["get", "min_zoom"], ["zoom"]],
        ],
        layout: {
            "symbol-placement": "line",
            "text-field": ["get", "text"],
            "text-font": ["Noto Sans Regular"],
            "text-size": ["interpolate", ["linear"], ["zoom"],
                10, 10, 14, 13, 18, 16],
            "text-max-angle": 45,
            "text-padding": 3,
            "symbol-spacing": 250,
            "text-optional": true,
            "visibility": labelMode === mode ? "visible" : "none",
        },
        paint: nameLabelPaint(),
    };
}

// An overview point label, shown below OVERVIEW_LABEL_MAX_ZOOM when
// labelMode matches `mode`.
function decorPointLabelLayer(id, kind, mode) {
    return {
        id,
        type: "symbol",
        source: "trail-decorations",
        maxzoom: OVERVIEW_LABEL_MAX_ZOOM,
        filter: ["all",
            ["==", ["get", "kind"], kind],
            ["<=", ["get", "min_zoom"], ["zoom"]],
        ],
        layout: {
            "symbol-placement": "point",
            "text-field": ["get", "text"],
            "text-font": ["Noto Sans Regular"],
            // Track the line label's growth (10->14:13, 18:16) so where the
            // overview label persists into the on-path band it doesn't read
            // frozen-small next to its neighbors.
            "text-size": ["interpolate", ["linear"], ["zoom"], 10, 11, 13, 13, 18, 15],
            "text-padding": 4,
            "symbol-sort-key": ["get", "symbol_sort_key"],
            "visibility": labelMode === mode ? "visible" : "none",
        },
        paint: nameLabelPaint(),
    };
}

// The rating plates' icon-size by zoom, as [zoom, scale] pairs flat in
// MapLibre's interpolate form.
const DIAMOND_ICON_SIZE_STOPS = [12, 0.5, 14, 0.7, 18, 1.0];
// The plates' scale at z16 on those stops (halfway from 0.7 at z14 to
// 1.0 at z18): the exposure callout's size, which as a DOM marker is
// one size at every zoom. It matches a plate where a rider reads plates
// closely and stays legible zoomed out, where the plates shrink.
const EXPOSURE_MARKER_SCALE = 0.85;

function addDecorationLayers() {
    if (map.getLayer("decor-trail-name")) return;

    map.addLayer(decorLineLabelLayer("decor-trail-name", KIND.TRAIL_NAME, "trails"));

    // No route-name labels without a route-mode relation (see
    // routeLabelAllowed).
    if (hasRouteLanes()) {
        map.addLayer(decorLineLabelLayer("decor-route-name", KIND.ROUTE_NAME, "routes"));
    }

    if (CONFIG.showDifficulty) {
        map.addLayer({
            id: "decor-diamond",
            type: "symbol",
            source: "trail-decorations",
            filter: ["all",
                ["==", ["get", "kind"], KIND.DIAMOND],
                ["<=", ["get", "min_zoom"], ["zoom"]],
            ],
            layout: {
                "symbol-placement": "point",
                "icon-image": ["get", "symbol"],
                "icon-size": ["interpolate", ["linear"], ["zoom"],
                    ...DIAMOND_ICON_SIZE_STOPS],
                "icon-rotation-alignment": "viewport",
                // Always draw, even if a label tries to occupy the same
                // pixels (we deconflicted the diamonds in JS so they're
                // exactly where we want them).
                "icon-allow-overlap": true,
                // BUT do register the diamond's footprint in the
                // collision index, so labels (text-allow-overlap:false)
                // shift along their support line to dodge it.
                "icon-ignore-placement": false,
                "visibility": difficultyToggleOn() ? "visible" : "none",
            },
        });
    }

    // Overview point labels, a single loop/trail name pinned ON the trail
    // (computeDecorations Pass 1.7 reserves its footprint so diamonds
    // deconflict around it). maxzoom OVERVIEW_LABEL_MAX_ZOOM hands off to the
    // curve-following line label (eligible one stop earlier, at
    // LABEL_CROSSOVER_ZOOM): below the crossover this point label is the sole,
    // reliably-placed overview name; the one-zoom overlap covers twisty trails
    // where curve text can't fit yet (see the OVERVIEW_LABEL_MAX_ZOOM
    // comment). symbol-sort-key (negative length) makes the longest names win
    // MapLibre's overlap drop among themselves.
    if (hasRouteLanes()) {
        map.addLayer(decorPointLabelLayer("decor-route-name-pt", KIND.ROUTE_LABEL_PT, "routes"));
    }
    map.addLayer(decorPointLabelLayer("decor-trail-name-pt", KIND.TRAIL_LABEL_PT, "trails"));
}

// The Direction Arrows choice made on this page, null until one is. Read
// before the stored one, since storage can refuse the write (private
// browsing, a full quota) and the row must still work.
let directionArrowsChoice = null;

function directionArrowsToggleOn() {
    // Curator-suppressed: when CONFIG.showDirectionArrows is false,
    // no arrows are drawn and the toggle row is hidden in
    // setupFloatingChrome. Wins over forced_visible (the
    // "show" gate is the outer envelope; force-on only applies when
    // arrows are shown at
    // all). Use for aesthetic maps that should never display
    // directional indicators regardless of OSM tagging.
    if (CONFIG.showDirectionArrows === false) return false;
    // Curator-forced visibility: when "direction_arrows" is in
    // CONFIG.forcedVisible, the arrows are always drawn regardless
    // of LS / default. The toggle row is hidden in
    // setupFloatingChrome so the rider never sees an off control.
    // Use for safety-critical maps where wrong-way travel on
    // directional flow trails would be dangerous.
    if (isForcedVisible("direction_arrows")) return true;
    if (directionArrowsChoice !== null) return directionArrowsChoice;
    return LS.get("mtb.directionArrows", isDefaultVisible("direction_arrows")) === true;
}

// Build kind-filter + (optionally) highlight-filter for a decor layer.
// The kind/min_zoom gate is non-negotiable; under spotlight dim we AND
// in a shared_routes / color key match so non-highlighted decor goes
// dark with the rest of the map.
function buildDecorFilter(kind) {
    const base = ["all",
        ["==", ["get", "kind"], kind],
        ["<=", ["get", "min_zoom"], ["zoom"]],
    ];
    if (highlight == null) return base;
    if (highlight.kind === "rating") {
        return ["all", ...base.slice(1), ratingIdentityMatch()];
    }
    return ["all", ...base.slice(1),
        ["in", highlight.key, ["get", "shared_routes"]]];
}

// Marks the top of the lanes' part of the stack: the event shapes, the
// lanes (the direction arrows are drawn in them) and the continuation
// arrows insert under it, and the trail, route and POI labels sit over
// it. The basemap's own labels stay below the lanes
// (promoteBasemapLabels). It draws nothing. It is a layer of its own
// because which label layers exist differs from map to map, and an
// anchor that is missing puts the lanes on top of every name without an
// error.
function addLaneStackTop() {
    if (map.getLayer(LANE_STACK_TOP_ID)) return;
    map.addLayer({
        id: LANE_STACK_TOP_ID,
        type: "background",
        layout: { "visibility": "none" },
    });
}

// ---- Basemap labels under the routes ----
// A basemap label under a route shows through the seams between lanes
// and the gaps of a dashed route, as specks of text. The generated
// basemap already drops the name of a path, service road or minor
// street a route draws over (applyBasemapDrawnPathFilter), but a major
// road is Protomaps' own, with one label layer for the whole road, and
// a route along it (an event course on county roads) ran its lanes
// over the road's name. So the routes take part in label placement:
// an invisible row of boxes rides every drawn way, as wide as its
// bundle, and MapLibre drops whatever basemap label would overlap one.
// A label clear of the lanes still draws, so the road stays named
// beside the route and where the route leaves it.
const LABEL_BLOCK_LAYER = "route-label-block";
const LABEL_BLOCK_IMAGE = "route-label-block";
const LABEL_BLOCK_IMAGE_PX = 2;
// The boxes are square and do not turn with the line, so a row leaves
// no hole only while the spacing is at most the narrowest box.
const LABEL_BLOCK_MIN_PX = 16;
// The last basemap label layer the boxes knock out. Above it are the
// place and POI names, which name an area rather than a line: a town
// keeps its name when a route runs through it.
const LABEL_BLOCK_TOP_BASEMAP_LAYER = "roads_labels_major";

function registerLabelBlockImage() {
    if (map.hasImage(LABEL_BLOCK_IMAGE)) return;
    const px = LABEL_BLOCK_IMAGE_PX;
    map.addImage(LABEL_BLOCK_IMAGE, { width: px, height: px, data: new Uint8Array(px * px * 4) });
}

// Per side, what a box needs beyond its image to match the bundle at
// one zoom stop: lanes x spacing plus both casings (laneStyleAt), and
// never under LABEL_BLOCK_MIN_PX.
function labelBlockPadding() {
    const stop = (i) => {
        const width = TRAIL_WIDTH_STOPS.fill[i];
        const casing = TRAIL_WIDTH_STOPS.casingVisible[i] - width;
        return ["/", ["-", ["max", LABEL_BLOCK_MIN_PX,
            ["+", ["*", ["get", "lanes"], width + 1], casing]], LABEL_BLOCK_IMAGE_PX], 2];
    };
    return ["interpolate", ["linear"], ["zoom"], 10, stop(0), 14, stop(1), 18, stop(2)];
}

function addLabelBlockLayer() {
    if (map.getLayer(LABEL_BLOCK_LAYER)) return;
    registerLabelBlockImage();
    map.addLayer({
        id: LABEL_BLOCK_LAYER,
        type: "symbol",
        source: "trails",
        // One row per drawn way: its chevron_owner is the one copy of
        // a shared way among the visible routes, and a way no visible
        // route draws has none, so a hidden or off-season route blocks
        // nothing.
        filter: ["==", ["get", "chevron_owner"], true],
        layout: {
            "symbol-placement": "line",
            "symbol-spacing": LABEL_BLOCK_MIN_PX,
            "icon-image": LABEL_BLOCK_IMAGE,
            "icon-padding": labelBlockPadding(),
            // Always placed, and registered: these are the two that
            // make it an obstacle rather than a label.
            "icon-allow-overlap": true,
            "icon-ignore-placement": false,
        },
        paint: { "icon-opacity": 0 },
    });
    placeLabelBlock();
}

// Directly above the last basemap label layer the boxes knock out.
// MapLibre places symbol layers from the top down, so everything
// under the boxes yields to them and everything over them (place
// names, the map's own trail labels) never meets them as an obstacle
// it must avoid: the boxes allow overlap.
function placeLabelBlock(basemapSymbolIds) {
    if (!map.getLayer(LABEL_BLOCK_LAYER)) return;
    const ids = basemapSymbolIds || map.getStyle().layers
        .filter((l) => l.source === "basemap" && l.type === "symbol")
        .map((l) => l.id);
    const order = map.getLayersOrder().filter((id) => id !== LABEL_BLOCK_LAYER);
    const top = order.indexOf(LABEL_BLOCK_TOP_BASEMAP_LAYER);
    // Without that layer (a flavor that has none), above every basemap
    // label instead.
    const at = top >= 0 ? top : Math.max(-1, ...ids.map((id) => order.indexOf(id)));
    map.moveLayer(LABEL_BLOCK_LAYER, order[at + 1]);
}

// Refresh the diamond filter in response to highlight state changes.
// Diamonds narrow hard (filtered out entirely outside the highlight)
// since they'd otherwise punch through the tint on other lines. The
// direction arrows narrow the same way, through refreshLaneArrows(),
// which syncLaneHighlight calls. Name labels take the softer dim/bright
// treatment in updateLabels() instead, they stay legible for wayfinding
// either way.
function updateDecorationsHighlight() {
    if (map.getLayer("decor-diamond")) {
        map.setFilter("decor-diamond", buildDecorFilter(KIND.DIAMOND));
    }
}

// ============================================================
// State
// ============================================================
let map;
let routesData = null; // trails.geojson as loaded (stamped once in loadTrails, never mutated after)
let poisData = null;
// Continuation-arrow source data for clipped relations. Held at module
// scope so recomputeClipEndpointVisibility() can mutate per-feature
// `visible_lanes` and push the update back through setData().
let clipEndpointsData = null;
let visibleRoutes = new Set(); // route IDs currently shown (strings)
// Bumped every rebuildVisibleRoutesSet(), since visibleRoutes is mutated
// in place (clear/add) rather than replaced: its own identity never
// changes, so a cache that wants to know "has visibility changed since
// I last computed" (refreshTrailLengths) needs this counter instead.
let visibleRoutesVersion = 0;
// Labels: 3-state mode (routes / trails / none). CONFIG.defaultLabels
// is the per-map default (defaults to "none" framework-wide). Once
// the rider picks a mode, LS persists their choice.
//
// Event mode does not lock the mode: an event map reads forced_labels,
// the stored choice and defaultLabels like any other map (the engine
// defaults an event map to "routes"). It restricts WHICH ways get
// labels instead: route labels come only from featured routes (the
// per-route shared-way layers are created for featured routes alone,
// and trail-decorations route labels are gated by routeLabelAllowed),
// and trail labels only from ways a featured route runs on
// (trailLabelAllowed), so the muted background network stays
// unlabeled in every mode.
//
// forced_labels override: when CONFIG.forcedLabels is set (one of
// "routes", "trails", "none"), labelMode is locked to that value
// and the segmented control is hidden. Distinct from defaultLabels
// (which seeds the initial value but lets the rider override via
// Options). Validated at build time so a config can't force a mode
// that contradicts show_trails.
let labelMode = CONFIG.forcedLabels
    ? CONFIG.forcedLabels
    : LS.get("mtb.labels", CONFIG.defaultLabels || "none");
// A map with no route-mode relation has no route labels. A stored
// "routes" (the map drew route lanes on an earlier visit) reads as the
// trail names, the nearest thing it still offers; the layers below are
// created from this value, before the Labels control gets its own
// chance to coerce.
if (!hasRouteLanes() && labelMode === "routes") labelMode = "trails";
// An event map whose featured routes are all inline has no way names
// along the course, so trails mode would show nothing at all.
if (!eventTrailLabelsAvailable() && labelMode === "trails") labelMode = "routes";

// Bucket-model state
let seasonMode = LS.get("mtb.seasonMode", "summer"); // "summer" | "winter"
// Any other stored value (a damaged entry, a future version's) matches
// neither bucket and would hide every route until the rider found the
// season control.
if (seasonMode !== "winter") seasonMode = "summer";
let emergencyOn = LS.get("mtb.emergencyOn", isDefaultVisible("emergency"));

// Single-highlight invariant: at most one route OR rating highlighted.
// A rating key is "0".."5", "0f".."5f" for freeride, or "" for unrated
// (wayKey). A trail is
// never a highlight: it opens a popup (showTrail, openTrailPopup).
let highlight = null; // { kind: "route"|"rating", key: string } | null

// Indexes derived once at startup
let routeIndex = []; // [{ id, name, color, summer, winter, emergency, isCustom, distanceM }]
let trailIndex = []; // [{ name, routeIds: [string] }]
let poiIndex = [];   // [{ uid, type, name, lng, lat, ref }]; event points add kind, group, color, text_color
// Active filter for the search overlay: "all" | "route" | "trail" | "poi".
// Defaults to "all". Updated by chip clicks; consumed by rebuildFinderList.
let currentSearchFilter = "all";

// Index (within the rendered .finder-row buttons) of the currently
// keyboard-active row. -1 means no row is active, the user hasn't
// pressed a navigation key yet, or has typed since (which resets it).
// Drives the .is-active class + aria-activedescendant on the input.
let _finderActiveIndex = -1;
// The search sheet's close, published by the overlay's setup so the finder
// row clicks, defined outside its scope, can dismiss search after a
// selection commits. Null until the overlay is wired.
let _closeSearchOverlay = null;

// Marker arrays, trailMarkerMarkers covers the merged guidepost +
// emergency-access-point category (single "Markers" toggle).
let trailMarkerMarkers = [];
let parkingMarkers = [];
let trailheadMarkers = [];
let hubMarkers = [];
let featureMarkers = [];
let toiletMarkers = [];
let drinkingWaterMarkers = [];
let bicycleRepairStationMarkers = [];
// event_mode.pois, always-on, no rider toggle. Held in its own
// array so the proximity / toggle filter passes don't touch it.
let eventPoiMarkers = [];
let exposureMarkers = [];
// The marker whose card is open, so Escape can close it and hand focus
// back to the marker.
let _openPoiCardMarker = null;
// One row per POI type, keyed by the POI enum, so a new type is one
// entry here rather than an edit at every per-type switch.
//   lsKey              localStorage key of the Options toggle
//   defaultVisibleName the type's name in default_visible / forced_visible
//   toggleRowId        the Options toggle row
//   markers            the type's marker pool; the arrays above are
//                      mutated in place (never reassigned), so these
//                      references stay live
//   fallbackName       label for a POI with no name, also the
//                      category-aggregate row name in the finder, so
//                      plural where it names a set ("Toilets")
//   metaLabel          lowercase type label on a finder row and popup
//   proximity          null, or which threshold hides the type's
//                      markers far from a visible trail ("trail" is
//                      POI_PROXIMITY_METERS, "amenity" is
//                      POI_AMENITY_PROXIMITY_METERS; named rather than
//                      referenced because those are defined further down)
//   showGate           the CONFIG flag that lets the type on the map at all
//   addMarkers         creates the type's markers (loadPOIs)
//   finder             false keeps the type out of poiIndex, so the
//                      finder neither lists nor searches it and no p/
//                      share link resolves to it; omitted means listed
// Event POIs have no toggle and no proximity gate.
const POI_TYPES = {
    [POI.TRAIL_MARKER]: {
        lsKey: "mtb.poi.markers", defaultVisibleName: "trail_markers",
        toggleRowId: "toggle-markers", markers: trailMarkerMarkers,
        fallbackName: "Trail Marker", metaLabel: "trail marker", proximity: "trail",
        showGate: "showMarkers", addMarkers: addTrailMarkers,
    },
    [POI.PARKING]: {
        lsKey: "mtb.poi.parking", defaultVisibleName: "parking",
        toggleRowId: "toggle-parking", markers: parkingMarkers,
        fallbackName: "Parking", metaLabel: "parking", proximity: null,
        showGate: "showParking", addMarkers: addParkingMarkers,
    },
    [POI.TRAILHEAD]: {
        lsKey: "mtb.poi.trailheads", defaultVisibleName: "trailheads",
        toggleRowId: "toggle-trailheads", markers: trailheadMarkers,
        fallbackName: "Trailhead", metaLabel: "trailhead", proximity: null,
        showGate: "showTrailheads", addMarkers: addTrailheadMarkers,
    },
    [POI.HUB]: {
        lsKey: "mtb.poi.hubs", defaultVisibleName: "hubs",
        toggleRowId: "toggle-hubs", markers: hubMarkers,
        fallbackName: "Trail Hub", metaLabel: "trail hub", proximity: null,
        showGate: "showHubs", addMarkers: addHubMarkers,
    },
    [POI.FEATURE]: {
        lsKey: "mtb.poi.features", defaultVisibleName: "features",
        toggleRowId: "toggle-features", markers: featureMarkers,
        fallbackName: "Feature", metaLabel: "feature", proximity: "trail",
        showGate: "showFeatures", addMarkers: addFeatureMarkers,
    },
    [POI.TOILET]: {
        lsKey: "mtb.poi.toilets", defaultVisibleName: "toilets",
        toggleRowId: "toggle-toilets", markers: toiletMarkers,
        fallbackName: "Toilets", metaLabel: "toilets", proximity: "amenity",
        showGate: "showToilets", addMarkers: addToiletMarkers,
    },
    [POI.DRINKING_WATER]: {
        lsKey: "mtb.poi.drinking_water", defaultVisibleName: "drinking_water",
        toggleRowId: "toggle-drinking-water", markers: drinkingWaterMarkers,
        fallbackName: "Drinking Water", metaLabel: "drinking water", proximity: "amenity",
        showGate: "showDrinkingWater", addMarkers: addDrinkingWaterMarkers,
    },
    [POI.BICYCLE_REPAIR_STATION]: {
        lsKey: "mtb.poi.bicycle_repair_stations", defaultVisibleName: "bicycle_repair_stations",
        toggleRowId: "toggle-bicycle-repair-stations", markers: bicycleRepairStationMarkers,
        fallbackName: "Bicycle Repair", metaLabel: "bicycle repair", proximity: "amenity",
        showGate: "showBicycleRepairStations", addMarkers: addBicycleRepairStationMarkers,
    },
    [POI.EVENT]: {
        lsKey: null, defaultVisibleName: null,
        toggleRowId: null, markers: eventPoiMarkers,
        fallbackName: "Event Markers", metaLabel: "event marker", proximity: null,
        showGate: "hasEventPois", addMarkers: addEventPoiMarkers,
    },
    // Proximity-gated like a guidepost: a point sits on a trail by
    // construction, so the gate never hides one whose trail is drawn,
    // and it takes the callout away with its trail when a route is
    // toggled off or the season hides it, instead of leaving a warning
    // floating on bare basemap (and carving an obstacle disc there).
    // Not in the finder: an exposed spot is a warning on the map, not a
    // place to go to.
    [POI.EXPOSURE]: {
        lsKey: "mtb.poi.exposure", defaultVisibleName: "exposure_points",
        toggleRowId: "toggle-exposure", markers: exposureMarkers,
        fallbackName: "Exposure", metaLabel: "exposure point", proximity: "trail",
        showGate: "showExposurePoints", addMarkers: addExposureMarkers,
        finder: false,
    },
};
const _poiTypeColumn = (field) => Object.fromEntries(
    Object.entries(POI_TYPES).map(([type, row]) => [type, row[field]]));
// Every POI marker pool, keyed by poiIndex type. Code that must cover
// EVERY marker type (obstacle gathering, dim-state, the tap guard in
// setupInteractions) iterates this instead of hand-listing arrays.
const POI_MARKER_ARRAYS = _poiTypeColumn("markers");
const POI_TYPE_FALLBACK_NAME = Object.freeze(_poiTypeColumn("fallbackName"));
const POI_TYPE_META_LABEL = Object.freeze(_poiTypeColumn("metaLabel"));
// The two groups an event is split into, by their group= value, as Options
// and Search name them. The names speak of places, never of markers: a
// post may have nothing standing at it. The values are
// validate_config.EVENT_GROUPS.
const EVENT_GROUP_NAMES = { infield: "Infield", course: "On Course" };
// A group's own glyph, for its Options row and its Search category row. A
// group holds several kinds, so no kind's glyph can stand for it, and the
// flag would make the two rows look the same. Infield is where people
// gather (mdi:account-group); On Course is a place along a line
// (mdi:ray-vertex).
const EVENT_GROUP_GLYPHS = {
    infield: "M12,5.5A3.5,3.5 0 0,1 15.5,9A3.5,3.5 0 0,1 12,12.5A3.5,3.5 0 0,1 8.5,9A3.5,3.5 0 0,1 12,5.5M5,8C5.56,8 6.08,8.15 6.53,8.42C6.38,9.85 6.8,11.27 7.66,12.38C7.16,13.34 6.16,14 5,14A3,3 0 0,1 2,11A3,3 0 0,1 5,8M19,8A3,3 0 0,1 22,11A3,3 0 0,1 19,14C17.84,14 16.84,13.34 16.34,12.38C17.2,11.27 17.62,9.85 17.47,8.42C17.92,8.15 18.44,8 19,8M5.5,18.25C5.5,16.18 8.41,14.5 12,14.5C15.59,14.5 18.5,16.18 18.5,18.25V20H5.5V18.25M0,20V18.5C0,17.11 1.89,15.94 4.45,15.6C3.86,16.28 3.5,17.22 3.5,18.25V20H0M24,20H20.5V18.25C20.5,17.22 20.14,16.28 19.55,15.6C22.11,15.94 24,17.11 24,18.5V20Z",
    course: "M2,11H9.17C9.58,9.83 10.69,9 12,9C13.31,9 14.42,9.83 14.83,11H22V13H14.83C14.42,14.17 13.31,15 12,15C10.69,15 9.58,14.17 9.17,13H2V11Z",
};
// What poiSwatchContent() takes in place of a kind to draw a group's glyph.
const eventGroupSwatchKind = (group) => `group:${group}`;
// The Search category of the event points in neither group.
const EVENT_CATEGORY = `${POI.EVENT}:event`;
let userLocation = null; // [lng, lat] from geolocate control
let userAccuracy = null; // meters, of the fix userLocation came from
// MapLibre GeolocateControl handle; assigned in init(). Hoisted to module
// scope so the off-screen indicator's click handler (defined at module
// scope in updateLocationIndicator) can resume tracking via .trigger()
// when the user taps it.
let geolocateControl = null;
// GeolocateControl + off-screen indicator state: see the
// state-machine docblock above the GeolocateControl creation in
// init() (state diagram, transition table, what each flag is for).
let _followUserOnGeolocate = false;
// One-shot: the next locate camera move is the ACTIVATION move
// (tracking just turned on), so lift a distant overview to
// LOCATE_ACTIVATION_ZOOM. Every other locate move keeps the rider's
// current zoom exactly (matches Google/Apple Maps and ride-recording
// apps: re-centering never changes zoom).
let _locateActivationZoomPending = false;
// Follow-me was on when the WebGL context went away. MapLibre's
// restore calls resize() with no event data, and both the control and
// the movestart filter read that as a user move, so the rider came back
// from an app switch located but no longer followed. The restore
// re-engages from this; a real map touch in the gap clears it.
let _followLostWithContext = false;
// Floor, not target: activation zooms IN to this from an overview
// but never zooms OUT someone already closer. 15 shows the rider's
// immediate trail context (the fill/casing widths are tuned around
// z14-16 riding zooms) without cutting off the surrounding network.
const LOCATE_ACTIVATION_ZOOM = 15;

// ============================================================
// Compass heading wedge
// ============================================================
// A translucent cone on the user-location dot. While riding it shows
// the GPS direction of travel; when stopped it falls back to the
// device compass (facing), so a rider stopped at a junction can
// still pick the right fork without riding until the dot moves.
// Custom-built: MapLibre has no showUserHeading. Contract:
//   - The sensor stream runs only while the Locate control is
//     actively tracking (started from the Locate tap, stopped by
//     mirrorLocateState's idle/disabled transitions).
//   - The wedge HIDES on stale readings (3 s) or bad magnetometer
//     accuracy rather than freeze pointing the wrong way.
//   - Source priority: the direction-of-travel fields
//     (coords.heading / coords.speed) that EVERY geolocation fix
//     already carries, computed by the device's OS before the fix
//     reaches the browser, win while fresh. Magnetometers get thrown
//     off near iron-rich ground; the GPS course does not. The device
//     compass covers the stationary case (course needs motion, see
//     the speed gate at the geolocate handler) and devices with no
//     course at all. The app does no movement inference of its own
//     and keeps no position history - each fix is read and
//     discarded, and the only retained location state remains the
//     single latest `userLocation`.
//   - The map itself never rotates. Bearing is locked at 0 app-wide,
//     so wedge rotation = heading directly; if rotation ever
//     unlocks, subtract map.getBearing() in applyWedgeHeading.
//   - Desktop / no sensors: nothing appears, nothing asks.
let _wedgeMarker = null;     // our own maplibregl.Marker (never the
                             // GeolocateControl's private dot marker:
                             // private internals are a foot-gun
                             // across MapLibre upgrades)
let _wedgeEl = null;         // marker root; --wedge-heading lives here
let _wedgeAngleCss = 0;      // unwrapped accumulated angle for CSS
let _wedgeHeading = null;    // smoothed heading [0,360) or null
let _wedgeLastApply = 0;
let _wedgeLastCourse = -Infinity;  // performance.now() of last course apply
let _wedgeStaleTimer = null;
let _orientationListening = false;

// Ask for compass access. iOS gates DeviceOrientationEvent behind a
// requestPermission() that only resolves from a real user gesture,
// so this is called from the Locate FAB click (the tap that starts
// tracking). Safe to call on every such tap: after a user deny, iOS
// resolves 'denied' silently with no re-prompt, and platforms
// without the gate have no prompt at all.
function requestCompassOnGesture() {
    if (typeof DeviceOrientationEvent === "undefined") return;
    if (_orientationListening) return;
    if (typeof DeviceOrientationEvent.requestPermission === "function") {
        DeviceOrientationEvent.requestPermission().then((res) => {
            if (res === "granted") startOrientationListener();
        }).catch(() => { /* not a gesture / unsupported: no compass */ });
    } else {
        startOrientationListener();
    }
}

// iOS delivers webkitCompassHeading on plain `deviceorientation`;
// Chromium delivers magnetometer-referenced yaw only on
// `deviceorientationabsolute` (its plain events are gyro-relative
// and drift). Listening to both and filtering in the handler covers
// each platform without UA sniffing.
function startOrientationListener() {
    if (_orientationListening) return;
    _orientationListening = true;
    window.addEventListener("deviceorientation", onDeviceOrientation, true);
    window.addEventListener("deviceorientationabsolute", onDeviceOrientation, true);
}

function stopOrientationListener() {
    if (!_orientationListening) return;
    _orientationListening = false;
    window.removeEventListener("deviceorientation", onDeviceOrientation, true);
    window.removeEventListener("deviceorientationabsolute", onDeviceOrientation, true);
}

function onDeviceOrientation(e) {
    let heading = null;
    if (typeof e.webkitCompassHeading === "number"
            && e.webkitCompassHeading >= 0) {
        // iOS: degrees clockwise from north. Accuracy is the max
        // deviation in degrees (-1 = invalid); hide rather than
        // mislead when the magnetometer is badly calibrated.
        if (typeof e.webkitCompassAccuracy === "number"
                && (e.webkitCompassAccuracy < 0
                    || e.webkitCompassAccuracy > 50)) {
            return;
        }
        heading = e.webkitCompassHeading;
    } else if (e.absolute === true && typeof e.alpha === "number") {
        // Chromium: alpha is counterclockwise from north; compensate
        // for the screen's own rotation in landscape. (The sign of
        // the compensation is what the landscape row of the device
        // test matrix validates.)
        const screenAngle =
            (screen.orientation
                && typeof screen.orientation.angle === "number")
                ? screen.orientation.angle
                : (typeof window.orientation === "number"
                    ? window.orientation : 0);
        heading = ((360 - e.alpha + screenAngle) % 360 + 360) % 360;
    }
    if (heading === null) return;
    applyWedgeHeading(heading, false);
}

// `fromCourse` marks a reading taken from a single GPS fix's own
// OS-computed heading field. Fresh course readings suppress the
// compass (source-priority bullet in the docblock above); the
// freshness window sits just under the 3 s stale-hide so a stopped
// rider's compass takes over before the wedge hides, instead of a
// hide/re-show blink.
const WEDGE_COURSE_FRESH_MS = 2500;
// Compass changes smaller than this leave the cone where it is.
const WEDGE_COMPASS_DEADZONE_DEG = 2.5;
function applyWedgeHeading(heading, fromCourse) {
    const now = performance.now();
    if (fromCourse) {
        _wedgeLastCourse = now;
    } else if (now - _wedgeLastCourse < WEDGE_COURSE_FRESH_MS) {
        return;
    }
    // ~12 Hz is plenty for the compass stream. A course reading is
    // never dropped: it arrives at ~1 Hz and has already muted the
    // compass above, so dropping it would hold a stale heading.
    if (!fromCourse && now - _wedgeLastApply < 80) return;
    _wedgeLastApply = now;
    if (_wedgeHeading === null) {
        _wedgeHeading = heading;
    } else {
        // Shortest-arc exponential smoothing. The compass jitters
        // several degrees event to event at ~10-60 Hz, so it gets a
        // light weight; the course arrives at ~1 Hz already
        // OS-filtered, so it gets a heavy weight to keep the cone
        // from lagging whole seconds behind a turn.
        const k = fromCourse ? 0.65 : 0.3;
        const d = ((heading - _wedgeHeading + 540) % 360) - 180;
        _wedgeHeading = (_wedgeHeading + d * k + 360) % 360;
    }
    // The CSS angle accumulates without wrapping so the rotate()
    // transition never takes the 350° long way around at the
    // 359 → 0 seam.
    const cur = ((_wedgeAngleCss % 360) + 360) % 360;
    const dd = ((_wedgeHeading - cur + 540) % 360) - 180;
    // A still phone's compass wanders a degree or two, and writing each
    // wobble kept the cone repainting at ~12 Hz for nothing. Measured
    // from the heading on screen, not the last reading, so a slow turn
    // still moves once it adds up; a real turn passes at once. The
    // course never waits (see above). A steady heading is not a
    // missing one, so the stale-hide timer is still fed.
    if (!fromCourse && Math.abs(dd) < WEDGE_COMPASS_DEADZONE_DEG
            && _wedgeMarker && _wedgeMarker._map) {
        clearTimeout(_wedgeStaleTimer);
        _wedgeStaleTimer = setTimeout(hideCompassWedge, 3000);
        return;
    }
    _wedgeAngleCss += dd;
    if (_wedgeEl) {
        _wedgeEl.style.setProperty("--wedge-heading",
            _wedgeAngleCss + "deg");
    }
    showCompassWedge();
    if (_wedgeStaleTimer) clearTimeout(_wedgeStaleTimer);
    _wedgeStaleTimer = setTimeout(hideCompassWedge, 3000);
}

function showCompassWedge() {
    if (!userLocation || _wedgeHeading === null || !map) return;
    if (!_wedgeMarker) {
        // Root carries no transform of its own (MapLibre positions
        // the marker by writing the element's transform, which would
        // clobber a CSS rotate here); the cone child does the
        // rotating via the --wedge-heading custom property.
        _wedgeEl = document.createElement("div");
        _wedgeEl.className = "compass-wedge";
        const cone = document.createElement("div");
        cone.className = "compass-wedge-cone";
        _wedgeEl.appendChild(cone);
        _wedgeEl.style.setProperty("--wedge-heading",
            _wedgeAngleCss + "deg");
        _wedgeMarker = new maplibregl.Marker({
            element: _wedgeEl,
            rotationAlignment: "map",
            pitchAlignment: "map",
        });
    }
    _wedgeMarker.setLngLat(userLocation);
    if (_wedgeMarker._map !== map) _wedgeMarker.addTo(map);
}

function hideCompassWedge() {
    if (_wedgeStaleTimer) {
        clearTimeout(_wedgeStaleTimer);
        _wedgeStaleTimer = null;
    }
    _wedgeHeading = null;
    if (_wedgeMarker && _wedgeMarker._map) _wedgeMarker.remove();
}

// ============================================================
// Screen wake lock (held while Locate is tracking)
// ============================================================
// Coupled to Locate rather than exposed as a settings toggle: a rider
// with the map out and tracking on is exactly who the OS screen
// timeout keeps interrupting, and the coupling needs no new UI.
// Battery exposure stays bounded because the browser force-releases
// the lock whenever the page is hidden (pocketed phone, screen locked
// manually, app switch), so it only ever burns battery while the map
// is actually on screen; turning Locate off ends it.
//
// Failure posture: a refused request (Low Power Mode, battery saver,
// iOS home-screen PWAs before iOS 18.4) silently degrades to the
// normal screen timeout. Nothing is surfaced to the rider: there is
// no action they could take from a toast, and it would imply a
// control that doesn't exist.
let _wakeLock = null;          // active sentinel, null when not held
let _wakeLockWanted = false;   // Locate is on; re-acquire on return to visible
let _wakeLockPending = false;  // request() in flight, don't double-request

async function updateWakeLock(wanted) {
    _wakeLockWanted = wanted;
    if (!("wakeLock" in navigator)) return;
    if (!wanted) {
        if (_wakeLock) {
            _wakeLock.release().catch(() => { /* already released */ });
            _wakeLock = null;
        }
        return;
    }
    // Hidden page: request() would reject. The visibilitychange
    // listener below re-runs this when the page comes back.
    if (_wakeLock || _wakeLockPending || document.hidden) return;
    _wakeLockPending = true;
    try {
        const lock = await navigator.wakeLock.request("screen");
        if (!_wakeLockWanted) {
            // Tracking toggled off while the request was in flight;
            // don't keep a lock nobody wants.
            lock.release().catch(() => {});
            return;
        }
        _wakeLock = lock;
        // The browser releases the lock itself on page hide; observe
        // that so the re-acquire path knows the sentinel is dead.
        lock.addEventListener("release", () => {
            if (_wakeLock === lock) _wakeLock = null;
        });
    } catch {
        // Refused; degrade to the normal screen timeout.
    } finally {
        _wakeLockPending = false;
    }
}

document.addEventListener("visibilitychange", () => {
    if (!document.hidden && _wakeLockWanted) updateWakeLock(true);
});

// ============================================================
// Initialization
// ============================================================
// Module-scope holding pen for a parsed share-link state. Set in
// init() from the share link or the saved view before map
// construction; consumed by the post-trails-load handler to apply the
// highlight (and discarded after).
let _pendingShareHighlight = null;

// True while applyPendingShareHighlight runs. The restored or shared
// camera is already in effect from the map constructor, and it is the
// view the rider chose; a highlight's own fit or fly would override it
// a second or two after boot. The popups and the arrival pulse still
// open, because each also arms a POI_ARRIVAL_FALLBACK_MS timer for a
// fit that never fires moveend.
let _applyingPendingView = false;

// The map's canonical view is fitBounds(CONFIG.bbox) with this padding:
// what a clean URL opens on. There is no control that returns to it:
// rotation and pitch are off and a pinch out stops at the pan wall.
// maxBounds keeps the whole viewport inside panBbox, so the wall is
// also a zoom floor, and on a portrait phone it clamps this fit too
// (the trails land a few px from the side edges instead of 50). That
// is kept on purpose: a slightly clipped home view beats a more
// zoomed-out one.
const HOME_VIEW_PADDING = 50;

// Apply a highlight that was parsed from an incoming share link.
// Called once, after trails + indexes are loaded. The view portion
// (zoom / center) of the share link is already in effect via map
// construction options, and the highlight is applied without its own
// camera move so that view stays in effect. Best-effort: silently
// no-ops if the referenced route, trail, or POI no longer exists in the
// data (so a stale link doesn't render an error).
function applyPendingShareHighlight() {
    const h = _pendingShareHighlight;
    _pendingShareHighlight = null;
    if (!h || !h.kind || !highlightHasKey(h)) return;
    _applyingPendingView = true;
    try {
        if (h.kind === "route") {
            // h.key is the OSM relation ID (or custom-route ID), matching
            // the keys of CONFIG.routes. Verify before calling: only a
            // route-mode relation has lanes of its own to lift, and only
            // a drawn one has lanes at all (highlightRoute does not ask).
            if (isRouteMode(h.key) && visibleRoutes.has(h.key)) {
                highlightRoute(h.key);
            }
        } else if (h.kind === "trail") {
            // h.key is the trail name as-stored on each feature's
            // trail_name property. A trail link restores what the finder
            // shows for it (showTrail): the popup and the lift.
            // Sanity-check that at least one feature carries the name so
            // a stale link opens plain.
            if (trailIndex.some((t) => t.name === h.key)) {
                showTrail(h.key);
            }
        } else if (h.kind === "rating") {
            // h.key is a rating key ("2", "2f", or "" for unrated).
            // Applied only while the key lists it, so a link to a rating
            // this map no longer shows, or does not know (an IMBA link on
            // an ITRS map), opens plain.
            if (keyRatings().includes(h.key)) {
                highlightRating(h.key);
            }
        } else if (h.kind === "poi") {
            // h.key is a Finder row descriptor (poi:/group:/refgroup:/kindgroup:/category:).
            // highlightPoiByRef resolves it against the live POI index and
            // re-creates the single / group / category highlight, or no-ops
            // if nothing matches.
            highlightPoiByRef(h.key);
        } else if (h.kind === "spot") {
            // h.key is a tapped spot (spotKey). It reopens the tap's own
            // popup and section lift at the tapped point. The lane layer
            // arrives after trails load and needs a build at this zoom to
            // answer a query, so a miss here waits for the next build
            // (retryPendingSpot) instead of giving up.
            const spot = parseSpotKey(h.key);
            if (spot && spotOnVisibleTrail(spot) && !openSpot(spot)) _pendingSpot = spot;
        }
    } finally {
        _applyingPendingView = false;
    }
}

// Whether what a pending highlight names is on the map right now, by
// the same tests the apply step and the finder use. Synchronous with
// visibleRoutes after an immediate visibility pass.
function shareTargetShown(h) {
    if (h.kind === "route") return visibleRoutes.has(h.key);
    if (h.kind === "trail") return !!longestVisibleTrailRun(h.key);
    if (h.kind === "rating") return keyRatings().includes(h.key);
    if (h.kind === "poi") return poiRefMembers(h.key).length > 0;
    if (h.kind === "spot") {
        const spot = parseSpotKey(h.key);
        return !!spot && spotOnVisibleTrail(spot);
    }
    return false;
}

// A spot's trail is drawn within openSpot's 30 px reach of its anchor.
// The centerline stands in for the lane, which a season flip has not
// rebuilt yet when this is asked.
function spotOnVisibleTrail({ anchor, name }) {
    const [lon, lat] = anchor;
    const metersPerPx = 40075016.686 * Math.cos(lat * Math.PI / 180)
        / (512 * Math.pow(2, map.getZoom()));
    return minDistanceToFeatures(lon, lat, (p) => isVisibleTrail(p)
        && (p.trail_name || null) === name) <= 30 * metersPerPx;
}

// The season control's button for `season`, or null on a map with no
// season switch (setupFloatingChrome hides its row there).
function seasonButton(season) {
    return document.querySelector(
        `#season-field:not(.hidden) .opt-segmented-btn[data-value="${season}"]`);
}

// Flip an Options control the way a tap does, so its own handler keeps
// the stored setting, the key, places and labels in step, then run the
// visibility pass now rather than after the next paint: the link checks
// below read what it produces.
function pressForShareLink(el) {
    el.click();
    applyVisibilityChange(true);
}

function setSeasonForShareLink(season) {
    if (season !== seasonMode) pressForShareLink(seasonButton(season));
}

// A share link opens in the season it was sent from, before its
// highlight is applied, so a winter route or a place by a groomed loop
// is lit on the receiver's map instead of a dimmed map with nothing on
// it. A link with no season letter is the default season. When the
// target is hidden there but the other season shows it (a link made
// before links carried the season), the receiver gets that season; a
// target neither season shows opens plain, as any stale link does. A
// map with no season switch has no season to honor.
//
// Emergency Access rides the same way: a link sent with the row on
// turns it on, so a spot on an access road ("meet me here") opens with
// the road drawn. A link without the letter leaves the receiver's row
// as it is, except that a target neither season shows and the row
// would (a link made before links carried the letter, or sent with the
// row off) turns it on; if that does not show the target either, the
// row goes back off.
function applyShareSeason(linkSeason, linkEmergency) {
    const h = _pendingShareHighlight;
    const wanted = h && highlightHasKey(h) ? h : null;
    // The sender's row first: the season fallback below asks "is the
    // target shown", and a target on an access road would otherwise
    // send the receiver to the other season to find it.
    if (linkEmergency && emergencyPill("false")) pressForShareLink(emergencyPill("false"));
    if (seasonButton(linkSeason)) {
        setSeasonForShareLink(linkSeason);
        if (wanted && !shareTargetShown(wanted)) {
            setSeasonForShareLink(linkSeason === "winter" ? "summer" : "winter");
            if (!shareTargetShown(wanted)) setSeasonForShareLink(linkSeason);
        }
    }
    const pill = emergencyPill("false");
    if (pill && wanted && !shareTargetShown(wanted)) {
        pressForShareLink(pill);
        if (!shareTargetShown(wanted)) pressForShareLink(emergencyPill("true"));
    }
}

// The Emergency Access row's pill while the row reads `on` ("true" or
// "false"), or null: a map with no emergency routes hides the row.
function emergencyPill(on) {
    return document.querySelector(
        `#toggle-emergency-routes:not(.hidden)[data-on="${on}"] .opt-toggle-pill`);
}

// A restored spot that missed at apply time, held for one retry from
// the next lane build. One retry and not a loop: a spot that misses a
// built layer is stale, and a stale link must not keep reaching for
// the map while the rider moves it. Dropped by anything that opens or
// closes a popup or replaces the view (cancelPendingTrailPopup), so a
// late fallback never lands over a newer choice.
let _pendingSpot = null;  // { anchor: [lon, lat], name } | null

// The share and saved-view key for a tapped spot: "<lat>,<lon>", plus
// "/<name>" for a named trail. Five decimals, like the share center.
// The name goes last and unencoded so a name with slashes survives; the
// share hash percent-encodes the whole key.
function spotKey(anchor, name) {
    const ll = maplibregl.LngLat.convert(anchor);
    const key = `${ll.lat.toFixed(5)},${ll.lng.toFixed(5)}`;
    return name ? `${key}/${name}` : key;
}

// The open popup's spot key when a map tap opened it, or null. A finder
// pick (scope "trail") asked for the whole name and shares by it.
function sharedSpotKey() {
    if (!_trailPopup || !_trailPopupAnchor || _trailPopupScope !== "section") return null;
    const props = (_trailPopupHit && _trailPopupHit.properties) || {};
    return spotKey(_trailPopupAnchor, props.trail_name || "");
}

// Inverse of spotKey: { anchor: [lon, lat], name | null }, or null for
// a key that does not hold a real coordinate. Keys arrive from links
// and storage, so nothing here may throw.
function parseSpotKey(key) {
    if (typeof key !== "string") return null;
    const slash = key.indexOf("/");
    const coords = (slash < 0 ? key : key.slice(0, slash)).split(",");
    if (coords.length !== 2 || !coords[0] || !coords[1]) return null;
    const lat = Number(coords[0]);
    const lon = Number(coords[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)
        || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
        return null;
    }
    const name = slash < 0 ? "" : key.slice(slash + 1);
    return { anchor: [lon, lat], name: name || null };
}

// Opens the tap popup for a spot, the way the tap did, with the
// finder's lane query and 30 px reach (openTrailPopupOnRun): the anchor
// sits on the lane it came from, so the nearest lane is the tapped one
// unless the data changed. A hit on a different trail (or a named lane
// for an unnamed spot) is refused, so a stale link opens plain. True
// when a popup opened.
function openSpot({ anchor, name }) {
    if (!laneLayer) return false;
    const tolerancePx = 30;
    const match = (hit) => (hit && hit.properties
        && (hit.properties.trail_name || null) === name ? hit : null);
    const hit = match(laneLayer.queryLaneAt(anchor, map.getZoom(), tolerancePx))
        || match(laneLayer.queryLane(map.project(anchor), tolerancePx));
    if (!hit) return false;
    openTrailPopup(hit, anchor);
    return true;
}

// The one retry for a held spot, run from the lane build callback. The
// restore flag is set because the named fallback is the finder's
// whole-trail popup (showTrail), whose camera fit must stand down: the
// camera is the shared or saved one. An unnamed spot has no fallback.
// It runs in the boot path's spirit, so a bad spot is swallowed.
function retryPendingSpot() {
    const spot = _pendingSpot;
    _pendingSpot = null;
    _applyingPendingView = true;
    try {
        if (!openSpot(spot) && spot.name
            && trailIndex.some((t) => t.name === spot.name)) {
            showTrail(spot.name);
        }
    } catch (e) {
        // A spot is a nicety; a failure must not break the lane build.
    } finally {
        _applyingPendingView = false;
    }
}

// Whether a highlight descriptor names something. Only a rating key may
// be empty: "" stands for unrated.
function highlightHasKey(h) {
    return !!h.key || (h.kind === "rating" && h.key === "");
}

// What the view has lit, as {kind, key}, or null: the one walk behind
// both the share link (buildShareUrl) and the saved view (saveView), so
// a new highlight kind is added once. Route and rating highlights carry
// their key; a POI highlight (single, name-group, or category) carries
// the Finder ref, re-expanded against live data on the receiving side;
// a tapped popup carries its spot and a finder pick's popup the trail
// name. Popups come last: a popup is a look, gone on the next tap, and
// a selection that is still on the map is the more deliberate thing to
// pass on.
function currentViewHighlight() {
    if (highlight && highlight.kind && highlightHasKey(highlight)) {
        return { kind: highlight.kind, key: highlight.key };
    }
    // Mutually exclusive with `highlight` by the single-highlight
    // invariant.
    if (_poiHighlightRef) return { kind: "poi", key: _poiHighlightRef };
    // A tapped trail's popup, named or not, travels as the tapped spot
    // so the receiver gets the same section and anchor.
    const spot = sharedSpotKey();
    if (spot) return { kind: "spot", key: spot };
    const trail = sharedTrailName();
    if (trail) return { kind: "trail", key: trail };
    return null;
}

// Build the "#share=..." URL for the current map view + active
// highlight. Used by the Share sheet and its Share/Copy link button.
// Format mirrors what consumeShareHash() parses on the receiving
// side. Coordinates rounded to 5 decimals (~1.1 m precision; well under what the user
// can perceive on the map and short enough to keep the URL compact).
function buildShareUrl() {
    const c = map.getCenter();
    const zoom = map.getZoom().toFixed(2).replace(/\.?0+$/, "");
    const lat = c.lat.toFixed(5);
    const lon = c.lng.toFixed(5);
    // Emergency Access on rides as an "e" on the zoom ("14.5e"), so
    // what the sender points at on an access road is drawn for the
    // receiver too. On the zoom and not a segment of its own because of
    // the pages already in riders' caches: their parser reads the zoom
    // with parseFloat, which stops at the letter, and so still opens
    // the view and the highlight. A new segment ahead of the highlight
    // would have been read there as an unknown kind letter, and the
    // highlight dropped, until that page updated.
    const mode = emergencyOn && emergencyPill("true") ? "e" : "";
    let path = `share=${zoom}${mode}/${lat}/${lon}`;
    // The receiver opens in the sender's season (applyShareSeason), so a
    // winter route or a place by a groomed loop is on their map too.
    if (seasonMode === "winter" && seasonButton("winter")) path += "/w";
    const h = currentViewHighlight();
    if (h) {
        // Unrated ("") travels as a word: an empty last segment would
        // be lost to any client that trims a trailing slash, and
        // consumeShareHash would then see too few parts and drop the
        // highlight. The other keys are ratings "0".."5" or freeride
        // "0f".."5f", so the word cannot collide with one.
        // One letter per currentViewHighlight kind, as consumeShareHash
        // parses them.
        const code = { route: "r", rating: "d", poi: "p", spot: "s", trail: "t" }[h.kind];
        const key = h.kind === "rating" && h.key === "" ? "unrated" : encodeURIComponent(h.key);
        path += `/${code}/${key}`;
    }
    const url = new URL(shareBaseUrl());
    url.hash = path;
    return url.toString();
}

// The address a shared link, QR code or location points at. A page
// built for a site carries its canonical address in og:url (the
// website build writes it), so a link shared from a staging copy or a
// local test still opens the published map. Without the tag, the
// page's own address with its query and hash removed: a self-hosted
// map shares itself, a LAN test shares the LAN address.
function shareBaseUrl() {
    const meta = document.querySelector('meta[property="og:url"]');
    const canonical = meta && meta.getAttribute("content");
    if (canonical) {
        try {
            return new URL(canonical, window.location.href).toString();
        } catch (e) { /* malformed tag: fall through to the page */ }
    }
    const url = new URL(window.location.href);
    url.search = "";
    url.hash = "";
    return url.toString();
}

// Draws the share link as a QR code into the Share sheet. Encoded on
// the device from the same string the sheet's Share link button sends,
// so the two never disagree, and the URL is printed under the code so
// the person holding the phone can see what it opens. Medium error correction and
// a four-module quiet zone, black on white, so a screenshot still scans.
//
// The encoder loads on the first open, not at boot: most visits never
// open the sheet. vendor/ is precached, so this works offline once the
// map is saved. If the load fails (offline before the save finished,
// or the file is missing) the code box hides and the sheet keeps the
// URL and its Share / Copy link button; the next open tries again.
// The browser remembers a failed module URL for the page's life, so a
// retry adds a query. The service worker ignores the query, so the
// retry still finds the precached file.
let qrEncoder = null;
let qrEncoderTries = 0;
function loadQrEncoder() {
    if (!qrEncoder) {
        const query = qrEncoderTries ? `?retry=${qrEncoderTries}` : "";
        qrEncoderTries++;
        qrEncoder = import(`./vendor/uqr.mjs${query}`).catch(() => {
            qrEncoder = null;
            return null;
        });
    }
    return qrEncoder;
}

function renderQrSheet() {
    const box = document.getElementById("qr-code");
    const text = document.getElementById("qr-url");
    if (!box || !text) return;
    const url = buildShareUrl();
    text.textContent = url;
    loadQrEncoder().then((uqr) => {
        // A later open may have moved on to another view meanwhile.
        if (text.textContent !== url) return;
        box.classList.toggle("hidden", !uqr);
        if (!uqr) return;
        box.innerHTML = uqr.renderSVG(url, {
            ecc: "M", border: 4, pixelSize: 1, whiteColor: "#fff", blackColor: "#000",
        });
        const svg = box.querySelector("svg");
        if (svg) {
            svg.removeAttribute("width");
            svg.removeAttribute("height");
            svg.setAttribute("shape-rendering", "crispEdges");
        }
    });
}

// Build the human-readable share-sheet title, appears as email
// subject in Mail-style apps and as the share-sheet header in iOS
// /Android UIs. Most messaging apps actually rely on OG tags fetched
// from the URL itself for their preview cards, so this is mostly a
// helpful default for email.
function buildShareTitle() {
    const baseTitle = CONFIG.title || CONFIG.name || "Trail Map";
    if (highlight && highlight.kind === "route" && highlight.key
            && CONFIG.routes && CONFIG.routes[highlight.key]) {
        return `${baseTitle}: ${CONFIG.routes[highlight.key].name}`;
    }
    if (highlight && highlight.kind === "rating") {
        return `${baseTitle}: ${keyName(highlight.key)}`;
    }
    if (_poiHighlightRef && _highlightedPois.length) {
        const n = _highlightedPois.length;
        if (n === 1) return `${baseTitle}: ${_highlightedPois[0].name}`;
        const parsed = _parsePoiRef(_poiHighlightRef);
        const groupName = parsed
            ? (parsed.mode === "category"
                ? poiCategoryName(parsed.category)
                : parsed.name)
            : "";
        if (groupName) return `${baseTitle}: ${groupName} (× ${n})`;
    }
    if (sharedTrailName()) return `${baseTitle}: ${sharedTrailName()}`;
    return baseTitle;
}

// The named trail whose popup is open, or null. It names the trail in
// the share title, and a finder pick's popup shares and saves as /t/ by
// it. A tapped popup, named or not, travels as its spot (sharedSpotKey).
function sharedTrailName() {
    return _trailPopup && tapLiftTrail ? tapLiftTrail : null;
}

// Share/Copy link handler (and the Share row without the QR module).
// Tries Web Share API first (native share sheet on mobile, gives the
// user real choice, Messages / Mail / AirDrop / clipboard / etc.);
// falls back to the clipboard with a toast confirmation when Web Share
// isn't available (most desktop browsers) or fails. A dismissed share
// sheet does nothing.
async function shareCurrentView() {
    const url = buildShareUrl();
    const title = buildShareTitle();
    if (navigator.share) {
        try {
            await navigator.share({ title, url });
            return;
        } catch (e) {
            // AbortError = user dismissed the share sheet without
            // picking a target. That's a deliberate action, not a
            // failure, don't fall through to clipboard (would feel
            // like the app is overruling them).
            if (e && e.name === "AbortError") return;
            // Other errors (e.g. permission denied, NotAllowedError
            // when called outside a user gesture in some browsers):
            // fall through to clipboard so the user still gets a
            // working path.
        }
    }
    fallbackCopyShareUrl(url);
}

function fallbackCopyShareUrl(url) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url)
            .then(() => showToast("Link copied. Paste anywhere to share."))
            .catch(() => showToast("Couldn't copy URL. Try again or use the URL bar."));
    } else {
        // navigator.clipboard exists only in a secure context, so plain
        // http (every LAN test build) lands here: the legacy
        // execCommand copy through a hidden textarea.
        try {
            const ta = document.createElement("textarea");
            ta.value = url;
            ta.setAttribute("readonly", "");
            ta.style.position = "absolute";
            ta.style.left = "-9999px";
            document.body.appendChild(ta);
            ta.select();
            // A refused copy returns false rather than throwing.
            const copied = document.execCommand("copy");
            document.body.removeChild(ta);
            if (!copied) throw new Error("copy refused");
            showToast("Link copied. Paste anywhere to share.");
        } catch (e) {
            showToast("Couldn't copy URL. Try again or use the URL bar.");
        }
    }
}

// Reveal + wire up the Share button. Called from setupFloatingChrome
// during boot.
function setupShareButton(openShareSheet) {
    const btn = document.getElementById("share-btn");
    if (!btn) return;
    btn.classList.remove("hidden");
    btn.addEventListener("click", openShareSheet || shareCurrentView);
    const link = document.getElementById("qr-share-link");
    if (link) {
        link.textContent = navigator.share ? "Share link" : "Copy link";
        link.addEventListener("click", shareCurrentView);
    }
}

// Whether a stored or shared camera can open the map. An out-of-range
// latitude makes MapLibre's LngLat throw inside the Map constructor,
// which fails the whole boot, so such a view counts as unparseable and
// the map opens on its default view instead.
function isViewInRange(lon, lat, zoom) {
    return Number.isFinite(lon) && lon >= -180 && lon <= 180
        && Number.isFinite(lat) && lat >= -90 && lat <= 90
        && Number.isFinite(zoom) && zoom >= 0 && zoom <= 24;
}

// Parse a "#share=zoom[e]/lat/lon[/w][/r/<routeId>|/t/<trailName>|/s/<spotKey>|/d/<rating>|/p/<poiRef>]"
// hash and return {center: [lon, lat], zoom, highlight: {kind, key} | null,
// season: "summer" | "winter", emergency: boolean} or
// null if no share hash is present / parseable. Side effect: strips
// any share hash, parseable or not, from the URL via
// history.replaceState so that
//   (a) the share-link doesn't persist in the address bar,
//   (b) a refresh doesn't re-trigger the share path with stale data,
//   (c) a link that failed to parse is not stuck there either.
//
// Format chosen for: human-readable, URL-encoded for safety,
// distinguishable from MapLibre's "#zoom/lat/lon" hash format.
function consumeShareHash() {
    const raw = (window.location.hash || "").replace(/^#/, "");
    if (!raw.startsWith("share=")) return null;
    // Strip it: the share view is one-shot, not ambient state.
    try {
        const url = new URL(window.location.href);
        url.hash = "";
        window.history.replaceState(null, "", url.toString());
    } catch (e) {
        // Best-effort; some embedded contexts disallow history mutation.
    }
    const body = raw.slice("share=".length);
    const parts = body.split("/");
    if (parts.length < 3) return null;
    const zoom = parseFloat(parts[0]);
    const lat = parseFloat(parts[1]);
    const lon = parseFloat(parts[2]);
    if (!isViewInRange(lon, lat, zoom)) return null;
    // A link sent from the winter season carries "w" right after the
    // camera (buildShareUrl), ahead of any highlight, so it can never
    // be read as a kind letter. No letter is the default season.
    let season = "summer";
    let at = 3;
    if (parts[at] === "w") {
        season = "winter";
        at++;
    }
    // An "e" on the zoom: sent with Emergency Access on (buildShareUrl
    // says why it sits there). parseFloat above already read past it.
    const emergency = /^[\d.]+e$/.test(parts[0]);
    let highlight = null;
    if (parts.length >= at + 2) {
        const kindCode = parts[at];
        const keyEnc = parts.slice(at + 1).join("/"); // tolerate slashes in names
        // A truncated percent-escape (chat apps and SMS clients cut
        // long URLs mid-escape) makes decodeURIComponent throw, and
        // this runs synchronously inside init(): unguarded, one bad
        // share link took down the whole app at boot. The camera
        // coords above already parsed, so keep them and only drop
        // the highlight.
        let key = null;
        try {
            key = decodeURIComponent(keyEnc);
        } catch (e) {
            // Malformed escape - ignore the highlight portion.
        }
        if (key !== null) {
            // Only a route-mode relation has a route highlight (see
            // highlightRoute), so an "r" link to any other id opens
            // plain.
            if (kindCode === "r" && isRouteMode(key)) highlight = { kind: "route", key };
            else if (kindCode === "t") highlight = { kind: "trail", key };
            else if (kindCode === "s" && parseSpotKey(key)) highlight = { kind: "spot", key };
            else if (kindCode === "d") {
                highlight = { kind: "rating", key: key === "unrated" ? "" : key };
            }
            else if (kindCode === "p") highlight = { kind: "poi", key };
        }
    }
    return {
        center: [lon, lat],
        zoom,
        highlight,
        season,
        emergency,
    };
}

// ============================================================
// Saved view: the last camera and highlight, kept across relaunches
// ============================================================
// A phone locked mid-ride often comes back to a cold load: Chrome
// discards a background tab, Android kills the PWA process, or an
// update reload (the silent swap at load, or the toast's Reload
// button) replaces the page. Without help each of those snaps the
// rider back to the default fit and drops their highlight. So the
// current view is persisted ambiently and the next load opens on it.
//
// localStorage, not sessionStorage: sessionStorage does not survive a
// Chrome tab discard or an Android process kill, which is exactly the
// mid-ride case that matters. The key carries the slug prefix like
// every other LS key, so maps on one origin never share a view.
//
// Fresh for six hours measured from the LAST write, so an ongoing ride
// keeps it alive and a next-morning open shows the whole map again.
// A negative age (clock set back) counts as fresh rather than
// discarding a view the rider just left.
//
// Written on moveend and when the page goes hidden. A crash-style
// reload fires no lifecycle event, so moveend is what keeps the stored
// camera current; the hide write is the last reliable moment before a
// freeze or discard, captures a highlight changed without a camera
// move, and refreshes the timestamp for a rider who opened the map and
// never moved it.
//
// A stored center outside CONFIG.panBbox is ignored: a rebuilt map
// whose extent moved should open on its default fit, not on the pan
// wall MapLibre would clamp the old center to. A rejected view is left
// in place; the next move overwrites it. Only the camera and highlight
// are stored here: toggles, season and labels persist under their own
// keys.
const VIEW_KEY = "mtb.savedView";
const VIEW_MAX_AGE_MS = 6 * 60 * 60 * 1000;

// A restored highlight still waiting on its data, or null. A boot-time
// moveend (a canvas resize) or a lock before load must not erase it from
// the saved view.
function pendingViewHighlight() {
    // A restored spot still waiting for its lane build.
    if (_pendingSpot) {
        return { kind: "spot", key: spotKey(_pendingSpot.anchor, _pendingSpot.name) };
    }
    // Trails have not loaded yet.
    if (_pendingShareHighlight) {
        return { kind: _pendingShareHighlight.kind, key: _pendingShareHighlight.key };
    }
    return null;
}

// Best-effort, never throws: before the map exists there is nothing to
// save, and LS.set swallows private-mode and quota failures.
function saveView() {
    if (!map) return;
    try {
        const c = map.getCenter();
        LS.set(VIEW_KEY, {
            center: [c.lng, c.lat],
            zoom: map.getZoom(),
            // The same highlight the Share button sends.
            highlight: currentViewHighlight() || pendingViewHighlight(),
            savedAt: Date.now(),
        });
    } catch (e) {
        // Continuity is a nicety; a failed save must not break a pan
        // or an update reload.
    }
}

// Drop-in replacement for window.location.reload() on the update
// paths, so the reloaded page opens on the view the rider had.
function reloadForUpdate() {
    saveView();
    window.location.reload();
}

// Returns the same {center, zoom, highlight} shape consumeShareHash()
// produces, or null when the saved view is absent, stale, malformed,
// or outside this build's pan extent.
function readSavedView() {
    const s = LS.get(VIEW_KEY, null);
    if (!s || typeof s !== "object") return null;
    if (!Number.isFinite(s.savedAt)
        || Date.now() - s.savedAt > VIEW_MAX_AGE_MS) {
        return null;
    }
    if (!Array.isArray(s.center) || s.center.length !== 2
        || !isViewInRange(s.center[0], s.center[1], s.zoom)) {
        return null;
    }
    const [lon, lat] = s.center;
    const pb = CONFIG.panBbox;
    if (lon < pb[0] || lat < pb[1] || lon > pb[2] || lat > pb[3]) return null;
    const h = s.highlight;
    return {
        center: [lon, lat],
        zoom: s.zoom,
        highlight: (h && typeof h === "object" && h.kind && highlightHasKey(h))
            ? { kind: String(h.kind), key: String(h.key) }
            : null,
    };
}

// Fire-and-forget check that the basemap PMTiles server honors HTTP
// Range requests. Logs a console.error on failure with enough detail
// to diagnose the proxy configuration. See call site for rationale.
async function checkPMTilesRangeSupport() {
    const url = "basemap.pmtiles";
    try {
        const resp = await fetch(url, {
            method: "GET",
            headers: { "Range": "bytes=0-1000" },
            // Bypass the browser's HTTP cache, we want the origin's
            // actual response. (The service worker may still intercept
            // and return 206 from its own cache once it's active; that
            // produces a "false negative" on subsequent visits, which
            // is the correct behavior, once the file is cached
            // locally, broken-Range at the origin no longer matters.)
            cache: "no-store",
        });
        const contentLength = parseInt(
            resp.headers.get("Content-Length") || "0", 10);
        const contentRange = resp.headers.get("Content-Range");
        const looksOk = (
            resp.status === 206 &&
            contentRange &&
            contentLength > 0 &&
            contentLength <= 2000  // we asked for 1001 bytes; small slop for off-by-one
        );
        // Only the headers matter. On the broken server this diagnoses,
        // the body is the whole archive, so stop the download.
        resp.body?.cancel();
        if (!looksOk) {
            console.error(
                "[mtb-map] HTTP Range requests not honored for " + url + ".\n" +
                "First-visit map loads will trigger multiple full-file downloads " +
                "(potentially 10-20× normal traffic; multi-minute load on cellular). " +
                "After the service worker caches the file, this stops mattering, " +
                "but every brand-new visitor pays the cost.\n" +
                "Server returned: status=" + resp.status +
                ", Content-Range=" + contentRange +
                ", Content-Length=" + contentLength +
                " (expected status=206, Content-Range present, Content-Length≤1001).\n" +
                "Fix: configure your reverse proxy to forward the Range header and " +
                "return 206 Partial Content. See docs/troubleshooting.md, " +
                "\"PMTiles won't load offline\"."
            );
        }
    } catch (e) {
        // Network errors have other manifestations; don't double-alert.
    }
}

// The page when no map can be made: a missing lanes plugin, no WebGL2,
// or any later throw out of init() or the boot's style.load handler.
// (A broken CONFIG throws while this file evaluates, before any of
// that; validate_config.py at build time is the gate for it.) Plain
// DOM and the sheet tokens, so it follows the color scheme and depends
// on nothing that might also have failed. A throw late in boot can land
// here after an earlier failure already did, so the card is shown once.
function showMapUnavailable(err) {
    console.error("Map could not start:", err);
    if (window.__hideMapLoading) window.__hideMapLoading();
    if (document.getElementById("map-unavailable")) return;
    const box = document.createElement("div");
    box.id = "map-unavailable";
    box.setAttribute("role", "alert");
    box.style.cssText = "position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);"
        + "max-width:min(28rem,calc(100vw - 32px));padding:20px 22px;border-radius:12px;"
        + "background:var(--sheet-bg);color:var(--sheet-text);font:inherit;line-height:1.45;"
        + "box-shadow:0 4px 24px rgba(0,0,0,0.25);z-index:10";
    const gpu = err && /GPU|WebGL/i.test(`${err.name} ${err.message}`);
    const title = document.createElement("div");
    title.style.cssText = "font-weight:600;margin-bottom:6px";
    title.textContent = "This map cannot start here.";
    const body = document.createElement("div");
    body.style.color = "var(--sheet-text-muted)";
    body.textContent = gpu
        ? "It needs WebGL2, which this browser or device does not provide. "
            + "Try a current version of Safari, Chrome or Firefox, or another device."
        : "Something went wrong while the map was starting. Try reloading the page.";
    box.append(title, body);
    document.body.appendChild(box);
}

async function init() {
    // Publish the shared scrim density to CSS so the overlay backdrops
    // (--overlay-scrim) match the in-map highlight wash (dim-tint) exactly
    // one continuous wash as the rider moves between a highlight and an
    // open menu. Both read from the same SCRIM_OPACITY.
    document.documentElement.style.setProperty(
        "--scrim-opacity", String(SCRIM_OPACITY));

    // Bound concurrent .pmtiles range-request fetches.
    //
    // MapLibre's own maxParallelImageRequests (default 16) only throttles
    // the built-in raster/image loader; pmtiles.Protocol's tile() calls
    // window.fetch directly (so does the contour-DEM shim below, and the
    // terrain hillshade source), entirely bypassing that queue. On a large
    // map, a fast zoom or pan can reveal enough new tiles to fire 100+
    // simultaneous range requests competing for the same connection's
    // bandwidth - profiled 2026-08-15 on mfo at up to 137 concurrent, with
    // individual completions stretching past 35s even though nothing was
    // actually broken. The newly revealed area just renders blank (basemap
    // fill, then hillshade/contours) until its tile's turn finally comes.
    // Installed here, before any PMTiles archive can issue its first
    // fetch, so every .pmtiles reader - basemap, terrain hillshade, and
    // the contour-DEM shim's own archive reads - shares one bounded queue.
    // 16 matches MapLibre's own default for the analogous image-request
    // case; queued entries honor the caller's AbortSignal so a tile that
    // scrolls out of view before its turn never wastes a slot.
    (function installPmtilesFetchLimiter() {
        const MAX_CONCURRENT = 16;
        const realFetch = window.fetch.bind(window);
        let active = 0;
        const queue = [];

        function dequeueNext() {
            if (active >= MAX_CONCURRENT || queue.length === 0) return;
            const job = queue.shift();
            active++;
            job();
        }

        function runFetch(resource, options, settle) {
            realFetch(resource, options)
                .then(settle.resolve, (err) => {
                    // An abort is a tile that scrolled away; anything
                    // else is a link that cannot reach the archive.
                    if (!err || err.name !== "AbortError") noteOfflineGap();
                    settle.reject(err);
                })
                .finally(() => {
                    active--;
                    dequeueNext();
                });
        }

        window.fetch = function (resource, options) {
            const url = typeof resource === "string" ? resource : (resource && resource.url);
            if (!url || !/\.pmtiles(\?|$)/.test(url)) {
                return realFetch(resource, options);
            }
            return new Promise((resolve, reject) => {
                const signal = options && options.signal;
                const job = () => runFetch(resource, options, { resolve, reject });
                if (active < MAX_CONCURRENT) {
                    active++;
                    job();
                    return;
                }
                if (signal && signal.aborted) {
                    reject(new DOMException("The operation was aborted.", "AbortError"));
                    return;
                }
                queue.push(job);
                if (signal) {
                    signal.addEventListener(
                        "abort",
                        () => {
                            const idx = queue.indexOf(job);
                            if (idx !== -1) {
                                queue.splice(idx, 1);
                                reject(new DOMException("The operation was aborted.", "AbortError"));
                            }
                        },
                        { once: true }
                    );
                }
            });
        };
    })();

    // Register PMTiles protocol
    const protocol = new pmtiles.Protocol();
    maplibregl.addProtocol("pmtiles", protocol.tile);

    // Background diagnostic: probe the server for HTTP Range support on
    // the basemap PMTiles. PMTiles relies on Range requests to fetch
    // tiny byte slices (header, directory, individual tiles); a broken
    // proxy that strips the Range header and returns 200 with the full
    // body forces the runtime to download the whole archive (50-200MB)
    // for every range request, blowing up first-visit load time.
    //
    // The service worker hides this on subsequent visits (it caches the
    // full file once and synthesizes 206 responses from local data), so
    // by design this check only catches the bad case on FIRST cold
    // visit, which is exactly when it matters. Silent on success;
    // logs a console.error with diagnostic detail on failure. No toast,
    // no UI noise, this is curator-with-DevTools-open territory.
    checkPMTilesRangeSupport();

    // Build map style (Protomaps flavor follows the active scheme)
    const style = buildStyle();

    // Detect a "#share=..." URL (from the Share button on another
    // session) BEFORE map construction. If present, we use its center
    // /zoom as the initial view and stash any highlight for application
    // after trails load. The share hash is also stripped from the URL
    // here, it's a one-shot view restoration, not ambient state.
    const shareState = consumeShareHash();
    // A share link opened in a tab already showing this map (pasted
    // into the address bar, or a PWA reusing its window) is a
    // same-document navigation: no boot, so nothing applied it, and
    // the hash sat in the URL until some later reload threw the rider
    // back to it. Reloading hands it to the boot path above, which
    // already orders the camera, highlight and lane builds.
    window.addEventListener("hashchange", () => {
        if (window.location.hash.startsWith("#share=")) window.location.reload();
    });
    // Otherwise the saved view from the last session on this map, if
    // fresh: a share link is an explicit request and beats it.
    const viewState = shareState || readSavedView();
    if (viewState && viewState.highlight) {
        _pendingShareHighlight = viewState.highlight;
    }

    // Create map
    //
    // Default: `bounds` uses the tight CONFIG.bbox so the initial
    // view frames the trails snugly. `maxBounds` uses CONFIG.panBbox
    // (built from bbox + pan_padding) so the user has room to pan
    // for context, and the basemap/terrain PMTiles are extracted to
    // match panBbox so real tiles fill the full pannable envelope.
    // maxBounds keeps the whole VIEWPORT inside panBbox (no blank
    // tiles past the extract), which also floors the zoom: where the
    // bounds fit wants a wider view than panBbox allows (a wide map on
    // a portrait phone), MapLibre clamps it. Kept on purpose, see
    // HOME_VIEW_PADDING.
    //
    // Share-link / saved-view override: when a #share= hash was
    // consumed above (or a fresh saved view was read), we use explicit
    // center+zoom instead of bounds so the rider lands on the exact
    // prior view. maxBounds still applies; a share link pointing
    // outside panBbox gets clamped to the wall (readSavedView() already
    // rejects an out-of-extent saved view).
    const mapOptions = {
        container: "map",
        style: style,
        // Dash patterns are cross-faded properties: at every integer-zoom
        // crossing MapLibre renders them at the old and new scale and
        // blends over fadeDuration (default 300ms), so dashed lines
        // (highlight strokes especially) flashed a double-exposure
        // shimmer during any zoom animation, e.g. the fitBounds run by
        // highlightRoute(). line-dasharray-transition does not govern
        // this; the map-level fadeDuration is the only knob. 0 pins the
        // crossfade factor at 1 so exactly one pattern renders, and the
        // dash length re-anchors with a clean snap at integer zooms,
        // matching the snap-not-crossfade convention of the highlight
        // layers. Side effect: symbol labels appear/disappear instantly
        // instead of fading in.
        fadeDuration: 0,
        minZoom: MIN_ZOOM,
        maxZoom: MAX_ZOOM,
        maxBounds: [
            [CONFIG.panBbox[0], CONFIG.panBbox[1]],
            [CONFIG.panBbox[2], CONFIG.panBbox[3]],
        ],
        // Lock orientation: north is always up, no tilt.
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
        attributionControl: false,
        // No MapLibre URL hash (#zoom/lat/lon): it would leak the
        // last-viewed location via the address bar and screen shares.
        // Share links use the one-shot "#share=..." format instead,
        // read on load and then stripped.
    };
    if (viewState) {
        mapOptions.center = viewState.center;
        mapOptions.zoom = viewState.zoom;
    } else {
        mapOptions.bounds = [
            [CONFIG.bbox[0], CONFIG.bbox[1]],
            [CONFIG.bbox[2], CONFIG.bbox[3]],
        ];
        mapOptions.fitBoundsOptions = { padding: HOME_VIEW_PADDING };
    }

    // The routes are drawn by maplibre-gl-lanes and by nothing else. Its
    // script is a deferred classic script ahead of this one, so the
    // global is settled by now; without it the page would be a basemap
    // with no trails, which is worse than saying so.
    if (!window.maplibreLanes) {
        showMapUnavailable(new Error("vendor/maplibre-gl-lanes.js did not load"));
        return;
    }

    // Safari (every iOS browser, and Safari on a Mac) gets one tile
    // worker. MapLibre starts its workers together from one URL, and
    // when WebKit is handed several workers with the same script URL in
    // one task, only the first is controlled by the service worker
    // (measured 2026-Nov-11 on Safari 27, iOS and macOS, 20 of 20
    // rounds). The others' requests skip the service worker for good,
    // so with no network their import of maplibre-gl-shared.mjs fails
    // and they never start. MapLibre still hands the dead workers their
    // share of tiles, which then wait forever with no request and no
    // error, so a saved map opened offline drew with pieces of the
    // basemap and hillshade missing. With signal the server answers and
    // nothing shows. One worker parses tiles one at a time, which is
    // slower on a first view but always whole.
    //
    // WebKit bug 322883 (https://bugs.webkit.org/show_bug.cgi?id=322883,
    // open as of 2026-Nov-12). TODO: remove this block when a Safari
    // with the fix is the oldest one worth serving.
    const ua = navigator.userAgent || "";
    if (/AppleWebKit/.test(ua) && !/Chrome|Chromium|Android/.test(ua)) {
        maplibregl.setWorkerCount(1);
    }

    try {
        map = new maplibregl.Map(mapOptions);
    } catch (e) {
        // MapLibre GL JS 6 needs WebGL2 and throws
        // GPUInitializationError when the browser cannot give it one.
        // Nothing after this point can run without a map, and an
        // uncaught throw here left a page with a logo and nothing else.
        // Say why instead.
        showMapUnavailable(e);
        return;
    }

    map.setMissingStyleImageResolver(registerGroundPattern);
    watchLaneContextLoss();
    initMapScale();

    // Disable two-finger twist rotation on touch devices.
    map.touchZoomRotate.disableRotation();
    map.setBearing(0);
    map.setPitch(0);

    // Stale-canvas-size watchdog. MapLibre's ResizeObserver handler
    // discards its first delivery (the mandatory "initial" notification
    // observe() produces), assuming it matches the size already
    // measured in the Map constructor. On an Android PWA cold launch
    // that assumption can fail: ResizeObserver only delivers during
    // rendering steps, which don't run while the page is hidden behind
    // the splash / app switcher, so when the window snaps from a
    // transient launch size to its real size before first paint, the
    // one callback carrying the correct size IS the discarded initial
    // one. The canvas then stays stuck at the transient size (map
    // squished into part of the screen, container and DOM controls
    // fine) with no recovery path, because no further size change means
    // no further callback. Repair: compare the canvas's CSS size to the
    // container on the first rendered frame (before tiles load, so the
    // squished state barely flashes) and whenever the app returns to
    // the foreground (catches future variants where the viewport
    // changes while rendering is suspended). resize() only on mismatch:
    // it fires synthetic movestart/moveend, which would drop geolocate
    // ACTIVE_LOCK and clear follow-me if run unconditionally on every
    // app switch. Healthy case never false-positives, MapLibre sets the
    // canvas CSS size to exactly the container's integer client
    // dimensions.
    function fixStaleCanvasSize() {
        const canvas = map.getCanvas();
        const container = map.getContainer();
        if (canvas.clientWidth !== container.clientWidth ||
            canvas.clientHeight !== container.clientHeight) {
            map.resize();
        }
    }
    map.once("render", fixStaleCanvasSize);
    document.addEventListener("visibilitychange", () => {
        if (!document.hidden) fixStaleCanvasSize();
    });
    // Saved-view writers; see the block comment above saveView().
    map.on("moveend", saveView);
    document.addEventListener("visibilitychange", () => {
        if (document.hidden) saveView();
    });

    // Controls
    //
    // NavigationControl (zoom +/-) is intentionally not added, pinch,
    // scroll-wheel, and double-tap cover zoom on every platform the
    // app targets, and dropping the button reclaims the top-left
    // corner for a cleaner map. GeolocateControl IS added (hidden via
    // CSS) because we still need its event/state machine; the
    // Locate FAB drives it via geolocate.trigger().
    //
    // ============================================================
    // GeolocateControl + off-screen indicator state machine
    // ============================================================
    // MapLibre's GeolocateControl owns the actual GPS tracking state.
    // We don't replace it, we hide its DOM control via CSS, drive
    // it through .trigger(), and modify its camera behavior.
    //
    // MapLibre states (read from the native button's class list):
    //
    //          ┌──────────┐
    //          │   IDLE   │ ◄────┐
    //          └────┬─────┘      │
    //         click │            │
    //               ▼            │
    //          ┌──────────┐      │ click → IDLE
    //          │ WAITING  │      │
    //          └────┬─────┘      │
    //         first │            │
    //         fix   ▼            │
    //          ┌──────────┐      │
    //          │  ACTIVE  │ ─────┤
    //          └────┬─────┘      │
    //         user  │  ▲         │
    //         pan   │  │ click   │
    //               ▼  │         │
    //          ┌──────────┐      │ click → IDLE
    //          │BACKGROUND│ ─────┘
    //          └──────────┘
    //
    // Stock MapLibre camera behavior at each transition:
    //   IDLE → ACTIVE         fitBounds(accuracy circle, maxZoom 15)
    //   ACTIVE per-fix        fitBounds(accuracy circle, maxZoom 15)
    //   ACTIVE → BACKGROUND   no camera move (user is in control)
    //   BACKGROUND fix update no camera move (dot moves, not the map)
    //   BACKGROUND → ACTIVE   fitBounds(accuracy circle, maxZoom 15)
    //
    // Stock fits the ACCURACY CIRCLE, so every one of those moves can
    // change zoom: capped at 15 (yanks a z16-17 rider out) and
    // unbounded downward when a poor fix inflates the circle. That is
    // nonstandard; Google/Apple Maps and ride recorders never change
    // zoom on a re-center. Our modifications (vs stock), through an
    // _updateCamera override with center-only moves:
    //   - Every locate move eases to the fix AT THE CURRENT ZOOM.
    //   - The single exception: the activation move (tracking just
    //     turned on) centers on the rider, raises an overview to
    //     LOCATE_ACTIVATION_ZOOM (floor semantics, never zooms out,
    //     _locateActivationZoomPending) and starts follow-me.
    //   - Manual pan exits follow-me (active → background-effective)
    //
    // We deliberately do NOT use `trackuserlocationstart` to arm
    // flags, MapLibre fires it for IDLE → WAITING but NOT for
    // BACKGROUND → ACTIVE re-engagement (that one fires
    // userlocationfocus instead). Driving flag setup off click
    // handlers (synchronous, sees the pre-click state) is reliable
    // across MapLibre versions and across all the ways the user
    // can engage tracking.
    //
    // Flags driving the modifications:
    //
    //   _followUserOnGeolocate
    //     Allow per-fix ease updates through the movestart filter
    //     so the map auto-follows the user. Set true on any →
    //     active click. Cleared by user manual pan.
    //
    //   _locateActivationZoomPending
    //     One-shot floor-zoom marker for the activation move. Set
    //     on idle→active click; consumed by the _updateCamera
    //     override; cleared on any tracking-end so a stale flag
    //     can't floor a later re-engage.
    //
    //   userLocation
    //     Cached [lng, lat] from the latest geolocate event.
    //     Cleared by mirrorLocateState when state goes idle /
    //     disabled, hiding the indicator without depending on
    //     which event MapLibre fires for that transition.
    // ============================================================
    const geolocate = new maplibregl.GeolocateControl({
        positionOptions: {
            enableHighAccuracy: true,
            // Without an explicit timeout, watchPosition hangs forever
            // when the OS / browser can't acquire a fix, most often
            // seen on desktop macOS browsers when Location Services
            // is off, the browser-level permission is revoked, or
            // CoreLocation can't reach Apple's Wi-Fi positioning
            // service. The spinner just spins; the user has no
            // signal anything is wrong. 15 s is generous for normal
            // Wi-Fi positioning and short enough to feel responsive
            // when something's broken.
            timeout: 15000,
        },
        trackUserLocation: true,
    });
    // MapLibre 6.10's GeolocateControl keeps a module-level count of
    // its watches that trigger() decrements on the way off but its
    // PERMISSION_DENIED path does not. After one denial every later
    // start believes a second control shares the watch: it asks
    // watchPosition for {maximumAge: 600000, timeout: 0} (no high
    // accuracy, fixes up to ten minutes old) and drops every TIMEOUT.
    // Two local guards, re-verify both on vendor upgrades as for
    // _updateCamera: the control's own positionOptions go to every
    // watch, and a denial first turns the control off through
    // trigger(), the path that decrements the count, before its own
    // denial handling runs. From BACKGROUND, trigger() would re-center
    // instead, so the state is moved to its error twin first (the
    // control's own off states; see dropLocateLock for _watchState).
    //
    // The same wrapper drops a fix older than the newest one this watch
    // has shown: a cached position the OS replays on resume would put
    // the dot back where the rider was and count as a fresh fix.
    const geo = navigator.geolocation;
    if (geo && typeof geo.watchPosition === "function") {
        const watchPosition = geo.watchPosition.bind(geo);
        geo.watchPosition = (onFix, onError) => {
            let newest = -Infinity;
            return watchPosition((pos) => {
                if (pos && pos.timestamp < newest) return;
                newest = pos ? pos.timestamp : newest;
                onFix(pos);
            }, (err) => {
                if (err && err.code === 1 && geolocate._watchState !== "OFF") {
                    if (geolocate._watchState === "BACKGROUND") {
                        geolocate._watchState = "BACKGROUND_ERROR";
                    }
                    geolocate.trigger();
                }
                onError(err);
            }, geolocate.options.positionOptions);
        };
    }
    map.addControl(geolocate, "top-left");
    geolocateControl = geolocate;  // expose to updateLocationIndicator
    attachOffScreenIndicatorHandler();

    // Camera-writer override (see the state-machine docblock above).
    // _updateCamera is an instance-assigned arrow function in MapLibre
    // 6.10, so plain assignment replaces it; re-verify that shape on
    // vendor upgrades. The assignment succeeds silently EITHER way, so
    // a breaking vendor change would show up only as the stock
    // zoom-yank returning.
    //
    // The eventData ({geolocateSource: true}) must ride along
    // exactly like stock: the movestart filter below distinguishes
    // locate moves from user moves by it.
    geolocate._updateCamera = (position) => {
        const center = [position.coords.longitude, position.coords.latitude];
        let zoom = map.getZoom();
        if (_locateActivationZoomPending) {
            _locateActivationZoomPending = false;
            zoom = Math.max(zoom, LOCATE_ACTIVATION_ZOOM);
        } else if (_followUserOnGeolocate && !map.isMoving()) {
            // An ease to the center the map already has still animates
            // and repaints for its full duration, so a rider standing
            // still in follow mode kept the map rendering every frame.
            // Measured against the current center, not the last fix, so
            // skipped fixes cannot add up to drift. Follow mode only:
            // there the movestart filter passes the ease with no side
            // effect, so skipping it loses nothing.
            const here = map.project(map.getCenter());
            const fix = map.project(center);
            if (Math.hypot(fix.x - here.x, fix.y - here.y) < 1) return;
        }
        map.easeTo({ center, zoom }, { geolocateSource: true });
    };

    // movestart filter for geolocate-sourced camera moves. Two branches:
    //
    //  1. Move is user-initiated (no geolocateSource): they want to look
    //     around, exit follow-me mode. Don't cancel, the user IS the
    //     camera now.
    //  2. Move is a geolocate-source ease (per-fix follow-me update):
    //     allow if the user is in follow mode (set in the
    //     Locate-button click handler, cleared by branch 1);
    //     otherwise cancel. Defer the cancel to a microtask, which
    //     drains after easeTo finishes setup but before any rAF
    //     fires, so the animation dies before a frame draws.
    // Any user move ends follow (the flag above), but the control drops
    // ACTIVE_LOCK to BACKGROUND by itself only for a pan from
    // ACTIVE_LOCK: its _onMoveStart skips a zoom gesture, and a move
    // made while it waits for a fix or sits in an error state. Left
    // there, the button reads "following" while every fix ease is
    // cancelled, and the rider's tap to re-center turns Locate off. So
    // the control is put in BACKGROUND whenever it holds the lock and
    // follow is off: on the move itself, and on each fix for a lock it
    // took after the move. _watchState and the two classes are what its
    // own _onMoveStart sets; re-verify on vendor upgrades, as for
    // _updateCamera.
    function dropLocateLock() {
        if (_followUserOnGeolocate || geolocate._watchState !== "ACTIVE_LOCK") return;
        geolocate._watchState = "BACKGROUND";
        _locateActivationZoomPending = false;
        const btn = document.querySelector(".maplibregl-ctrl-geolocate");
        if (!btn) return;
        btn.classList.add("maplibregl-ctrl-geolocate-background");
        btn.classList.remove("maplibregl-ctrl-geolocate-active");
    }

    map.on("movestart", (e) => {
        if (!e.geolocateSource) {
            // A rotation or window resize is not a user move: the
            // control keeps ACTIVE_LOCK for one (it skips moves carrying
            // ResizeObserverEntry data), so clearing follow here left
            // the button active while every fix was cancelled.
            if (e[0] instanceof ResizeObserverEntry) return;
            _followUserOnGeolocate = false;
            dropLocateLock();
            // Only a real touch cancels a pending resume. A code move in
            // the gap (a finder pick on desktop after a GPU reset) has no
            // originalEvent, so the restore still eases back to the rider;
            // the restore's own resize has neither marker either.
            if (e.originalEvent) _followLostWithContext = false;
            return;
        }
        if (_followUserOnGeolocate) {
            return;  // allow follow-me ease through
        }
        queueMicrotask(() => map.stop());
    });

    // A watch can go quiet with no error at all: a pocketed phone, a
    // dead spot, a page the OS suspended. With nothing to say so, the
    // dot and the chip kept claiming a position minutes old. So a fix
    // that is this old is treated as lost, exactly as a geolocation
    // error is (gray dot, chip to unknown), until the next fix clears
    // it the way the control does after an error.
    //
    // The timer runs only after a fix that was moving. A phone standing
    // still may send no further fix at all, and its last one is still
    // where the rider is: graying the dot at every rest stop would say
    // the GPS failed when it had not. Silence after a moving fix is the
    // case that matters, since the rider has gone on and the dot has
    // not. A return from a hidden page is checked either way: the phone
    // may have traveled in a pocket.
    const LOCATE_STALE_MS = 30000;
    const LOCATE_MOVING_MPS = 1;
    let lastFixAt = 0;
    let lastFixMoving = false;
    let staleTimer = null;
    function markFixStale() {
        staleTimer = null;
        map.getContainer().querySelector(".maplibregl-user-location-dot")
            ?.classList.add("maplibregl-user-location-dot-stale");
        trailChipLostFix();
    }
    function armFixStale(ms) {
        clearTimeout(staleTimer);
        staleTimer = setTimeout(markFixStale, ms);
    }
    function stopFixStale() {
        clearTimeout(staleTimer);
        staleTimer = null;
        lastFixAt = 0;
    }
    // A suspended page runs no timers, so the age is checked against
    // the clock on the way back.
    document.addEventListener("visibilitychange", () => {
        if (document.hidden || !lastFixAt || !userLocation) return;
        const age = Date.now() - lastFixAt;
        if (age >= LOCATE_STALE_MS) markFixStale();
        else if (lastFixMoving) armFixStale(LOCATE_STALE_MS - age);
    });

    geolocate.on("geolocate", (e) => {
        dropLocateLock();
        lastFixAt = Date.now();
        lastFixMoving = Number.isFinite(e.coords.speed) && e.coords.speed > LOCATE_MOVING_MPS;
        if (lastFixMoving) {
            armFixStale(LOCATE_STALE_MS);
        } else {
            clearTimeout(staleTimer);
            staleTimer = null;
        }
        userLocation = [e.coords.longitude, e.coords.latitude];
        updateLocationIndicator();
        userAccuracy = e.coords.accuracy;
        if (currentTrailOn) updateTrailChip(userLocation[0], userLocation[1], userAccuracy);
        // Keep the compass wedge glued to the dot. The course read
        // below uses two fields THIS fix already carries (the OS
        // computes heading/speed per fix; no history is kept or
        // compared here): heading is only meaningful when the
        // device is actually moving (NaN/garbage when stationary;
        // ~1 m/s ≈ slow walk), hence the speed gate.
        if (_wedgeMarker && _wedgeMarker._map) {
            _wedgeMarker.setLngLat(userLocation);
        }
        if (typeof e.coords.heading === "number"
                && !Number.isNaN(e.coords.heading)
                && typeof e.coords.speed === "number"
                && e.coords.speed > 1) {
            applyWedgeHeading(e.coords.heading, true);
        }
    });

    // No trackuserlocationstart handler: flag setup lives in the
    // Locate-button click handler (see the docblock above).

    geolocate.on("trackuserlocationend", () => {
        _locateActivationZoomPending = false;
        _followUserOnGeolocate = false;
        // NOTE: don't clear userLocation here. Despite the event name
        // sounding terminal, MapLibre fires trackuserlocationend
        // on ACTIVE_LOCK → BACKGROUND too (i.e. when the user just
        // panned away during tracking, they're STILL being tracked,
        // just not auto-followed). Clearing userLocation here made
        // the indicator vanish forever after the first manual pan.
        // userLocation is cleared in mirrorLocateState() instead,
        // which reads the actual button state class and only acts on
        // the true off / disabled transitions.
    });

    geolocate.on("outofmaxbounds", () => {
        userLocation = null;
        updateLocationIndicator();
        resetTrailChip();
        geolocate.trigger();
        showToast(`You are outside the ${CONFIG.name} area`);
    });

    // Surface geolocation failures so they don't silently leave the
    // Locate button in a broken-looking state. MapLibre's button
    // already changes to its error class (which we mirror), but a
    // toast tells the user what to do about it.
    geolocate.on("error", (e) => {
        const code = e && e.code;
        if (code === 1) {
            // PERMISSION_DENIED
            showToast("Location permission denied. Allow location access in your browser's site settings, then tap Locate again.");
        } else if (!userLocation) {
            // TIMEOUT, POSITION_UNAVAILABLE or unknown, before any fix:
            // the advice applies. Once tracking has a position the same
            // error is a dropout (a dead spot, a sensor hiccup) that
            // the watch recovers from by itself, and "check your
            // settings" would be wrong advice mid-ride; the button's
            // error state carries it. userLocation is cleared when
            // Locate truly turns off (mirrorLocateState). The copy does
            // not say "tap Locate": the watch is still running, and a
            // tap in the error state turns it off.
            showToast(code === 3
                ? "Couldn't get your location yet. Check that location services are on for this browser."
                : "Couldn't determine your location yet. Check your device's location settings.");
        }
        // The chip names a trail only from a good fix, and the fix it
        // holds is now stale.
        trailChipLostFix();
    });

    // Wire the Locate FAB to the GeolocateControl and mirror its FULL
    // state machine (idle / waiting / active / background /
    // active-error / background-error / disabled) so the floating
    // button renders identically to MapLibre's native control,
    // same hex colors, same iconography, same spinner during
    // acquisition. The native control is hidden via CSS but remains in
    // the DOM because its classList is the canonical state source;
    // MapLibre's public events don't cover all transitions (notably
    // background vs active, and disabled). A MutationObserver on the
    // hidden button copies state changes onto #toggle-locate via
    // locate-state-* classes (see style.css).
    const locateBtn = document.getElementById("toggle-locate");
    const nativeLocateBtn = document.querySelector(".maplibregl-ctrl-geolocate");
    const LOCATE_STATE_NAMES = [
        "idle", "waiting", "active", "background",
        "active-error", "background-error", "disabled",
    ];
    function mirrorLocateState() {
        if (!locateBtn || !nativeLocateBtn) return;
        const cls = nativeLocateBtn.classList;
        let state = "idle";
        if (nativeLocateBtn.disabled) {
            state = "disabled";
        } else if (cls.contains("maplibregl-ctrl-geolocate-background-error")) {
            state = "background-error";
        } else if (cls.contains("maplibregl-ctrl-geolocate-active-error")) {
            state = "active-error";
        } else if (cls.contains("maplibregl-ctrl-geolocate-background")) {
            state = "background";
        } else if (cls.contains("maplibregl-ctrl-geolocate-active")) {
            state = "active";
        }
        // Waiting can stack with other states during transitions; let
        // the spinner win visually because it's the most user-relevant
        // cue at that moment ("hang on, acquiring").
        if (!nativeLocateBtn.disabled && cls.contains("maplibregl-ctrl-geolocate-waiting")) {
            state = "waiting";
        }
        LOCATE_STATE_NAMES.forEach((s) => {
            locateBtn.classList.remove("locate-state-" + s);
        });
        locateBtn.classList.add("locate-state-" + state);
        // aria-pressed mirrors "is tracking" (any state other than
        // idle/waiting/disabled). The base aria-pressed=false off-state
        // styling is overridden in CSS for #toggle-locate so idle
        // doesn't render the slash, our state classes control
        // appearance.
        const tracking = state === "active" ||
            state === "background" ||
            state === "active-error" ||
            state === "background-error";
        locateBtn.setAttribute("aria-pressed", tracking ? "true" : "false");
        // Wake lock tracks the same boundary as the sensor stream:
        // wanted in every state except truly-off. Unlike `tracking`
        // above, "waiting" counts as on, so the request fires straight
        // from the Locate tap (inside the user-gesture window) and
        // there's no release/re-acquire churn when waiting stacks
        // with active during transitions.
        updateWakeLock(state !== "idle" && state !== "disabled");
        // When tracking is truly off (idle = user toggled Locate
        // off; disabled = no permission / no GPS), clear the cached
        // fix so the off-screen indicator hides itself. Doing this
        // here (rather than in the geolocate event handlers) catches
        // every off-transition without conflating it with the
        // active → background transition that just means "user
        // panned but is still being tracked".
        if (state === "idle" || state === "disabled") {
            userLocation = null;
            stopFixStale();
            _locateActivationZoomPending = false;
            _followLostWithContext = false;
            updateLocationIndicator();
            resetTrailChip();
            // Tracking is off: retire the compass wedge and stop the
            // sensor stream (battery; also prevents a ghost wedge if
            // tracking restarts before any fresh fix arrives).
            hideCompassWedge();
            stopOrientationListener();
        }
    }
    if (locateBtn) {
        locateBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            // Read the current state BEFORE trigger() runs and set
            // the flags it'll need. trigger() may fire camera moves
            // and dispatch events synchronously, so the flags must
            // already be in place. See the state-machine docblock
            // above for the full rationale.
            const cls = nativeLocateBtn ? nativeLocateBtn.classList : null;
            const inBackground = cls && cls.contains(
                "maplibregl-ctrl-geolocate-background");
            const inTrackingState = cls && (
                cls.contains("maplibregl-ctrl-geolocate-active") ||
                cls.contains("maplibregl-ctrl-geolocate-waiting") ||
                cls.contains("maplibregl-ctrl-geolocate-active-error") ||
                cls.contains("maplibregl-ctrl-geolocate-background-error"));
            if (inBackground) {
                // BACKGROUND → ACTIVE re-engagement: ease back to the
                // rider AT THEIR CURRENT ZOOM (the _updateCamera
                // override keeps zoom; no floor here, they chose this
                // zoom while panning around) and resume follow-me.
                _locateActivationZoomPending = false;
                _followUserOnGeolocate = true;
                // Tracking-on tap = the user gesture iOS requires for
                // the compass permission (see requestCompassOnGesture;
                // no-ops everywhere it can't or shouldn't ask).
                requestCompassOnGesture();
            } else if (!inTrackingState) {
                // MapLibre treats PERMISSION_DENIED as terminal: its
                // error handler sets the native button's disabled
                // attribute and nothing ever clears it, not even a
                // later successful grant (Android lets users dismiss
                // the prompt, which reports code 1 while permission
                // stays "prompt", so retries can succeed). trigger()
                // ignores the attribute, so tracking would work but
                // mirrorLocateState would keep showing the slash.
                // Clear it here so this retry's real outcome drives
                // the visuals; a genuine denial re-disables it
                // immediately via the error handler.
                if (nativeLocateBtn && nativeLocateBtn.disabled) {
                    nativeLocateBtn.disabled = false;
                }
                // IDLE / DISABLED → ACTIVE (initial enable): center
                // on the rider, lift an overview to the activation
                // floor zoom, and start follow-me. Fixes outside
                // maxBounds never reach the camera path, MapLibre
                // fires outofmaxbounds instead, handled above.
                _locateActivationZoomPending = true;
                _followUserOnGeolocate = true;
                // See the matching call in the BACKGROUND branch.
                requestCompassOnGesture();
            }
            // else: ACTIVE / WAITING / *_ERROR → trigger() goes to
            //   IDLE. mirrorLocateState handles userLocation cleanup
            //   and the indicator hides itself; no flag setup needed.
            //
            // trigger() returns false only during initial permission
            // query; in that case clicking again once permission
            // resolves will work. No explicit retry needed.
            geolocate.trigger();
            // Drop focus so a later keypress (e.g. Escape clearing a
            // highlight) can't promote the button to :focus-visible
            // in Chrome, which focuses buttons on mouse click. Same
            // rationale as the blur in setOverlayOpen(); this FAB
            // never goes through that path because it has no overlay.
            locateBtn.blur();
        });
        if (nativeLocateBtn) {
            const obs = new MutationObserver(mirrorLocateState);
            obs.observe(nativeLocateBtn, {
                attributes: true,
                attributeFilter: ["class", "disabled"],
            });
            mirrorLocateState();
        } else {
            // Fallback if native control didn't mount (should not
            // happen in practice, map.addControl above adds it).
            locateBtn.classList.add("locate-state-idle");
        }
    }

    // NOTE: no auto-locate on load. Even with permission already
    // granted, automatically calling geolocate.trigger() would put
    // the GPS into high-accuracy continuous mode (we set
    // enableHighAccuracy: true above), which is a meaningful battery
    // drain on a multi-hour ride. Tracking is strictly user-initiated
    // they tap the Locate button when they want it.

    // Refresh the off-screen indicator on every visible-area change.
    // `move` covers pan + zoom + pitch + rotate in MapLibre, but we
    // also wire `zoom` + `resize` defensively, pinch-zoom centered
    // on the screen has been observed to not always fire `move`
    // (depending on MapLibre version + touch-event ordering), and
    // resize doesn't fire `move` at all. Without these, the user can
    // zoom in until their dot leaves the viewport but the indicator
    // doesn't appear until the next pan. All three feed the same rAF
    // debounce so multiple events per frame collapse to one update.
    let rafPending = false;
    const scheduleIndicatorUpdate = () => {
        if (rafPending) return;
        rafPending = true;
        requestAnimationFrame(() => {
            rafPending = false;
            updateLocationIndicator();
        });
    };
    map.on("move", scheduleIndicatorUpdate);
    map.on("zoom", scheduleIndicatorUpdate);
    // Resize also drops the indicator's cached layout insets
    // (safe-area bottom + FAB-stack reserve): rotation and viewport
    // changes move both, and resize is the only event where they can
    // change. Registered before the shared rAF handler, though order
    // isn't load-bearing - the recompute happens lazily inside the
    // deferred update either way.
    map.on("resize", () => { _osiInsets = null; });
    map.on("resize", scheduleIndicatorUpdate);

    // Attribution: compact (i) form, but EXPANDED at page load so the
    // first impression of the map shows OSM / Protomaps / Mapterhorn
    // credits prominently. Auto-collapses on the rider's first
    // user-driven map gesture (mouse-down for pan, wheel for zoom,
    // touch for pan/pinch), at that point they've already seen the
    // attribution and want their screen real estate back. The (i)
    // icon stays visible after collapse; one tap re-expands.
    //
    // Why user-input listeners (mousedown/touchstart/wheel) instead
    // of MapLibre's `movestart` event: programmatic camera changes
    // at load time (a share-link flyTo, fitBounds on a deep-linked
    // highlight, etc.) also fire `movestart` and would dismiss the
    // attribution before the rider has even seen it. Raw input
    // events only fire on actual user gestures.
    const attrControl = new maplibregl.AttributionControl({ compact: true });
    map.addControl(attrControl, "bottom-left");
    attrControl._container.classList.add("maplibregl-compact-show");
    // MapLibre titles the (i) button "Toggle attribution", which shows
    // as a browser tooltip on hover; nothing else on the map has one.
    // It sets the title once, in onAdd, and the aria-label it sets
    // alongside stays for screen readers.
    attrControl._container.querySelector(".maplibregl-ctrl-attrib-button")?.removeAttribute("title");

    const collapseAttribution = () => {
        attrControl._container.classList.remove("maplibregl-compact-show");
        const canvasContainer = map.getCanvasContainer();
        canvasContainer.removeEventListener("mousedown", collapseAttribution);
        canvasContainer.removeEventListener("touchstart", collapseAttribution);
        canvasContainer.removeEventListener("wheel", collapseAttribution);
    };
    const canvasContainer = map.getCanvasContainer();
    canvasContainer.addEventListener("mousedown", collapseAttribution, { passive: true });
    canvasContainer.addEventListener("touchstart", collapseAttribution, { passive: true });
    canvasContainer.addEventListener("wheel", collapseAttribution, { passive: true });

    // Load data and add layers once map is ready.
    map.once("style.load", async () => {
        // A throw anywhere here would otherwise leave a basemap with no
        // controls and the loading bar up, so it gets the same card as
        // init(). loadTrails toasts its own failure first, then
        // rethrows into this too.
        try {
            await loadTrails();
            await loadPOIs();
            if (CONFIG.hasEventShapes) await loadEventShapes();
            buildRouteIndex();
            buildTrailIndex();
            buildPoiIndex();
            setupFloatingChrome();
            // Routes panel docked-state wiring + boot form. After
            // setupFloatingChrome: its initial applyVisibilityChange()
            // populated visibleRoutes (which decides the panel's default
            // docked state) and already ran the first
            // rebuildRoutePanel() row build. Before setupFabLabels: the
            // panel's discovery label only mounts when the panel booted
            // collapsed, so the collapsed class must be settled first.
            initRoutePanel();
            setupInteractions();
            // The map is usable from here. What follows is finish: a
            // throw in it is logged, not fatal, so a cosmetic step or a
            // stale share link cannot replace a working map with the
            // unavailable card.
            const finish = (what, fn) => {
                try {
                    fn();
                } catch (e) {
                    console.error(`boot: ${what} failed`, e);
                }
            };
            // First-visit-per-map FAB-label discoverability cue. Mounts
            // labels under each FAB, dismisses on tap or 15 s timeout.
            // Self-suppresses on subsequent visits via LS flag. Must
            // run after setupFloatingChrome so the FABs' main click
            // handlers are wired (our dismiss listener piggybacks).
            finish("FAB labels", setupFabLabels);
            finish("scroll fades", setupScrollFades);
            finish("basemap label order", promoteBasemapLabels);
            finish("basemap POI suppression", suppressBasemapPois);
            finish("basemap arrow suppression", suppressBasemapOnewayArrows);
            finish("basemap drawn-path filter", applyBasemapDrawnPathFilter);
            // Apply share-link highlight, if any. Done here (after both
            // trails and route/trail indexes are built) so we can resolve
            // route IDs / trail names against real data. Best-effort,
            // silently skip if the referenced route or trail no longer
            // exists (e.g. the map has been rebuilt since the link was
            // shared and the relation changed).
            finish("share link", () => {
                if (shareState) applyShareSeason(shareState.season, shareState.emergency);
                if (_pendingShareHighlight) applyPendingShareHighlight();
                // A shared view opens without a camera move, so no
                // moveend stores it, and a reload that fires no hide
                // event first (see the saved-view notes above saveView)
                // would drop the rider at the default fit, without the
                // highlight they were sent. Store it once now. A /t/
                // link's popup waits for the camera (showTrail), which
                // stores again once it opens.
                if (shareState) saveView();
            });

            // Hide the initial-load progress bar once the opening viewport is
            // painted. When this map has terrain we can't use the first global
            // map 'idle', the terrain raster-dem pmtiles source loads its
            // header asynchronously, and an 'idle' can fire after basemap +
            // trails settle but before the hillshade tiles paint, hiding the
            // bar too early (most visible on a hard reload). Instead we wait on
            // _terrainTilesLoaded (armed in addTerrainLayers), which resolves
            // at an idle, once terrain has SETTLED for the view: tiles
            // loaded, or none needed (config gate / out of coverage). It
            // resolves AT an idle, so we hide directly here; registering a
            // fresh once('idle') could wait for a busy→idle transition that
            // never comes. __hideMapLoading is idempotent; the 30s inline
            // safety net covers a stalled terrain header (rare - the
            // archive existed at build time, or its HEAD probe passed).
            const _hideBar = () => {
                if (window.__hideMapLoading) window.__hideMapLoading();
                _signalMapSettled();
            };
            if (CONFIG.showTerrain && map.getSource("terrain") && _terrainTilesLoaded) {
                _terrainTilesLoaded.then(_hideBar);
            } else {
                map.once("idle", _hideBar);
            }
        } catch (e) {
            showMapUnavailable(e);
        }
    });

    // The page title is NOT set here. copy_templates substitutes
    // CONFIG.title into the <title> element at build time, and a
    // deploying site may post-process a brand tail onto it (the
    // trailmaps.app orchestrator appends " | trailmaps.app" in
    // inject-og-meta.py). A runtime `document.title = CONFIG.title`
    // would silently clobber that the moment the app boots, so the
    // element's build-time value must stay the only writer.

    // About This Map modal
    initAbout();

    // Welcome / Help modal. Auto-opens on the first visit only
    // (localStorage flag, per-map via the LS key prefix so a user
    // who's seen one map's welcome still sees another map's), and
    // stays reachable afterwards through the Options overlay's
    // "How to use this map" row.
    initWelcomeModal();
}

// ============================================================
// Welcome / Help modal
// ============================================================
//
// Bridges the gap between landing on the map and understanding the
// FAB stack / routes-vs-trails distinction / where the About button
// lives. Auto-opens ONCE per map per browser; dismissal stored in
// localStorage under `mtb.welcomed`. The LS helper already
// per-map-prefixes every key with `<slug>.`, so this becomes
// `<slug>.mtb.welcomed` on disk, no need to put the slug in the
// key body. Subsequent visits skip the auto-open (no flicker), but
// the same modal reopens on demand from the Options overlay's
// "How to use this map" row - the controls guide must not be a
// one-shot.
//
// The body copy is built from CONFIG so it reflects the actual
// features available on the current map (routes vs trails sections,
// share button, install affordance) rather than describing things
// that aren't there.
const WELCOMED_FLAG_KEY = "mtb.welcomed";

// ============================================================
// Dialog focus management (Options / Welcome / About / Search / GPX)
// ============================================================
// The aria-modal="true" dialogs tell assistive tech the
// background is inert, but aria-modal moves no focus by itself:
// keyboard focus stayed behind on the trigger, so a screen-reader
// user who opened About could Tab onto FABs they can't perceive. On
// open, focus moves to the dialog's panel (tabindex="-1" in
// index.html, so the labelled dialog itself is announced rather than
// whichever control happens to come first); while open, Tab wraps
// within the dialog; on a KEYBOARD-initiated close, focus returns to
// where it was. Pointer-initiated closes deliberately restore
// nothing: the FAB triggers are blurred on close by design (see
// setOverlayOpen's blur comment - Chrome's click-focus plus a later
// Escape drew an unwanted focus ring), and a tap needs no tab
// position. The return target is remembered per-dialog because
// Welcome can stack over Options and must unwind to it, not past it.
let _lastInputWasKeyboard = false;
document.addEventListener("keydown", () => { _lastInputWasKeyboard = true; }, true);
document.addEventListener("pointerdown", () => { _lastInputWasKeyboard = false; }, true);

const _DIALOG_FOCUSABLE = [
    "a[href]",
    "button:not([disabled])",
    "input:not([disabled])",
    "select:not([disabled])",
    "textarea:not([disabled])",
    '[tabindex]:not([tabindex="-1"])',
].join(", ");

function _dialogFocusables(dialog) {
    // getClientRects filters hidden controls (display:none rows in
    // collapsed accordion sections, feature-gated buttons). The
    // tabIndex check drops controls taken out of the Tab order (the
    // search results, reached by arrow keys): the selector matches
    // every enabled button, and a trap wrapping on an untabbable
    // "last" item never fires, so Tab would walk out of the dialog.
    return Array.from(dialog.querySelectorAll(_DIALOG_FOCUSABLE)).filter(
        (el) => el.tabIndex >= 0 && el.getClientRects().length > 0
    );
}

function dialogFocusIn(dialog, panelSelector) {
    if (!dialog) return;
    dialog._returnFocus =
        document.activeElement instanceof HTMLElement &&
        document.activeElement !== document.body
            ? document.activeElement
            : null;
    if (!dialog._trapWired) {
        dialog._trapWired = true;
        dialog.addEventListener("keydown", (e) => {
            if (e.key !== "Tab") return;
            const items = _dialogFocusables(dialog);
            if (!items.length) return;
            const first = items[0];
            const last = items[items.length - 1];
            const active = document.activeElement;
            // The !contains branches catch focus that escaped (or
            // started on the tabindex="-1" panel) and pull it back
            // to the wrap point instead of letting Tab walk the
            // aria-hidden background.
            if (e.shiftKey && (active === first || !dialog.contains(active))) {
                last.focus();
                e.preventDefault();
            } else if (!e.shiftKey && (active === last || !dialog.contains(active))) {
                first.focus();
                e.preventDefault();
            }
        });
    }
    // No selector: the caller owns initial focus (search focuses its
    // input only on pointer-primary devices).
    const panel = panelSelector ? dialog.querySelector(panelSelector) : null;
    if (panel) panel.focus({ preventScroll: true });
}

function dialogFocusOut(dialog) {
    if (!dialog) return;
    const target = dialog._returnFocus;
    dialog._returnFocus = null;
    if (!_lastInputWasKeyboard) return;
    if (target && target.isConnected) target.focus();
}

function initWelcomeModal() {
    const modal = document.getElementById("welcome-modal");
    if (!modal) return;

    const closeBtn = document.getElementById("welcome-modal-close");
    const cta = document.getElementById("welcome-modal-cta");
    if (closeBtn) closeBtn.addEventListener("click", dismissWelcomeModal);
    if (cta) cta.addEventListener("click", dismissWelcomeModal);
    // Escape lives in the consolidated document-level handler (with
    // About / Options / Search) so a Help-opened modal sitting over
    // the Options overlay closes one layer per press instead of
    // collapsing the whole stack on a single keystroke.

    // On-demand reopen. Wired even when `welcome: false` - that flag
    // means "don't interrupt on first visit", not "this map has no
    // help".
    const helpBtn = document.getElementById("help-btn");
    if (helpBtn) {
        helpBtn.addEventListener("click", () => openWelcomeModal("help"));
    }

    // First-visit auto-open, suppressible per-map via `welcome: false`
    // in the YAML (embeds, maps where the curator doesn't want a
    // first-visit overlay).
    if (CONFIG.welcome === false) return;
    if (LS.get(WELCOMED_FLAG_KEY) === true) return;
    // Open on the next frame so the floating chrome has settled into
    // place first (otherwise the modal can flash before the brand +
    // FAB stack render on slow first paints).
    requestAnimationFrame(() => openWelcomeModal("welcome"));
}

// `source` distinguishes the first-visit auto-open ("welcome",
// greeting title) from the Options Help row ("help", titled with the
// map name - repeating the row's "How to use this map" label as the
// title read as redundant). Content is identical either way and is
// rebuilt on every open, which keeps the reopen path exercising the
// same dynamic copy (search targets, GPX rows) as the first visit.
function openWelcomeModal(source) {
    const modal = document.getElementById("welcome-modal");
    if (!modal) return;

    const welcome = (CONFIG.welcome && typeof CONFIG.welcome === "object")
        ? CONFIG.welcome : {};
    const showControlsHint = welcome.show_controls_hint !== false;

    const titleEl = document.getElementById("welcome-modal-title");
    if (titleEl) {
        titleEl.textContent = source === "help"
            ? (CONFIG.title || CONFIG.name || "How to use this map")
            : (welcome.title
                || `Welcome to ${CONFIG.title || CONFIG.name || "this trail map"}`);
    }

    // Body assembly. Curator content first (so the map-specific intro
    // reads as the headline), then the controls hint (skippable via
    // show_controls_hint: false if the curator explained the controls
    // in body). All curator-supplied strings rendered as textContent
    // to keep XSS surface minimal.
    const bodyEl = document.getElementById("welcome-modal-body");
    if (bodyEl) {
        bodyEl.innerHTML = "";

        // `welcome.body` is the map's one descriptive text. A map without
        // it (including `welcome: false`) shows just the controls
        // hint here.
        const bodyText = welcome.body || "";
        if (bodyText) {
            // Split body into paragraphs on blank lines so YAML's
            // `|` block scalar reads naturally without HTML.
            const paragraphs = bodyText.split(/\n\s*\n/);
            for (const para of paragraphs) {
                const text = para.trim();
                if (!text) continue;
                const p = document.createElement("p");
                p.className = "welcome-modal-body-p";
                p.textContent = text;
                bodyEl.appendChild(p);
            }
        }

        if (showControlsHint) {
            bodyEl.appendChild(buildWelcomeControlsHint());
        }
    }

    modal.classList.remove("hidden");
    syncModalOpenClass();
    dialogFocusIn(modal, ".about-modal-content");
}

// Dismissal marks the map welcomed regardless of how the modal was
// opened - a rider who reached it via Help has either already seen
// the first-visit showing or no longer needs it.
function dismissWelcomeModal() {
    LS.set(WELCOMED_FLAG_KEY, true);
    const modal = document.getElementById("welcome-modal");
    if (modal) modal.classList.add("hidden");
    syncModalOpenClass();
    dialogFocusOut(modal);
}

function isWelcomeOpen() {
    const modal = document.getElementById("welcome-modal");
    return !!modal && !modal.classList.contains("hidden");
}

function isAboutOpen() {
    const modal = document.getElementById("about-modal");
    return !!modal && !modal.classList.contains("hidden");
}

// MDI SVG paths for the welcome controls hint. Same paths as the
// FAB buttons, keeps the rider's mental model consistent ("the
// icon I see in the welcome is the icon I'll see on the map").
// Inlined here rather than queried from the DOM so the welcome
// renders correctly even if the FABs haven't mounted yet.
// mdi:crosshairs-gps (Apache 2.0, Pictogrammers), matches the
// Locate FAB glyph (templates/index.html).
const _WELCOME_ICON_LOCATE     = "M12,8A4,4 0 0,1 16,12A4,4 0 0,1 12,16A4,4 0 0,1 8,12A4,4 0 0,1 12,8M3.05,13H1V11H3.05C3.5,6.83 6.83,3.5 11,3.05V1H13V3.05C17.17,3.5 20.5,6.83 20.95,11H23V13H20.95C20.5,17.17 17.17,20.5 13,20.95V23H11V20.95C6.83,20.5 3.5,17.17 3.05,13M12,5A7,7 0 0,0 5,12A7,7 0 0,0 12,19A7,7 0 0,0 19,12A7,7 0 0,0 12,5Z";
// mdi:cog (Apache 2.0, Pictogrammers), matches the Options FAB
// glyph (templates/index.html). Not mdi:tune, which reads as an audio
// equalizer rather than settings.
const _WELCOME_ICON_OPTIONS    = "M12,15.5A3.5,3.5 0 0,1 8.5,12A3.5,3.5 0 0,1 12,8.5A3.5,3.5 0 0,1 15.5,12A3.5,3.5 0 0,1 12,15.5M19.43,12.97C19.47,12.65 19.5,12.33 19.5,12C19.5,11.67 19.47,11.34 19.43,11L21.54,9.37C21.73,9.22 21.78,8.95 21.66,8.73L19.66,5.27C19.54,5.05 19.27,4.96 19.05,5.05L16.56,6.05C16.04,5.66 15.5,5.32 14.87,5.07L14.5,2.42C14.46,2.18 14.25,2 14,2H10C9.75,2 9.54,2.18 9.5,2.42L9.13,5.07C8.5,5.32 7.96,5.66 7.44,6.05L4.95,5.05C4.73,4.96 4.46,5.05 4.34,5.27L2.34,8.73C2.21,8.95 2.27,9.22 2.46,9.37L4.57,11C4.53,11.34 4.5,11.67 4.5,12C4.5,12.33 4.53,12.65 4.57,12.97L2.46,14.63C2.27,14.78 2.21,15.05 2.34,15.27L4.34,18.73C4.46,18.95 4.73,19.03 4.95,18.95L7.44,17.94C7.96,18.34 8.5,18.68 9.13,18.93L9.5,21.58C9.54,21.82 9.75,22 10,22H14C14.25,22 14.46,21.82 14.5,21.58L14.87,18.93C15.5,18.67 16.04,18.34 16.56,17.94L19.05,18.95C19.27,19.03 19.54,18.95 19.66,18.73L21.66,15.27C21.78,15.05 21.73,14.78 21.54,14.63L19.43,12.97Z";
// mdi:format-list-bulleted (Apache 2.0, Pictogrammers), matches the
// routes-panel chip glyph (templates/index.html): dot-per-row list
// reads as "route rows".
const _WELCOME_ICON_ROUTES     = "M7,5H21V7H7V5M7,13V11H21V13H7M4,4.5A1.5,1.5 0 0,1 5.5,6A1.5,1.5 0 0,1 4,7.5A1.5,1.5 0 0,1 2.5,6A1.5,1.5 0 0,1 4,4.5M4,10.5A1.5,1.5 0 0,1 5.5,12A1.5,1.5 0 0,1 4,13.5A1.5,1.5 0 0,1 2.5,12A1.5,1.5 0 0,1 4,10.5M7,19V17H21V19H7M4,16.5A1.5,1.5 0 0,1 5.5,18A1.5,1.5 0 0,1 4,19.5A1.5,1.5 0 0,1 2.5,18A1.5,1.5 0 0,1 4,16.5Z";
// mdi:magnify (Apache 2.0, Pictogrammers), matches the routes
// panel's Search-row glyph (templates/index.html).
const _WELCOME_ICON_SEARCH     = "M9.5,3A6.5,6.5 0 0,1 16,9.5C16,11.11 15.41,12.59 14.44,13.73L14.71,14H15.5L20.5,19L19,20.5L14,15.5V14.71L13.73,14.44C12.59,15.41 11.11,16 9.5,16A6.5,6.5 0 0,1 3,9.5A6.5,6.5 0 0,1 9.5,3M9.5,5C7,5 5,7 5,9.5C5,12 7,14 9.5,14C12,14 14,12 14,9.5C14,7 12,5 9.5,5Z";
// mdi:download (Apache 2.0, Pictogrammers), matches the GPX FAB
// glyph (templates/index.html). Event maps with event_mode.gpx only.
const _WELCOME_ICON_GPX        = "M5,20H19V18H5M19,9H15V3H9V9H5L12,16L19,9Z";

// Count-aware GPX wording, shared by every GPX surface: the FAB
// discovery label + aria-label, the download-sheet title, and the
// welcome-modal controls row. Singular/plural follows the configured
// file count so a one-file event map never promises "files", and no
// two surfaces can disagree because they all read from here.
function _gpxWording() {
    const plural = (CONFIG.gpxDownloads || []).length > 1;
    const noun = plural ? "GPX files" : "GPX file";
    return { label: noun, action: "Download " + noun, plural };
}


function _welcomeIconSvg(pathD) {
    // Returns the SVG markup for one welcome-icon glyph. 18×18
    // matches comfortably with the body text size, currentColor so
    // it picks up the row's text color.
    return `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="${pathD}"/></svg>`;
}

// Join a list of phrases with comma + Oxford "and", "x", "x and y",
// "x, y, and z". Used by the dynamic welcome descriptions to read
// naturally regardless of how many items survive the per-map filter.
function _joinHumanList(items) {
    if (!items.length) return "";
    if (items.length === 1) return items[0];
    if (items.length === 2) return `${items[0]} and ${items[1]}`;
    return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

// The place types search finds, as [CONFIG.poiCounts key, welcome
// word], in the order the welcome names them, which roughly follows
// the rhythm of a ride: where you start (parking, trailheads), what you
// may encounter on-trail (features), amenities along the way (water,
// toilets). A type counts once the build's pois.geojson (or a
// curator-supplied YAML entry for parking/trailheads, both folded
// together at build time) has at least one. Markers are searchable by
// their ref ("12") and looking one up is a real rider task (meeting
// point, emergency reference), so they count as places like the
// amenities do.
const _SEARCH_PLACE_WORDS = [
    ["parking", "parking"],
    ["trailhead", "trailheads"],
    ["hub", "hubs"],
    ["feature", "features"],
    ["trail_marker", "trail markers"],
    ["drinking_water", "water"],
    ["toilet", "toilets"],
    ["bicycle_repair_station", "bike repair"],
];

function _searchPlaceWords() {
    const counts = CONFIG.poiCounts || {};
    return _SEARCH_PLACE_WORDS.filter(([key]) => counts[key]).map(([, word]) => word);
}

// Build the list of categories the search box actually returns,
// based on the same gates rebuildFinderList() uses (CONFIG.showTrails,
// CONFIG.poiCounts; routes are listed whenever a relation is in route
// mode; with none there are only trails, which the validator keeps on
// there). Returns an array of human labels (e.g. ["routes", "trails",
// "places"]) so callers can compose either the comma-form used by the
// placeholder or the human-list form used by aria-labels.
function _searchTargets() {
    const targets = hasRouteLanes() ? ["routes"] : [];
    if (CONFIG.showTrails !== false) targets.push("trails");
    if (_searchPlaceWords().length) targets.push("places");
    return targets;
}

// The welcome's Search row description: the search box's own targets,
// with "places" spelled out, so the copy and the placeholder cannot
// disagree about what search finds.
function _welcomeSearchDescription() {
    const places = _searchPlaceWords();
    const targets = _searchTargets().map(
        (t) => (t === "places" ? `places (${places.join(", ")})` : t));
    if (!targets.length) return "Find anything on the map.";
    return `Find ${_joinHumanList(targets)}.`;
}

// CONFIG.routes is an object keyed by route id, custom routes included.
// True when any route's info carries `<flag>: true` (e.g. "winter",
// "emergency"). Shared by setupFloatingChrome (Season-row reveal,
// Emergency toggle) and the welcome copy's season clause, so the copy
// and the Options overlay can't disagree about which controls exist.
function anyRouteHas(flag) {
    return Object.values(CONFIG.routes || {}).some(
        (r) => r && typeof r === "object" && r[flag] === true);
}

// Build the Options row description from what affordances are
// actually wired into this map. The lead clause ("turn map markers
// and overlays on or off") covers the most rider-relevant action,
// the layer toggles, in concrete language; every clause after it is
// gated on the same condition that reveals the corresponding Options
// row, so the copy promises exactly what the overlay delivers. The
// install clause is the one approximation: on Chromium the row waits
// for the browser's install prompt, which can arrive after this copy
// is built, so the clause follows whether this browser can offer the
// row at all.
// Emergency Access is deliberately not mentioned: a first-visit
// orientation is not the place to advertise emergency tooling.
function _welcomeOptionsDescription() {
    const items = [
        "turn map markers and overlays on or off",
    ];
    // Labels clause only when the segmented control is interactive
    // (not forced) AND offers the routes-vs-trails choice;
    // a Routes/None-only row is adequately covered by the lead clause,
    // and so is the Trails/None row of a map with no route labels.
    if (!CONFIG.forcedLabels && CONFIG.showTrails !== false && hasRouteLanes()
            && eventTrailLabelsAvailable()) {
        items.push("switch labels between routes and trails");
    }
    if (anyRouteHas("winter")) {
        items.push("switch between summer and winter routes");
    }
    // Appearance segmented control (Light / Dark / Auto) is
    // always present in the Options overlay, so this entry is
    // unconditional. Mention only "light and dark" rather than
    // enumerate Auto, the welcome is a quick orientation, not
    // a feature spec.
    items.push("switch between light and dark mode");
    items.push("share this map");
    if (!window.matchMedia("(display-mode: standalone)").matches
            && (isIOSDevice() || "onbeforeinstallprompt" in window)) {
        items.push("install as an app");
    }
    // The two informational rows at the tail of Options: the Help row
    // that reopens this very modal (worth telling a first-visit rider
    // the guide isn't a one-shot) and the technical About modal.
    items.push("reopen this guide");
    items.push("see technical info about this map");
    // Capitalize the first letter of the joined imperative list so
    // it reads as a sentence; final period anchors it.
    const joined = _joinHumanList(items);
    return joined.charAt(0).toUpperCase() + joined.slice(1) + ".";
}

// The key's welcome row, named like the key panel's header (keyTitle).
// A map that mixes route rows with rating rows says both, briefly.
function _welcomeKeyRow() {
    const row = _welcomeKeyRowBase();
    if (CONFIG.showExposurePoints && (CONFIG.poiCounts || {}).exposure > 0) {
        row.desc += " Exposure points mark exposed spots.";
    }
    return row;
}

function _welcomeKeyRowBase() {
    const name = keyTitle();
    if (name === "Difficulty") {
        // An ITRS map names its scale, since its signs do.
        const lead = SCHEME.id === "itrs"
            ? "Each trail's color is its ITRS difficulty."
            : "Each trail's color is its difficulty.";
        return { icon: _WELCOME_ICON_ROUTES, name,
            desc: lead
                + " Tap a level to highlight those trails"
                + " or collapse the panel." };
    }
    if (name === "Key") {
        return { icon: _WELCOME_ICON_ROUTES, name,
            desc: "Each route's color and name, and each trail's"
                + " difficulty. Tap a row to highlight it on the map"
                + " or collapse the panel." };
    }
    return { icon: _WELCOME_ICON_ROUTES, name,
        desc: "Each route's color and name."
            + " Tap a route to highlight it on the map"
            + " or collapse the panel." };
}

// Build the controls-hint section: one row per corner-anchored
// control, each with its icon + name + a one-line description. Helps
// a first-visit rider learn the chrome (Locate + Options
// FABs top-right, the routes panel with its search entry
// bottom-right) without leaving the welcome modal.
function buildWelcomeControlsHint() {
    const wrap = document.createElement("div");
    wrap.className = "welcome-modal-controls";

    const heading = document.createElement("h3");
    heading.className = "welcome-modal-section-heading";
    heading.textContent = "How to use this map";
    wrap.appendChild(heading);

    const list = document.createElement("ul");
    list.className = "welcome-modal-controls-list";

    // Order matches the on-screen chrome reading top-to-bottom on
    // the right edge: the FAB stack (Locate → Options)
    // followed by the routes panel (Routes key + its Search row) at
    // bottom-right. Same sequence the rider sees on the map keeps
    // the mental mapping cheap.
    //
    // Routes gets its own row (chip's list icon) rather than a
    // sentence tacked onto Search: the panel is the map key, the
    // first thing a rider orients by, and it deserves the same
    // billing as the FABs. The row shows whenever the key does, which
    // is every map but one with route_key: false. Search keeps its own
    // row for the verb a first-visit rider needs taught.
    const rows = [
        // The wake-lock sentence only shows where the API exists:
        // updateWakeLock silently no-ops without it (old iOS), and the
        // welcome copy must not promise what that device won't do.
        { icon: _WELCOME_ICON_LOCATE,     name: "Locate",
            desc: "Track your position on the map."
                + ("wakeLock" in navigator
                    ? " Keeps the screen awake while tracking."
                    : "") },
        { icon: _WELCOME_ICON_OPTIONS,    name: "Options",
            desc: _welcomeOptionsDescription() },
        _welcomeKeyRow(),
        { icon: _WELCOME_ICON_SEARCH,     name: "Search",
            desc: _welcomeSearchDescription() },
    ];
    // route_key: false leaves only the Search button, so there is no
    // key for that row to describe.
    if (CONFIG.routeKey === false) {
        rows.splice(rows.findIndex((r) => r.icon === _WELCOME_ICON_ROUTES), 1);
    }

    // GPX download FAB, event maps with event_mode.gpx only.
    // Inserted after Options to match the on-screen order (it sits
    // at the bottom of the top-right stack, above the bottom-right
    // panel's Routes + Search rows).
    if ((CONFIG.gpxDownloads || []).length) {
        const w = _gpxWording();
        const after = rows.findIndex((r) => r.icon === _WELCOME_ICON_OPTIONS);
        rows.splice(after + 1, 0, { icon: _WELCOME_ICON_GPX, name: w.label,
            desc: w.plural
                ? "Download route GPX files for your bike computer."
                : "Download the route's GPX file for your bike computer." });
    }

    for (const r of rows) {
        const li = document.createElement("li");
        li.className = "welcome-modal-control-row";

        const iconSpan = document.createElement("span");
        iconSpan.className = "welcome-modal-control-icon";
        iconSpan.innerHTML = _welcomeIconSvg(r.icon);
        li.appendChild(iconSpan);

        const textSpan = document.createElement("span");
        textSpan.className = "welcome-modal-control-text";
        const nameStrong = document.createElement("strong");
        nameStrong.textContent = r.name;
        textSpan.appendChild(nameStrong);
        textSpan.appendChild(document.createTextNode(": " + r.desc));
        li.appendChild(textSpan);

        list.appendChild(li);
    }

    wrap.appendChild(list);
    return wrap;
}

// ============================================================
// About This Map modal
// ============================================================
function initAbout() {
    const btn = document.getElementById("about-btn");
    const modal = document.getElementById("about-modal");
    const closeBtn = modal.querySelector(".about-modal-close");

    btn.addEventListener("click", openAboutModal);
    // Close via the X, bottom Close button, Escape, or backdrop click,
    // matches the dismissal pattern of the Search and Options overlays
    // so any window over the map closes the same way.
    closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        closeAboutModal();
    });
    const cta = document.getElementById("about-modal-cta");
    if (cta) cta.addEventListener("click", closeAboutModal);
    // Backdrop dismissal: click on the backdrop layer (outside the
    // .about-modal-content card) closes. The `e.target === backdrop`
    // discriminator means clicks inside the card don't bubble out
    // and dismiss accidentally.
    const backdrop = modal.querySelector(".about-modal-backdrop");
    if (backdrop) {
        backdrop.addEventListener("click", (e) => {
            if (e.target === backdrop) closeAboutModal();
        });
    }

    buildAboutModalContent();
}

// ----- Android Back closes what is open --------------------------------
// The page has one history entry, so on Android the system Back gesture
// with Options or Search filling the screen left the map: the browser
// went to the previous page and an installed map went to the launcher.
// A CloseWatcher is the platform's way to say "something dismissable
// is up": while one exists, Back (and Escape) is delivered to it
// instead. It adds no history entry, so the share hash, the saved
// view, and replaceState are untouched. Browsers without it (Safari,
// Firefox) keep today's behavior; iOS has no system Back to catch.
//
// One watcher stands for the whole stack, held only while a modal or
// sheet is open, so Back with just a popup or a highlight up still
// leaves the page as it always did. A watcher is spent when it fires,
// so after closing the top layer the sync makes a fresh one if another
// layer is still up (About over Options).
//
// The top open modal or sheet's own close function, or null. The same
// order the Escape handler has always used: Welcome, About, then the
// sheets, whose list lives in setupFloatingChrome.
let _topSheetCloser = () => null;
function topOverlayCloser() {
    if (isWelcomeOpen()) return dismissWelcomeModal;
    if (isAboutOpen()) return closeAboutModal;
    return _topSheetCloser();
}

let _backWatcher = null;
function syncBackWatcher() {
    if (typeof window.CloseWatcher !== "function") return;
    const open = !!topOverlayCloser();
    if (open && !_backWatcher) {
        const watcher = new window.CloseWatcher();
        watcher.onclose = () => {
            if (_backWatcher === watcher) _backWatcher = null;
            const closer = topOverlayCloser();
            // The closer's own path runs this sync again, which arms a
            // new watcher for a layer still open underneath.
            if (closer) closer();
        };
        _backWatcher = watcher;
    } else if (!open && _backWatcher) {
        const watcher = _backWatcher;
        _backWatcher = null;
        watcher.destroy();
    }
}

// Mirror "an About/Welcome modal is on screen" onto <body class="modal-
// open"> so the single-scrim CSS can suppress the Search/Options overlay
// scrim underneath it. Both modals share the .about-modal styling and
// open over an already-open Options overlay; without this their backdrop
// (z-index 100) stacks on the overlay scrim (z-index 7) into a darker-
// than-intended double dim. Computed from the live DOM so About and
// Welcome can't get out of sync.
function syncModalOpenClass() {
    document.body.classList.toggle("modal-open", anyModalOpen());
    // The in-map wash yields to a modal (see refreshSpotlightDim), so its
    // opacity + .has-spotlight depend on modal state, refresh them here.
    refreshSpotlightDim();
    syncBackWatcher();
}

function openAboutModal() {
    const modal = document.getElementById("about-modal");
    modal.classList.remove("hidden");
    syncModalOpenClass();
    dialogFocusIn(modal, ".about-modal-content");
    // Offline-readiness row is live only while the modal is up. Every
    // close path (X, Close button, backdrop, Escape) funnels through
    // closeAboutModal, so the stop side can't leak the interval.
    startOfflineStatusPolling();
}

function closeAboutModal() {
    const modal = document.getElementById("about-modal");
    modal.classList.add("hidden");
    syncModalOpenClass();
    stopOfflineStatusPolling();
    dialogFocusOut(modal);
}

// Build an external link for the About modal. Validates the URL
// scheme: only http://, https://, and mailto: pass through; anything
// else (javascript:, data:, vbscript:, file:, about:, etc.) is
// neutralized by setting href="#" and logging a warning. Defends
// against a curator (or curator-supplied YAML pasted from external
// sources) introducing a script-execution vector via about.curator.url
// or about.links[].url. The label still renders so the rider sees the
// item; only the dangerous href is blocked.
const _SAFE_URL_SCHEMES = ["http:", "https:", "mailto:"];
function _isSafeExternalUrl(url, schemes = _SAFE_URL_SCHEMES) {
    if (typeof url !== "string" || !url) return false;
    try {
        // Use URL parsing to handle whitespace, mixed case, and
        // schemeless URLs (treated as relative, also unsafe in the
        // External-link context). location.origin is the base for
        // resolving schemeless inputs.
        const u = new URL(url, window.location.origin);
        return schemes.includes(u.protocol);
    } catch (_) {
        return false;
    }
}
function aboutExtLink(url, label) {
    const a = document.createElement("a");
    if (_isSafeExternalUrl(url)) {
        a.href = url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
    } else {
        a.href = "#";
        // Surface the rejection so a curator notices their typo or
        // misuse. Console-only, the visible link still renders so
        // the rider isn't confronted with a broken UI.
        console.warn(
            `aboutExtLink: rejected unsafe URL scheme, `
            + `expected http(s):// or mailto:, got ${JSON.stringify(url)}`);
    }
    a.textContent = label;
    return a;
}

function buildAboutModalContent() {
    const titleEl = document.getElementById("about-modal-title");
    const body = document.getElementById("about-modal-body");
    const tail = document.getElementById("about-modal-tail");
    // Static header - matches the Options row that opens the modal.
    // The map's own title is a details row below: the header names the
    // surface, the rows state the facts.
    titleEl.textContent = "About this map";
    body.innerHTML = "";
    tail.innerHTML = "";

    // Wrap title in a flex row so the optional brand logo can sit on the
    // right. Idempotent.
    let header = titleEl.parentNode.classList.contains("about-modal-header")
        ? titleEl.parentNode
        : null;
    if (!header) {
        header = document.createElement("div");
        header.className = "about-modal-header";
        titleEl.parentNode.insertBefore(header, titleEl);
        header.appendChild(titleEl);
    } else {
        header.querySelectorAll(".about-modal-logo").forEach((n) => n.remove());
    }
    if (CONFIG.logoUrl) {
        // Same scheme handling as the brand mark: a logo_dark: map gets
        // the light / dark pair style.css swaps, and an
        // invert_logo_dark: map gets the flip. The build allows only
        // one of the two.
        const addLogo = (src, variant) => {
            const img = document.createElement("img");
            img.src = src;
            img.alt = (CONFIG.title || "Map") + " logo";
            img.className = "about-modal-logo" + (variant ? " " + variant : "");
            header.appendChild(img);
        };
        if (CONFIG.logoDarkUrl) {
            addLogo(CONFIG.logoUrl, "logo-light");
            addLogo(CONFIG.logoDarkUrl, "logo-dark");
        } else {
            addLogo(CONFIG.logoUrl, CONFIG.invertLogoDark === true ? "invert-dark" : "");
        }
    }

    const about = CONFIG.about || {};

    // No description here: the map's descriptive text is the Welcome /
    // Help modal's content (reachable any time via the Options Help
    // row). About is the technical surface - provenance, versions,
    // credits, offline state.

    // Details block - one label:value row per map fact, spec-sheet
    // style, instead of an h3 section per one-line fact (which made
    // the modal tall and repetitive). Rows render only when their
    // fact exists.
    const details = document.createElement("dl");
    details.className = "about-modal-details";
    const detailRow = (label, value) => {
        const row = document.createElement("div");
        row.className = "about-modal-detail-row";
        const dt = document.createElement("dt");
        dt.textContent = label;
        const dd = document.createElement("dd");
        if (typeof value === "string") dd.textContent = value;
        else dd.appendChild(value);
        row.appendChild(dt);
        row.appendChild(dd);
        details.appendChild(row);
        return { row, dd };
    };

    detailRow("Title", CONFIG.title || CONFIG.name || "Trail Map");

    // "Curator" rather than "Author" because the framework just
    // generates the map; the human chooses the data, configures the
    // styling, and decides what's shown - that's curation, not
    // authorship of the underlying data.
    if (about.curator && (about.curator.name || about.curator.url)) {
        const c = about.curator;
        detailRow("Curator", c.url
            ? aboutExtLink(c.url, c.name || c.url)
            : (c.name || ""));
    }

    // The three "how fresh is this" rows, layered: the engine (App),
    // this map's curation (Map config), the OSM fetch (Map data).
    // Each moves independently - a styling/schedule/asset edit shows
    // in Map config even though neither neighbor changed. "Map" not
    // "Trail": config and data cover POIs, parking, and basemap
    // choices, not just the trail lines.
    //
    // App row is just the version + its commit date - the generator's
    // name and link live in Credits with the other attribution, so
    // this row stays a pure fact like its siblings. appVersion is the
    // bare commit count ("294"); the "v" is presentation, so it lives
    // here rather than in the build. Row omitted entirely when the
    // build couldn't consult git (no version to state).
    if (CONFIG.appVersion) {
        detailRow("App", `v${CONFIG.appVersion}`
            + (CONFIG.appVersionDate ? ` (${CONFIG.appVersionDate})` : ""));
    }

    if (CONFIG.configDate) {
        detailRow("Map config", CONFIG.configDate);
    }

    if (CONFIG.dataDate) {
        detailRow("Map data", CONFIG.dataDate);
    }

    // Offline readiness - diagnostic row, not a feature advertisement
    // (same spirit as the version row: a line you consult when
    // troubleshooting). Always built, and every state is spelled out
    // (unsupported / needs HTTPS / inactive / saving / saved) so
    // someone troubleshooting a map they didn't build has a string to
    // relay instead of a missing row. Report only: the
    // precache already resumes on every page load, so there is nothing
    // here for a rider to trigger. refreshOfflineStatus() keeps it
    // current while the modal is open; "Checking." only shows for the
    // instant before the first refresh lands.
    {
        const { row, dd } = detailRow("Offline", "Checking.");
        row.id = "offline-status";
        dd.id = "offline-status-help";
    }

    body.appendChild(details);

    // More info: curator-supplied bulleted list of related links: official trail-system pages, club
    // pages, related orgs, etc. Order matches the YAML.
    if (Array.isArray(about.links) && about.links.length) {
        const h = document.createElement("h3");
        h.textContent = "More info";
        body.appendChild(h);
        const ul = document.createElement("ul");
        about.links.forEach((link) => {
            if (!link || !link.url) return;
            const li = document.createElement("li");
            li.appendChild(aboutExtLink(link.url, link.label || link.url));
            ul.appendChild(li);
        });
        body.appendChild(ul);
    }

    // Credits - pure attribution: the generator itself first (its
    // version is the App details row above), then data sources and
    // libraries. Always rendered. Terrain credit is conditional on
    // show_terrain - no point crediting a source whose tiles aren't
    // loaded for this map. (CONFIG.buildDate still exists but is not
    // shown anywhere here - the landing-page "Updated" line consumes
    // it.)
    const creditsHeader = document.createElement("h3");
    creditsHeader.textContent = "Credits";
    tail.appendChild(creditsHeader);

    const credit = (prefix, url, label, suffix) => {
        const p = document.createElement("p");
        p.className = "about-modal-credit";
        if (prefix) p.appendChild(document.createTextNode(prefix));
        p.appendChild(aboutExtLink(url, label));
        if (suffix) p.appendChild(document.createTextNode(suffix));
        tail.appendChild(p);
    };

    credit("Generated by ",
        "https://github.com/c0nsumer/trailmaps.app-map-generator",
        "trailmaps.app Map Generator",
        ".");
    credit("Map data \u00a9 ",
        "https://www.openstreetmap.org/copyright",
        "OpenStreetMap contributors",
        " (ODbL).");
    // ITRS's required credit, their wording, with a plain hyphen where
    // theirs has an en dash (the repo's no-dash rule; pending their
    // answer, see the ITRS plan). Only maps that draw ITRS ratings.
    if (SCHEME.id === "itrs") {
        credit("The ",
            "https://itrs.bike",
            "ITRS - International Trail Rating System",
            " is used with permission from Mischa Crumbach and Edoardo Melchiori.");
    }
    credit("Basemap tiles \u00a9 ",
        "https://protomaps.com",
        "Protomaps",
        " (BSD-3-Clause).");
    if (CONFIG.showTerrain) {
        // Mapterhorn joins about 150 open elevation sources under
        // their own licenses (public domain for the USGS data, CC BY
        // and similar for many others), so the credit links its
        // per-source list instead of naming a few.
        credit("Terrain tiles by ",
            "https://mapterhorn.com/attribution",
            "Mapterhorn",
            ", built from open elevation data (see its source list for each provider and license).");
        // Same gate as the terrain credit: contour lines are derived
        // from those tiles, so they exist exactly when terrain does.
        // The credit names the library and its license in About. The
        // license text itself ships in vendor/LICENSES.txt.
        credit("Contour lines generated in-browser by ",
            "https://github.com/onthegomap/maplibre-contour",
            "maplibre-contour",
            " (BSD-3-Clause).");
    }
    credit("UI iconography from ",
        "https://pictogrammers.com/library/mdi/",
        "Material Design Icons",
        " by Pictogrammers (Apache 2.0).");
    // The credit names the library and its license in About. The
    // license text itself ships in vendor/LICENSES.txt.
    credit("QR codes encoded on your device by ",
        "https://github.com/unjs/uqr",
        "uqr",
        " (Anthony Fu, from Project Nayuki's QR Code generator; MIT).");
    credit("Map rendering by ",
        "https://maplibre.org",
        "MapLibre GL JS",
        " (BSD-3-Clause).");
    // Every map reads its tile archives through the library. The credit
    // names it and its license in About; the license text itself ships
    // in vendor/LICENSES.txt.
    credit("Tile archives read with ",
        "https://github.com/protomaps/PMTiles",
        "PMTiles",
        " by Protomaps (BSD-3-Clause).");
    // Every map draws its routes through the plugin, so the credit is
    // unconditional, like MapLibre's own.
    credit("Routes drawn as lanes by ",
        "https://github.com/c0nsumer/maplibre-gl-lanes",
        "maplibre-gl-lanes",
        " (MIT).");
    credit("Map labels and UI text rendered with fonts under the ",
        "https://openfontlicense.org/",
        "SIL Open Font License",
        ".");
    // No link to vendor/LICENSES.txt here. The licenses ask that their
    // texts travel with the copy, which the file beside the libraries
    // does; a link pulled the rider off the map into a tab of raw text.
}

// ============================================================
// Style building (Protomaps flavor per color scheme)
// ============================================================
function getBaseUrl() {
    const loc = window.location;
    const path = loc.pathname.endsWith("/") ? loc.pathname : loc.pathname.replace(/\/[^/]*$/, "/");
    return `${loc.protocol}//${loc.host}${path}`;
}

function buildStyle() {
    const base = getBaseUrl();

    // Protomaps flavor follows current color scheme: "light" or
    // "dark". The bootstrap script in <head> sets data-color-scheme
    // before the runtime initializes, so first-paint tile selection
    // is already correct, no light→dark flicker on load. Scheme
    // toggles at runtime go through applyColorScheme →
    // rebuildBasemapLayers, which re-derives the flavor the same way.
    const flavor = basemapFlavor();
    const basemapLayers = styleBasemapLayers(
        basemaps.layers("basemap", resolvedNamedFlavor(flavor), { lang: "en" }), flavor);
    rememberBasemapStockFilters(basemapLayers);

    return {
        version: 8,
        glyphs: `${base}fonts/{fontstack}/{range}.pbf`,
        sprite: `${base}sprites/v4/${flavor}`,
        sources: {
            basemap: vectorBasemapSource(),
        },
        layers: basemapLayers,
    };
}

// The Protomaps vector basemap source. Shared by initial style
// construction (buildStyle) and rebuildBasemapLayers.
function vectorBasemapSource() {
    // Attribution: each source gets its own © assertion so it reads
    // unambiguously about who owns what. Terrain credit (Mapterhorn)
    // only appears when terrain is actually loaded, no point
    // crediting a source whose data isn't on the map.
    //
    // target=_blank + rel=noopener: tapping a credit shouldn't yank
    // the rider out of the map (loses zoom/pan/highlight/geolocate
    // state, and is genuinely disorienting in standalone PWA mode
    // where there's no browser back button visible).
    const ATTR_LINK_ATTRS = 'target="_blank" rel="noopener noreferrer"';
    const attrParts = [
        `&copy; <a href="https://www.openstreetmap.org/copyright" ${ATTR_LINK_ATTRS}>OpenStreetMap</a>`,
        `&copy; <a href="https://protomaps.com" ${ATTR_LINK_ATTRS}>Protomaps</a>`,
    ];
    if (CONFIG.showTerrain) {
        attrParts.push(`&copy; <a href="https://mapterhorn.com" ${ATTR_LINK_ATTRS}>Mapterhorn</a>`);
    }
    return {
        type: "vector",
        url: "pmtiles://basemap.pmtiles",
        attribution: attrParts.join(" "),
    };
}

// ============================================================
// Terrain / Hillshade (tones follow the per-scheme paint tokens)
// ============================================================
// Where terrain sits in the stack. As on a printed topo sheet, the
// terrain ink goes down first and everything else overprints it: the
// hillshade and the contour LINES sit just under the basemap's water,
// so above the ground and its landuse, below water, roads, paths and
// of course the routes. Lakes stop looking bumpy and stop carrying
// stray contour lines, and no road, path or route is shaded or crossed
// by contour ink. Contour LABELS are symbols and stay up with the
// other labels. Should a flavor ever ship without a water layer,
// terrain falls back to sitting under the first symbol layer.
// The layer order by id, without serializing the whole style the way
// getStyle() does on every call.
function firstSymbolLayerId() {
    return map.getLayersOrder().find((id) => map.getLayer(id).type === "symbol");
}

function terrainBeforeLayer() {
    if (!map.getLayer("water")) return firstSymbolLayerId();
    // The color style parks its waterway lines just under the water
    // areas (styleBasemapLayers); terrain goes under those as well.
    return BASEMAP_WATERWAY_LAYERS.find((id) => map.getLayer(id)) || "water";
}

// A basemap rebuild re-appends every overlay layer after the whole
// basemap, terrain included, so it has to be put back down afterwards.
// Hillshade first, then the contours on top of it.
function placeTerrainLayers() {
    if (!map.getLayer("water")) return;
    const before = terrainBeforeLayer();
    for (const id of ["hillshade", "contour-lines"]) {
        if (map.getLayer(id)) map.moveLayer(id, before);
    }
}
// Resolves once terrain has settled for the opening viewport, hillshade
// tiles loaded, or none needed (out of coverage / config gate). Stays
// null when this map has no terrain. Set by addTerrainLayers(), consumed
// by the initial-load progress bar's hide gate in the style.load handler.
let _terrainTilesLoaded = null;

// Resolved at the moment the initial-load bar hides for a settled
// opening viewport (the style.load handler's _hideBar). Consumed by
// the RESUME_PRECACHE nudge in the PWA update block: the resumed
// precache's first gaps are usually the multi-MB tile archives, and
// downloading those mid-boot starves the foreground tile fetches.
let _signalMapSettled = () => {};
const _mapSettled = new Promise((resolve) => { _signalMapSettled = resolve; });
async function addTerrainLayers() {
    // CONFIG.hasTerrain is a build-time fact: terrain.pmtiles was in
    // the output when this app.js was generated. When true, the HEAD
    // probe below is pure overhead - one serialized RTT before any
    // trail layer is created on every cold load (plus a SW-synthesized
    // response offline) - so skip it. When false, probe anyway: a
    // build produced outside the normal stash path (or a hand-placed
    // archive) then degrades to the old probe behavior instead of
    // losing hillshade.
    if (!CONFIG.hasTerrain) {
        // fetchWithTimeout, not bare fetch: loadTrails awaits this probe
        // BEFORE creating any trail layer, so on "reported but dead"
        // cellular a hung HEAD would hold the entire map (basemap only,
        // no trails, no error) for the browser's native timeout. A bounded
        // failure just means "no terrain", which the catch already handles.
        try {
            const resp = await fetchWithTimeout("terrain.pmtiles", 20000, { method: "HEAD" });
            if (!resp.ok) return;
        } catch {
            return;
        }
    }

    map.addSource("terrain", {
        type: "raster-dem",
        url: "pmtiles://terrain.pmtiles",
        tileSize: 256,
        encoding: "terrarium",
    });

    const beforeLayer = terrainBeforeLayer();

    // Initial paint comes from the current scheme's tokens so dark-
    // mode visitors don't see a flash of light-mode hillshade before
    // applyMapPaintForScheme() patches the layer. Subsequent scheme
    // toggles route through applyMapPaintForScheme.
    const t = mapPaintTokens();
    map.addLayer({
        id: "hillshade",
        type: "hillshade",
        source: "terrain",
        paint: {
            "hillshade-illumination-direction": 315,
            "hillshade-illumination-anchor": "map",
            // Ramped below z13 because shading fades as the DEM coarsens:
            // Michigan relief is small landforms (moraine hummocks,
            // ravines) that average away at z10-11 DEM resolution, and
            // MapLibre's own low-zoom boost does not keep up. Measured on
            // ttc, the 90th-percentile shade halves from z12 to z10 at
            // 0.4; 0.7 at z10 restores it. Above 0.5 the standard
            // method's slope curve boosts gentle slopes rather than
            // compressing them, which is what fixes the faintness. z13
            // up is the original 0.4.
            // Every stop is 1.4 times what the pale neutral ground
            // used (0.7 / 0.5 / 0.4): a colored ground swallows shading
            // that reads on a grey one. Same method and light; a one-light alternate
            // formula, a second fill light, three lights and the "igor"
            // method were tried and lost the gentle ridges or added
            // nothing.
            "hillshade-exaggeration": [
                "interpolate", ["linear"], ["zoom"],
                10, 0.98,
                12, 0.7,
                13, 0.56,
            ],
            "hillshade-shadow-color": t.hillshadeShadow,
            "hillshade-highlight-color": t.hillshadeHighlight,
            "hillshade-accent-color": t.hillshadeAccent,
        },
    }, beforeLayer);

    // Contour lines ride with terrain: same gate, same data, no config
    // key.
    addContourLayers(beforeLayer);

    // Resolve when terrain has SETTLED for the opening viewport, used to
    // time the initial-load progress bar hide. "Settled" means either the
    // hillshade tiles have loaded, OR the view genuinely needs none (it's
    // outside the terrain pan_bbox, or at a zoom with no terrain). Both
    // are valid: terrain is a config gate, so we must never hang waiting
    // for tiles that will never come.
    //
    // The trick is to evaluate isSourceLoaded("terrain") ONLY inside an
    // 'idle' handler. A *synchronous* isSourceLoaded read is unreliable:
    // right after the pmtiles header loads there's a window where the
    // source reports loaded() === true with zero tiles requested yet, and
    // acting on that hides the bar before any elevation paints (the
    // early-hide bug, most visible on a hard reload). That window cannot
    // coexist with 'idle', by the time the map is idle its render loop
    // has run sourceCache.update() for the terrain source, so a true
    // reading here is genuine (tiles loaded, or none needed). If the
    // header is still in flight, isSourceLoaded is false and we stay armed
    // for the next idle. Listener removes itself on resolve.
    _terrainTilesLoaded = new Promise((resolve) => {
        const onIdle = () => {
            if (map.isSourceLoaded("terrain")) {
                map.off("idle", onIdle);
                resolve();
            }
        };
        map.on("idle", onIdle);
    });
}

// ============================================================
// Contour lines (client-side isolines from the terrain raster-dem)
// ============================================================
// maplibre-contour (vendor/maplibre-contour.js) computes isolines
// from the SAME terrain.pmtiles the hillshade reads: zero extra tile
// weight, works offline, and the archive's Mapterhorn attribution
// already covers the derived lines. The library cannot read PMTiles
// natively (it template-fetches z/x/y URLs), so a narrow fetch
// intercept serves its "contour-dem://{z}/{x}/{y}" requests straight
// from the archive through pmtiles.js. worker:false keeps those
// fetches on the main thread where the intercept lives; the isoline
// math therefore also runs on-thread. A trace found that
// acceptable; if a future profile disagrees, the escape hatch is a
// fork with a pluggable tile reader, not worker:true (a worker
// cannot see the intercept).
const _contourState = {
    archive: null,   // pmtiles.PMTiles for direct tile reads
    flatTile: null,  // Promise<ArrayBuffer>, constant-elevation fallback
    realFetch: null,
};

// Out-of-coverage fallback: a constant-elevation terrarium tile. A
// flat field has zero isoline crossings, so tiles beyond the
// extraction bbox simply contribute no lines; a 404 here would
// surface as a MapLibre tile error on every pan past the wall.
//
// Caches the encoded PNG bytes (the canvas draw + toBlob is the
// expensive part) but hands back a fresh ArrayBuffer.slice(0) copy on
// every call. MapLibre transfers a custom protocol's returned buffer
// to a worker, which detaches it; every out-of-coverage tile past the
// first used to share the SAME buffer instance, so its Response wrapped
// an already-detached buffer - "attempting to access detached
// ArrayBuffer", firing on essentially every tile near the coverage
// edge (profiled 2026-08-16 while testing mfo's east edge). Documented
// addProtocol pitfall: maplibre/maplibre-gl-js discussion #1845 (the
// MISSING_TILE.buffer.slice(0) fix). ArrayBuffer.slice always copies,
// unlike Blob.slice.
function _contourFlatTile() {
    if (!_contourState.flatTile) {
        _contourState.flatTile = new Promise((resolve) => {
            const v = 32768 + 300; // any constant elevation works
            const canvas = document.createElement("canvas");
            canvas.width = canvas.height = 256;
            const ctx = canvas.getContext("2d");
            ctx.fillStyle = `rgb(${v >> 8},${v & 255},0)`;
            ctx.fillRect(0, 0, 256, 256);
            canvas.toBlob((blob) => resolve(blob.arrayBuffer()), "image/png");
        });
    }
    return _contourState.flatTile.then((buf) => buf.slice(0));
}

function _installContourDemFetch() {
    if (_contourState.realFetch) return;
    _contourState.realFetch = window.fetch.bind(window);
    _contourState.archive = new pmtiles.PMTiles(
        new URL("terrain.pmtiles", window.location.href).href);
    window.fetch = function (resource, options) {
        const url = typeof resource === "string" ? resource : (resource && resource.url);
        if (url && url.startsWith("contour-dem://")) {
            // Forward the AbortSignal: maplibre-contour aborts DEM fetches for
            // tiles that scroll out of view before they land. Dropping the
            // signal here left every one of those PMTiles range reads running
            // to completion, so fast panning on a large map piled up 100+
            // uncancellable requests fighting the in-view ones for bandwidth
            // (profiled 2026-08-15).
            const [z, x, y] = url.slice("contour-dem://".length).split("/").map(Number);
            // A read that failed is rethrown so MapLibre retries the tile
            // later; resolving it flat would cache a lineless tile. An
            // aborted read is dropped by the caller either way.
            return _contourState.archive.getZxy(z, x, y, options && options.signal)
                .catch((e) => {
                    if (e && e.name !== "AbortError") throw e;
                    return null;
                })
                .then((tile) =>
                    tile && tile.data && tile.data.byteLength
                        ? new Response(new Blob([tile.data]), { status: 200 })
                        : _contourFlatTile().then(
                            (buf) => new Response(buf, {
                                status: 200,
                                headers: { "Content-Type": "image/png" },
                            })));
        }
        return _contourState.realFetch(resource, options);
    };
}

let _contourDemSource = null;

// [minor, major] interval per zoom in the rider's units; majors draw
// thicker and carry labels. Contour tiles are generated with these
// baked in, so a units change rebuilds the source (applyContourUnits),
// not just the labels. The z13 step is one overzoom level past the z12
// terrain data, still honest; anything finer than about 6 m (20 ft)
// renders interpolation noise as confident lines, so metric stops at
// 10 m. The metric ladder is the European topo convention (10/50 at
// 1:25k, 20/100 at 1:50k), at roughly the imperial ladder's density.
const CONTOUR_THRESHOLDS = {
    mi: {
        9: [200, 1000], 10: [200, 1000], 11: [100, 500],
        12: [50, 200], 13: [20, 100],
        14: [20, 100], 15: [20, 100],
    },
    km: {
        9: [50, 250], 10: [50, 250], 11: [25, 100],
        12: [20, 100], 13: [10, 50],
        14: [10, 50], 15: [10, 50],
    },
};

function contourTilesUrl() {
    return _contourDemSource.contourProtocolUrl({
        multiplier: distanceUnits === "km" ? 1 : 3.28084,
        thresholds: CONTOUR_THRESHOLDS[distanceUnits],
        contourLayer: "contours",
        elevationKey: "ele",
        levelKey: "level",
        extent: 4096,
        buffer: 1,
    });
}

function contourLabelField() {
    return ["concat", ["to-string", ["get", "ele"]], distanceUnits === "km" ? " m" : " ft"];
}

// Rebuilds the source rather than calling setTiles(): on MapLibre 6.10
// setTiles() fired its reload but never asked the contour protocol for
// new tiles, so the old unit's lines stayed (probed 2026-09-26). The
// layers go back at their old positions with their current paint, which
// keeps whatever applyMapPaintForScheme last set.
function applyContourUnits() {
    if (!map || !map.getSource("contours") || !_contourDemSource) return;
    const layers = map.getStyle().layers;
    const ids = layers.map((l) => l.id);
    const saved = ["contour-lines", "contour-labels"]
        .filter((id) => ids.includes(id))
        .map((id) => ({ spec: layers.find((l) => l.id === id), before: ids[ids.indexOf(id) + 1] }));
    for (const { spec } of saved) map.removeLayer(spec.id);
    map.removeSource("contours");
    map.addSource("contours", {
        type: "vector",
        tiles: [contourTilesUrl()],
        maxzoom: 15,
    });
    // Labels first: when the lines sat directly under them, the lines'
    // "before" is the labels layer, which has to exist again.
    for (const { spec, before } of saved.reverse()) {
        if (spec.id === "contour-labels") {
            spec.layout = { ...spec.layout, "text-field": contourLabelField() };
        }
        map.addLayer(spec, before && map.getLayer(before) ? before : undefined);
    }
}

// Called from addTerrainLayers once the terrain source exists (so the
// showTerrain gate and the HEAD-probe fallback are already settled).
// beforeLayer is terrainBeforeLayer(): the lines sit under water,
// above the hillshade, and the labels sit with the basemap labels
// (placeContourLabels); trail layers are appended later and therefore
// draw over them. The layers survive scheme rebuilds
// like every non-basemap layer, and applyMapPaintForScheme re-tones
// them afterward.
async function addContourLayers(beforeLayer) {
    // Graceful degrade: a build without the vendor lib (or a browser
    // that failed to load it) just has no contour lines.
    if (typeof window.mlcontour === "undefined") return;
    try {
        _installContourDemFetch();
        const header = await _contourState.archive.getHeader();
        const demSource = new window.mlcontour.DemSource({
            url: "contour-dem://{z}/{x}/{y}",
            encoding: "terrarium",
            maxzoom: header.maxZoom,
            worker: false,
            cacheSize: 64,
            // maplibre-contour races its own fetch against this timer,
            // starting when getTile() is CALLED - not when the network
            // transfer actually begins. That includes any time the
            // request sits queued behind installPmtilesFetchLimiter's
            // 16-concurrent cap, on top of the transfer itself. Profiled
            // completions on a large map (mfo) ran up to ~39s even
            // before the limiter existed; the library's 10s default
            // aborts (and logs an uncaught "timed out") requests that
            // were still on track to succeed. This only affects contour
            // lines, which degrade gracefully to "none for that tile" -
            // generous is strictly better than premature here.
            timeoutMs: 45000,
        });
        demSource.setupMaplibre(maplibregl);

        _contourDemSource = demSource;
        map.addSource("contours", {
            type: "vector",
            tiles: [contourTilesUrl()],
            maxzoom: 15,
        });

        const t = mapPaintTokens();
        map.addLayer({
            id: "contour-lines",
            type: "line",
            source: "contours",
            "source-layer": "contours",
            paint: {
                "line-color": t.contourLine,
                "line-width": ["match", ["get", "level"], 1, 1.2, 0.6],
            },
        }, beforeLayer);
        map.addLayer({
            id: "contour-labels",
            type: "symbol",
            source: "contours",
            "source-layer": "contours",
            filter: [">", ["get", "level"], 0],
            layout: {
                "symbol-placement": "line",
                "text-field": contourLabelField(),
                "text-font": ["Noto Sans Regular"],
                "text-size": 9.5,
                "symbol-spacing": 350,
            },
            paint: {
                "text-color": t.contourLabelText,
                "text-halo-color": t.contourLabelHalo,
                "text-halo-width": 1.2,
            },
        // Labels are symbols: under the water and road fills they would
        // simply be painted over. The first symbol is only a starting
        // point; placeContourLabels pins them under the promoted
        // basemap labels whichever way the header raced the promote.
        }, firstSymbolLayerId());
        placeContourLabels();
    } catch (e) {
        // Contours are enhancement, never load-bearing; a failure
        // here must not take the map down with it.
        console.warn("Contour layer setup failed: " + e.message);
    }
}

// Resolve the color a route appears as on the map, in priority order:
//   1. dashed_relations[id].colors[0], explicit dash colors beat anything
//   2. routeInfo.colour, from OSM `colour` tag or relation_colors override
//   3. CONFIG.defaultTrailColor
// Only a route-mode relation's lanes wear this color; a
// difficulty-mode relation's ways draw in their rating's color
// (laneKeyMeta).
function effectiveRouteColor(routeInfo) {
    if (!routeInfo) return CONFIG.defaultTrailColor;
    if (Array.isArray(routeInfo.dashColors) && routeInfo.dashColors.length > 0) {
        return routeInfo.dashColors[0];
    }
    if (routeInfo.colour) return routeInfo.colour;
    return CONFIG.defaultTrailColor;
}

// A route's own continuation arrow: its color on the map, or for a
// difficulty-mode relation, whose color is not on the map, the rating
// of the way it continues (stamped by stampClipEndpointWays), in the
// unrated look for an unrated way. Its halo's job is to lift the arrow
// off the basemap, so, like the trail casing and the highlight outline,
// it contrasts the BASEMAP via the color scheme (mapPaintTokens
// arrowHalo): dark on the light basemap, light on the dark one.
//
// An end that two or more differently colored lines share gets none of
// these. It gets one neutral arrow from the clip-arrow-shared layer
// (sharedClipArrowFilter), because any one route's color would speak
// for that route alone. Until 2026-Nov-12 every route drew its own
// arrow there in translucent black, stacked to 60%: it read as a
// dimmed arrow, and the stacked arrows, which then differed in size,
// left a ghost edge.
function clipArrowIconColor(routeId, routeInfo) {
    return isRouteMode(routeId)
        ? effectiveRouteColor(routeInfo)
        : ratingMatchExpr(difficultyColor);
}

// Which endpoints the shared arrow covers: those where two or more
// visible lines end (visible_lanes, stampClipEndpointVisibleCounts).
function sharedClipArrowFilter() {
    return [">=", ["get", "visible_lanes"], 2];
}

// Which endpoints a route's own arrow layer covers. With no highlight,
// its endpoints that are not shared. Under a highlight the shared arrow
// is hidden and the arrows that stay are the lifted line's own, so the
// layer takes every one of its endpoints, in its own color.
function routeClipArrowFilter(routeId, dim) {
    const own = ["in", `|${routeId}|`, ["get", "route_ids_str"]];
    return dim ? own : ["all", own, ["!", sharedClipArrowFilter()]];
}

// Whether a color key is a rated one: a level of the map's scale
// ("0".."5") or a freeride twin ("0f".."5f").
function isRatedKey(key) {
    return typeof key === "string" && SCHEME_KEYS.has(key);
}

function isFreerideKey(key) {
    return isRatedKey(key) && SCHEME_KEYS.get(key).freeride;
}

// A color key's color, for the lane layer's per-key look
// (laneKeyMeta); a freeride key shares its plain rating's color.
function difficultyColor(key) {
    return isRatedKey(key) ? SCHEME_KEYS.get(key).def.color : CONFIG.defaultTrailColor;
}

// A way's color key from its tags: its level ("3"), with the freeride
// suffix on an IMBA map when mtb:type names freeride (the `freeride`
// flag the fetch writes; custom routes carry none), or "" for an
// unrated way. A value off the scale counts as unrated, since that is
// how the map draws it (laneKeyMeta, ratingMatchExpr). An unrated
// freeride way stays "": there is no symbol to put in the pill.
function wayKey(props) {
    const level = aspectLevel(TECH_ASPECT, props[TECH_ASPECT.prop]);
    if (!level) return "";
    if (SCHEME.freeride && props.freeride === true) {
        return level + FREERIDE_KEY_SUFFIX;
    }
    return level;
}

// The unrated look as a routeSwatchModel-shaped object, so a key row or
// the chip draws unrated ways the way the lanes do (laneKeyMeta's
// default_trail_color, dash and cap).
function unratedSwatchModel() {
    return {
        color: CONFIG.defaultTrailColor,
        dashed: Array.isArray(CONFIG.defaultTrailDash) ? CONFIG.defaultTrailDash : null,
        dashCap: CONFIG.defaultTrailCap || null,
        dashColors: null,
    };
}

// The rating lane key of a trails.geojson feature's way under the
// current visibility: its rating ("" when unrated) while any visible
// parent is difficulty mode, else null (the way has no rating lane,
// whatever route lanes it draws). Every difficulty parent agrees on
// the key, since the rating is a way tag. For what is built from
// routesData (the labels), which must bucket a way exactly as
// laneFeaturesByMode does.
function featureColorKey(props) {
    if (!wayParents(props).some((id) => visibleRoutes.has(id) && !isRouteMode(id))) return null;
    return wayKey(props);
}

// Whether a lane's color key is a rating lane's ("0".."5", "0f".."5f",
// or "" for unrated) rather than a route-mode relation's id.
function isRatingKey(key) {
    return key === "" || isRatedKey(key);
}

// The look of a rating's ways as a routeSwatchModel-shaped object, so
// the key row, the chip, the finder mark and the popup all draw a
// rating the way laneKeyMeta draws its lanes: the scheme's palette, or
// the unrated look.
function keyLook(key) {
    if (isRatedKey(key)) {
        return { color: difficultyColor(key), dashed: null, dashCap: null, dashColors: null };
    }
    return unratedSwatchModel();
}

// The name a rider reads for a rating key, as on the trailhead signs,
// or "Unrated". A freeride key reads as its plain rating; its pill
// glyph is what says freeride. One name serves everywhere (the popup,
// the finder, the key card, its chip, and the Options key strip): no
// scheme level has a short form, since ITRS asks that its names not be
// shortened and the IMBA names fit as they are.
function keyName(key) {
    return isRatedKey(key) ? SCHEME_KEYS.get(key).def.name : "Unrated";
}

// Rating keys in the key's order: easiest first, each freeride key
// after its plain rating, then unrated last, where a curator reads it
// as the data still to tag.
function sortColorKeys(keys) {
    const list = [...keys];
    const ratings = [...SCHEME_KEYS.keys()].filter((r) => list.includes(r));
    return ratings.concat(list.includes("") ? [""] : []);
}

// Length of a LineString in meters, by the equirectangular
// approximation: across one way its error is far below anything a
// displayed distance rounds to.
function lineLengthMeters(coords) {
    let len = 0;
    for (let i = 1; i < coords.length; i++) {
        const dx = (coords[i][0] - coords[i - 1][0]) * Math.cos(coords[i][1] * Math.PI / 180);
        len += Math.hypot(dx, coords[i][1] - coords[i - 1][1]);
    }
    return len * _LAT_M_PER_DEG;
}

// Length of one lane graph edge (an object or its id in laneGraph) in
// meters, measured along its centerline, which the plugin keeps as a
// flat Mercator polyline. The unnamed-way popup reports this: the
// stretch its tap lift marks.
function edgeLengthMeters(edge) {
    const e = typeof edge === "number" ? laneGraph && laneGraph.edges[edge] : edge;
    if (!e || !e.coords) return 0;
    const L = window.maplibreLanes;
    const coords = [];
    for (let i = 0; i + 1 < e.coords.length; i += 2) {
        coords.push(L.mercatorToLngLat(e.coords[i], e.coords[i + 1]));
    }
    return lineLengthMeters(coords);
}

// The way facts a tap's section holds uniform: what the lanes draw. A
// tap's section (trailSection) ends where one of them changes, so the
// lit stretch is one piece of lane as the eye sees it: the one-way
// flag (the arrows) and the rating the lanes are colored by (the lane
// key: the level, with its freeride pill on an IMBA map). Before this
// the section was the whole connected name: Early Riser at Copper
// Harbor lit end to end while the popup named the tapped stretch's
// rating, which changes every few hundred meters along it
// (2026-Nov-01; Zueg's at NTN Marquette the same under IMBA). A fact
// the popup states that is not held uniform here, bike-only access,
// reads "Varies" when the section mixes it (sectionValue).
//
// Each fact is read as the lanes read it, not as tagged: oneway=no and
// no oneway tag both draw no arrows, and an off-scale rating draws
// Unrated like a missing one (aspectLevel), so neither pair may end a
// section. Built once per walk; sectionEdges visits every port of
// every edge of the name.
function sectionFactReaders() {
    const arrows = (v) => v === "yes" || v === "reversible";
    const readers = [["oneway", arrows],
        [TECH_ASPECT.prop, (v) => aspectLevel(TECH_ASPECT, v)]];
    if (SCHEME.freeride) readers.push(["freeride", (v) => v === true]);
    return readers;
}

function sectionFacts(props, readers = sectionFactReaders()) {
    return JSON.stringify(readers.map(([prop, read]) => read(props[prop])));
}

// The edges of one connected run through `graph` that holds edgeId,
// stepping through nodes onto edges with the same trail_name and, with
// `facts`, the same sectionFactReaders. The graph splits a way wherever
// its lanes or uniform facts change, so one named stretch is often
// several edges; a shared way is one edge whatever its lanes, so a sum
// over the set counts each way once.
function sectionEdges(graph, edgeId, facts) {
    const startProps = graph.edges[edgeId].properties || {};
    const name = startProps.trail_name || "";
    const readers = facts ? sectionFactReaders() : null;
    const startFacts = facts ? sectionFacts(startProps, readers) : null;
    const edges = new Set([edgeId]);
    const stack = [edgeId];
    while (stack.length) {
        const e = graph.edges[stack.pop()];
        for (const n of [e.a, e.b]) {
            for (const p of graph.nodes[n].ports) {
                if (edges.has(p.edge)) continue;
                const props = graph.edges[p.edge].properties || {};
                if ((props.trail_name || "") !== name) continue;
                if (facts && sectionFacts(props, readers) !== startFacts) continue;
                edges.add(p.edge);
                stack.push(p.edge);
            }
        }
    }
    return edges;
}

// The contiguous section of the named trail under a tap: what the tap
// popup measures and its lift lights. A name can run in stretches that
// never meet (DRvG's Casey Road), and the rider touched one of them;
// and a rating or the one-way flag can change mid-name, which the
// popup reports for the tapped edge alone, so the section stops there
// too (sectionFactReaders). `facts: false` walks the whole connected
// name instead, for the on-trail glow, whose chip names the trail and
// nothing else. Null for an unnamed edge or a missing graph.
function trailSection(edgeId, graph = laneGraph, { facts = true } = {}) {
    const start = graph && graph.edges[edgeId];
    const name = start ? ((start.properties || {}).trail_name || "") : "";
    if (!name) return null;
    const edges = sectionEdges(graph, edgeId, facts);
    let lengthM = 0;
    for (const id of edges) lengthM += edgeLengthMeters(graph.edges[id]);
    return { name, edges, lengthM };
}

// One value of a way fact across a set of graph edges, or undefined
// when they disagree, so a popup row can say "Varies" instead of
// stating the tapped way's value for a glow that spans others. `read`
// maps a raw property to what the row compares (a rating's level).
function sectionValue(edges, prop, read = (v) => v, graph = laneGraph) {
    let first, seen = false;
    for (const id of edges) {
        const v = read((graph.edges[id].properties || {})[prop]);
        if (!seen) { first = v; seen = true; } else if (v !== first) return undefined;
    }
    return first;
}

// Whether the map's edge cut this section short, the per-section twin
// of isTruncatedTrail. A clip endpoint is the first or last vertex of a
// clipped trail feature (stampClipEndpointWays), and a feature's end is
// always a graph node, so a cut lands on a node where the section
// stops: a node holding exactly one of the section's edge ends. Only
// those ends are checked, because the name continuing through a node
// means nothing was cut from this section there. The endpoint and the
// node agree to a few centimeters (6 to 25 mm on NTN Marquette,
// measured 2026-09-30), rounding in the plugin's 1e-7 degree node snap
// and the Mercator round trip, so the 2 m tolerance absorbs that with
// room to spare.
const SECTION_CLIP_TOLERANCE_M = 2;
function isTruncatedSection(section, graph = laneGraph) {
    if (!section || !graph || !isTruncatedTrail(section.name)) return false;
    const ends = new Map();
    for (const id of section.edges) {
        const e = graph.edges[id];
        for (const n of [e.a, e.b]) ends.set(n, (ends.get(n) || 0) + 1);
    }
    const L = window.maplibreLanes;
    const cuts = clipEndpointsData.features
        .filter((ep) => ep.properties.trail_name === section.name)
        .map((ep) => ep.geometry.coordinates);
    for (const [n, k] of ends) {
        if (k !== 1) continue;
        const node = graph.nodes[n];
        const at = L.mercatorToLngLat(node.x, node.y);
        if (cuts.some((c) => lineLengthMeters([at, c]) <= SECTION_CLIP_TOLERANCE_M)) return true;
    }
    return false;
}

// Maps with rating lanes: rating key -> meters of visible way under a
// visible difficulty-mode parent, each shared way counted once, so the
// rating rows sum to the visible difficulty-mode network. The route
// lanes' features are skipped: a route row sums its own relation
// (routeStatsText). Reads the lane plugin's input for the current
// visibility pass (difficultyVisibleFeatures), so the key, the chip and
// the map agree on what is visible. That input exists before anything
// asks: init awaits loadTrails, which starts the lane renderer, before
// the first visibility pass runs. Only keys with visible length are
// present. Cached against the feature array, which refreshLaneGraph
// replaces on every visibility pass.
let _ratingLengthsCache = null;  // { features, lengths }
function ratingLengths() {
    const features = difficultyVisibleFeatures;
    if (!features) return new Map();
    if (_ratingLengthsCache && _ratingLengthsCache.features === features) {
        return _ratingLengthsCache.lengths;
    }
    const lengths = new Map();
    for (const f of features) {
        const key = f.properties.color_key;
        if (!isRatingKey(key)) continue;
        const len = lineLengthMeters(f.geometry.coordinates);
        if (!(len > 0)) continue;
        lengths.set(key, (lengths.get(key) || 0) + len);
    }
    _ratingLengthsCache = { features, lengths };
    return lengths;
}

// The rating keys the key lists right now: every rating with visible
// length, in sortColorKeys order. Empty on a map with no rating lanes.
function keyRatings() {
    return sortColorKeys(ratingLengths().keys());
}

// ============================================================
// Proximity filtering helpers
// ============================================================
// Distance (meters) from the nearest visible trail within which a
// trail_marker or feature POI is allowed to render. Features tagged
// `tourism=attraction` in OSM often sit 10-50 m off the trail (scenic
// viewpoints, old structures, named rocks), 50 m is a permissive
// default that surfaces them while still filtering out incidental
// bbox POIs that aren't actually trail-adjacent. Configurable per-map
// via the `poi_proximity_m` YAML key.
const POI_PROXIMITY_METERS = CONFIG.poiProximityMeters ?? 50;

// Wider proximity threshold for amenity POIs (toilets, drinking
// water). These are utility points a rider will deliberately detour
// for, and they're commonly placed at trailheads or parking lots
// that sit further than POI_PROXIMITY_METERS off the trail polyline
// itself. 500 m ≈ a 5-7 minute walk, the right ballpark for "still
// useful to know about." Not currently a YAML knob; promote to one
// if multiple curators ask.
const POI_AMENITY_PROXIMITY_METERS = 500;

// Threshold (meters) for "on the highlighted route" during the
// spotlight dim. A highlighted route or rating can run a mile or more,
// and POIs are hand-placed or geocoded rather than snapped to the
// line, so a 10 m threshold clipped real trailside POIs, a
// parking area set back from the road, a feature a few paces off the
// tread, to "dimmed" even though they plainly belong to the
// highlight. 50 m keeps the spotlight meaningfully selective
// (adjacent trails and far-side amenities still dim) without
// punishing ordinary placement slop along a route that length. Not
// user-configurable; this is a UI polish knob, not a data-visibility
// knob like POI_PROXIMITY_METERS.
const HIGHLIGHT_POI_PROXIMITY_METERS = 50;

// Where the nearest point to (px, py) falls on segment a-b, as t in
// [0, 1] along it, in a local flat-earth frame whose longitudes are
// scaled by cosLat (segmentCosLat). A bare number, not an object:
// pointToSegmentDistance calls it once per segment in the proximity
// walks.
function projectToSegment(px, py, ax, ay, bx, by, cosLat) {
    const dx = (bx - ax) * cosLat;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    return lenSq > 0
        ? Math.max(0, Math.min(1, ((px - ax) * cosLat * dx + (py - ay) * dy) / lenSq))
        : 0;
}

function segmentCosLat(py, ay, by) {
    return Math.cos(((py + ay + by) / 3) * Math.PI / 180);
}

function pointToSegmentDistance(px, py, ax, ay, bx, by) {
    const cosLat = segmentCosLat(py, ay, by);
    const t = projectToSegment(px, py, ax, ay, bx, by, cosLat);
    const projX = (ax + t * (bx - ax) - px) * cosLat;
    const projY = ay + t * (by - ay) - py;
    return Math.sqrt(projX * projX + projY * projY) * _LAT_M_PER_DEG;
}

// The segment walk behind nearestTrail, for a point that moves (a GPS
// fix) and so cannot use the per-point table minDistanceToFeatures
// reads: the nearest segment of every routesData feature
// `predicate(props)` accepts. Returns {feature, distM, a, b} with the
// segment's endpoints, or null when no segment was walked.
// MultiLineString parts are walked in place rather than flattened, and
// the winner is only recorded, not boxed, until the walk ends, since
// this runs on every fix. It stops at an exact hit, the one distance
// nothing can beat.
function nearestFeatureSegment(lng, lat, predicate) {
    let minDist = Infinity;
    let bestF = null, bestCoords = null, bestI = -1;
    outer:
    for (const f of routesData.features) {
        if (!predicate(f.properties)) continue;
        const parts = f.geometry.type === "LineString"
            ? [f.geometry.coordinates]
            : f.geometry.coordinates;
        for (const coords of parts) {
            for (let i = 0; i < coords.length - 1; i++) {
                const d = pointToSegmentDistance(lng, lat,
                    coords[i][0], coords[i][1],
                    coords[i + 1][0], coords[i + 1][1]);
                if (d < minDist) {
                    minDist = d;
                    bestF = f;
                    bestCoords = coords;
                    bestI = i;
                    if (d === 0) break outer;
                }
            }
        }
    }
    if (!bestF) return null;
    return { feature: bestF, distM: minDist, a: bestCoords[bestI], b: bestCoords[bestI + 1] };
}

// The widest proximity question any caller of minDistanceToFeatures
// asks: every caller compares the answer against one of these
// thresholds, never uses the distance itself, so a feature farther
// than this can never change an answer.
const NEAR_FEATURES_CAP_M = Math.max(POI_PROXIMITY_METERS,
    POI_AMENITY_PROXIMITY_METERS, HIGHLIGHT_POI_PROXIMITY_METERS);

// Per point ("lng,lat", as markers, poisData and poiIndex hand it in):
// every routesData feature within NEAR_FEATURES_CAP_M, with its
// distance. The POIs never move and routesData is fixed once loaded,
// yet every visibility change and highlight asked each POI the same
// question two or three times, each a walk of every segment on the
// map (about 40% of a season flip on NTN). One walk per point, on its
// first question, leaves a handful of features to filter by the
// predicate of the moment. Keyed by routesData too, so a reload of the
// data can never answer from the old one.
let _nearFeatures = new Map();
let _nearFeaturesData = null;

function nearFeatures(lng, lat) {
    if (_nearFeaturesData !== routesData) {
        _nearFeatures = new Map();
        _nearFeaturesData = routesData;
    }
    const k = lng + "," + lat;
    let near = _nearFeatures.get(k);
    if (near) return near;
    near = [];
    for (const f of routesData.features) {
        const parts = f.geometry.type === "LineString"
            ? [f.geometry.coordinates]
            : f.geometry.coordinates;
        let best = Infinity;
        for (const coords of parts) {
            for (let i = 0; i < coords.length - 1; i++) {
                const d = pointToSegmentDistance(lng, lat,
                    coords[i][0], coords[i][1],
                    coords[i + 1][0], coords[i + 1][1]);
                if (d < best) best = d;
            }
        }
        if (best <= NEAR_FEATURES_CAP_M) near.push({ feature: f, distM: best });
    }
    _nearFeatures.set(k, near);
    return near;
}

// Min distance (meters) from (lng, lat) to the line geometry of every
// routesData feature `predicate(props)` accepts, exact up to
// NEAR_FEATURES_CAP_M and Infinity beyond it (see nearFeatures). A
// caller that needs a distance past the cap, or the nearest point,
// walks with nearestFeatureSegment instead, as nearestTrail does.
function minDistanceToFeatures(lng, lat, predicate) {
    let min = Infinity;
    for (const n of nearFeatures(lng, lat)) {
        if (n.distM < min && predicate(n.feature.properties)) min = n.distM;
    }
    return min;
}

function isVisibleTrail(props) {
    return visibleRoutes.has(props.route_id);
}

function distanceToVisibleTrails(lng, lat) {
    if (!routesData) return Infinity;
    return minDistanceToFeatures(lng, lat, isVisibleTrail);
}

// The nearest feature `predicate(props)` accepts, as {feature, distM,
// point}, where point is the nearest [lng, lat] on that feature's
// centerline, or null. The foot point is projected for the one winning
// segment only, so the walk stays as cheap as the POI proximity pass.
function nearestTrail(lng, lat, predicate) {
    if (!routesData) return null;
    const best = nearestFeatureSegment(lng, lat, predicate);
    if (!best) return null;
    const [ax, ay] = best.a;
    const [bx, by] = best.b;
    const t = projectToSegment(lng, lat, ax, ay, bx, by, segmentCosLat(lat, ay, by));
    return {
        feature: best.feature,
        distM: best.distM,
        point: [ax + t * (bx - ax), ay + t * (by - ay)],
    };
}

// Centerlines, not lanes: on a routes map the lanes are offset into a
// bundle beside the way, so the way itself is what the rider is on.
// Visible is the POI proximity predicate, so a hidden bucket (winter
// off) never names a trail the map does not draw.
function nearestVisibleTrail(lng, lat) {
    return nearestTrail(lng, lat, isVisibleTrail);
}

// Min distance (meters) from (lng, lat) to the currently-highlighted
// route or color key's line geometry. For a route highlight, any feature
// whose shared_routes includes the highlighted id counts (captures
// shared segments that belong to the route). For a color key, the ways
// it lights (featureColorKey). Returns Infinity when
// no highlight is set or routesData hasn't loaded, callers treat that
// as "too far" and dim the marker.
function distanceToHighlighted(lng, lat) {
    if (!routesData || !highlight) return Infinity;
    return minDistanceToFeatures(lng, lat, (props) => {
        if (highlight.kind === "route") {
            return wayParents(props).includes(highlight.key);
        }
        if (highlight.kind === "rating") {
            // A color key spans routes the rider may have hidden, and
            // only the ways on the map are highlighted (featureColorKey
            // is null for a way with no visible parent).
            return featureColorKey(props) === highlight.key;
        }
        return false;
    });
}

// Elements + CSS properties that carry a marker type's own color,
// keyed by POI_MARKER_ARRAYS's type names. Driven off the marker's
// existing CSS (see the "On-map POI markers" block in style.css) so
// curator-configured colors (--parking-color etc, set by the
// setPoiColorVars IIFE above) recolor correctly with no hex values
// duplicated here. `sel: null` targets the marker's own root element;
// any other value is a selector run against that root.
const MARKER_DIM_TARGETS = {
    // Two DOM shapes here (marker_shape): box / pill / circle paint
    // the root element, diamond paints an SVG inside it. Entries whose
    // selector finds nothing are skipped, so one spec covers both.
    trail_marker:           [{ sel: null, props: ["backgroundColor", "borderColor", "color"] },
                              { sel: ".trail-marker-shape", props: ["fill", "stroke"] },
                              { sel: ".trail-marker-letter", props: ["fill"] }],
    parking:                [{ sel: null, props: ["backgroundColor", "borderColor", "color"] }],
    trailhead:              [{ sel: null, props: ["backgroundColor", "borderColor", "color"] }],
    toilet:                 [{ sel: null, props: ["backgroundColor", "borderColor"] },
                              { sel: "svg", props: ["fill"] }],
    drinking_water:         [{ sel: null, props: ["backgroundColor", "borderColor"] },
                              { sel: "svg", props: ["fill"] }],
    bicycle_repair_station: [{ sel: null, props: ["backgroundColor", "borderColor"] },
                              { sel: "svg", props: ["fill"] }],
    hub: [
        { sel: ".hub-marker-shape", props: ["fill", "stroke"] },
        { sel: ".hub-marker-letter", props: ["fill"] },
        { sel: ".hub-marker-label", props: ["color", "textShadow"] },
    ],
    feature: [
        { sel: ".feature-marker-icon", props: ["backgroundColor", "borderColor"] },
        { sel: ".feature-marker-label", props: ["color", "textShadow"] },
    ],
    // A canvas image has no color property to wash, so its filter does
    // the same blend (washMarkerElement).
    exposure: [{ sel: "img", props: ["filter"] }],
};

// Wash every rgb()/rgba() token inside a computed value. Plain color
// properties (backgroundColor, fill, ...) always resolve to a single
// token, but text-shadow's computed form repeats the halo color once
// per offset (see .feature-marker-label / .hub-marker-label in
// style.css), so a single washDim() call can't touch it directly.
function washCssColorTokens(computedValue) {
    return computedValue.replace(/rgba?\([^)]*\)/g, (token) => washDim(token));
}

// Fully transparent values must be skipped, not washed: washDim()
// resolves colors through parseColorRgb(), which drops the alpha
// channel, so washing e.g. "rgba(0, 0, 0, 0)" (a computed default for
// "no background set") would paint solid black where nothing should
// render at all.
function isVisibleCssColor(value) {
    if (!value || value === "none") return false;
    const m = value.match(/^rgba?\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)$/);
    return !m || parseFloat(m[1]) > 0;
}

// Recolor one marker's chip/label parts toward the spotlight wash
// instead of fading them. Mirrors the lesson from the name-label dim
// (see labelDimExpr): fading opacity lets the basemap show through a
// "dimmed" icon, which reads as a rendering glitch rather than a
// deliberate recede. Resolved colors are cached per marker element
// the first time it's dimmed, createPoiMarkers never restyles a
// marker's DOM after building it, so repeated highlight changes just
// swap between two known strings instead of re-parsing colors every
// time.
//
// Undimming puts back the part's own inline value (usually none)
// rather than the resolved bright color: several of these colors come
// from the stylesheet's per-scheme tokens, and a resolved value
// written inline would outrank them and pin the marker to the scheme
// it was first dimmed in. The dim strings are scheme-bound for the
// same reason, so a scheme switch drops the cache
// (resetMarkerDimForScheme).
//
// The cache must NOT be built while rootEl is detached from the
// document: a POI category that starts hidden (no default_visible
// entry) exists in the DOM but isn't .addTo(map)'d yet, and
// updateTrailDisplay() (which every visibility change routes through)
// calls applyDimState() BEFORE updateMarkerProximity() attaches
// newly-shown markers. getComputedStyle() on a detached element
// resolves color properties to "", which isVisibleCssColor() reads as
// "nothing to dim" - caching that would permanently lock the marker
// out of the wash even after it's mounted. Skipping (rather than
// caching an empty result) lets the next call, once mounted, build
// the real cache.
const _markerDimCache = new WeakMap();
function washMarkerElement(rootEl, type, dimmed) {
    const spec = MARKER_DIM_TARGETS[type];
    if (!spec) return;
    let cached = _markerDimCache.get(rootEl);
    if (!cached) {
        // Never dimmed: nothing to put back.
        if (!dimmed || !rootEl.isConnected) return;
        cached = [];
        for (const { sel, props } of spec) {
            const el = sel ? rootEl.querySelector(sel) : rootEl;
            if (!el) continue;
            const cs = getComputedStyle(el);
            for (const prop of props) {
                const bright = cs[prop];
                let dim;
                if (prop === "filter") {
                    // brightness(k) multiplies each channel by k, which is
                    // washDim's black-over-color blend per pixel.
                    dim = `brightness(${1 - SCRIM_OPACITY})`;
                } else if (prop === "textShadow") {
                    dim = washCssColorTokens(bright);
                } else {
                    if (!isVisibleCssColor(bright)) continue;
                    dim = washDim(bright);
                }
                cached.push({ el, prop, own: el.style[prop], dim });
            }
        }
        _markerDimCache.set(rootEl, cached);
    }
    for (const { el, prop, own, dim } of cached) {
        el.style[prop] = dimmed ? dim : own;
    }
}

// A scheme switch changes the colors the dim strings were washed from.
// Undim every cached marker first, so the rebuild resolves the new
// scheme's own colors and not the old scheme's dim, then dim again.
function resetMarkerDimForScheme() {
    for (const arr of Object.values(POI_MARKER_ARRAYS)) {
        for (const marker of arr) {
            const rootEl = marker.getElement();
            const cached = _markerDimCache.get(rootEl);
            if (!cached) continue;
            for (const { el, prop, own } of cached) el.style[prop] = own;
            _markerDimCache.delete(rootEl);
        }
    }
    updateMarkerDimState();
}

// Recolor markers that aren't adjacent to the highlighted route or rating
// via washMarkerElement() above, rather than fading their opacity.
// User-location markers are never enumerated here, so they never dim.
// Safe to call repeatedly.
function updateMarkerDimState() {
    const active = highlight != null;
    for (const [type, arr] of Object.entries(POI_MARKER_ARRAYS)) {
        // Event POIs keep full brightness; they are not part of the dim pass.
        if (type === "event") continue;
        for (const marker of arr) {
            let dimmed = false;
            if (active) {
                const { lng, lat } = marker.getLngLat();
                dimmed = distanceToHighlighted(lng, lat) > HIGHLIGHT_POI_PROXIMITY_METERS;
            }
            washMarkerElement(marker.getElement(), type, dimmed);
        }
    }
}

// Paint a segmented row (a radiogroup of .opt-segmented-btn) with the
// segment whose data-value is `value` checked and every other one not.
function setSegmentedChecked(buttons, value) {
    for (const b of buttons) {
        b.setAttribute("aria-checked", b.dataset.value === value ? "true" : "false");
    }
}

// Paint a binary toggle row's state. aria-checked on the pill is the
// accessible truth, and it also picks which of the pill's two words
// gets the accent fill (see .opt-toggle-pill in style.css). data-on
// mirrors it onto the row because the off-state visuals (slashed
// swatch, dimmed label, faded key strip) are row-level, and isOn()
// reads it back. The mirror is a data attribute rather than
// aria-pressed: the row is a role-less div, where aria-pressed is
// invalid and risks being announced alongside the pill's own state.
// Same reasoning as the Labels row's data-multi-off.
function setRowToggleState(row, isOn) {
    if (!row) return;
    row.setAttribute("data-on", isOn ? "true" : "false");
    const pill = row.querySelector(".opt-toggle-pill");
    if (pill) pill.setAttribute("aria-checked", isOn ? "true" : "false");
}

// Deferred, coalescing wrapper for updateMarkerProximity(), the POI
// analog of applyVisibilityChange's deferred half: a proximity-gated
// POI toggle paid 115-151 ms of scanning inside its click handler
// (distanceToVisibleTrails is O(markers x trail segments)), the worst
// remaining interaction class once season toggles were deferred. The
// row state flip has already happened by the time a toggle handler
// calls this, so the control responds in the tap's own frame and the
// scan lands in a task right after that frame paints (rAF alone runs
// before the frame presents; see applyVisibilityChange). The scan
// reads toggle state (data-on) and visibleRoutes at run time, so
// back-to-back toggles coalesce into one pass over the final state.
let _markerProximityPending = false;

function scheduleMarkerProximityUpdate() {
    if (_markerProximityPending) return;
    _markerProximityPending = true;
    requestAnimationFrame(() => {
        setTimeout(() => {
            if (!_markerProximityPending) return;
            _markerProximityPending = false;
            updateMarkerProximity();
        }, 0);
    });
}

function updateMarkerProximity() {
    // A synchronous run (boot, visibility refresh) makes any queued
    // deferred pass redundant; absorb it.
    _markerProximityPending = false;
    // Toggle rows mirror their switch's state onto the row as data-on
    // (see setRowToggleState). Trail markers (guideposts + emergency
    // access points) share the single "Markers" toggle.
    const isOn = (id) => {
        const row = document.getElementById(id);
        return !!row && row.getAttribute("data-on") === "true";
    };

    // Only flip markers whose mounted state actually changes (marker._map
    // is the mounted test, as in _isPoiCurrentlyVisible): Marker.addTo
    // starts with remove(), which closes a bound popup and re-enters the
    // element into the DOM, replaying a highlight's arrival pulse.
    const filterMarkers = (markers, on, threshold) => {
        if (!on) return;
        for (const marker of markers) {
            const { lng, lat } = marker.getLngLat();
            const dist = distanceToVisibleTrails(lng, lat);
            if (dist <= threshold) {
                if (!marker._map) marker.addTo(map);
            } else if (marker._map) {
                marker.remove();
            }
        }
    };

    for (const type of _PROXIMITY_TYPES) {
        const t = POI_TYPES[type];
        filterMarkers(t.markers, isOn(t.toggleRowId), _proximityThresholdForType(type));
    }

    // Markers are obstacles for the decoration placer (gatherObstacles
    // walks every POI marker array). When any marker is added/removed
    // here, recompute the decorations so arrows/diamonds/labels skip
    // the new POI footprints (or reclaim space when a marker drops).
    invalidateObstaclesCache();
    if (map && map.getSource("trail-decorations")) {
        updateDecorationsSource();
    }
    // A marker mounted here under an active highlight has not been
    // washed: washMarkerElement skips elements that are not in the
    // document yet, and the dim pass ran when the highlight was set.
    // Turning a row on mid-highlight brought its markers up at full
    // brightness (chaos review, 2026-Nov-02).
    if (highlight != null) updateMarkerDimState();

    // Re-evaluate the proximity-gated toggle rows (Markers, Features,
    // Toilets, Drinking water, Bicycle repair). If the visible-routes
    // set leaves zero of a type within its proximity threshold of any
    // trail, that toggle is a dead control, hide its row. The row comes back the
    // moment a route change brings a near-trail member into scope.
    updatePoiToggleVisibility();
}

// True iff at least one POI of the given type is within `threshold`
// meters of a currently-visible trail. Independent of the toggle's
// data-on state (we ask "would anything show if it were on?",
// not "is anything showing now?"). Used by
// updatePoiToggleVisibility() to decide which proximity-gated
// toggle rows to render.
function hasVisibleProximityPois(poiType, threshold) {
    if (!poisData || !routesData) return false;
    for (const f of poisData.features) {
        if (f.properties.poi_type !== poiType) continue;
        const [lng, lat] = f.geometry.coordinates;
        if (distanceToVisibleTrails(lng, lat) <= threshold) {
            return true;
        }
    }
    return false;
}

// Show/hide each proximity-gated POI toggle (Markers, Features,
// Toilets, Drinking water, Bicycle repair) based on (a) its YAML
// show_* gate and
// (b) whether the proximity filter would currently let any of that
// type render at the per-type threshold. Called on initial POI load
// and after every route-visibility change. The toggle row is
// `.hidden` when dead so the Options list collapses cleanly;
// persisted row state is untouched, so toggling a
// category back on once a near-trail POI of that type reappears
// just works.
//
// Why Markers are in this list (subtle): trail-marker render is
// proximity-filtered at the layer level (see updateMarkerProximity),
// so a marker tagged in OSM well off the trail line, typical for
// guideposts at parking-area signs or trail-entrance posts placed
// outside the bbox-tight trail polyline, never renders at the
// default 50 m threshold even when the toggle is on. Without this
// entry the toggle row stayed visible regardless, creating a
// chicken-and-egg trap: data exists → row shown → tap toggles on →
// nothing on the map. Now the row tracks whether any marker is
// currently in scope; out-of-scope markers hide the row.
function updatePoiToggleVisibility() {
    for (const type of _PROXIMITY_TYPES) {
        const t = POI_TYPES[type];
        const btn = document.getElementById(t.toggleRowId);
        if (!btn) continue;
        // Curator-forced layers: wirePeekToggle already hid this row and
        // skipped the click wiring (the rider gets no off affordance).
        // Keep it hidden, re-revealing it on a proximity pass would
        // resurrect a dead, unclickable control. The layer itself stays
        // visible via the data-on default + proximity filter,
        // independent of the row. See isForcedVisible / wirePeekToggle.
        if (isForcedVisible(t.defaultVisibleName)) {
            btn.classList.add("hidden");
            continue;
        }
        const show = CONFIG[t.showGate]
            && hasVisibleProximityPois(type, _proximityThresholdForType(type));
        btn.classList.toggle("hidden", !show);
    }
}

// ============================================================
// Helper: dash properties
// ============================================================
function isDashed(routeInfo) {
    return !!routeInfo.dashed;
}

function getDashPattern(routeInfo) {
    return routeInfo.dashed || [1, 0];
}

function getDashCap(routeInfo) {
    return routeInfo.dashCap || "round";
}

function getDashColors(routeInfo) {
    return routeInfo.dashColors || null;
}

// Normalize a raw CONFIG.routes entry into the {color, dashed, dashCap,
// dashColors, stripes} shape routeSwatchEl expects (CONFIG spells it
// `colour`; effectiveRouteColor also folds in dashColors[0] and the
// default).
function routeSwatchModel(info) {
    return {
        color: effectiveRouteColor(info),
        dashed: Array.isArray(info.dashed) ? info.dashed : null,
        dashCap: info.dashCap || null,
        dashColors: Array.isArray(info.dashColors) ? info.dashColors : null,
        stripes: info.tapeLane ? info.tapeColors : null,
    };
}

// ============================================================
// Trail data loading
// ============================================================

// fetch() with an inactivity timeout. The browser's own network timeout can
// run to a minute or more, and on "reported but dead" cellular a
// request can hang that whole time, leaving an awaiting data loader
// stalled with no error and no UI feedback (blank map, no toast). An
// AbortController bounds the wait so a hung request rejects promptly
// and the caller's catch can surface its "failed to load" toast. A
// cache hit served by the service worker resolves instantly and never
// reaches the timeout, so this only ever bites a genuine network
// stall.
// Headers can arrive and the body then stall (signal lost mid-download),
// so a caller that reads the body passes `read`, which re-arms the abort
// on every chunk: it fires after `ms` with no bytes, never on a slow
// download that keeps progressing. A whole-download deadline would fail
// a healthy map on a weak link, where these files share the line with
// app.js, MapLibre and the tiles. Without `read` only the wait for
// headers is bounded.
async function fetchWithTimeout(resource, ms = 20000, options = {}, read = null) {
    const controller = new AbortController();
    let timer = null;
    const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), ms);
    };
    arm();
    try {
        const resp = await fetch(resource, { ...options, signal: controller.signal });
        return read ? await read(resp, arm) : resp;
    } finally {
        clearTimeout(timer);
    }
}

// Reads the body chunk by chunk so `arm` can restart the inactivity
// timer on each one (see fetchWithTimeout).
async function readJsonOk(resp, arm) {
    if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
    if (!resp.body) return resp.json();
    arm();
    const reader = resp.body.getReader();
    const chunks = [];
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        arm();
    }
    return JSON.parse(await new Blob(chunks).text());
}

// The POI file downloads beside the trails (index.html starts both),
// and its body is read from when loadTrails starts, so the POIs are in
// hand, or failed, by the time loadPOIs asks: it no longer waits for a
// request that only began once the trails were done.
let _poisLoad = null;

function startPoisLoad() {
    const early = window.__poisRequest;
    window.__poisRequest = null;
    const load = early
        ? early.then((r) => readJsonOk(r, window.__poisTimer.arm))
            .finally(window.__poisTimer.done)
        : fetchWithTimeout("pois.geojson", undefined, undefined, readJsonOk);
    // loadPOIs reports a failure. If the trails fail first, boot stops
    // before it asks, and this keeps that from surfacing as an
    // unhandled rejection.
    load.catch(() => {});
    return load;
}

// Names each way's scheduled parents on its features, as a way fact for
// the lane graphs. A schedule reverses the way whichever of its routes
// are drawn, and a graph edge knows only the visible ones, or a rating
// in place of them. Fixed for the page's life, as the schedules are, so
// it is stamped once and not per visibility pass.
//
// Also marks the `oneway` a custom route puts on its own line. It says how
// the route is ridden, not that the trail is one-way. An edge takes its
// facts from the first feature on it, and custom routes come last in the
// file, so where one runs along a mapped way the way's own `oneway`
// stands. Two kinds are left unmarked, and their `oneway` stands for the
// trail's, or their lines would lose their arrows at rest: a route drawn
// by rating, whose lane cannot say which route it is, and one with no say
// at rest.
function stampWayFacts() {
    const scheduled = new Set(Object.keys(CONFIG.directionSchedules || {}));
    for (const { properties: p } of routesData.features) {
        const parents = new Set([p.route_id, ...wayParents(p)].map(String));
        p.sched_routes = [...parents].filter((id) => scheduled.has(id)).sort().join(",");
        if (isDirectedLine(p.route_id) && countsAtRest(p.route_id)) p.oneway_is_routes = true;
    }
}

async function loadTrails() {
    _poisLoad = startPoisLoad();
    if (CONFIG.hasEventShapes) _eventShapesLoad = startEventShapesLoad();
    // trails.geojson is required, if it 404s or fails to parse, the
    // app has nothing to render. Fail loudly with a visible message
    // instead of letting downstream addSource calls die opaquely.
    try {
        // Reuse the request index.html's <head> started at parse time
        // (see the comment there); one-shot, so any later call fetches
        // fresh instead of re-reading a consumed body.
        const early = window.__trailsRequest;
        window.__trailsRequest = null;
        // An index.html from before the timer existed can meet this
        // file (a first visit cut off after the page was cached, then a
        // deploy): it starts the request but has no timer to re-arm.
        // Its own 20 s abort has already been cleared at headers.
        const timer = window.__trailsTimer || { arm() {}, done() {} };
        routesData = early
            ? await early.then((r) => readJsonOk(r, timer.arm))
                .finally(timer.done)
            : await fetchWithTimeout("trails.geojson", undefined, undefined, readJsonOk);
    } catch (e) {
        console.error("loadTrails: trails.geojson failed to load:", e);
        showToast("Map data failed to load. Try reloading the page.");
        // This rejection skips the rest of the style.load pipeline,
        // including the map.once('idle') hide registered there, so hide
        // the bar here, otherwise it lingers under the error toast.
        if (window.__hideMapLoading) window.__hideMapLoading();
        throw e;  // halt init, there's nothing useful to render
    }
    stampWayFacts();

    // Optional sibling file: continuation arrowhead points at bbox-edge
    // endpoints of clipped relations. Build-time flag tells us whether
    // the file actually exists in this build (most maps don't have
    // clipped_relations); skip the fetch entirely when it doesn't, so
    // the network log isn't littered with 404s from an unconditional
    // probe-fetch.
    if (CONFIG.hasClipEndpoints) {
        try {
            clipEndpointsData = await fetchWithTimeout(
                "clip_endpoints.geojson", undefined, undefined, readJsonOk);
        } catch (_) {
            clipEndpointsData = null;
        }
    }

    // Initial visibility from bucket model + persisted state
    rebuildVisibleRoutesSet();
    trailsSourceKey = laneInputsKey();

    // The ways themselves, one feature per route per way. The lanes are
    // not drawn from this source (the lane layer has its own graph); the
    // label blocker is (addLabelBlockLayer).
    map.addSource("trails", {
        type: "geojson",
        data: computeTrailsSourceData(),
    });

    map.addSource(LANE_FEATURES_SOURCE, {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] },
    });
    map.addSource(TAP_LIFT_SOURCE, {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] },
    });
    map.on("moveend", refreshLaneSymbols);
    map.on("zoom", onLaneZoom);
    map.addSource(HERE_LIFT_SOURCE, {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] },
    });
    map.on("zoomend", refreshTapLift);
    map.on("zoomend", refreshHereGlow);
    if (raceDayRouteIds().length) {
        map.addSource(TAPE_SOURCE, {
            type: "geojson",
            data: { type: "FeatureCollection", features: [] },
        });
        map.on("zoomend", refreshRaceDayTape);
    }

    // Decoration source: difficulty symbols as pre-placed points,
    // trail and route names as pre-clipped line features. Placement
    // decisions happen in JS at compute time, so the symbol layers can
    // render with `icon-allow-overlap: true` and skip MapLibre's
    // per-tile collision pipeline. See computeDecorations() for the
    // placement algorithm.
    //
    // Initial data is empty; the first computeDecorations() pass is
    // deferred (idle or a timer, below) so the basemap + trail
    // lines paint immediately and the decoration overlay arrives in
    // the next frame. computeDecorations() is 50-200ms on dense maps
    // (4-pass placement + collision-checked label clipping); pulling
    // it out of the critical path notably tightens time-to-first-paint
    // without changing the final visual outcome.
    map.addSource("trail-decorations", {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] },
    });
    // Open the boot gate and run the first pass. Earlier calls (e.g.
    // setupFloatingChrome's applyVisibilityChange inside style.load)
    // were dropped by the gate, this is the single first pass, off
    // the first-paint critical path. See updateDecorationsSource.
    // Idle waits for every tile in view, hillshade and contour DEM
    // included, which on a weak link is tens of seconds of unlabeled
    // trails; the timer caps that wait while still keeping the pass
    // out of the frames that first draw the trails.
    const openDecorations = () => {
        if (_decorationsReady) return;
        _decorationsReady = true;
        updateDecorationsSource();
    };
    map.once("idle", openDecorations);
    setTimeout(openDecorations, 1500);

    // Continuation arrowheads for clipped relations
    if (clipEndpointsData) {
        stampClipEndpointWays();
        stampClipEndpointVisibleCounts();
        map.addSource("clip-endpoints", {
            type: "geojson",
            data: clipEndpointsData,
        });
    }

    // Add terrain/hillshade (before trails, after basemap)
    if (CONFIG.showTerrain) {
        await addTerrainLayers();
    }

    // Featured routes (event_mode) last so their clip arrows and labels
    // add on top of the background routes'; within each group,
    // alphabetical by name. MapLibre draws layers in addition order, so
    // "added later" means "drawn on top."
    const routes = CONFIG.routes;
    const sortedRoutes = Object.entries(routes)
        .sort(([, a], [, b]) => {
            const aFeat = a.featured ? 1 : 0;
            const bFeat = b.featured ? 1 : 0;
            if (aFeat !== bFeat) return aFeat - bFeat;
            return a.name.localeCompare(b.name);
        });

    // The routes themselves: one custom layer, no per-route line layers.
    // The tap hit-test and the desktop hover ask that layer (queryLane)
    // for the lane, the way's facts and its full route membership.
    initLaneRenderer();

    // Dim-tint, full-viewport black wash, transparent by default.
    // Added here above the lanes, and moved by promoteBasemapLabels to
    // sit above the basemap and its labels, under the lifts and the
    // lanes: a
    // highlight is a lift inside the lane layer, which dims the other
    // lanes itself, so the wash must never cover the lanes. When a
    // route or rating is highlighted, refreshSpotlightDim() sets its
    // opacity to SCRIM_OPACITY so the basemap recedes behind the wash
    // and the lifted lanes read as a spotlight. It stays steady while a menu opens over it (the menu
    // suppresses its own scrim instead, see .has-spotlight in
    // style.css).
    map.addLayer({
        id: "dim-tint",
        type: "background",
        paint: {
            "background-color": "#000",
            // Starts transparent. The wash must change INSTANTLY, and
            // duration:0 is REQUIRED to get that:
            // MapLibre's default paint transition is 300ms, so without it
            // the opacity fades in over ~300ms. On the "tap a search
            // result" path (the menu scrim is removed instantly while the
            // camera flies ~300ms) that fade reads as the background
            // un-dimming then re-dimming during the fly. duration:0 makes
            // the wash an atomic swap with the menu scrim instead of an
            // animation against it (see refreshSpotlightDim).
            "background-opacity": 0,
            "background-opacity-transition": { duration: 0 },
        },
    });

    // Continuation arrowheads at clipped-relation bbox endpoints.
    if (map.getSource("clip-endpoints")) {
        // icon-size and icon-offset, one geometry for every arrow.
        // Clip-continuation arrows use the same arrowhead-with-notch
        // shape as the direction arrows on the lanes (drawArrow's shape)
        // so the visual vocabulary stays consistent. The icon is a
        // signed-distance field (assets/extras/generate_clip_arrow.py)
        // whose 16 px arrowhead sits centered on a 40 px canvas with
        // twice MapLibre's assumed field radius, so a halo width or
        // blur here renders wider than its number.
        //
        // Every arrow has the same edge (CLIP_ARROW_EDGE) and so the
        // same silhouette, and only its fill says what it shows (Steve,
        // 2026-Nov-21): 5.6 px long at z10, 7.3 at z12, 10.4 at z14 and
        // 15.7 at z18, edge included, its back 4.9, 5.9, 7.3 and 10 px
        // past the endpoint. The fill is 8.7 px long per unit of
        // icon-size and the edge adds 2.1. Before that there were three
        // looks (a 2.5 px edge, none on a single-color dashed route,
        // and a ground-toned edge on the shared arrow), sized to match
        // edge included, so the shared arrow, whose edge vanished into
        // the ground, read a third smaller than the rest; this is that
        // smaller size. Sizes and offsets are measured, not derived
        // (headless sweeps, 2026-Nov-12 and 2026-Nov-21).
        const arrowSize = ["interpolate", ["linear"], ["zoom"],
            10, 0.4, 12, 0.6, 14, 0.95, 18, 1.56];
        // Push the arrowhead away from the trail's clipped end so it
        // doesn't crowd the line where it meets the bbox edge. The
        // offset is in icon pixels, times icon-size, in pre-rotation
        // icon space (Y is "up" in the asset's tip-up frame), then
        // rotates with the bearing, so a SMALLER offset leaves the
        // arrow further out along the trail's continuation. It scales
        // with the icon while the edge and the lane's end do not, hence
        // a stop per zoom.
        const arrowOffset = ["interpolate", ["linear"], ["zoom"],
            10, ["literal", [0, 2.7]], 12, ["literal", [0, 5.6]],
            14, ["literal", [0, 8.1]], 18, ["literal", [0, 9.5]]];
        for (const [routeId, routeInfo] of sortedRoutes) {
            // Colors and which endpoints this layer covers: see
            // clipArrowIconColor.
            const iconCol = clipArrowIconColor(routeId, routeInfo);
            const haloCol = mapPaintTokens().arrowHalo;
            // Every route's arrow wears the edge, also a route's whose
            // lanes draw with no casing (dashDrawsBare). The edge is there to lift the arrow off
            // the basemap, as the casing lifts a trail, and a pale
            // route's arrow needs it whether or not its dashes can
            // carry a casing. Those arrows drew bare from 2026-Oct-01,
            // when the edge was 2.5 px and made the arrowhead read as a
            // different object from its dashes; at 1 px it does not
            // (Steve, 2026-Nov-21).
            const layout = {
                "icon-image": "clip-arrow",
                "icon-rotate": ["get", "bearing"],
                "icon-rotation-alignment": "map",
                "icon-anchor": "bottom",
                "icon-allow-overlap": true,
                "icon-ignore-placement": true,
            };
            const size = arrowSize;
            const offset = arrowOffset;
            // The lift's glow for this arrow: the same icon in the lift's
            // yellow under the arrow, with a halo as wide as the lane
            // halo's reach and a blur for its soft edge, the arrow's twin
            // of the lane halo. Shown only while the arrow is the lift's
            // (updateClipArrowsDim). The field is twice MapLibre's so
            // the halo has room before it clamps
            // (CLIP_ARROW_GLOW_HALO).
            map.addLayer({
                id: `clip-arrow-glow-${routeId}`,
                type: "symbol",
                source: "clip-endpoints",
                filter: routeClipArrowFilter(routeId, false),
                layout: {
                    ...layout,
                    "visibility": "none",
                    "icon-size": size,
                    "icon-offset": offset,
                },
                paint: {
                    "icon-color": TAP_GLOW_COLOR,
                    "icon-halo-color": TAP_GLOW_COLOR,
                    "icon-halo-width": CLIP_ARROW_GLOW_HALO,
                    "icon-halo-blur": CLIP_ARROW_GLOW_BLUR,
                },
            });
            map.addLayer({
                id: `clip-arrow-${routeId}`,
                type: "symbol",
                source: "clip-endpoints",
                // Pipe-delimited substring match, leading/trailing `|`
                // prevents 38467 from matching 384670.
                filter: routeClipArrowFilter(routeId, false),
                layout: {
                    ...layout,
                    "icon-size": size,
                    "icon-offset": offset,
                },
                paint: {
                    "icon-color": iconCol,
                    "icon-opacity": 1.0,
                    // Thin contrasting outline for visual definition
                    // against busy basemap/terrain backgrounds, and
                    // (more critically) so dark-colored routes have a
                    // light edge instead of disappearing into similar
                    // dark surroundings. About 1 rendered px.
                    "icon-halo-color": haloCol,
                    "icon-halo-width": CLIP_ARROW_EDGE,
                    "icon-halo-blur": 0,
                },
            });
        }
        // The one arrow at a shared end, above every route's own: the
        // same arrow in a neutral fill.
        const tokens = mapPaintTokens();
        map.addLayer({
            id: "clip-arrow-shared",
            type: "symbol",
            source: "clip-endpoints",
            filter: sharedClipArrowFilter(),
            layout: {
                "icon-image": "clip-arrow",
                "icon-rotate": ["get", "bearing"],
                "icon-rotation-alignment": "map",
                "icon-anchor": "bottom",
                "icon-allow-overlap": true,
                "icon-ignore-placement": true,
                "icon-size": arrowSize,
                "icon-offset": arrowOffset,
            },
            paint: {
                "icon-color": tokens.sharedArrowFill,
                "icon-halo-color": tokens.arrowHalo,
                "icon-halo-width": CLIP_ARROW_EDGE,
                "icon-halo-blur": 0,
            },
        });
    }

    // Tap lift (showTapLift): one soft glow directly BENEATH the lane
    // layer, an opaque core + line-blur, never a translucent stroke: in a bundle
    // every lane of the trail draws it, and translucent strokes would
    // stack. The core is wide enough that only its blurred fringe shows
    // past the lane casing. Same color in both schemes, so nothing for
    // applyMapPaintForScheme to swap. The lane layer is custom and not
    // yet added here, so refreshLaneGraph and promoteBasemapLabels put
    // the glow back under the lanes each time the stack changes
    // (moveTapLiftUnderLanes). Anchored on dim-tint until then; the
    // wash is then moved under it (promoteBasemapLabels), since a lift
    // belongs above the wash.
    map.addLayer({
        id: TAP_GLOW_LAYER,
        type: "line",
        source: TAP_LIFT_SOURCE,
        paint: {
            "line-color": TAP_GLOW_COLOR,
            "line-color-transition": { duration: 0 },
            "line-width": ["interpolate", ["linear"], ["zoom"], 10, 19, 14, 22, 18, 26],
            "line-blur": 5,
            "line-opacity": 1,
        },
        layout: { "line-cap": "round", "line-join": "round" },
    }, map.getLayer(LANE_LAYER_ID) ? LANE_LAYER_ID : "dim-tint");

    // The on-trail glow (syncHereLift): the tap glow's shape in the
    // rider's own blue, directly beneath the yellow one.
    map.addLayer({
        id: HERE_GLOW_LAYER,
        type: "line",
        source: HERE_LIFT_SOURCE,
        paint: {
            "line-color": HERE_GLOW_COLOR,
            "line-color-transition": { duration: 0 },
            "line-width": ["interpolate", ["linear"], ["zoom"], 10, 19, 14, 22, 18, 26],
            "line-blur": 5,
            "line-opacity": 1,
        },
        layout: { "line-cap": "round", "line-join": "round" },
    }, TAP_GLOW_LAYER);

    addRaceDayTapeLayers();

    // The anchor goes in here: above every highlight line added before
    // this point, below EVERY trail and route text layer (the per-route
    // trail-label-<id> layers below, plus the decor label layers added
    // in addDecorationLayers). So the names draw over the direction
    // arrows, which are part of the lanes, and their halo makes an arrow
    // underneath read as background.
    addLaneStackTop();
    addLabelBlockLayer();

    // Route-name labels, one layer per route so each follows its
    // own offset line. Only rendered when labelMode === "routes";
    // trail-name labels render from the trail-decorations source via
    // decor-trail-name so each trail name appears exactly once per
    // physical way regardless of how many routes share it.
    //
    // Event mode: only the featured route(s) get an addLayer, so
    // background routes can never render a label even if the rider
    // somehow flips labelMode. Saves layer churn and removes a class
    // of bug where a hidden segmented-control click could surface
    // background labels.
    //
    // A difficulty-mode relation draws no lanes of its own, so it gets
    // no route-name layer.
    for (let li = 0; li < sortedRoutes.length; li++) {
        const [routeId, routeInfo] = sortedRoutes[li];
        if (CONFIG.eventModeActive && !routeInfo.featured) continue;
        if (!isRouteMode(routeId)) continue;

        // Stagger labels along the line so shared-segment route names
        // don't stack up. With symbol-placement "line", text-offset x
        // shifts along the line direction (in ems).
        const stagger = (li % 4) * 4;   // 0, 4, 8, 12 ems

        map.addLayer({
            id: `trail-label-${routeId}`,
            type: "symbol",
            // Shared lanes only (lanes > 1): route names follow the
            // lanes on a corridor, while a solo way keeps the
            // deconflicted placement computeDecorations gives it.
            source: LANE_FEATURES_SOURCE,
            minzoom: LABEL_CROSSOVER_ZOOM,
            filter: ["all", ["==", ["get", "route_id"], routeId],
                            [">", ["get", "lanes"], 1]],
            layout: {
                "symbol-placement": "line",
                "text-field": ["get", "route_name"],
                "text-font": ["Noto Sans Regular"],
                "text-size": [
                    "interpolate", ["linear"], ["zoom"],
                    10, 10,
                    14, 13,
                    18, 16,
                ],
                "text-max-angle": 45,
                "text-allow-overlap": false,
                "text-ignore-placement": false,
                // Small buffer on the label itself, it doesn't take
                // much to repel a later symbol because the later
                // symbol's own padding does most of the work. Going
                // higher than ~3 noticeably thins out labels on dense
                // maps without a proportionate overlap-prevention win.
                "text-padding": 3,
                "text-optional": true,
                "symbol-spacing": 150,
                "text-offset": [stagger, 0],
                "visibility": labelMode === "routes" ? "visible" : "none",
            },
            paint: nameLabelPaint(),
        });
    }

    // Decoration layers: difficulty symbols are
    // pre-placed Point features (rendered with icon-allow-overlap
    // so placements computed in JS are exactly what's drawn). Trail and
    // route name labels are LineString features with symbol-placement:
    // line so text follows the trail curve; their per-tile collision
    // (text-allow-overlap: false) handles label-vs-label overlap.
    if (CONFIG.showDifficulty) {
        registerDifficultyIcons();
    }
    addDecorationLayers();
    // Label layers are born with the scheme's tokens; this pass adds
    // what creation does not set: updateLabels' highlight-aware dim
    // split.
    //
    // It also syncs the clip-arrow layers' visibility to the current
    // bucket-model state (updateClipArrowsDim) before we return.
    // Without that, every route's layers default to "visible" and any
    // route hidden by the bucket model (e.g., emergency-access while
    // emergencyOn is false) would briefly paint during the await
    // loadPOIs() yield in init() before setupFloatingChrome →
    // applyVisibilityChange runs. On a fast connection that's
    // imperceptible; on 4G it's a visible flicker.
    applyMapPaintForScheme(currentColorScheme());
}

// Blend a scheme paint color toward black by the highlight wash's own
// SCRIM_OPACITY: Porter-Duff "black at alpha a over opaque color C"
// reduces to C*(1-a), so this reproduces exactly what drawing the
// dim-tint wash OVER that color would look like, at the same density
// the wash already uses everywhere else. Reuses parseColorRgb (below)
// rather than a bespoke hex parser, it already resolves any CSS color
// via a 1x1 canvas.
function washDim(cssColor) {
    const [r, g, b] = parseColorRgb(cssColor);
    const k = 1 - SCRIM_OPACITY;
    return `rgb(${Math.round(r * k)}, ${Math.round(g * k)}, ${Math.round(b * k)})`;
}

// Paint value for a name-label layer's `prop` (text-color or
// text-halo-color) under the current highlight: `normal` for labels
// belonging to the highlighted route or rating, washDim(normal) for the
// rest, still visible (a rider retracing the network to reach the
// highlight needs to read the surrounding names), dimmed by the exact
// same wash the rest of the map uses under a highlight, fill AND
// halo both. An early version dimmed only the fill and left the halo
// at full opaque brightness; against the darkened wash that bright
// halo read as MORE prominent than an unhighlighted label should, the
// opposite of "receded" (and before that, fading text-opacity ghosted
// both fill and halo unevenly, which was worse). `matchExprFn` is a THUNK, not
// a built expression: routeIdentityMatch / trailIdentityMatch read
// `highlight.key`, which is null when no highlight is active, so they
// must not run until the highlight check below has passed.
function labelDimExpr(normal, matchExprFn) {
    return highlight != null
        ? ["case", matchExprFn(), normal, washDim(normal)]
        : normal;
}

// Match expressions for the two label identities. A route highlight
// brightens the route's own name plus the trail names along it; a
// color key brightens the labels of its own ways. Reused across every
// label layer below so a highlight dims the whole label set (route
// mode AND trail mode) the same way, not just whichever mode happens
// to be on screen.
// A route name never belongs to a rating: route-name labels ride
// route-mode lanes, which a rating highlight dims like any other lane.
// Read through ratingIdentityMatch they would carry no rating and light
// up under an Unrated highlight.
function routeIdentityMatch() {
    if (highlight.kind === "rating") return false;
    return ["==", ["get", "solo_route_id"], highlight.key];
}
function trailIdentityMatch() {
    const own = highlight.kind === "rating"
        ? ratingIdentityMatch()
        : ["in", highlight.key, ["get", "shared_routes"]];
    // The trail an open popup describes reads at full brightness
    // (syncTapLiftBrightness). By name, since labels carry no edge
    // id: a name in several stretches brightens every stretch's label
    // while one of them is lifted, a small over-reach next to a dark
    // name on a lifted line.
    // So does the trail under the rider (syncHereLift).
    const names = [tapLiftTrail, hereLift ? hereLift.name : null].filter(Boolean);
    if (!names.length) return own;
    return ["any", own, ["in", ["get", "trail_name"], ["literal", names]]];
}
// A color key highlight: the feature's own way has that key. Only maps
// with rating lanes have these highlights, and there every feature it
// is asked about carries color_key: labels and diamonds, from
// colorKeyProp, stamped per visibility pass and false for a way with no
// visible difficulty-mode parent.
function ratingIdentityMatch() {
    return ["==", ["get", "color_key"], highlight.key];
}

// Visibility and highlight-aware paint for one decor name-label layer,
// shown only while labelMode equals `mode`.
function setLabelLayerPaint(layerId, mode, matchExprFn, t) {
    if (!map.getLayer(layerId)) return;
    const visible = labelMode === mode;
    map.setLayoutProperty(layerId, "visibility", visible ? "visible" : "none");
    if (visible) {
        map.setPaintProperty(layerId, "text-color", labelDimExpr(t.labelText, matchExprFn));
        map.setPaintProperty(layerId, "text-halo-color", labelDimExpr(t.labelHalo, matchExprFn));
    }
}

function updateLabels() {
    const t = mapPaintTokens();
    // A zone belongs to no route or rating, so any highlight dims its
    // name along with the wash over its fill.
    if (map.getLayer("event-zone-label")) {
        map.setPaintProperty("event-zone-label", "text-color",
            highlight ? washDim(t.labelText) : t.labelText);
        map.setPaintProperty("event-zone-label", "text-halo-color",
            highlight ? washDim(t.labelHalo) : t.labelHalo);
    }
    // Per-route route-name label layers, each scoped to one route via
    // its baseline filter (set at layer creation, not here). They read
    // the lane features and show shared lanes only;
    // solo-way labels live on the decor-route-name layer. Visible only
    // in "routes" mode.
    for (const routeId of Object.keys(CONFIG.routes)) {
        const layerId = `trail-label-${routeId}`;
        if (!map.getLayer(layerId)) continue;

        const visible = labelMode === "routes" && visibleRoutes.has(routeId);
        map.setLayoutProperty(layerId, "visibility", visible ? "visible" : "none");
        if (visible) {
            if (highlight && highlight.kind === "route") {
                // This layer holds only routeId's own ways, so a route
                // highlight is a uniform match, no per-feature expression
                // needed.
                const bright = routeId === highlight.key;
                map.setPaintProperty(layerId, "text-color", bright ? t.labelText : washDim(t.labelText));
                map.setPaintProperty(layerId, "text-halo-color", bright ? t.labelHalo : washDim(t.labelHalo));
            } else {
                // No highlight, or a rating highlight: routeIdentityMatch
                // dims every route name under a rating.
                map.setPaintProperty(layerId, "text-color", labelDimExpr(t.labelText, routeIdentityMatch));
                map.setPaintProperty(layerId, "text-halo-color", labelDimExpr(t.labelHalo, routeIdentityMatch));
            }
        }
    }

    // Solo-way route-name labels (one LineString per way with exactly
    // one visible route, labeled with that route's name).
    //
    // Event mode renders these identically to a normal map, the
    // source only carries featured-route labels there (computeDecorations
    // gates emission via routeLabelAllowed), so the muted background
    // network stays unlabeled without any layer-level special case.
    setLabelLayerPaint("decor-route-name", "routes", routeIdentityMatch, t);

    // Trail-name labels (one per physical way). On an event map the
    // source carries only ways a featured route runs on
    // (trailLabelAllowed).
    setLabelLayerPaint("decor-trail-name", "trails", trailIdentityMatch, t);

    // Overview point labels; the layer maxzoom (set at creation)
    // restricts them to overview zoom.
    setLabelLayerPaint("decor-route-name-pt", "routes", routeIdentityMatch, t);
    setLabelLayerPaint("decor-trail-name-pt", "trails", trailIdentityMatch, t);
}

// ============================================================
// Geometry smoothing (Chaikin's corner-cutting algorithm)
// ============================================================
function smoothLine(coords, iterations = 2) {
    if (coords.length < 3) return coords;
    let pts = coords;
    for (let iter = 0; iter < iterations; iter++) {
        const smoothed = [pts[0]];
        for (let i = 0; i < pts.length - 1; i++) {
            const p0 = pts[i];
            const p1 = pts[i + 1];
            smoothed.push([
                0.75 * p0[0] + 0.25 * p1[0],
                0.75 * p0[1] + 0.25 * p1[1],
            ]);
            smoothed.push([
                0.25 * p0[0] + 0.75 * p1[0],
                0.25 * p0[1] + 0.75 * p1[1],
            ]);
        }
        smoothed.push(pts[pts.length - 1]);
        pts = smoothed;
    }
    return pts;
}

// Memoized smoothing. smoothLine is a pure function of static geometry,
// but computeTrailsSourceData runs it over every LineString on every
// visibility toggle (and twice at boot), allocating ~4x the raw
// coordinate count each time for identical output. That allocation
// burst was the largest GC source in phone toggle traces. Keyed by the
// source geometry object: routesData is never mutated, so entries stay
// valid for the page's lifetime, and a trails reload just lets the old
// entries collect with the old features.
const smoothedCoordsCache = new WeakMap();
function smoothLineCached(geometry) {
    let coords = smoothedCoordsCache.get(geometry);
    if (!coords) {
        coords = smoothLine(geometry.coordinates);
        smoothedCoordsCache.set(geometry, coords);
    }
    return coords;
}

// ============================================================
// The routes: maplibre-gl-lanes
// ============================================================
// The browser lays out the shared-corridor lanes itself. The build
// ships canonical features (one per route per run of way) and
// loadTrails hands them to maplibreLanes, whose LaneLayer is the only
// thing that draws a route. What needs lane geometry or way facts
// (route-name labels on corridors, the tap lift, the tap popup, the
// desktop cursor) reads the lane features and queryLane; a highlight
// is the layer's own lift (syncLaneHighlight).
// The "trails" source stays for the label blocker (addLabelBlockLayer),
// and the decorations keep their own placement pass. There is no other
// renderer: init() refuses to start without the plugin's script, and
// MapLibre refuses without WebGL2 (see showMapUnavailable).
let laneLayer = null;        // LaneLayer, once the first ordering resolves
let laneGraphFull = null;    // graph over every route in trails.geojson
let laneGraph = null;        // laneGraphFull filtered to visibleRoutes
let laneOrderToken = 0;      // drops re-orders overtaken by a newer toggle
// laneInputsKey() of the ordering in flight or built, null when none
// has started or the last one failed. Boot asks twice with the same
// inputs (loadTrails, then the first visibility pass), and a pass whose
// inputs did not move would only re-run the plugin's graph build and
// a worker ordering that lands on the same lanes.
let laneGraphKey = null;
// Maps with rating lanes: the plugin input for the current visibility
// pass, per visible way run one rating feature and one copy per
// route-mode parent (see laneFeaturesByMode). Null on a map with no
// difficulty-mode relation, and until the lane renderer has started.
let difficultyVisibleFeatures = null;
const LANE_LAYER_ID = "trail-lanes";
const LANE_STACK_TOP_ID = "lane-stack-top";
const LANE_FEATURES_SOURCE = "trail-lanes-features";
// Source and layer of the popup's tap lift (showTapLift). The glow is
// the lift halo's yellow, one value for both schemes.
const TAP_LIFT_SOURCE = "trail-tap-lift";
const TAP_GLOW_LAYER = "trail-tap-glow";
const TAP_GLOW_COLOR = "#FFEC00";
// The on-trail glow under the trail the chip names (syncHereLift): the
// tap glow's shape in the Locate blue of the rider's dot (--user-dot).
const HERE_LIFT_SOURCE = "trail-here-lift";
const HERE_GLOW_LAYER = "trail-here-glow";
const HERE_GLOW_COLOR = "#3498db";

// A highlight, a route or a rating (a lane's route is its color key,
// see laneKeyMeta), is the plugin's own lift: the lanes drawn last, above the others, with a halo
// in the tap lift's yellow and no outline, while the other lanes dim by
// the wash's strength. One look for both kinds. The halo
// reaches 5 px past the casing with a 3 px fade, a little less than the
// tap glow: the plugin paints the halo OVER the neighboring lanes, so a
// reach wider than the lane spacing (5 px at z14) would hide a bundle
// mate outright.
const ROUTE_LIFT_HALO_WIDTH = 5;
const ROUTE_LIFT_HALO_BLUR = 3;
// The continuation arrows of a lifted route get a yellow rim from a
// second copy of the icon drawn under them with a wide halo (the
// clip-arrow-glow layers). The icon's field has twice MapLibre's
// assumed radius, so these are HALF the rendered widths: the halo
// reaches 5 px past the arrowhead with a 3 px soft edge, the lane
// halo's own reach and fade (ROUTE_LIFT_HALO_WIDTH, ROUTE_LIFT_HALO_BLUR).
// Below z14 both narrow with the arrow: the field clamps once the halo
// and blur together pass about 5 times the icon-size, and the whole
// icon box then tints yellow (seen at z12 and under with the 2026-Nov-21
// arrow sizes).
const CLIP_ARROW_GLOW_HALO = ["interpolate", ["linear"], ["zoom"], 10, 1.1, 12, 1.7, 14, 2.5];
const CLIP_ARROW_GLOW_BLUR = ["interpolate", ["linear"], ["zoom"], 10, 0.65, 12, 1.0, 14, 1.5];
// The contrasting edge of every continuation arrow. It adds 2.1 px
// to the arrowhead's length and width (measured), which the arrow sizes
// allow for.
const CLIP_ARROW_EDGE = 0.2;

// The lifted key the glow and the arrows were last refreshed for.
let syncedLiftedKey = null;

// Tell the lane layer which route or key is lifted and how hard to dim
// the rest, from the highlight state and the wash state. Called
// wherever either changes and when the layer first exists.
function syncLaneHighlight() {
    if (!laneLayer) return;
    refreshRaceDayTape();
    const lifted = liftedLaneKey();
    // The on-trail glow stays off the stretches the lifted key runs
    // on (refreshHereGlow), and the arrows narrow to that key, so both
    // follow it. A change of wash or popup alone leaves them be.
    if (lifted !== syncedLiftedKey) {
        syncedLiftedKey = lifted;
        refreshHereGlow();
        refreshLaneArrows();
    }
    if (lifted === null) {
        laneLayer.setHighlight(null);
        return;
    }
    const washed = lanesDimmed();
    laneLayer.setHighlight(lifted, {
        // The halo is filled, so it would cover the stripes under a lane
        // that shows them. The tape's own glow is under those.
        halo: CONFIG.routes[lifted]?.tapeLane ? null : TAP_GLOW_COLOR,
        haloWidth: ROUTE_LIFT_HALO_WIDTH,
        haloBlur: ROUTE_LIFT_HALO_BLUR,
        outline: null,
        outlineWidth: 0,
        dim: washed ? 1 - SCRIM_OPACITY : 1,
        bright: washed ? brightEdgeIds(lifted) : [],
    });
}

// Whether a highlight dims the lanes it does not lift. An open modal
// already covers the map.
function lanesDimmed() {
    return highlight != null && !anyModalOpen();
}

// The edges that stay at full brightness under a highlight's dim. The
// open popup's trail stays readable (syncTapLiftBrightness; needs
// maplibre-gl-lanes 1.2.0, 1.1.0 ignores the key). So does the trail
// under the rider where the lifted key does not run
// (hereLiftOffKeyEdgeIds), and so do the taped stretches of a selected
// race-day-only route, which has no lane there to lift.
function brightEdgeIds(lifted) {
    return [
        ...tapLiftEdgeIds(),
        ...hereLiftOffKeyEdgeIds(lifted),
        ...laneGraph.edges.filter((e) => tapeStandsFor(e, lifted)).map((e) => e.id),
    ];
}

// The route or color key the lane layer lifts, or null.
function liftedLaneKey() {
    return highlight && (highlight.kind === "route" || highlight.kind === "rating")
        ? highlight.key : null;
}

// Lane geometry per zoom, in px. The fill width follows
// TRAIL_WIDTH_STOPS.fill exactly, the spacing exceeds it by 1 px so
// adjacent lanes keep a seam, and the casing is the per-side excess of
// the casing stops over the fill.
function laneStyleAt(zoom) {
    const at = (stops) => {
        if (zoom <= 10) return stops[0];
        if (zoom >= 18) return stops[2];
        return zoom <= 14
            ? stops[0] + (stops[1] - stops[0]) * (zoom - 10) / 4
            : stops[1] + (stops[2] - stops[1]) * (zoom - 14) / 4;
    };
    const width = at(TRAIL_WIDTH_STOPS.fill);
    const casing = (at(TRAIL_WIDTH_STOPS.casingVisible) - width) / 2;
    return { spacing: width + 1, width, casingWidth: casing };
}

// Trail casing (outline halo) color. A casing's job is to separate the
// trail from the BASEMAP, so its contrast follows the basemap, which
// tracks the color scheme (light basemap → dark casing; dark basemap →
// light casing), not the trail's own fill. Keying off the fill (the
// prior casingFromFill approach) gave dark fills a translucent-light
// casing that vanished on the light basemap, so blue/black trails read
// skinny (and, symmetrically, light trails would in dark mode). Both
// map models (color_by: route and difficulty) share this one value, so every trail
// gets the same visible halo regardless of difficulty/route color. The
// colors live in MAP_PAINT_TOKENS so applyMapPaintForScheme() can
// re-apply them on a scheme toggle.
// The lane layer has no casing opacity, so the tokens carry the
// casing's effective alpha. Drawn under the fill, a translucent casing
// shows the basemap through its outer rim. Dots and tightly spaced
// one-color dashes draw bare, per route, through RouteMeta.casing (see
// dashDrawsBare).
function laneCasingColor() {
    return mapPaintTokens().trailCasing;
}

// Per-key metadata for buildLineGraph on a map with rating lanes,
// where a lane's ROUTE is its color key (refreshLaneGraph): a
// route-mode relation's lanes are keyed by its id and wear its look
// (laneRouteMeta), and a way's rating lane is keyed by its rating, not
// by the relation that owns the way, so that the plugin can lift a
// whole rating the way it lifts a route (syncLaneHighlight) and so that
// connectors join same-colored lanes through a junction. Rated keys
// draw solid in the scheme's palette, unrated in default_trail_color with
// its own dash and cap. Only the first dash/gap pair carries over, as
// for routes.
function laneKeyMeta(features) {
    const meta = {};
    const routeMeta = laneRouteMeta();
    for (const f of features) {
        const key = f.properties.color_key;
        if (key === undefined || meta[key]) continue;
        if (isRatedKey(key)) {
            meta[key] = { color: difficultyColor(key), name: keyName(key) };
        } else if (!isRatingKey(key)) {
            meta[key] = routeMeta[key];
        } else {
            const m = { color: CONFIG.defaultTrailColor, name: keyName(key) };
            if (CONFIG.defaultTrailDash) {
                m.dash = [CONFIG.defaultTrailDash[0], CONFIG.defaultTrailDash[1]];
                m.dashCap = CONFIG.defaultTrailCap || "round";
                if (dashDrawsBare(m.dash, m.dashCap)) m.casing = false;
            }
            meta[key] = m;
        }
    }
    return meta;
}

// Whether a one-color dash pattern draws with no casing. A one-color
// DASH is cased dash by dash (the plugin draws each dash's casing in
// the dash's own shape), so it holds up on any ground as a solid lane
// does: bare, a pale dash was lost on water (the North Country Trail
// at Marquette). Two kinds stay bare. Dots: they mark background
// trails, and a ring on every dot would make those the busiest thing
// on the map. And a dash with under one lane width of open space
// between it and the next: the casing takes its width from each end of
// that space, so there the casings meet and the dash becomes a solid
// line. A round or square cap has already taken half a width from each
// end of the gap.
function dashDrawsBare(dash, cap) {
    return dash[0] === 0 || dash[1] - (cap === "butt" ? 0 : 1) < 1;
}

// Per-route metadata for buildLineGraph, read from CONFIG.routes. The
// config's dash units and caps carry over unchanged: they were written
// for MapLibre's line-dasharray, and that and the plugin's `dash` are both in
// line widths, and `dashCap` follows line-cap (a cap reaches half a
// width into each gap). Only the first dash/gap pair carries over;
// no production map uses more.
function laneRouteMeta() {
    const meta = {};
    for (const [id, info] of Object.entries(CONFIG.routes)) {
        const m = { color: effectiveRouteColor(info), name: info.name };
        if (info.tapeLane) {
            // Clear, for the stripes under it (addRaceDayTapeLayers).
            m.color = "transparent";
            m.casing = false;
        } else if (isDashed(info)) {
            const pattern = getDashPattern(info);
            m.dash = [pattern[0], pattern[1]];
            m.dashCap = getDashCap(info);
            const dashColors = getDashColors(info);
            if (dashColors && dashColors.length >= 2) {
                // The second color fills the gaps, so there is a whole
                // line to outline.
                m.dashColor = dashColors[1];
            } else if (dashDrawsBare(m.dash, m.dashCap)) {
                m.casing = false;
            }
        }
        meta[id] = m;
    }
    return meta;
}

// ---- Race-day-only stretches ----
// An event relation's no_preride routes mark stretches that riders may
// ride on race day only. Where a course rides one, a lane beside the
// course read as a second route and pushed the course aside. So there the
// route gives up its lane, and the course wears hazard tape down both
// outer sides.
//
// Where no course does, the route's own lane is a strip of the same tape
// (`tapeLane`). The plugin cannot draw a pattern, and it draws the
// direction arrows itself, so stripes over its layer would hide them. So
// the route keeps a clear lane there, which taps, arrows, labels and the
// neighbors' places still come from, and the stripes and their casing are
// line layers under it. A route with a dash of its own is an ordinary lane.
const TAPE_SOURCE = "race-day-tape";
const TAPE_LIFT_LAYER = "race-day-tape-lift";
const TAPE_CASING_LAYER = "race-day-tape-casing";
const TAPE_STRIPE_LAYER = "race-day-tape-stripes";
const TAPE_LANE_CASING_LAYER = "race-day-lane-casing";
const TAPE_LANE_STRIPE_LAYER = "race-day-lane-stripes";
const TAPE_IMAGE = "race-day-tape-stripes";
// px at the lane width stops (TRAIL_WIDTH_STOPS): the tape's width on
// each side, and how far its outline reaches past each edge.
// Half a lane's width: wider, the tape outweighed the course it edges.
const TAPE_WIDTH = [1.5, 3, 5];
const TAPE_CASING = [0.5, 1, 1.5];

function raceDayRouteIds() {
    return Object.keys(CONFIG.routes).filter((id) => CONFIG.routes[id].noPreride);
}

// Whether the tape has two colors, and so stripes.
function tapeIsStriped() {
    const [a, b] = CONFIG.routes[raceDayRouteIds()[0]]?.tapeColors || [];
    return a !== b;
}

// The way runs that wear the tape, as run key -> the race-day-only
// routes on it: those that a visible race-day-only route and a visible
// course both ride. Empty on any map without a no_preride route.
function raceDayRuns(features = routesData.features, visible = visibleRoutes) {
    const only = new Map(), ridden = new Set();
    if (!raceDayRouteIds().length) return only;
    for (const f of features) {
        const id = f.properties.route_id;
        const { noPreride, featured } = CONFIG.routes[id] || {};
        if (!(noPreride || featured) || !visible.has(id) || !isLaneLine(f)) continue;
        const key = wayRunKey(f);
        if (!noPreride) ridden.add(key);
        else only.set(key, [...(only.get(key) || []), id].sort());
    }
    for (const key of [...only.keys()]) {
        if (ridden.has(key)) only.set(key, [...new Set(only.get(key))].join(","));
        else only.delete(key);
    }
    return only;
}

function isLaneLine(f) {
    return f.geometry?.type === "LineString" && f.geometry.coordinates.length >= 2;
}

// The lane graph's input on a routes map. A taped run loses its
// race-day-only copies, and `race_day` on the others names the routes
// that gave up their lanes. With no taped run this is the shipped list.
function routeLaneFeatures(runs, features = routesData.features) {
    if (!runs.size) return features;
    return features.flatMap((f) => {
        const ids = isLaneLine(f) && runs.get(wayRunKey(f));
        if (!ids) return [f];
        if (CONFIG.routes[f.properties.route_id]?.noPreride) return [];
        return [{ ...f, properties: { ...f.properties, race_day: ids } }];
    });
}

// The race-day-only routes the tape on an edge stands for.
function tapedRouteIds(edge) {
    const ids = (edge.properties || {}).race_day;
    return ids ? ids.split(",") : [];
}

// Whether the tape on an edge is where the lifted key's lane would be.
function tapeStandsFor(edge, lifted) {
    return lifted !== null && tapedRouteIds(edge).includes(lifted);
}

// The race-day-only routes on an edge, taped or with a lane of their own.
function raceDayRoutesOn(edge) {
    return [...tapedRouteIds(edge), ...edge.routes.filter((id) => CONFIG.routes[id]?.noPreride)];
}

const sameSpot = (a, b) => Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;

// A lane feature's points in the direction its graph edge runs, the one
// frame in which the pieces of an edge agree on left and right.
//
// A feature runs the way its route rides the edge, which `direction`
// tells: -1 is against it. A route that rides the edge both ways (0) has
// its lane along the edge, but its connectors (the pieces that round a
// junction) may run either way, and only their ends say which.
function pointsAlongEdge(feature, direction, features) {
    const line = feature.geometry.coordinates;
    const { kind, edge, route } = feature.properties;
    let along = direction !== -1;
    if (kind === "connector" && direction === 0) {
        const lane = features.find(({ properties: p }) =>
            p.kind === "lane" && p.edge === edge && p.route === route);
        const on = lane?.geometry.coordinates;
        if (on && (sameSpot(line[0], on[0]) || sameSpot(line.at(-1), on.at(-1)))) along = false;
    }
    return along ? line : line.slice().reverse();
}

// Which sides of a lane have no neighbor and so carry the tape: -1 for
// its left, 1 for its right, as line-offset counts them. `routes` runs
// from left to right along the edge. The outermost lanes know where the
// bundle ends, so tape hung on them fits any number of lanes.
function tapeSides(route, routes) {
    const sides = [];
    if (route === routes[0]) sides.push(-1);
    if (route === routes.at(-1)) sides.push(1);
    return sides;
}

// Joins the pieces that meet end to end on one side into single lines.
// The plugin hands out a lane as several features, and offset on their
// own, two that meet at a bend leave a wedge open between their square
// ends. Within one line the bend is a join. Pieces join only with the
// same `look`.
//
// Each piece runs along its edge. Two edges may run head on, so where a
// line goes on to another edge, the pieces there can be turned around,
// which swaps their sides. Within one edge all are turned or none is, or
// the other side of a single lane would pass for the next piece. A piece
// down the middle of its lane (side 0) has no other side, so it is turned
// whenever that makes it fit.
function joinTapePieces(pieces) {
    const rest = pieces.slice();
    const lines = [];
    while (rest.length) {
        const { edge, ...line } = rest.shift();
        const grow = (atEnd) => {
            let tip = { edge, turned: false };
            for (let i = 0; i < rest.length; i++) {
                const piece = rest[i];
                const end = atEnd ? line.coords.at(-1) : line.coords[0];
                const middle = line.side === 0;
                const turned = middle
                    ? !sameSpot(end, piece.coords.at(atEnd ? 0 : -1)) : piece.side !== line.side;
                if (piece.look !== line.look) continue;
                if (!middle && piece.edge === tip.edge && turned !== tip.turned) continue;
                const coords = turned ? piece.coords.slice().reverse() : piece.coords;
                if (!sameSpot(end, atEnd ? coords[0] : coords.at(-1))) continue;
                line.coords = atEnd
                    ? [...line.coords, ...coords.slice(1)] : [...coords, ...line.coords.slice(1)];
                tip = { edge: piece.edge, turned };
                rest.splice(i, 1);
                i = -1;  // the new tip may meet a piece passed over before
            }
        };
        grow(true);
        grow(false);
        lines.push(line);
    }
    return lines;
}

// One repeat of the diagonal stripes. MapLibre fits the tile's height to
// the line's width, so its length alone sets how long a stripe is, and the
// stripes scale with the width. One image serves the edge tape and a
// lane that is tape itself: the lane is the wider, so its stripes come
// out longer, at the same slant.
function registerTapeImage() {
    if (!tapeIsStriped() || map.hasImage(TAPE_IMAGE)) return;
    const height = 16, width = 48, lean = 12;
    const colors = CONFIG.routes[raceDayRouteIds()[0]].tapeColors.map(_groundRgb);
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const second = (x + y * lean / height) % width < width / 2;
            data.set([...colors[second ? 1 : 0], 255], (y * width + x) * 4);
        }
    }
    map.addImage(TAPE_IMAGE, { width, height, data }, { pixelRatio: 2 });
}

function addRaceDayTapeLayers() {
    if (!map.getSource(TAPE_SOURCE)) return;
    registerTapeImage();
    const lane = TRAIL_WIDTH_STOPS.casingVisible;
    const byZoom = (at) => ["interpolate", ["linear"], ["zoom"], 10, at(0), 14, at(1), 18, at(2)];
    const add = (id, part, cap, paint) => map.addLayer({
        id, type: "line", source: TAPE_SOURCE, filter: ["==", ["get", "part"], part], paint,
        layout: { "line-cap": cap, "line-join": "round" },
    }, map.getLayer(LANE_LAYER_ID) ? LANE_LAYER_ID : TAP_GLOW_LAYER);
    const dim = {
        "line-opacity": ["case", ["get", "dimmed"], 1 - SCRIM_OPACITY, 1],
        "line-opacity-transition": { duration: 0 },
    };
    const tape = {
        ...dim,
        "line-offset": byZoom((i) => ["*", ["get", "side"], (lane[i] + TAPE_WIDTH[i]) / 2]),
    };
    // The lanes' own casing around the tape: without it a black stripe is
    // lost on the dark basemap.
    // Round ends, as a lane has: the casing then runs around the end of
    // the tape, which a square cut left open.
    add(TAPE_CASING_LAYER, "tape", "round", {
        "line-color": laneCasingColor(),
        "line-width": byZoom((i) => TAPE_WIDTH[i] + 2 * TAPE_CASING[i]),
        ...tape,
    });
    add(TAPE_STRIPE_LAYER, "tape", "round", {
        ...(tapeIsStriped() ? { "line-pattern": TAPE_IMAGE }
            : { "line-color": CONFIG.routes[raceDayRouteIds()[0]].tapeColors[0] }),
        "line-width": byZoom((i) => TAPE_WIDTH[i]),
        ...tape,
    });
    // The yellow a lifted lane would wear, for a selected race-day-only
    // route, whose lane is clear or missing. It lies over the edge tape,
    // as a selected course's own glow does from the lanes layer: the
    // selection reads first, and tape over the glow hid it.
    add(TAPE_LIFT_LAYER, "lift", "round", {
        "line-color": TAP_GLOW_COLOR,
        "line-width": byZoom((i) => lane[i] + 2 * ROUTE_LIFT_HALO_WIDTH),
        "line-blur": ROUTE_LIFT_HALO_BLUR,
    });
    if (raceDayRouteIds().some((id) => CONFIG.routes[id].tapeLane)) {
        // An ordinary lane's widths and round ends.
        add(TAPE_LANE_CASING_LAYER, "lane", "round", {
            "line-color": laneCasingColor(),
            "line-width": byZoom((i) => lane[i]),
            ...dim,
        });
        add(TAPE_LANE_STRIPE_LAYER, "lane", "round", {
            "line-pattern": TAPE_IMAGE,
            "line-width": byZoom((i) => TRAIL_WIDTH_STOPS.fill[i]),
            ...dim,
        });
    }
}

// Lays the tape out for the graph, the zoom, and the highlight in force:
// lane positions are pixels at one zoom, and a selection lights the tape
// up or dims it with the lanes under it.
let tapeToken = 0;
function refreshRaceDayTape() {
    const src = map.getSource(TAPE_SOURCE);
    if (!src || !laneLayer) return;
    const token = ++tapeToken;
    const graph = laneGraph;
    const lanes = new Set(raceDayRouteIds().filter((id) => CONFIG.routes[id].tapeLane));
    if (!graph.edges.some((e) => tapedRouteIds(e).length || e.routes.some((id) => lanes.has(id)))) {
        setLiftSourceFeatures(src, []);
        return;
    }
    laneFeatureCollectionAsync({ extent: "full" }).then((all) => {
        if (token !== tapeToken || graph !== laneGraph) return;
        setLiftSourceFeatures(src, [
            ...tapeFeatures(all.features.filter((f) => f.properties.race_day), graph),
            ...tapeLaneFeatures(all.features.filter((f) => lanes.has(f.properties.route)))]);
    }).catch((e) => console.error("lanes: race-day tape layout failed", e));
}

const tapeLine = (coordinates, properties) => ({
    type: "Feature", geometry: { type: "LineString", coordinates }, properties });

// The stripes of the lanes that are tape themselves, one line for each run
// of a route's lane.
function tapeLaneFeatures(laneFeatures) {
    const lifted = liftedLaneKey();
    const bright = new Set(lifted !== null ? brightEdgeIds(lifted) : []);
    const pieces = laneFeatures.map((f) => {
        const { edge, route } = f.properties;
        const isLifted = route === lifted;
        const dimmed = lanesDimmed() && !isLifted && !bright.has(edge);
        return { edge, coords: f.geometry.coordinates, side: 0,
            look: `${route}|${dimmed}`, isLifted, dimmed };
    });
    return joinTapePieces(pieces).flatMap(({ coords, isLifted, dimmed }) => [
        ...(isLifted ? [tapeLine(coords, { part: "lift" })] : []),
        tapeLine(coords, { part: "lane", dimmed })]);
}

function tapeFeatures(laneFeatures, graph) {
    const lifted = liftedLaneKey();
    const bright = new Set(lifted !== null ? brightEdgeIds(lifted) : []);
    const pieces = [], lifts = [];
    for (const f of laneFeatures) {
        const { edge: id, route, routes } = f.properties;
        const edge = graph.edges[id];
        const coords = pointsAlongEdge(f, edge.direction.get(route), laneFeatures);
        const forLane = tapeStandsFor(edge, lifted);
        if (forLane) lifts.push(tapeLine(coords, { part: "lift" }));
        const dimmed = lanesDimmed() && !routes.includes(lifted) && !bright.has(id);
        for (const side of tapeSides(route, routes)) {
            pieces.push({ edge: id, coords, side, look: `${dimmed}`, dimmed });
        }
    }
    return lifts.concat(joinTapePieces(pieces).map(
        ({ coords, side, dimmed }) => tapeLine(coords, { part: "tape", side, dimmed })));
}

// Build the full graph from the shipped features and order the
// visible subset. Called from loadTrails; the layer itself arrives
// when the ordering resolves.
function initLaneRenderer() {
    if (hasRatingLanes()) {
        // No full graph to filter: a rating lane is visible while any
        // of its way's difficulty-mode parents is, which is per edge,
        // and the plugin's filterGraph filters by lane id alone. So
        // refreshLaneGraph builds from scratch on every pass (see
        // laneFeaturesByMode).
        difficultyVisibleFeatures = [];
        refreshLaneGraph();
        return;
    }
    updateFullLaneGraph();
    refreshLaneGraph();
}

// (Re)builds the graph over every route of a routes map. Once for the
// page's life on most maps: only which runs wear the tape can change it,
// where hiding a course or a race-day-only route leaves the other alone.
let laneGraphRunsKey = null;
function updateFullLaneGraph() {
    const L = window.maplibreLanes;
    const runs = raceDayRuns();
    const key = JSON.stringify([...runs]);
    if (key === laneGraphRunsKey) return;
    laneGraphRunsKey = key;
    laneGraphFull = L.buildLineGraph(routeLaneFeatures(runs), {
        routeProperty: "route_id",
        colorProperty: "route_colour",
        nameProperty: "route_name",
        routes: laneRouteMeta(),
        // Way facts. An edge ends where one of these changes, and every
        // lane feature carries them by name.
        uniformProperties: ["oneway", "oneway_is_routes", "trail_name", "sched_routes",
            ...SCHEME_WAY_PROPS, ...(runs.size ? ["race_day"] : [])],
        // A one-way leg's flow picks which legs a route joins at a
        // junction: a loose end joins a leg riders can reach it from,
        // not the straightest one. Without it an event route that
        // passes a T twice drew its turn from the wrong side.
        onewayProperty: "oneway",
        // A directed route joins its legs in the order it is ridden.
        rideProperty: "ride",
    });
}

// Identity of one way run across its per-relation copies in
// trails.geojson, for a LineString feature of two or more points. Keyed
// by its way ids as a set plus its two end points, not by the id list
// alone: a relation that runs a way the other way round lists the same
// ids reversed, and a clipped relation can leave one run as several
// pieces that share ids but not ends. Custom routes carry no way ids
// and key on their coordinates.
function wayRunKey(f) {
    const c = f.geometry.coordinates;
    const ids = f.properties.way_ids;
    return Array.isArray(ids) && ids.length
        ? JSON.stringify(ids.slice().sort((a, b) => a - b)) + "|"
            + [String(c[0]), String(c[c.length - 1])].sort().join("|")
        : JSON.stringify(c);
}

// Maps with rating lanes: the plugin input for this visibility pass.
// trails.geojson carries a way run once per parent relation, with
// identical geometry. Each visible route-mode parent keeps its own copy
// as its lane, keyed by its id, as on a routes map. The visible
// difficulty-mode parents collapse to ONE feature keyed by the way's
// rating: bundling their copies would draw two or three parallel lanes
// of the same rating color, which says nothing. So a way shared by the
// North Country Trail (route mode) and an NTN relation (difficulty
// mode) draws two lanes, the NCT's and the rating's.
//
// Copies group into runs by wayRunKey. The rating feature's route_id
// is the first visible difficulty-mode parent's, a way fact for the
// popup. reverses_by_day rides along on every feature of the run as a
// way fact because the popup's one-way qualifier asks whether ANY
// visible parent has a direction schedule, and the lane hit names only
// its own lane.
//
// Pure given routesData and visibleRoutes: refreshLaneGraph keeps the
// result as difficultyVisibleFeatures, which the key and the finder read.
function laneFeaturesByMode() {
    const schedules = CONFIG.directionSchedules || {};
    const runs = new Map();  // run key -> the run's copies, in file order
    for (const f of routesData.features) {
        const g = f.geometry;
        if (!g || g.type !== "LineString" || g.coordinates.length < 2) continue;
        const key = wayRunKey(f);
        const copies = runs.get(key);
        if (copies) copies.push(f);
        else runs.set(key, [f]);
    }
    const out = [];
    for (const copies of runs.values()) {
        const first = copies[0].properties;
        const parents = wayParents(first)
            .filter((id) => visibleRoutes.has(id));
        if (!parents.length) continue;
        const reverses = parents.some((id) => !!schedules[id]);
        const copyOf = (id) => copies.find((f) => f.properties.route_id === id) || copies[0];
        // A copy's facts for a lane of route `id`, or of a rating (null).
        // `ride` is the one property that belongs to the route and not to
        // the way: on any other lane it would name a ride nobody takes.
        const factsFor = (base, id) => {
            const facts = { ...base.properties };
            if (facts.route_id !== id) delete facts.ride;
            return facts;
        };
        // The rating lane first: the plugin keeps the first feature's
        // uniformProperties for an edge, and the rating feature's
        // route_id is the one the popup reads.
        const ratingParents = parents.filter((id) => !isRouteMode(id));
        if (ratingParents.length) {
            const owner = ratingParents[0];
            const base = copyOf(owner);
            out.push({
                ...base,
                properties: {
                    ...factsFor(base, null),
                    route_id: owner,
                    color_key: wayKey(base.properties),
                    reverses_by_day: reverses,
                },
            });
        }
        for (const id of parents) {
            if (!isRouteMode(id)) continue;
            // The route's own copy, so its lane runs in the relation's
            // direction; a missing copy borrows the run's geometry.
            const base = copyOf(id);
            out.push({
                ...base,
                properties: {
                    ...factsFor(base, id),
                    route_id: id,
                    color_key: String(id),
                    reverses_by_day: reverses,
                },
            });
        }
    }
    return out;
}

// Everything the lane graph and the "trails" source data are a function
// of that can change after load: the visible set. routesData, CONFIG
// and the scheme's rating table are fixed for the page's life. A new
// mutable input to either belongs here, or a change to it alone would
// not rebuild.
function laneInputsKey() {
    return [...visibleRoutes].sort().join(",");
}

// (Re)order the lanes for the current visibleRoutes: filter the full
// graph, seed the ordering with the lane orders in force so routes
// that stay visible hold their lanes, and swap the result in. The
// ordering runs in the plugin's worker (RAMBA takes ~1.4 s on desktop
// Safari) with the map interactive meanwhile; results are token-
// checked so a toggle that lands mid-ordering wins. The layer is
// added the first time through, under lane-stack-top; addLaneLayer then
// restacks the lifts and the wash beneath it.
function refreshLaneGraph() {
    if (!laneGraphFull && !difficultyVisibleFeatures) return;
    const inputs = laneInputsKey();
    if (inputs === laneGraphKey) return;
    laneGraphKey = inputs;
    const L = window.maplibreLanes;
    const seed = laneGraph ? L.snapshotLaneOrders(laneGraph) : undefined;
    let next;
    if (laneGraphFull) {
        updateFullLaneGraph();
        next = L.filterGraph(laneGraphFull, (id) => visibleRoutes.has(id));
    } else {
        // Rating lanes: the lane's route is its color key (laneKeyMeta
        // says why); the rating feature's owner relation and the
        // popup's reverses_by_day ride along as way facts. Every key is
        // stable across passes ("3", "6157604"), so the snapshot seeds
        // a mixed bundle's order through the rebuild.
        difficultyVisibleFeatures = laneFeaturesByMode();
        next = L.buildLineGraph(difficultyVisibleFeatures, {
            routeProperty: "color_key",
            routes: laneKeyMeta(difficultyVisibleFeatures),
            uniformProperties: ["oneway", "oneway_is_routes", "trail_name", "sched_routes",
                ...SCHEME_WAY_PROPS, "route_id", "reverses_by_day"],
            onewayProperty: "oneway",
            rideProperty: "ride",
        });
    }
    const token = ++laneOrderToken;
    L.orderLanesAsync(next, { stabilize: {}, seed }).then(() => {
        if (token !== laneOrderToken) return;
        laneGraph = next;
        laneSwapPending = true;
        if (laneLayer) laneLayer.setGraph(next);
        // With the context lost there is no style to add to; the
        // restore adds the layer with this graph (watchLaneContextLoss).
        else if (!laneContextLost) addLaneLayer();
    }).catch((e) => {
        // Let the next pass with these inputs try again.
        if (token === laneOrderToken) laneGraphKey = null;
        console.error("lanes: ordering failed", e);
    });
}

// Adds a fresh lane layer for laneGraph and restacks around it. Runs
// at boot, once the first ordering lands, and after a WebGL context
// restore, which rebuilds the style without the lanes.
function addLaneLayer() {
    laneLayer = new window.maplibreLanes.LaneLayer({
        id: LANE_LAYER_ID,
        graph: laneGraph,
        sizes: laneStyleAt,
        casingColor: laneCasingColor(),
        arrows: laneArrowOptions(),
        arrowsFor: stretchArrowsFor,
        onBuild: onLaneBuild,
        // The plugin keeps a mesh while the zoom moves in by up to half
        // a level and stretches its dashes to match, unevenly near
        // junctions, and at the map's top zoom nothing ever rebuilt
        // it: a dashed trail sat there with some dashes twice as long
        // as others. So the lanes are built again for the zoom the map
        // comes to rest on. That re-spaces every dash, and a snap read
        // as the dashes jumping, so the old pattern dissolves into the
        // new one. 500 ms was picked on a phone: 300 still read as a
        // jump, 600 as lag.
        restBuild: true,
        dashFade: 500,
    });
    map.addLayer(laneLayer, laneLayerAnchor());
    // promoteBasemapLabels ran before the lanes existed and put the
    // labels between the tap lift and the anchor, where the lanes just
    // landed; the lift belongs directly under them, and the wash
    // directly under the lift. A restored style keeps that stack minus
    // the lanes, and the same moves rebuild it exactly.
    moveTapLiftUnderLanes();
    placeWashUnderLift();
    placeClipArrowsAboveLanes();
    // A share link can select a route before the lanes exist, and a
    // restore must re-apply the lift and dim to the new layer.
    syncLaneHighlight();
}

// Android discards a backgrounded PWA's WebGL context and hands it
// back on resume. MapLibre then restores the style from a snapshot
// taken at loss, which keeps every layer, source, image and runtime
// paint/filter edit except custom layers: the lanes came back missing
// until a force-quit. Style.destroy runs the lane layer's onRemove, so
// the plugin's per-context share is already released and a new layer
// on the restored context starts clean.
let laneContextLost = false;
let schemeRebuildPending = false;

function watchLaneContextLoss() {
    map.on("webglcontextlost", () => {
        // The old layer is gone with the style; dropping it makes the
        // tap, cursor and symbol paths stand down until the restore.
        laneContextLost = true;
        laneLayer = null;
        const cls = geolocateControl && document.querySelector(
            ".maplibregl-ctrl-geolocate")?.classList;
        _followLostWithContext = _followUserOnGeolocate && !!cls && (
            cls.contains("maplibregl-ctrl-geolocate-active") ||
            cls.contains("maplibregl-ctrl-geolocate-waiting"));
    });
    map.on("webglcontextrestored", () => {
        const restore = () => {
            laneContextLost = false;
            // The new layer counts builds from zero, so a build number
            // cached from the old one could match and skip the refresh.
            laneSymbolsBuild = -1;
            laneSymbolsZoom = null;
            if (schemeRebuildPending) {
                schemeRebuildPending = false;
                rebuildBasemapLayers();
            }
            if (_followLostWithContext) {
                _followLostWithContext = false;
                resumeFollowAfterContextLoss();
            }
            // No graph yet means the first ordering is still in flight;
            // it adds the layer when it lands.
            if (!laneGraph || laneLayer) return;
            laneSwapPending = true;
            addLaneLayer();
        };
        // The restored style loads a frame after this event (setStyle
        // with an object waits a frame before parsing), and addLayer
        // throws until it has.
        if (map.isStyleLoaded()) restore();
        else map.once("style.load", restore);
    });
}

// Runs after the restore's resize movestart has already dropped the
// control to BACKGROUND, so nothing undoes it. Same flags and trigger()
// as a Locate-tap re-engage: the _updateCamera override eases to the
// last fix at the current zoom (rule 4). A loss during WAITING, or a
// restore that found the camera mid-move (no movestart, still
// ACTIVE_LOCK), only needs follow-me back; trigger() there would turn
// tracking off.
function resumeFollowAfterContextLoss() {
    const cls = document.querySelector(".maplibregl-ctrl-geolocate")?.classList;
    if (!geolocateControl || !cls) return;
    if (cls.contains("maplibregl-ctrl-geolocate-background-error")) {
        // A fix error landed between the restore's resize and now (GPS
        // re-warming on resume). trigger() would turn Locate off from
        // here, and the next good fix only returns the control to
        // BACKGROUND, so wait for that fix and re-engage then. The flag
        // stays armed meanwhile so a real touch still cancels it.
        _followLostWithContext = true;
        geolocateControl.once("geolocate", () => {
            if (!_followLostWithContext) return;
            _followLostWithContext = false;
            resumeFollowAfterContextLoss();
        });
        return;
    }
    if (cls.contains("maplibregl-ctrl-geolocate-background")) {
        _locateActivationZoomPending = false;
        _followUserOnGeolocate = true;
        geolocateControl.trigger();
    } else if (cls.contains("maplibregl-ctrl-geolocate-active") ||
            cls.contains("maplibregl-ctrl-geolocate-waiting")) {
        _followUserOnGeolocate = true;
    }
}

// Lane geometry is laid out in the plugin's worker, so the build a
// move or a graph swap asks for lands a round trip later. Reading the
// lane features before it arrives gets the PREVIOUS layout, which left
// the route-name labels on the old lanes: after a route
// toggle until the next pan, and after a gesture whose last rebuild
// outran moveend, over the strip the pan just exposed.
//
// So the symbol layers refresh from whichever of the two lands second.
// A build during a gesture is picked up by the moveend that follows
// it; a build after the gesture, which is the case moveend cannot see,
// refreshes on the spot. That keeps it at one refresh per gesture: a
// refresh per rebuild would mean a laneFeatures() conversion and a
// setData re-tile on each of the dozens a pan can trigger.
//
// The tap lift reads the whole graph rather than the built area, so it
// only cares about a graph swap, not about where the map moved.
let laneSwapPending = false;

// A wheel zoom holds moveend back: MapLibre's scroll handler keeps the
// map "zooming" for a fixed 200 ms after its easing has finished, in
// case another tick follows. Lane offsets are pixels at one zoom, so
// for that long, on top of the animation itself, the route names
// sat where the lanes were at the previous zoom, beside
// their lanes on every shared corridor, and then jumped (a profile
// showed nothing at all running during those 200 ms). So the symbol
// source also refreshes as soon as the
// zoom has stopped changing, without waiting for moveend.
// laneFeatures() places the latest layout for the zoom on screen, the
// same rescaling the layer draws with, so it does not need the rebuild
// for that zoom to have landed; moveend still refreshes afterwards and
// picks that build up. A pan never arms this: its zoom does not change.
const LANE_ZOOM_SETTLE_MS = 60;
let laneZoomSettleTimer = 0;
let laneSymbolsZoom = null;  // zoom the symbol source was last laid out for
let laneSymbolsBuild = -1;   // and the plugin build it was read from

function onLaneZoom() {
    clearTimeout(laneZoomSettleTimer);
    laneZoomSettleTimer = setTimeout(() => {
        if (map.getZoom() !== laneSymbolsZoom) refreshLaneFeatures();
    }, LANE_ZOOM_SETTLE_MS);
}

function refreshLaneSymbols() {
    clearTimeout(laneZoomSettleTimer);
    refreshLaneFeatures();
    if (laneSwapPending) {
        laneSwapPending = false;
        refreshRaceDayTape();
        refreshTapLift();
        syncHereLift(true);
    }
}

function onLaneBuild() {
    if (_pendingSpot) retryPendingSpot();
    if (!map.isMoving()) refreshLaneSymbols();
}

// Lane geometry as GeoJSON for the symbol and highlight layers, which
// cannot read a custom layer, keyed by the property names those layers
// filter on: the trail-label layers read route_id and route_name, the
// lifts read the edge and trail_name, which arrive by their own names
// through uniformProperties.
function stampLaneFeatures(fc) {
    for (const f of fc.features) {
        const p = f.properties;
        p.route_id = p.route;
        p.route_name = p.name;
    }
    return fc;
}

function laneFeatureCollection(options) {
    return stampLaneFeatures(laneLayer.laneFeatures(options));
}

// Same collection from the plugin's worker. Without a worker it
// resolves with what laneFeatures returns, so callers need no branch.
function laneFeatureCollectionAsync(options) {
    return laneLayer.laneFeaturesAsync(options).then(stampLaneFeatures);
}

// Lanes for the symbol layers. Lane positions are per zoom and the
// layout is culled to the built area, so this refreshes after every
// move (which covers every zoom too), after every graph swap, and
// after a build that lands once the map has stopped.
function refreshLaneFeatures() {
    const src = map.getSource(LANE_FEATURES_SOURCE);
    if (!src || !laneLayer) return;
    // The features are a function of the layout and the zoom alone, so
    // the moveend that follows a zoom-settle refresh has nothing new to
    // say unless a build landed in between, and skipping it saves a
    // conversion, a worker re-tile and a symbol placement per zoom.
    const info = laneLayer.getBuildInfo();
    const build = info ? info.build : -1;
    const zoom = map.getZoom();
    if (build === laneSymbolsBuild && zoom === laneSymbolsZoom) return;
    laneSymbolsBuild = build;
    laneSymbolsZoom = zoom;
    src.setData(laneFeatureCollection());
}

// ============================================================
// The "trails" source: one owner per way, per visibility state
// ============================================================
// route_id -> rank, a natural sort over every configured route. The
// rank decides which route's copy of a shared way OWNS it, for the
// label blocker (below) and for the decorations (collectCanonicalWays).
// It is deliberately not the lane order: both ride the center of the
// bundle, so nothing can see the difference, and a fixed order keeps
// ownership deterministic.
// CONFIG.routes is fixed for the page's life, so the rank is built
// once; callers only read it.
let _routeRank = null;
function routeRank() {
    if (_routeRank) return _routeRank;
    const rank = new Map();
    Object.keys(CONFIG.routes).slice().sort(ROUTE_ID_COMPARE)
        .forEach((id, i) => rank.set(id, i));
    _routeRank = rank;
    return rank;
}

// The lanes a way draws for its visible parents: one per route-mode
// relation, and one rating lane when any parent colors by difficulty.
function wayLaneCount(visibleParents) {
    const routeLanes = visibleParents.filter(isRouteMode).length;
    return routeLanes + (visibleParents.length > routeLanes ? 1 : 0);
}

// Data for the "trails" source. The lanes are not drawn from it; the
// label blocker is, and it needs things done per visibility state: the
// line smoothed, one owner named per way, and the way's lanes counted.
function computeTrailsSourceData() {
    if (!routesData) return { type: "FeatureCollection", features: [] };

    const globalRank = routeRank();
    const features = routesData.features.map((f) => {
        const props = f.properties;
        const routeId = props.route_id;
        const shared = wayParents(props);

        const visibleShared = shared
            .filter((id) => visibleRoutes.has(id))
            .sort((a, b) => globalRank.get(a) - globalRank.get(b));
        const position = visibleShared.indexOf(routeId);

        let geometry = f.geometry;
        // Chaikin corner-cutting on every line, solo or shared, so a
        // row of boxes does not change character where a corridor ends.
        if (geometry.type === "LineString" && geometry.coordinates.length >= 3) {
            geometry = {
                ...geometry,
                coordinates: smoothLineCached(geometry),
            };
        }

        return {
            ...f,
            geometry: geometry,
            properties: {
                ...props,
                // Canonical-duplicate flag for the label blocker (the
                // name is from the one-way chevron layers it was first
                // made for): shared ways appear once per route with
                // identical geometry, and exactly the lowest-ranked
                // VISIBLE route's copy carries the row of boxes (same
                // rule collectCanonicalWays uses). This function
                // reruns on every visibility change, so ownership
                // follows route toggles. Hidden-route
                // features get false (position is -1).
                chevron_owner: position === 0,
                // How many lanes the way draws, for the width of the
                // label blocker (addLabelBlockLayer): one per visible
                // route-mode relation plus one rating lane, the rule
                // laneFeaturesByMode builds the lanes by. A race-day-only
                // route counts where it has given up its lane too: the
                // tape there takes about as much room.
                lanes: wayLaneCount(visibleShared),
            },
        };
    });

    return { type: "FeatureCollection", features: features };
}

// Difficulty maps color a continuation arrow like the way it leaves
// the map on, so each endpoint needs that way's rating; both models
// need the way's trail_name, to know a trail is truncated (see
// isTruncatedRoute / isTruncatedTrail below). The build does not write
// either (clip_endpoints.geojson is shared by both models), but every
// endpoint is the first or last vertex of one of its routes' clipped
// trail features, so the nearest such vertex names the way. The rating
// is stored normalized ("2", or "" for unrated), with the way's
// freeride flag on an IMBA map, so ratingMatchExpr reads its key the
// way the lanes key it.
function stampClipEndpointWays() {
    for (const ep of clipEndpointsData.features) {
        const [x, y] = ep.geometry.coordinates;
        const ids = new Set((ep.properties.route_ids || []).map(String));
        let best = null, bestD = Infinity;
        for (const f of routesData.features) {
            const g = f.geometry;
            if (!g || g.type !== "LineString" || !ids.has(String(f.properties.route_id))) continue;
            const c = g.coordinates;
            for (const v of [c[0], c[c.length - 1]]) {
                const d = (v[0] - x) * (v[0] - x) + (v[1] - y) * (v[1] - y);
                if (d < bestD) { bestD = d; best = f; }
            }
        }
        ep.properties[TECH_ASPECT.prop] = best
            ? aspectLevel(TECH_ASPECT, best.properties[TECH_ASPECT.prop]) : "";
        if (SCHEME.freeride) ep.properties.freeride = !!best && best.properties.freeride === true;
        ep.properties.trail_name = best ? (best.properties.trail_name || "") : "";
    }
    // Rebuild lazily on next use rather than here: callers that only
    // want the rating stamp (or run before routesData is settled)
    // shouldn't pay for a set they may never read.
    truncatedRouteIds = null;
    truncatedTrailNames = null;
}

// Route ids and trail names that leave the map at a clip endpoint, per
// stampClipEndpointWays. A clipped relation's (or a truncated trail's)
// length ON THE MAP is the map's window, not the trail's full length:
// a rider reading "7.5 mi" beside the Iron Ore Heritage Trail would
// take it for the trail's whole length, when the IOHT is about 47 mi.
// isTruncatedRoute / isTruncatedTrail let every stats surface (key
// rows, finder rows, chips, the popup) append the "shown" qualifier
// consistently. Built once from clipEndpointsData and cached; null
// until first use, so a map with no clipped relations never pays for
// it.
let truncatedRouteIds = null;
let truncatedTrailNames = null;

function buildTruncatedSets() {
    truncatedRouteIds = new Set();
    truncatedTrailNames = new Set();
    for (const ep of clipEndpointsData.features) {
        for (const id of (ep.properties.route_ids || [])) {
            truncatedRouteIds.add(String(id));
        }
        if (ep.properties.trail_name) {
            truncatedTrailNames.add(ep.properties.trail_name);
        }
    }
}

// A route is truncated when some clip endpoint names its id among the
// relations continuing there. False with no clip endpoints at all
// (nothing on the map is cut).
function isTruncatedRoute(id) {
    if (!clipEndpointsData) return false;
    if (!truncatedRouteIds) buildTruncatedSets();
    return truncatedRouteIds.has(String(id));
}

// A trail is truncated when some clip endpoint's nearest end vertex
// belongs to a feature carrying this trail_name. A short named segment
// fully inside the map is NOT truncated even if its relation is: the
// relation being clipped elsewhere doesn't shorten this trail's own
// length on the map.
function isTruncatedTrail(name) {
    if (!clipEndpointsData || !name) return false;
    if (!truncatedTrailNames) buildTruncatedSets();
    return truncatedTrailNames.has(name);
}

// Stamp `visible_lanes` on every clip-endpoint feature: how many
// differently colored lines of visible routes end there. Each visible
// route-mode relation is its own line. The visible difficulty-mode
// relations count once between them, since their shared way draws as
// one lane in its rating's color and their arrows are that one color.
function stampClipEndpointVisibleCounts() {
    for (const f of clipEndpointsData.features) {
        const ids = f.properties.route_ids || [];
        let n = 0;
        let rated = 0;
        for (const rid of ids) {
            if (!visibleRoutes.has(rid)) continue;
            if (isRouteMode(rid)) n++;
            else rated = 1;
        }
        f.properties.visible_lanes = n + rated;
    }
}

// Recompute `visible_lanes` on every clip-endpoint feature.
function recomputeClipEndpointVisibility() {
    if (!clipEndpointsData) return;
    const src = map.getSource("clip-endpoints");
    if (!src) return;
    stampClipEndpointVisibleCounts();
    src.setData(clipEndpointsData);
}

// ============================================================
// Bucket model, non-exclusive flags + season mode + emergency toggle
// ============================================================
function rebuildVisibleRoutesSet() {
    visibleRoutes.clear();
    for (const [id, info] of Object.entries(CONFIG.routes)) {
        if (seasonMode === "summer" && info.summer) {
            visibleRoutes.add(id);
            continue;
        }
        if (seasonMode === "winter" && info.winter) {
            visibleRoutes.add(id);
            continue;
        }
        if (emergencyOn && info.emergency) {
            visibleRoutes.add(id);
            continue;
        }
    }
    visibleRoutesVersion++;
}

// Coalescing flag for the deferred half of applyVisibilityChange.
// True while a refresh is queued; an immediate pass clears it to
// absorb the queued one (the timeout callback re-checks and bails).
let _visibilityRefreshPending = false;

function applyVisibilityChange(immediate = false) {
    rebuildVisibleRoutesSet();
    // An open trail popup lists route memberships computed against the
    // OLD visibleRoutes set; close it rather than let it lie. (The tap
    // context needed to rebuild it is long gone.)
    closeTrailPopup();
    // The Finder's in-scope POI cache keys off visibleRoutes. Drop it
    // synchronously (not in the deferred pass) so a finder keystroke
    // landing between the tap and the refresh recomputes against the
    // new set instead of serving the stale cache.
    invalidateFinderPoiScope();
    // Per-route visibility flips are worker-free layout changes:
    // toggled-off routes vanish (and newly eligible ones appear) in
    // the tap's own frame. A newly shown route paints with the prior
    // mode's lane offsets until the deferred setData re-tiles, but
    // that transient window always existed (the worker re-tile takes
    // 0.3-1 s); the deferral only moves one frame of it to the front.
    // The clip arrows go through updateClipArrowsDim so a highlight
    // keeps them narrowed: a bare bucket flip would show every visible
    // route's arrows over the wash until the deferred pass. The route
    // name labels are left to updateLabels(), the only place that also
    // honors labelMode.
    updateClipArrowsDim();

    // Everything below is the expensive half of a bucket toggle
    // (trails/labels setData recompute, marker proximity, finder +
    // route-panel DOM rebuilds): ~200-500 ms on a phone, which blocked
    // the tap's presentation past the 200 ms INP threshold when it ran
    // here synchronously. It runs after the flip frame paints instead.
    // Every deferred reader consumes visibleRoutes, updated
    // synchronously above, so the pass always sees the final state of
    // a toggle burst; rapid toggles coalesce into one refresh.
    if (immediate) {
        _visibilityRefreshPending = false;   // absorb any queued pass
        _refreshVisibilityDependents();
        return;
    }
    if (_visibilityRefreshPending) return;
    _visibilityRefreshPending = true;
    // rAF alone is NOT "after paint": rAF callbacks run just before
    // the frame presents, so heavy work there would still hold up the
    // tap's paint (and its INP). The rAF pins the upcoming frame; the
    // setTimeout(0) inside it then lands the work in a task right
    // after that frame paints.
    requestAnimationFrame(() => {
        setTimeout(() => {
            if (!_visibilityRefreshPending) return;
            _visibilityRefreshPending = false;
            _refreshVisibilityDependents();
        }, 0);
    });
}

// The deferred half of applyVisibilityChange(); see the scheduling
// comments there. Boot calls it synchronously via
// applyVisibilityChange(true): init() continues straight into
// initRoutePanel(), which measures the route-panel rows this pass
// builds (routePanelDefaultCollapsed), so the rows must exist before
// applyVisibilityChange returns, not a frame later.
function _refreshVisibilityDependents() {
    updateTrailDisplay();
    applyBasemapDrawnPathFilter();
    updateMarkerProximity();
    rebuildFinderList();
    rebuildRoutePanel();
    pruneInvisibleHighlights();
    renderTrailChip();
    // If the highlighted entity is no longer visible, clear it. One
    // chain, because clearing a route highlight leaves `highlight` null.
    if (highlight) {
        if (highlight.kind === "route") {
            if (!visibleRoutes.has(highlight.key)) clearHighlight();
        } else if (highlight.kind === "rating") {
            // Gone with its key row when no visible way of that rating is
            // left; otherwise its length may have changed.
            if (!keyRatings().includes(highlight.key)) clearHighlight();
            else refreshRatingChipStats();
        }
    }
}

// laneInputsKey() of the data the "trails" source holds. The boot
// visibility pass would otherwise recompute and re-send the data
// loadTrails just added, one redundant worker re-tile.
let trailsSourceKey = null;

function updateTrailDisplay() {
    const source = map.getSource("trails");
    const inputs = laneInputsKey();
    if (source && inputs !== trailsSourceKey) {
        trailsSourceKey = inputs;
        source.setData(computeTrailsSourceData());
    }

    // Re-order the lanes for the new visible set (async, seeded).
    refreshLaneGraph();

    // Decorations (difficulty symbols as pre-placed points, trail and
    // route names as pre-clipped lines) are placed in JS. Recompute on
    // every visibility
    // change so ways whose only visible route just toggled off drop
    // out, and so the obstacle / way-length set the placer sees
    // matches the new state.
    updateDecorationsSource();

    recomputeClipEndpointVisibility();

    // applyDimState() rebuilds labels / decoration filters /
    // clip-arrow visibility in a single pass, respecting whether the
    // spotlight dim is currently active.
    applyDimState();
}


// ============================================================
// Spotlight dim
// ============================================================
// Highlighting a route or a rating dims the rest of the map:
//   - The `dim-tint` wash switches on instantly over the basemap (not
//     the lanes); the lane plugin dims the other lanes to the same
//     strength (SCRIM_OPACITY).
//   - Difficulty icons, direction arrows, and clip-arrows narrow HARD to
//     the highlighted route or rating only (not drawn elsewhere, so they
//     don't punch through the tint on other lines). The direction
//     arrows narrow through refreshLaneArrows(), from syncLaneHighlight.
//   - Name labels (route AND trail names, whichever labelMode is
//     active) take a softer treatment in updateLabels(): the ones
//     belonging to the highlight keep the normal scheme color,
//     everything else recolors (fill AND halo) via washDim(): the
//     same black-at-SCRIM_OPACITY blend the wash itself would produce
//     if drawn over that color, so a dimmed label matches the map's
//     dimming exactly instead of drifting toward its own look. Labels
//     stay visible rather than hiding, a rider retracing the network
//     to reach the highlight still needs to read the connecting
//     names. A route highlight brightens that route's name + the
//     trail names along it; a rating brightens its own ways' labels.
//   - POI markers (DOM overlay, above the WebGL canvas) recolor
//     toward the same wash unless adjacent to the highlight, via
//     washMarkerElement() in updateMarkerDimState(). Recolored rather
//     than faded, for the same reason as labels: fading opacity would
//     let the basemap show through the marker.
// The wash and the menu backdrops share one scrim density and are never
// both animated at once; see refreshSpotlightDim().
// Clearing the highlight restores normal visibility in one pass via
// applyDimState().

// Per-route clip-arrow visibility. Clip-arrow layers are route-scoped
// (one layer per route), so this is straight visibility toggling.
// The continuation arrows narrow to the highlight while the map is
// dimmed, and the ones that stay are part of it: the lifted route's
// (or, for a lifted rating, every visible difficulty-mode relation's
// layer cut down to the endpoints whose way carries the rating), so
// they show the lift's yellow rim
// (the clip-arrow-glow twin under each arrow) and the arrow reads as
// the lifted line leaving the map. Without a highlight every arrow
// follows its route's bucket visibility and the rim is hidden, and an
// end that several lines share shows the one shared arrow in place of
// theirs (clipArrowIconColor). Also re-applies the arrows'
// scheme-contrasting colors, so a scheme toggle lands here
// (applyMapPaintForScheme).
function updateClipArrowsDim() {
    const dim = highlight != null;
    const kind = dim ? highlight.kind : null;
    const key = dim ? highlight.key : null;
    const byRating = kind === "rating";
    const tokens = mapPaintTokens();
    const halo = tokens.arrowHalo;
    if (map.getLayer("clip-arrow-shared")) {
        map.setPaintProperty("clip-arrow-shared", "icon-color", tokens.sharedArrowFill);
        map.setPaintProperty("clip-arrow-shared", "icon-halo-color", halo);
        map.setLayoutProperty("clip-arrow-shared", "visibility", dim ? "none" : "visible");
    }
    for (const routeId of Object.keys(CONFIG.routes)) {
        const layerId = `clip-arrow-${routeId}`;
        const glowId = `clip-arrow-glow-${routeId}`;
        if (!map.getLayer(layerId)) continue;
        // Baseline: clip-arrows follow the route's bucket visibility.
        let vis = visibleRoutes.has(routeId);
        if (vis && dim) {
            vis = byRating ? !isRouteMode(routeId) : routeId === key;
        }
        const routeFilter = routeClipArrowFilter(routeId, dim);
        const filter = byRating
            ? ["all", routeFilter, ["==", ratingMatchExpr((k) => k), key]]
            : routeFilter;
        map.setFilter(layerId, filter);
        map.setPaintProperty(layerId, "icon-halo-color", halo);
        map.setLayoutProperty(layerId, "visibility", vis ? "visible" : "none");
        if (map.getLayer(glowId)) {
            map.setFilter(glowId, filter);
            map.setLayoutProperty(glowId, "visibility", vis && dim ? "visible" : "none");
        }
    }
}

// True while an About/Welcome modal is on screen. These are the only
// surfaces with a full-viewport backdrop that covers (and must dim) an
// Options panel sitting behind them, see refreshSpotlightDim. Search /
// Options are overlays, NOT modals, and are deliberately excluded.
function anyModalOpen() {
    return isAboutOpen() || isWelcomeOpen();
}

// Drive the in-map spotlight wash + mirror its state onto <body
// class="has-spotlight"> for CSS.
//
// Why not couple this to whether a *menu overlay* is open? Because the
// wash (a WebGL background layer) and an overlay's own scrim (a CSS layer)
// are two independent black layers, and two fading black layers don't
// composite to a constant: `1−(1−a)(1−b)` dips below the target mid-fade,
// and the WebGL vs CSS easings differ, so a cross-fade makes the map
// "breathe". So two scrims never animate at once. The wash is steady
// (and instant) while a highlight is active, and the Search/Options
// overlays suppress THEIR OWN scrim while .has-spotlight is set (CSS), so
// the steady wash shows through, opening a menu over a highlight, or
// switching results, changes nothing about the wash.
//
// A/W MODAL EXCEPTION: the wash yields to an About/Welcome modal. That
// modal's backdrop covers the whole viewport, including the Options
// panel behind it, and dims it. The in-map wash can't dim that panel (a
// DOM box above the WebGL canvas), and keeping the wash on would also
// double-dim the map under the backdrop. So while a modal is open the
// wash is suppressed and the modal backdrop (same --scrim-opacity) is the
// single scrim, dimming map + panel uniformly whether or not a highlight
// is active. (Overlays are excluded from anyModalOpen(), so the wash
// stays on behind a Search sheet, the highlighted route still reads.)
function refreshSpotlightDim() {
    if (!map) return;
    const on = highlight != null && !anyModalOpen();
    // Guard the layer, not the whole function: the body class must stay
    // in sync even when dim-tint is momentarily absent (style rebuild),
    // or a stale .has-spotlight would leave every overlay scrimless.
    if (map.getLayer("dim-tint")) {
        map.setPaintProperty("dim-tint", "background-opacity", on ? SCRIM_OPACITY : 0);
    }
    // The lane plugin dims the other routes for a lifted route, at the
    // wash's strength while the wash is up and not at all when a modal
    // takes over, so the two never double up.
    syncLaneHighlight();
    document.body.classList.toggle("has-spotlight", on);
}

// One-shot sync of everything that responds to dim + highlight state.
// Called from highlightRoute / highlightRating / clearHighlight, and
// from updateTrailDisplay() so season/emergency toggles don't
// accidentally re-enable non-highlighted labels under an active dim.
function applyDimState() {
    refreshSpotlightDim();
    updateLabels();
    updateDecorationsHighlight();
    updateClipArrowsDim();
    updateMarkerDimState();
}

// sRGB channels (0-255) of any CSS color. Uses a 1×1 canvas so it
// resolves hex, rgb(), and named colors (an OSM `colour` tag can be
// any of these) without a bespoke parser; an unparseable value leaves
// the prior valid fill (#000) → treated as dark. Cheap: called once
// per route highlight / scheme toggle.
let _lumCtx = null;
function parseColorRgb(cssColor) {
    if (!_lumCtx) {
        const c = document.createElement("canvas");
        c.width = c.height = 1;
        _lumCtx = c.getContext("2d", { willReadFrequently: true });
    }
    _lumCtx.fillStyle = "#000000";
    _lumCtx.fillStyle = cssColor;   // invalid input keeps the prior value
    _lumCtx.fillRect(0, 0, 1, 1);
    const [r, g, b] = _lumCtx.getImageData(0, 0, 1, 1).data;
    return [r, g, b];
}


// ["match", <the feature's key>, ...] with `pick(key)` as each branch
// and `unrated` as the fallback, pick("") unless given. The key is
// wayKey's, read from its tag (and freeride on an IMBA map), so an
// unrated freeride way ("f") and an off-scale value fall to unrated as
// the lanes draw them. For features that carry a rating but no color
// key: the clip endpoints, whose layers are per route and so know the
// relation an unrated endpoint continues.
function ratingMatchExpr(pick, unrated) {
    const prop = TECH_ASPECT.prop;
    const key = SCHEME.freeride
        ? ["concat", ["get", prop],
            ["case", ["==", ["get", "freeride"], true], FREERIDE_KEY_SUFFIX, ""]]
        : ["to-string", ["get", prop]];
    const expr = ["match", key];
    for (const k of SCHEME_KEYS.keys()) expr.push(k, pick(k));
    expr.push(unrated === undefined ? pick("") : unrated);
    return expr;
}

function highlightRoute(routeId) {
    const info = CONFIG.routes[routeId];
    if (!info) return;
    // A difficulty-mode relation draws no lanes of its own (its ways
    // draw their rating's lanes), so there is nothing to lift; its
    // ways answer to the rating rows instead.
    if (!isRouteMode(routeId)) return;
    // Single-highlight invariant across kinds: drop any POI highlight
    // (rings, force-mounted markers, open popup) before lighting a
    // route.
    clearPoiHighlight();
    closeTrailPopup();
    highlight = { kind: "route", key: routeId };

    // The route stays exactly as drawn, dashes and all: the lane plugin
    // lifts it above the other routes with a yellow halo, the tap lift's
    // color, and dims the rest (syncLaneHighlight, through applyDimState
    // below). The chip carries the route's own color and dash.

    // Fit bounds to the route
    fitToRouteOrTrail({ routeId });

    // Show chip with per-route stats. routeIndex carries the same
    // distance value as the Finder rows; routeStatsText returns ""
    // when distance is off or unavailable, in which case the chip
    // just shows label + swatch.
    const indexEntry = routeIndex.find((r) => r.id === routeId);
    showHighlightChip({
        label: info.name,
        stats: indexEntry ? routeStatsText(indexEntry) : "",
        // Swatch model built from CONFIG directly (not indexEntry) so
        // the chip renders correctly even if routeIndex isn't built
        // yet.
        line: routeSwatchModel(info),
    });

    applyDimState();

    // Mark this route's panel key row as the selected one.
    syncRoutePanelActiveRow();
}

// A finder trail result, and a /t/ share link, is a look, not a
// selection: the camera fits the trail, then the
// popup a tap opens appears on it, with its lift. A trail is found
// once and then ridden by eye, like a place, so it gets no chip,
// lift or wash.
//
// The popup waits for the camera (onCameraArrival): lane positions are
// laid out per zoom, so the anchor is snapped to the lane only once the
// fit has settled. The pending state is separate from the POI one, and
// everything that opens or closes a trail popup or replaces the view
// cancels it (openTrailPopup, closeTrailPopup, clearHighlight), so a
// late popup never lands over a newer choice.
let _trailPopupCancel = null;

function cancelPendingTrailPopup() {
    _pendingSpot = null;
    if (_trailPopupCancel) {
        _trailPopupCancel();
        _trailPopupCancel = null;
    }
}

function showTrail(trailName) {
    // A finder pick shows one thing: whatever was highlighted before
    // (a route, a rating, a place) goes, as a route pick clears a trail
    // popup. A trail carries no chip, so without this the old chip and
    // its dim would sit under the new popup with nothing to say the
    // two are unrelated.
    clearHighlight();
    closeTrailPopup();
    fitToRouteOrTrail({ trailName });
    const run = longestVisibleTrailRun(trailName);
    if (!run) return;
    _trailPopupCancel = onCameraArrival(() => {
        cancelPendingTrailPopup();
        openTrailPopupOnRun(trailName, run);
        // The fit's moveend stored the view before the popup existed,
        // with no trail in it; store again now that there is one.
        saveView();
    });
}

// The popup anchor for a trail: the middle, by length, of its longest
// visible run. A single run rather than the whole trail's middle, which
// for a trail in pieces could fall between them, off every lane.
// Maps with rating lanes read the lane plugin's input for the current
// visibility pass; the others read the ways with a visible parent, the
// ones the lanes draw. Returns { mid, properties } or null.
function longestVisibleTrailRun(trailName) {
    let candidates;
    if (hasRatingLanes()) {
        candidates = difficultyVisibleFeatures || [];
    } else {
        candidates = routesData ? routesData.features.filter((f) => {
            const p = f.properties;
            return wayParents(p).some((id) => visibleRoutes.has(id));
        }) : [];
    }
    let best = null;
    let bestLen = 0;
    for (const f of candidates) {
        if (f.properties.trail_name !== trailName) continue;
        const parts = f.geometry.type === "LineString"
            ? [f.geometry.coordinates] : f.geometry.coordinates;
        for (const coords of parts) {
            const len = lineLengthMeters(coords);
            if (len > bestLen) {
                bestLen = len;
                best = { coords, properties: f.properties };
            }
        }
    }
    if (!best) return null;
    const { coords } = best;
    let walked = 0;
    let mid = coords[0];
    for (let i = 1; i < coords.length; i++) {
        walked += lineLengthMeters([coords[i - 1], coords[i]]);
        mid = coords[i];
        if (walked >= bestLen / 2) break;
    }
    return { mid: [mid[0], mid[1]], properties: best.properties };
}

// Snaps the run's middle vertex to the lane and opens the tap popup
// there. The tolerance is generous because the vertex is the way's
// centerline and a routes map's lanes are offset into a bundle beside
// it; the nearest lane wins, so the extra reach costs no accuracy, and
// a hit on a different trail is refused rather than described.
function openTrailPopupOnRun(trailName, run) {
    const tolerancePx = 30;
    const named = (hit) => (hit && hit.properties
        && hit.properties.trail_name === trailName ? hit : null);
    let hit = null;
    if (laneLayer) {
        hit = named(laneLayer.queryLaneAt(run.mid, map.getZoom(), tolerancePx))
            || named(laneLayer.queryLane(map.project(run.mid), tolerancePx));
    }
    if (hit) {
        openTrailPopup(hit, hit.lngLat || run.mid, { scope: "trail" });
        return;
    }
    // Not expected: the lanes draw every visible way. If the lane layer
    // is missing or its last build does not reach the run, the popup
    // still answers, at the raw vertex and from the way's own facts,
    // which carry the same trail_name, rating and one-way the lane
    // graph keeps. It has no edge, which only an unnamed way needs.
    const p = run.properties;
    const route = p.route_id;
    openTrailPopup({
        route,
        routes: wayParents(p),
        edge: null,
        properties: p,
    }, run.mid, { scope: "trail" });
}

// A trail's index entry, stamped for the current visibility pass:
// refreshTrailLengths (length, every map) and refreshTrailRatings
// (ratings, maps with rating lanes). Model-agnostic so the popup and
// the finder row read it the same way on any map. Undefined for a
// name the index does not hold.
function trailEntry(trailName) {
    refreshTrailRatings();
    refreshTrailLengths();
    return trailIndex.find((t) => t.name === trailName);
}


// Every visible way with one rating (or unrated), from a rating key row
// or a share link. On a map with rating lanes a lane's route IS its
// color key (laneKeyMeta), so the plugin lifts the whole rating exactly
// as it lifts a route (syncLaneHighlight): the ways as drawn, a yellow
// halo, the rest dimmed. The camera fits to the lit ways, as a route
// row does, so every key row answers a tap the same way even when a
// rating spans most of the map.
function highlightRating(rating) {
    if (!hasRatingLanes()) return;
    clearPoiHighlight();
    closeTrailPopup();
    highlight = { kind: "rating", key: rating };

    fitToRouteOrTrail({ colorKey: rating });

    // The chip carries the key row's own mark (a rating's glyph, else
    // the key's line) and, where the map shows distances, the key's
    // visible length.
    const rated = isRatedKey(rating);
    showHighlightChip({
        label: keyName(rating),
        glyph: rated ? difficultyIconDataUrl(rating) : null,
        glyphFreeride: isFreerideKey(rating),
        line: rated ? null : keyLook(rating),
        stats: ratingStatsText(rating),
    });

    applyDimState();
    syncRoutePanelActiveRow();
}

// A rating's distance for its key row and chip, in the rider's units;
// "" when the map does not show distances. Never " shown": a rating
// names a bucket of ways, not one thing with a full length that the
// map could cut.
function ratingStatsText(rating) {
    if (!CONFIG.showDistance) return "";
    const meters = ratingLengths().get(rating);
    return meters ? formatDistance(meters) : "";
}

// The highlighted rating's chip distance, after the rider changes units
// or a visibility toggle changes how much of the rating is on the map.
function refreshRatingChipStats() {
    const statsEl = document.querySelector("#highlight-chip .highlight-chip-stats");
    if (statsEl && CONFIG.showDistance) statsEl.textContent = ratingStatsText(highlight.key);
}

// Pending deferred-popup state for the single-POI highlight path:
// the cancel for highlightPoi's camera arrival, then for its pulse
// hold. REPLACING the highlight must cancel it. Without this, tapping
// POI A then POI B within ~2 s let A's still-armed arrival (its timer,
// or its moveend listener catching B's fly-to) reopen A's popup beside
// B's highlight.
let _poiPopupCancel = null;

function _cancelPendingPoiPopup() {
    if (_poiPopupCancel) {
        _poiPopupCancel();
        _poiPopupCancel = null;
    }
}

// highlightPoi, single POI highlight. Hands off to highlightPoiSet
// (which does the pan/zoom + outline + chip), then opens the
// marker's popup once the camera settles and the first arrival pulse
// has played, so the rider sees where the POI is before the info card
// appears over it.
function highlightPoi(p) {
    if (!p || typeof p.lng !== "number" || typeof p.lat !== "number") return;

    // poiIndex entries always carry a name (buildPoiIndex synthesizes one).
    highlightPoiSet([p], p.name);
    // Record the share descriptor. highlightPoiSet routes through
    // clearRouteTrailHighlight (not clearPoiHighlight), so it never
    // clobbers this; set it after for clarity. See _poiHighlightRef.
    _poiHighlightRef = p.uid || null;

    // Defer popup until the flyTo finishes so the popup positions
    // correctly relative to its new screen position, then hold it for
    // one pulse cycle: opened at the same moment, the card pulled the
    // eye away from the ripple and covered its upper half. Reduced
    // motion has no pulse to wait for. The hold timer takes over the
    // same cancel slot as the arrival, so a new highlight or a clear
    // cancels it (see _cancelPendingPoiPopup).
    const marker = findPoiMarker(p);
    if (marker && typeof marker.getPopup === "function") {
        const popup = marker.getPopup();
        if (popup) {
            const holdMs = window.matchMedia(
                "(prefers-reduced-motion: reduce)").matches ? 0 : POI_PULSE_MS;
            _poiPopupCancel = onCameraArrival(() => {
                const hold = setTimeout(() => {
                    _poiPopupCancel = null;
                    if (!popup.isOpen()) marker.togglePopup();
                }, holdMs);
                _poiPopupCancel = () => clearTimeout(hold);
            });
        }
    }
}

// highlightPoiGroup, for a group of same-type, same-name POIs
// (e.g. all 5 unnamed toilets on the map). Hands off to
// highlightPoiSet which fits bounds + outlines
// each member. No popups (would be visually noisy with multiple
// overlapping cards); the rider can tap an individual marker for
// details, or read the chip ("Toilets (× 3)") for the count.
function highlightPoiGroup(group) {
    if (!group || !group.members || !group.members.length) return;
    // "Toilets (× 4)" rather than "Toilets × 4", the parenthetical
    // count reads as "Toilets, 4 of them" rather than "Toilets
    // multiplied by 4". The count IS the aggregate signal, no need
    // to also flag the row as "All".
    const label = `${group.name} (× ${group.count})`;
    highlightPoiSet(group.members, label, eventGroupSwatch(group.uid));
    // Record the share descriptor (the group's `group:`/`category:` uid).
    _poiHighlightRef = group.uid || null;
}

// Parse a POI share descriptor (the Finder row uid carried in a share
// link's `/p/<ref>` segment) into its shape. Returns one of:
//   { mode: "single",   uid }: a single POI, matched by uid
//   { mode: "group",    type, name }: all POIs of a (type, name)
//   { mode: "group",    type, name, chip }: trail markers of a name whose
//                       map chip reads `chip` (a named post with a ref)
//   { mode: "group",    type, name, kind, group }: event points of a name
//                       and kind, and of one group when `group` is set
//   { mode: "category", category }: all POIs of a category (poiCategory)
// or null if the ref is malformed. The `group:` form splits on the FIRST
// colon after the prefix only, so a POI name containing ":" survives.
// `refgroup:` percent-encodes the chip text, and `kindgroup:` the kind,
// so their first colon is always the separator before the name, and an
// "@" ahead of it is always the one before an event group.
function _parsePoiRef(ref) {
    if (typeof ref !== "string" || !ref) return null;
    if (ref.startsWith("poi:")) {
        return { mode: "single", uid: ref };
    }
    if (ref.startsWith("refgroup:")) {
        const rest = ref.slice("refgroup:".length);
        const sep = rest.indexOf(":");
        if (sep < 0) return null;
        let chip;
        try {
            chip = decodeURIComponent(rest.slice(0, sep));
        } catch (_) {
            return null;
        }
        return { mode: "group", type: POI.TRAIL_MARKER, name: rest.slice(sep + 1), chip };
    }
    if (ref.startsWith("kindgroup:")) {
        const rest = ref.slice("kindgroup:".length);
        const sep = rest.indexOf(":");
        if (sep < 0) return null;
        const [encodedKind, group = ""] = rest.slice(0, sep).split("@");
        let kind;
        try {
            kind = decodeURIComponent(encodedKind);
        } catch (_) {
            return null;
        }
        return { mode: "group", type: POI.EVENT, name: rest.slice(sep + 1), kind, group };
    }
    if (ref.startsWith("group:")) {
        const rest = ref.slice("group:".length);
        const sep = rest.indexOf(":");
        if (sep < 0) return null;
        return { mode: "group", type: rest.slice(0, sep), name: rest.slice(sep + 1) };
    }
    if (ref.startsWith("category:")) {
        const category = ref.slice("category:".length);
        if (!category) return null;
        return { mode: "category", category };
    }
    return null;
}

// The POIs a share descriptor names, limited to the ones the finder
// would list: a link reaches the highlight without the finder's scope
// test, so without it a place by a hidden (winter) trail got a chip
// and no marker.
function poiRefMembers(ref) {
    const parsed = _parsePoiRef(ref);
    if (!parsed) return [];
    let members;
    if (parsed.mode === "single") {
        members = poiIndex.filter((p) => p.uid === parsed.uid);
    } else if (parsed.mode === "group") {
        members = poiIndex.filter((p) => p.type === parsed.type && p.name === parsed.name
            && (parsed.chip === undefined || trailMarkerIdentity(p) === parsed.chip)
            && (parsed.kind === undefined || (p.kind === parsed.kind
                // No group named: any, for a kind whose points are in
                // both groups, and for no kind, the points in neither.
                && (parsed.group ? p.group === parsed.group : !!p.kind || !p.group))));
    } else { // category
        // A bare type still names all of it: links made before event
        // points split into categories say "category:event".
        members = poiIndex.filter((p) => p.type === parsed.category
            || poiCategory(p) === parsed.category);
    }
    return members.filter(_isPoiInSearchScope);
}

// Re-create a POI highlight from a share descriptor, resolving it
// against the LIVE poiIndex (so a rebuilt map highlights its current
// members). Best-effort: silently no-ops if nothing matches, a stale
// link to a since-removed POI just restores the view without a ring.
// Mirrors the route/trail stale-link handling in applyPendingShareHighlight.
function highlightPoiByRef(ref) {
    const parsed = _parsePoiRef(ref);
    const members = poiRefMembers(ref);
    if (!members.length) return;
    if (parsed.mode === "single") {
        highlightPoi(members[0]);
        return;
    }
    const name = parsed.mode === "group"
        ? parsed.name
        : poiCategoryName(parsed.category);
    if (members.length === 1) {
        // The set collapsed to one (data changed since the link was made,
        // or the category now has a lone member), highlight it as a
        // single so the rider still gets the popup + a clean uid ref.
        highlightPoi(members[0]);
        return;
    }
    highlightPoiGroup({
        isGroup: true,
        uid: ref,
        type: members[0].type,
        name,
        count: members.length,
        members,
    });
}

// Find the on-map maplibregl.Marker that corresponds to a poiIndex
// entry. Compares geographic coords (6-decimal precision = ~11cm,
// well below any meaningful POI placement). Returns null if no
// matching marker is currently in the marker pool, happens when the
// POI's layer toggle is off (the marker objects exist but aren't
// .addTo()'d to the map). The popup-open path tolerates null.
function findPoiMarker(p) {
    const list = POI_MARKER_ARRAYS[p.type];
    if (!list) return null;
    const lngEq = (a, b) => Math.abs(a - b) < 1e-6;
    for (const m of list) {
        if (typeof m.getLngLat !== "function") continue;
        const ll = m.getLngLat();
        if (lngEq(ll.lng, p.lng) && lngEq(ll.lat, p.lat)) return m;
    }
    return null;
}

// POI persistent-highlight system.
//
// When the rider taps a POI search result (single OR group), the
// matching markers are outlined in their own shape: highlighter yellow
// plus a halo that flips black/white with the scheme, the way a route
// highlight outlines the route line. The outline stays put while the
// rider pans and zooms, so they can navigate toward whichever one is
// most relevant. Cleared explicitly via the highlight chip's X, the Esc
// key, or by triggering a new highlight (which replaces the set).
//
// No map dim. Once the camera settles on the result, the outline pulses
// outward twice to pull the eye to the spot after the fly-to, then stays
// static (reduced-motion: static only). For single-POI highlights we
// ALSO open the marker's popup so the rider gets the info card
// immediately. For group highlights we skip the popup (would be
// visually noisy with N overlapping cards).
//
// Implementation: CSS classes on the DOM marker elements
// (.is-poi-highlighted, .is-poi-pulsing; see the POI search highlight
// block in style.css). An earlier version drew two fixed 18px circle
// layers on the canvas: they ignored the dark scheme, and wider markers
// ("Mile 0.5" chips, event labels) spilled past them and slid under.

let _highlightedPois = [];                       // module-scope state
// Serializable descriptor of the *current* POI highlight, mirroring the
// Finder row the rider tapped: a single POI's `poi:<type>:<lng>,<lat>`
// uid, a name-group's `group:<type>:<name>` uid (`refgroup:<ref>:<name>`
// for same-named trail markers that share a different ref, `kindgroup:<kind>:<name>`
// or `kindgroup:<kind>@<group>:<name>` for event points), or a category row's `category:<category>` uid. buildShareUrl() serializes this so a POI
// highlight round-trips through a share link the way a route or rating does
// via `highlight`. Set by highlightPoi / highlightPoiGroup, nulled by
// clearPoiHighlight. The single-highlight invariant keeps this and `highlight` mutually exclusive: at most one is non-null.
let _poiHighlightRef = null;
// Marker elements currently wearing the highlight outline (and, briefly,
// the arrival pulse). Tracked so a new highlight or a clear strips
// exactly these instead of scanning every marker.
let _poiHighlightEls = [];
let _poiPulseCancel = null;
// One arrival-pulse cycle; must match the poi-pulse animation duration
// in style.css. highlightPoi holds the info card this long.
const POI_PULSE_MS = 1100;
// Arrival fallback when moveend doesn't come: just past the 700ms
// highlight fly-to.
const POI_ARRIVAL_FALLBACK_MS = 900;

// Run `fn` once the camera arrives: on the next moveend, or after `ms`
// if none comes, whichever is first. The fallback is there because a
// fit or fly that ends where it began fires no reliable moveend.
// Returns a cancel that disarms both; the first to fire disarms the
// other. Callers keep the cancel in one slot per use and call it
// whenever a newer choice replaces theirs, so a late arrival never
// lands over it.
function onCameraArrival(fn, ms = POI_ARRIVAL_FALLBACK_MS) {
    let timer = null;
    const cancel = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        map.off("moveend", arrive);
    };
    const arrive = () => {
        cancel();
        fn();
    };
    map.on("moveend", arrive);
    timer = setTimeout(arrive, ms);
    return cancel;
}

// Hybrid search-scope policy:
//   - Proximity filter (automatic, per-type radius) → POI dropped
//     from search index. If the curator's auto-filter says it's
//     not relevant to any visible trail, the rider shouldn't be
//     surprised by it surfacing in search.
//   - Options toggle off (explicit rider choice) → POI STILL in
//     search index. The rider knows the category exists; this
//     gives them a way to find a specific item without re-enabling
//     the entire category. Selecting a toggle-hidden result
//     force-mounts the type's markers; clearing the highlight
//     rolls them back to hidden. (No chip note, riders figure
//     out the "marker disappears on dismiss" behavior by trying.)
//
// Marker-mount detection (used by pruneInvisibleHighlights and
// other paths) reads MapLibre's internal Marker._map reference,
// set by addTo(map) and nulled by remove(). Private field but
// stable, MapLibre's own code reads it.
function _isPoiCurrentlyVisible(p) {
    const m = findPoiMarker(p);
    return !!(m && m._map);
}

// POI types whose markers can be hidden by the proximity filter.
const _PROXIMITY_TYPES = new Set(
    Object.keys(POI_TYPES).filter((type) => POI_TYPES[type].proximity));

function _proximityThresholdForType(type) {
    const proximity = POI_TYPES[type]?.proximity;
    if (proximity === "trail") return POI_PROXIMITY_METERS;
    if (proximity === "amenity") return POI_AMENITY_PROXIMITY_METERS;
    return Infinity;
}

// True iff the POI is within the type's proximity threshold of any
// currently-visible trail. Toggle state is NOT consulted, toggle-
// hidden POIs stay searchable (force-mounted on selection).
function _isPoiInSearchScope(p) {
    if (!_PROXIMITY_TYPES.has(p.type)) return true;
    return distanceToVisibleTrails(p.lng, p.lat)
        <= _proximityThresholdForType(p.type);
}

// Cached in-scope POI list for the Finder. The scope test walks every
// visible feature's every segment per POI (distanceToVisibleTrails),
// and rebuildFinderList used to recompute it on EVERY keystroke and
// chip tap, millions of point-to-segment calls per input event on a
// large map, tens to hundreds of ms of typing jank on a phone. The
// set only actually changes when the visible-route set does, so
// compute lazily and invalidate on visibility change / POI reload
// (see invalidateFinderPoiScope callers).
let _finderPoiScopeCache = null;

function invalidateFinderPoiScope() {
    _finderPoiScopeCache = null;
}

function finderPoisInScope() {
    if (!_finderPoiScopeCache) {
        _finderPoiScopeCache = poiIndex.filter(_isPoiInSearchScope);
    }
    return _finderPoiScopeCache;
}

function _markerArrayForType(type) {
    return POI_MARKER_ARRAYS[type] || null;
}

// Force-show machinery: when a highlight lands on POIs of a type
// whose Options toggle is OFF, mount that type's markers
// temporarily so the outlined markers are on the map. Toggle state
// in localStorage is NOT touched. On highlight clear (or
// replacement), the markers come back off.
//
// Only the toggle-off case needs handling: proximity-hidden POIs
// are excluded from search (and therefore from highlights) before
// they get here, so there's no proximity-force-mount path.
let _forcedPoiTypes = new Set();

function _forcePoiType(type) {
    if (_forcedPoiTypes.has(type)) return;
    const rowId = POI_TYPES[type]?.toggleRowId;
    if (!rowId) return;
    // Toggle ON → markers already mounted (modulo proximity, which
    // the search-scope filter has already enforced before we got
    // here). No force-mount needed.
    //
    // The row's data-on is the toggle's truth, the same one
    // updateMarkerProximity reads. Stored value plus default_visible
    // is not: a curator's forced_visible turns the row on without
    // storing anything, and a type wrongly taken as off here gets
    // its whole mounted layer unmounted when the highlight clears.
    if (document.getElementById(rowId)?.getAttribute("data-on") === "true") return;
    const arr = _markerArrayForType(type);
    if (!arr) return;
    // For proximity-filtered types, mount only the proximity-IN
    // markers, same set updateMarkerProximity() would mount if the
    // toggle were on. Force-mounting EVERY marker including
    // proximity-OUT ones would leave "ghost" markers without rings,
    // visually inconsistent with what the rider saw in search.
    // Already-mounted markers are skipped: addTo would remove and
    // re-mount them, closing an open popup (see updateMarkerProximity).
    if (_PROXIMITY_TYPES.has(type)) {
        const threshold = _proximityThresholdForType(type);
        for (const m of arr) {
            if (m._map) continue;
            const { lng, lat } = m.getLngLat();
            if (distanceToVisibleTrails(lng, lat) <= threshold) {
                m.addTo(map);
            }
        }
    } else {
        for (const m of arr) if (!m._map) m.addTo(map);
    }
    _forcedPoiTypes.add(type);
    invalidateObstaclesCache();
    if (map && map.getSource("trail-decorations")) {
        updateDecorationsSource();
    }
}

function _unforcePoiType(type) {
    if (!_forcedPoiTypes.has(type)) return;
    _forcedPoiTypes.delete(type);
    const arr = _markerArrayForType(type);
    if (!arr) return;
    // We only force when the toggle is off, so unforce always means
    // unmount everything. (If the rider flipped the toggle ON during
    // the highlight, the toggle handler removed us from the set
    // before we got here, so this branch wouldn't run.)
    for (const m of arr) m.remove();
    invalidateObstaclesCache();
    if (map && map.getSource("trail-decorations")) {
        updateDecorationsSource();
    }
}

function _reconcileForcedTypes(newTypes) {
    // Snapshot, _unforcePoiType mutates the set.
    for (const t of Array.from(_forcedPoiTypes)) {
        if (!newTypes.has(t)) _unforcePoiType(t);
    }
    for (const t of newTypes) _forcePoiType(t);
}

// The same for event groups: a highlighted point's group shows whole,
// zones and lines too, until the highlight goes. Kept apart from the
// saved choice, so nothing is stored and the group's row still says what
// the rider set. A group that is already on is held here as well, so one
// turned off under a pick goes only once the pick clears.
let _forcedEventGroups = new Set();

function _reconcileForcedEventGroups(pois) {
    _forcedEventGroups = new Set(pois.map((p) => p.group).filter(Boolean));
    applyEventGroups();
}

// Called by every POI toggle handler AFTER its own marker logic
// has run. Three jobs:
//   (a) drop the type from _forcedPoiTypes (rider took manual
//       control, so we relinquish ownership);
//   (b) if a highlight is currently active, re-reconcile against
//       its types, covers "rider toggled off the type that's
//       highlighted" by re-mounting via force-show, and "rider
//       toggled on a force-mounted type" by no-op'ing (markers are
//       now mounted by the toggle handler itself).
function _onPoiToggleChange(type) {
    _forcedPoiTypes.delete(type);
    if (_highlightedPois.length > 0) {
        const types = new Set(_highlightedPois.map((p) => p.type));
        _reconcileForcedTypes(types);
    }
}

// Drop POIs from the active highlight set if their markers have
// been hidden since the highlight was set. Called whenever something
// changes marker mount state (POI toggle flipped, route visibility
// changed, etc.). If every highlighted POI is now hidden, clear the
// highlight entirely; if some remain visible, re-render with just
// those (chip label intentionally not updated, the rider's mental
// model is "I highlighted Toilets × 4", and 3-of-4 still being on
// the map is a degraded but coherent state).
function pruneInvisibleHighlights() {
    if (_highlightedPois.length === 0) return;
    const stillVisible = _highlightedPois.filter(_isPoiCurrentlyVisible);
    if (stillVisible.length === _highlightedPois.length) return;
    if (stillVisible.length === 0) {
        clearPoiHighlight();  // also hides the chip
    } else {
        _highlightedPois = stillVisible;
        syncPoiHighlightMarkers(_highlightedPois);
    }
}

function _cancelPoiPulse() {
    if (_poiPulseCancel) {
        _poiPulseCancel();
        _poiPulseCancel = null;
    }
}

// Move the outline to `pois`' markers. The marker elements persist
// across toggle mount/unmount (createPoiMarkers builds them once), so a
// force-mounted or re-mounted marker keeps its class.
function syncPoiHighlightMarkers(pois) {
    _cancelPoiPulse();
    for (const el of _poiHighlightEls) {
        el.classList.remove("is-poi-highlighted", "is-poi-pulsing");
    }
    _poiHighlightEls = [];
    for (const p of pois) {
        const m = findPoiMarker(p);
        if (!m) continue;
        const el = m.getElement();
        el.classList.add("is-poi-highlighted");
        _poiHighlightEls.push(el);
    }
}

// Start the arrival pulse once the camera settles on the highlight: a
// pulse played during the fly-to happens while the marker is still
// sliding into place, where the eye isn't yet (onCameraArrival).
function pulsePoiHighlightOnArrival() {
    _cancelPoiPulse();
    _poiPulseCancel = onCameraArrival(() => {
        _poiPulseCancel = null;
        for (const el of _poiHighlightEls) {
            // Re-adding the class alone won't restart a finished CSS
            // animation on a repeat highlight of the same marker; the
            // reflow between remove and add does.
            el.classList.remove("is-poi-pulsing");
            // eslint-disable-next-line no-unused-expressions
            el.offsetWidth;
            el.classList.add("is-poi-pulsing");
        }
    });
}

// Set the persistent POI highlight to a list of POIs. Pans/zooms to
// fit them all, outlines the markers, shows the highlight chip with the
// label and count.
function highlightPoiSet(pois, label, groupSwatch) {
    if (!pois || !pois.length) return;

    // Disarm the previous highlight's deferred popup (moveend +
    // safety timer) BEFORE this set replaces it, otherwise the old
    // timer fires mid/post-transition and reopens the old popup next
    // to the new highlight.
    _cancelPendingPoiPopup();
    // Close any popup left open on the *previous* highlighted POIs
    // before the set is overwritten, otherwise a stale info card from
    // the prior search lingers beside the new one (the chip only ever
    // shows the latest). Must run before _highlightedPois is reassigned.
    closeHighlightedPoiPopups();
    closeTrailPopup();
    // Drop any route/trail highlight so the POI outlines don't sit on top
    // of a stale lift, then resync the spotlight dim / dimmed labels /
    // narrowed decorations that key off `highlight` (POIs never dim).
    clearRouteTrailHighlight();
    applyDimState();

    _highlightedPois = pois.slice();
    syncPoiHighlightMarkers(_highlightedPois);

    // Force-mount any toggle-hidden types in the highlight so the
    // outlined markers are on the map. Proximity-hidden POIs aren't
    // reachable here (search-scope filter excludes them), so this
    // only fires when the rider deliberately turned a category off.
    const newTypes = new Set(_highlightedPois.map((p) => p.type));
    _reconcileForcedTypes(newTypes);
    _reconcileForcedEventGroups(_highlightedPois);

    // Fit map. Single → flyTo with zoom-up. Multiple → fitBounds.
    if (_applyingPendingView) {
        // Restored or shared view: the camera stays where the rider left it.
    } else if (_highlightedPois.length === 1) {
        const p = _highlightedPois[0];
        map.flyTo({
            center: [p.lng, p.lat],
            zoom: Math.max(map.getZoom(), 15),
            offset: keyCardFlyOffset(60),
            duration: 700,
        });
    } else {
        let minLng = Infinity, maxLng = -Infinity;
        let minLat = Infinity, maxLat = -Infinity;
        for (const p of _highlightedPois) {
            if (p.lng < minLng) minLng = p.lng;
            if (p.lng > maxLng) maxLng = p.lng;
            if (p.lat < minLat) minLat = p.lat;
            if (p.lat > maxLat) maxLat = p.lat;
        }
        // Degenerate (all same coords), fall through to single-pan.
        if (minLng === maxLng && minLat === maxLat) {
            map.flyTo({
                center: [minLng, minLat],
                zoom: Math.max(map.getZoom(), 15),
                offset: keyCardFlyOffset(60),
                duration: 700,
            });
        } else {
            map.fitBounds(
                [[minLng, minLat], [maxLng, maxLat]],
                { padding: keyCardFitPadding(80), maxZoom: 16, duration: 700 },
            );
        }
    }
    pulsePoiHighlightOnArrival();

    // Highlight chip, re-uses the existing chip element. A POI has an
    // identity of its own (P, TH, the hub hexagon, the event flag), so
    // the chip shows that icon the way a route highlight shows the
    // route's swatch; the map outlines that same icon.
    // Every highlight set is single-type (one place, a same-name
    // group, or a category), so the yellow ring-color dot is only a
    // fallback for a mixed set.
    const types = new Set(pois.map((p) => p.type));
    showHighlightChip({
        label,
        color: TAP_GLOW_COLOR,
        poiType: types.size === 1 ? pois[0].type : null,
        // Trail markers show their own chip ("23") when the whole set
        // shares it; mixed labels keep the generic "#".
        markerLabel: groupSwatch ? undefined
            : sharedTrailMarkerLabel(pois) ?? sharedPostLabel(pois),
        eventKind: groupSwatch || sharedEventKind(pois),
        eventColor: groupSwatch ? undefined : sharedEventColor(pois),
        stats: "",
    });
}

// Close any popup left open on the currently-highlighted POIs. Only
// single-POI highlights open a popup (highlightPoi); groups don't, so
// for those this loop finds nothing open. Reuses findPoiMarker rather
// than tracking popup state separately. Call BEFORE _highlightedPois is
// cleared or reassigned, while the markers are still resolvable.
function closeHighlightedPoiPopups() {
    for (const p of _highlightedPois) {
        const m = findPoiMarker(p);
        const popup = m && typeof m.getPopup === "function" && m.getPopup();
        if (popup && popup.isOpen()) popup.remove();
    }
}

function clearPoiHighlight() {
    // Drop the share descriptor unconditionally, clearing the POI
    // highlight always invalidates it, and the early-return below only
    // skips marker teardown when nothing's mounted (ref already null then).
    _poiHighlightRef = null;
    if (_highlightedPois.length === 0 && _forcedPoiTypes.size === 0) return;
    // A stale info card from the prior search must not outlive its
    // highlight, disarm the deferred popup (or it would re-open one
    // up to about 2 s AFTER the clear: the arrival fallback plus the
    // pulse hold) and close any open card before we
    // drop the set.
    _cancelPendingPoiPopup();
    closeHighlightedPoiPopups();
    _highlightedPois = [];
    syncPoiHighlightMarkers(_highlightedPois);
    // Roll back any types we'd force-mounted. Snapshot, _unforcePoiType
    // mutates the set as we iterate.
    for (const t of Array.from(_forcedPoiTypes)) {
        _unforcePoiType(t);
    }
    _reconcileForcedEventGroups([]);
    hideHighlightChip();
}

// Clear only the route or rating highlight (the `highlight` state var
// and everything that follows it). Split out from clearHighlight() so
// the POI path can drop a stale route or rating highlight without tearing down and
// re-mounting POI markers, highlightPoiSet keeps its own forced-type
// reconcile for flicker-free POI→POI switches.
function clearRouteTrailHighlight() {
    highlight = null;
    syncLaneHighlight();
    // Panel active-row mark follows the highlight lifecycle. Synced
    // here (not in clearHighlight) so POI highlights, which route
    // through this teardown, not clearHighlight, also unmark the row.
    syncRoutePanelActiveRow();
}

function clearHighlight() {
    // A finder trail popup still waiting for its camera belongs to the
    // view being cleared.
    cancelPendingTrailPopup();
    clearRouteTrailHighlight();
    // POI outlines + chip, clearPoiHighlight is a no-op if nothing's
    // currently highlighted, and it tears down the chip itself, so
    // calling it here unifies the chip's clear path for both
    // route/trail highlights and POI highlights.
    clearPoiHighlight();
    hideHighlightChip();

    // Dim follows highlight lifecycle, tear it down here.
    applyDimState();
}

// colorKey matches a way by its bucket under the current visibility
// (featureColorKey), the same set highlightRating lights; "" is a real
// key (unrated), so the selectors test for undefined, not falsiness.
function fitToRouteOrTrail({ routeId, trailName, colorKey }) {
    if (_applyingPendingView) return;
    if (!routesData) return;
    let minLng = Infinity, minLat = Infinity, maxLng = -Infinity, maxLat = -Infinity;
    let hasCoords = false;

    for (const f of routesData.features) {
        const props = f.properties;
        let match = false;
        if (routeId !== undefined) {
            match = wayParents(props).includes(routeId);
        } else if (trailName !== undefined) {
            // Visible stretches only, as longestVisibleTrailRun and the
            // finder's length count them: a name that also runs on a
            // hidden (winter-only, emergency) relation would otherwise
            // frame a stretch the map is not drawing.
            match = props.trail_name === trailName
                && wayParents(props).some((id) => visibleRoutes.has(id));
        } else if (colorKey !== undefined) {
            match = featureColorKey(props) === colorKey;
        }
        if (!match) continue;

        const coords = f.geometry.type === "LineString"
            ? f.geometry.coordinates
            : f.geometry.coordinates.flat();
        for (const [lng, lat] of coords) {
            if (lng < minLng) minLng = lng;
            if (lng > maxLng) maxLng = lng;
            if (lat < minLat) minLat = lat;
            if (lat > maxLat) maxLat = lat;
            hasCoords = true;
        }
    }

    if (!hasCoords) return;
    map.fitBounds(
        [[minLng, minLat], [maxLng, maxLat]],
        { padding: keyCardFitPadding(60), duration: 500, maxZoom: 16 }
    );
}

// The expanded key card stays open after a row tap, and on a phone it
// covers up to half the screen, so a uniform pad lands the line the
// rider asked for behind the card they tapped. Fit into the larger of
// the two free rectangles the card leaves (above it, or beside it) by
// growing that one side; that is the bottom on a portrait phone and the
// side in landscape, with no width rule. Too little room either way,
// or no expanded card, keeps the uniform pad unchanged.
const KEY_CARD_FIT_MARGIN = 12;
const KEY_CARD_FIT_MIN_PX = 160;

function keyCardFitPadding(pad) {
    const wrap = document.getElementById("route-panel");
    const card = document.getElementById("route-panel-card");
    if (!wrap || !card || wrap.classList.contains("hidden")
        || wrap.classList.contains("is-collapsed")
        || wrap.classList.contains("no-key")) return pad;
    const c = card.getBoundingClientRect();
    const m = map.getContainer().getBoundingClientRect();
    if (c.width === 0 || c.height === 0 || c.left >= m.right || c.right <= m.left
        || c.top >= m.bottom || c.bottom <= m.top) return pad;
    // The card is docked bottom-right: its extent runs from its top
    // (or left) edge to the container's bottom (or right) edge, the
    // dock gap included.
    const bottom = m.bottom - c.top + KEY_CARD_FIT_MARGIN;
    const right = m.right - c.left + KEY_CARD_FIT_MARGIN;
    const aboveW = m.width - 2 * pad, aboveH = m.height - pad - bottom;
    const besideW = m.width - pad - right, besideH = m.height - 2 * pad;
    const useAbove = aboveW * aboveH >= besideW * besideH;
    const w = useAbove ? aboveW : besideW;
    const h = useAbove ? aboveH : besideH;
    if (w < KEY_CARD_FIT_MIN_PX || h < KEY_CARD_FIT_MIN_PX) return pad;
    return useAbove
        ? { top: pad, right: pad, bottom: Math.max(pad, bottom), left: pad }
        : { top: pad, right: Math.max(pad, right), bottom: pad, left: pad };
}

// A single point has no bounds to fit, so the same free rectangle
// becomes an offset: the point lands at that rectangle's center rather
// than the map's, which an open card on a phone covers. `offset`, not
// `padding`, because flyTo's padding stays on the transform and would
// shift every later camera move (Locate, the next fit). No expanded
// card keeps a zero offset, the camera it had before. Callers pass the
// route fit's 60, not the POI set's 80: a point needs no margin for its
// own extent, and at 80 a 320x568 phone's free rectangle falls under
// KEY_CARD_FIT_MIN_PX and the point stays under the card.
function keyCardFlyOffset(pad) {
    const p = keyCardFitPadding(pad);
    if (typeof p === "number") return [0, 0];
    return [(p.left - p.right) / 2, (p.top - p.bottom) / 2];
}

function showHighlightChip({ label, color, stats, line, glyph, glyphFreeride, poiType, markerLabel, eventKind, eventColor }) {
    const chip = document.getElementById("highlight-chip");
    if (!chip) return;
    const swatch = chip.querySelector(".highlight-chip-swatch");
    const labelEl = chip.querySelector(".highlight-chip-label");
    const statsEl = chip.querySelector(".highlight-chip-stats");
    // Swatch: rebuilt on every call. `line` (optional) is a
    // routeSwatchModel-shaped object ({color, dashed, dashCap,
    // dashColors}); when present the chip renders the same line
    // swatch the key and finder rows use (routeSwatchEl): a flat bar
    // for solid routes and trails, the mini-SVG ribbon for dashed
    // routes. Point highlights (POIs) pass `poiType` and get that
    // type's icon, or `color` alone for the dot. Rebuilding rather
    // than mutating means a POI highlight following a route gets its
    // icon back without SVG-vs-span special cases.
    if (swatch) {
        let next;
        if (line) {
            next = routeSwatchEl(line, "highlight-chip-swatch is-line");
        } else if (glyph) {
            // A rating highlight: the rating's glyph, a data URL from
            // difficultyIconDataUrl.
            next = document.createElement("img");
            next.className = "highlight-chip-swatch is-glyph";
            if (glyphFreeride) next.classList.add("is-freeride");
            next.src = glyph;
            next.alt = "";
        } else if (poiType) {
            // The search row's icon (same .layer-swatch recipe), sized
            // for the chip by .highlight-chip-swatch.is-poi.
            next = document.createElement("span");
            next.className = "highlight-chip-swatch is-poi layer-swatch";
            next.setAttribute("aria-hidden", "true");
            poiSwatchContent(next, poiType, markerLabel, eventKind, eventColor);
        } else {
            next = document.createElement("span");
            next.className = "highlight-chip-swatch";
            next.setAttribute("aria-hidden", "true");
            // backgroundColor, not the background shorthand: a route
            // color can come from an OSM tag, and the shorthand accepts
            // url(), which would make the browser fetch from any host.
            next.style.backgroundColor = color;
        }
        swatch.replaceWith(next);
    }
    if (labelEl) labelEl.textContent = label;
    // The button's visible content is just the name plus a decorative
    // ×, so without this a screen reader announces "Epic Loop, button"
    // with no hint that activating it clears the highlight.
    chip.setAttribute("aria-label", `Clear highlight: ${label}`);
    // stats is the pre-formatted "8.2 mi" text from
    // routeStatsText(), empty string or missing means hide the span
    if (statsEl) {
        if (stats) {
            statsEl.textContent = stats;
            statsEl.classList.remove("hidden");
        } else {
            statsEl.textContent = "";
            statsEl.classList.add("hidden");
        }
    }
    chip.classList.remove("hidden");
}

function hideHighlightChip() {
    const chip = document.getElementById("highlight-chip");
    if (chip) chip.classList.add("hidden");
}

// ============================================================
// Trail chip: "You are on <trail>" while Locate is on
// ============================================================
// Rides Locate the way the wake lock and the heading wedge do: no
// control, no setting. Resolved once per geolocate fix (about 1 Hz),
// never per frame, and the DOM is touched only when the chip's text
// changes.
//
// The trail the rider is on, as {name, feature, point}; name "" for an
// unnamed way, which is tracked like any other so the junction
// hysteresis applies to it, and shown as "Unnamed trail": a rider
// on a drawn line with a blank chip cannot tell an unnamed way from a
// fix the map could not place. null when off every trail.
let _onTrail = null;
// A different trail that beat the current one by TRAIL_CHIP_SWITCH_M
// on the last fix, as {name, count}, and the run of fixes beyond the
// threshold. Two in a row either way: at 1 Hz the chip lags a junction
// by about two seconds, which reads as settled rather than slow, and a
// single wild fix under tree cover cannot flip or drop the name.
let _onTrailCandidate = null;
let _offTrailFixes = 0;
// The Options "Highlight Current Trail" row: the chip and the on-trail glow
// together, since the glow shows only what the chip names. Off also
// skips the per-fix walk.
// show_current_trail: false removes both and the row.
const CURRENT_TRAIL_ENABLED = CONFIG.showCurrentTrail !== false;
let currentTrailOn = CURRENT_TRAIL_ENABLED && LS.get("mtb.currentTrail", true);
const TRAIL_CHIP_FIXES = 2;
// A description in the name's slot, so it is capitalized like one but
// set at regular weight (.is-unnamed): bold stays the mark of a real
// name, and a lowercase phrase there read as a name that failed to load.
const TRAIL_CHIP_UNNAMED = "Unnamed trail";
const TRAIL_CHIP_KICKER = "You are on";
const TRAIL_CHIP_UNKNOWN_KICKER = "Trail unknown";
const TRAIL_CHIP_UNKNOWN = "Low GPS accuracy";
const TRAIL_CHIP_SWITCH_M = 5;

// The chip states a fact, so it only speaks when the fix is good and
// the trail runs through the fix's own error circle: accuracy no worse
// than TRAIL_CHIP_MAX_ACCURACY_M, and the trail within that accuracy
// plus a few meters for a way mapped a little off the tread. A coarse
// fix (the first cell or Wi-Fi fixes after Locate comes on, a pocket
// under deep canopy) is treated as "do not know", which hides the chip
// after two of them rather than naming a trail hundreds of meters off.
// The floor keeps a sharp fix from being stricter than a coarse one:
// Android reports 3 to 5 m in the open, and the way's mapping offset
// plus real GPS error routinely exceeds that, which silenced the chip
// on the trail itself.
const TRAIL_CHIP_MAX_ACCURACY_M = 25;
const TRAIL_CHIP_SLACK_M = 5;
const TRAIL_CHIP_MIN_M = 20;
function trailChipThresholdM(accuracy) {
    if (!Number.isFinite(accuracy) || accuracy > TRAIL_CHIP_MAX_ACCURACY_M) return -1;
    return Math.max(TRAIL_CHIP_MIN_M, accuracy + TRAIL_CHIP_SLACK_M);
}

// "Trail unknown": the fix is too coarse to name a trail, yet a drawn
// trail runs through its error circle, so the rider may well be on one
// and a chip that just vanished under the canopy would leave them
// guessing whether they left the trail or the phone lost precision.
// Narrow on purpose, because a standing "I do not know" is noise:
//   - only fixes between the naming limit and this ceiling. Coarser is
//     a cell or Wi-Fi fix, where every trail on the map is "inside the
//     circle" from the parking lot or the couch.
//   - only once the fixes have been coarse for a few seconds, which
//     skips the seconds after Locate comes on, or straight away when
//     the coarse fixes are what took a named trail off the chip, so it
//     changes state instead of blinking out and back.
// The wait is clock time with its own timer, not a count of fixes: a
// device that is standing still can go seconds without a new fix (and
// a faked position sends exactly one), and the chip would otherwise
// wait on a fix that never comes.
// Entering the state is immediate; leaving it for hidden takes
// TRAIL_CHIP_FIXES fixes in a row that fail the test, like the named
// state, so accuracy hovering at the ceiling cannot make the aria-live
// chip blink in and out once a second.
const TRAIL_CHIP_UNKNOWN_MAX_ACCURACY_M = 100;
const TRAIL_CHIP_UNKNOWN_MS = 5000;
let _coarseSince = null;
let _coarseLostTrail = false;
let _trailUnknown = false;
let _trailUnknownExitFixes = 0;
let _trailUnknownTimer = null;

function trailUnknownNow(nearest, accuracy) {
    return !_onTrail && !!nearest && trailChipThresholdM(accuracy) < 0
        && accuracy <= TRAIL_CHIP_UNKNOWN_MAX_ACCURACY_M
        && nearest.distM <= accuracy
        && (_coarseLostTrail || (_coarseSince !== null
            && performance.now() - _coarseSince >= TRAIL_CHIP_UNKNOWN_MS));
}

// Re-asks at the end of the wait, from the last fix, in case no new
// one arrives to ask.
function scheduleTrailUnknownCheck() {
    clearTimeout(_trailUnknownTimer);
    if (_coarseSince === null) return;
    const wait = TRAIL_CHIP_UNKNOWN_MS - (performance.now() - _coarseSince);
    if (wait <= 0) return;
    _trailUnknownTimer = setTimeout(() => {
        if (!currentTrailOn || !userLocation) return;
        const nearest = nearestVisibleTrail(userLocation[0], userLocation[1]);
        if (_trailUnknown || !trailUnknownNow(nearest, userAccuracy)) return;
        _trailUnknown = true;
        _trailUnknownExitFixes = 0;
        renderTrailChip();
    }, wait + 20);
}

function updateTrailChip(lng, lat, accuracy) {
    const nearest = nearestVisibleTrail(lng, lat);
    const coarse = trailChipThresholdM(accuracy) < 0;
    if (!coarse) {
        _coarseSince = null;
        _coarseLostTrail = false;
        clearTimeout(_trailUnknownTimer);
    } else if (_coarseSince === null) {
        _coarseSince = performance.now();
    }
    if (!nearest || nearest.distM > trailChipThresholdM(accuracy)) {
        _onTrailCandidate = null;
        _offTrailFixes += 1;
        const dropped = !!_onTrail && _offTrailFixes >= TRAIL_CHIP_FIXES;
        if (dropped) {
            if (coarse) _coarseLostTrail = true;
            _onTrail = null;
        }
        let unknown = trailUnknownNow(nearest, accuracy);
        if (unknown) {
            _trailUnknownExitFixes = 0;
        } else if (coarse && _trailUnknown && !_onTrail) {
            // Only a coarse fix is doubted. A good fix off every trail
            // is an answer, and a device standing still may not send a
            // second one.
            _trailUnknownExitFixes += 1;
            unknown = _trailUnknownExitFixes < TRAIL_CHIP_FIXES;
        }
        if (coarse && !unknown) scheduleTrailUnknownCheck();
        if (dropped || unknown !== _trailUnknown) {
            _trailUnknown = unknown;
            renderTrailChip();
        }
        return;
    }
    _offTrailFixes = 0;
    _trailUnknown = false;
    const name = nearest.feature.properties.trail_name || "";
    if (!_onTrail) {
        // Arriving from off-trail (or the first fix) has no name to
        // hold against, so it shows at once.
        _onTrail = { name, feature: nearest.feature, point: nearest.point };
        _onTrailCandidate = null;
        renderTrailChip();
        return;
    }
    if (name === _onTrail.name) {
        // Same trail: follow the rider along it, so the glow lights
        // the section under the wheels.
        _onTrail = { name, feature: nearest.feature, point: nearest.point };
        _onTrailCandidate = null;
        renderTrailChip();
        return;
    }
    // A different trail is nearest. It takes over only when it beats
    // the current one by the margin on consecutive fixes; the second
    // walk runs only here, at a junction, not on every fix.
    const held = _onTrail.name;
    const current = nearestTrail(lng, lat,
        (props) => isVisibleTrail(props) && (props.trail_name || "") === held);
    const currentDist = current ? current.distM : Infinity;
    if (currentDist - nearest.distM < TRAIL_CHIP_SWITCH_M) {
        _onTrailCandidate = null;
        if (current) _onTrail = { name: held, feature: current.feature, point: current.point };
        return;
    }
    _onTrailCandidate = _onTrailCandidate && _onTrailCandidate.name === name
        ? { name, count: _onTrailCandidate.count + 1 }
        : { name, count: 1 };
    if (_onTrailCandidate.count >= TRAIL_CHIP_FIXES) {
        _onTrail = { name, feature: nearest.feature, point: nearest.point };
        _onTrailCandidate = null;
        renderTrailChip();
    } else if (current) {
        _onTrail = { name: held, feature: current.feature, point: current.point };
    }
}

// Locate off: the chip goes at once, with no hysteresis, and the next
// Locate starts fresh rather than holding against a stale trail.
function resetTrailChip() {
    _onTrail = null;
    _onTrailCandidate = null;
    _offTrailFixes = 0;
    _coarseSince = null;
    _coarseLostTrail = false;
    _trailUnknown = false;
    _trailUnknownExitFixes = 0;
    clearTimeout(_trailUnknownTimer);
    renderTrailChip();
}

// A geolocation error while tracking: the watch keeps running, but the
// last fix no longer places the rider, so a shown chip turns to its
// unknown state. A hidden chip stays hidden. The next good fix names
// the trail again at once.
function trailChipLostFix() {
    if (!_onTrail && !_trailUnknown) return;
    _onTrail = null;
    _onTrailCandidate = null;
    _offTrailFixes = 0;
    _trailUnknown = true;
    _trailUnknownExitFixes = 0;
    // As when coarse fixes take a named trail off the chip: the coarse
    // fixes that tend to follow an error hold this state from the
    // first one, where waiting out the timer would hide the chip and
    // then bring it back.
    _coarseLostTrail = true;
    renderTrailChip();
}

function renderTrailChip() {
    const chip = document.getElementById("trail-chip");
    if (!chip) return;
    const kicker = chip.querySelector(".trail-chip-kicker");
    const label = chip.querySelector(".highlight-chip-label");
    // The unknown state borrows the two rows: what the chip cannot say
    // over why, with no glow.
    const unknown = !_onTrail && _trailUnknown;
    chip.classList.toggle("is-unknown", unknown);
    if (kicker) {
        const k = unknown ? TRAIL_CHIP_UNKNOWN_KICKER : TRAIL_CHIP_KICKER;
        if (kicker.textContent !== k) kicker.textContent = k;
    }
    if (unknown) {
        if (label && label.textContent !== TRAIL_CHIP_UNKNOWN) {
            label.textContent = TRAIL_CHIP_UNKNOWN;
        }
        if (label) label.classList.add("is-unnamed");
        foldAttributionForTrailChip(chip);
        chip.classList.remove("hidden");
        syncHereLift();
        return;
    }
    // A way no visible route draws any more (its routes toggled off
    // since the last fix) hides with them; the next fix resolves
    // against what is drawn. The stored copy is one route's, so the
    // test reads every route on the way.
    const onProps = _onTrail && _onTrail.feature.properties;
    if (!onProps || !wayParents(onProps).some((id) => visibleRoutes.has(id))) {
        chip.classList.add("hidden");
        syncHereLift();
        return;
    }
    // Compared first because the chip is aria-live: rewriting the same
    // text on every fix would re-announce it once a second.
    const text = _onTrail.name || TRAIL_CHIP_UNNAMED;
    if (label && label.textContent !== text) label.textContent = text;
    if (label) label.classList.toggle("is-unnamed", !_onTrail.name);
    foldAttributionForTrailChip(chip);
    chip.classList.remove("hidden");
    syncHereLift();
}

// The chip docks in the attribution's band, and the credits open at
// boot until the first map gesture. Turning Locate on is not one, so
// the chip's arrival folds them to the (i) as a gesture would. Only on
// arrival: credits the rider reopens stay open.
function foldAttributionForTrailChip(chip) {
    if (!chip.classList.contains("hidden")) return;
    document.querySelector(".maplibregl-ctrl-attrib")
        ?.classList.remove("maplibregl-compact-show");
}

// The trail the chip names also glows on the map, in the rider's own
// blue: the chip says which trail, the glow shows where it runs from
// here. It lights the connected stretch of the name under the rider
// (trailSection with facts: false), as {name, ids, graph}, or the one
// graph edge of an unnamed way, and shows exactly while the chip does.
// The stretch can run past what a tap there lifts, since a tap's
// section also stops where the rating or one-way flag changes: the
// chip names the trail and nothing else. Yellow is what the rider
// picked and blue where they are, and yellow wins: a stretch the open
// popup lifts, or one a highlighted route or key runs on, draws yellow
// alone. The two fringes stacked mix to a muddy green, and a blue rim
// outside a route's yellow halo was the look Steve passed over.
let hereLift = null;
let hereLiftToken = 0;

// Follows the chip, so it runs once per fix. The walk is over the one
// name's edges, and the section is rebuilt only when the rider's edge
// leaves it (another stretch of the same name) or the graph is
// replaced; `relayout` redraws an unchanged section after a swap that
// kept the graph but moved its lanes.
function syncHereLift(relayout = false) {
    const chip = document.getElementById("trail-chip");
    const shown = _onTrail && laneGraph && chip && !chip.classList.contains("hidden");
    let next = null;
    if (shown) {
        const edge = nearestNamedEdge(laneGraph, _onTrail.name, _onTrail.point);
        if (hereLift && hereLift.graph === laneGraph && hereLift.ids.has(edge)) {
            if (relayout) refreshHereGlow();
            return;
        }
        if (edge >= 0) {
            const section = trailSection(edge, laneGraph, { facts: false });
            next = {
                name: _onTrail.name,
                ids: section ? section.edges : new Set([edge]),
                graph: laneGraph,
            };
        }
    }
    if (!next && !hereLift) return;
    hereLift = next;
    refreshHereGlow();
    // Under a selection's dim the rider's trail reads at full
    // brightness, lanes and name, as an open popup's trail does.
    if (highlight != null) {
        syncLaneHighlight();
        updateLabels();
    }
}

// The graph edge named `name` ("" for an unnamed way) nearest a point,
// or -1. Squared Mercator distance: only the order matters, and across one name's edges the
// scale is the same.
function nearestNamedEdge(graph, name, lngLat) {
    const [px, py] = window.maplibreLanes.lngLatToMercator(lngLat[0], lngLat[1]);
    let best = -1;
    let bestD = Infinity;
    graph.edges.forEach((e, id) => {
        if (((e.properties || {}).trail_name || "") !== name) return;
        const c = e.coords;
        for (let i = 0; i + 3 < c.length; i += 2) {
            const dx = c[i + 2] - c[i];
            const dy = c[i + 3] - c[i + 1];
            const lenSq = dx * dx + dy * dy;
            const t = lenSq > 0
                ? Math.max(0, Math.min(1, ((px - c[i]) * dx + (py - c[i + 1]) * dy) / lenSq))
                : 0;
            const d = (px - c[i] - t * dx) ** 2 + (py - c[i + 1] - t * dy) ** 2;
            if (d < bestD) {
                bestD = d;
                best = id;
            }
        }
    });
    return best;
}

// The rider's section where the lifted route or key does not run:
// those lanes are dimmed with the rest, so they are the ones to exempt.
// On the lifted stretches the lift already draws the rider's lane
// bright, and brightening the edge would undim its bundle mates too.
function hereLiftOffKeyEdgeIds(lifted) {
    if (!hereLift || hereLift.graph !== laneGraph) return [];
    return [...hereLift.ids].filter((id) => !liftedOnEdge(id, lifted));
}

// Whether the lift shows on an edge: on the lifted key's lane, or on the
// tape that stands for it.
function liftedOnEdge(id, lifted) {
    const edge = laneGraph.edges[id];
    return edge.routes.includes(lifted) || tapeStandsFor(edge, lifted);
}

function refreshHereGlow() {
    const src = map.getSource(HERE_LIFT_SOURCE);
    if (!src) return;
    const token = ++hereLiftToken;
    const ids = new Set(hereLift && hereLift.graph === laneGraph ? hereLift.ids : []);
    for (const id of tapLiftEdgeIds()) ids.delete(id);
    const lifted = liftedLaneKey();
    if (lifted !== null) {
        for (const id of [...ids]) {
            if (liftedOnEdge(id, lifted)) ids.delete(id);
        }
    }
    if (!ids.size || !laneLayer) {
        setLiftSourceFeatures(src, []);
        return;
    }
    laneFeatureCollectionAsync({ extent: "full" }).then((all) => {
        if (token !== hereLiftToken) return;
        setLiftSourceFeatures(src, all.features.filter((f) => ids.has(f.properties.edge)));
    }).catch((e) => console.error("lanes: on-trail glow layout failed", e));
}

// ============================================================
// Routes panel, key card + search entry, bottom-right
// ============================================================
// The map's ONE routes surface, progressive disclosure over the
// rider's intent ladder: glance ("which color is which?", the key
// rows), browse ("what are my options?", same rows, tap to
// highlight), search ("take me to X", the Search row pinned at the
// card's bottom opens the search overlay, which is this panel's
// expanded state, not a separate destination). A key row pairs a
// route's color with its name (+ stats), a mapping a rider would
// otherwise learn only by tapping a route on the map.
//
// The panel is always present, it's the map's key. Only two forms
// exist, resolved by rebuildRoutePanel + initRoutePanel:
//   key card: header + key rows + Search button. The default.
//                  A zero-row map (only reachable via an empty season
//                  bucket) still renders the card: header + Search
//                  button, no rows.
//   .is-collapsed: a compact round list-icon button, FAB-styled to
//                  match the top-right stack (docked alternative to
//                  the card; rider-toggled, persisted per-map as
//                  LS "mtb.routePanelExpanded" = true | false).
// The `hidden` class in the markup only suppresses an empty card
// during the boot data load; rebuildRoutePanel clears it once rows
// (or an honest empty card) are ready.
//
// Boot docked state: the rider's stored boolean wins; otherwise a
// viewport-aware default (routePanelDefaultCollapsed), expanded when
// the card would fit within PANEL_MAX_VIEWPORT_FRACTION of the
// viewport, chip when it would swamp the screen (RAMBA's 11 rows on a
// phone). Computed once at boot; resize/rotate never yanks the card
// away, and the rider's explicit toggle always wins afterward. The
// find state is never persisted, no map should boot into an open
// search.
const PANEL_MAX_VIEWPORT_FRACTION = 1 / 3;

// The route rows the key would show right now: route-mode relations
// visible under the rider's current season/emergency toggles
// (visibleRoutes, same gate the map itself renders by), minus
// non-featured routes on event maps (matching the label restriction in
// routeLabelAllowed). A difficulty-mode relation has no row of its
// own; its ways are in the rating rows. routeIndex is already sorted by
// name.
function panelListableRoutes() {
    return routeIndex.filter((r) => {
        if (!visibleRoutes.has(r.id) || !isRouteMode(r.id)) return false;
        if (CONFIG.eventModeActive && !r.featured) return false;
        return true;
    });
}

// (Re)build the key rows. Called from applyVisibilityChange() so
// season/emergency toggles update the key in the same breath as the
// map, a key row for a hidden route (or a missing row for a shown
// one) would be worse than no key. Safe to call before initRoutePanel
// has wired the expand/collapse buttons: it only touches rows.
function rebuildRoutePanel() {
    const wrap = document.getElementById("route-panel");
    const list = document.getElementById("route-panel-list");
    if (!wrap || !list) return;

    // route_key: false. The panel is its Search button and nothing
    // else (the .no-key form in style.css): no rows to build, no chip,
    // no card to size. For a trail system whose relations are the
    // trails themselves, a key listing every one is a wall; the finder
    // still lists them all.
    if (CONFIG.routeKey === false) {
        wrap.classList.add("no-key");
        wrap.classList.remove("hidden", "is-collapsed");
        // .fab for the focus ring and pressed state the other round
        // buttons have; the geometry comes from the .no-key rules.
        const search = document.getElementById("route-panel-search");
        if (search) search.classList.add("fab");
        list.textContent = "";
        return;
    }

    // The panel is the map's key, always shown. The `hidden` class in
    // the markup only suppresses an empty card during the boot data
    // load; clear it now that we have real rows (or an honest empty
    // card whose Search button still works). Every map is built from a
    // geometry source (the validator requires one), so zero listable
    // rows only happens transiently via an empty season bucket, the
    // card then renders header + Search button with no rows, and the
    // next season flip repopulates it.
    wrap.classList.remove("hidden");

    // Rows of the map's default color mode come first and the
    // exceptions after them, so a difficulty map
    // with a few route-mode relations still reads as a difficulty key.
    // Unrated closes the list either way, where a curator reads it as
    // the data still to tag.
    list.textContent = "";
    const ratings = keyRatings();
    const rated = ratings.filter((k) => k !== "");
    if (CONFIG.colorBy === "difficulty") {
        appendRatingRows(list, rated);
        appendRouteRows(list, panelListableRoutes());
    } else {
        appendRouteRows(list, panelListableRoutes());
        appendRatingRows(list, rated);
    }
    if (ratings.includes("")) appendRatingRows(list, [""]);
    // A freeride row's pill is wider than the 18px mark column; widen
    // the column for every row instead, so names stay aligned.
    list.classList.toggle("has-freeride", rated.some(isFreerideKey));
    syncRoutePanelActiveRow();
}

// A row's stats span, omitted entirely rather than rendered empty:
// the *StatsText helpers return "" when distance is off or
// unavailable.
function appendStats(row, className, text) {
    if (!text) return;
    const statsEl = document.createElement("span");
    statsEl.className = className;
    statsEl.textContent = text;
    row.appendChild(statsEl);
}

// One key row: its mark, name and stats, keyed by `dataset`
// (data-route-id or data-rating, which syncRoutePanelActiveRow reads).
// Tap toggles: `activate` this row's highlight, or clear it when
// `isActive` says it is already the highlighted one, so the key row
// behaves like the control it looks like, rather than requiring the
// rider to find the chip's × to undo what the key did.
function appendKeyRow(list, { mark, name, stats, dataset, isActive, activate }) {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "route-panel-row";
    Object.assign(btn.dataset, dataset);
    btn.appendChild(mark);
    const nameEl = document.createElement("span");
    nameEl.className = "route-panel-row-name";
    nameEl.textContent = name;
    btn.appendChild(nameEl);
    appendStats(btn, "route-panel-row-stats", stats);
    btn.addEventListener("click", () => {
        if (isActive()) clearHighlight();
        else activate();
    });
    li.appendChild(btn);
    list.appendChild(li);
}

// One key row per route: its swatch, name and stats. Tapping a row
// toggles that route's highlight.
function appendRouteRows(list, rows) {
    for (const r of rows) {
        appendKeyRow(list, {
            // Dash-aware swatch (shared with finder rows) so a dotted
            // or two-color route reads as dashed in the key, not as a
            // solid bar.
            mark: routeSwatchEl(r, "route-panel-swatch"),
            name: r.name,
            stats: routeStatsText(r),
            dataset: { routeId: r.id },
            isActive: () => highlight && highlight.kind === "route"
                && String(highlight.key) === String(r.id),
            activate: () => highlightRoute(r.id),
        });
    }
}

// One key row per rating in `ratings`, drawn from the ratings on the
// map right now (keyRatings), so a season toggle that hides every blue
// way drops the blue row. Each row pairs the rating's mark
// (ratingMarkEl: its glyph, the canvas the map's own symbols and the
// Options key strip use, so nothing can drift; the unrated line swatch
// otherwise) with its name and, where the map shows distances, its
// visible length. Tapping a row toggles that rating's highlight, as a
// route row toggles its route.
function appendRatingRows(list, ratings) {
    for (const rating of ratings) {
        appendKeyRow(list, {
            mark: ratingMarkEl(rating, "route-panel-glyph", "route-panel-swatch"),
            name: keyName(rating),
            stats: ratingStatsText(rating),
            dataset: { rating },
            isActive: () => highlight && highlight.kind === "rating" && highlight.key === rating,
            activate: () => highlightRating(rating),
        });
    }
}

// Mark the currently-highlighted route's key row (accent stripe via
// .is-active + aria-pressed) and clear every other row's mark. Reads
// the global highlight state rather than taking a parameter so every
// call site, highlightRoute, highlightRating, clearRouteTrailHighlight,
// rebuildRoutePanel, stays a bare one-liner that can't pass stale
// data. Route ids are strings throughout (enrichment stringifies them,
// and dataset and share links hold strings); String() keeps the compare
// exact should one ever arrive as a number.
function syncRoutePanelActiveRow() {
    const list = document.getElementById("route-panel-list");
    if (!list) return;
    const activeId = (highlight && highlight.kind === "route")
        ? String(highlight.key) : null;
    // Rating rows carry data-rating instead, holding the rating, ""
    // for unrated, hence the explicit null.
    const activeRating = (highlight && highlight.kind === "rating")
        ? highlight.key : null;
    for (const btn of list.querySelectorAll(".route-panel-row")) {
        const on = "rating" in btn.dataset
            ? activeRating !== null && btn.dataset.rating === activeRating
            : activeId !== null && btn.dataset.routeId === activeId;
        btn.classList.toggle("is-active", on);
        // A second activation clears the highlight, so the row is a
        // toggle and says so: pressed, not "current".
        btn.setAttribute("aria-pressed", on ? "true" : "false");
    }
}

// Wire expand/collapse + pick the boot state. Runs once from init()
// after setupFloatingChrome() so visibleRoutes is populated (the
// boot-time applyVisibilityChange has already run rebuildRoutePanel
// by then; this just settles the collapsed/expanded presentation).
function initRoutePanel() {
    const wrap = document.getElementById("route-panel");
    const chip = document.getElementById("route-panel-chip");
    const collapseBtn = document.getElementById("route-panel-collapse");
    if (!wrap || !chip || !collapseBtn) return;
    // No key, nothing to expand or collapse (rebuildRoutePanel set the
    // .no-key form); a stored preference from a key this map used to
    // have must not pull the chip back.
    if (CONFIG.routeKey === false) return;
    if (hasRatingLanes()) labelRatingKey(chip, collapseBtn);

    const applyCollapsed = (collapsed) => {
        wrap.classList.toggle("is-collapsed", collapsed);
        // aria-expanded lives on the chip (the control a screen-reader
        // user lands on when the card is collapsed); the collapse
        // button inside the card is labeled by its aria-label.
        chip.setAttribute("aria-expanded", String(!collapsed));
        // Tell the first-visit FAB-label cue (setupFabLabels) the chip
        // just appeared: if the cue is still live it late-mounts the
        // "Route key" label, so a rider who collapses the panel during
        // the cue isn't left with the one unnamed control. The boot-time
        // call fires before setupFabLabels attaches its listener,
        // harmless (boot-collapsed labeling is handled there directly).
        if (collapsed) {
            wrap.dispatchEvent(new CustomEvent("route-panel-collapsed"));
        }
    };

    // Boot state: the rider's stored boolean wins; otherwise the
    // viewport-aware default (routePanelDefaultCollapsed). Measured
    // here, BEFORE the first applyCollapsed, so the card is rendered
    // expanded and its rows are measurable. Only a boolean is ever
    // stored (true = key card, false = chip); the find state is never
    // persisted.
    const stored = LS.get("mtb.routePanelExpanded", null);
    const collapsed = stored === true ? false
        : stored === false ? true
        : routePanelDefaultCollapsed();
    applyCollapsed(collapsed);

    // Each control hides itself, which drops a keyboard rider's focus
    // to <body>; hand it to its counterpart so Enter toggles in place.
    // Pointer taps skip the handoff (no focus ring on a tap).
    chip.addEventListener("click", () => {
        applyCollapsed(false);
        LS.set("mtb.routePanelExpanded", true);
        if (_lastInputWasKeyboard) collapseBtn.focus();
    });
    collapseBtn.addEventListener("click", () => {
        applyCollapsed(true);
        LS.set("mtb.routePanelExpanded", false);
        if (_lastInputWasKeyboard) chip.focus();
    });
}

// index.html names the panel for route rows, so a map with rating rows
// renames its key at boot (keyTitle).
function labelRatingKey(chip, collapseBtn) {
    const name = keyTitle();
    const noun = keyNoun();
    const card = document.getElementById("route-panel-card");
    const title = card && card.querySelector(".route-panel-title");
    if (title) title.textContent = name;
    if (card) card.setAttribute("aria-label", name);
    collapseBtn.setAttribute("aria-label", `Collapse ${noun}`);
    chip.setAttribute("aria-label", `Show ${noun}`);
}

// Viewport-aware boot default when the rider has no stored preference.
// Expanded costs a card; too tall a card swamps a small screen (RAMBA's
// 11 rows on a phone). Measure the real DOM, robust to font, color
// scheme, and stat availability, and expand only when the card would
// fit within PANEL_MAX_VIEWPORT_FRACTION of the viewport. The list's
// 40vh scroll cap still bounds a rider who later expands a big list;
// this only decides the boot default. Returns true = start collapsed.
function routePanelDefaultCollapsed() {
    const card = document.getElementById("route-panel-card");
    const list = document.getElementById("route-panel-list");
    if (!card || !list) return false;

    const rowCount = list.children.length;
    // A row's real rendered height (~26px; varies with font/scheme/
    // stats). Fall back to a typical value when there are no rows, a
    // zero-row card is tiny and always fits.
    const firstRow = list.firstElementChild;
    const rowHeight = firstRow ? firstRow.offsetHeight : 26;
    // Card chrome = header + Search button + padding (~70px), derived
    // from the rendered card so font/padding changes can't drift it.
    // The list may be scroll-capped at 40vh, but subtracting its
    // measured height leaves the true chrome either way; the estimate
    // below then re-adds the FULL (uncapped) row stack.
    const chrome = card.offsetHeight - list.offsetHeight;
    const estimated = chrome + rowCount * rowHeight;
    return estimated > PANEL_MAX_VIEWPORT_FRACTION * window.innerHeight;
}

// ============================================================
// Route + trail indexes for the finder
// ============================================================
function buildRouteIndex() {
    routeIndex = [];
    for (const [id, info] of Object.entries(CONFIG.routes)) {
        routeIndex.push({
            id,
            name: info.name,
            // color + dash fields (dashed / dashCap / dashColors) so
            // the key/finder swatches render dashed routes as dashed
            // ribbons rather than flat color bars; dashColors[0] is
            // already folded into `color`.
            ...routeSwatchModel(info),
            summer: !!info.summer,
            winter: !!info.winter,
            emergency: !!info.emergency,
            isCustom: !!info.isCustom,
            // Event-mode flag, the routes panel keys featured routes
            // only on event maps (the muted background network isn't a
            // route a rider chooses between).
            featured: !!info.featured,
            // Per-route distance from compute_route_stats.py, absent
            // when show_distance is off. Stored as integer meters in
            // CONFIG.routes; render-time formatting uses
            // formatDistance, which respects distanceUnits.
            distanceM: typeof info.distance_m === "number" ? info.distance_m : null,
        });
    }
    // Sort alphabetically by name (case-insensitive) for the list display.
    routeIndex.sort((a, b) => a.name.localeCompare(b.name));
}

function buildTrailIndex() {
    if (!routesData) { trailIndex = []; return; }
    const byName = new Map();  // name → Set<routeId>
    for (const f of routesData.features) {
        const name = f.properties.trail_name;
        if (!name) continue;
        let routeIds = byName.get(name);
        if (!routeIds) {
            routeIds = new Set();
            byName.set(name, routeIds);
        }
        for (const rid of wayParents(f.properties)) routeIds.add(rid);
    }
    trailIndex = [...byName.entries()]
        .map(([name, routeIds]) => ({ name, routeIds: [...routeIds] }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

// Maps with rating lanes: stamp each trailIndex entry with its ratings
// over the ways on the map right now, since a season toggle can hide
// the only blue stretch of a trail:
//   ratings         the rating keys ("" for unrated) of its ways under
//                   a visible difficulty-mode parent, in the key's
//                   order (sortColorKeys)
//   rating          the key most of that length carries (the finder
//                   mark); a tie goes to a rating over unrated, and to
//                   the harder of two ratings
// Only the rating lanes' features count: a way under a route-mode
// parent is in the input once per such parent, and its trail length
// comes from refreshTrailLengths, which counts each way once whatever
// draws it. Reads the lane plugin's input for the current visibility
// pass, as ratingLengths does (and like it, only once the lane renderer
// has started), so the finder, the popup and the map agree. The stamp
// is redone only when that input or the index is replaced, so a
// keystroke in the finder costs nothing.
let _trailRatingsStamp = null;  // { features, index }
function refreshTrailRatings() {
    if (!hasRatingLanes()) return;
    const features = difficultyVisibleFeatures;
    if (!features) return;
    if (_trailRatingsStamp && _trailRatingsStamp.features === features
            && _trailRatingsStamp.index === trailIndex) {
        return;
    }
    const byName = new Map();  // trail name -> rating -> meters
    for (const f of features) {
        const name = f.properties.trail_name;
        const key = f.properties.color_key;
        if (!name || !isRatingKey(key)) continue;
        const len = lineLengthMeters(f.geometry.coordinates);
        if (!(len > 0)) continue;
        let lengths = byName.get(name);
        if (!lengths) byName.set(name, (lengths = new Map()));
        lengths.set(key, (lengths.get(key) || 0) + len);
    }
    for (const t of trailIndex) {
        const lengths = byName.get(t.name) || new Map();
        t.ratings = sortColorKeys(lengths.keys());
        t.rating = "";
        let best = -1;
        // Unrated first, then easiest to hardest, so `>=` hands a tie
        // to the harder rating and nothing ties over to unrated.
        const byPrecedence = [""].concat(t.ratings.filter((k) => isRatedKey(k)));
        for (const k of byPrecedence) {
            const len = lengths.get(k);
            if (len === undefined) continue;
            if (len >= best) { best = len; t.rating = k; }
        }
    }
    _trailRatingsStamp = { features, index: trailIndex };
}

// Every map: stamp each trailIndex entry's lengthM with the trail's
// visible length. routesData carries one copy of a
// shared way under each parent route it belongs to (identical
// geometry), so summing every copy by name would count a shared
// stretch once per route running it instead of once. Dedupe into runs
// by wayRunKey, as laneFeaturesByMode does, then count a run once when
// at least one of its parents (shared_routes, else route_id) is visible.
//
// visibleRoutes is a Set mutated in place (rebuildVisibleRoutesSet),
// so its identity never changes and can't serve as a cache key the
// way refreshTrailRatings uses `features`; visibleRoutesVersion is
// bumped on every rebuild instead, giving the stamp something to
// compare against.
let _trailLengthsStamp = null;  // { version, index }
function refreshTrailLengths() {
    if (!routesData) return;
    if (_trailLengthsStamp && _trailLengthsStamp.version === visibleRoutesVersion
            && _trailLengthsStamp.index === trailIndex) {
        return;
    }
    const runs = new Map();  // run key -> one representative copy
    for (const f of routesData.features) {
        if (!f.properties.trail_name) continue;
        const g = f.geometry;
        if (!g || g.type !== "LineString" || g.coordinates.length < 2) continue;
        const key = wayRunKey(f);
        if (!runs.has(key)) runs.set(key, f);
    }
    const byName = new Map();  // trail name -> meters
    for (const f of runs.values()) {
        const props = f.properties;
        if (!wayParents(props).some((id) => visibleRoutes.has(id))) continue;
        const len = lineLengthMeters(f.geometry.coordinates);
        byName.set(props.trail_name, (byName.get(props.trail_name) || 0) + len);
    }
    for (const t of trailIndex) {
        t.lengthM = byName.get(t.name) || 0;
    }
    _trailLengthsStamp = { version: visibleRoutesVersion, index: trailIndex };
}

// A trail's visible length for its finder row and popup, in the rider's
// units; "" when the map does not show distances. Both map models:
// refreshTrailLengths (via trailEntry or rebuildFinderList) stamps
// lengthM, this just formats it. Appends " shown" when the
// trail is truncated at the map edge (isTruncatedTrail): the length is
// the map's window onto the trail, not the trail's full length. Pass
// `{ bare: true }` for the number alone (the popup carries the
// qualifier in its label instead, "Length shown:"), still gated
// through isTruncatedTrail so the two surfaces can't disagree about
// which trails are truncated.
function trailStatsText(t, opts) {
    if (!CONFIG.showDistance) return "";
    if (!t || !t.lengthM) return "";
    const text = formatDistance(t.lengthM);
    if (opts && opts.bare) return text;
    return isTruncatedTrail(t.name) ? `${text} shown` : text;
}

// Build the POI search index from poisData (loaded by loadPOIs at
// boot). One entry per POI feature; each entry carries the
// information the search overlay needs to render a row + the
// coordinates needed by highlightPoi(). Unnamed POIs get a
// fallback name (bare ref for trail markers, else the type label)
// so they're still findable.
function buildPoiIndex() {
    poiIndex = [];
    if (!poisData || !poisData.features) return;
    for (const f of poisData.features) {
        const props = f.properties || {};
        const coords = f.geometry && f.geometry.coordinates;
        if (!coords || coords.length < 2) continue;
        const type = props.poi_type;
        if (!type) continue;
        if (POI_TYPES[type]?.finder === false) continue;

        // Display name. POIs vary in what they have:
        //   - parking / trailhead: name from config
        //   - feature: name from OSM (sometimes empty)
        //   - trail_marker: ref or name
        //   - toilet / drinking_water / bicycle_repair_station:
        //     name from OSM (often empty)
        // For empty names we synthesize something searchable. Track
        // whether the name was synthesized so groupPoisForFinder can
        // suppress the "unnamed cluster" row when a category-group
        // covers it (otherwise the rider sees two same-labeled
        // "Toilets (× N)" rows with no way to tell them apart).
        // A nameless event point goes by its kind ("Water"), which does
        // not count as synthesized: the category row says "Infield" or
        // "On Course", so it does not cover for a dropped "Water" row.
        const isEvent = type === POI.EVENT;
        let name = isEvent ? eventPointName(props) : props.name || "";
        let synthesized = false;
        // Bare ref, no "Marker" prefix: the row's meta label already
        // says "trail marker", and this matches the on-map bubble.
        if (!name && type === "trail_marker") {
            name = props.ref ? String(props.ref) : "Trail Marker";
            if (!props.ref) synthesized = true;
        }
        if (!name) {
            name = POI_TYPE_FALLBACK_NAME[type] || type;
            synthesized = true;
        }

        poiIndex.push({
            uid: `poi:${type}:${coords[0].toFixed(6)},${coords[1].toFixed(6)}`,
            type,
            name,
            synthesized,
            lng: coords[0],
            lat: coords[1],
            ref: props.ref || "",
            ...(isEvent && {
                kind: props.kind || "", group: eventPointGroup(props),
                color: props.color || "", text_color: props.text_color || "",
            }),
        });
    }
    // {numeric:true} so synthesized names like "Marker 2" sort before
    // "Marker 10" instead of digit-by-digit as text.
    poiIndex.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    // poiIndex was rebuilt from scratch, the Finder's cached in-scope
    // subset points at the old entries.
    invalidateFinderPoiScope();
}

// ============================================================
// Event zones and lines
// ============================================================
// event.geojson: the event relation's filled areas and plain lines,
// drawn under the trails. Nothing here runs unless the build shipped
// the file (CONFIG.hasEventShapes).
const EVENT_SHAPES_SOURCE = "event-shapes";
const EVENT_ZONE_COLOR = "#8a8a8a";
let eventShapesData = null;

// Started beside the trails and POIs, for the same reason as
// startPoisLoad: the shapes are then in hand when they are asked for.
let _eventShapesLoad = null;

function startEventShapesLoad() {
    const load = fetchWithTimeout("event.geojson", undefined, undefined, readJsonOk);
    load.catch(() => {});  // loadEventShapes reports a failure
    return load;
}

async function loadEventShapes() {
    try {
        eventShapesData = await _eventShapesLoad;
        addEventShapeLayers();
    } catch (e) {
        // The courses and points still work, so the map carries on.
        // Without the data too, or the next scheme switch would try it
        // again.
        eventShapesData = null;
        console.warn("loadEventShapes: event.geojson failed to load:", e);
    }
}

// Where a zone's name goes: the middle of the widest stretch inside the
// zone at half its height. Always inside, where the center of an
// L-shaped zone may not be.
function zoneLabelPoint(ring) {
    const lats = ring.map((c) => c[1]);
    const y = (Math.min(...lats) + Math.max(...lats)) / 2;
    const xs = [];
    for (let i = 1; i < ring.length; i++) {
        const [ax, ay] = ring[i - 1];
        const [bx, by] = ring[i];
        if ((ay > y) !== (by > y)) xs.push(ax + (y - ay) / (by - ay) * (bx - ax));
    }
    xs.sort((a, b) => a - b);
    let best = null;
    for (let i = 1; i < xs.length; i += 2) {
        if (!best || xs[i] - xs[i - 1] > best[1] - best[0]) best = [xs[i - 1], xs[i]];
    }
    // A zone drawn with no height has no inside.
    return best ? [(best[0] + best[1]) / 2, y] : ring[0];
}

// The file's features plus one label point per zone, carrying the zone's
// own properties. MapLibre labels a polygon once in every tile it
// touches, so a zone zoomed in on showed its name up to four times.
function eventShapesSourceData() {
    const labels = eventShapesData.features
        .filter((f) => f.properties.shape === "zone")
        .map((f) => ({
            type: "Feature",
            geometry: { type: "Point", coordinates: zoneLabelPoint(f.geometry.coordinates[0]) },
            properties: { ...f.properties, shape: "zone-label" },
        }));
    return { type: "FeatureCollection", features: [...eventShapesData.features, ...labels] };
}

// The file's own color, the same in both schemes, or `fallback`.
function eventShapeColor(fallback) {
    return ["case", ["!=", ["get", "color"], ""], ["get", "color"], fallback];
}

// What each layer draws, before groups: applyEventGroups sets these
// clauses again with the group clause added, so both read them here.
const _isEventShape = (shape) => ["==", ["get", "shape"], shape];
const EVENT_SHAPE_CLAUSES = {
    "event-zone-fill": [_isEventShape("zone")],
    "event-zone-outline": [_isEventShape("zone")],
    "event-line": [_isEventShape("line")],
    // label_minzoom is the zoom from which the name fits its zone
    // (event_relation._label_minzoom). MapLibre evaluates this per whole
    // zoom level, so a half step takes effect at the next one.
    "event-zone-label": [_isEventShape("zone-label"), ["<=", ["get", "label_minzoom"], ["zoom"]]],
};

// Adds the source and each layer that is not there. The fill, outline
// and lines go directly under the lanes; promoteBasemapLabels then
// stacks the basemap labels and the highlight wash between them, so a
// zone never covers a street name and recedes with the rest of the
// ground under a highlight.
function addEventShapeLayers() {
    if (!eventShapesData) return;
    if (!map.getSource(EVENT_SHAPES_SOURCE)) {
        map.addSource(EVENT_SHAPES_SOURCE, { type: "geojson", data: eventShapesSourceData() });
    }

    const add = (layer, before) => {
        if (map.getLayer(layer.id)) return;
        map.addLayer({ ...layer, source: EVENT_SHAPES_SOURCE,
            filter: ["all", ...EVENT_SHAPE_CLAUSES[layer.id]] }, before);
    };
    const underLanes = map.getLayer(LANE_LAYER_ID) ? LANE_LAYER_ID : laneLayerAnchor();
    add({
        id: "event-zone-fill",
        type: "fill",
        paint: {
            "fill-color": eventShapeColor(EVENT_ZONE_COLOR),
            "fill-opacity": 0.25,
        },
    }, underLanes);
    // Its own line layer: a fill's built-in outline is always 1 px and
    // takes the fill's opacity.
    add({
        id: "event-zone-outline",
        type: "line",
        layout: { "line-join": "round" },
        paint: {
            "line-color": eventShapeColor(EVENT_ZONE_COLOR),
            "line-width": 1.5,
        },
    }, underLanes);
    add({
        id: "event-line",
        type: "line",
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
            "line-color": eventShapeColor(mapPaintTokens().eventLine),
            "line-width": 3,
        },
    }, underLanes);
    // Above the lanes, so a trail crossing a zone does not cut its name.
    add({
        id: "event-zone-label",
        type: "symbol",
        layout: {
            "text-field": ["get", "name"],
            "text-font": ["Noto Sans Regular"],
            "text-size": 12,
        },
        paint: nameLabelPaint(),
    });
    applyEventGroups();
}

// The zone or line a tap answers for: a line within `buffer` px (it is
// 3 px wide), else the zone under the exact point, since next to a
// zone's edge a buffered tap could name the neighbor. The topmost shape
// with something to say wins. A zone's name is its label on the map, so
// a zone with no description has nothing more to say, as a point with
// none has no card. A line has no label, so its name is worth a card.
function eventShapeAt(point, buffer) {
    if (!map.getLayer("event-zone-fill")) return null;
    const box = [[point.x - buffer, point.y - buffer], [point.x + buffer, point.y + buffer]];
    return [
        ...map.queryRenderedFeatures(box, { layers: ["event-line"] }),
        ...map.queryRenderedFeatures(point, { layers: ["event-zone-fill"] }),
    ].map((f) => f.properties)
        .find((p) => p.description || (p.shape === "line" && p.name)) || null;
}

// The popup is held as _trailPopup, so everything that closes a trail's
// card (Escape, a new highlight, a visibility change) closes this too.
// There is no lane hit behind it, and so nothing to lift or re-measure.
function openEventShapePopup(props, lngLat) {
    closeTrailPopup();
    let html = "";
    if (props.name) html += `<div class="popup-title">${escapeHtml(props.name)}</div>`;
    if (props.description) {
        html += `<div class="popup-description">${escapeHtml(props.description)}</div>`;
    }
    const popup = new maplibregl.Popup({
        maxWidth: "240px",
        closeButton: false,
        focusAfterOpen: false,
        className: "popup-event-poi",
    })
        .setLngLat(lngLat)
        .setHTML(html)
        .addTo(map);
    _trailPopup = popup;
    _eventShapePopupGroup = props.group;
    popup.on("close", () => {
        if (_trailPopup === popup) _trailPopup = null;
        _eventShapePopupGroup = "";
    });
}

// ============================================================
// Event groups
// ============================================================
// The infield and the course: the two parts of the event a rider turns on
// and off (Options, under Places), each with its points, zones and lines.
// CONFIG.eventGroups lists the ones the map has anything in, empty on a
// map without any. A group starts on, as other points do.
//
// Choices made on this page, over the stored ones, so a row still works
// where the browser blocks storage.
const _eventGroupChoice = new Map();

// The group of the zone or line whose card is open, "" for none.
let _eventShapePopupGroup = "";

function eventGroupKey(group) {
    return `mtb.event.group.${group}`;
}

function eventGroupOn(group) {
    if (_eventGroupChoice.has(group)) return _eventGroupChoice.get(group);
    return !!LS.get(eventGroupKey(group), true);
}

function setEventGroup(group, on) {
    _eventGroupChoice.set(group, on);
    LS.set(eventGroupKey(group), on);
    applyEventGroups();
}

// Puts the groups' state on the map. An off group's markers come off as
// a POI category's do, and its shapes are filtered out, so neither
// answers a tap. Event markers are not decoration obstacles, so nothing
// else needs to follow. Runs at boot before the map or the shapes exist,
// and again as each arrives.
function applyEventGroups() {
    if (!map || !CONFIG.eventGroups.length) return;
    const shown = CONFIG.eventGroups
        .filter((group) => eventGroupOn(group) || _forcedEventGroups.has(group));
    const isShown = (group) => !group || shown.includes(group);
    for (const m of eventPoiMarkers) {
        // Not addTo on a mounted marker: see updateMarkerProximity.
        if (!isShown(m.getElement().dataset.group)) m.remove();
        else if (!m._map) m.addTo(map);
    }
    // The build puts every zone and line in a group.
    const inShownGroup = ["in", ["get", "group"], ["literal", shown]];
    for (const [id, clauses] of Object.entries(EVENT_SHAPE_CLAUSES)) {
        if (map.getLayer(id)) map.setFilter(id, ["all", ...clauses, inShownGroup]);
    }
    if (!isShown(_eventShapePopupGroup)) closeTrailPopup();
}

// ============================================================
// POI loading
// ============================================================
async function loadPOIs() {
    // pois.geojson is optional in spirit, if it fails, the map still
    // works without POI markers. Fall back to an empty collection and
    // toast a warning; the per-type counts (and, for the proximity-
    // gated types, updatePoiToggleVisibility) auto-hide the relevant
    // toggle rows.
    try {
        const load = _poisLoad || startPoisLoad();
        _poisLoad = null;
        poisData = await load;
    } catch (e) {
        console.warn("loadPOIs: pois.geojson failed to load:", e);
        showToast("POI data failed to load. Markers won't show.");
        poisData = { type: "FeatureCollection", features: [] };
    }

    // Count features by type in a single pass. Trail markers merge
    // guideposts + emergency access points into one category.
    const poiCounts = {};
    for (const f of poisData.features) {
        const t = f.properties.poi_type;
        poiCounts[t] = (poiCounts[t] || 0) + 1;
    }

    // Read persisted toggle state. Per-layer default-on/off is
    // driven by the per-map default_visible YAML list (see
    // isDefaultVisible), empty list means everything starts off
    // until the rider opts in via Options.
    const persistedOn = (type) => LS.get(POI_TYPES[type].lsKey,
        isDefaultVisible(POI_TYPES[type].defaultVisibleName));

    // Registry order, except that features mount last: a marker drawn
    // later sits on top where two overlap, and the order predates the
    // registry.
    const order = [...Object.keys(POI_TYPES).filter((type) => type !== POI.FEATURE),
        POI.FEATURE];
    for (const type of order) {
        const t = POI_TYPES[type];
        // Event POIs, no toggle for the type and no proximity gate.
        // Race-day fixtures (start / finish, aid stations, support
        // areas) are essential to the event map's purpose, so one is
        // hidden only when it is in a group and that group is off
        // (applyEventGroups).
        if (!t.lsKey) {
            if (CONFIG[t.showGate]) t.addMarkers(true);
            continue;
        }
        if (CONFIG[t.showGate] && poiCounts[type] > 0) {
            t.addMarkers(persistedOn(type));
        } else {
            // Hide a toggle row in the Options overlay when its layer
            // has no data, keeps the rider from seeing a dead control.
            document.getElementById(t.toggleRowId)?.classList.add("hidden");
        }
    }

    // Trail markers, features, toilets, water and bike repair are all
    // gated by data-presence AND proximity: a build can emit POIs that all sit beyond their
    // proximity threshold from the trail (Shelden's "Shelden Estate
    // Wall" / "Old Tennis Court" features are ~12 m and ~33 m off,
    // respectively; toilets are often at parking lots beyond the
    // trail polyline). Always create the markers so they can pop in
    // if a route change brings them into scope; updatePoiToggleVisibility
    // is the source of truth for whether each toggle row is shown, and
    // wirePeekToggle paints each row's stored On/Off.
    updatePoiToggleVisibility();
}

// ============================================================
// POI marker helpers
// ============================================================
const isSafari = /Safari/.test(navigator.userAgent) &&
    !/Chrome|CriOS|Chromium|Edg|Firefox|FxiOS|OPR/.test(navigator.userAgent);

// A curator's directions_url is pasted from elsewhere, so it is escaped
// and must be http(s); anything else falls back to the computed link.
function directionsLink(coords, directionsUrl) {
    if (directionsUrl && _isSafeExternalUrl(directionsUrl, ["http:", "https:"])) {
        return `<a class="popup-directions" href="${escapeHtml(directionsUrl)}" target="_blank" rel="noopener noreferrer">Get Directions &rarr;</a>`;
    }
    if (directionsUrl) {
        console.warn(`directionsLink: rejected directions_url, expected http(s)://, got ${JSON.stringify(directionsUrl)}`);
    }
    const [lon, lat] = coords;
    const url = isSafari
        ? `https://maps.apple.com/?daddr=${lat},${lon}`
        : `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}`;
    return `<a class="popup-directions" href="${url}" target="_blank" rel="noopener noreferrer">Get Directions &rarr;</a>`;
}

// "Trailhead: Main", "Toilets", "Trail Marker: 12". Trail markers
// prefer ref like trailMarkerLabel, but untruncated: the chip text
// may be clipped to fit the shape, the spoken name shouldn't be.
// Event markers are curator-named race fixtures, so the name alone.
function poiMarkerAriaLabel(poiType, props) {
    if (poiType === POI.EVENT) return eventPointName(props) || "Event marker";
    const name = poiType === POI.TRAIL_MARKER
        ? (props.ref || props.name)
        : props.name;
    if (poiType === POI.EXPOSURE) {
        return `Exposure point: ${name} if falling off ${props.trail || "the trail"}`;
    }
    const type = POI_TYPE_FALLBACK_NAME[poiType] || "Place";
    return name ? `${type}: ${name}` : type;
}

function createPoiMarkers({ poiType, className, labelFn, contentFn,
                            popupHtmlFn, popupMaxWidth, popupClass, popupOpenFn,
                            anchor = "center", anchorFn, offset = [0, 0],
                            addToMap, targetArray }) {
    const features = poisData.features.filter((f) => f.properties.poi_type === poiType);
    for (const feature of features) {
        const coords = feature.geometry.coordinates;
        const props = feature.properties;

        const el = document.createElement("div");
        el.className = className;
        if (contentFn) {
            contentFn(el, props);
        } else {
            el.textContent = labelFn(props);
        }

        // MapLibre labels every marker "Map marker" unless the element
        // already has an aria-label, and markers with a popup are Tab
        // stops, so name them for what they are. MapLibre sets a role
        // on its default marker only: one with a card is a button, one
        // without (an exposure callout) a picture, and not a Tab stop.
        // popupHtmlFn answers null for a point of a type with cards that
        // has nothing to put on one; .no-card then lets the pointer and
        // taps through, as they pass a toilet marker.
        const popupHtml = popupHtmlFn ? popupHtmlFn(props, coords) : null;
        el.setAttribute("aria-label", poiMarkerAriaLabel(poiType, props));
        el.setAttribute("role", popupHtml ? "button" : "img");
        if (popupHtmlFn && !popupHtml) el.classList.add("no-card");

        const marker = new maplibregl.Marker({
            element: el,
            // anchorFn is for a type whose points don't all hang the same way.
            anchor: anchorFn ? anchorFn(props) : anchor,
            offset,
        }).setLngLat(coords);

        if (popupHtml) {
            // focusAfterOpen: false. MapLibre's default moves focus into
            // the popup's first focusable element ("Get Directions"),
            // which on a tap paints a focus ring nobody asked for. Off,
            // focus stays where the rider left it: on the marker for a
            // keyboard user, nowhere on touch.
            const popup = new maplibregl.Popup({
                offset: 14,
                maxWidth: popupMaxWidth,
                closeButton: false,
                focusAfterOpen: false,
                // Accent strip on the popup's left edge, for parking,
                // trailhead, and event point popups. The color comes
                // from a CSS variable (parking_color, trailhead_color,
                // the event color or a point's own). The class is
                // added to the popup wrapper (.maplibregl-popup);
                // see the popup-parking, popup-trailhead, and
                // popup-event-marker rules in style.css. Must be
                // passed at construction
                // (NOT via addClassName afterwards) because
                // MapLibre creates the container lazily on first
                // open, addClassName has no container to act on
                // yet at construction time.
                className: popupClass || "",
            }).setHTML(popupHtml);
            marker.setPopup(popup);
            // MapLibre's Enter/Space handler is a keypress listener that
            // setPopup adds and Marker.addTo drops (addTo starts with
            // remove()), so a marker added after its popup never had
            // one. This one is on the element and outlives add/remove;
            // preventDefault also stops a keypress, so the two can never
            // both toggle.
            el.addEventListener("keydown", (e) => {
                if (e.key !== "Enter" && e.key !== " ") return;
                e.preventDefault();
                if (!e.repeat) marker.togglePopup();
            });
            popup.on("open", () => { _openPoiCardMarker = marker; });
            // For what one point's card needs beyond its type's class. On
            // open, because MapLibre makes the card's element anew each time.
            if (popupOpenFn) popup.on("open", () => popupOpenFn(popup, props));
            popup.on("close", () => {
                if (_openPoiCardMarker === marker) _openPoiCardMarker = null;
            });
        }

        if (addToMap) marker.addTo(map);
        targetArray.push(marker);
    }
    // The obstacles cache reads .getLngLat() / ._map from each marker;
    // adding/removing markers invalidates the snapshot.
    invalidateObstaclesCache();
}

// marker_shape values that pin the chip to a fixed 1:1 footprint, so
// the label has to fit the chip instead of the chip growing to fit
// the label. Two characters is what fits legibly in either
// silhouette; longer refs ("EAP-1") are cut rather than shrunk, since
// shrinking the font per-marker would make refs of different lengths
// render at different sizes.
const MARKER_FIXED_SHAPES = new Set(["circle", "diamond"]);
const MARKER_FIXED_SHAPE_MAX_CHARS = 2;

// A trail marker index entry's full chip text before any shape
// truncation: ref first, else a real name, else "" (unlabeled; the
// index's synthesized "Trail Marker" name doesn't count). Search
// grouping and share links key on this, so "EAP-1" and "EAP-2" stay
// distinct even where a circle chip cuts both to "EA".
function trailMarkerIdentity(p) {
    return p.ref || (p.synthesized ? "" : p.name);
}

// What a search row or highlight chip shows for a set of POI index
// entries: the trail markers' own chip text when every one of them
// draws the same chip on the map (truncated per marker_shape exactly
// like the map, "" for unlabeled posts, which the map draws blank).
// So "14 (× 3)", three posts all labeled 14, shows "14", while a
// category row whose members differ returns undefined and keeps the
// legend-style "#", as do other types. The index stores a missing
// ref's synthesized "Trail Marker" in `name`, so that doesn't count.
function sharedTrailMarkerLabel(pois) {
    if (!pois || !pois.length) return undefined;
    const labels = new Set();
    for (const p of pois) {
        if (p.type !== POI.TRAIL_MARKER) return undefined;
        labels.add(trailMarkerLabel({ ref: p.ref, name: p.synthesized ? "" : p.name }));
    }
    return labels.size === 1 ? [...labels][0] : undefined;
}

// Search-row form: a group row stands for its members.
function trailMarkerSwatchLabel(p) {
    if (!p) return undefined;
    return sharedTrailMarkerLabel(p.isGroup ? p.members : [p]);
}

// Guideposts that carry neither ref nor name render as an empty chip:
// OSM holds no value, so the marker shows none. Every glyph
// considered for the slot claimed something the data doesn't say. "#"
// reads as "numbered, number missing"; an arrow reads as a direction;
// an "i" would be wrong on the emergency-access points merged into
// this same layer, which carry no discriminator in the GeoJSON anyway
// (fetch_pois.py). The chip's silhouette and color already say "trail
// marker", which is the whole of what's known.
//
// The empty chip is drawn at about half size (.is-unlabeled in
// style.css). These are real posts, typically direction arrows at a
// spot with no number, and at full size a blank chip read as a number
// that failed to load. Small, it reads as a lesser sign of the same
// family, and a rider standing at one can still match it to the map.
// The Options / finder swatches are NOT the fallback: they stand for
// the layer, which is numbered posts, so they keep "#".
function trailMarkerLabel(props) {
    const label = props.ref || props.name || "";
    return MARKER_FIXED_SHAPES.has(CONFIG.markerShape)
        ? label.slice(0, MARKER_FIXED_SHAPE_MAX_CHARS)
        : label;
}

// Search-highlight outline for the SVG markers (diamond, hexagon): a
// halo stroke and a yellow stroke along the marker's own silhouette,
// drawn before the shape so its fill and white border stay on top.
// Hidden unless the marker element carries .is-poi-highlighted (see
// the POI search highlight block in style.css, which sets the widths
// per shape); the Options and search swatches reuse this markup and
// never get that class.
function poiRingPolygons(points) {
    return `<polygon class="poi-ring-halo" points="${points}"/>`
        + `<polygon class="poi-ring" points="${points}"/>`;
}

// marker_shape: diamond - a square rotated 45 degrees with sharp
// mitered points. Drawn as an SVG polygon rather than a CSS-rotated
// chip because the chip element IS the MapLibre marker, and MapLibre
// owns that element's `transform` for pixel positioning: a rotate()
// there is either overwritten by MapLibre's inline transform or
// breaks the anchor math. SVG `stroke` also follows the silhouette
// where CSS `border` would not, the same reasoning as HUB_SVG below.
function trailMarkerDiamondSvg(label) {
    // Same baseline math as HUB_SVG: SVG <text> y is the BASELINE, so
    // centering a capital's optical center on the shape's center
    // means y = 12 + cap_height * font_size / 2. Inter's cap-height
    // is 0.7275 and .trail-marker-letter sets font-size 7.5, giving
    // 12 + 0.7275 * 7.5 / 2 = 14.7. An empty label emits no <text> at
    // all, leaving a bare diamond (see trailMarkerLabel).
    const glyph = label
        ? `<text class="trail-marker-letter" x="12" y="14.7" text-anchor="middle">${escapeHtml(label)}</text>`
        : "";
    return '<svg viewBox="0 0 24 24" aria-hidden="true">'
        // Vertices 1.5 units in from each edge of the 24x24 viewBox.
        // That slack clears the 2-unit stroke, whose mitered points
        // extend stroke_width / 2 * sqrt(2) = 1.41 units past each
        // vertex on a 90-degree corner.
        + poiRingPolygons("12,1.5 22.5,12 12,22.5 1.5,12")
        + '<polygon class="trail-marker-shape" points="12,1.5 22.5,12 12,22.5 1.5,12"/>'
        + glyph
        + "</svg>";
}

// The Options overlay ships a static "#" text swatch for trail
// markers (index.html). box / pill / circle restyle it with CSS
// alone, but diamond needs the same SVG the on-map marker uses, so
// the swatch stays a miniature of the marker. Finder-row swatches go
// through poiSwatchContent() instead.
function applyDiamondMarkerSwatches() {
    for (const el of document.querySelectorAll(".marker-swatch")) {
        el.classList.add("marker-swatch-diamond");
        el.innerHTML = trailMarkerDiamondSvg("#");
    }
}

// One helper covers the merged trail-marker category: OSM guideposts
// and emergency-access points render with the same style and are
// shown/hidden together via the "Markers" toggle. Each map marker
// carries TWO classes, the .poi-marker base (shared geometry,
// drop-shadow, font weight, etc.) plus a per-type modifier
// (.parking-marker, .toilet-marker, etc.) that sets the color triple
// and any per-type size overrides. All driven by --poi-marker-* CSS
// tokens at :root so the Options swatches stay in lockstep with the
// on-map markers, see "On-map POI markers" block in style.css.
function addTrailMarkers(addToMap) {
    const diamond = CONFIG.markerShape === "diamond";
    if (diamond) applyDiamondMarkerSwatches();
    createPoiMarkers({
        poiType: POI.TRAIL_MARKER,
        // Diamond opts out of .poi-marker / .trail-marker: those paint
        // the rectangular chip (background, border, radius) that the
        // SVG silhouette replaces. Same split the hub marker uses.
        className: diamond ? "trail-marker-diamond" : "poi-marker trail-marker",
        labelFn: trailMarkerLabel,
        contentFn: (el, props) => {
            const label = trailMarkerLabel(props);
            if (!label) el.classList.add("is-unlabeled");
            if (diamond) el.innerHTML = trailMarkerDiamondSvg(label);
            else el.textContent = label;
        },
        addToMap,
        targetArray: trailMarkerMarkers,
    });
}

// Every POI type's glyph, read by its on-map marker and by its finder
// and chip swatch (poiSwatchContent), so the two cannot drift: a letter
// (`text`) or an mdi icon path (`path`, Apache 2.0, Pictogrammers).
// Hubs and trail markers draw their own shapes (HUB_SVG,
// trailMarkerDiamondSvg) and features a CSS dot, so they have none.
const POI_GLYPHS = {
    [POI.PARKING]: { text: "P" },
    [POI.TRAILHEAD]: { text: "TH" },
    // mdi:human-male-female
    [POI.TOILET]: { path: "M7.5,2A2,2 0 0,1 9.5,4A2,2 0 0,1 7.5,6A2,2 0 0,1 5.5,4A2,2 0 0,1 7.5,2M6,7H9A2,2 0 0,1 11,9V14.5H9.5V22H5.5V14.5H4V9A2,2 0 0,1 6,7M16.5,2A2,2 0 0,1 18.5,4A2,2 0 0,1 16.5,6A2,2 0 0,1 14.5,4A2,2 0 0,1 16.5,2M15,22V16H12L14.59,8.41C14.84,7.59 15.6,7 16.5,7C17.4,7 18.16,7.59 18.41,8.41L21,16H18V22H15Z" },
    // mdi:water
    [POI.DRINKING_WATER]: { path: "M12,20A6,6 0 0,1 6,14C6,10 12,3.25 12,3.25C12,3.25 18,10 18,14A6,6 0 0,1 12,20Z" },
    // mdi:tools
    [POI.BICYCLE_REPAIR_STATION]: { path: "M21.71 20.29L20.29 21.71A1 1 0 0 1 18.88 21.71L7 9.85A3.81 3.81 0 0 1 6 10A4 4 0 0 1 2.22 4.7L4.76 7.24L5.29 6.71L6.71 5.29L7.24 4.76L4.7 2.22A4 4 0 0 1 10 6A3.81 3.81 0 0 1 9.85 7L21.71 18.88A1 1 0 0 1 21.71 20.29M2.29 18.88A1 1 0 0 0 2.29 20.29L3.71 21.71A1 1 0 0 0 5.12 21.71L10.59 16.25L7.76 13.42M20 2L16 4V6L13.83 8.17L15.83 10.17L18 8H20L22 4Z" },
    // mdi:flag
    [POI.EVENT]: { path: "M14.4,6L14,4H5V21H7V14H12.6L13,16H20V6H14.4Z" },
};

// A POI type's icon glyph as inline SVG. `attrs` carries what differs
// by surface: a marker sizes through CSS (.poi-marker svg,
// --poi-marker-svg-size) and paints white on its chip, a swatch passes
// its 14 px size and paints currentColor.
function poiGlyphSvg(type, attrs) {
    return glyphSvg(POI_GLYPHS[type].path, attrs);
}

function glyphSvg(path, attrs) {
    return `<svg viewBox="0 0 24 24" ${attrs} aria-hidden="true"><path d="${path}"/></svg>`;
}

// What an event point is, from its `kind`: its glyph (an mdi icon, as in
// POI_GLYPHS), and the label Search matches and a nameless point goes
// by. `group` is where the kind belongs unless the point's own group=
// says otherwise: a field, not a list of names elsewhere, so a new kind
// has to say which it is. The kinds, their order and their groups are
// validate_config.EVENT_KIND_GROUPS (a test holds the two together).
const EVENT_KINDS = {
    // mdi:flag-variant
    start: { group: "course", label: "Start", path: "M6,3A1,1 0 0,1 7,4V4.88C8.06,4.44 9.5,4 11,4C14,4 14,6 16,6C19,6 20,4 20,4V12C20,12 19,14 16,14C13,14 13,12 11,12C8,12 7,14 7,14V21H5V4A1,1 0 0,1 6,3Z" },
    // mdi:flag-checkered
    finish: { group: "course", label: "Finish", path: "M14.4,6H20V16H13L12.6,14H7V21H5V4H14L14.4,6M14,14H16V12H18V10H16V8H14V10L13,8V6H11V8H9V6H7V8H9V10H7V12H9V10H11V12H13V10L14,12V14M11,10V8H13V10H11M14,10H16V12H14V10Z" },
    // mdi:food-apple
    aid: { group: "course", label: "Aid Station", path: "M20,10C22,13 17,22 15,22C13,22 13,21 12,21C11,21 11,22 9,22C7,22 2,13 4,10C6,7 9,7 11,8V5C5.38,8.07 4.11,3.78 4.11,3.78C4.11,3.78 6.77,0.19 11,5V3H13V8C15,7 18,7 20,10Z" },
    water: { group: "course", label: "Water", path: POI_GLYPHS[POI.DRINKING_WATER].path },
    toilet: { group: "infield", label: "Toilets", path: POI_GLYPHS[POI.TOILET].path },
    // mdi:plus-thick
    medical: { group: "infield", label: "Medical", path: "M20 14H14V20H10V14H4V10H10V4H14V10H20V14Z" },
    // mdi:parking
    parking: { group: "infield", label: "Parking", path: "M13.2,11H10V7H13.2A2,2 0 0,1 15.2,9A2,2 0 0,1 13.2,11M13,3H6V21H10V15H13A6,6 0 0,0 19,9C19,5.68 16.31,3 13,3Z" },
    // mdi:map-marker
    post: { group: "course", label: "Post", path: "M12,11.5A2.5,2.5 0 0,1 9.5,9A2.5,2.5 0 0,1 12,6.5A2.5,2.5 0 0,1 14.5,9A2.5,2.5 0 0,1 12,11.5M12,2A7,7 0 0,0 5,9C5,14.25 12,22 12,22C12,22 19,14.25 19,9A7,7 0 0,0 12,2Z" },
    // mdi:ticket
    token: { group: "course", label: "Token", path: "M15.58,16.8L12,14.5L8.42,16.8L9.5,12.68L6.21,10L10.46,9.74L12,5.8L13.54,9.74L17.79,10L14.5,12.68M20,12C20,10.89 20.9,10 22,10V6C22,4.89 21.1,4 20,4H4A2,2 0 0,0 2,6V10C3.11,10 4,10.9 4,12A2,2 0 0,1 2,14V18A2,2 0 0,0 4,20H20A2,2 0 0,0 22,18V14A2,2 0 0,1 20,12Z" },
    // mdi:food
    food: { group: "infield", label: "Food", path: "M18.06 23H19.72C20.56 23 21.25 22.35 21.35 21.53L23 5.05H18V1H16.03V5.05H11.06L11.36 7.39C13.07 7.86 14.67 8.71 15.63 9.65C17.07 11.07 18.06 12.54 18.06 14.94V23M1 22V21H16.03V22C16.03 22.54 15.58 23 15 23H2C1.45 23 1 22.54 1 22M16.03 15C16.03 7 1 7 1 15H16.03M1 17H16V19H1V17Z" },
    // mdi:information-outline
    info: { group: "infield", label: "Info", path: "M11,9H13V7H11M12,20C7.59,20 4,16.41 4,12C4,7.59 7.59,4 12,4C16.41,4 20,7.59 20,12C20,16.41 16.41,20 12,20M12,2A10,10 0 0,0 2,12A10,10 0 0,0 12,22A10,10 0 0,0 22,12A10,10 0 0,0 12,2M11,17H13V11H11V17Z" },
    // mdi:medal
    awards: { group: "infield", label: "Awards", path: "M20,2H4V4L9.81,8.36C6.14,9.57 4.14,13.53 5.35,17.2C6.56,20.87 10.5,22.87 14.19,21.66C17.86,20.45 19.86,16.5 18.65,12.82C17.95,10.71 16.3,9.05 14.19,8.36L20,4V2M14.94,19.5L12,17.78L9.06,19.5L9.84,16.17L7.25,13.93L10.66,13.64L12,10.5L13.34,13.64L16.75,13.93L14.16,16.17L14.94,19.5Z" },
    // mdi:repeat-variant
    lap: { group: "course", label: "Lap", path: "M6,5.75L10.25,10H7V16H13.5L15.5,18H7A2,2 0 0,1 5,16V10H1.75L6,5.75M18,18.25L13.75,14H17V8H10.5L8.5,6H17A2,2 0 0,1 19,8V14H22.25L18,18.25Z" },
    // mdi:tools
    neutral_support: { group: "course", label: "Neutral Support", path: "M21.71 20.29L20.29 21.71A1 1 0 0 1 18.88 21.71L7 9.85A3.81 3.81 0 0 1 6 10A4 4 0 0 1 2.22 4.7L4.76 7.24L5.29 6.71L6.71 5.29L7.24 4.76L4.7 2.22A4 4 0 0 1 10 6A3.81 3.81 0 0 1 9.85 7L21.71 18.88A1 1 0 0 1 21.71 20.29M2.29 18.88A1 1 0 0 0 2.29 20.29L3.71 21.71A1 1 0 0 0 5.12 21.71L10.59 16.25L7.76 13.42M20 2L16 4V6L13.83 8.17L15.83 10.17L18 8H20L22 4Z" },
    // split and merge are drawn 1.25 times their size about the center:
    // a 2-unit line was lost beside the filled glyphs.
    // mdi:call-split
    split: { group: "course", label: "Course Split", path: "M14.5,2L17.36,4.86L13.76,8.46L15.54,10.24L19.14,6.64L22,9.5V2M9.5,2H2V9.5L4.86,6.64L10.75,12.51V22H13.25V11.49L6.64,4.86" },
    // mdi:call-merge
    merge: { group: "course", label: "Course Merge", path: "M18.25,22.51L20.01,20.75L15.75,16.49L13.99,18.25M6.38,7H10.75V13.99L3.99,20.75L5.75,22.51L13.25,15.01V7H17.62L12,1.38" },
};

// The kind's entry, or null. Own keys only: a kind is text from a file,
// and "constructor" is on every object.
function eventKind(kind) {
    return Object.prototype.hasOwnProperty.call(EVENT_KINDS, kind) ? EVENT_KINDS[kind] : null;
}

// The kind's glyph, a group's own (eventGroupSwatchKind), or the event
// flag for a point with no known kind.
function eventKindGlyphSvg(kind, attrs) {
    const group = typeof kind === "string" && kind.startsWith("group:") ? kind.slice(6) : "";
    const path = Object.prototype.hasOwnProperty.call(EVENT_GROUP_GLYPHS, group)
        ? EVENT_GROUP_GLYPHS[group]
        : (eventKind(kind) || POI_GLYPHS[POI.EVENT]).path;
    return glyphSvg(path, attrs);
}

// The swatch of a set of event points picked as a whole group (its
// Search category row), or null for any other set: the group's glyph in
// the event color, whatever kinds and colors its points have.
function eventGroupSwatch(uid) {
    const prefix = `category:${POI.EVENT}:`;
    const group = typeof uid === "string" && uid.startsWith(prefix) ? uid.slice(prefix.length) : "";
    return Object.prototype.hasOwnProperty.call(EVENT_GROUP_GLYPHS, group)
        ? eventGroupSwatchKind(group) : null;
}

// The event group a point is in, or "". The build has already dropped a
// group= it does not know. A point with no known kind and no group is in
// neither, so it always shows: the points of an event map written before
// kinds and groups are all like that.
function eventPointGroup(props) {
    return props.group || eventKind(props.kind)?.group || "";
}

// The type label a typed query matches. An event point in a group answers
// to the group's name; one in neither is an event marker.
function poiMetaLabel(p) {
    if (p.type === POI.EVENT && p.group) return EVENT_GROUP_NAMES[p.group];
    return POI_TYPE_META_LABEL[p.type] || p.type;
}

// The type a Search row states. An event point states its kind, as a
// toilet or a water point on any map states what it is: the group is
// only how Search sorts them, and a group's own row is named for it.
function poiRowTypeLabel(p, members) {
    if (p.type === POI.EVENT) {
        const inGroup = !!members[0].group;
        if (p.uid.startsWith("category:")) return inGroup ? "places" : poiMetaLabel(members[0]);
        const kind = eventKind(sharedEventKind(members));
        if (kind) return kind.label.toLowerCase();
        if (inGroup) return "place";
    }
    return poiMetaLabel(members[0]);
}

// What a whole-category row stands for: a POI type, except that event
// points are a category per group ("event:infield", "event:course"), and
// "event:event" for the ones in neither.
function poiCategory(p) {
    if (p.type !== POI.EVENT) return p.type;
    return p.group ? `${POI.EVENT}:${p.group}` : EVENT_CATEGORY;
}

function poiCategoryName(category) {
    for (const [group, name] of Object.entries(EVENT_GROUP_NAMES)) {
        if (category === `${POI.EVENT}:${group}`) return name;
    }
    const type = category === EVENT_CATEGORY ? POI.EVENT : category;
    return POI_TYPE_FALLBACK_NAME[type] || type;
}

// "" when the point has no name, no kind and no group; each surface then
// supplies its own generic text.
function eventPointName(props) {
    return props.name || eventKind(props.kind)?.label || (props.group ? "Place" : "");
}

// The kind a set of POI index entries shares, or "" (the flag) when
// they differ. A category row, or an old "group:" link that reaches a
// water stop and a toilet both named "Main", must not claim to be any
// one kind.
function sharedEventKind(pois) {
    const kinds = new Set(pois.map((p) => p.kind || ""));
    return kinds.size === 1 ? [...kinds][0] : "";
}

// A point's own colour=, set on one element so the --event-poi-color
// rules pick it up there. The build leaves both unset on a point without
// one, which keeps the event color.
function applyEventPointColor(el, props) {
    if (!props?.color) return;
    el.style.setProperty("--event-poi-color", props.color);
    el.style.setProperty("--event-poi-text-color", props.text_color);
}

// The name every entry of a set shows on the map, when all are
// posts: a post's marker is its name in a label, so its Search
// row and chip show that label. Undefined for anything else.
function sharedPostLabel(pois) {
    if (!pois.length || pois.some((p) => p.type !== POI.EVENT || p.kind !== "post")) return undefined;
    const names = new Set(pois.map((p) => eventPointName(p)));
    return names.size === 1 ? [...names][0] : undefined;
}

// The entry whose color a set of POI index entries shares, or null (the
// event color) when they differ, as sharedEventKind does for the glyph.
function sharedEventColor(pois) {
    return new Set(pois.map((p) => p.color || "")).size === 1 ? pois[0] : null;
}

function addParkingMarkers(addToMap) {
    createPoiMarkers({
        poiType: POI.PARKING,
        className: "poi-marker parking-marker",
        labelFn: () => POI_GLYPHS[POI.PARKING].text,
        popupHtmlFn: (p, coords) => {
            let h = `<div class="popup-title">${escapeHtml(p.name || "Parking")}</div>`;
            h += directionsLink(coords, p.directions_url);
            return h;
        },
        popupMaxWidth: "220px",
        popupClass: "popup-parking",
        addToMap,
        targetArray: parkingMarkers,
    });
}

function addTrailheadMarkers(addToMap) {
    createPoiMarkers({
        poiType: POI.TRAILHEAD,
        className: "poi-marker trailhead-marker",
        labelFn: () => POI_GLYPHS[POI.TRAILHEAD].text,
        popupHtmlFn: (p, coords) => {
            let h = `<div class="popup-title">${escapeHtml(p.name || "Trailhead")}</div>`;
            h += directionsLink(coords, p.directions_url);
            return h;
        },
        popupMaxWidth: "220px",
        popupClass: "popup-trailhead",
        addToMap,
        targetArray: trailheadMarkers,
    });
}

// Trail hubs, named on-trail intersections. Inline-SVG hexagonal "H"
// chip with the curator-supplied name as a permanent inline label
// below the chip (same pattern as features). No popup: the name IS
// the entire signal, there's nothing useful to gate behind a tap
// (no directions link because riders can't drive to a hub; no
// facility metadata). The hex silhouette + inline name keeps hubs
// visually distinct from the square TH (Trailhead) and P (Parking)
// chips at a glance.
//
// SVG (not CSS clip-path) for two reasons: a regular flat-top hex's
// 2:√3 width:height ratio doesn't fit a square clip-path without
// stretching, and SVG `stroke` gives a crisp 2 px border that
// follows the polygon edges (CSS `border` doesn't follow clip-path
// silhouettes). See the .hub-marker-* CSS rules in style.css.
const HUB_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true">'
    // Regular flat-top hex polygon, side length 11, inscribed at
    // 22 × 19.05 inside the 24 × 24 viewBox, centered vertically
    // (top edge at y ≈ 2.5, bottom edge at y ≈ 21.5; hex center at
    // y=12). The 1 px slack on each side leaves room for the 2 px
    // stroke.
    + poiRingPolygons("6.5,2.5 17.5,2.5 23,12 17.5,21.5 6.5,21.5 1,12")
    + '<polygon class="hub-marker-shape" points="6.5,2.5 17.5,2.5 23,12 17.5,21.5 6.5,21.5 1,12"/>'
    // "H" centered horizontally via text-anchor=middle. SVG <text>'s
    // `y` is the BASELINE, not the visual center, so to place the
    // optical center of a capital letter at the hex center (y=12),
    // baseline = 12 + cap_height/2. The bundled UI font (Inter, via
    // font-family:inherit; see the @font-face in style.css) has
    // cap-height 0.7275, so the ideal is 12 + 0.7275*12/2 = 16.37;
    // the hand-tuned 16.2 sits 0.17 units high - still sub-pixel at
    // every rendered size, and identical on every platform now that
    // the font is bundled. SVG dominant-baseline=central is
    // unreliable across browsers and varies per font; explicit y is
    // the portable form.
    + '<text class="hub-marker-letter" x="12" y="16.2" text-anchor="middle">H</text>'
    + '</svg>';

function addHubMarkers(addToMap) {
    createPoiMarkers({
        poiType: POI.HUB,
        className: "hub-marker",
        contentFn: (el, props) => {
            const chip = document.createElement("span");
            chip.className = "hub-marker-icon";
            chip.innerHTML = HUB_SVG;
            el.appendChild(chip);
            if (props.name) {
                const label = document.createElement("div");
                label.className = "hub-marker-label";
                label.textContent = props.name;
                el.appendChild(label);
            }
        },
        addToMap,
        targetArray: hubMarkers,
    });
}

// Toilet markers, OSM amenity=toilets. Proximity-filtered at the
// wider POI_AMENITY_PROXIMITY_METERS (500 m) threshold so riders
// see toilets that are usefully close to the trail without the
// noise of every distant building polygon in the bbox. Square
// swatch with a stylized figure glyph. No popup: the marker IS
// the entire signal a rider needs ("there's a toilet here"); a name
// is noise mid-ride and the popup-card adds tap friction. Search-overlay selection still pans + outline-pulses;
// createPoiMarkers attaches a popup only when popupHtmlFn gives it
// one, and highlightPoi opens only an attached popup, so omitting the
// function cleanly skips the popup path.
function addToiletMarkers(addToMap) {
    createPoiMarkers({
        poiType: POI.TOILET,
        className: "poi-marker toilet-marker",
        contentFn: (el) => {
            el.innerHTML = poiGlyphSvg(POI.TOILET, 'fill="#fff"');
        },
        addToMap,
        targetArray: toiletMarkers,
    });
}

// Drinking-water markers, OSM amenity=drinking_water. Same
// proximity-filtered (500 m), no-popup pattern as toilets, the
// marker IS the signal ("there's water here"). Droplet glyph,
// blue swatch.
function addDrinkingWaterMarkers(addToMap) {
    createPoiMarkers({
        poiType: POI.DRINKING_WATER,
        className: "poi-marker drinking-water-marker",
        contentFn: (el) => {
            el.innerHTML = poiGlyphSvg(POI.DRINKING_WATER, 'fill="#fff"');
        },
        addToMap,
        targetArray: drinkingWaterMarkers,
    });
}

// Bicycle-repair-station markers, OSM amenity=bicycle_repair_station.
// Same proximity-filtered (500 m), no-popup pattern as toilets and
// drinking water, the marker IS the signal ("there's a repair stand
// here"). Tools glyph, black swatch.
function addBicycleRepairStationMarkers(addToMap) {
    createPoiMarkers({
        poiType: POI.BICYCLE_REPAIR_STATION,
        className: "poi-marker bicycle-repair-station-marker",
        contentFn: (el) => {
            el.innerHTML = poiGlyphSvg(POI.BICYCLE_REPAIR_STATION, 'fill="#fff"');
        },
        addToMap,
        targetArray: bicycleRepairStationMarkers,
    });
}

// Event POIs (event_mode.pois), always-rendered race-day fixtures:
// start / finish, aid stations, support vehicles, etc. A point with a
// description or directions has a popup, so a tap surfaces the context
// the rider needs ("Aid Station 1: water, bananas, mechanic on site").
// The name is already on the map, so a point with neither has none. The
// point's kind picks the glyph (a flag without one); one saturated red
// for every kind (configurable via event_mode.poi_color →
// --event-poi-color) signals "race fixture, not OSM POI" at a glance. A
// relation point's colour= overrides it for that point.
function addEventPoiMarkers(addToMap) {
    createPoiMarkers({
        poiType: POI.EVENT,
        className: "poi-marker event-poi-marker",
        // A callout sits beside its point, its left edge on the spot.
        anchorFn: (p) => (p.kind === "post" ? "left" : "center"),
        contentFn: (el, props) => {
            const group = eventPointGroup(props);
            if (group) el.dataset.group = group;  // for applyEventGroups
            applyEventPointColor(el, props);
            // A post (a marshal's, say) is known by its name
            // alone, so the name is the whole marker.
            if (props.kind === "post") {
                el.classList.replace("event-poi-marker", "event-post-callout");
                el.textContent = eventPointName(props);
                return;
            }
            // White on the event-poi colored chip, like every other
            // POI, unless the point's own color is too pale for it.
            // The name label hangs below the chip via position:
            // absolute (see .event-poi-marker-label in style.css)
            // so it doesn't affect the chip's bounding box (the
            // marker still anchors at the coordinates correctly).
            el.innerHTML = eventKindGlyphSvg(props.kind,
                `fill="${escapeHtml(props.text_color || "#fff")}"`)
                + `<span class="event-poi-marker-label">${escapeHtml(eventPointName(props))}</span>`;
        },
        popupHtmlFn: (p, coords) => {
            const description = (p.description || "").trim();
            if (!description && p.directions !== true) return null;
            // Description appears below the name when present;
            // suppressed cleanly otherwise. Both fields escaped
            // even though they're curator-supplied (defense in
            // depth, copy-paste from external sources can carry
            // markup unintentionally).
            let h = `<div class="popup-title">${escapeHtml(eventPointName(p) || "Event Marker")}</div>`;
            if (description) {
                h += `<div class="popup-description">${escapeHtml(description)}</div>`;
            }
            // Opt-in per POI (event_mode.pois[].directions). Event
            // parking is somewhere to drive to; a start line or an aid
            // station is a plain flag, reached on the course.
            if (p.directions === true) h += directionsLink(coords);
            return h;
        },
        popupMaxWidth: "240px",
        // The second class is for the edge strip: zone and line cards
        // share the first, and are not a marker's.
        popupClass: "popup-event-poi popup-event-marker",
        // The strip reads --event-poi-color, which a point's own colour=
        // has to override on its card as on its marker.
        popupOpenFn: (popup, p) => applyEventPointColor(popup.getElement(), p),
        addToMap,
        targetArray: eventPoiMarkers,
    });
    applyEventGroups();
}

// Feature marker fill, YAML-overridable via `feature_color`.
// Used by the on-map marker's inner dot (.feature-marker-icon).
// The Options-row swatch and any other references read the same
// hex via the --feature-color CSS custom property set at boot.
const FEATURE_COLOR = CONFIG.featureColor || "#8e44ad";

function addFeatureMarkers(addToMap) {
    createPoiMarkers({
        poiType: POI.FEATURE,
        className: "feature-marker",
        contentFn: (el, props) => {
            const icon = document.createElement("div");
            icon.className = "feature-marker-icon";
            icon.style.background = FEATURE_COLOR;
            el.appendChild(icon);
            if (props.name) {
                const label = document.createElement("div");
                label.className = "feature-marker-label";
                label.textContent = props.name;
                el.appendChild(label);
            }
        },
        addToMap,
        targetArray: featureMarkers,
    });
}

// ITRS exposure points: the level's pictogram on a card whose tip
// touches the node, so the trail under the spot stays visible and the
// shape itself says "right here" against the rating plates' "this
// stretch". No popup, like the guideposts: the card is the whole
// message, and the aria-label carries it in words. The image is the
// whole marker, so the type takes none of .poi-marker's chip styling.
function addExposureMarkers(addToMap) {
    const k = EXPOSURE_MARKER_SCALE;
    const w = Math.round(PLATED_IMAGE_SIZE * k * 10) / 10;
    const h = Math.round((PLATED_IMAGE_SIZE + PLATE_TIP_H) * k * 10) / 10;
    createPoiMarkers({
        poiType: POI.EXPOSURE,
        className: "exposure-marker",
        contentFn: (el, props) => {
            const url = exposureIconDataUrl(props.level);
            if (!url) return;
            const img = document.createElement("img");
            img.src = url;
            img.alt = "";
            img.draggable = false;
            img.style.width = `${w}px`;
            img.style.height = `${h}px`;
            el.appendChild(img);
        },
        // Hung from its bottom edge, then dropped by the shadow margin
        // under the tip, so the tip's point is on the node.
        anchor: "bottom",
        offset: [0, Math.round(PLATE_MARGIN * k * 10) / 10],
        addToMap,
        targetArray: exposureMarkers,
    });
}

// ============================================================
// FAB labels, first-visit-per-map discoverability cue
// ============================================================
//
// Mounts a small pill label to the left of each FAB ("Locate",
// "Options", and the key panel's chip, or "Search" on a
// route_key: false map) on first visit, dismisses on
// any FAB tap OR a 15 s auto-timeout (counted from when the opening
// view has painted), then sets an LS flag so returning riders never
// see the labels again.
//
// Coordination with the welcome modal: if welcome is currently up,
// wait for it to dismiss before revealing the labels. Otherwise the
// 15 s timer ticks down behind the modal backdrop and the labels
// auto-dismiss before the rider can read them.
//
// Map pan / zoom does NOT dismiss, only FAB taps (or the timeout)
// signal "I know what these do". Map interaction is too easy to
// trigger accidentally on touch (a finger graze during page-load
// reading would dismiss prematurely).
function setupFabLabels() {
    const FLAG_KEY = "mtb.fabsLabeled";
    if (LS.get(FLAG_KEY)) return;

    // Mirror the FAB-stack composition (top-right: Locate, Options,
    // GPX).
    const FABS = [
        { id: "toggle-locate",     label: "Locate" },
        { id: "toggle-options",    label: "Options" },
        // Event maps only, the GPX FAB is stripped from index.html at
        // build time otherwise, and the missing-button guard below
        // skips the entry. Label pluralized by the actual file count
        // (matches the sheet title + aria-label; see _gpxWording).
        { id: "toggle-gpx",        label: _gpxWording().label },
    ];

    const mounted = [];
    for (const f of FABS) {
        const btn = document.getElementById(f.id);
        if (!btn) continue;
        const label = document.createElement("span");
        label.className = "fab-label";
        label.textContent = f.label;
        // The FAB itself carries the canonical aria-label (e.g.
        // aria-label="Locate me"). The visible span is decoration,
        // aria-hidden so screen readers don't double-read.
        label.setAttribute("aria-hidden", "true");
        btn.appendChild(label);
        mounted.push({ btn, label });
    }

    // Routes-panel discovery label, only when the panel is COLLAPSED.
    // The expanded card is self-evident (header says "Routes", the rows
    // show color + name), so a label would be noise; the collapsed
    // chip is the form that needs naming. Mounted INSIDE the chip
    // button, same pattern as the FABs above, so a tap on the label
    // bubbles into the chip's click handler and expands the panel (a
    // label parked on the panel wrapper looked identical but swallowed
    // the tap: the expand handler lives on the chip, not the wrapper).
    // The dismiss listener still anchors on the panel container, which
    // chip clicks bubble through. initRoutePanel has already settled
    // .is-collapsed by the time we run. "Route key" names the function
    // (the card header's "Routes" names the content); it deliberately
    // under-claims, POI/difficulty symbology lives in the Options
    // swatches, not here. Shares the .fab-label styling + dismissal so
    // all discovery cues read as one first-visit moment.
    //
    // A panel that boots EXPANDED can still collapse while the cue is
    // live, the route-panel-collapsed listener below names the chip
    // the moment it appears.
    const panel = document.getElementById("route-panel");
    const panelChip = document.getElementById("route-panel-chip");
    const panelUsable = panel && panelChip
        && !panel.classList.contains("hidden");
    // With no key (route_key: false) the panel is a Search FAB, and it
    // is named like the other FABs; the chip never appears.
    const noKey = panelUsable && panel.classList.contains("no-key");
    const mountPanelLabel = () => {
        const label = document.createElement("span");
        label.className = "fab-label";
        const noun = keyNoun();
        label.textContent = noKey ? "Search"
            : noun[0].toUpperCase() + noun.slice(1);
        label.setAttribute("aria-hidden", "true");
        (noKey ? document.getElementById("route-panel-search") : panelChip).appendChild(label);
        mounted.push({ btn: panel, label });
    };
    if (panelUsable && (noKey || panel.classList.contains("is-collapsed"))) {
        mountPanelLabel();
    }

    if (mounted.length === 0) return;

    let dismissed = false;
    let timeoutId = null;

    function dismiss() {
        if (dismissed) return;
        dismissed = true;
        if (timeoutId) {
            clearTimeout(timeoutId);
            timeoutId = null;
        }
        document.body.classList.remove("fabs-labeled");
        LS.set(FLAG_KEY, true);
        // Detach the label spans once the slide-out (the CSS
        // transition duration) finishes; reduced motion detaches at
        // once.
        const reduce = window.matchMedia(
            "(prefers-reduced-motion: reduce)").matches;
        const ms = reduce ? 0 : 240;
        setTimeout(() => {
            for (const { label } of mounted) label.remove();
        }, ms);
    }

    // Per-FAB click dismisses the labels. { once: true } so the
    // listener self-detaches after firing, keeps the FAB's main
    // handler unaffected on subsequent clicks and avoids leaking a
    // listener that always early-returns.
    for (const { btn } of mounted) {
        btn.addEventListener("click", dismiss, { once: true });
    }

    // Late collapse: a panel that booted expanded has no label above,
    // so if the rider collapses it while the cue is still live, mount
    // "Route key" on the chip they just created (otherwise it would be
    // the one unnamed control while every FAB is labeled). Dispatched
    // by initRoutePanel's applyCollapsed. The dismiss listener attaches
    // a task later: the collapsing click is still bubbling toward the
    // panel when this handler runs, and a same-tick listener would
    // catch that click and dismiss the whole cue, label included,
    // the instant it mounted.
    if (panelUsable) {
        panel.addEventListener("route-panel-collapsed", () => {
            if (dismissed) return;
            if (mounted.some((m) => m.btn === panel)) return;
            mountPanelLabel();
            setTimeout(() => {
                if (!dismissed) {
                    panel.addEventListener("click", dismiss, { once: true });
                }
            }, 0);
        });
    }

    function reveal() {
        // Two RAFs: the first lets the browser apply the initial
        // CSS state (opacity 0, translated 8 px right) after the
        // span is in the DOM; the second flips to the visible state
        // so the transition actually fires. Without the
        // double-rAF, the browser collapses both states into a
        // single paint and the slide-in is skipped.
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                document.body.classList.add("fabs-labeled");
                // The countdown starts once the opening view has
                // painted: on a slow load the labels used to run out
                // while the rider was still watching the map draw.
                // Capped at 30 s like the loading bar's safety net, so
                // a load that never settles can't pin them up.
                Promise.race([
                    _mapSettled,
                    new Promise((resolve) => setTimeout(resolve, 30000)),
                ]).then(() => {
                    if (!dismissed) timeoutId = setTimeout(dismiss, 15000);
                });
            });
        });
    }

    const welcomeModal = document.getElementById("welcome-modal");
    const welcomeUp = welcomeModal
        && !welcomeModal.classList.contains("hidden");
    if (welcomeUp) {
        const observer = new MutationObserver(() => {
            if (welcomeModal.classList.contains("hidden")) {
                observer.disconnect();
                // Brief gap so the welcome's slide-out doesn't
                // visually fight the labels' slide-in.
                setTimeout(reveal, 200);
            }
        });
        observer.observe(welcomeModal, {
            attributes: true,
            attributeFilter: ["class"],
        });
    } else {
        reveal();
    }
}


// ============================================================
// Scroll fades. A list that happens to end cleanly at the edge of its
// panel reads as complete, and phones hide the scrollbar until a
// scroll is under way, so nothing says the key or Options continue.
// Each scrolling panel fades out at an edge only while more content
// lies past that edge (.fade-top / .fade-bottom, masks in style.css).
// A panel that fits gets neither class and looks as it always did.
// ============================================================
function setupScrollFades() {
    const panels = document.querySelectorAll(
        ".route-panel-list, .options-overlay-body, .search-overlay-results, .gpx-overlay-list");
    panels.forEach((el) => {
        let queued = false;
        const update = () => {
            queued = false;
            // 1 px of slack: fractional row heights leave scrollTop a
            // hair short of the true end on some screens.
            const more = el.scrollHeight - el.clientHeight - el.scrollTop;
            el.classList.toggle("fade-top", el.scrollTop > 1);
            el.classList.toggle("fade-bottom", more > 1);
        };
        // One measure per frame however many events arrive (a finder
        // rebuild is hundreds of mutations).
        const schedule = () => {
            if (queued) return;
            queued = true;
            requestAnimationFrame(update);
        };
        el.addEventListener("scroll", schedule, { passive: true });
        // The panel's own box changes when it opens (from display:
        // none), on rotation, and with the keyboard; its content
        // changes when rows are rebuilt or a section is shown or
        // hidden by class. Neither observer alone sees both.
        new ResizeObserver(schedule).observe(el);
        new MutationObserver(schedule).observe(el, {
            childList: true, subtree: true, attributes: true, attributeFilter: ["class", "hidden"],
        });
        schedule();
    });
}

// ============================================================
// Floating chrome, brand element top-left, FAB stacks on the right
// edge (Locate + Options top-right, Search bottom-right), plus two
// overlays (Search half-sheet + Options full-screen).
// ============================================================
function setupFloatingChrome() {
    // ----- Brand element (top-left) ---------------------------------
    // The brand-img and brand-title are both rendered by the build at
    // template-substitution time, the build replaces __BRAND_TITLE__
    // with the configured map title and strips the <img> tag if
    // neither logo: nor icon: is configured. CSS handles the visible
    // fallback (img hides span via :has when img is present).
    //
    // Tag the img with .invert-dark so the CSS rule
    // [data-color-scheme="dark"] #brand-img.invert-dark { filter: invert(1) ... }
    // applies in dark mode. Default is off; curators with monochrome
    // logos that need inverting set invert_logo_dark: true in YAML.
    if (CONFIG.invertLogoDark === true) {
        const brandImg = document.getElementById("brand-img");
        if (brandImg) brandImg.classList.add("invert-dark");
    }

    // ----- Search overlay (half-sheet) + Options overlay (full-screen)
    //
    // Two distinct surfaces, each with its own open/close lifecycle.
    // The Options overlay covers the entire viewport; the Search
    // overlay covers the bottom ~55% so the map stays visible above.
    // Both are dismissed via Escape or their own close button; the
    // Search overlay also dismisses on tap-outside (the visible map
    // area above the sheet). Because the overlays are visually
    // distinct from each other, only one can be open at a time,
    // opening one closes the other. The search overlay's launcher is
    // the routes panel's Search row (it absorbed the old Search FAB);
    // dismissing it returns to whichever docked panel form was up.
    const searchOverlay = document.getElementById("search-overlay");
    const optionsOverlay = document.getElementById("options-overlay");
    const searchBtn = document.getElementById("route-panel-search");
    const optionsBtn = document.getElementById("toggle-options");
    // GPX download sheet, markup only exists on maps with
    // event_mode.gpx configured (stripped at build time otherwise),
    // so these are null on most maps and every gpx code path no-ops.
    const gpxOverlay = document.getElementById("gpx-overlay");
    const gpxBtn = document.getElementById("toggle-gpx");

    // Replace the index.html's hardcoded "routes, trails, and places"
    // strings on the search overlay and its input with labels derived
    // from what this map actually surfaces. Mirrors the gating in
    // rebuildFinderList() so a map with no trails or POIs doesn't promise
    // those results in its placeholder/aria-labels. The
    // panel's Search button keeps its static "Search" text, it's an
    // honest button, not a preview of the input, but its aria-label
    // carries the full target list for screen readers.
    {
        const targets = _searchTargets();
        if (targets.length) {
            const finderInput = document.getElementById("finder-input");
            const placeholder = `Search ${targets.join(", ")}…`;
            const ariaLabel = `Search ${_joinHumanList(targets)}`;
            if (finderInput) {
                finderInput.placeholder = placeholder;
                finderInput.setAttribute("aria-label", ariaLabel);
            }
            if (searchBtn) searchBtn.setAttribute("aria-label", ariaLabel);
            if (searchOverlay) searchOverlay.setAttribute("aria-label", ariaLabel);
            // The list's static label names routes, which a map with no
            // route-mode relation never lists ("Trails and places" there).
            if (!hasRouteLanes()) {
                const finderList = document.getElementById("finder-list");
                const listLabel = _joinHumanList(targets);
                if (finderList) {
                    finderList.setAttribute("aria-label",
                        listLabel.charAt(0).toUpperCase() + listLabel.slice(1));
                }
            }
        }
    }

    function setOverlayOpen(overlay, btn, open) {
        if (!overlay) return;
        if (open) {
            overlay.hidden = false;
            overlay.inert = false;
            // Force a reflow before adding .is-open so the slide-up
            // transition fires (otherwise the element jumps from
            // hidden directly to translateY(0)).
            // eslint-disable-next-line no-unused-expressions
            overlay.offsetHeight;
            overlay.classList.add("is-open");
            if (btn) btn.setAttribute("aria-pressed", "true");
        } else {
            overlay.classList.remove("is-open");
            // Inert for the slide-out, before `hidden` lands below: a
            // touch tap on the close button delivers its focus some
            // 200 ms after the tap, onto a button that is already
            // closing, and the chaos driver caught focus sitting inside
            // a closed sheet (2026-Nov-01). Inert refuses that focus
            // and any second tap on the departing sheet.
            overlay.inert = true;
            if (btn) {
                btn.setAttribute("aria-pressed", "false");
                // Drop focus from the trigger. Chrome (unlike
                // Firefox/Safari on macOS) focuses a button on mouse
                // click, and a later Escape press counts as keyboard
                // interaction, promoting the still-focused button to
                // :focus-visible and drawing the accent ring. A
                // keyboard close refocuses the opener through
                // dialogFocusOut right after this blur, so nothing is
                // lost by blurring.
                if (document.activeElement === btn) btn.blur();
            }
            // Wait for slide-out transition before re-hiding the
            // element so the animation plays. Match the CSS
            // transition duration (0.22s) plus a small margin.
            const reduce = window.matchMedia(
                "(prefers-reduced-motion: reduce)").matches;
            const ms = reduce ? 0 : 240;
            setTimeout(() => {
                if (!overlay.classList.contains("is-open")) {
                    overlay.hidden = true;
                }
            }, ms);
        }
        // Every sheet open and close passes through here, including a
        // sheet replaced by another (closeOtherOverlays).
        syncBackWatcher();
    }

    // Single-overlay invariant: opening a sheet closes whichever other
    // sheet is up. Returns the replaced sheet's focus-return target
    // (where it came from, else its opener), for the new sheet to
    // inherit: the element focused now sits inside a sheet about to be
    // hidden, and focus() on a hidden element drops focus on <body>.
    // The Share sheet opens from a row inside Options, so its fallback
    // is the Options FAB.
    const sheets = [];
    function closeOtherOverlays(keep) {
        let returnTo = null;
        for (const { overlay, btn, fallback } of sheets) {
            if (!overlay || overlay === keep || !overlay.classList.contains("is-open")) continue;
            setOverlayOpen(overlay, btn, false);
            returnTo = overlay._returnFocus || fallback;
            overlay._returnFocus = null;
        }
        return returnTo;
    }
    function inheritReturnFocus(overlay, returnTo) {
        if (overlay && returnTo) overlay._returnFocus = returnTo;
    }

    // One sheet's open, close and toggle, plus its opener, close button
    // and backdrop, shared by the search, Options, GPX and Share sheets
    // so their focus handoff cannot drift apart. The overlay element IS
    // the backdrop (full viewport, dimmed when open), so a click whose
    // target is the overlay itself landed outside the panel. `fallback`
    // is where focus returns when another sheet replaces this one
    // before it remembered anything; it defaults to the opener. The
    // hooks run in order: beforeShow before the sheet shows, afterShow
    // once Tab is trapped, afterHide before focus returns.
    function wireSheet({ overlay, btn = null, fallback = btn, panelSel, closeBtnId,
        beforeShow, afterShow, afterHide }) {
        const isOpen = () => !!overlay && overlay.classList.contains("is-open");
        const open = () => {
            if (!overlay) return;
            const returnTo = closeOtherOverlays(overlay);
            if (beforeShow) beforeShow();
            setOverlayOpen(overlay, btn, true);
            dialogFocusIn(overlay, panelSel);
            inheritReturnFocus(overlay, returnTo);
            if (afterShow) afterShow();
        };
        const close = () => {
            setOverlayOpen(overlay, btn, false);
            if (afterHide) afterHide();
            dialogFocusOut(overlay);
        };
        const toggle = () => {
            if (!overlay) return;
            if (isOpen()) close();
            else open();
        };
        if (btn) {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                toggle();
            });
        }
        const closeBtn = closeBtnId && document.getElementById(closeBtnId);
        if (closeBtn) {
            closeBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                close();
            });
        }
        if (overlay) {
            overlay.addEventListener("click", (e) => {
                if (e.target === overlay) close();
            });
        }
        const sheet = { overlay, btn, fallback, isOpen, open, close };
        sheets.push(sheet);
        return sheet;
    }

    // The launcher is the panel's Search row. (It can only ever OPEN in
    // practice: while the overlay is up the whole panel is faded out
    // and pointer-inert, see the hide-under-overlay rule in style.css,
    // which also keeps the routes panel out of the backdrop's way.
    // toggle keeps the pairing symmetric and costs nothing.) No
    // panelSel: initial focus stays with the input logic in afterShow.
    const searchSheet = wireSheet({
        overlay: searchOverlay,
        btn: searchBtn,
        closeBtnId: "search-cancel",
        beforeShow: refreshStaleFinderList,
        afterShow: focusFinderInputOnPointerDevices,
        // Drop focus from the input so iOS can dismiss the keyboard.
        // A keyboard close (Escape, Enter on a result) then returns
        // focus to the Search row instead of dropping it to <body>.
        afterHide: () => {
            const finderInput = document.getElementById("finder-input");
            if (finderInput) finderInput.blur();
        },
    });
    const optionsSheet = wireSheet({
        overlay: optionsOverlay,
        btn: optionsBtn,
        panelSel: ".options-overlay-panel",
        closeBtnId: "options-close",
    });

    function focusFinderInputOnPointerDevices() {
        // Auto-focus the input ONLY on devices whose primary input is
        // a real pointer (desktop / laptop with mouse or trackpad).
        // On touch-primary devices (phones, tablets, PWAs running
        // in standalone mode) auto-focus pops the OS keyboard
        // immediately, which covers half the screen and hides the
        // result list, riders can't see what's searchable until
        // they dismiss the keyboard. Skipping focus here lets the
        // rider see the empty-state suggestions and scroll the list
        // first; tapping the input themselves brings up the keyboard
        // when they're ready to type. Desktop riders still get the
        // start-typing-immediately convenience because no keyboard
        // appears on focus there.
        const isTouchPrimary = window.matchMedia(
            "(pointer: coarse)").matches;
        if (!isTouchPrimary) {
            const finderInput = document.getElementById("finder-input");
            if (finderInput) setTimeout(() => finderInput.focus(), 50);
        }
    }

    // Search filter chips (All / Routes / Trails / Places). Single-
    // selection, clicking a chip flips it to selected and rebuilds
    // the result list. Default is "all" set at module scope. The
    // "Trails" chip is hidden when the map has no trails configured;
    // the "Places" chip is hidden when no POIs exist. The "Routes"
    // chip shows whenever a relation is in route mode. "All"
    // stays visible whenever ≥1 of the others does.
    const searchFiltersEl = document.getElementById("search-filters");
    if (searchFiltersEl) {
        // A map with no route-mode relation lists no routes, so it
        // drops the Routes chip before the chips are wired, as the
        // Labels control drops its Routes button.
        if (!hasRouteLanes()) {
            const routeChip = searchFiltersEl
                .querySelector('.search-filter-chip[data-filter="route"]');
            if (routeChip) routeChip.remove();
        }
        const showTrails = CONFIG.showTrails !== false;
        const hasPois = poiIndex && poiIndex.length > 0;
        const chipFilters = searchFiltersEl
            .querySelectorAll(".search-filter-chip");
        // ARIA tabs pattern: the tablist is ONE Tab stop (the selected
        // chip), Left/Right move between visible chips and Home/End
        // jump to the ends (keydown handler below). Selection follows
        // focus since filtering is instant, the same call the Options
        // radiogroups make.
        const syncFilterTabStops = () => {
            for (const c of chipFilters) {
                c.tabIndex = c.getAttribute("aria-selected") === "true" ? 0 : -1;
            }
        };
        for (const chip of chipFilters) {
            const f = chip.dataset.filter;
            // Hide chips whose category has no data
            if ((f === "trail" && !showTrails) ||
                (f === "poi" && !hasPois)) {
                chip.classList.add("hidden");
                continue;
            }
            chip.addEventListener("click", (e) => {
                e.stopPropagation();
                currentSearchFilter = f;
                for (const c of chipFilters) {
                    c.setAttribute("aria-selected",
                        c.dataset.filter === f ? "true" : "false");
                }
                syncFilterTabStops();
                rebuildFinderList();
            });
        }

        searchFiltersEl.addEventListener("keydown", (e) => {
            const visible = Array.from(chipFilters)
                .filter((c) => !c.classList.contains("hidden"));
            const cur = visible.indexOf(document.activeElement);
            if (cur === -1) return;
            let next;
            if (e.key === "ArrowRight") next = (cur + 1) % visible.length;
            else if (e.key === "ArrowLeft") next = (cur - 1 + visible.length) % visible.length;
            else if (e.key === "Home") next = 0;
            else if (e.key === "End") next = visible.length - 1;
            else return;
            e.preventDefault();
            visible[next].focus();
            visible[next].click();
        });
        syncFilterTabStops();
    }

    // ----- GPX download sheet (event maps with event_mode.gpx only)
    //
    // The FAB ALWAYS opens the sheet, even with a single configured
    // file, so a curiosity tap shows a dismissible sheet naming the
    // route instead of instantly dropping a file into the rider's
    // Downloads folder. Tapping a row hands that row's file to the
    // system share sheet on phones and tablets whose browser allows
    // it (Garmin Connect, Komoot, Save to Files...), and otherwise
    // saves it through a temporary same-origin <a download>. Either
    // way the filename is the URL basename, preserved verbatim from
    // the curator's file so it matches copies distributed by the
    // event's official source. The sheet stays open across row taps
    // so a rider can grab several routes in one visit.
    //
    // Why two paths: a download has no feedback the page can see, and
    // the browser's own signal is unreliable (Android Chrome reports
    // downloads only through a system notification, silent whenever
    // its notification permission is off, and the installed app has
    // no toolbar bubble). The share sheet is its own feedback, and it
    // is how a phone gets a file into a bike-computer app anyway. The
    // download path gets a toast instead, worded as what was started,
    // not as a success the page can't confirm.
    //
    // Where each path lands: Chromium's Web Share file allowlist
    // (chrome/browser/webshare/share_service_impl.cc and the Android
    // ShareServiceImpl.java it mirrors) admits neither a .gpx
    // extension nor any XML MIME type, so canShare() is false for
    // these files in Chrome on Android and desktop and they download.
    // WebKit has no such allowlist, so iOS and iPadOS get the sheet.
    // Desktop Safari could share too, but a Mac share sheet has no
    // save-to-disk target, so sharing is held to coarse-pointer
    // devices and the desktop keeps the visible browser download.
    //
    // Wording is count-aware and shared across every surface (FAB
    // discovery label, FAB aria-label, sheet title, welcome-modal
    // row) via _gpxWording() so "GPX file" vs "GPX files" never
    // disagrees between the tooltip and the sheet it opens.
    {
        const w = _gpxWording();
        const gpxTitle = document.getElementById("gpx-overlay-title");
        if (gpxTitle) gpxTitle.textContent = w.action;
        if (gpxBtn) gpxBtn.setAttribute("aria-label", w.action);
    }
    // Share sheet: opened from the Options Share row, so Options
    // closes first (single-overlay invariant), and its focus-return
    // fallback is the Options FAB. Rendered on every open so the code
    // always matches the current view and highlight.
    const qrSheet = wireSheet({
        overlay: document.getElementById("qr-overlay"),
        fallback: optionsBtn,
        panelSel: ".qr-overlay-panel",
        closeBtnId: "qr-close",
        beforeShow: renderQrSheet,
    });
    // url -> File once fetched and shareable, "pending" while the
    // fetch runs, absent or null otherwise (null retries on the next
    // open). Files are fetched when the sheet opens, not on the tap:
    // share() must run while the tap's transient activation is still
    // live, and WebKit's window does not survive a network round
    // trip, so an await between the tap and the call ends in
    // NotAllowedError. They are small and precached by the service
    // worker, so this is cheap and works offline.
    const gpxShareFiles = new Map();
    // Decided once per session with a stand-in file: a browser that
    // refuses the .gpx type (every Chromium) would otherwise fetch
    // every file on every open just to be told no again.
    let gpxShareProbe = null;
    function gpxShareCapable() {
        if (gpxShareProbe === null) {
            gpxShareProbe = typeof navigator.share === "function"
                && typeof navigator.canShare === "function"
                && window.matchMedia("(pointer: coarse)").matches
                && navigator.canShare({ files: [
                    new File(["<gpx/>"], "probe.gpx", { type: "application/gpx+xml" })] });
        }
        return gpxShareProbe;
    }
    function prefetchGpxShareFiles() {
        if (!gpxShareCapable()) return;
        for (const entry of CONFIG.gpxDownloads || []) {
            const state = gpxShareFiles.get(entry.url);
            if (state instanceof File || state === "pending") continue;
            gpxShareFiles.set(entry.url, "pending");
            fetchWithTimeout(entry.url)
                .then((r) => {
                    if (!r.ok) throw new Error("HTTP " + r.status);
                    return r.blob();
                })
                .then((blob) => {
                    const base = decodeURIComponent(entry.url.split("/").pop());
                    const file = new File([blob], base, { type: "application/gpx+xml" });
                    gpxShareFiles.set(entry.url,
                        navigator.canShare({ files: [file] }) ? file : null);
                })
                .catch(() => gpxShareFiles.set(entry.url, null));
        }
    }
    function downloadGpx(entry) {
        const a = document.createElement("a");
        a.href = entry.url;
        // Empty download attr = save under the URL's basename.
        a.download = "";
        document.body.appendChild(a);
        a.click();
        a.remove();
        showToast(`Downloading ${entry.name}.`);
    }
    const gpxSheet = wireSheet({
        overlay: gpxOverlay,
        btn: gpxBtn,
        panelSel: ".gpx-overlay-panel",
        closeBtnId: "gpx-close",
        beforeShow: prefetchGpxShareFiles,
    });
    const gpxList = document.getElementById("gpx-list");
    if (gpxOverlay && gpxBtn && gpxList) {
        for (const entry of CONFIG.gpxDownloads || []) {
            const row = document.createElement("button");
            row.type = "button";
            row.className = "finder-row gpx-row";
            const name = document.createElement("span");
            name.className = "finder-row-name";
            name.textContent = entry.name;
            row.appendChild(name);
            const glyph = document.createElement("span");
            glyph.className = "gpx-row-glyph";
            glyph.setAttribute("aria-hidden", "true");
            // mdi:download (Apache 2.0, Pictogrammers), trailing cue
            // that tapping the row produces a file. Kept on the share
            // path too: the rider's goal is the file, and the sheet
            // is titled Download either way.
            glyph.innerHTML =
                '<svg viewBox="0 0 24 24" width="18" height="18" ' +
                'fill="currentColor" aria-hidden="true">' +
                '<path d="M5,20H19V18H5M19,9H15V3H9V9H5L12,16L19,9Z"/></svg>';
            row.appendChild(glyph);
            row.addEventListener("click", (e) => {
                e.stopPropagation();
                const file = gpxShareFiles.get(entry.url);
                if (!(file instanceof File)) {
                    downloadGpx(entry);
                    return;
                }
                // Called synchronously inside the tap, see the
                // prefetch note above.
                navigator.share({ files: [file], title: entry.name }).catch((err) => {
                    // AbortError = the rider dismissed the sheet, a
                    // deliberate act (same rule as shareCurrentView).
                    // Anything else means the browser refused the
                    // share after canShare() said yes, so fall back
                    // to the download rather than do nothing.
                    if (err && err.name === "AbortError") return;
                    downloadGpx(entry);
                });
            });
            gpxList.appendChild(row);
        }
    }

    // When the About or Welcome/Help modal is up, the overlay Escape
    // handlers must stand down, the modal sits on top of everything
    // and owns the foreground. Without this guard a stray Escape
    // would close the overlay behind the modal silently.
    // Escape = dismiss topmost state, one press at a time. Priority
    // order: Welcome/Help modal > About modal > Options, GPX and Share
    // sheets > Search overlay > trail popup > highlight. Consolidated
    // handler so we don't
    // have multiple listeners racing on the same keystroke. Welcome
    // outranks About only nominally - the two modals never stack -
    // but both must outrank the overlays: either can be opened from
    // the Options rows and sit over the still-open panel.
    _topSheetCloser = () => {
        for (const sheet of [optionsSheet, gpxSheet, qrSheet, searchSheet]) {
            if (sheet.isOpen()) return sheet.close;
        }
        return null;
    };
    document.addEventListener("keydown", (e) => {
        if (e.key !== "Escape") return;
        const closer = topOverlayCloser();
        if (closer) {
            // Canceled so the browser does not also hand this Escape to
            // the Back watcher (syncBackWatcher): with About over
            // Options, the watcher re-armed for Options would close it
            // on the same keystroke.
            e.preventDefault();
            closer();
            return;
        }
        // A trail popup is a look at one trail, the most recent thing
        // the rider asked for, so it outranks a still-standing
        // highlight: the first Escape closes the popup (and its lift)
        // and leaves any highlight/wash alone; a second Escape then
        // falls through to clear that highlight as before.
        // A finder pick's popup still waiting for the camera counts:
        // Escape during the fly cancels it rather than letting it land.
        if (_trailPopup || _trailPopupCancel) {
            closeTrailPopup();
            return;
        }
        // A POI card opened from its marker closes the same way, and a
        // keyboard user's focus goes back to the marker it came from. A
        // highlighted POI's card is left to the highlight step below,
        // which closes it along with the highlight in one press.
        const cardMarker = _openPoiCardMarker;
        if (cardMarker && !_highlightedPois.some((p) => findPoiMarker(p) === cardMarker)) {
            const el = cardMarker.getElement();
            const popup = cardMarker.getPopup();
            const focusInCard = popup && popup.getElement()
                && popup.getElement().contains(document.activeElement);
            popup.remove();
            if (focusInCard && el.isConnected) el.focus();
            return;
        }
        // Both the route/trail highlight and the POI highlight set
        // count as "something to dismiss." clearHighlight() handles
        // both, so a single Esc press reliably clears whatever's lit.
        if (highlight || _highlightedPois.length > 0) clearHighlight();
    });

    // "/" opens search, the app's one keyboard shortcut. It's the
    // convention from GitHub / Google Maps / Slack, and search is the
    // only FAB workflow that's keyboard-shaped: type, arrow through
    // results, Escape to back out. The other FABs stay pointer-only
    // on purpose (Locate could fire a permission prompt from a stray
    // keypress; Options / GPX are open-look-click anyway).
    document.addEventListener("keydown", (e) => {
        if (e.key !== "/") return;
        // Only bare "/". Ctrl / Cmd / Alt chords belong to the
        // browser or OS (e.g. Cmd-/ toggles comments in devtools).
        // Shift is deliberately NOT blocked: several layouts
        // (German, others) need Shift to produce "/" at all, and
        // e.key already tells us the composed character.
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        // Never steal the keystroke from a text field.
        const t = e.target;
        if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" ||
                  t.tagName === "SELECT" || t.isContentEditable)) return;
        // The About and Welcome/Help modals sit on top of everything;
        // opening search under them would be invisible. Same guards
        // the Escape handler uses.
        if (isAboutOpen() || isWelcomeOpen()) return;
        if (searchSheet.isOpen()) return;
        // preventDefault stops Firefox's built-in Quick Find bar
        // (bound to "/" by default) and keeps the "/" character out
        // of the finder input that the search sheet is about to
        // focus on desktop.
        e.preventDefault();
        searchSheet.open();
    });

    _closeSearchOverlay = searchSheet.close;

    // ----- Season toggle ---------------------------------------------
    //
    // Segmented Summer / Winter row in the Options overlay. Hidden
    // entirely when the current map has no winter routes, a control
    // that never does anything is worse than no control.
    //
    // Icons are inline SVG rather than emoji (☀ / ❄). Platform emoji
    // rendering varies wildly, iOS draws a full-color glyph, Android
    // a different one, Linux a monochrome system font, etc., which
    // made the summer/winter swatch look subtly wrong on most devices.
    // A hand-drawn SVG renders identically everywhere and picks up
    // `color: white` from the swatch via `currentColor`.
    // mdi:weather-sunny (Apache 2.0, Pictogrammers)
    const SUN_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M12,7A5,5 0 0,1 17,12A5,5 0 0,1 12,17A5,5 0 0,1 7,12A5,5 0 0,1 12,7M12,9A3,3 0 0,0 9,12A3,3 0 0,0 12,15A3,3 0 0,0 15,12A3,3 0 0,0 12,9M12,2L14.39,5.42C13.65,5.15 12.84,5 12,5C11.16,5 10.35,5.15 9.61,5.42L12,2M3.34,7L7.5,6.65C6.9,7.16 6.36,7.78 5.94,8.5C5.5,9.24 5.25,10 5.11,10.79L3.34,7M3.36,17L5.12,13.23C5.26,14 5.53,14.78 5.95,15.5C6.37,16.24 6.91,16.86 7.5,17.37L3.36,17M20.65,7L18.88,10.79C18.74,10 18.47,9.23 18.05,8.5C17.63,7.78 17.1,7.15 16.5,6.64L20.65,7M20.64,17L16.5,17.36C17.09,16.85 17.62,16.22 18.04,15.5C18.46,14.77 18.73,14 18.87,13.21L20.64,17M12,22L9.59,18.56C10.33,18.83 11.14,19 12,19C12.82,19 13.63,18.83 14.37,18.56L12,22Z"/></svg>';
    // Six-ray snowflake: three lines through the center. Tiny "V"
    // barbs at each tip give it the characteristic flake silhouette
    // rather than reading as a plain asterisk.
    // mdi:snowflake (Apache 2.0, Pictogrammers)
    const SNOW_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M20.79,13.95L18.46,14.57L16.46,13.44V10.56L18.46,9.43L20.79,10.05L21.31,8.12L19.54,7.65L20,5.88L18.07,5.36L17.45,7.69L15.45,8.82L13,7.38V5.12L14.71,3.41L13.29,2L12,3.29L10.71,2L9.29,3.41L11,5.12V7.38L8.5,8.82L6.5,7.69L5.92,5.36L4,5.88L4.47,7.65L2.7,8.12L3.22,10.05L5.55,9.43L7.55,10.56V13.45L5.55,14.58L3.22,13.96L2.7,15.89L4.47,16.36L4,18.12L5.93,18.64L6.55,16.31L8.55,15.18L11,16.62V18.88L9.29,20.59L10.71,22L12,20.71L13.29,22L14.7,20.59L13,18.88V16.62L15.5,15.17L17.5,16.3L18.12,18.63L20,18.12L19.53,16.35L21.3,15.88L20.79,13.95M9.5,10.56L12,9.11L14.5,10.56V13.44L12,14.89L9.5,13.44V10.56Z"/></svg>';
    const seasonField = document.getElementById("season-field");
    const seasonSwatch = seasonField && seasonField.querySelector(".season-swatch");
    const seasonButtons = seasonField
        ? Array.from(seasonField.querySelectorAll(".opt-segmented-btn"))
        : [];
    const hasWinter = anyRouteHas("winter");
    if (seasonField && hasWinter && seasonButtons.length) {
        const reflectSeason = () => {
            const isSummer = seasonMode === "summer";
            if (seasonSwatch) {
                seasonSwatch.innerHTML = isSummer ? SUN_SVG : SNOW_SVG;
                // Both colors live in CSS, summer is the default
                // .season-swatch background (forest green), winter
                // is layered on via .is-winter (cold glacier teal).
                // Toggling a class instead of mutating inline style
                // keeps the colors discoverable in style.css.
                seasonSwatch.classList.toggle("is-winter", !isSummer);
            }
            setSegmentedChecked(seasonButtons, seasonMode);
        };
        for (const b of seasonButtons) {
            b.addEventListener("click", (e) => {
                e.stopPropagation();
                const next = b.dataset.value;
                if (next === seasonMode) return;
                seasonMode = next;
                LS.set("mtb.seasonMode", seasonMode);
                reflectSeason();
                applyVisibilityChange();
            });
        }
        reflectSeason();
        wireRadiogroupKeys(seasonField.querySelector(".opt-segmented"));
    } else if (seasonField) {
        seasonField.classList.add("hidden");
        // Force summer regardless of persisted state so renders are silent.
        seasonMode = "summer";
    }

    // ----- Emergency Access toggle (single authority) ---------------
    //
    // Same On/Off pill format as the POI toggles. Shown only
    // when the current map has at least one route with
    // `emergency: true`. Reveal the row first, then wire, wirePeekToggle
    // bails on hidden rows.
    const emBtn = document.getElementById("toggle-emergency-routes");
    const hasEmergencyRoutes = anyRouteHas("emergency");
    if (emBtn && hasEmergencyRoutes) {
        emBtn.classList.remove("hidden");
        wirePeekToggle("toggle-emergency-routes", "mtb.emergencyOn",
                isDefaultVisible("emergency"), (on) => {
            emergencyOn = on;
            applyVisibilityChange();
        }, "emergency");
    } else {
        if (emBtn) emBtn.classList.add("hidden");
        // Force off, no route data to toggle.
        emergencyOn = false;
    }

    // ----- Highlight Current Trail toggle --------------------------------
    // On resolves from the last fix instead of waiting for the next
    // one: a rider stopped at a junction gets no new fix to wait for.
    if (CURRENT_TRAIL_ENABLED) {
        wirePeekToggle("toggle-current-trail", "mtb.currentTrail", true, (on) => {
            currentTrailOn = on;
            if (!on) resetTrailChip();
            else if (userLocation) updateTrailChip(userLocation[0], userLocation[1], userAccuracy);
        });
    } else {
        document.getElementById("toggle-current-trail")?.classList.add("hidden");
    }

    // ----- POI toggle rows (switches) -------------------------------
    //
    // The wirePeekToggle helper reads persisted state, paints the
    // initial state, and wires the click handlers. Rows already hidden
    // (no data) are skipped, except proximity-gated ones (wireHidden).
    // The visible UI is a single On/Off pill on the right of the row -
    // one button, not two, so neither word is a dead tap; the whole row
    // is a second, larger target for the same flip.
    function wirePeekToggle(id, lsKey, defaultOn, onChange, layerName, wireHidden) {
        const row = document.getElementById(id);
        if (!row) return;
        // forced_visible: if this layer is in CONFIG.forcedVisible,
        // mark the row on (data-on=true), hide it entirely,
        // force-fire onChange(true) once so the layer renders visible,
        // and skip the click wiring. The rider has no off affordance
        // and any persisted LS state is ignored (write-through
        // suppressed too, we don't touch LS so a future config change
        // that drops the force still restores the rider's last
        // preference).
        //
        // This MUST run before the hidden-row guard below. By the time
        // setupFloatingChrome() wires the toggles, loadPOIs() →
        // updatePoiToggleVisibility() has already hidden every forced
        // proximity row, and toilets/drinking-water/bicycle-repair
        // also start hidden in the template, so the guard would otherwise short-circuit
        // the force-on and the layer would silently never render.
        // The row state must be set first because the proximity-gated
        // POI layers render via updateMarkerProximity() → isOn(), which
        // reads exactly that attribute (not isForcedVisible).
        if (isForcedVisible(layerName)) {
            setRowToggleState(row, true);
            row.classList.add("hidden");
            onChange(true);
            return;
        }
        // No data for this layer, loadPOIs()/the template left the row
        // hidden. Skip wiring so we don't surface a dead control.
        // Not so for a proximity-gated row (wireHidden): it is hidden
        // while none of its POIs is near a visible route, and
        // updatePoiToggleVisibility shows it again when a season or
        // emergency flip brings one into range, so it must already be
        // wired and carry the rider's stored state.
        if (row.classList.contains("hidden") && !wireHidden) return;
        const pill = row.querySelector(".opt-toggle-pill");
        if (!pill) return;
        const initial = LS.get(lsKey, defaultOn);
        function setState(isOn) {
            // No-op if the state isn't changing, avoids spurious
            // onChange calls (which can trigger expensive recomputes
            // like updateMarkerProximity) when a row tap and a switch
            // tap both resolve to the state we're already in.
            if ((row.getAttribute("data-on") === "true") === isOn) return;
            setRowToggleState(row, isOn);
            LS.set(lsKey, isOn);
            onChange(isOn);
        }
        setRowToggleState(row, initial);
        const flip = () => setState(row.getAttribute("data-on") !== "true");
        pill.addEventListener("click", (e) => {
            // The row handler below would otherwise flip it straight
            // back on the same tap.
            e.stopPropagation();
            flip();
        });
        // Whole-row click flips the same state. This is the settings-
        // list pattern (Material makes the entire list item the target
        // for a toggle row) and it gives a gloved thumb the full 44px
        // row instead of the pill alone. Pointer only: the pill is the
        // row's single tab stop, so keyboard users get one control per
        // row rather than a redundant second one.
        row.classList.add("opt-toggle-row-clickable");
        row.addEventListener("click", flip);
    }

    // Keyboard support for the multi-option segmented rows (Labels /
    // Season / Appearance / Units), per the ARIA radiogroup pattern: the group
    // is ONE tab stop, arrow keys move focus and selection together,
    // Home / End jump to the ends. Without it each segment was its own
    // tab stop and the arrow keys did nothing, which is how a row of
    // plain buttons behaves, not a radiogroup - so anyone driving the
    // overlay from a keyboard or a switch-control device had to tab
    // through every option to reach the one they wanted. Buttons are
    // re-queried per event because the Labels row can lose its Trails
    // segment at wiring time (show_trails: false).
    function wireRadiogroupKeys(group) {
        if (!group) return;
        const segments = () =>
            Array.from(group.querySelectorAll(".opt-segmented-btn"));
        // Roving tabindex: only the checked segment is tabbable. A
        // findIndex miss (-1) falls back to the first segment so the
        // group is never left with no way in.
        const syncTabStops = () => {
            const list = segments();
            const checked = list.findIndex(
                (b) => b.getAttribute("aria-checked") === "true");
            const stop = checked === -1 ? 0 : checked;
            list.forEach((b, i) => { b.tabIndex = i === stop ? 0 : -1; });
        };
        group.addEventListener("keydown", (e) => {
            const list = segments();
            const cur = list.indexOf(document.activeElement);
            if (cur === -1) return;
            let next;
            if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                next = (cur + 1) % list.length;
            } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                next = (cur - 1 + list.length) % list.length;
            } else if (e.key === "Home") {
                next = 0;
            } else if (e.key === "End") {
                next = list.length - 1;
            } else {
                return;
            }
            // Arrow keys scroll the overlay otherwise.
            e.preventDefault();
            list[next].focus();
            // Selection follows focus, per the pattern. click() reuses
            // each group's existing handler instead of duplicating the
            // persist + apply logic here.
            list[next].click();
        });
        // Re-point the tab stop after any selection change, including
        // ones made with the pointer. The segments' own click handlers
        // run at target, so aria-checked is already current by the time
        // this bubble listener fires.
        group.addEventListener("click", syncTabStops);
        syncTabStops();
    }

    // POI toggle handlers, each mutates marker visibility and then
    // rebuilds the finder so the search list stays in sync (WYSIWYG:
    // toggling a type off removes its rows from search, on adds them
    // back). On-branches defer the proximity scan past the tap's
    // paint (scheduleMarkerProximityUpdate); the scan triggers the
    // decoration recompute itself (markers are obstacles for
    // arrow/diamond placement). Off-branches sweep synchronously
    // (cheap marker removals) and recompute decorations explicitly
    // because they bypass proximity entirely.
    //
    // Parking / Trailheads / Hubs have no proximity filter (hubs are
    // trail-attached by definition), so they mount and unmount
    // directly; either flips the obstacle set, so decorations
    // recompute after the marker visibility flips.
    for (const type of [POI.TRAIL_MARKER, POI.FEATURE, POI.PARKING, POI.TRAILHEAD,
                        POI.HUB, POI.TOILET, POI.DRINKING_WATER,
                        POI.BICYCLE_REPAIR_STATION, POI.EXPOSURE]) {
        const t = POI_TYPES[type];
        wirePeekToggle(t.toggleRowId, t.lsKey,
                isDefaultVisible(t.defaultVisibleName), (on) => {
            if (t.proximity) {
                if (on) {
                    scheduleMarkerProximityUpdate();  // scan invalidates the cache itself
                } else {
                    for (const m of t.markers) m.remove();
                    invalidateObstaclesCache();
                    updateDecorationsSource();
                }
            } else {
                // Not addTo on a mounted marker (a highlight can have
                // force-mounted the type while its row was off): see
                // updateMarkerProximity.
                for (const m of t.markers) {
                    if (!on) m.remove();
                    else if (!m._map) m.addTo(map);
                }
                invalidateObstaclesCache();
                updateDecorationsSource();
                // Same as updateMarkerProximity: markers mounted under
                // an active highlight still need their wash.
                if (on && highlight != null) updateMarkerDimState();
            }
            _onPoiToggleChange(type);
        }, t.defaultVisibleName, !!t.proximity);
    }
    // Event groups: one row each, in the build's order, at the top of
    // Places: on race day they matter more than the park's own points.
    // Places is found by its first built-in row, which a cached
    // older index.html has too. Without it the map does without the rows
    // rather than failing to boot.
    const firstPlaceRow = document.getElementById("toggle-markers");
    const rowGroups = firstPlaceRow ? CONFIG.eventGroups : [];
    rowGroups.forEach((group) => {
        const name = EVENT_GROUP_NAMES[group];
        const row = document.createElement("div");
        row.className = "opt-row opt-toggle-row";
        row.id = `toggle-event-group-${group}`;
        row.innerHTML = '<span class="layer-swatch" aria-hidden="true"></span>'
            + '<span class="opt-toggle-row-label"></span>'
            + '<button type="button" class="opt-toggle-pill" role="switch">'
            + '<span class="opt-toggle-pill-opt">On</span>'
            + '<span class="opt-toggle-pill-opt">Off</span></button>';
        row.querySelector(".opt-toggle-row-label").textContent = name;
        row.querySelector(".opt-toggle-pill").setAttribute("aria-label", name);
        poiSwatchContent(row.querySelector(".layer-swatch"), POI.EVENT, undefined,
            eventGroupSwatchKind(group));
        firstPlaceRow.before(row);
        wirePeekToggle(row.id, eventGroupKey(group), eventGroupOn(group),
            (on) => setEventGroup(group, on));
    });
    // Built whenever the map can show exposure points, whatever the
    // row's state right now: the row's hidden and Off states hide the
    // legend with it, and a row hidden at setup can come back (a stale
    // winter setting hid it until the forced season switch, and it
    // returned with an empty legend; chaos review, 2026-Nov-02).
    // buildExposureKey draws nothing when the map has no levels.
    if (CONFIG.showExposurePoints) buildExposureKey();

    // Difficulty, drives the decor-diamond layer. Uses the shared
    // wirePeekToggle so the visual + behavior matches the other
    // toggles (segmented On/Off pill). Auto-hidden when no trail
    // carries an mtb:scale:imba value (parallel to the direction-
    // arrow gate on CONFIG.hasOnewayTrails), keeps the rider from
    // seeing a dead control on maps without IMBA tags.
    const difficultyBtn = document.getElementById("toggle-difficulty");
    // The row names the plates, not the concept: the lines stay
    // difficulty-colored when it is off, so a bare "Difficulty" left
    // riders guessing what the switch removed (Steve, 2026-Nov-01).
    // An ITRS map's plates carry the bike-only ground as well as the
    // rating, so the row says Rating Symbols there. Id and stored key
    // keep their names so no saved choice resets.
    if (difficultyBtn && !SCHEME.freeride) {
        const label = difficultyBtn.querySelector(".opt-toggle-row-label");
        if (label) label.textContent = "Rating Symbols";
        const pill = difficultyBtn.querySelector(".opt-toggle-pill");
        if (pill) pill.setAttribute("aria-label", "Rating Symbols");
        const strip = document.getElementById("difficulty-key");
        if (strip) strip.setAttribute("aria-label", "Rating Symbols");
    }
    if (CONFIG.eventModeActive && difficultyBtn) {
        // Event mode hides the difficulty toggle entirely, see the
        // comment on difficultyToggleOn().
        difficultyBtn.classList.add("hidden");
    } else if (CONFIG.showDifficulty && CONFIG.hasDifficultyTrails && difficultyBtn) {
        // Set the initial layer visibility from persisted state
        // before wiring; wirePeekToggle reads the LS state again
        // and applies it via the onChange callback only on user
        // interaction, not on mount.
        const initial = difficultyToggleOn();
        if (map.getLayer("decor-diamond")) {
            map.setLayoutProperty("decor-diamond", "visibility",
                initial ? "visible" : "none");
        }
        wirePeekToggle("toggle-difficulty", "mtb.difficulty",
                isDefaultVisible("difficulty"), (on) => {
            if (map.getLayer("decor-diamond")) {
                map.setLayoutProperty("decor-diamond", "visibility",
                    on ? "visible" : "none");
            }
        }, "difficulty");
        // Reveal the rating key only on this path - the branches that
        // hide the row leave the strip hidden as it ships.
        buildDifficultyKey();
    } else if (difficultyBtn) {
        difficultyBtn.classList.add("hidden");
    }

    // Direction arrows, drawn by the lane layer. Reveal the toggle row
    // only when the map has arrows to draw (a trail tagged one-way or a
    // route with a set direction) AND "direction_arrows" is not in
    // `forced_visible`. When forced, directionArrowsToggleOn() already
    // answers yes from CONFIG.forcedVisible; we just keep the toggle
    // row hidden so the rider has no off affordance.
    //
    // Whether there are arrows is a build-time scan
    // (CONFIG.hasOnewayTrails, populated by inject_config_into_template);
    // same wirePeekToggle pattern as Difficulty otherwise.
    const arrowsBtn = document.getElementById("toggle-direction-arrows");
    const arrowsShown = CONFIG.showDirectionArrows !== false;
    if (arrowsBtn && CONFIG.hasOnewayTrails && arrowsShown && !isForcedVisible("direction_arrows")) {
        arrowsBtn.classList.remove("hidden");
        wirePeekToggle("toggle-direction-arrows", "mtb.directionArrows",
                isDefaultVisible("direction_arrows"), (on) => {
            directionArrowsChoice = on;
            if (laneLayer) laneLayer.setArrows(laneArrowOptions());
        }, "direction_arrows");
        // The row's help line says what the arrows mean. Name the set
        // directions only on a map with a directed route, whose arrows
        // also run on two-way trails. Add the alternation clause only
        // when this map actually schedules a reversal, matching the
        // popup's "One-way (reverses by day)" wording rather than
        // implying every map's directions can flip.
        const arrowsHelp = document.getElementById("direction-arrows-help");
        if (arrowsHelp) {
            const directed = Object.values(CONFIG.routes).some((info) => info.directed);
            const scheduled = Object.keys(CONFIG.directionSchedules || {}).length > 0;
            arrowsHelp.textContent = (directed
                ? "Shown on one-way trails and along routes with a set direction."
                : "Shown on one-way trails.")
                + (scheduled ? " Some reverse by day." : "");
        }
    } else if (arrowsBtn) {
        arrowsBtn.classList.add("hidden");
    }

    // ----- Appearance: Light / Dark / Auto color scheme ------------
    //
    // Three-state segmented control; clicking any button calls
    // applyColorScheme() which: persists the *intent* (light/dark/auto)
    // to LS, resolves to a concrete scheme (auto → matchMedia), sets
    // <html data-color-scheme>, rebuilds the basemap with the matching
    // Protomaps flavor, and re-applies map paint tokens (label and
    // arrow colors). The OS prefers-color-scheme listener
    // re-fires showColorScheme("auto") when the intent (the rider's,
    // else the map's default) is "auto", handles e.g. iOS sunset shift
    // mid-session.
    const schemeGroup = document.getElementById("color-scheme-segmented");
    if (schemeGroup) {
        const schemeButtons = Array.from(
            schemeGroup.querySelectorAll(".opt-segmented-btn"));
        // Stored *intent*, may be "auto" even though the resolved
        // scheme on <html> is "light" or "dark". The pill highlights
        // the intent so the rider sees what they chose.
        setSegmentedChecked(schemeButtons, LS.get("mtb.colorScheme",
            CONFIG.defaultColorScheme || "light"));
        for (const b of schemeButtons) {
            b.addEventListener("click", () => {
                const next = b.dataset.value;
                applyColorScheme(next);
                setSegmentedChecked(schemeButtons, next);
            });
        }
        watchSystemColorScheme();
        wireRadiogroupKeys(schemeGroup);
    }

    // ----- Units: Miles / Kilometers --------------------------------
    // Two states, no Auto: until the rider picks, distanceUnits already
    // follows the device's region, and the pill shows what that
    // resolved to. Picking stores the choice for this map only.
    const unitsGroup = document.getElementById("units-segmented");
    if (unitsGroup) {
        const unitButtons = Array.from(
            unitsGroup.querySelectorAll(".opt-segmented-btn"));
        setSegmentedChecked(unitButtons, distanceUnits);
        for (const b of unitButtons) {
            b.addEventListener("click", () => {
                setDistanceUnits(b.dataset.value);
                setSegmentedChecked(unitButtons, distanceUnits);
            });
        }
        wireRadiogroupKeys(unitsGroup);
    }

    // ----- Show Trails gating -----
    //
    // show_trails: false drops the Trails Labels option (below).
    const showTrails = CONFIG.showTrails !== false;

    // ----- Map options: labels + basemap -----
    // Labels are a segmented control (Routes / Trails / None) rather
    // than a <select>. Semantics: exactly one radio pressed at any
    // time; aria-checked drives the active paint.
    //
    // forced_labels hides the row: the mode is locked to the curator's
    // choice, and a toggle the rider can't really change would just
    // confuse them. Event maps keep the row; they restrict which ways
    // get labels, not the mode (see the `let labelMode = ...`
    // declaration earlier).
    const labelField = document.getElementById("label-field");
    const labelGroup = document.getElementById("label-segmented");
    if (CONFIG.forcedLabels) {
        if (labelField) labelField.classList.add("hidden");
        // Skip the rest of the labels wiring: the segmented control is
        // invisible, no need to rig up handlers or sync state.
    } else if (labelGroup) {
        // Drop the Trails button when trails are hidden, or on an event
        // map whose featured routes are all inline (no way names to
        // show).
        if (!showTrails || !eventTrailLabelsAvailable()) {
            const btn = labelGroup.querySelector('[data-value="trails"]');
            if (btn) btn.remove();
        }
        // With no route-mode relation there are no route labels (the
        // validator keeps show_trails on there), so the row is
        // Trails / None.
        if (!hasRouteLanes()) {
            const btn = labelGroup.querySelector('[data-value="routes"]');
            if (btn) btn.remove();
        }
        const buttons = Array.from(labelGroup.querySelectorAll(".opt-segmented-btn"));
        const available = buttons.map((b) => b.dataset.value);
        if (!available.includes(labelMode)) {
            // Persisted labelMode refers to a removed option; coerce
            // to the first available.
            labelMode = available[0] || "none";
            LS.set("mtb.labels", labelMode);
        }
        const syncPressed = () => {
            setSegmentedChecked(buttons, labelMode);
            // Mirror the binary-toggle off-state visual on the row when
            // the rider has picked "None", chip grays out + slash
            // overlay, same treatment as a layer toggle that's been
            // turned off. data-multi-off is consumed by CSS; using a
            // data attribute (not aria-pressed) avoids confusing
            // screen readers since the actual control is a radiogroup.
            if (labelField) {
                if (labelMode === "none") {
                    labelField.setAttribute("data-multi-off", "true");
                } else {
                    labelField.removeAttribute("data-multi-off");
                }
            }
        };
        syncPressed();
        for (const b of buttons) {
            b.addEventListener("click", () => {
                labelMode = b.dataset.value;
                LS.set("mtb.labels", labelMode);
                syncPressed();
                updateLabels();
            });
        }
        wireRadiogroupKeys(labelGroup);
    }

    // ----- Finder -----
    setupFinder();

    // ----- Share button -----
    setupShareButton(qrSheet.open);

    // ----- Highlight chip -----
    const chip = document.getElementById("highlight-chip");
    if (chip) {
        chip.addEventListener("click", () => clearHighlight());
        chip.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " " || e.key === "Escape") {
                e.preventDefault();
                // One press does one thing: the document Escape handler
                // would also close an open trail popup.
                e.stopPropagation();
                clearHighlight();
                // Clearing hides the chip, and a focused element that
                // hides drops focus to <body>, back to the top of the
                // Tab order. Land on the routes panel's entry point
                // instead: its Search row, or the Show routes chip when
                // docked.
                const panel = document.getElementById("route-panel");
                const target = panel && panel.classList.contains("is-collapsed")
                    ? document.getElementById("route-panel-chip")
                    : document.getElementById("route-panel-search");
                if (target) target.focus();
            }
        });
    }

    // ----- Initial render -----
    // Immediate (synchronous) pass: init() continues straight into
    // initRoutePanel(), which measures the route-panel rows this call
    // builds to pick the boot docked state. The deferred path is for
    // rider-driven toggles only.
    applyVisibilityChange(true);

    // ----- Day-of-week recheck for direction schedules -----
    // Nothing computeDecorations places depends on the day, so only the
    // lanes' arrows are asked again.
    setInterval(recheckReverseRoutes, 5 * 60 * 1000);
}

// ============================================================
// Finder (routes + trails search)
// ============================================================
function setupFinder() {
    const input = document.getElementById("finder-input");
    if (!input) return;

    // Inline clear button. Shown only when the input has content, so
    // an empty search box stays visually quiet. Click clears the
    // value, refocuses the input (so the rider can keep typing
    // immediately), and rebuilds the list. We also reset the active
    // index, clearing means there's nothing to navigate to anyway.
    const clearBtn = document.getElementById("finder-clear");
    function syncClearVisibility() {
        if (!clearBtn) return;
        const hasText = (input.value || "").length > 0;
        clearBtn.classList.toggle("hidden", !hasText);
    }
    if (clearBtn) {
        clearBtn.addEventListener("click", () => {
            input.value = "";
            syncClearVisibility();
            rebuildFinderList();
            input.focus();
        });
    }

    input.addEventListener("input", () => {
        syncClearVisibility();
        rebuildFinderList();
    });
    syncClearVisibility();

    // Desktop keyboard navigation. Up/Down move through the result
    // list, Enter triggers the active row (or the first row if
    // nothing's active yet, common shortcut for "search and go"). Esc
    // has two-stage behavior: clears the input first if it has text,
    // closes the overlay otherwise. preventDefault on Up/Down so the
    // text-input caret doesn't jump around. Home/End are left to the
    // input: in an editable combobox they move the caret (ARIA
    // combobox pattern), and jumping the list instead took away the
    // way to reach the start of the query.
    input.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown") {
            e.preventDefault();
            moveFinderActive(+1);
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            moveFinderActive(-1);
        } else if (e.key === "Escape") {
            // Two-stage Esc when the input is focused: first press
            // clears the search text (if any); second press falls
            // through to the document-level handler which closes the
            // overlay. preventDefault overrides Safari's native
            // search-input Esc-clear behavior so we always run our
            // own clear path (keeps clear-button visibility, active
            // index, and result list in sync). stopPropagation
            // prevents the document handler from also closing the
            // overlay on the same keystroke.
            if ((input.value || "").length > 0) {
                e.preventDefault();
                e.stopPropagation();
                input.value = "";
                syncClearVisibility();
                rebuildFinderList();
            }
            // else: empty input, let Esc bubble to the global
            // handler, which closes the search overlay.
        } else if (e.key === "Enter") {
            const rows = getFinderRows();
            if (!rows.length) return;
            e.preventDefault();
            const idx = _finderActiveIndex >= 0 ? _finderActiveIndex : 0;
            const target = rows[idx];
            if (target) target.click();
        }
    });

    rebuildFinderList();
}

// Returns the currently-rendered .finder-row buttons (skipping
// section headers, which aren't selectable). Read from the DOM each
// time so we always reflect the latest rebuild.
function getFinderRows() {
    const list = document.getElementById("finder-list");
    if (!list) return [];
    return Array.from(list.querySelectorAll(".finder-row"));
}

// Mark a given row index as the active keyboard target. Updates the
// is-active class + aria-activedescendant + scrolls into view (block:
// "nearest" so the list doesn't jump if the row is already visible).
// Pass -1 to clear the active state entirely.
function setFinderActive(index) {
    const rows = getFinderRows();
    const input = document.getElementById("finder-input");
    // Clear prior active row regardless of where we land. aria-selected
    // tracks the active row as the ARIA combobox pattern specifies: the
    // option aria-activedescendant points at is the selected one, which
    // is what VoiceOver keys its "selected" announcement off.
    for (const r of rows) {
        r.classList.remove("is-active");
        r.setAttribute("aria-selected", "false");
    }

    if (index < 0 || index >= rows.length) {
        _finderActiveIndex = -1;
        if (input) input.removeAttribute("aria-activedescendant");
        return;
    }
    _finderActiveIndex = index;
    const row = rows[index];
    row.classList.add("is-active");
    row.setAttribute("aria-selected", "true");
    if (input && row.id) input.setAttribute("aria-activedescendant", row.id);
    // scrollIntoView with block: "nearest" only scrolls when the row
    // is actually off-screen, no-op when already visible.
    row.scrollIntoView({ block: "nearest" });
}

// Move the active index by delta (typically +1 or -1). Wraps at the
// ends, pressing Down on the last row goes to the first (and vice
// versa) so the rider can flick through a short list without
// thinking about boundaries.
function moveFinderActive(delta) {
    const rows = getFinderRows();
    if (!rows.length) return;
    let next;
    if (_finderActiveIndex < 0) {
        // No active row yet. Down → first row, Up → last row.
        next = delta > 0 ? 0 : rows.length - 1;
    } else {
        next = (_finderActiveIndex + delta + rows.length) % rows.length;
    }
    setFinderActive(next);
}

// Search text compares with case and diacritics folded on both sides,
// so "desert" typed on a phone keyboard finds "Lac Vieux Désert".
function foldSearchText(s) {
    return String(s || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

// Punctuation is folded too, two ways, because a rider skipping it
// types either nothing ("Dons Ditch", "laketolake") or a space ("lake
// to lake"), and iOS smart punctuation turns a typed apostrophe curly.
// Each side yields a punctuation-dropped and a punctuation-as-space
// form; a match in any pairing counts.
function searchForms(s) {
    const f = foldSearchText(s);
    const tidy = (x) => x.replace(/\s+/g, " ").trim();
    return [tidy(f.replace(/[\p{P}\p{S}]+/gu, "")), tidy(f.replace(/[\p{P}\p{S}]+/gu, " "))];
}

// Folded forms of the typed query, or null for an empty one. A query
// of punctuation alone keeps its plain fold so it can still match.
function searchQuery(raw) {
    const q = (raw || "").trim();
    if (!q) return null;
    const forms = searchForms(q).filter(Boolean);
    return forms.length ? forms : [foldSearchText(q)];
}

// How a name matches the query: 0 the whole name starts with it, 1 a
// word in it does, 2 it is somewhere inside, -1 no match. The finder
// lists lower ranks first so "ke" puts Keweenaw ahead of Berry Picker.
function searchRank(text, q) {
    if (!q) return 0;
    let best = -1;
    for (const tf of searchForms(text)) {
        for (const qf of q) {
            let r = -1;
            if (tf.startsWith(qf)) r = 0;
            else if ((" " + tf).includes(" " + qf)) r = 1;
            else if (tf.includes(qf)) r = 2;
            if (r >= 0 && (best < 0 || r < best)) best = r;
        }
    }
    return best;
}

// Keeps the items that match, best rank first, each rank in the order
// it came (Array.prototype.sort is stable).
function rankedMatches(items, q, rankOf) {
    if (!q) return items;
    return items.map((item) => [item, rankOf(item)])
        .filter(([, r]) => r >= 0)
        .sort((a, b) => a[1] - b[1])
        .map(([item]) => item);
}

// The list only matters while the search sheet is up, but boot and
// every visibility, Color, or units change asked for a rebuild with
// the sheet closed (on NTN at 4x CPU, ~80 ms a season flip, most of it
// the POI scope walk). Closed, the ask only marks the list stale and
// the search sheet's open builds it before the sheet shows. Nothing reads the
// rows while the sheet is hidden: the keyboard handlers sit on the
// sheet's own input and chips, and a share link or saved view restores
// through trailEntry and the indexes, not the rows.
let _finderListStale = false;

function rebuildFinderList() {
    const overlay = document.getElementById("search-overlay");
    if (overlay && overlay.hidden) {
        _finderListStale = true;
        return;
    }
    buildFinderList();
}

// Before the search sheet shows: build the list if an ask arrived while
// it was closed.
function refreshStaleFinderList() {
    if (_finderListStale) buildFinderList();
}

function buildFinderList() {
    _finderListStale = false;
    const list = document.getElementById("finder-list");
    const empty = document.getElementById("finder-empty");
    if (!list) return;

    const input = document.getElementById("finder-input");
    const query = foldSearchText((input && input.value || "").trim());
    const q = searchQuery(input && input.value);
    const showTrails = CONFIG.showTrails !== false;

    list.innerHTML = "";
    // Each rebuild wipes the prior active row (since the rows
    // themselves are gone). Reset state so Enter doesn't try to fire
    // an index that no longer exists.
    _finderActiveIndex = -1;
    if (input) input.removeAttribute("aria-activedescendant");
    // The combobox reports a popup with options in it; a rebuild that
    // lists nothing ("No matches.", or every kind filtered out by
    // config) leaves it collapsed.
    if (input) input.setAttribute("aria-expanded", "false");

    // Active filter chip determines which kinds get included. "all"
    // is the default and includes every kind. Per-kind chip
    // restricts to just that kind.
    const filter = currentSearchFilter || "all";
    // Routes are route-mode relations only: a difficulty-mode relation
    // is how the data is fetched, not something a rider follows.
    const includeRoutes = (filter === "all" || filter === "route")
        && hasRouteLanes();
    const includeTrails = (filter === "all" || filter === "trail") && showTrails;
    const includePois = (filter === "all" || filter === "poi");

    // If everything's filtered out by config, bail.
    if (!includeRoutes && !includeTrails && !includePois) {
        if (empty) empty.classList.add("hidden");
        return;
    }

    // Filter routes/trails to the currently-visible bucket, then by
    // query: the finder mirrors the map, so a route hidden by the
    // season or emergency toggle is not offered (the rider's toggle is
    // the explicit choice; the finder does not work around it).
    const visibleRouteIds = new Set(routeIndex
        .filter((r) => visibleRoutes.has(r.id)).map((r) => r.id));
    const routes = routeIndex.filter((r) => visibleRouteIds.has(r.id) && isRouteMode(r.id));
    const trails = trailIndex.filter((t) =>
        t.routeIds.some((rid) => visibleRouteIds.has(rid)));
    // Every trail row shows its length and, on a map with rating lanes,
    // its ratings; each stamps trailIndex against the visible set
    // (refreshTrailRatings is a no-op with no rating lanes).
    refreshTrailRatings();
    refreshTrailLengths();

    const matchedRoutes = !includeRoutes ? []
        : rankedMatches(routes, q, (r) => searchRank(r.name, q));
    const matchedTrails = !includeTrails ? []
        : rankedMatches(trails, q, (t) => searchRank(t.name, q));
    // POIs follow a hybrid rule: search shows a POI iff it's within
    // the type's proximity threshold of any visible trail. Toggle-
    // hidden POIs STAY searchable (the rider chose to hide the
    // category but might still want to find a specific item by name);
    // selecting one force-mounts the type's markers with a chip note.
    // Proximity-hidden POIs are excluded, the curator's auto-filter
    // says they're not relevant to any visible trail. Cached, the
    // proximity scan is far too expensive to run per keystroke.
    const inScopePois = finderPoisInScope();
    const matchedPois = !includePois ? []
        : (q ? inScopePois.filter((p) => {
            const typeLabel = foldSearchText(poiMetaLabel(p));
            // ref matches too: a named guidepost keeps its ref as the
            // on-map bubble label, so riders search by either. Known
            // cosmetic gap: a ref-matched row still displays only the
            // name, so the match reason is invisible until selection
            // highlights the bubble. If that confuses riders, render
            // named markers as `name (ref)` in the result row.
            return searchRank(p.name, q) >= 0 || typeLabel.includes(query)
                || (p.ref != null && p.ref !== "" && searchRank(p.ref, q) >= 0)
                // An event point also answers to its kind: "aid" lists
                // every aid station, whatever each one is named. Its
                // group is its type label, matched above.
                || (!!p.kind && searchRank(eventKind(p.kind)?.label || "", q) >= 0);
        })
                 : inScopePois);

    const total = matchedRoutes.length + matchedTrails.length + matchedPois.length;
    if (total === 0) {
        if (empty) empty.classList.remove("hidden");
        return;
    }
    if (empty) empty.classList.add("hidden");

    if (matchedRoutes.length > 0) {
        const group = appendFinderSection(list, "Routes");
        for (const r of matchedRoutes) {
            group.appendChild(makeRouteRow(r));
        }
    }

    if (matchedTrails.length > 0) {
        const group = appendFinderSection(list, "Trails");
        for (const t of matchedTrails) {
            group.appendChild(makeTrailRow(t, visibleRouteIds));
        }
    }

    if (matchedPois.length > 0) {
        const group = appendFinderSection(list, "Places");
        // Group same-type, same-name POIs into a single row. Most
        // OSM POIs (toilets, drinking-water fountains, often
        // parking) share a generic name, listing them as N
        // identical rows wastes space AND offers no way for the
        // rider to differentiate. Better: one row that says
        // "Toilets × 5" and highlights all five on the map at once.
        // POIs with unique names (e.g. "South Trailhead", "Visitor
        // Center Toilets") stay as individual rows since they're
        // already distinguishable.
        // groupPoisForFinder collapses by category when the query
        // matches a type's label (so "parking" → one "Parking × N"
        // row), and otherwise falls back to name-grouping.
        const grouped = groupPoisForFinder(matchedPois, query);
        for (const item of grouped) {
            group.appendChild(makePoiRow(item));
        }
    }

    // Assign sequential ids so aria-activedescendant on the input can
    // reference whichever row is currently keyboard-active. Also
    // makes the rows targetable by the keydown handler in setupFinder.
    // tabIndex -1: the input owns keyboard navigation (arrow keys move
    // aria-activedescendant), so the rows stay out of the Tab order.
    // As Tab stops, a 150-row list sat between the filters and the
    // wrap back to the input.
    const rows = list.querySelectorAll(".finder-row");
    // As the route panel: a listed pill widens every row's mark column.
    list.classList.toggle("has-freeride", !!list.querySelector(".finder-row-glyph.is-freeride"));
    rows.forEach((row, i) => {
        row.id = `finder-opt-${i}`;
        row.tabIndex = -1;
    });
    if (input && rows.length) input.setAttribute("aria-expanded", "true");
}

// A listbox holds only options and groups of them, so each section is
// a group labeled by its header, and the header itself is presentation
// (the ARIA grouped-listbox pattern). Returns the group to fill.
function appendFinderSection(list, title) {
    const group = document.createElement("div");
    group.setAttribute("role", "group");
    const h = document.createElement("div");
    h.className = "finder-section-header";
    h.id = `finder-sec-${title.toLowerCase()}`;
    h.setAttribute("role", "presentation");
    h.textContent = title;
    group.setAttribute("aria-labelledby", h.id);
    group.appendChild(h);
    list.appendChild(group);
    return group;
}

// Collapse same-type same-name POIs into group entries. Entries with
// unique (type, name) pass through unchanged; multi-member entries
// become {isGroup: true, type, name, count, members: [...]}.
function groupPoisByName(pois) {
    const buckets = new Map();
    for (const p of pois) {
        // Trail markers also key on the text their map chip shows (ref
        // first): posts that share a name but carry different refs
        // ("Junction" A and B) are different signs on the ground, so
        // they stay separate rows. Only posts identical in both collapse.
        // Event points also key on their kind, and one without a kind on
        // its group, so a row's glyph and type line are true of every
        // member.
        const key = JSON.stringify(p.type === POI.TRAIL_MARKER
            ? [p.type, p.name, trailMarkerIdentity(p)]
            : [p.type, p.name, p.kind || "", p.kind ? "" : p.group || ""]);
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(p);
    }
    const out = [];
    for (const members of buckets.values()) {
        if (members.length === 1) {
            out.push(members[0]);
        } else {
            const first = members[0];
            // Share descriptor. The plain group:<type>:<name> form names
            // the set by name alone, which is exact whenever the chip
            // text IS the name (ref-only or name-only posts, e.g.
            // "14 (× 3)") or there is none. A named post with a
            // different ref needs the ref too, or a share link would
            // reopen every same-named post (see _parsePoiRef).
            const identity = first.type === POI.TRAIL_MARKER && !first.synthesized
                ? trailMarkerIdentity(first) : first.name;
            // An event point's set is named by kind and name, as the
            // key above splits it, and by the group its members share: a
            // group's section lists only its own, so its "Water (× 2)"
            // must not reopen the other group's water stops.
            let uid;
            if (first.type === POI.EVENT) {
                const at = first.group && members.every((m) => m.group === first.group)
                    ? `@${first.group}` : "";
                uid = `kindgroup:${encodeURIComponent(first.kind)}${at}:${first.name}`;
            } else if (identity === first.name) {
                uid = `group:${first.type}:${first.name}`;
            } else {
                uid = `refgroup:${encodeURIComponent(identity)}:${first.name}`;
            }
            out.push({
                isGroup: true,
                uid,
                type: members[0].type,
                name: members[0].name,
                count: members.length,
                members,
            });
        }
    }
    // Re-sort after grouping, numeric-aware to match poiIndex order.
    out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    return out;
}

// Top-level grouping for the finder. Splits POIs into two paths:
//
//   1. Category sections, when the query matches a POI type's
//      category label (e.g. "parking" matches typeLabel "parking",
//      "trail" matches "trailhead" and "trail marker"), the type
//      gets a category-group row at the top ("Parking × N",
//      highlights ALL members at once) followed by the individual
//      name-grouped rows for that type below. The rider can pick
//      "highlight all" or a specific named one without losing
//      either affordance.
//
//      Dedup: if name-grouping for the type collapses to a single
//      entry (e.g. every toilet shares the generic name "Toilets"),
//      that one entry IS the category group, no point showing it
//      twice. The single name-group row stands in for both.
//
//   2. Name-based groups, POIs whose names match the query (but
//      whose type didn't) fall through to groupPoisByName, which
//      keeps unique-named entries as individual rows and collapses
//      duplicates by (type, name) as before.
//
// Empty query → every type gets the category treatment (so the
// blank-search overlay surfaces "Parking (× 5)" + lots, etc.,
// giving zero-keystroke access to category-level highlighting).
function groupPoisForFinder(matchedPois, query) {
    const q = foldSearchText((query || "").trim());

    const queryMatchesType = (p) => {
        // No query means the rider just opened the search overlay
        // surface every type as its own category section so they
        // can highlight an entire type with one tap, no typing.
        if (!q) return true;
        return foldSearchText(poiMetaLabel(p)).includes(q);
    };

    // Partition matched POIs by whether their type's label matches
    // the query. Type-matched POIs get the category-section
    // treatment below; everything else falls through to plain
    // name-based grouping at the end.
    const byCategory = new Map();
    const remaining = [];
    for (const p of matchedPois) {
        if (queryMatchesType(p)) {
            const category = poiCategory(p);
            if (!byCategory.has(category)) byCategory.set(category, []);
            byCategory.get(category).push(p);
        } else {
            remaining.push(p);
        }
    }

    // Sort the type-matched categories by display name so result
    // order is stable across queries (Parking before Trailhead,
    // etc.).
    const sortedCategories = Array.from(byCategory.keys())
        .sort((a, b) => poiCategoryName(a).localeCompare(poiCategoryName(b)));

    const out = [];
    for (const category of sortedCategories) {
        const members = byCategory.get(category);
        // Build the per-(type, name) groups for this type using the
        // existing helper so duplicate names collapse normally.
        const namedGroups = groupPoisByName(members);

        if (namedGroups.length === 1) {
            // Single name-group means every POI of this type
            // shares the same name (typical for generic-named OSM
            // amenities like toilets / drinking water). The lone
            // name-group already represents the whole category;
            // adding a sibling category row above it would be
            // visual duplication. Just push the lone group, its
            // "(× N)" count makes the aggregate nature clear.
            out.push(namedGroups[0]);
        } else {
            // 2+ name-groups for this type. Push a category-level
            // "(× N)" row first, then the individual name-grouped
            // rows below it. The category row's count reads as
            // "all of them" to the rider.
            out.push({
                isGroup: true,
                uid: `category:${category}`,
                type: members[0].type,
                name: poiCategoryName(category),
                count: members.length,
                members,
            });
            // Suppress fully-synthesized name-groups, they
            // represent the "unnamed cluster" which is already
            // covered by the category row above. Without this
            // we'd ship two visually-identical rows ("Toilets ×
            // N" twice) with no way to tell them apart.
            for (const ng of namedGroups) {
                const allSynth = ng.isGroup
                    ? ng.members.every((m) => m.synthesized)
                    : ng.synthesized;
                if (allSynth) continue;
                out.push(ng);
            }
        }
    }

    // Append name-grouped rows for the non-type-matched
    // remainder. groupPoisByName applies its own alphabetical
    // sort, so the two blocks read as category sections first,
    // name-only matches below.
    const remainingGrouped = groupPoisByName(remaining);
    // A name or ref match ranks as the trail rows do.
    const sq = searchQuery(query);
    const poiRank = (item) => {
        const rs = [searchRank(item.name, sq)];
        if (!item.isGroup && item.ref) rs.push(searchRank(item.ref, sq));
        const hits = rs.filter((r) => r >= 0);
        return hits.length ? Math.min(...hits) : 2;
    };
    out.push(...rankedMatches(remainingGrouped, sq, poiRank));

    return out;
}

// Build the stats string ("8.2 mi") for a route. Returns "" when the
// distance is unavailable (show_distance off) so the caller can omit
// the stats span entirely. Distance gets " shown" when the route is
// truncated at the map edge (isTruncatedRoute): the clip cut it
// before its full length, so the number is the map's window, not the
// route's.
function routeStatsText(r) {
    if (!CONFIG.showDistance) return "";
    if (typeof r.distanceM !== "number") return "";
    const text = formatDistance(r.distanceM);
    return isTruncatedRoute(r.id) ? `${text} shown` : text;
}

// Shared route-swatch builder for the key rows (rebuildRoutePanel),
// the finder rows (makeRouteRow), the highlight chip
// (showHighlightChip), and the trail popup's "Part of Route(s)" rows
// (map click handler), so no surface can disagree about how a
// route's line is drawn. Plain routes get the flat color bar; dashed
// routes get a mini inline SVG ribbon with a two-color underlay
// beneath a dashed top line. `className` is the caller's own swatch
// class (.route-panel-swatch, .finder-row-swatch, .highlight-chip-swatch
// is-line, or .popup-route-swatch), which the .is-dashed CSS variant
// widens for the SVG.
//
// The ribbon is a window onto the line as the lane plugin draws it at
// z14, where a lane is 4 px wide, the swatch's own stroke: dash and
// gap in lane widths, a round cap reaching half a width into each gap,
// a square cap the same reach with flat ends, and a dot one width
// across, all as the plugin does. Which slice of the line shows is the only choice made
// here: the pattern is centered on a dash or on a gap, whichever
// shows at least two marks with the least cut off at the edges. The
// one departure from true scale is a pattern too long to show a dash,
// a gap and a dash (see below); squeezing every pattern into evenly
// spaced marks would make the key disagree with the map.
//
// The SVG shares the solid bar's exact 18×4 footprint, so list rows
// keep their labels left-justified whether a route is dashed or not.
//
// A striped lane (`stripes`, a race-day-only route's) shows two repeats of
// its diagonals, leaning as they do on the map. The map's own repeat is longer than the swatch, where it
// would be one bar of each color.
function routeSwatchEl(r, className) {
    if (!isDashed(r) && !r.stripes) {
        const swatch = document.createElement("span");
        swatch.className = className;
        // backgroundColor for the reason given in showHighlightChip.
        swatch.style.backgroundColor = r.color;
        swatch.setAttribute("aria-hidden", "true");
        return swatch;
    }

    const NS = "http://www.w3.org/2000/svg";
    const W = 18, H = 4, y = H / 2, sw = 4;
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("class", className + " is-dashed");
    svg.setAttribute("width", String(W));
    svg.setAttribute("height", String(H));
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("overflow", "hidden");
    svg.setAttribute("aria-hidden", "true");

    const line = (stroke, dashArray, cap, x1, x2) => {
        const el = document.createElementNS(NS, "line");
        el.setAttribute("x1", String(x1 !== undefined ? x1 : 0));
        el.setAttribute("y1", String(y));
        el.setAttribute("x2", String(x2 !== undefined ? x2 : W));
        el.setAttribute("y2", String(y));
        el.setAttribute("stroke", stroke);
        el.setAttribute("stroke-width", String(sw));
        if (cap) el.setAttribute("stroke-linecap", cap);
        if (dashArray) el.setAttribute("stroke-dasharray", dashArray);
        return el;
    };

    if (r.stripes) {
        svg.classList.add("is-striped");
        svg.appendChild(line(r.stripes[0], null));
        const repeat = W / 2, lean = H;
        for (let x = -repeat; x < W; x += repeat) {
            const el = document.createElementNS(NS, "polygon");
            el.setAttribute("points",
                `${x},0 ${x + repeat / 2},0 ${x + repeat / 2 + lean},${H} ${x + lean},${H}`);
            el.setAttribute("fill", r.stripes[1]);
            svg.appendChild(el);
        }
        return svg;
    }

    const dashColors = getDashColors(r);
    // Two-color dash: solid second color underlay, dashed first on top
    // (r.color already resolves to dashColors[0] via effectiveRouteColor).
    if (dashColors && dashColors.length >= 2) {
        svg.appendChild(line(dashColors[1], null));
    }

    // Only the first dash/gap pair, as the lane plugin takes it.
    const pattern = getDashPattern(r);
    const cap = pattern[0] === 0 ? "round" : getDashCap(r);
    const reach = cap === "butt" ? 0 : sw / 2;
    let D = pattern[0] * sw, G = pattern[1] * sw;
    // A dash, a gap and a dash, as drawn (caps included), must fit, or
    // the window shows two stubs around a full-size gap: [4, 2] came
    // out as two squares, nothing like the long dashes on the map.
    // Such a pattern is shortened lengthwise to fit exactly, keeping
    // its dash-to-gap proportion, which is what tells patterns apart
    // at this size. Whole even pixels for the gap keep the ends crisp;
    // 2 px is the least that still reads as a gap. Dots keep their
    // true spacing: a dot cannot shorten.
    const drawnD = D + 2 * reach, drawnG = G - 2 * reach;
    if (D > 0 && drawnG > 0 && 2 * drawnD + drawnG > W) {
        const fit = W / (2 * drawnD + drawnG);
        const g = Math.max(2, 2 * Math.round(drawnG * fit / 2));
        D = Math.max(0, (W - g) / 2 - 2 * reach);
        G = g + 2 * reach;
    }
    const P = D + G;
    // Score a phase by where the marks land: `start` is the offset of
    // some dash's core. Counts marks that show and how much of them
    // the swatch edges cut off.
    const score = (start) => {
        const first = start - Math.ceil((start + reach + P) / P) * P;
        let marks = 0, cut = 0;
        for (let x = first; x - reach < W; x += P) {
            const a = x - reach, b = x + D + reach;
            if (b <= 0) continue;
            marks++;
            cut += Math.max(0, -a) + Math.max(0, b - W);
        }
        return { start, marks, cut };
    };
    const onDash = score(W / 2 - D / 2);
    const onGap = score(W / 2 + G / 2);
    const enough = [onDash, onGap].filter((c) => c.marks >= 2);
    const pick = (enough.length ? enough : [onDash, onGap])
        .sort((a, b) => a.cut - b.cut || (a === onGap ? -1 : 1))[0];
    // Run the line in from beyond the left edge so a cut-off mark is
    // cut by the viewBox, not ended by a cap.
    const x1 = pick.start - Math.ceil((pick.start + sw) / P) * P;
    svg.appendChild(line(r.color, `${D} ${G}`, cap, x1, W + sw));
    return svg;
}

function makeRouteRow(r) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "finder-row finder-row-route";
    row.setAttribute("role", "option");
    row.dataset.routeId = r.id;

    const swatch = routeSwatchEl(r, "finder-row-swatch");

    const name = document.createElement("span");
    name.className = "finder-row-name";
    name.textContent = r.name;

    row.appendChild(swatch);
    row.appendChild(name);
    appendStats(row, "finder-row-stats", routeStatsText(r));

    row.addEventListener("click", () => {
        highlightRoute(r.id);
        if (_closeSearchOverlay) _closeSearchOverlay();
    });

    return row;
}

function makeTrailRow(t, visibleRouteIds) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "finder-row finder-row-trail";
    row.setAttribute("role", "option");
    row.dataset.trailName = t.name;

    // Parent route names (only those currently visible, and only
    // route-mode relations: a difficulty-mode relation is not something
    // a rider follows, and on NTN it would name the network on every
    // row).
    const parents = t.routeIds
        .filter((rid) => visibleRouteIds.has(rid) && isRouteMode(rid))
        .map((rid) => CONFIG.routes[rid].name)
        .filter(Boolean);

    // A trail with rating lanes leads with its ratings. One that only
    // route-mode relations draw reads as on a routes map, rather than
    // wearing the Unrated mark, which means a difficulty-mode way with
    // no rating.
    if (hasRatingLanes() && ((t.ratings || []).length || !parents.length)) {
        appendDifficultyTrailRowContent(row, t, parents);
    } else {
        const mark = document.createElement("span");
        mark.className = "finder-row-trail-mark";
        mark.setAttribute("aria-hidden", "true");
        row.appendChild(mark);

        const name = document.createElement("span");
        name.className = "finder-row-name";
        name.textContent = t.name;
        row.appendChild(name);

        if (parents.length > 0) {
            const meta = document.createElement("span");
            meta.className = "finder-row-meta";
            meta.textContent = routeParentsText(parents);
            row.appendChild(meta);
        }

        // Visible length, same element and number as a difficulty
        // map's trail row (appendDifficultyTrailRowContent):
        // rebuildFinderList calls refreshTrailLengths() before building
        // rows, so t.lengthM is already current.
        appendStats(row, "finder-row-stats", trailStatsText(t));
    }

    row.addEventListener("click", () => {
        showTrail(t.name);
        if (_closeSearchOverlay) _closeSearchOverlay();
    });

    return row;
}

// A finder trail row's route names, cut to two plus an "+N more" tail
// for readability.
function routeParentsText(parents) {
    return parents.length <= 2 ? parents.join(", ")
        : `${parents[0]}, ${parents[1]} +${parents.length - 2} more`;
}

// A trail row on a map with rating lanes: the mark is the trail's main
// rating, as a rider sees it on the map and in the key (a rating's
// symbol, or the unrated line), and the meta names every rating the
// trail carries, since a mixed trail shows only its main one in the
// mark, then its visible route-mode parents (`parents`), as a routes
// map lists them. Reads the entry's refreshTrailRatings stamp.
function appendDifficultyTrailRowContent(row, t, parents) {
    const mark = ratingMarkEl(t.rating || "", "finder-row-glyph", "finder-row-swatch");
    row.appendChild(mark);

    const name = document.createElement("span");
    name.className = "finder-row-name";
    name.textContent = t.name;
    row.appendChild(name);

    // The levels the trail carries, as a run of glyphs easiest first,
    // only when there is more than one: the row's leading mark is the
    // dominant level, so a single-level trail would just repeat it,
    // and on a multi-level one the run is the complete ordered set with
    // the dominant visible inside it (Steve, 2026-Nov-02; the names it
    // replaced wrapped on long trails, and the glyph is what the plates
    // and the legend taught). A freeride stretch folds into its plain
    // rating. The technical levels only: exposure belongs to spots, and
    // the callouts say where. The run
    // carries the names as its accessible label, so a screen reader
    // hears "Intermediate, Advanced" as it heard the text. It is its own
    // row item, not part of the meta span: the meta shrinks and clips
    // for its ellipsis, which cut the last glyph off beside a long name
    // (Steve's phone, 2026-Nov-02); the run never shrinks, so the name
    // gives way first, as it does for the length.
    const keys = sortColorKeys([...new Set((t.ratings || [])
        .map((k) => isFreerideKey(k) ? k.slice(0, -FREERIDE_KEY_SUFFIX.length) : k))])
        .filter((k) => isRatedKey(k));
    // Without a run, the mark is the row's only rating, so it speaks.
    if (keys.length <= 1 && mark.tagName === "IMG") mark.alt = keyName(t.rating);
    if (keys.length > 1) {
        const run = document.createElement("span");
        run.className = "finder-row-levels";
        run.setAttribute("role", "img");
        run.setAttribute("aria-label", keys.map(keyName).join(", "));
        for (const key of keys) {
            const img = document.createElement("img");
            img.className = "finder-row-level-glyph";
            img.src = difficultyIconDataUrl(key);
            img.alt = "";
            run.appendChild(img);
        }
        row.appendChild(run);
    }
    if (parents.length) {
        const meta = document.createElement("span");
        meta.className = "finder-row-meta";
        meta.textContent = routeParentsText(parents);
        row.appendChild(meta);
    }

    appendStats(row, "finder-row-stats", trailStatsText(t));
}

// A color key's mark in a list row: a rating's glyph
// (difficultyIconDataUrl, the canvas the map symbols use) in
// `glyphClass`, or for unrated, which has no glyph, the unrated line
// swatch (keyLook) in `swatchClass`.
function ratingMarkEl(rating, glyphClass, swatchClass) {
    if (!isRatedKey(rating)) return routeSwatchEl(keyLook(rating), swatchClass);
    const glyph = document.createElement("img");
    glyph.className = glyphClass;
    if (isFreerideKey(rating)) glyph.classList.add("is-freeride");
    glyph.src = difficultyIconDataUrl(rating);
    // Decorative by default: a key row's name beside it carries the
    // meaning. A finder row with no other rating sets its own alt.
    glyph.alt = "";
    return glyph;
}

// Build a finder row for a POI. Visual recipe matches the on-map
// marker's swatch so the rider's mental model is consistent: "the
// blue P I see in the search results is the blue P I'll see on the
// map." Reuses the existing .layer-swatch + per-type swatch class
// so swatch styling stays in one place. The meta line below the
// name names the POI type ("parking", "toilets", etc.) so the
// rider can disambiguate similarly-named items.
function makePoiRow(p) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "finder-row finder-row-poi";
    if (p.isGroup) row.classList.add("finder-row-poi-group");
    row.setAttribute("role", "option");
    row.dataset.poiUid = p.uid;

    // Swatch, same .layer-swatch + per-type class as the Options
    // toggle row uses, so styling/color matches the on-map marker.
    const swatch = document.createElement("span");
    swatch.className = "layer-swatch finder-row-poi-swatch";
    swatch.setAttribute("aria-hidden", "true");
    const members = p.isGroup ? p.members : [p];
    const groupSwatch = eventGroupSwatch(p.uid);
    if (groupSwatch) poiSwatchContent(swatch, p.type, undefined, groupSwatch);
    else poiSwatchContent(swatch, p.type,
        trailMarkerSwatchLabel(p) ?? sharedPostLabel(members),
        sharedEventKind(members), sharedEventColor(members));
    row.appendChild(swatch);

    const name = document.createElement("span");
    name.className = "finder-row-name";
    name.textContent = p.name;
    row.appendChild(name);

    // Meta line: type label, plus a count badge for groups so the
    // rider sees "toilets (× 5)" instead of just "toilets", makes
    // it obvious the row represents multiple POIs; the "(× N)" count
    // IS the aggregate signal.
    const meta = document.createElement("span");
    meta.className = "finder-row-meta";
    const typeLabel = poiRowTypeLabel(p, members);
    meta.textContent = p.isGroup
        ? `${typeLabel} (× ${p.count})`
        : typeLabel;
    row.appendChild(meta);

    row.addEventListener("click", () => {
        if (_closeSearchOverlay) _closeSearchOverlay();
        // Defer the highlight so the overlay close transition starts
        // before the map starts panning, feels less jumpy.
        setTimeout(() => {
            if (p.isGroup) highlightPoiGroup(p);
            else highlightPoi(p);
        }, 60);
    });

    return row;
}

// Apply per-type styling + glyph to a layer-swatch element used in a
// finder POI row. Each POI type has a designated swatch class
// (already styled in style.css with the right background color and
// content), we just slap on the type class and inject the glyph
// (text or SVG) that the on-map marker uses. `markerLabel` (trail
// markers only) replaces the generic "#" with one marker's own text
// (see trailMarkerSwatchLabel); omit it for the legend-style "#". For
// posts it is the name their label shows (sharedPostLabel).
// `eventKind` (event points only) picks the glyph; without it, the flag.
// `eventColor` is the entry whose own color the swatch wears, if any.
function poiSwatchContent(el, type, markerLabel, eventKind, eventColor) {
    switch (type) {
        case "parking":
            el.classList.add("parking-swatch");
            el.textContent = POI_GLYPHS[POI.PARKING].text;
            break;
        case "trailhead":
            el.classList.add("trailhead-swatch");
            el.textContent = POI_GLYPHS[POI.TRAILHEAD].text;
            break;
        case "hub":
            el.classList.add("hub-swatch");
            // Same inline SVG as the on-map hub marker so the finder
            // swatch reads as a miniature of what the rider sees on
            // the map. See HUB_SVG above for the polygon geometry +
            // border treatment.
            el.innerHTML = HUB_SVG;
            break;
        case "trail_marker": {
            el.classList.add("marker-swatch");
            // A labeled swatch takes the map chip's own geometry
            // (.marker-swatch.is-labeled in style.css), so "23" or an
            // unlabeled post's blank chip looks like the marker itself.
            const labeled = markerLabel !== undefined;
            if (labeled) el.classList.add("is-labeled");
            // An unlabeled post's own row or chip: small, as on the map.
            if (markerLabel === "") el.classList.add("is-unlabeled");
            const text = labeled ? markerLabel : "#";
            // marker_shape: diamond renders as an inline SVG, same as
            // the hub above; the other shapes are CSS-only on the
            // text swatch.
            if (CONFIG.markerShape === "diamond") {
                el.classList.add("marker-swatch-diamond");
                el.innerHTML = trailMarkerDiamondSvg(text);
            } else {
                el.textContent = text;
            }
            break;
        }
        case "feature":
            el.classList.add("feature-swatch");
            // .feature-swatch::before draws the inner dot; nothing
            // to inject as text.
            break;
        case "toilet":
            el.classList.add("toilet-swatch");
            el.innerHTML = poiGlyphSvg(POI.TOILET, 'width="14" height="14" fill="currentColor"');
            break;
        case "drinking_water":
            el.classList.add("drinking-water-swatch");
            el.innerHTML = poiGlyphSvg(POI.DRINKING_WATER, 'width="14" height="14" fill="currentColor"');
            break;
        case "bicycle_repair_station":
            el.classList.add("bicycle-repair-station-swatch");
            el.innerHTML = poiGlyphSvg(POI.BICYCLE_REPAIR_STATION, 'width="14" height="14" fill="currentColor"');
            break;
        case "event":
            // Same glyph as the on-map event-POI marker, so the
            // rider's mental model is consistent: "the red flag I
            // tap in the search results is the red flag I see on the
            // map." A post is its name in a label there, so the
            // swatch is that label. Posts of several names (a group's
            // Options row, a category row) have no one name, so theirs is
            // the label with a pin in it, as "#" stands for every trail
            // marker.
            el.classList.add("event-swatch");
            applyEventPointColor(el, eventColor);
            if (eventKind === "post") {
                el.classList.add("event-post-swatch");
                if (markerLabel !== undefined) {
                    el.classList.add("is-labeled");
                    el.textContent = markerLabel;
                    break;
                }
            }
            el.innerHTML = eventKindGlyphSvg(eventKind, 'width="14" height="14" fill="currentColor"');
            break;
    }
}

// ============================================================
// Trail interactions (hover, click)
// ============================================================
function setupInteractions() {
    // MapLibre listens for the wheel on the canvas container alone, and
    // a popup is that container's sibling, so a wheel over an open
    // popup zoomed nothing: the rider had to move off the card first.
    // Re-dispatch a copy on the canvas container (clientX/Y carry over,
    // so the zoom still centers on the pointer). The copy's target is
    // the canvas container, not a popup, so it cannot loop.
    map.getContainer().addEventListener("wheel", (e) => {
        if (!(e.target instanceof Element) || !e.target.closest(".maplibregl-popup")) return;
        e.preventDefault();
        map.getCanvasContainer().dispatchEvent(new WheelEvent("wheel", e));
    }, { passive: false });

    // Every POI marker type belongs in this guard: a tap on a marker
    // chip that sits on a trail line must not bubble into the map-wide
    // click handler below and open the trail popup underneath the
    // marker the rider just tapped. Iterating the registry keeps a
    // new marker type from being forgotten here.
    let poiMarkerTapped = false;
    for (const marker of Object.values(POI_MARKER_ARRAYS).flat()) {
        marker.getElement().addEventListener("click", () => {
            poiMarkerTapped = true;
            requestAnimationFrame(() => { poiMarkerTapped = false; });
        });
    }

    // Trail taps go to ONE map-wide handler that asks the lane layer
    // (queryLane) which lane is under the tap, with a buffer against
    // fat-finger taps: a lane is 4 to 7 px wide, and iOS is stricter
    // than Android about sub-pixel tap accuracy, so without a buffer a
    // tap has to land on the line's own pixels, which feels broken. The
    // layer answers with the tapped route, every route on that edge and
    // the way's facts, so a corridor of N lanes is one popup. The
    // desktop cursor asks the same question on mousemove.
    //
    // Buffer sizes are platform-tiered. Field-tested findings:
    //   - iOS: 12 px feels right. Below ~10 px, taps near the line
    //     don't register reliably (Safari's tap recognizer is strict
    //     about sub-pixel accuracy; finger drift cancels the tap).
    //   - Android: 6 px feels right. Android's WebView already
    //     applies ~6-8 px touch slop at the gesture-recognizer level,
    //     so we only need a small extra cushion. iOS-sized buffer
    //     here makes popups open "near" lines, feels broad.
    //   - Desktop mouse: 4 px. Mouse pointers are precise; the small
    //     buffer just forgives the occasional off-by-a-pixel click
    //     without making popups feel imprecise.
    //
    // Detection: hover/pointer media queries split mouse from touch;
    // isIOSDevice() distinguishes iOS from Android within touch.
    // Computed once at boot.
    const TRAIL_TAP_BUFFER_PX = (function () {
        try {
            const isTouch = window.matchMedia(
                "(hover: none) and (pointer: coarse)").matches;
            if (!isTouch) return 4;  // desktop mouse / trackpad
            return isIOSDevice() ? 12 : 6;
        } catch (_) {
            // matchMedia missing or threw - fall back to a middle
            // ground that won't feel broken on any platform.
            return 6;
        }
    })();
    // Desktop cursor: there are no line layers to hover, so the cursor
    // asks the layer where the lanes are. queryLane walks the built
    // layout (the culled area), cheap enough per mousemove.
    // The same question the click handler asks, so the pointer shows
    // exactly where a click opens a card: a lane, or an event zone or
    // line with something to say. Everywhere else, and while a button
    // is held (a press may become a drag), the inline cursor is cleared
    // so MapLibre's own grab and grabbing hands show through. The
    // release is heard on the window because a drag can end off the map.
    const clickableAt = (point) => {
        if (!laneLayer) return false;
        if (laneLayer.queryLane(point, 4)) return true;
        return !!(CONFIG.hasEventShapes && eventShapeAt(point, 4));
    };
    let mouseHeld = false;
    map.on("mousedown", () => {
        mouseHeld = true;
        map.getCanvas().style.cursor = "";
    });
    window.addEventListener("mouseup", () => { mouseHeld = false; });
    map.on("mousemove", (e) => {
        map.getCanvas().style.cursor = !mouseHeld && clickableAt(e.point) ? "pointer" : "";
    });

    // A press that lands while the rider's own gesture still moves the
    // map (drag inertia, pinch, wheel glide) is there to stop the glide,
    // the way native map apps read it, so its click opens no popup. Only
    // user motion counts: MapLibre puts originalEvent on those moves,
    // while a Locate follow ease or a finder fit carries none and the
    // map stays tappable under it. Read in the capture phase, before
    // MapLibre's own touchstart/mousedown stops the camera; pointerdown
    // because a touch's compatibility mousedown arrives after the map
    // has stopped and would clear the mark before the click reads it.
    let userMotion = false;
    let pressStoppedGlide = false;
    map.on("movestart", (e) => { userMotion = !!e.originalEvent; });
    // A gesture that begins while a code ease is already moving the map
    // (a Locate follow, a finder fit) fires no new movestart, so the
    // gesture's own start events claim the motion for the rider.
    for (const ev of ["dragstart", "zoomstart", "rotatestart", "pitchstart"]) {
        map.on(ev, (e) => { if (e.originalEvent) userMotion = true; });
    }
    map.getContainer().addEventListener("pointerdown", () => {
        pressStoppedGlide = userMotion && map.isMoving();
    }, { capture: true });

    // A double tap or double click aimed at a trail is a zoom, but its
    // first click already opened that trail's popup and lift (on
    // desktop the second click opens it again), and MapLibre's zoom
    // left both behind. When the double-tap or dblclick zoom starts
    // within MapLibre's double-tap window of the click that opened
    // the popup, that click was the first half of the zoom, so the
    // popup closes. MapLibre fires the zoom with the touchend or
    // dblclick as originalEvent; pinch and wheel zooms carry other
    // event types and leave the popup alone. On touch no second click
    // fires at all, so this cannot live in the click handler.
    const DOUBLE_TAP_MS = 500;  // MapLibre's tap recognizer interval
    let popupClickAt = -Infinity;
    map.on("zoomstart", (e) => {
        const type = e.originalEvent && e.originalEvent.type;
        if (type !== "touchend" && type !== "dblclick") return;
        if (performance.now() - popupClickAt > DOUBLE_TAP_MS) return;
        popupClickAt = -Infinity;
        closeTrailPopup();
    });

    // Single map-wide click handler, buffered by TRAIL_TAP_BUFFER_PX
    // (iOS 12 / Android 6 / desktop 4, see above).
    map.on("click", (e) => {
        if (poiMarkerTapped) return;
        if (pressStoppedGlide) return;
        // The layer knows where the lanes really are, so it decides
        // whether the tap hit one, which route it was, and reports the
        // way under it: every route on that edge, the way facts the
        // graph keeps uniform along an edge, and the nearest point on
        // the lane, which anchors the popup ON the lane. The popup
        // leads with the tapped lane.
        if (!laneLayer) return;
        const laneHit = laneLayer.queryLane(e.point, TRAIL_TAP_BUFFER_PX);
        if (!laneHit) {
            const shape = CONFIG.hasEventShapes && eventShapeAt(e.point, TRAIL_TAP_BUFFER_PX);
            if (!shape) return;
            openEventShapePopup(shape, e.lngLat);
            popupClickAt = performance.now();
            return;
        }
        openTrailPopup(laneHit, laneHit.lngLat || [e.lngLat.lng, e.lngLat.lat]);
        popupClickAt = performance.now();
    });
}

// Trail popup rows carry their presentation INLINE (flex centering,
// sizes, gaps) rather than in style.css: the markup is generated here,
// so shipping its look in the same file means a popup can never render
// half-styled when the service worker serves a stale stylesheet
// alongside a fresh app.js. Sizing attrs + flex:none also pin the icons
// to text scale (the canvases' natural size is 4x for crispness, not
// for display).
const POPUP_ROW_STYLE = "display:flex;align-items:center;gap:6px;font-size:12px;margin-top:2px;";
const POPUP_ROUTE_ROW_STYLE = "display:flex;align-items:center;gap:6px;";
const POPUP_ONEWAY_ROW_STYLE = "display:flex;align-items:center;gap:5px;font-size:12px;margin-top:2px;";

// The named stretch a tap measures and lifts (trailSection), or null: a
// finder pick or /t/ link (scope "trail") answers for the whole name,
// and an unnamed way or a hit with no edge has no section to walk.
function trailPopupSection(laneHit, scope) {
    const trailName = (laneHit.properties || {}).trail_name || "";
    return trailName && scope === "section" && Number.isInteger(laneHit.edge)
        ? trailSection(laneHit.edge) : null;
}

// Builds the popup body for one lane hit: title, Length row, difficulty
// row, one-way row, and route memberships. Split out of openTrailPopup
// so a units change (setDistanceUnits) can re-render just this markup
// into an already-open popup via _trailPopup.setHTML, without moving
// the popup or re-laying out the tap lift (see the comment there).
// `section` is trailPopupSection's: the named stretch under a tap, or
// null to measure the whole name.
function trailPopupHtml(laneHit, section) {
    const laneProps = laneHit.properties || {};
    const routeIds = [laneHit.route,
        ...(laneHit.routes || []).filter((id) => id !== laneHit.route)];
    const trailName = laneProps.trail_name || "";
    const key = wayKey(laneProps);

    // List only memberships the rider can currently see, using the
    // same season/emergency-aware visibleRoutes set the panel,
    // finder, and labels key off. The lane hit carries every
    // relation the way belongs to, so without this a summer popup
    // advertised winter-only routes (and vice versa). The popup
    // still opens when every membership is filtered out - the
    // trail itself is visible, so its name/difficulty/one-way
    // rows remain useful; only the "Part of" section drops.
    //
    // Only route-mode relations are listed. A difficulty-mode relation
    // is the unit of fetching, not something a rider follows, and its
    // row only repeated the title (Copper Harbor) or named the one
    // network relation on every tap (NTN). On a map with rating lanes
    // the hit's routes are its edge's color keys, so a rating key
    // drops out here too.
    const matchedRoutes = routeIds
        .filter((id) => visibleRoutes.has(id) && isRouteMode(id))
        .map((id) => CONFIG.routes[id])
        .filter(Boolean);
    const routeItems = matchedRoutes
        .map((rel) => {
            // Same line swatch as the Routes key / finder rows.
            // Safe to inline via outerHTML: the element is
            // self-generated by routeSwatchEl (color comes from
            // the validated palette path), only the OSM route
            // name is untrusted and it stays escaped. Flex layout
            // rides inline like the difficulty/one-way rows below.
            const swatchHtml =
                routeSwatchEl(routeSwatchModel(rel), "popup-route-swatch").outerHTML;
            return `<div class="popup-routes" style="${POPUP_ROUTE_ROW_STYLE}">${swatchHtml}<span>${escapeHtml(rel.name)}</span></div>`;
        })
        .join("");

    const iconUrl = difficultyIconDataUrl(key);
    const ratingName = iconUrl ? keyName(key) : "";
    const iconW = difficultyGlyphWidth(key, 16);
    // The edges the glow covers: the tapped section, or every edge of
    // the name for a finder pick or /t/ link (whose lift marks every
    // stretch of the name, connected or not). A fact the glow does
    // not hold uniform (sectionFactReaders) is read across them, so a
    // row says "Varies" rather than the tapped way's value for a
    // stretch where it changes: bike-only access and one-way. The
    // rating is uniform over a section by construction and reads the
    // same way. An empty set (a name the graph no longer carries)
    // falls back to the tapped way.
    let glowEdges = section ? [...section.edges]
        : (laneGraph && trailName
            ? laneGraph.edges.filter((e) => (e.properties || {}).trail_name === trailName).map((e) => e.id)
            : null);
    if (glowEdges && !glowEdges.length) glowEdges = null;
    const glowValue = (prop, read) => glowEdges
        ? sectionValue(glowEdges, prop, read) : read(laneProps[prop]);
    // An ITRS map labels its rating row, as it does the Access row
    // beside it; "" for unrated, undefined where the glow mixes levels.
    const itrsLevel = SCHEME.freeride ? null
        : glowValue(TECH_ASPECT.prop, (v) => aspectLevel(TECH_ASPECT, v));
    const bikeOnly = glowValue("bike_only", (v) => v === true);
    let html = "";
    if (trailName) {
        // trailName comes from OSM `name=` tag - UNTRUSTED.
        // Escape to neutralize any vandalism (script tags,
        // event handlers) in OSM data. Data URLs are
        // self-generated, not OSM strings.
        html += `<div class="popup-title">${escapeHtml(trailName)}</div>`;
    } else {
        // A fixed string, not OSM data, so nothing to escape. Every
        // tap on a lane answers with a popup, so an unnamed way
        // still gets a title rather than rows with no subject. Just
        // "Unnamed": the trail GeoJSON carries no highway tag, so
        // the map cannot tell a path from a track or a road, and
        // "trail" claimed more than it knew. Normal weight and
        // muted so it reads as a placeholder, not as a way whose
        // name is literally "Unnamed". Inline for the same
        // stale-stylesheet reason as POPUP_ROW_STYLE.
        html += `<div class="popup-title" style="font-weight:400;opacity:0.7;">Unnamed</div>`;
    }
    if (section && CONFIG.showDistance) {
        // A tap measures the section under it, the stretch its lift
        // marks (showTapLift), deduped by way like the finder row. The
        // label stays "Length:" whatever the name's other stretches:
        // the lift on the map is what the number covers, and a label
        // that flipped with the count would change with the season
        // toggle for reasons the rider cannot see. The " shown"
        // qualifier says a number on the row is an on-map length: this
        // section cut at the map's edge (isTruncatedSection), or, when
        // the whole trail is on the row too, the name leaving the map.
        const distanceText = formatDistance(section.lengthM);
        // When the lit section is only part of the name, the row reads
        // as a part of a whole, "0.4 of 2.1 mi": a section ends where
        // the lane-coloring rating changes (sectionFactReaders), so a
        // tap on Early Riser measures one stretch, and "how long is
        // Early Riser" is the commoner question at a tap. The whole is the finder row's
        // number (trailEntry, every stretch of the name, deduped by
        // way), so the two agree. The label stays "Length:" and the
        // first number is always what glows, as it is on a finder pick;
        // the idiom says which is the part without a second label
        // (Steve, 2026-Nov-01, over a "Highlighted:" + "Whole trail:"
        // pair). The whole is left out when the two measure the same
        // stretch; the section is measured along the graph's
        // centerlines and the trail along its features, so "the same"
        // allows a few meters of rounding between them and also asks
        // that the two texts differ. Both numbers are on-map lengths,
        // so one " shown" covers a trail cut at the map's edge.
        const whole = trailEntry(trailName);
        const wholeText = whole && whole.lengthM - section.lengthM > Math.max(5, whole.lengthM * 0.01)
            ? formatDistance(whole.lengthM) : "";
        const showWhole = !!wholeText && wholeText !== distanceText;
        const truncated = isTruncatedSection(section) || (showWhole && isTruncatedTrail(trailName));
        const lengthLabel = truncated ? "Length shown:" : "Length:";
        const lengthText = showWhole ? partOfWhole(distanceText, wholeText) : distanceText;
        html += `<div class="popup-distance" style="${POPUP_ROW_STYLE}"><span>${lengthLabel}</span><span>${escapeHtml(lengthText)}</span></div>`;
    } else if (trailName && CONFIG.showDistance) {
        // A finder pick or a /t/ link (scope "trail"), or a hit with
        // no edge to walk from: the trail's whole visible length,
        // deduped by way, the same number the finder row shows and
        // the name the lift marks. Same row whatever the map's color
        // modes (trailEntry stamps it the same way).
        // trailStatsText already gates on CONFIG.showDistance; the
        // check here is just to skip the entry lookup when it would
        // be "". bare: true so the qualifier lives in the label
        // instead of the number (isTruncatedTrail is the same
        // gate trailStatsText uses internally, so the label and
        // the number can't disagree about a truncated trail).
        const distanceText = trailStatsText(trailEntry(trailName), { bare: true });
        if (distanceText) {
            const lengthLabel = isTruncatedTrail(trailName) ? "Length shown:" : "Length:";
            html += `<div class="popup-distance" style="${POPUP_ROW_STYLE}"><span>${lengthLabel}</span><span>${escapeHtml(distanceText)}</span></div>`;
        }
    }
    if (!trailName && CONFIG.showDistance) {
        // An unnamed way has no trail to total, so the row measures
        // the graph edge under the tap, the stretch its lift marks
        // (showTapLift below), from junction to junction. It is
        // never "Length shown:": the segment is the whole answer to
        // the tap, and an edge the map cut simply ends at the map's
        // edge. A clip endpoint does land on a graph node (see
        // isTruncatedSection), but a clip endpoint only carries the
        // name of the way it cuts, and an unnamed way has none.
        const distanceText = formatDistance(edgeLengthMeters(laneHit.edge));
        html += `<div class="popup-distance" style="${POPUP_ROW_STYLE}"><span>Length:</span><span>${escapeHtml(distanceText)}</span></div>`;
    }
    if (itrsLevel !== null) {
        if (itrsLevel === undefined) {
            html += `<div class="popup-difficulty" style="${POPUP_ROW_STYLE}"><span>Difficulty:</span><span>Varies</span></div>`;
        } else if (itrsLevel) {
            html += `<div class="popup-difficulty" style="${POPUP_ROW_STYLE}"><span>Difficulty:</span><img class="popup-difficulty-icon" width="16" height="16" style="flex:none;" src="${difficultyIconDataUrl(itrsLevel)}" alt=""><span>${escapeHtml(keyName(itrsLevel))}</span></div>`;
        }
        // Its own row, marked with the plate the map draws behind the
        // way's symbol, so the rider can tie the yellow to its meaning.
        if (bikeOnly === true) {
            html += `<div class="popup-difficulty" style="${POPUP_ROW_STYLE}"><span>Access:</span><img class="popup-difficulty-icon" width="16" height="16" style="flex:none;" src="${bikeOnlySwatchDataUrl()}" alt=""><span>Bike only</span></div>`;
        } else if (bikeOnly === undefined) {
            html += `<div class="popup-difficulty" style="${POPUP_ROW_STYLE}"><span>Access:</span><span>Varies</span></div>`;
        }
    } else if (iconUrl) {
        // Symbol + rating name on their own row, same quiet
        // typography as the one-way row below (with or without
        // a trail name above).
        html += `<div class="popup-difficulty" style="${POPUP_ROW_STYLE}"><img class="popup-difficulty-icon" width="${iconW}" height="16" style="flex:none;" src="${iconUrl}" alt=""><span>${escapeHtml(ratingName)}</span></div>`;
    }
    // An unrated way gets no difficulty row: its lane already reads
    // as Unrated in the key, and a route-mode parent names itself
    // under "Part of" below.
    // Arrows over the whole glow (true), part of it (undefined, a
    // finder pick on a name that is one-way for a stretch), or none.
    // A custom route's own `oneway` is the route's direction and says
    // nothing about the trail (stampWayFacts).
    const arrows = !laneProps.oneway_is_routes
        && glowValue("oneway", (v) => v === "yes" || v === "reversible");
    if (arrows === true || arrows === undefined) {
        // The qualifier follows the config's direction_schedule, the
        // same thing that flips the arrows, not the OSM tag: a
        // reversible way always has a schedule in the config (the
        // build fails otherwise), and a plain one-way on a scheduled
        // route reverses too. The one exception is accepted: a
        // directed route ignores its schedule, which satisfies the
        // build only for a way whose routes are all directed, so such
        // a reversible way reads plain "One-way".
        // CONFIG.directionSchedules holds only routes
        // with non-empty reverse_days. The wording matches
        // reverse_days and the Options help ("Some reverse by day").
        // With rating lanes the hit names color keys, not relations,
        // so the way carries the any-visible-parent answer itself (see
        // laneFeaturesByMode); without them the hit's routes are the
        // relations.
        const schedules = CONFIG.directionSchedules || {};
        const reverses = typeof laneProps.reverses_by_day === "boolean"
            ? laneProps.reverses_by_day
            : routeIds.some((id) => schedules[id]);
        const text = arrows === undefined ? "One-way in part"
            : reverses ? "One-way (reverses by day)" : "One-way";
        html += `<div class="popup-oneway" style="${POPUP_ONEWAY_ROW_STYLE}"><img class="popup-oneway-icon" width="15" height="12" style="flex:none;" src="${chevronIconDataUrl()}" alt="">${text}</div>`;
    }
    // Like the one-way row, about the whole glow. With no glow to read,
    // the edge under the tap answers.
    const raceDayRoutes = (glowEdges || [laneHit.edge]).map(
        (id) => (laneGraph?.edges[id] ? raceDayRoutesOn(laneGraph.edges[id]) : []));
    const raceDayRoute = raceDayRoutes.flat()[0];
    const raceDayWhole = raceDayRoutes.every((ids) => ids.length);
    // Where the race-day-only route draws its own lane it is in the list
    // of routes below, in the same tape, and the row above that list
    // only said it twice. The row is for the taped stretch of a course,
    // where the list names the course alone, and for a glow that is
    // race day only in part.
    const raceDayListed = raceDayWhole && raceDayRoutes.flat().every(
        (id) => matchedRoutes.includes(CONFIG.routes[id]));
    if (raceDayRoute && !raceDayListed) {
        const swatch = routeSwatchEl(
            routeSwatchModel(CONFIG.routes[raceDayRoute]), "popup-route-swatch").outerHTML;
        const text = raceDayWhole ? "Race day only" : "Race day only in part";
        html += `<div class="popup-race-day" style="${POPUP_ROW_STYLE}">${swatch}<span>${text}</span></div>`;
    }
    if (routeItems) {
        const label = matchedRoutes.length === 1
            ? "Part of Route:"
            : "Part of Routes:";
        html += `<hr class="popup-hr">`;
        html += `<div class="popup-routes">${label}</div>`;
        html += routeItems;
    }

    return html;
}

// Opens the popup and the lift for one lane hit (laneLayer.queryLane or
// queryLaneAt), anchored at `anchor`. Shared by a map tap and a finder
// trail result (showTrail) so the two build the same card. They differ
// only in `scope`: a tap ("section") answers for the contiguous stretch
// of a named trail under the finger, a finder pick or /t/ link
// ("trail") for every stretch of the name, which is what was asked for.
// An unnamed way answers for its one edge either way.
function openTrailPopup(laneHit, anchor, { scope = "section" } = {}) {
    // Whatever opens a popup supersedes a finder popup still waiting
    // for its camera, which would otherwise land on top of this one.
    cancelPendingTrailPopup();
    const section = trailPopupSection(laneHit, scope);
    const html = trailPopupHtml(laneHit, section);
    const trailName = (laneHit.properties || {}).trail_name || "";
    let liftEdges = null;
    if (!trailName && Number.isInteger(laneHit.edge)) {
        liftEdges = new Set([laneHit.edge]);
    } else if (section) {
        liftEdges = section.edges;
    }

    // The old popup's close clears its lift, so the new lift is
    // set only after the old popup is gone.
    if (_trailPopup) _trailPopup.remove();
    _trailPopup = new maplibregl.Popup({
        maxWidth: "220px",
        closeButton: false,
        focusAfterOpen: false,
    })
        .setLngLat(anchor)
        .setHTML(html)
        .addTo(map);
    // Remembered so setDistanceUnits can re-render this popup's Length
    // row in place on a units change; cleared here and on close so a
    // stale hit never outlives its popup.
    _trailPopupHit = laneHit;
    _trailPopupAnchor = anchor;
    _trailPopupScope = scope;
    _trailPopupSection = section;
    const popup = _trailPopup;
    popup.on("close", () => {
        clearTapLift();
        _trailPopupHit = null;
        _trailPopupAnchor = null;
        _trailPopupSection = null;
        // A map tap closes the popup through MapLibre (closeOnClick),
        // not through closeTrailPopup, so the reference is dropped
        // here too. With it left standing, the next Escape "closed"
        // a popup that was already gone and the rider needed a
        // second press to clear the highlight behind it.
        if (_trailPopup === popup) _trailPopup = null;
    });
    showTapLift({ trailName: trailName || null, edges: liftEdges });
}

// ============================================================
// Promote basemap labels above trail layers
// ============================================================
function promoteBasemapLabels() {
    const style = map.getStyle();
    const basemapSymbolIds = style.layers
        .filter((l) => l.source === "basemap" && l.type === "symbol")
        .map((l) => l.id);

    // The labels go just under the routes: above every basemap fill
    // and line, and under the lanes. The lane layer is a custom
    // layer, absent from getStyle, so it is asked for by id. Before it
    // exists (first load) the anchor is where the lanes will insert
    // (laneLayerAnchor), so the lanes land above the labels and both
    // paths end the same way. The hillshade is no anchor: it sits
    // under the water (terrainBeforeLayer), and anchoring on it would
    // bury every label under the water and road fills.
    const beforeId = map.getLayer(LANE_LAYER_ID) ? LANE_LAYER_ID : laneLayerAnchor();

    for (const id of basemapSymbolIds) {
        map.moveLayer(id, beforeId);
    }
    placeContourLabels(basemapSymbolIds);
    placeLabelBlock(basemapSymbolIds);
    // The wash goes under the lanes but OVER the basemap labels, road
    // shields, contour labels and the restricted-path marks, so they
    // recede with the basemap they belong to: a highlight is the
    // plugin's lift inside the lane layer, and the plugin dims the other
    // lanes itself; a wash over the lanes would dim the lift too. The
    // tap glow sits between the wash and the lanes, a lift above the
    // wash. Order matters: the glow goes directly beneath the lanes
    // first, and only THEN the wash under it, since a wash placed first
    // ends up under the labels once the glow moves up past them.
    // Re-established after every basemap rebuild, since the setStyle
    // diff can reorder the stack.
    moveTapLiftUnderLanes();
    placeWashUnderLift(basemapSymbolIds);
    placeClipArrowsAboveLanes();
}

// Contour labels go directly under the first promoted basemap label:
// above every road fill, under the wash and the lanes, with the other
// labels. One fixed spot, so a boot that met the contour header before
// the promote, one that met it after, and a scheme rebuild (which
// re-appends overlays above the basemap) all end the same way. Before
// the promote the first basemap symbol sits among the roads
// (roads_other_restricted), and the promote's own call moves the
// labels up from there.
function placeContourLabels(basemapSymbolIds) {
    if (!map.getLayer("contour-labels")) return;
    const first = basemapSymbolIds
        ? basemapSymbolIds[0]
        : map.getLayersOrder().find((id) => {
            const l = map.getLayer(id);
            return l.source === "basemap" && l.type === "symbol";
        });
    if (first) map.moveLayer("contour-labels", first);
}

// The continuation arrows sit above the lanes and the wash, under
// lane-stack-top, the anchor the lanes insert at. Moving the wash under the
// labels left them below it, so they are re-placed with the rest of
// the stack, and again once the lanes exist, since the lanes insert at
// the same anchor and would otherwise land above them.
function placeClipArrowsAboveLanes() {
    if (!map.getLayer(LANE_STACK_TOP_ID)) return;
    for (const routeId of Object.keys(CONFIG.routes)) {
        for (const id of [`clip-arrow-glow-${routeId}`, `clip-arrow-${routeId}`]) {
            if (map.getLayer(id)) map.moveLayer(id, LANE_STACK_TOP_ID);
        }
    }
    if (map.getLayer("clip-arrow-shared")) map.moveLayer("clip-arrow-shared", LANE_STACK_TOP_ID);
}

// Where the lane layer inserts: under the marker addLaneStackTop puts
// below the trail, route and POI labels. The wash is no anchor, since
// it sits below the lanes (see promoteBasemapLabels).
function laneLayerAnchor() {
    return map.getLayer(LANE_STACK_TOP_ID) ? LANE_STACK_TOP_ID : undefined;
}

// The wash directly under the lowest of the race-day edge tape and the
// glows, or under the lanes before any exists, or, at style load before either, directly above the
// last basemap symbol layer (the glow and the lanes then insert above
// it). Every path ends with basemap symbols < wash < glow < lanes.
function placeWashUnderLift(basemapSymbolIds) {
    if (!map.getLayer("dim-tint")) return;
    const lowestLift = [TAPE_CASING_LAYER, HERE_GLOW_LAYER, TAP_GLOW_LAYER]
        .find((id) => map.getLayer(id));
    if (lowestLift) {
        map.moveLayer("dim-tint", lowestLift);
        return;
    }
    if (map.getLayer(LANE_LAYER_ID)) {
        map.moveLayer("dim-tint", LANE_LAYER_ID);
        return;
    }
    const ids = basemapSymbolIds || map.getStyle().layers
        .filter((l) => l.source === "basemap" && l.type === "symbol")
        .map((l) => l.id);
    const order = map.getStyle().layers.map((l) => l.id);
    const last = Math.max(-1, ...ids.map((id) => order.indexOf(id)));
    const next = order.slice(last + 1)
        .find((id) => id !== "dim-tint" && id !== LABEL_BLOCK_LAYER);
    map.moveLayer("dim-tint", next);
}

// The race-day edge tape, the on-trail glow, the tap glow, the race-day
// route's own glow and striped lane, then the lanes. No-op until the tap
// glow and the lanes exist. Every glow is above the edge tape: tape over a
// glow hid the selection it marks.
function moveTapLiftUnderLanes() {
    if (map.getLayer(LANE_LAYER_ID) && map.getLayer(TAP_GLOW_LAYER)) {
        const under = [TAPE_CASING_LAYER, TAPE_STRIPE_LAYER, HERE_GLOW_LAYER, TAP_GLOW_LAYER,
            TAPE_LIFT_LAYER, TAPE_LANE_CASING_LAYER, TAPE_LANE_STRIPE_LAYER];
        for (const id of under) {
            if (map.getLayer(id)) map.moveLayer(id, LANE_LAYER_ID);
        }
    }
}

// The generated basemap keeps the stretches this map draws in the
// path, service road and minor street tiles, flagged tm_s /
// tm_w / tm_e for the visibility buckets that draw them, rather than
// dropping them at build time: a winter-only trail has to stay a path
// on the summer map. So a flagged stretch is hidden only while a
// bucket that draws it is on, which is the same rule
// rebuildVisibleRoutesSet applies to the routes. Appended to the stock
// filters, not swapped in for them, so the flavor's own rules (tunnel,
// bridge, pier) keep working. On an archive with no flags (a
// --no-basemap build reusing an old one) the clauses pass everything.
// Major roads (tertiary and up) are never generated or flagged, so
// their layers are not listed and a route along a highway leaves the
// highway drawn (basemap_paths.py says why).
const BASEMAP_GENERATED_LINE_LAYERS = [
    "roads_tunnels_other_casing", "roads_tunnels_other", "roads_other",
    "roads_bridges_other_casing", "roads_bridges_other",
    "roads_tunnels_minor_casing", "roads_tunnels_minor",
    "roads_minor_service_casing", "roads_minor_service",
    "roads_minor_casing", "roads_minor",
    "roads_bridges_minor_casing", "roads_bridges_minor",
    "roads_pier",  // generated too (man_made=pier), drawn by its own layer
    BASEMAP_PATH_CASING_LAYER,  // ours, added by styleBasemapLayers
    // Ours too. A symbol layer, but it marks path lines, so a route
    // drawn over a restricted way has to hide its Xs with the line.
    BASEMAP_RESTRICTED_MARKS_LAYER,
    BASEMAP_RESTRICTED_ROAD_MARKS_LAYER,
];
let basemapStockFilters = new Map();  // layer id -> the flavor's own filter

function rememberBasemapStockFilters(layers) {
    basemapStockFilters = new Map();
    const ids = [...BASEMAP_GENERATED_LINE_LAYERS, "roads_labels_minor", "roads_oneway"];
    for (const l of layers) {
        if (ids.includes(l.id)) basemapStockFilters.set(l.id, l.filter);
    }
}

function applyBasemapDrawnPathFilter() {
    const flags = [seasonMode === "winter" ? "tm_w" : "tm_s"];
    if (emergencyOn) flags.push("tm_e");
    // The line layers and the minor-road labels use the legacy filter
    // syntax; roads_oneway is an expression, and the two cannot be
    // mixed inside one "all".
    const legacy = flags.map((f) => ["!has", f]);
    const expr = flags.map((f) => ["!", ["has", f]]);
    const set = (id, clauses) => {
        if (!map.getLayer(id) || !basemapStockFilters.has(id)) return;
        const stock = basemapStockFilters.get(id);
        map.setFilter(id, stock ? ["all", stock, ...clauses] : ["all", ...clauses]);
    };
    for (const id of BASEMAP_GENERATED_LINE_LAYERS) set(id, legacy);
    // Labels follow their line: a hidden stretch loses its name, and
    // every path, service road or street the map does not draw over
    // keeps its label. Streets too (Steve, 2026-11-21): a street name
    // set along a route with no street line under it read as a stray
    // label, most of all through a dashed route. The street is still
    // named on either side, where the route leaves it.
    set("roads_labels_minor", legacy);
    set("roads_oneway", expr);
}

function suppressBasemapPois() {
    if (!CONFIG.suppressBasemapPois) return;
    // Two basemap layers fall under this flag, both are "decorative
    // detail that competes with the trail layer for visual attention":
    //   - "pois"             generic POI labels (peaks, museums, viewpoints)
    //   - "places_locality"  small-place labels (named neighborhoods,
    //                        clearings, hamlets). These can read as
    //                        "trail features" inside a trail-system bbox
    //                        and clutter the map even though they're
    //                        actually settlement labels.
    // Higher-tier place labels (places_country / places_region /
    // places_subplace) stay visible, they help with context at low
    // zooms and don't crowd the trail layer the way locality does.
    for (const layerId of ["pois", "places_locality"]) {
        if (map.getLayer(layerId)) {
            map.setLayoutProperty(layerId, "visibility", "none");
        }
    }
}

function suppressBasemapOnewayArrows() {
    if (!CONFIG.suppressBasemapOnewayArrows) return;
    // The Protomaps basemap's "roads_oneway" layer stamps a direction
    // arrow along anything tagged oneway=yes in the roads source-layer,
    // oneway roads AND oneway paths/trails alike. On a trail map those
    // compete with the framework's own one-way trail arrows, so let
    // curators drop them. The layer filters on oneway only (no
    // road-vs-path split), so this clears every basemap oneway arrow,
    // not just the ones on paths.
    if (map.getLayer("roads_oneway")) {
        map.setLayoutProperty("roads_oneway", "visibility", "none");
    }
}

// ============================================================
// Basemap rebuild: the color scheme changes (applyColorScheme calls
// this to swap the Protomaps flavor in place).
// ============================================================
function rebuildBasemapLayers() {
    const base = getBaseUrl();
    const currentStyle = map.getStyle();
    // A scheme flip delivered while the WebGL context is lost (an OS
    // auto dark/light switch lands on resume) finds no style, or an
    // unloaded one for a frame after the restore. Rebuilding then threw
    // and left the basemap in the old flavor; the restore runs it once
    // the style is back. The restore is the only drain, which is safe
    // because both callers are wired after the first style load, so a
    // missing style can only mean a loss window.
    if (laneContextLost || !currentStyle) {
        schemeRebuildPending = true;
        return;
    }

    // Collect non-basemap layers (trails, hillshade, highlights, etc.).
    // The type check drops the basemap flavor's own background layer,
    // background layers carry no `source`, so the source check can't
    // catch it, but OUR dim-tint spotlight wash (added by loadTrails)
    // is also a background layer and must survive the rebuild: it is
    // never re-added afterwards, and refreshSpotlightDim() needs it.
    // The same goes for lane-stack-top, which the lanes are placed by.
    const overlayLayers = currentStyle.layers.filter(
        (l) =>
            l.source !== "basemap" &&
            (l.type !== "background" || l.id === "dim-tint" || l.id === LANE_STACK_TOP_ID)
    );

    // Same flavor logic as buildStyle, picks dark/light
    // Protomaps tiles to match the current color scheme.
    const flavor = basemapFlavor();
    const basemapLayers = styleBasemapLayers(
        basemaps.layers("basemap", resolvedNamedFlavor(flavor), { lang: "en" }), flavor);
    rememberBasemapStockFilters(basemapLayers);

    const newSources = { basemap: vectorBasemapSource() };
    for (const [key, val] of Object.entries(currentStyle.sources)) {
        if (key !== "basemap") newSources[key] = val;
    }
    const newStyle = {
        ...currentStyle,
        sources: newSources,
        sprite: `${base}sprites/v4/${flavor}`,
        layers: [...basemapLayers, ...overlayLayers],
    };
    map.setStyle(newStyle, { diff: true });

    placeTerrainLayers();
    // The zones come back with the other overlays above, group filters
    // included, so this adds only what the rebuild lost.
    addEventShapeLayers();

    // Re-promote basemap labels above trail layers after style rebuild
    promoteBasemapLabels();
    suppressBasemapPois();
    suppressBasemapOnewayArrows();
    applyBasemapDrawnPathFilter();

    // Re-register difficulty icons if lost during style
    // rebuild. The decoration layers themselves come back via the
    // serialized style (setStyle preserves overlayLayers); icons
    // need to be re-uploaded if dropped.
    if (CONFIG.showDifficulty) {
        registerDifficultyIcons();
    }
    registerLabelBlockImage();
    if (map.getSource(TAPE_SOURCE)) registerTapeImage();
    // After style rebuild (including scheme-driven flavor swap),
    // re-apply the paint tokens so labels and arrows match
    // the current scheme. setStyle preserves overlay layers but
    // not their JS-driven paint overrides.
    applyMapPaintForScheme(currentColorScheme());
}

// ============================================================
// PWA updates: silent swap near page load, toast mid-session
// ============================================================
//
// Two update experiences, chosen by WHEN the new version is found:
//
// Found near page load (the returning rider). Riders who reopened a
// weeks-old map and were immediately toasted found the prompt
// confusing ("I just opened this, why is it asking me things?"), and
// tapping Later silently stranded them on stale data for the whole
// session. So this path applies the update automatically: poll the
// waiting SW's CORE_STATUS until its core files (everything in
// PRECACHE_URLS except the .pmtiles archives: the page, app code,
// styles, trail data) are verified cached, show the top loading bar
// as an "Updating map" cue, then skipWaiting + one reload. The
// reload is warm and offline-safe: core files come from the new
// cache, tile archives fall back to the previous version's cache
// (sw.js defers old-cache deletion until the new precache verifies
// complete). Net rider experience: old map paints instantly, a thin
// bar runs a few seconds, one quick refresh, current data, a
// one-shot "Map updated" toast (via a sessionStorage flag set just
// before the reload). View state survives via the saved view
// (reloadForUpdate).
//
// Found mid-session (deploy while the map is open). Auto-reloading a
// map someone is actively using would be hostile, so this keeps the
// persistent toast with explicit Reload / Later actions. "Later" is
// a safe choice: the next page load takes the silent path above, and
// the browser lifecycle applies a waiting SW anyway once the last
// old-SW client closes. Because browsers only re-check sw.js for a
// long-open page on their own ~24h schedule, reg.update() runs on
// each return to the foreground (throttled) so this toast actually
// fires near the deploy instead of a day later.
//
// The boundary is SW_SILENT_SWAP_WINDOW_MS from page load. An update
// whose core files aren't ready within it either found the rider
// already invested in the session or a connection too slow to swap
// seamlessly; both cases get the explicit toast, but only once the new
// worker's core files are cached (offerUpdateWhenReady). The toast used
// to appear on the clock, and the connections too slow to finish in
// time were exactly the ones where its Reload swapped onto a near-empty
// cache: the new page with the old app.js, or a page that never loaded.
// Until the core is in, the rider keeps the working version with no
// prompt, since there is nothing yet they could act on.
//
// CACHE_VERSION (content-hashed at build time) ticks on any deploy,
// code, data, PMTiles, icons, so this fires for any rebuild.
if ("serviceWorker" in navigator) {
    const SW_SILENT_SWAP_WINDOW_MS = 60000;
    const SW_CORE_POLL_MS = 1000;
    // How long a Reload tap shows the bar before saying the swap is
    // slow; the same span as the silent path's fallback.
    const SW_RELOAD_CUE_MS = 10000;
    // sessionStorage (not LS): scoped to this tab, survives exactly
    // the one auto-reload, never leaks a stale "updated!" toast into
    // tomorrow's visit.
    const SW_UPDATED_FLAG = LS_PREFIX + "sw-updated";
    const _pageLoadedAt = Date.now();
    let _hasShownUpdateToast = false;
    let _silentSwapStarted = false;

    // Was this page navigation already controlled by a service worker?
    // Sampled by index.html's inline script BEFORE register(), false on a
    // first/uncontrolled visit, true on a return visit. We gate the update
    // toast on this instead of a live navigator.serviceWorker.controller read
    // because sw.js's clients.claim() sets controller mid-first-load, and the
    // controllerchange/statechange ordering it races with is browser-specific
    // (Firefox lands controllerchange first, wrongly tripping the live check on
    // a first install; Chrome/Safari don't). This sampled flag is race-free.
    const wasControlled = !!window.__swControlledAtLoad;

    function showSwUpdateToast(reg) {
        // Suppress within the current page load only, no persistent
        // dismissal flag. A future page load that finds this SW still
        // waiting applies it via the silent-swap path instead of
        // re-prompting.
        if (_hasShownUpdateToast) return;
        _hasShownUpdateToast = true;
        showToast("Updated map available.", {
            // Persistent: stays until the rider taps Reload or Later.
            // Auto-dismiss would be wrong here, a 15s window means
            // any rider whose attention is elsewhere when the toast
            // fires never knew there was an update. Updates carry no
            // criticality signal, so we default to "make sure they
            // see it" and let them defer via Later if mid-task. The
            // _hasShownUpdateToast guard above prevents re-showing
            // in the same session after dismissal.
            //
            // Two labeled actions (Reload + Later) instead of
            // Reload + ×. Both choices are explicit text, reads
            // as a binary decision rather than "do this thing or
            // hit the close icon". showToast suppresses its auto-×
            // when 2+ explicit actions are present.
            persistent: true,
            actions: [{
                label: "Later",
                onClick: () => {
                    // No-op, showToast dismisses after any action's
                    // onClick. If the SW is still waiting next page
                    // load, the silent-swap path applies it without
                    // asking again.
                },
            }, {
                label: "Reload",
                primary: true,
                onClick: () => { applySwUpdateNow(reg); },
            }],
        });
    }

    // The toast's Reload. The worker swaps only if its cache still
    // holds the core (it checks again, see skipWaitingIfReady in
    // sw.js), so a tap can never trade a working map for a broken one.
    const SW_RELOAD_SETTLE_MS = 3000;
    async function applySwUpdateNow(reg) {
        let sw = reg.waiting;
        if (!sw) {
            // registration.waiting cleared between toast-show and
            // click: another tab applied it. Reloading picks up the
            // active version.
            reloadForUpdate();
            return;
        }
        // The reload follows activation, which can come minutes after the
        // tap if the browser holds the new worker back. The bar says the
        // tap was heard; it goes when the page does.
        if (window.__showMapUpdating) window.__showMapUpdating();
        // A tap can land while the map is still loading tiles; give it a
        // moment to go quiet first (see mapSettledForSwap). The rider
        // asked, so the swap goes ahead after the limit either way.
        await mapSettledForSwap(SW_RELOAD_SETTLE_MS);
        // The slot can change during the wait; take what is there now.
        sw = reg.waiting;
        if (!sw) {
            reloadForUpdate();
            return;
        }
        // One-shot, so a later controllerchange can't reload again.
        let reloaded = false;
        const onControllerChange = () => {
            if (reloaded) return;
            reloaded = true;
            clearTimeout(slowSwap);
            reloadForUpdate();
        };
        // A long wait gets one plain word instead of a bar that runs on
        // with no end in sight. The reload stays armed (the rider asked
        // for it), and nothing re-offers the update: a second "Updated
        // map available." after a tap is what read as a loop.
        const slowSwap = setTimeout(() => {
            if (reloaded) return;
            if (window.__hideMapUpdating) window.__hideMapUpdating();
            showToast("Still updating. The map will reload when it's ready.");
        }, SW_RELOAD_CUE_MS);
        navigator.serviceWorker.addEventListener(
            "controllerchange", onControllerChange, { once: true });
        const answer = await askSw(sw, "SKIP_WAITING");
        // No answer is not a refusal. The worker answers before it
        // waits on activation, so silence means it was slow to start or
        // lost the message, which says nothing about its cache, and it
        // gates the swap on that cache itself. Read as "not ready", the
        // silence re-offered the update at once (the core was already
        // complete), so every Reload brought back the same prompt. The
        // reload stays armed for when activation lands, and the next
        // load offers the update again if it never does.
        if (!answer || answer.applied) return;
        // Not swapped: the rider keeps this version, and the toast comes
        // back once the update is really ready. Disarmed so a swap that
        // lands later can't reload the page out from under them.
        navigator.serviceWorker.removeEventListener(
            "controllerchange", onControllerChange);
        clearTimeout(slowSwap);
        if (window.__hideMapUpdating) window.__hideMapUpdating();
        _hasShownUpdateToast = false;
        showToast("Update still downloading. You'll be asked again when it's ready.");
        offerUpdateWhenReady(reg);
    }

    // Post a message to a specific worker (the WAITING one, not the
    // controller) and resolve its reply, or null on timeout or any
    // error. A null CORE_STATUS reads as "not ready", so it can never
    // start a swap; a null SKIP_WAITING leaves the decision with the
    // worker, which gates the swap on its own cache either way. The
    // timeout covers a worker the browser terminated, which never
    // answers.
    function askSw(sw, type) {
        return new Promise((resolve) => {
            try {
                const channel = new MessageChannel();
                const timer = setTimeout(() => resolve(null), 3000);
                channel.port1.onmessage = (e) => {
                    clearTimeout(timer);
                    resolve(e.data || null);
                };
                sw.postMessage({ type }, [channel.port2]);
            } catch (_) {
                resolve(null);
            }
        });
    }

    async function querySwCoreStatus(sw) {
        const answer = await askSw(sw, "CORE_STATUS");
        return !!(answer && answer.coreComplete);
    }

    // Quiet wait for the waiting worker's core files, then the toast.
    // Each poll also restarts that worker's precache if it stopped (a
    // dead or stalled link ends a run), so an update interrupted by bad
    // signal finishes on its own once signal returns. Ends when the
    // worker leaves the waiting slot (applied by another tab or by the
    // browser).
    const SW_READY_POLL_MS = 10000;
    let _offerUpdatePolling = false;
    async function offerUpdateWhenReady(reg) {
        if (_offerUpdatePolling) return;
        _offerUpdatePolling = true;
        try {
            for (;;) {
                const sw = reg.waiting;
                if (!sw) return;
                if (await querySwCoreStatus(sw)) {
                    showSwUpdateToast(reg);
                    return;
                }
                await new Promise((r) => setTimeout(r, SW_READY_POLL_MS));
            }
        } finally {
            _offerUpdatePolling = false;
        }
    }

    // Whether the page has gone quiet: the document has loaded and the
    // map has drawn what it was loading. Waits up to maxMs for that.
    //
    // A takeover must not be asked for on a busy page. To apply it,
    // Chromium stops the old worker; if one of the page's requests
    // reaches that worker in the few milliseconds of the stop, Chromium
    // restarts it instead, the takeover is left pending for about five
    // minutes, and a refresh in that time hangs as well. Its own trace
    // shows this (StopWorker with "Restart": true, then no activation).
    // Measured headless, a returning visit that asked at once stalled in
    // about 1 update in 10; asking on a quiet page, 0 in 140, for about
    // 0.1 s. WebKit did not stall either way.
    function mapSettledForSwap(maxMs) {
        const settled = () => {
            try {
                return document.readyState === "complete" &&
                    map.loaded() && map.areTilesLoaded();
            } catch (_) {
                // No map yet. Boot may still be under way; if it failed,
                // the limit ends the wait.
                return false;
            }
        };
        return new Promise((resolve) => {
            if (settled()) return resolve(true);
            const started = Date.now();
            const timer = setInterval(() => {
                const ok = settled();
                if (ok || Date.now() - started > maxMs) {
                    clearInterval(timer);
                    resolve(ok);
                }
            }, 200);
        });
    }

    // The silent path: show the "Updating map" bar, poll the waiting
    // worker until its core files are verified cached, then swap and
    // reload. Hands off to the toast if the grace window expires
    // first (slow connection) so the rider is never left stale with
    // no indication at all.
    async function trySilentSwap(reg) {
        // One attempt per page load. A second updatefound during the
        // window is still covered: the poll below reads reg.waiting
        // fresh each pass, so it tracks the newest waiting worker.
        if (_silentSwapStarted) return;
        _silentSwapStarted = true;
        if (window.__showMapUpdating) window.__showMapUpdating();
        try {
            while (Date.now() - _pageLoadedAt < SW_SILENT_SWAP_WINDOW_MS) {
                const sw = reg.waiting;
                if (!sw) {
                    // Swap already happened elsewhere (another tab hit
                    // Reload, or the browser promoted it). Our
                    // controllerchange is not armed, so just stand
                    // down; this page keeps running the old version.
                    if (window.__hideMapUpdating) window.__hideMapUpdating();
                    return;
                }
                if (await querySwCoreStatus(sw)) {
                    // Never swap silently on a busy page (see
                    // mapSettledForSwap). If it stays busy to the end
                    // of the window, the toast offers the update.
                    const left = SW_SILENT_SWAP_WINDOW_MS - (Date.now() - _pageLoadedAt);
                    if (!(await mapSettledForSwap(left))) break;
                    // The slot can change during the wait (another tab
                    // applied it, or a newer build arrived): look again.
                    if (reg.waiting !== sw) continue;
                    // Flag BEFORE the reload so the next load (and
                    // only it) shows the confirmation toast. Best
                    // effort: private mode just skips the toast.
                    try {
                        window.sessionStorage.setItem(SW_UPDATED_FLAG, "1");
                    } catch (_) { /* private mode */ }
                    let reloaded = false;
                    const onControllerChange = () => {
                        if (reloaded) return;
                        reloaded = true;
                        clearTimeout(fallback);
                        reloadForUpdate();
                    };
                    // Activation normally follows skipWaiting within
                    // milliseconds, but if controllerchange never
                    // lands (activation stalled), the `updating`
                    // latch would otherwise pin the bar on screen
                    // forever - it blocks even the 30 s safety net.
                    // Fall back to the explicit toast (its Reload
                    // retries) and clear the confirmation flag so a
                    // later still-stale load can't claim "updated".
                    //
                    // The fallback must also DISARM the auto-reload:
                    // once the toast is up, reloading is the rider's
                    // decision. Left armed, a stalled activation
                    // completing a minute later (or another tab
                    // applying an update) would yank the page out
                    // from under a rider who tapped "Later" - the
                    // exact hostile mid-session reload this flow
                    // exists to avoid.
                    const fallback = setTimeout(() => {
                        if (reloaded) return;
                        reloaded = true;
                        navigator.serviceWorker.removeEventListener(
                            "controllerchange",
                            onControllerChange
                        );
                        try {
                            window.sessionStorage.removeItem(SW_UPDATED_FLAG);
                        } catch (_) { /* private mode */ }
                        if (window.__hideMapUpdating) window.__hideMapUpdating();
                        showSwUpdateToast(reg);
                    }, 10000);
                    navigator.serviceWorker.addEventListener(
                        "controllerchange",
                        onControllerChange,
                        { once: true }
                    );
                    sw.postMessage({ type: "SKIP_WAITING" });
                    // Leave the bar up: the reload replaces the page
                    // within moments, and the bar bridging the flash
                    // is exactly the visual continuity we want.
                    return;
                }
                await new Promise((r) => setTimeout(r, SW_CORE_POLL_MS));
            }
        } catch (_) {
            // Unexpected failure in the polling machinery: fall
            // through to the explicit offer below.
        }
        if (window.__hideMapUpdating) window.__hideMapUpdating();
        offerUpdateWhenReady(reg);
    }

    function watchForSwUpdate(reg) {
        // Case A: a waiting SW is already present at page load (found
        // in a previous session but never got to activate, e.g.
        // another tab was open, or iOS kept the client alive). Its
        // precache ran back then, so the swap is usually instant.
        if (reg.waiting && wasControlled) {
            trySilentSwap(reg);
        }
        // Case B: a new SW is discovered during this session, or was
        // discovered just before this ran (the inline register()'s
        // load-time check can fire updatefound before the deferred
        // app.js runs) and is still installing.
        const followInstalling = (installing) => {
            installing.addEventListener("statechange", () => {
                // "installed" + the page was already SW-controlled at
                // load means this is an UPDATE (not a first install).
                // First installs shouldn't prompt or swap, there's
                // nothing to reload from. wasControlled is sampled
                // before clients.claim() can fire, so unlike a live
                // controller read it can't be tripped by claim on a
                // first install (the Firefox-only false toast).
                if (installing.state !== "installed" || !wasControlled) {
                    return;
                }
                // Inside the grace window this is the returning-rider
                // case (update discovered by the load-time check):
                // silent. Past it, the rider is mid-session: prompt.
                if (Date.now() - _pageLoadedAt < SW_SILENT_SWAP_WINDOW_MS) {
                    trySilentSwap(reg);
                } else {
                    offerUpdateWhenReady(reg);
                }
            });
        };
        if (reg.installing) followInstalling(reg.installing);
        reg.addEventListener("updatefound", () => {
            if (reg.installing) followInstalling(reg.installing);
        });
        // Deploy-while-open detection. Browsers re-check sw.js for a
        // long-lived page only on their own ~24h cadence; without
        // this, the mid-session toast in practice almost never fired
        // near the deploy. Checking on each return to the foreground
        // catches the natural moment (rider glances at another app,
        // comes back). Throttled: sw.js is small, but there's no
        // reason to refetch it on every app switch. Seeded to page
        // load, which itself performed a check via register().
        let _lastSwUpdateCheck = _pageLoadedAt;
        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState !== "visible") return;
            const now = Date.now();
            if (now - _lastSwUpdateCheck < 60000) return;
            _lastSwUpdateCheck = now;
            reg.update().catch(() => { /* offline, try again later */ });
            // The same moment resumes a precache that a dropped link
            // ended (sw.js ends a run on a network failure).
            if (reg.active) reg.active.postMessage({ type: "RESUME_PRECACHE" });
        });
        // Signal back: resume at once rather than at the next load, so
        // a first visit cut short finishes saving while the rider still
        // has signal.
        window.addEventListener("online", () => {
            if (reg.active) reg.active.postMessage({ type: "RESUME_PRECACHE" });
        });
    }

    // Re-register on load so we capture the registration that
    // index.html's inline script created (idempotent, same scope =
    // same registration object). Safer than racing the inline
    // script.
    navigator.serviceWorker.register("sw.js").then(watchForSwUpdate)
        .catch((e) => console.warn("SW update watcher: registration failed", e));

    // Nudge the active SW to resume an unfinished background precache.
    // The browser can terminate the worker mid-precache (Chrome ~30 s
    // idle, Safari sooner) and `install` never re-fires for that
    // version, without this ping a rider could keep a permanently
    // truncated offline cache (UI assets present, multi-MB PMTiles
    // missing) until the next deploy. The SW's handler is a no-op
    // one cache.match once the precache-complete sentinel is written.
    //
    // Deferred until the opening viewport has settled (or 30 s,
    // matching the bar's safety net, so a boot error can't lose the
    // nudge): the resume's first gaps are usually the tile archives,
    // and downloading those during boot starves the foreground tile
    // fetches. Worst right after a silent swap: the new cache holds
    // only core files, and if the previous version's own precache
    // never finished, its archives can't cover the Range fallbacks
    // either, so the map streams from network exactly when an eager
    // resume would saturate the connection.
    navigator.serviceWorker.ready.then(async (reg) => {
        if (!reg.active) return;
        await Promise.race([
            _mapSettled,
            new Promise((resolve) => setTimeout(resolve, 30000)),
        ]);
        reg.active.postMessage({ type: "RESUME_PRECACHE" });
    }).catch(() => { /* no active SW, nothing to resume */ });

    // Far side of a silent swap: the pre-reload page set this flag,
    // so this load (and only this load) confirms what the flash was.
    // Auto-dismissing, informational, nothing to tap: the retroactive
    // explanation for anyone who missed the "Updating map" bar,
    // doubling as the good news that the data is current.
    //
    // The showToast call is deferred to a microtask because this block
    // runs during script evaluation, before the toast section's `let`
    // state further down the file has initialized. Calling it inline
    // hits the temporal dead zone (a ReferenceError that the try/catch
    // here would swallow), leaving a toast that's visible but has no
    // auto-dismiss timer and no tap-to-dismiss listener - stuck until
    // reload. The microtask runs once the whole script has evaluated,
    // so the toast still appears before first paint.
    try {
        if (window.sessionStorage.getItem(SW_UPDATED_FLAG) === "1") {
            window.sessionStorage.removeItem(SW_UPDATED_FLAG);
            queueMicrotask(() => showToast("Map updated to the latest version."));
        }
    } catch (_) { /* private mode: no flag, no toast */ }
}

// ============================================================
// Offline readiness status (About modal row)
// ============================================================
//
// Answers "can I use this map away from signal?", which nothing else in
// the UI can. The initial-load progress bar hides once the opening
// viewport is painted; offline use needs the whole basemap + terrain
// archives, and those never arrive through normal browsing - MapLibre
// reads them with Range requests, and the SW caches only status-200
// basic responses (handleRangeRequest passes a miss straight through
// without storing). Only backgroundPrecache's full-file cache.add gets
// them in, and they sit at the tail of PRECACHE_URLS behind a sequential
// loop the browser may terminate. So a fully painted map and zero
// offline coverage is a real state, and it was previously invisible.
//
// Report only. The precache already resumes on every page load via the
// RESUME_PRECACHE ping, so there is nothing useful for a rider to press
// here, and the auto-download behavior is unchanged.
//
// Deliberately NOT a toast: this is a line you consult in the parking
// lot while you still have signal, not an interruption.
const OFFLINE_STATUS_POLL_MS = 2000;
let _offlineStatusTimer = null;
let _offlineStatusSettled = false;

// Ask the ACTIVE worker (not a waiting one) over a transferred
// MessagePort. Asking the controller is both simpler than enumerating
// clients and the right semantics: it describes the cache currently
// serving this page, which is what "offline right now" means.
// Resolves null on any doubt; refreshOfflineStatus turns that into
// an explicit "Status unavailable." (the environment gates - no SW
// support, no controller - are also reported there, so this
// only needs the defensive re-check).
function _queryPrecacheStatus() {
    return new Promise((resolve) => {
        const sw = ("serviceWorker" in navigator)
            && navigator.serviceWorker.controller;
        if (!sw) {
            resolve(null);
            return;
        }
        const channel = new MessageChannel();
        // The worker can be terminated between the controller read and
        // the reply; don't leave the row waiting on a promise forever.
        const timer = setTimeout(() => resolve(null), 3000);
        channel.port1.onmessage = (e) => {
            clearTimeout(timer);
            resolve(e.data || null);
        };
        try {
            sw.postMessage({ type: "PRECACHE_STATUS" }, [channel.port2]);
        } catch (e) {
            clearTimeout(timer);
            resolve(null);
        }
    });
}

// The one cue on the map itself. A rider who lost signal before the
// first precache finished gets trails on an empty basemap, and nothing
// else says why; the About row knows, but nobody opens About to ask.
// Triggered by going offline or a tile archive fetch failing (a dead
// link often still reports online), and shown only when the active
// worker says this map is not fully saved. Once per page load: it
// explains the blank, it doesn't need repeating per failed tile.
// Persistent (with the auto-dismiss button) because it lands while the
// map is loading, when a 4 s toast is easily missed.
let _offlineGapState = "unchecked"; // "checking" | "shown" | "saved"

async function noteOfflineGap() {
    if (_offlineGapState !== "unchecked") return;
    _offlineGapState = "checking";
    const status = await _queryPrecacheStatus();
    if (status && (status.complete || !status.totalBytes)) {
        _offlineGapState = "saved";
        return;
    }
    if (!status) {
        // No worker answer yet (first visit, still activating): a later
        // failure asks again.
        _offlineGapState = "unchecked";
        return;
    }
    _offlineGapState = "shown";
    showToast(
        "This map didn't finish saving for offline use. "
            + "Saving will resume when you are back online.",
        { persistent: true }
    );
    // Keeps the toast's promise without a reload. The "online" event is
    // not enough: a link that died while still reporting online never
    // sends one. sw.js ends a run on the first network failure, so each
    // nudge costs one failed request while the link stays down.
    const nudge = setInterval(async () => {
        const sw = navigator.serviceWorker.controller;
        if (sw) sw.postMessage({ type: "RESUME_PRECACHE" });
        const now = await _queryPrecacheStatus();
        if (now && now.complete) clearInterval(nudge);
    }, 30000);
}

window.addEventListener("offline", noteOfflineGap);
// Opened with no signal at all: no "offline" event will come. Deferred
// past script evaluation, as showToast's state is declared further down.
if (!navigator.onLine) setTimeout(noteOfflineGap, 0);

// Every state is spelled out rather than hiding the row on doubt: a
// rider troubleshooting "why doesn't offline work?" on a map they
// didn't build needs a string they can read off and relay, and a
// hidden row can't be relayed. Permanent states (unsupported /
// insecure / ready) settle and stop the poll; transient ones
// (inactive / unknown) keep polling while the modal is open, since a
// first-visit worker activation flips them on its own.
async function refreshOfflineStatus() {
    const row = document.getElementById("offline-status");
    const help = document.getElementById("offline-status-help");
    if (!row || !help) return;

    const settle = (text, state) => {
        help.textContent = text;
        row.dataset.state = state;
        _offlineStatusSettled = true;
        stopOfflineStatusPolling();
    };

    // Environment gates: the browser's abilities. The HTTPS case
    // matters for self-hosters: browsers expose service workers only
    // in secure contexts, so a plain-HTTP deploy looks like "no SW
    // support" unless called out explicitly.
    if (!("serviceWorker" in navigator)) {
        if (!window.isSecureContext) {
            settle("Requires a secure (HTTPS) connection.", "insecure");
        } else {
            settle("Not supported by this browser.", "unsupported");
        }
        return;
    }
    if (!navigator.serviceWorker.controller) {
        // First visit before the worker activates and claims the page,
        // or a hard refresh (which deliberately bypasses the worker).
        // Transient in the first case, so keep polling; the row flips
        // to Saving by itself once the claim lands.
        help.textContent = "Not active for this page load.";
        row.dataset.state = "inactive";
        return;
    }

    const status = await _queryPrecacheStatus();
    // No answer, or no byte weights to divide by. Keep polling: the
    // worker may just have been idle-terminated mid-query.
    if (!status || !status.totalBytes) {
        help.textContent = "Status unavailable.";
        row.dataset.state = "unknown";
        return;
    }

    if (status.complete) {
        // "Saved", not "complete": PRECACHE_URLS excludes glyph ranges
        // past 0-255 and the @2x sprite variants, which cache on fetch.
        // For an English map that covers the labels a rider will see, but
        // the wording shouldn't claim byte-for-byte completeness.
        settle("Saved for offline use.", "ready");
    } else {
        // Clamp below 100: the sentinel is the only thing that means
        // done, and rounding must never contradict it.
        const pct = Math.min(99, Math.floor(
            (status.cachedBytes / status.totalBytes) * 100));
        help.textContent = `Saving for offline use, ${pct}% done.`;
        row.dataset.state = "saving";
    }
}

// Poll only while the About modal is open - there's no value in
// watching this while it's shut, and each incomplete poll costs the
// worker a cache.match per precache URL. Stops for good once saved.
function startOfflineStatusPolling() {
    refreshOfflineStatus();
    if (_offlineStatusTimer || _offlineStatusSettled) return;
    _offlineStatusTimer = setInterval(refreshOfflineStatus,
        OFFLINE_STATUS_POLL_MS);
}

function stopOfflineStatusPolling() {
    if (_offlineStatusTimer) {
        clearInterval(_offlineStatusTimer);
        _offlineStatusTimer = null;
    }
}

// ============================================================
// PWA Install row in the Options overlay. Show-when-armed:
//   * Register beforeinstallprompt without preventDefault so
//     Chrome's native mini-infobar still appears, AND stash the
//     event so the button click can call prompt() on it.
//   * The Install button is hidden until beforeinstallprompt
//     fires; once fired, it's revealed and clicking it opens
//     Chrome's native install dialog. Click ALWAYS works because
//     the button only exists when there's an armed prompt to
//     call. No fallback-hint surprise.
//   * Riders on a low-engagement first visit don't see the
//     button until they've poked around enough for Chrome's
//     heuristic to decide the page is "real PWA worthy"
//     (~30 s of interaction). Chrome's three-dot menu has a
//     browser-provided "Install app" option as the always-
//     available alternative.
//   * iOS Safari (no beforeinstallprompt) gets the static
//     Add-to-Home-Screen instructions hint instead of a button.
//   * On 'appinstalled' (any UI triggered it), hide the row in
//     this tab for immediate feedback.
// ============================================================
let deferredInstallPrompt = null;
// Two signals, no persistent state of our own:
//
//   standalone, definitive "currently running as the PWA";
//                short-circuits everything (no install UI ever).
//   beforeinstallprompt, Chrome's authoritative "the PWA is
//                installable AND not currently installed" signal.
//                Its firing un-hides our Install button; its
//                silence (and the HTML default `hidden` class
//                on #install-btn) keeps the button hidden.
//                Uninstall is handled automatically: Chrome
//                re-fires beforeinstallprompt on the rider's
//                next visit after they remove the app.
const standalone = window.matchMedia("(display-mode: standalone)").matches;
const isIOS = isIOSDevice();

function setInstallButtonShown(shown) {
    const btn = document.getElementById("install-btn");
    if (btn) btn.classList.toggle("hidden", !shown);
}

function setInstallButtonEnabled(enabled) {
    const btn = document.getElementById("install-btn");
    if (!btn) return;
    btn.disabled = !enabled;
    btn.classList.toggle("is-disabled", !enabled);
}

if (!standalone) {
    window.addEventListener("beforeinstallprompt", (e) => {
        // NOTE: deliberately NOT calling e.preventDefault(). That
        // lets Chrome's native mini-infobar appear (free, one-shot
        // install affordance). We stash the event so the click
        // handler can call prompt() on it, Chrome allows both
        // UIs as long as we eventually call prompt() (which
        // silences the "page must call prompt()" warning).
        deferredInstallPrompt = e;
        setInstallButtonShown(true);
        setInstallButtonEnabled(true);
    });
}

// 'appinstalled' fires regardless of which UI triggered the install
// (mini-infobar, omnibox icon, our button). Hide the install UI in
// this tab so the rider sees immediate feedback that the install
// succeeded.
window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    setInstallButtonShown(false);
});

document.addEventListener("DOMContentLoaded", () => {
    // Wire the install button. The HTML keeps it `hidden` by
    // default; beforeinstallprompt above un-hides it when fired.
    const installBtn = document.getElementById("install-btn");
    if (installBtn) {
        installBtn.addEventListener("click", async () => {
            if (!deferredInstallPrompt) return;
            setInstallButtonEnabled(false);
            deferredInstallPrompt.prompt();
            const result = await deferredInstallPrompt.userChoice;
            if (result.outcome === "accepted") {
                setInstallButtonShown(false);
            }
            // Either way, the BeforeInstallPromptEvent is
            // single-use. Discard it; if Chrome re-fires the event
            // later (its own heuristics) the listener above will
            // re-arm.
            deferredInstallPrompt = null;
        });
    }

    // iOS Safari: show the install row with platform-specific title
    // and help text ("Add to home screen" plus the manual
    // Share-menu path, instead of the Android-side "Install this
    // app" / "Add to your home screen for offline access."). iOS has no
    // programmatic install API - there's no real "install," just a
    // home-screen shortcut - so the wording avoids overclaiming, and
    // the actual flow lives in the browser chrome (Share → Add to
    // Home Screen). The row is tagged .is-static to suppress the
    // tap-target affordance. The icon stays for visual consistency
    // with Android (riders see the same "this is the install
    // option" cue regardless of platform).
    if (isIOS && !standalone) {
        const installBtn = document.getElementById("install-btn");
        if (installBtn) {
            installBtn.classList.add("is-static");
            const title = installBtn.querySelector(".opt-action-title");
            if (title) {
                title.textContent = "Add to home screen";
            }
            const help = installBtn.querySelector(".opt-action-help");
            if (help) {
                // "<Browser>'s Share menu" is bolded as one phrase on
                // purpose. The earlier copy bolded a bare "Share",
                // which read as a reference to something on this
                // page - and the nearest match is our own "Share
                // this map" row directly above, which riders were
                // tapping instead (reported 2026-08-29). Naming the
                // owner inside the emphasized phrase is the whole
                // fix; where the browser keeps that menu (a toolbar
                // button before iOS 26, the three-dots menu after)
                // is a question riders were not actually stuck on.
                // The menu is the browser's own. Chrome and Edge on
                // iOS have had Add to Home Screen in theirs since
                // iOS 16.4, and "Safari's" sent their riders looking
                // for a browser they were not in. Any other browser
                // keeps Safari's name, the one path known to work.
                const ua = navigator.userAgent || "";
                const browser = /CriOS/.test(ua) ? "Chrome"
                    : /EdgiOS/.test(ua) ? "Edge" : "Safari";
                help.innerHTML = `Use <strong>${browser}'s Share menu</strong>, `
                               + "then tap <strong>Add to Home Screen</strong>.";
            }
        }
        setInstallButtonShown(true);
    }
});

// ============================================================
// Map scale (under the brand, only while the rider moves the map)
// ============================================================
// Every screen corner is taken on a phone, so the scale takes no space
// at rest: it fades in when the rider zooms or pans and fades out 2 s
// after the map settles. Always on, bottom center and bottom left were
// the other candidates, and bottom center sits behind the expanded
// routes card on a phone. Only gestures show
// it: programmatic moves carry no originalEvent, so Locate's follow
// recenters and route fly-tos don't flash it mid-ride.
const MAP_SCALE_MAX_PX = 90;
const MAP_SCALE_LINGER_MS = 2000;

// The longest 1-2-5 distance that fits the bar. Imperial runs in feet
// to 2000 ft, then half a mile, then 1-2-5 miles; metric in meters,
// then km. formatDistance rounds a measured distance and would give an
// arbitrary bar length, so the scale picks its own round steps. Numbers
// go through formatCount, though at 90 px even a whole-world view tops
// out at 5000 km, so no scale label ever reaches the grouped range.
function mapScaleStep(metersPerPx) {
    const maxM = metersPerPx * MAP_SCALE_MAX_PX;
    const step = (max) => {
        const p = 10 ** Math.floor(Math.log10(max));
        return [5, 2, 1].map((m) => m * p).find((v) => v <= max);
    };
    const label = (n, unit) => `${formatCount(n)} ${unit}`;
    if (distanceUnits === "km") {
        if (maxM < 1000) {
            const m = step(maxM);
            return { meters: m, label: label(m, "m") };
        }
        const km = step(maxM / 1000);
        return { meters: km * 1000, label: label(km, "km") };
    }
    const maxFt = maxM * 3.28084;
    if (maxFt < 2640) {
        const ft = step(maxFt);
        return { meters: ft / 3.28084, label: label(ft, "ft") };
    }
    const maxMi = maxFt / 5280;
    const mi = maxMi < 1 ? 0.5 : step(maxMi);
    return { meters: mi * 1609.344, label: label(mi, "mi") };
}

function initMapScale() {
    const el = document.getElementById("map-scale");
    if (!el) return;
    let hideTimer = 0;
    let drawn = "";

    const draw = () => {
        const lat = map.getCenter().lat;
        // MapLibre's world is 512 px wide at zoom 0.
        const metersPerPx = 40075016.686 * Math.cos(lat * Math.PI / 180) / (512 * 2 ** map.getZoom());
        const s = mapScaleStep(metersPerPx);
        const w = Math.round(s.meters / metersPerPx);
        const key = `${w}|${s.label}`;
        // A pan almost never changes either, so most frames skip the DOM.
        if (key === drawn) return;
        drawn = key;
        const d = `M4 16v6H${w + 4}v-6`;
        el.innerHTML = `<svg width="${w + 8}" height="26">`
            + `<path class="map-scale-halo" d="${d}"/><path class="map-scale-line" d="${d}"/>`
            + `<text x="4" y="12">${s.label}</text></svg>`;
    };

    map.on("move", (e) => {
        const visible = el.classList.contains("is-visible");
        if (!e.originalEvent) {
            // inertia after a gesture, or a programmatic move while shown
            if (visible) draw();
            return;
        }
        clearTimeout(hideTimer);
        draw();
        if (!visible) {
            // The brand's height varies by map (secondary logos stack
            // under it), so place the scale once per showing.
            const b = document.getElementById("brand")?.getBoundingClientRect();
            el.style.top = b && b.height ? `${Math.round(b.bottom + 8)}px` : "";
            el.classList.add("is-visible");
        }
    });
    map.on("moveend", () => {
        if (!el.classList.contains("is-visible")) return;
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => el.classList.remove("is-visible"), MAP_SCALE_LINGER_MS);
    });
}

// Single distance formatter shared across the whole runtime: off-screen
// indicator pill, Finder route rows, highlight chip, any future
// distance display. Underlying values are always meters; this function
// converts to whatever distanceUnits says ("mi" or "km").
//
//   "mi": feet under 0.5 mi (~2640 ft), then decimal mi up to 10, then
//         integer mi. Feet at the close range matches what off-screen-
//         indicator users in imperial regions expect.
//   "km": meters under 1000, then decimal km up to 10, then integer km.
function formatDistance(meters) {
    if (distanceUnits === "km") {
        if (meters < 1000) return `${Math.round(meters)} m`;
        const km = meters / 1000;
        return km < 10 ? `${km.toFixed(1)} km` : `${formatCount(Math.round(km))} km`;
    }
    // default: mi
    const mi = meters / 1609.344;
    if (mi < 0.5) {
        return `${Math.round(meters * 3.28084)} ft`;
    }
    return mi < 10 ? `${mi.toFixed(1)} mi` : `${formatCount(Math.round(mi))} mi`;
}

// "0.4 of 2.1 mi" for a part and its whole: the unit is said once when
// the two share it, and each keeps its own when formatDistance picked
// different ones ("800 ft of 2.1 mi").
function partOfWhole(partText, wholeText) {
    const unit = wholeText.slice(wholeText.lastIndexOf(" "));
    const part = partText.endsWith(unit) ? partText.slice(0, -unit.length) : partText;
    return `${part} of ${wholeText}`;
}

// English number style for everything the app displays, whatever the
// units: a period for decimals, and a comma for thousands only from five
// digits up ("1000 km", "12,000 km"). Four digits read fine ungrouped.
// Reaches five digits in practice for the off-screen distance to a rider
// on another continent.
function formatCount(n) {
    return Math.abs(n) >= 10000 ? n.toLocaleString("en-US") : String(n);
}

// Every displayed distance re-renders here; the scale and the
// off-screen pill format on their next draw anyway, but a rider who
// just changed units should see the change without moving the map.
function setDistanceUnits(units) {
    if (units !== "mi" && units !== "km") return;
    LS.set("mtb.units", units);
    if (units === distanceUnits) return;
    distanceUnits = units;
    rebuildRoutePanel();
    rebuildFinderList();
    if (highlight && highlight.kind === "route") {
        const r = routeIndex.find((x) => String(x.id) === String(highlight.key));
        const statsEl = document.querySelector("#highlight-chip .highlight-chip-stats");
        if (r && statsEl && statsEl.textContent) statsEl.textContent = routeStatsText(r);
    } else if (highlight && highlight.kind === "rating") {
        refreshRatingChipStats();
    }
    if (_trailPopup && _trailPopupHit) {
        // Rebuild the markup in place rather than re-running
        // openTrailPopup: a full re-open would also re-run showTapLift,
        // which re-lays out the lift through the worker for a change
        // that only touches displayed text. setHTML is a synchronous
        // DOM swap, so there's nothing to flicker, and re-asserting the
        // anchor (itself unchanged) keeps the popup pinned exactly
        // where it was.
        _trailPopup.setHTML(trailPopupHtml(_trailPopupHit, _trailPopupSection))
            .setLngLat(_trailPopupAnchor);
    }
    updateLocationIndicator();
    applyContourUnits();
}

// ============================================================
// Off-screen location indicator
// ============================================================
// Wire the off-screen indicator's click. Called once from init() after
// the GeolocateControl is set up; the indicator element itself is
// pre-rendered in index.html so we can attach the listener at boot
// without waiting for it to first appear.
function attachOffScreenIndicatorHandler() {
    const el = document.getElementById("off-screen-indicator");
    if (!el) return;
    el.addEventListener("click", () => {
        if (!userLocation) return;

        // Dismiss a passing toast (e.g. the beyond-edge explainer
        // from a previous tap). Leaving it up while the user acts
        // reads as "still buggy"; its 4 s timeout would otherwise
        // outlive the click that addressed it. A persistent one stays:
        // the update prompt is shown once per load, so dismissing it
        // here would lose it for the session without a Later or a
        // Reload.
        if (!_toastPersistent) dismissToast();

        // Pan to the cached fix. If userLocation sits at or beyond the
        // edge of panBbox, MapLibre clamps the map center to keep the
        // viewport inside maxBounds, the user ends up at the viewport
        // edge rather than dead center. We detect that post-pan and
        // show a clearer one-shot toast explaining why.
        //
        // trigger() to resume active follow-me tracking is DEFERRED to
        // moveend (below). Calling it here in parallel with flyTo
        // would race the movestart handler: trigger()'s auto-pan
        // fires movestart-with-geolocateSource, the cancel handler
        // map.stop()s, and our flyTo dies as collateral. By the time
        // moveend fires, our flyTo has already completed; trigger()'s
        // initial fitBounds is then the no-op MapLibre wants (we're
        // already at the user) and the cancel handler harmlessly
        // suppresses it.
        //
        // The flight takes half a second, and the rider can do
        // something else inside it: put a finger on the map, or tap
        // the Locate button. Either way the arrival is no longer
        // theirs to get. A drag mid-flight ended in the beyond-edge
        // toast and a re-follow that pulled the map out from under the
        // finger. A Locate tap was worse: its own re-engage ends this
        // flight from inside trigger(), and the trigger() below then
        // ran re-entrantly on a half-updated control and turned Locate
        // off. The press is read from the document, not from map
        // events, so it covers the buttons too and does not depend on
        // the order MapLibre announces things in. userLocation can
        // also go null mid-flight (an out-of-bounds fix).
        //
        // The arrival answers only this flight's own moveend, told
        // apart by the event data flyTo is given below: a second
        // flyTo, or anything else that moves the camera, ends this one
        // first, and a plain once("moveend") took that for the arrival.
        // (A second tap on the arrow is such a press too, and starts
        // its own flight.)
        let interrupted = false;
        const onPress = () => { interrupted = true; };
        const pressEvents = ["pointerdown", "wheel"];
        for (const type of pressEvents) {
            document.addEventListener(type, onPress, { capture: true, passive: true });
        }
        const flight = {};
        const onArrive = (ev) => {
            if (ev.offScreenArrowFlight !== flight) return;
            map.off("moveend", onArrive);
            for (const type of pressEvents) {
                document.removeEventListener(type, onPress, { capture: true });
            }
            if (interrupted || !userLocation) return;
            const pt = map.project(userLocation);
            const cv = map.getCanvas();
            const offScreenAfterPan =
                pt.x < 0 || pt.x > cv.clientWidth ||
                pt.y < 0 || pt.y > cv.clientHeight;
            if (offScreenAfterPan) {
                showToast(
                    `Your location is at or beyond the edge of the ` +
                    `${CONFIG.name} area. The map can't pan further.`);
            }

            // Resume follow-me tracking. We're already at the user's
            // position (the flyTo above just got us there) at the
            // zoom they were browsing at, and the _updateCamera
            // override keeps that zoom for the re-engage ease and
            // every per-fix ease after it. Set the same flags the
            // Locate-button click handler sets for a re-engagement,
            // then trigger() if we're not already active.
            if (geolocateControl) {
                const native = document.querySelector(".maplibregl-ctrl-geolocate");
                const isActive = native && native.classList
                    .contains("maplibregl-ctrl-geolocate-active");
                _locateActivationZoomPending = false;
                _followUserOnGeolocate = true;
                if (!isActive) {
                    geolocateControl.trigger();
                }
            }
        };
        map.on("moveend", onArrive);
        map.flyTo({ center: userLocation, duration: 500 }, { offScreenArrowFlight: flight });
    });
}

// Cached DOM references and cached layout-derived insets for the
// off-screen indicator. updateLocationIndicator is the app's only
// per-frame handler (every pan/zoom frame while Locate is on), so it
// must not query the DOM, rebuild innerHTML, or force layout on the
// common path. The element and its two children are static markup in
// index.html; the refs are resolved once on first use. The insets
// (safe-area bottom + FAB-stack reserve) come from getComputedStyle /
// getBoundingClientRect - both forced-layout reads - and only change
// when the viewport does, so they're cached until the map 'resize'
// event clears them (wired next to scheduleIndicatorUpdate in init).
let _osiRefs = null;    // { el, arrowEl, distEl }
let _osiInsets = null;  // { safeBottom, fabTopReserve }

function updateLocationIndicator() {
    if (!_osiRefs) {
        const el = document.getElementById("off-screen-indicator");
        if (!el) return;
        _osiRefs = {
            el,
            arrowEl: el.querySelector(".off-screen-indicator-arrow"),
            distEl: el.querySelector(".off-screen-indicator-dist"),
        };
        // The base class carries display:none; flex is the shown
        // state. Set it once here - while .hidden is present its
        // !important display:none wins, so this is inert until the
        // first reveal below.
        el.style.display = "flex";
    }
    const { el, arrowEl, distEl } = _osiRefs;
    if (!userLocation || !map) {
        el.classList.add("hidden");
        return;
    }

    const point = map.project(userLocation);
    const canvas = map.getCanvas();
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;

    // Hide the indicator when the dot is actually visible on the
    // canvas. This uses the TRUE canvas bounds (0..w, 0..h), NOT the
    // inset rectangle the clamp uses below: a dot sitting inside the
    // edge margin or under the top FAB reserve is still visible to the
    // rider, so drawing a pointer on top of it is wrong. Matches the
    // off-screen definition used by the post-pan check in
    // attachOffScreenIndicatorHandler. Checked
    // FIRST: it's the overwhelmingly common outcome while riding (dot
    // on screen, nothing to draw), and everything below it costs real
    // work per frame.
    if (point.x >= 0 && point.x <= w &&
        point.y >= 0 && point.y <= h) {
        el.classList.add("hidden");
        return;
    }

    // Inset rectangle the indicator is allowed to occupy. The bottom
    // edge accounts for safe-area-inset-bottom (notch / home bar).
    // The routes panel at bottom-right is corner-localized so the
    // standard 48px edgeMargin keeps the indicator clear. The
    // TOP-RIGHT FAB stack (Locate + Options, plus GPX
    // on event maps) is taller than the edge margin, so its reserve
    // is measured from the live element (+12px buffer) instead of
    // hardcoded: the stack's height varies by build flags, and an
    // indicator under-reserved there clamps under a FAB, which draws
    // above it at z-index 5. The brand at top-left and
    // the highlight chip at top-center are handled by the standard
    // 48px edgeMargin. The stack's contents are fixed after boot
    // (build flags, not runtime toggles), so cache-until-resize
    // can't go stale on it.
    const edgeMargin = 48;
    if (!_osiInsets) {
        const cs = getComputedStyle(document.documentElement);
        const fabStack = document.getElementById("fab-stack-top");
        _osiInsets = {
            safeBottom: parseFloat(cs.getPropertyValue("--safe-bottom")) || 0,
            fabTopReserve: fabStack
                ? fabStack.getBoundingClientRect().bottom + 12
                : edgeMargin,
        };
    }
    const xLeft = edgeMargin;
    const xRight = w - edgeMargin;
    const yTop = Math.max(edgeMargin, _osiInsets.fabTopReserve);
    const yBottom = h - _osiInsets.safeBottom - edgeMargin;

    // Degenerate rectangle (canvas too short for the reserve), skip.
    if (xRight <= xLeft || yBottom <= yTop) {
        el.classList.add("hidden");
        return;
    }

    el.classList.remove("hidden");

    const cx = w / 2;
    const cy = h / 2;
    const angle = Math.atan2(point.y - cy, point.x - cx);

    // Travel from (cx, cy) along the angle until we hit the inset
    // rectangle's nearest edge. For each axis, compute the parametric
    // t at which that edge is crossed; take the minimum positive t.
    // This handles asymmetric margins cleanly (the bottom reserve
    // makes yBottom asymmetric from yTop), unlike the previous
    // half-extent math which assumed equal margins on every side.
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const eps = 1e-6;
    let t = Infinity;
    if (cosA > eps)  t = Math.min(t, (xRight - cx) / cosA);
    if (cosA < -eps) t = Math.min(t, (xLeft  - cx) / cosA);
    if (sinA > eps)  t = Math.min(t, (yBottom - cy) / sinA);
    if (sinA < -eps) t = Math.min(t, (yTop    - cy) / sinA);
    const x = cx + cosA * t;
    const y = cy + sinA * t;

    const degrees = (angle * 180 / Math.PI) + 90;

    // Distance the dot sits BEYOND the screen edge, "how far off-
    // screen", not its distance from the map center. Walk the same
    // center→dot ray out to where it crosses the TRUE viewport edge
    // (0..w, 0..h), unproject that pixel, and measure the ground
    // distance from there to the dot. So a dot just past the edge
    // reads ~0 and grows as it moves further away, independent of the
    // current zoom. (The arrow above is clamped to the inset rectangle
    // for FAB clearance; the distance uses the true edge so the band
    // between them isn't counted as off-screen.)
    let tEdge = Infinity;
    if (cosA > eps)  tEdge = Math.min(tEdge, (w - cx) / cosA);
    if (cosA < -eps) tEdge = Math.min(tEdge, (0 - cx) / cosA);
    if (sinA > eps)  tEdge = Math.min(tEdge, (h - cy) / sinA);
    if (sinA < -eps) tEdge = Math.min(tEdge, (0 - cy) / sinA);
    const edge = map.unproject([cx + cosA * tEdge, cy + sinA * tEdge]);
    const dist = haversineMeters(edge.lng, edge.lat, userLocation[0], userLocation[1]);

    // Per-frame writes only: the arrow SVG and distance pill are
    // static markup in index.html (see the comment there for the
    // mdi:arrow-up-bold choice rationale); this used to be an
    // innerHTML rebuild per frame. The transform and left/top change
    // essentially every frame while panning, so they're written
    // unconditionally; the formatted distance changes rarely (it's
    // rounded), so it's guarded - a textContent write dirties layout
    // even when the string is identical.
    arrowEl.style.transform = `rotate(${degrees}deg)`;
    const distText = formatDistance(dist);
    if (distEl.textContent !== distText) distEl.textContent = distText;
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
}

// ============================================================
// Toast notifications
// ============================================================
// Show a toast. Two forms:
//
//   showToast("message"): transient hint; auto-dismisses after 4s,
//                                    or immediately on any tap/click
//                                    (see _onToastOutsideTap). The
//                                    default for off-screen indicator
//                                    nudges, geolocation errors, copy
//                                    confirmations, etc.
//
//   showToast("message", {         persistent: stays until an action
//       persistent: true,            button (or the auto-✕ fallback) is
//       actions: [...],              tapped. Used for the SW-update
//       onDismiss: fn,               toast (Reload + Later) and any
//   })                               other notice that must be
//                                    acknowledged.
//
// The toast element is rebuilt on each call (not just text-replaced) so
// switching between forms works without stale buttons left behind.
//
// Auto-✕ rules:
//   - Transient toasts (no `persistent`) never get a ✕, they
//     auto-dismiss on the timeout.
//   - Persistent toasts with 0 or 1 explicit actions get an auto-✕ so
//     the rider always has a dismiss path.
//   - Persistent toasts with 2+ explicit actions skip the auto-✕,
//     the caller's secondary action (e.g. "Later") already provides a
//     labeled dismiss; adding ✕ on top would be a redundant third
//     dismiss with an inconsistent visual treatment.
// A persistent toast displaced by a TRANSIENT one is stashed here and
// re-shown once the transient dismisses. There's a single #map-toast
// element, so without this any passing hint (geolocate error, copy
// confirmation, "outside the area" nudge) destroyed the SW-update
// toast's Reload/Later buttons, and since the update check runs once
// per page load, the prompt was gone for the session (a real cost on
// a field device whose "next launch" may be offline). A NEW persistent
// toast replaces the stash, latest persistent wins.
let _displacedPersistentToast = null;
// The shown toast's own state, beside its siblings here rather than as
// expandos on the element (there is only ever the one #map-toast).
let _toastPersistent = false;
let _toastArgs = null;      // [message, opts] of the shown toast
let _toastTimeout = null;   // its pending auto-dismiss

// Tap-anywhere acknowledgment for TRANSIENT toasts: armed while one
// is visible, any pointerdown dismisses it instead of leaving it to
// narrate over the rider's next action for the rest of its 4 s.
// The pointerdown itself is never blocked, so a drag still starts a
// pan and a tap on a real control (Locate FAB, off-screen indicator,
// Routes panel) still acts - those targets are deliberate and
// visible. But a tap on the MAP itself (canvas or a POI marker, both
// live in MapLibre's canvas container) gets its follow-up click
// swallowed: the rider aimed at "anywhere" to acknowledge the toast,
// not at the trail under their finger, and without the swallow the
// same tap also opened a trail/POI popup (field report). Capture
// phase so a handler that stops propagation can't keep the toast
// alive. pointerdown rather than click because a pan is a drag (no
// click event), and any interaction start is acknowledgment enough.
// Persistent toasts are exempt: they exist to hold an explicit
// choice (Reload / Later) and keep their labeled dismiss paths. The
// button guard covers a hypothetical transient-with-actions toast
// (pointer-active via .map-toast-actionable): dismissing on
// pointerdown would hide the button before its own click could land.
let _toastTapArmed = false;

// One-shot capture-phase click suppressor armed by _onToastOutsideTap
// when the dismissing tap lands on the map. Same technique MapLibre
// uses internally to keep a drag's mouseup from becoming a feature
// click (DOM.suppressClick): eat the click before it reaches the
// canvas container. Disarmed by the swallowed click itself, or by the
// next pointerdown for gestures that never produce one (a touch pan),
// so only the dismissing tap is eaten.
let _disarmToastClickSwallow = null;

function _swallowToastDismissClick() {
    if (_disarmToastClickSwallow) _disarmToastClickSwallow();
    const onClick = (ev) => {
        disarm();
        ev.preventDefault();
        ev.stopPropagation();
    };
    const disarm = () => {
        _disarmToastClickSwallow = null;
        document.removeEventListener("click", onClick, true);
        document.removeEventListener("pointerdown", disarm, true);
    };
    _disarmToastClickSwallow = disarm;
    document.addEventListener("click", onClick, true);
    // Registered while the dismissing pointerdown is mid-dispatch;
    // the DOM snapshots each node's listener list before invoking it,
    // so this fires first on the NEXT pointerdown, not this one.
    document.addEventListener("pointerdown", disarm, true);
}

function _onToastOutsideTap(e) {
    const el = document.getElementById("map-toast");
    if (el && el.contains(e.target) && e.target.closest("button")) return;
    if (e.target instanceof Element
        && e.target.closest(".maplibregl-canvas-container")) {
        _swallowToastDismissClick();
    }
    dismissToast();
}

function _armToastOutsideTap() {
    if (_toastTapArmed) return;
    _toastTapArmed = true;
    document.addEventListener("pointerdown", _onToastOutsideTap, true);
}

function _disarmToastOutsideTap() {
    if (!_toastTapArmed) return;
    _toastTapArmed = false;
    document.removeEventListener("pointerdown", _onToastOutsideTap, true);
}

function _restoreDisplacedToast() {
    if (!_displacedPersistentToast) return;
    const [msg, dOpts] = _displacedPersistentToast;
    _displacedPersistentToast = null;
    showToast(msg, dOpts);
}

function showToast(message, opts) {
    opts = opts || {};
    const persistent = !!opts.persistent;
    const actions = Array.isArray(opts.actions) ? opts.actions : [];

    // Ships in index.html, not created here; what its live region
    // does and does not announce is in the comment there.
    const el = document.getElementById("map-toast");
    if (!el) return;
    // Displacement bookkeeping, see _displacedPersistentToast above.
    if (persistent) {
        _displacedPersistentToast = null;
    } else if (_toastPersistent && el.classList.contains("visible")) {
        _displacedPersistentToast = _toastArgs;
    }
    _toastPersistent = persistent;
    _toastArgs = [message, opts];
    // Cancel any pending auto-dismiss from a prior toast call.
    clearTimeout(_toastTimeout);
    _toastTimeout = null;
    // Rebuild contents (clear then construct fresh DOM so the toast
    // never carries stale buttons from a previous persistent call).
    el.textContent = "";
    el.classList.toggle("map-toast-actionable", persistent || actions.length > 0);

    const messageEl = document.createElement("span");
    messageEl.className = "map-toast-message";
    messageEl.textContent = message;
    el.appendChild(messageEl);

    for (const action of actions) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "map-toast-action"
            + (action.primary ? " map-toast-action-primary" : "");
        btn.textContent = action.label;
        btn.addEventListener("click", () => {
            try {
                if (typeof action.onClick === "function") action.onClick();
            } finally {
                // Dismiss after action, caller can re-show if they want
                // a different post-action state (most won't).
                dismissToast();
            }
        });
        el.appendChild(btn);
    }

    // Auto-dismiss "×", only added when persistent AND there's
    // either zero or one explicit action. With 2+ actions the
    // caller has already provided a labeled secondary (e.g.
    // "Later"), so an additional × would be a third dismiss
    // affordance with a different visual treatment, which reads as
    // inconsistent. Single-action persistent toasts still get the ×
    // so the rider isn't trapped with a button they don't want to
    // tap.
    if (persistent && actions.length < 2) {
        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "map-toast-close";
        closeBtn.setAttribute("aria-label", "Dismiss");
        closeBtn.innerHTML =
            '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" '
            + 'stroke="currentColor" stroke-width="2" stroke-linecap="round">'
            + '<line x1="2" y1="2" x2="12" y2="12"/>'
            + '<line x1="12" y1="2" x2="2" y2="12"/></svg>';
        closeBtn.addEventListener("click", () => {
            if (typeof opts.onDismiss === "function") opts.onDismiss();
            dismissToast();
        });
        el.appendChild(closeBtn);
    }

    el.classList.remove("hidden");
    el.classList.add("visible");

    if (!persistent) {
        _armToastOutsideTap();
        _toastTimeout = setTimeout(() => {
            _disarmToastOutsideTap();
            el.classList.remove("visible");
            el.classList.add("hidden");
            // Bring back a persistent toast this transient displaced.
            _restoreDisplacedToast();
        }, 4000);
    } else {
        _disarmToastOutsideTap();
    }
}

// Hide any visible toast immediately. Used by interactions that act on
// the toast's instruction (e.g. tapping the off-screen indicator after
// being told to do so), without this, the user sees their action AND
// the same nagging toast for up to 4 s, which reads as "didn't work".
function dismissToast() {
    const el = document.getElementById("map-toast");
    if (!el) return;
    _disarmToastOutsideTap();
    clearTimeout(_toastTimeout);
    _toastTimeout = null;
    el.classList.remove("visible");
    el.classList.add("hidden");
    // If the dismissed toast was a transient that displaced a
    // persistent one, restore it. Dismissing the persistent itself
    // (action button / ×) finds the stash empty, showToast cleared
    // it when the persistent was displayed.
    _restoreDisplacedToast();
}

// ============================================================
// Start
// ============================================================
init().catch(showMapUnavailable);
