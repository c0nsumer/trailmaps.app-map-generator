// Headless driver for test_runtime_behaviors.py.
//
// Usage: node runtime_behaviors.mjs <url> <chromium-executable>
//
// Each group drives one runtime behavior of the built example map that
// nothing else can check: they all depend on a real browser's events,
// layout, or camera. The script prints one JSON object of named
// observations; the pass/fail judgment lives in the Python test. Exit 2
// means the browser could not launch.

import { chromium } from "playwright-core";

import {
  arrowsAt, arrowsDrawn, arrowsRow, drawnArrows, flipArrowsRow, lanesBuilt,
  unforceArrows,
} from "./lane_arrows.mjs";

const [url, executablePath] = process.argv.slice(2);

let browser;
try {
  browser = await chromium.launch({
    executablePath,
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
  });
} catch (err) {
  console.error(String(err && err.stack ? err.stack : err));
  process.exit(2);
}

const PHONE = { width: 412, height: 915 };
const out = {};

// Opens the map and waits for the trail layer. `welcomed: false` leaves
// the first-visit Welcome modal up. `prepare(page)` runs before the
// first request, for a group that stands in for one of the map's files.
async function open(opts = {}) {
  const { welcomed = true, init, prepare, ...contextOpts } = opts;
  const context = await browser.newContext({
    serviceWorkers: "block", viewport: PHONE, ...contextOpts,
  });
  if (init) await context.addInitScript(init);
  const page = await context.newPage();
  if (prepare) await prepare(page);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e && e.message ? e.message : e)));
  await page.goto(url, { waitUntil: "load" });
  await page.waitForFunction(
    () => typeof laneLayer !== "undefined" && laneLayer && map && map.loaded(),
    null, { timeout: 30000 });
  if (welcomed) {
    const close = page.locator("#welcome-modal-close");
    if (await close.waitFor({ state: "visible", timeout: 2000 }).then(() => true, () => false)) {
      await close.click();
    }
  }
  await page.waitForTimeout(500);
  return { context, page, errors };
}

const settle = (page, ms = 350) => page.waitForTimeout(ms);

// Groups on one lane run in order; the lanes run side by side, which
// keeps the whole file to about twenty seconds. The arrow groups share
// a lane because they time a 500 ms camera flight.
const lanes = { overlays: [], arrow: [], layout: [] };
let lane = "overlays";
function group(name, fn) {
  lanes[lane].push(async () => {
    try {
      out[name] = await fn();
    } catch (err) {
      out[name] = { crashed: String(err && err.stack ? err.stack : err).slice(0, 1500) };
    }
  });
}

// ---- Android Back: a close request on the one CloseWatcher ----------
const overlays = () => ({
  welcome: isWelcomeOpen(),
  about: isAboutOpen(),
  options: document.getElementById("options-overlay").classList.contains("is-open"),
  search: document.getElementById("search-overlay").classList.contains("is-open"),
  watcher: !!_backWatcher,
  query: document.getElementById("finder-input").value,
});
// The system Back gesture reaches the page as a close request.
const back = (page) => page.evaluate(() => {
  if (!_backWatcher) return false;
  _backWatcher.requestClose();
  return true;
});

group("back", async () => {
  const { context, page, errors } = await open({ welcomed: false });
  const r = { hasCloseWatcher: await page.evaluate(() => typeof CloseWatcher === "function") };
  const step = async (name, act) => {
    await act();
    await settle(page);
    r[name] = await page.evaluate(overlays);
  };
  await page.locator("#welcome-modal-close").waitFor({ state: "visible", timeout: 5000 });
  await step("firstVisit", async () => {});
  await step("backOnWelcome", () => back(page));
  r.backWithNothingOpen = await back(page);
  await step("optionsOpen", () => page.click("#toggle-options"));
  await step("backOnOptions", () => back(page));
  await page.click("#toggle-options");
  await settle(page);
  await step("aboutOverOptions", () => page.click("#about-btn"));
  await step("backOnAbout", () => back(page));
  await step("backOnOptionsAgain", () => back(page));
  await page.click("#toggle-options");
  await settle(page);
  await page.click("#about-btn");
  await settle(page);
  await step("escapeOnAbout", () => page.keyboard.press("Escape"));
  await step("escapeOnOptions", () => page.keyboard.press("Escape"));
  await page.evaluate(() => document.getElementById("route-panel-search").click());
  await settle(page);
  await page.fill("#finder-input", "a");
  await page.focus("#finder-input");
  await step("escapeOnQuery", () => page.keyboard.press("Escape"));
  await step("escapeOnSearch", () => page.keyboard.press("Escape"));
  await page.evaluate(() => document.getElementById("route-panel-search").click());
  await settle(page);
  await page.fill("#finder-input", "a");
  await step("backOnSearchWithQuery", () => back(page));
  await page.click("#toggle-options");
  await settle(page);
  await step("closeButton", () => page.click("#options-close"));
  r.errors = errors;
  await context.close();
  return r;
});

