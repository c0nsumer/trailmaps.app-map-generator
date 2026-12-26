// Headless driver for test_event_runtime.py.
//
// Usage: node event_runtime.mjs <url> <chromium-executable>
//
// Drives the built event fixture and prints one JSON object of named
// observations; the pass/fail judgment lives in the Python test. Each
// scenario returns an object whose keys are merged into that output, so
// a new one adds its keys without touching the others. Exit 2 means the
// browser could not launch.

import { chromium } from "playwright-core";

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
const SLUG = "event-fixture";
const GROUPS = ["Infield", "Marshals"];
const out = { errors: [], crashed: {} };

// Opens the map with each group's stored state from `groups` (every group
// on unless a scenario says otherwise) and waits for boot. `addPoints`
// and `addShapes` are extra features appended to pois.geojson and
// event.geojson on their way to the page. `before` gets the page ahead
// of its first navigation.
async function open({ groups = Object.fromEntries(GROUPS.map((g) => [g, true])),
                      addPoints = [], addShapes = [], before = null, path = "",
                      ...contextOpts } = {}) {
  const context = await browser.newContext({
    serviceWorkers: "block", viewport: PHONE, ...contextOpts,
  });
  await context.addInitScript(([slug, states]) => {
    for (const [name, on] of Object.entries(states)) {
      localStorage.setItem(`${slug}.mtb.event.group.${name}`, JSON.stringify(on));
    }
  }, [SLUG, groups]);
  const page = await context.newPage();
  page.on("pageerror", (e) => out.errors.push(String(e && e.message ? e.message : e)));
  for (const [pattern, extra] of [
    [/\/pois\.geojson/, addPoints], [/\/event\.geojson/, addShapes]]) {
    if (!extra.length) continue;
    await page.route(pattern, async (route) => {
      const response = await route.fetch();
      const collection = await response.json();
      collection.features.push(...extra);
      await route.fulfill({ json: collection });
    });
  }
  if (before) await before(page);
  await page.goto(url + path, { waitUntil: "load" });
  await page.waitForFunction(
    () => typeof laneLayer !== "undefined" && laneLayer && map && map.loaded(),
    null, { timeout: 30000 });
  const close = page.locator("#welcome-modal-close");
  if (await close.waitFor({ state: "visible", timeout: 2000 }).then(() => true, () => false)) {
    await close.click();
  }
  await page.waitForTimeout(500);
  return { context, page };
}

const scenarios = [];
const scenario = (name, fn) => scenarios.push([name, fn]);

const point = (lng, lat, props) => ({
  type: "Feature",
  geometry: { type: "Point", coordinates: [lng, lat] },
  properties: { poi_type: "event", name: "", description: "", directions: false, ...props },
});

// Every event marker as drawn. `name` is what a screen reader hears.
const readMarkers = () => eventPoiMarkers.map((m) => {
  const el = m.getElement();
  const label = el.querySelector(".event-poi-marker-label");
  const popup = document.createElement("div");
  popup.append(m.getPopup()._content.cloneNode(true));
  const box = el.getBoundingClientRect();
  const canvas = map.getContainer().getBoundingClientRect();
  const at = map.project(m.getLngLat());
  return {
    name: el.getAttribute("aria-label"),
    className: el.className,
    html: el.innerHTML,
    text: el.textContent,
    hasSvg: !!el.querySelector("svg"),
    glyphPath: el.querySelector("svg path")?.getAttribute("d") ?? null,
    label: label && label.textContent,
    popupTitle: popup.querySelector(".popup-title").textContent,
    mounted: el.isConnected,
    borderColor: getComputedStyle(el).borderTopColor,
    background: getComputedStyle(el).backgroundColor,
    color: getComputedStyle(el).color,
    // The marker's box against its coordinate, in px.
    leftFromPoint: box.left - canvas.left - at.x,
    centerFromPoint: box.top + box.height / 2 - canvas.top - at.y,
    width: box.width,
  };
});

// Types into Search and returns the Places rows it lists.
async function search(page, text) {
  const isOpen = await page.evaluate(
    () => document.getElementById("search-overlay").classList.contains("is-open"));
  if (!isOpen) {
    await page.evaluate(() => document.getElementById("route-panel-search").click());
    await page.waitForTimeout(350);
  }
  await page.fill("#finder-input", text);
  await page.waitForTimeout(350);
  return page.evaluate(() => [...document.querySelectorAll(".finder-row-poi")].map((row) => ({
    name: row.querySelector(".finder-row-name").textContent,
    meta: row.querySelector(".finder-row-meta").textContent,
    glyph: row.querySelector("svg path")?.getAttribute("d") ?? null,
  })));
}
const names = (rows) => rows.map((r) => r.name);

scenario("fixture as built", async () => {
  const { context, page } = await open({ colorScheme: "light" });
  const r = { markers: await page.evaluate(readMarkers) };
  await page.evaluate(() => showColorScheme("dark"));
  await page.waitForTimeout(350);
  r.markersDark = await page.evaluate(readMarkers);
  r.kinds = await page.evaluate(() => Object.fromEntries(
    Object.entries(EVENT_KINDS).map(([kind, { path }]) => [kind, path])));
  r.searchMarshals = names(await search(page, "marshals"));
  r.searchAid = names(await search(page, "aid"));
  r.searchRowGlyphs = Object.fromEntries(
    (await search(page, "")).map((row) => [row.name, row.glyph]));
  await search(page, "first aid");
  await page.locator(".finder-row-poi").first().click();
  await page.waitForTimeout(500);
  r.chipGlyph = await page.evaluate(() =>
    document.querySelector("#highlight-chip .highlight-chip-swatch path")?.getAttribute("d") ?? null);
  await context.close();
  return r;
});

// Points the fixture does not hold: names that repeat, are missing, or
// carry markup.
scenario("awkward names", async () => {
  const { context, page } = await open({ addPoints: [
    point(-83.1825, 42.8018, { name: "ALPHA", kind: "location", group: "Marshals" }),
    point(-83.1826, 42.8019, { kind: "location" }),
    point(-83.1827, 42.8020, { kind: "water" }),
    point(-83.1828, 42.8021, {}),
    point(-83.1829, 42.8022, { name: '<b>Tent</b> & "Co"', kind: "location" }),
    point(-83.1830, 42.8023, { name: '<i>Mess</i>', kind: "food", description: "<u>Hot</u>" }),
    point(-83.1831, 42.8024, { name: "Main", kind: "water" }),
    point(-83.1832, 42.8025, { name: "Main", kind: "toilet" }),
    // The build drops a kind it does not know, so only this driver can
    // show the runtime one. The second is a name every plain object
    // answers to.
    point(-83.1833, 42.8026, { name: "Odd", kind: "banana" }),
    point(-83.1834, 42.8027, { name: "Odder", kind: "constructor" }),
  ] });
  const r = {
    awkwardMarkers: (await page.evaluate(readMarkers)).slice(-10),
    injectedTags: await page.evaluate(() => eventPoiMarkers.filter((m) =>
      m.getElement().querySelector("b, i, u")
        || m.getPopup()._content.querySelector("b, i, u")).length),
    alphaUids: await page.evaluate(() =>
      poiIndex.filter((p) => p.name === "ALPHA").map((p) => p.uid)),
    awkwardRows: await search(page, ""),
    searchWater: names(await search(page, "water")),
  };
  r.alphaRow = await search(page, "alpha");
  await page.locator(".finder-row-poi").first().click();
  await page.waitForTimeout(500);
  r.alphaHighlighted = await page.evaluate(() => _highlightedPois.map((p) => p.uid));
  await context.close();
  return r;
});

const zone = (west, south, east, north, props) => ({
  type: "Feature",
  geometry: { type: "Polygon", coordinates: [[
    [west, south], [east, south], [east, north], [west, north], [west, south]]] },
  properties: { shape: "zone", name: "", color: "", description: "", group: "",
    label_minzoom: 10, ...props },
});
const line = (coordinates, props) => ({
  type: "Feature",
  geometry: { type: "LineString", coordinates },
  properties: { shape: "line", name: "", color: "", group: "", ...props },
});

const SHAPE_LAYERS = ["event-zone-fill", "event-zone-outline", "event-line", "event-zone-label"];

// Moves the camera and waits until everything there has drawn, labels
// placed included.
const lookAt = (page, center, zoom) => page.evaluate(([c, z]) => new Promise((resolve) => {
  map.once("idle", () => resolve());
  map.jumpTo({ center: c, zoom: z });
  map.triggerRepaint();
}), [center, zoom]);