// A browser without CloseWatcher keeps Escape working and never throws.
group("backWithoutCloseWatcher", async () => {
  const { context, page, errors } = await open({
    init: () => { delete window.CloseWatcher; },
  });
  const r = {};
  await page.click("#toggle-options");
  await settle(page);
  await page.click("#about-btn");
  await settle(page);
  await page.keyboard.press("Escape");
  await settle(page);
  r.escapeOnAbout = await page.evaluate(overlays);
  await page.keyboard.press("Escape");
  await settle(page);
  r.escapeOnOptions = await page.evaluate(overlays);
  r.errors = errors;
  await context.close();
  return r;
});

// ---- Marker dim cache vs a light/dark switch -------------------------
lane = "layout";
// Every dim-target part of every mounted marker, as
// "which part | inline value | computed value".
const markerParts = () => {
  const parts = [];
  for (const [type, arr] of Object.entries(POI_MARKER_ARRAYS)) {
    const spec = MARKER_DIM_TARGETS[type];
    if (!spec) continue;
    arr.forEach((m, i) => {
      const root = m.getElement();
      if (!root.isConnected) return;
      for (const { sel, props } of spec) {
        const el = sel ? root.querySelector(sel) : root;
        if (!el) continue;
        const cs = getComputedStyle(el);
        for (const p of props) parts.push(`${type}#${i} ${sel || "root"} ${p} | ${el.style[p]} | ${cs[p]}`);
      }
    });
  }
  return parts;
};

group("markerDim", async () => {
  const { context, page, errors } = await open({ colorScheme: "light" });
  // The example's markers wear the same colors in both schemes, so
  // nothing could strand. This stands in for the parts that do differ
  // on real maps (feature and hub labels).
  // Added through the CSSOM: the page's CSP refuses an injected <style>.
  await page.evaluate(() => {
    [...document.styleSheets].find((sheet) => sheet.href).insertRule(
      '[data-color-scheme="dark"] .trail-marker { color: rgb(200, 220, 240); }');
  });
  const snap = async () => { await settle(page, 700); return page.evaluate(markerParts); };
  const differing = (a, b) => a.filter((x, i) => x !== b[i]);
  const routeId = await page.evaluate(() => [...visibleRoutes].find((id) => isRouteMode(id)));
  const light = await snap();
  await page.evaluate((id) => highlightRoute(id), routeId);
  const lightDimmed = await snap();
  await page.evaluate(() => clearHighlight());
  await page.evaluate(() => showColorScheme("dark"));
  const dark = await snap();
  await page.evaluate((id) => highlightRoute(id), routeId);
  const darkDimmed = await snap();
  // The switch that used to strand dark-scheme colors on dimmed parts.
  await page.evaluate(() => showColorScheme("light"));
  const lightDimmedAfterSwitch = await snap();
  await page.evaluate(() => clearHighlight());
  const lightAfter = await snap();
  await page.evaluate(() => showColorScheme("dark"));
  const darkAfter = await snap();
  await context.close();
  return {
    parts: light.length,
    schemeChanges: differing(light, dark).length,
    dimChanges: differing(dark, darkDimmed).length,
    dimStranded: differing(lightDimmed, lightDimmedAfterSwitch).slice(0, 4),
    lightStranded: differing(light, lightAfter).slice(0, 4),
    darkStranded: differing(dark, darkAfter).slice(0, 4),
    errors,
  };
});

// ---- Off-screen arrow flight -----------------------------------------
lane = "arrow";
const locate = () => {
  const toast = document.getElementById("map-toast");
  const p = userLocation ? map.project(userLocation) : null;
  const c = map.getCanvas();
  return {
    following: !!document.querySelector(".maplibregl-ctrl-geolocate-active"),
    toast: toast.classList.contains("visible") ? toast.innerText.trim().slice(0, 80) : null,
    distPx: p ? Math.round(Math.hypot(p.x - c.clientWidth / 2, p.y - c.clientHeight / 2)) : null,
    arrowShown: !document.getElementById("off-screen-indicator").classList.contains("hidden"),
  };
};

// Locate on, then the map browsed away so the arrow shows.
async function awayFromTheDot() {
  const o = await open({ permissions: ["geolocation"] });
  const c = await o.page.evaluate(() => map.getCenter());
  await o.context.setGeolocation({ latitude: c.lat, longitude: c.lng });
  await o.page.click("#toggle-locate");
  await o.page.waitForFunction(() => !!userLocation, null, { timeout: 15000 });
  await settle(o.page, 1500);
  await o.page.evaluate(() => map.jumpTo({
    center: [userLocation[0] + 0.02, userLocation[1] + 0.012], zoom: 15.5,
  }));
  await settle(o.page, 1200);
  return o;
}

group("arrowArrives", async () => {
  const { context, page, errors } = await awayFromTheDot();
  const before = await page.evaluate(locate);
  await page.click("#off-screen-indicator");
  await settle(page, 1500);
  const after = await page.evaluate(locate);
  await context.close();
  return { before, after, errors };
});

group("arrowDragMidFlight", async () => {
  const { context, page, errors } = await awayFromTheDot();
  await page.click("#off-screen-indicator");
  await settle(page, 150);
  await page.mouse.move(206, 500);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) {
    await page.mouse.move(206 - i * 15, 500 + i * 10);
    await settle(page, 16);
  }
  await page.mouse.up();
  await settle(page, 1500);
  const after = await page.evaluate(locate);
  await context.close();
  return { after, errors };
});

group("arrowThenLocateButton", async () => {
  const { context, page, errors } = await awayFromTheDot();
  await page.click("#off-screen-indicator");
  await settle(page, 120);
  await page.click("#toggle-locate");
  await settle(page, 1800);
  const after = await page.evaluate(locate);
  await context.close();
  return { after, errors };
});

group("arrowDoubleTap", async () => {
  const { context, page, errors } = await awayFromTheDot();
  await page.click("#off-screen-indicator");
  await settle(page, 60);
  // Dispatched in the page: the arrow hides before a second real click
  // could be aimed at it.
  const landed = await page.evaluate(() => {
    const el = document.getElementById("off-screen-indicator");
    if (el.classList.contains("hidden")) return false;
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    el.click();
    return true;
  });
  await settle(page, 200);
  const mid = await page.evaluate(locate);
  await settle(page, 1500);
  const after = await page.evaluate(locate);
  await context.close();
  return { landed, mid, after, errors };
});

// ---- Search in a very short window -----------------------------------
lane = "layout";
// Chromium on Android resizes the layout viewport for the keyboard
// (interactive-widget=resizes-content), so a shorter viewport stands in
// for one. The heights here are a guess at a small keyboard, not a
// measured phone: they hold the layout rules in place at 160 to 170 px.
group("searchShortWindow", async () => {
  const r = {};
  for (const [w, h, keyboard] of [[844, 390, 220], [740, 360, 200]]) {
    const { context, page, errors } = await open({
      viewport: { width: w, height: h }, hasTouch: true, isMobile: true,
    });
    await page.evaluate(() => document.getElementById("route-panel-search").click());
    await settle(page, 500);
    const chipRow = await page.evaluate(() => {
      const row = document.getElementById("search-filters");
      return { scrollHeight: row.scrollHeight, clientHeight: row.clientHeight };
    });
    await page.setViewportSize({ width: w, height: h - keyboard });
    await settle(page, 400);
    const m = await page.evaluate(() => {
      const list = document.getElementById("finder-list").getBoundingClientRect();
      const panel = document.querySelector(".search-overlay-panel").getBoundingClientRect();
      const top = Math.max(list.top, panel.top);
      const bottom = Math.min(list.bottom, panel.bottom, innerHeight);
      const rows = [...document.querySelectorAll('#finder-list [role="option"]')]
        .map((e) => e.getBoundingClientRect());
      return {
        viewportHeight: innerHeight,
        panelTop: Math.round(panel.top),
        panelBottom: Math.round(panel.bottom),
        rows: rows.length,
        rowsFullyVisible: rows.filter((x) => x.top >= top - 0.5 && x.bottom <= bottom + 0.5).length,
      };
    });
    r[`${w}x${h}`] = { chipRow, ...m, errors };
    await context.close();
  }
  return r;
});

// ---- Toast close button tap area -------------------------------------
group("toastClose", async () => {
  const { context, page, errors } = await open();
  await page.evaluate(() => showToast("Updated map available.", {
    persistent: true,
    actions: [{ label: "Reload", primary: true, onClick: () => { window.__acted = true; } }],
    onDismiss: () => { window.__dismissed = true; },
  }));
  await settle(page, 400);
  const box = await page.evaluate(() => {
    const r = document.querySelector(".map-toast-close").getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  });
  const cx = (box.left + box.right) / 2;
  const hit = (x, y) => page.evaluate(([px, py]) => {
    const e = document.elementFromPoint(px, py);
    if (!e) return null;
    if (e.closest(".map-toast-close")) return "close";
    return e.closest(".map-toast-action") ? "action" : "other";
  }, [x, y]);
  const r = {
    drawnHeight: Math.round(box.bottom - box.top),
    above: await hit(cx, box.top - 10),
    below: await hit(cx, box.bottom + 10),
    actionEdge: await page.evaluate(() => {
      const a = document.querySelector(".map-toast-action").getBoundingClientRect();
      const e = document.elementFromPoint(a.right - 2, (a.top + a.bottom) / 2);
      return e && e.closest(".map-toast-action") ? "action" : "other";
    }),
  };
  await page.mouse.click(cx, box.top - 9);
  await settle(page, 300);
  r.dismissedByTapAbove = await page.evaluate(() => window.__dismissed === true && !window.__acted);
  r.errors = errors;
  await context.close();
  return r;
});