// The zone names on screen, one entry per label drawn.
const zoneLabels = (page) => page.evaluate(() =>
  map.queryRenderedFeatures({ layers: ["event-zone-label"] }).map((f) => f.properties.name));

const settled = (page) => page.evaluate(
  () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

// Clicks the map at a coordinate and returns the popups then open.
async function tap(page, lngLat) {
  const at = await page.evaluate((c) => {
    const box = map.getCanvas().getBoundingClientRect();
    const p = map.project(c);
    return [box.left + p.x, box.top + p.y];
  }, lngLat);
  await page.mouse.click(...at);
  await settled(page);
  return page.evaluate(() => [...document.querySelectorAll(".maplibregl-popup")].map((p) => ({
    className: p.className,
    text: p.textContent,
    title: p.querySelector(".popup-title")?.textContent ?? null,
    tags: p.querySelectorAll("b, i, u, img").length,
  })));
}
const popupText = (popups) => popups.map((p) => p.text).join(" | ");

// The order MapLibre draws in, the lanes' custom layer included, which
// getStyle() leaves out.
const drawOrder = (page) => page.evaluate(() => map.getLayersOrder());

const TENTS = [-83.1827, 42.80085];
const PARKING = [-83.18184, 42.800845];
const LANE = [-83.1827, 42.8002];

scenario("zones and lines", async () => {
  const { context, page } = await open({ colorScheme: "light" });
  const r = { layerOrder: await drawOrder(page) };
  r.laneLayerIndex = r.layerOrder.indexOf(await page.evaluate(() => LANE_LAYER_ID));

  const between = [(TENTS[0] + PARKING[0]) / 2, TENTS[1]];
  await lookAt(page, between, 14);
  r.zoneLabelsAtZ14 = await zoneLabels(page);
  await lookAt(page, between, 17);
  r.zoneLabelsAtZ17 = await zoneLabels(page);
  // The map stops at z18, where a 10 m zone still cannot hold its name,
  // so the limit is lifted to see the small zone's label at all. One
  // look per zone: the phone screen is too narrow for both.
  const maxZoom = await page.evaluate(() => {
    const was = map.getMaxZoom();
    map.setMaxZoom(19);
    return was;
  });
  await lookAt(page, TENTS, 19);
  r.zoneLabelsAtZ19 = await zoneLabels(page);
  await lookAt(page, PARKING, 19);
  r.zoneLabelsAtZ19.push(...await zoneLabels(page));
  await page.evaluate((z) => map.setMaxZoom(z), maxZoom);

  await lookAt(page, PARKING, 18);
  r.zonePopup = popupText(await tap(page, PARKING));
  await page.keyboard.press("Escape");
  await settled(page);
  r.popupsAfterEscape = await page.locator(".maplibregl-popup").count();
  await lookAt(page, LANE, 18);
  r.linePopups = await tap(page, LANE);
  r.linePopup = popupText(r.linePopups);
  // Empty ground closes the card, as it does a trail's.
  r.popupsAfterGroundTap = (await tap(page, [LANE[0], 42.80005])).length;

  const paint = () => page.evaluate((ids) => ({
    ids: ids.filter((id) => map.getLayer(id)),
    line: JSON.stringify(map.getPaintProperty("event-line", "line-color")),
    text: map.getPaintProperty("event-zone-label", "text-color"),
    tokens: mapPaintTokens(),
  }), SHAPE_LAYERS);
  r.shapePaintLight = await paint();
  await page.evaluate(() => showColorScheme("dark"));
  await lookAt(page, TENTS, 18);
  r.shapePaintDark = await paint();
  r.layerOrderDark = await drawOrder(page);
  r.shapesDrawnDark = await page.evaluate((ids) => [...new Set(
    map.queryRenderedFeatures({ layers: ids }).map((f) => f.layer.id))], SHAPE_LAYERS);

  await page.evaluate(() => highlightRoute(Object.keys(CONFIG.routes)[0]));
  r.zoneTextUnderHighlight = await page.evaluate(
    () => map.getPaintProperty("event-zone-label", "text-color"));
  await page.evaluate(() => clearHighlight());

  r.searchZone = names(await search(page, "Team Tents"));
  await context.close();
  return r;
});

// What a tap answers where things overlap, and what a hostile or empty
// name does.
scenario("shape taps", async () => {
  const { context, page } = await open({
    addShapes: [
      zone(-83.1838, 42.7985, -83.1816, 42.8001, { name: "Over the trail" }),
      zone(-83.1860, 42.8000, -83.1855, 42.8005,
        { name: "<b>Tent</b>", description: '<img src="x"> & <u>more</u>' }),
      zone(-83.1860, 42.8010, -83.1855, 42.8015, {}),
      line([[-83.1860, 42.8002], [-83.1855, 42.8002]], { name: "<i>Chute</i>" }),
    ],
    addPoints: [point(-83.1836, 42.7999, { name: "In the zone", kind: "food" })],
  });
  const r = {};
  // About 180 m a side: at this zoom it spans several tiles.
  await lookAt(page, [-83.1827, 42.7993], 17);
  r.bigZoneLabels = await zoneLabels(page);
  // A U: the middle of its bounds is outside it. Its right arm is wider.
  r.uLabelPoint = await page.evaluate(() => zoneLabelPoint(
    [[0, 0], [10, 0], [10, 10], [6, 10], [6, 2], [2, 2], [2, 10], [0, 10], [0, 0]]));
  // The middle of Ridge Run's second leg.
  await lookAt(page, [-83.1825, 42.79975], 18);
  r.trailInZonePopups = await tap(page, [-83.1825, 42.79975]);
  r.zoneBesideTrailPopups = await tap(page, [-83.1825, 42.7994]);
  await lookAt(page, [-83.1836, 42.7999], 18);
  r.markerInZonePopups = await tap(page, [-83.1836, 42.7999]);
  await lookAt(page, [-83.18575, 42.8003], 18);
  r.hostileZonePopups = await tap(page, [-83.18575, 42.8004]);
  r.hostileLinePopups = await tap(page, [-83.18575, 42.8002]);
  await lookAt(page, [-83.18575, 42.80125], 18);
  r.namelessZonePopups = await tap(page, [-83.18575, 42.80125]);
  await context.close();
  return r;
});

const shapeState = (page) => page.evaluate((ids) => ({
  source: !!map.getSource("event-shapes"),
  layers: ids.filter((id) => map.getLayer(id)),
  markers: eventPoiMarkers.length,
  toast: document.getElementById("map-toast").textContent,
}), SHAPE_LAYERS);

scenario("shapes fail to load", async () => {
  const warnings = [];
  const { context, page } = await open({ before: async (p) => {
    p.on("console", (m) => { if (m.type() === "warning") warnings.push(m.text()); });
    await p.route(/\/event\.geojson/, (route) => route.fulfill({ status: 503, body: "" }));
  } });
  await lookAt(page, PARKING, 18);
  const popups = await tap(page, PARKING);
  const r = { shapesFailed: { ...await shapeState(page), popups,
    warned: warnings.some((w) => w.includes("event.geojson")) } };
  await context.close();
  return r;
});

// The same build told it has no shapes, which is what every map without
// an event relation is.
scenario("no shapes", async () => {
  const requests = [];
  let flipped = false;
  const { context, page } = await open({ before: async (p) => {
    p.on("request", (req) => { if (/\/event\.geojson/.test(req.url())) requests.push(req.url()); });
    await p.route(/\/app\.js/, async (route) => {
      const response = await route.fetch();
      const src = await response.text();
      const body = src.replace(/(hasEventShapes["']?\s*:\s*)(true|!0)/, "$1false");
      flipped = body !== src;
      await route.fulfill({ response, body });
    });
  } });
  await lookAt(page, PARKING, 18);
  await page.evaluate(() => {
    window.__queries = 0;
    const real = map.queryRenderedFeatures;
    map.queryRenderedFeatures = function (...args) {
      window.__queries += 1;
      return real.apply(this, args);
    };
  });
  const popups = await tap(page, PARKING);
  const r = { noShapes: { ...await shapeState(page), flipped, requests, popups,
    queries: await page.evaluate(() => window.__queries) } };
  await context.close();
  return r;
});

await Promise.all(scenarios.map(async ([name, fn]) => {
  try {
    Object.assign(out, await fn());
  } catch (err) {
    out.crashed[name] = String(err && err.stack ? err.stack : err).slice(0, 1500);
  }
}));
await browser.close();
console.log(JSON.stringify(out));