// ---- The basemap's ground and the dash casing rule --------------------
// The ground solver runs in the page against a census written here, so
// the check does not depend on the example map's own colors.
group("ground", async () => {
  const { context, page, errors } = await open();
  const r = await page.evaluate(() => {
    const solve = (census, routes, fallback) => {
      CONFIG.trailCensus = census;
      for (const id of Object.keys(CONFIG.routes)) delete CONFIG.routes[id];
      Object.assign(CONFIG.routes, routes);
      CONFIG.defaultTrailColor = fallback;
      _groundTrailColors = null;
      const res = {};
      for (const scheme of ["light", "dark"]) {
        delete _basemapGrounds[scheme];
        const g = basemapGround(scheme);
        const neutral = BASEMAP_NEUTRAL[scheme];
        res[scheme] = { night: g.night };
        for (const k of ["earth", "wood", "water"]) {
          res[scheme][k] = _groundPasses(_groundRgb(g[k]), _groundRgb(neutral[k]));
        }
      }
      return res;
    };
    const oneColor = (c) => [{ routes: { 1: 100 }, ratings: {}, unrated: 0 },
      { 1: { name: "A", colour: c, colorBy: "route" } }, "#808080"];
    const svg = (cap) => routeSwatchEl(
      { color: "#00f", dashed: [2, 2], dashCap: cap }, "x").outerHTML;
    const dashOf = (d, g, cap) => /stroke-dasharray="([^"]+)"/.exec(routeSwatchEl(
      { color: "#000", dashed: [d, g], dashCap: cap }, "x").outerHTML)[1];
    const order = map.getStyle().layers.map((l) => l.id);
    // The label blocker: where it sits, what it rides, and that a way
    // no visible route draws carries no row of boxes.
    const owners = () => computeTrailsSourceData().features
      .filter((f) => f.properties.chevron_owner);
    const drawn = owners();
    const routeIds = Object.keys(CONFIG.routes);
    const block = {
      below: order[order.indexOf("route-label-block") - 1],
      above: order[order.indexOf("route-label-block") + 1],
      image: map.hasImage("route-label-block"),
      opacity: map.getPaintProperty("route-label-block", "icon-opacity"),
      spacing: map.getLayoutProperty("route-label-block", "symbol-spacing"),
      owners: drawn.length,
      lanesMin: Math.min(...drawn.map((f) => f.properties.lanes)),
      counts: [wayLaneCount([]), wayLaneCount(routeIds.slice(0, 1)),
        wayLaneCount(routeIds.slice(0, 2))],
      modes: routeIds.slice(0, 2).map((id) => isRouteMode(id)),
    };
    for (const id of routeIds) visibleRoutes.delete(id);
    block.ownersHidden = owners().length;
    for (const id of routeIds) visibleRoutes.add(id);
    return {
      block,
      // Near-black passes on open ground at full night strength and on
      // no dark woods or water: the neutral fallback must hold.
      nearBlack: solve(...oneColor("#0a0a0a")),
      white: solve(...oneColor("#ffffff")),
      green: solve(...oneColor("#75B555")),
      translucent: solve(...oneColor("rgba(10, 10, 10, 0.5)")),
      empty: solve({ routes: {}, ratings: {}, unrated: 0 }, {}, "#808080"),
      missing: solve(undefined, {}, "#808080"),
      parsed: [_groundRgb("#abc"), _groundRgb("navy"), _groundRgb("rgb(1, 2, 3)"),
        _groundRgb("#ff000080"), _groundRgb("not-a-color"), _groundRgb("")],
      bare: [[0, 2, "round"], [1, 1, "butt"], [0.5, 0.5, "butt"], [2, 2, "round"],
        [1, 1.5, "round"], [4, 1, "square"], [4, 2, "square"]]
        .map(([d, g, cap]) => dashDrawsBare([d, g], cap)),
      swatchCaps: ["butt", "square", "round"].map((c) => /stroke-linecap="(\w+)"/.exec(svg(c))[1]),
      shore: ((l) => ({ type: l.type, filter: JSON.stringify(l.filter) }))(map.getLayer("water_shore")),
      waterOutline: map.getStyle().layers.find((x) => x.id === "water").paint["fill-outline-color"] ?? null,
      restricted: ((ls) => {
        const at = (id) => ls.findIndex((x) => x.id === id);
        const marks = (id) => ({ overRoads: at(id) > at("roads_minor"), type: ls[at(id)].type,
          filter: JSON.stringify(ls[at(id)].filter), text: ls[at(id)].layout["text-field"] });
        return {
          path: marks("roads_other_restricted"), road: marks("roads_minor_restricted"),
          note: JSON.stringify(ls[at("roads_labels_minor")].layout["text-field"]),
          hidesWithRoute: [BASEMAP_RESTRICTED_MARKS_LAYER, BASEMAP_RESTRICTED_ROAD_MARKS_LAYER]
            .every((id) => BASEMAP_GENERATED_LINE_LAYERS.includes(id)),
        };
      })(map.getStyle().layers),
      waterFilter: JSON.stringify(map.getStyle().layers.find((x) => x.id === "water").filter),
      buildings: ((ls) => {
        const i = ls.findIndex((x) => x.id === "buildings");
        const stops = (v) => v.filter((_, n) => n >= 3 && n % 2 === 1);
        return {
          colorZooms: stops(ls[i].paint["fill-color"]),
          opacity: ls[i].paint["fill-opacity"].slice(3),
          next: ls[i + 1].id, edgeType: ls[i + 1].type, edgeFrom: ls[i + 1].minzoom,
          edgeFilter: JSON.stringify(ls[i + 1].filter) === JSON.stringify(ls[i].filter),
        };
      })(map.getStyle().layers),
      shoreWidths: ["water_shore", "water_river_shore", "water_stream_shore"].map((id) =>
        map.getStyle().layers.find((x) => x.id === id).paint["line-width"][4]),
      streamEdge: ((l) => ({ opacity: JSON.stringify(l.paint["line-opacity"]), cap: l.layout["line-cap"],
        minzoom: l.minzoom, filter: JSON.stringify(l.filter) }))(
        map.getStyle().layers.find((x) => x.id === "water_stream_shore")),
      streamFilter: JSON.stringify(map.getStyle().layers.find((x) => x.id === "water_stream").filter),
      streamWidths: ["water_stream", "water_stream_shore"].map((id) => [14, 15, 18].map((z) => {
        const l = map.getStyle().layers.find((x) => x.id === id);
        const w = l.paint[id === "water_stream" ? "line-width" : "line-gap-width"];
        return w[w.indexOf(z) + 1];
      })),
      markerSwatches: [undefined, "12", ""].map((label) => {
        const el = document.createElement("span");
        poiSwatchContent(el, "trail_marker", label);
        return [el.classList.contains("is-labeled"), el.classList.contains("is-unlabeled")];
      }),
      swatchDashes: [[4, 2, "butt"], [2, 2, "butt"], [1, 1, "butt"], [3, 2, "round"],
        [0, 1.5, "round"]].map((a) => dashOf(...a)),
      order: ["earth_grain", "hillshade", "contour-lines", "water_river_shore",
        "water_stream_shore", "water_shore", "water_stream", "water_river", "water"]
        .map((id) => order.indexOf(id)),
    };
  });
  r.errors = errors;
  await context.close();
  return r;
});

// ---- The stack around the lanes ---------------------------------------
// The example map clips no relation, so it has no continuation arrows.
// They are part of the stack, so this group gives the map one clipped
// end, at a vertex of one of its own trails.
async function withClipEndpoint(page) {
  await page.route("**/app.js*", async (route) => {
    const response = await route.fetch();
    const body = (await response.text())
      .replace(/("hasClipEndpoints":\s*)false/, "$1true");
    await route.fulfill({ response, body });
  });
  await page.route("**/clip_endpoints.geojson*", async (route) => {
    const trails = await (await route.fetch({ url: new URL("trails.geojson", url).href })).json();
    const trail = trails.features.find((f) => f.geometry.type === "LineString");
    const id = trail.properties.route_id;
    await route.fulfill({ json: {
      type: "FeatureCollection",
      features: [{
        type: "Feature",
        properties: { route_ids: [id], route_ids_str: `|${id}|`, bearing: 0 },
        geometry: { type: "Point", coordinates: trail.geometry.coordinates[0] },
      }],
    } });
  });
}

// Puts the lanes back in the way a WebGL context restore does.
const rebuildLanes = () => {
  map.removeLayer(LANE_LAYER_ID);
  laneLayer = null;
  laneSwapPending = true;
  addLaneLayer();
};

group("laneStack", async () => {
  const { context, page, errors } = await open({
    prepare: withClipEndpoint, colorScheme: "light",
  });
  // getLayersOrder, not getStyle: the lanes are a custom layer, which
  // the serialized style leaves out.
  const order = () => page.evaluate(() => map.getLayersOrder());
  const scheme = async (name) => {
    await page.evaluate((s) => applyColorScheme(s), name);
    await settle(page);
    return order();
  };
  const r = { boot: await order(), schemeSwitch: await scheme("dark") };
  await page.evaluate(rebuildLanes);
  r.rebuilt = await order();
  r.rebuiltSchemeSwitch = await scheme("light");
  r.errors = errors;
  await context.close();
  return r;
});

group("wayFacts", async () => {
  const { context, page, errors } = await open();
  const r = await page.evaluate(() => ({
    schedules: Object.keys(CONFIG.directionSchedules),
    scheduled: laneGraph.edges.map((e) => e.properties.sched_routes ?? null),
  }));
  r.errors = errors;
  await context.close();
  return r;
});

// ---- The direction arrows on the lanes -------------------------------
// One-way trails, some of them shared, around the south trailhead.
const ONE_WAY_VIEW = [[-83.1705, 42.8015], 16];
const SHARING_ROUTE = "2363202";
// The whole park, for what the closer view leaves outside its build.
const PARK_VIEW = [[-83.165, 42.803], 14];

// The mapped lines an arrow may follow. The build has already turned a
// oneway=-1 way around, so each runs the way it is ridden.
const trailLines = (page) => page.evaluate(() => routesData.features.map(({ geometry, properties: p }) => ({
  line: geometry.coordinates, oneway: p.oneway === "yes", route: p.route_id })));

// The longest run of each drawn one-way way that is wholly on screen, as
// [lng, lat] points and its length in pixels.
const oneWayStretches = (page) => page.evaluate(() => {
  const { clientWidth: w, clientHeight: h } = map.getCanvas();
  const inset = 20;
  return routesData.features.filter(({ properties: p }) => p.oneway === "yes"
    && [p.route_id, ...wayParents(p)].some((id) => visibleRoutes.has(String(id)))
  ).map(({ geometry }) => {
    let best = { line: [], px: 0 }, run = null, last = null;
    for (const at of geometry.coordinates) {
      const q = map.project(at);
      const inside = q.x > inset && q.x < w - inset && q.y > inset && q.y < h - inset;
      if (!inside) { run = null; continue; }
      if (run) {
        run.line.push(at);
        run.px += Math.hypot(q.x - last.x, q.y - last.y);
      } else {
        run = { line: [at], px: 0 };
      }
      last = q;
      if (run.px > best.px) best = run;
    }
    return best;
  });
});

group("laneArrows", async () => {
  const { context, page, errors } = await open({ prepare: unforceArrows, colorScheme: "light" });
  const r = { row: await arrowsRow(page) };
  r.on = await arrowsAt(page, ...ONE_WAY_VIEW);
  r.lines = await trailLines(page);
  r.drawn = await arrowsDrawn(page);
  r.stretches = await oneWayStretches(page);
  await flipArrowsRow(page);
  r.off = await drawnArrows(page);
  await page.evaluate(rebuildLanes);
  await lanesBuilt(page);
  r.rebuiltOff = await drawnArrows(page);
  // The jump, in the same task, ends the camera's flight to the route
  // before it starts, so every count is of one view.
  const highlightInPlace = () => page.evaluate(([id, [center, zoom]]) => {
    highlightRoute(id);
    map.jumpTo({ center, zoom });
  }, [SHARING_ROUTE, ONE_WAY_VIEW]);
  await highlightInPlace();
  r.highlightedOff = {
    options: await page.evaluate(() => laneArrowOptions()), arrows: await drawnArrows(page),
  };
  await page.evaluate(() => clearHighlight());
  await flipArrowsRow(page);
  r.onAgain = await drawnArrows(page);
  await highlightInPlace();
  r.highlighted = await drawnArrows(page);
  await page.evaluate(() => clearHighlight());
  r.cleared = await drawnArrows(page);
  await page.evaluate(rebuildLanes);
  await lanesBuilt(page);
  r.rebuilt = await drawnArrows(page);
  // A write that storage refuses (private browsing, a full quota) must
  // not leave the row saying one thing and the map another.
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new Error("full"); }; });
  await flipArrowsRow(page);
  r.offUnsaved = await drawnArrows(page);
  await flipArrowsRow(page);
  await arrowsAt(page, ...PARK_VIEW);
  r.drawnPark = await arrowsDrawn(page);
  r.stretchesPark = await oneWayStretches(page);
  r.errors = errors;
  await context.close();
  return r;
});

// With a route highlighted, arrows show on that route's lanes
// alone, a tapped trail's included. So a popup changes no arrows: a trail
// of the route keeps its own, and any other trail gets none.
const ONE_WAY_ROUTE = "2363204";

group("tappedArrows", async () => {
  const { context, page, errors } = await open();
  const r = { before: await arrowsAt(page, ...ONE_WAY_VIEW, ONE_WAY_ROUTE) };
  r.lines = await trailLines(page);
  r.drawn = await arrowsDrawn(page);
  // The middle of a one-way lane, where no marker or button covers it, on
  // a trail that route `id` rides or on one that it never touches.
  const laneOf = (id, onRoute) => page.evaluate(([id, on]) => {
    const canvas = map.getCanvas();
    const box = canvas.getBoundingClientRect();
    const ridden = new Set(laneGraph.edges.filter((e) => e.routes.includes(id))
      .map((e) => e.properties.trail_name));
    for (const f of laneLayer.laneFeatures().features) {
      const { route, oneway, trail_name: trail } = f.properties;
      if (oneway !== "yes" || !trail) continue;
      if (on ? route !== id : ridden.has(trail)) continue;
      const c = f.geometry.coordinates;
      const p = map.project(c[Math.floor(c.length / 2)]);
      const x = box.left + p.x, y = box.top + p.y;
      if (document.elementFromPoint(x, y) === canvas) return [x, y];
    }
    return null;
  }, [id, onRoute]);
  const tap = async (id, onRoute) => {
    await page.mouse.click(...await laneOf(id, onRoute));
    await page.waitForFunction(() => !!_trailPopup, null, { timeout: 5000 });
  };
  const state = () => page.evaluate(() => ({
    oneWay: !!document.querySelector(".popup-oneway"),
    lifted: tapLiftEdgeIds().length,
    highlighted: highlight && highlight.key,
  }));
  await tap(ONE_WAY_ROUTE, true);
  r.open = { ...await state(), arrows: await drawnArrows(page) };
  await page.evaluate(() => closeTrailPopup());
  r.closed = { ...await state(), arrows: await drawnArrows(page) };
  r.beforeOffRoute = await arrowsAt(page, ...ONE_WAY_VIEW, SHARING_ROUTE);
  await tap(SHARING_ROUTE, false);
  r.offRoute = { ...await state(), arrows: await drawnArrows(page) };
  r.errors = errors;
  await context.close();
  return r;
});

group("arrowState", async () => {
  const { context, page, errors } = await open({ colorScheme: "light" });
  const r = { row: await arrowsRow(page) };
  // What reaches the plugin, beside what the app would hand it.
  await page.evaluate(() => {
    window.__set = [];
    const setArrows = laneLayer.setArrows.bind(laneLayer);
    laneLayer.setArrows = (options) => { window.__set.push(options); setArrows(options); };
  });
  const options = () => page.evaluate(() => laneArrowOptions());
  r.light = await options();
  await page.evaluate(() => showColorScheme("dark"));
  r.dark = await options();
  r.handedOver = await page.evaluate(() => window.__set.at(-1) ?? null);
  Object.assign(r, await page.evaluate(() => {
    const ask = (oneway, scheduled = "7", drawn = 1) => stretchArrowsFor({
      routes: ["1"], direction: new Map([["1", 1]]), drawn, coords: [],
      properties: { oneway, sched_routes: scheduled },
    });
    const all = () => ({
      yes: ask("yes"), reversible: ask("reversible"), none: ask(""), no: ask("no"),
      second: ask("yes", "5,7"), other: ask("reversible", "77"), unscheduled: ask("yes", ""),
      reversibleUnscheduled: ask("reversible", ""),
      against: ask("yes", "7", -1), disagreeing: ask("yes", "7", null),
    });
    const saved = reverseRoutesToday;
    reverseRoutesToday = new Set();
    const ordinary = all();
    reverseRoutesToday = new Set(["7"]);
    const reversed = all();
    reverseRoutesToday = saved;
    // The day tick, over a schedule that reverses every day.
    let handed = [];
    const setArrowsFor = laneLayer.setArrowsFor.bind(laneLayer);
    laneLayer.setArrowsFor = (fn) => { handed.push(fn === stretchArrowsFor); setArrowsFor(fn); };
    CONFIG.directionSchedules = { 7: { reverse_days: ["even_days", "odd_days"] } };
    recheckReverseRoutes();
    recheckReverseRoutes();
    const tick = { handed, today: [...reverseRoutesToday] };
    const layer = laneLayer;
    laneLayer = null;
    CONFIG.directionSchedules = {};
    recheckReverseRoutes();
    tick.withoutLanes = [...reverseRoutesToday];
    laneLayer = layer;
    // The selection: asked again when the lifted route changes, and not
    // for a sync that changes only the dim or the bright trail.
    const count = (act) => { handed = []; act(); return handed; };
    const [first, second] = [...visibleRoutes].filter(isRouteMode);
    const selection = {
      lifted: count(() => highlightRoute(first)),
      sameAgain: count(() => syncLaneHighlight()),
      other: count(() => highlightRoute(second)),
      cleared: count(() => clearHighlight()),
    };
    return { ordinary, reversed, tick, selection };
  }));
  // The same tick over a real one-way trail, with the lanes drawing.
  r.realDay = { before: await arrowsAt(page, ...ONE_WAY_VIEW) };
  Object.assign(r.realDay, await page.evaluate(() => {
    // Every one-way trail turns: a lone one would cut its route's row of
    // arrows in three and change their number.
    const oneWay = laneGraph.edges.filter((e) => e.properties.oneway === "yes");
    for (const e of oneWay) e.properties.sched_routes = "9";
    const ask = () => oneWay.map((e) => stretchArrowsFor(e));
    const along = oneWay.map((e) => e.drawn);
    const ordinary = ask();
    CONFIG.directionSchedules = { 9: { reverse_days: ["even_days", "odd_days"] } };
    recheckReverseRoutes();
    return { along, ordinary, reversed: ask() };
  }));
  r.realDay.after = await drawnArrows(page);
  r.errors = errors;
  await context.close();
  return r;
});

// The rule alone, over made-up stretches: the example map has few of
// these cases. The expected answers are in the Python test.
group("decideStretchArrows", async () => {
  const { context, page, errors } = await open();
  const rows = await page.evaluate(() => {
    const R = (id, ride, counts = true, rated = false) => ({ id, ride, counts, rated });
    const sel = (...ids) => new Set(ids);
    const table = {
      "bare one-way trail": [1, [], null],
      "one-way trail, three ordinary routes": [1, [R("a", null), R("b", null), R("c", null)], null],
      "one-way trail reversed today": [-1, [R("a", null)], null],
      "two-way trail, ordinary routes": [0, [R("a", null), R("b", null)], null],
      "directed alone": [0, [R("a", 1)], null],
      "directed against coordinates": [0, [R("a", -1)], null],
      "three directed agree": [0, [R("a", 1), R("b", 1), R("c", 1)], null],
      "two directed oppose": [0, [R("a", 1), R("b", -1)], null],
      "out and back at rest": [0, [R("a", 0)], null],
      "four out and back at rest": [0, [R("a", 0), R("b", 0), R("c", 0), R("d", 0)], null],
      "directed with ordinary company": [0, [R("a", 1), R("b", null)], null],
      "event: ordinary company not featured": [0, [R("a", 1), R("b", null, false)], null],
      "directed against a one-way trail, rest": [1, [R("a", -1)], null],
      "directed against a one-way trail, selected": [1, [R("a", -1)], sel("a")],
      "one selected, out and back": [0, [R("a", 0), R("b", 0), R("c", 0), R("d", 0)], sel("a")],
      "one selected, one way, with opposing company": [0, [R("a", 1), R("b", -1)], sel("a")],
      "selected, does not count at rest": [0, [R("a", 1, false)], sel("a")],
      "unrated lanes selected, one-way trail": [1, [R("", null), R("b", null)], sel("")],
      "ordinary selected, two-way trail": [0, [R("a", null)], sel("a")],
      "ordinary selected, one-way trail": [1, [R("a", null), R("b", null)], sel("a")],
      "selection not on this stretch": [1, [R("a", null)], sel("z")],
      "two selected agree": [0, [R("a", 1), R("b", 1)], sel("a", "b")],
      "two selected, one out and back": [0, [R("a", 0), R("b", 1)], sel("a", "b")],
      // The fourth argument says the map is an event map.
      "event: course against the trail": [1, [R("a", -1)], null, true],
      "event: course against a trail reversed today": [-1, [R("a", 1)], null, true],
      "event: two courses against the trail": [1, [R("a", -1), R("b", -1)], null, true],
      "event: courses disagree on a one-way trail": [1, [R("a", -1), R("b", 1)], null, true],
      "event: course out and back on a one-way trail": [1, [R("a", 0)], null, true],
      "event: one against, one out and back": [1, [R("a", -1), R("b", 0)], null, true],
      "event: course with the trail": [1, [R("a", 1)], null, true],
      "event: course against, undirected featured company":
        [1, [R("b", null), R("a", -1)], null, true],
      "event: route against that is not featured": [1, [R("a", -1, false)], null, true],
      "event: no directed route on a one-way trail": [1, [R("a", null), R("b", null)], null, true],
      "event: bare one-way trail": [1, [], null, true],
      "event: courses oppose on a two-way trail": [0, [R("a", 1), R("b", -1)], null, true],
      "regular map: directed against the trail, undirected company":
        [1, [R("b", null), R("a", -1)], null, false],
      "event: course against, selected": [1, [R("a", -1), R("b", null)], sel("a"), true],
      "event: company of a course against, selected":
        [1, [R("a", -1), R("b", null)], sel("b"), true],
      "event: rating selected beside a course against":
        [1, [R("", null, true, true), R("a", -1)], sel(""), true],
      "event: two undirected selected, course against":
        [1, [R("a", -1), R("b", null), R("c", null)], sel("b", "c"), true],
      "event: undirected selected, not featured, course against":
        [1, [R("a", -1), R("b", null, false)], sel("b"), true],
      "event: undirected selected, courses disagree":
        [1, [R("a", -1), R("b", null), R("c", 1)], sel("b"), true],
      "event: undirected selected, course out and back":
        [1, [R("a", 0), R("b", null)], sel("b"), true],
      "event: undirected selected, route against is not featured":
        [1, [R("a", -1, false), R("b", null)], sel("b"), true],
      "event: undirected selected, two-way trail": [0, [R("a", -1), R("b", null)], sel("b"), true],
      "event: directed selected against the other courses":
        [1, [R("a", -1), R("b", 1, false)], sel("b"), true],
      "event: directed and undirected selected, course against":
        [1, [R("a", -1), R("b", null)], sel("a", "b"), true],
      "regular map: undirected selected, directed against":
        [1, [R("a", -1), R("b", null)], sel("b"), false],
    };
    return Object.fromEntries(Object.entries(table).map(
      ([name, args]) => [name, decideStretchArrows(...args)]));
  });
  await context.close();
  return { rows, errors };
});

await Promise.all(Object.values(lanes).map(async (groups) => {
  for (const run of groups) await run();
}));
await browser.close();
console.log(JSON.stringify(out));
