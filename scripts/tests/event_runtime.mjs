// Headless driver for test_event_runtime.py.
//
// Usage: node event_runtime.mjs <url> <chromium-executable> <example-url>
//          <mixed-url> <reversible-url> <inline-url> <custom-url>
//          <inline-oneway-url> <one-color-url>
//
// Drives the built event fixture (and, for the riding order and the
// arrows, the example event, a map of its trails in mixed color modes, a
// map of two reversible ways, an event of inline routes, and a map with
// custom routes) and prints one JSON object of named
// observations; the pass/fail judgment lives in the Python test. Each
// scenario returns an object whose keys are merged into that output, so
// a new one adds its keys without touching the others. Exit 2 means the
// browser could not launch.

import { chromium } from "playwright-core";

import {
  arrowsAt, arrowsDrawn, arrowsRow, drawnArrows, flipArrowsRow, unforceArrows,
} from "./lane_arrows.mjs";

const [url, executablePath, exampleUrl, mixedUrl, reversibleUrl, inlineUrl, customUrl, inlineOnewayUrl,
  oneColorUrl] = process.argv.slice(2);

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
const GROUPS = ["infield", "course"];
const out = { errors: [], crashed: {} };

const booted = (page) => page.waitForFunction(
  () => typeof laneLayer !== "undefined" && laneLayer && map && map.loaded() && poiIndex.length > 0,
  null, { timeout: 30000 });

// Opens the map with each group's stored state from `groups` (every group
// on unless a scenario says otherwise) and waits for boot. `addPoints`
// and `addShapes` are extra features appended to pois.geojson and
// event.geojson on their way to the page, and `keep` drops the features of
// either file it returns false for. `eventGroups` replaces the list the
// build wrote into CONFIG. `before` gets the page ahead of its first
// navigation.
async function open({ groups = Object.fromEntries(GROUPS.map((g) => [g, true])),
                      addPoints = [], addShapes = [], keep = null,
                      eventGroups = null, before = null, path = "",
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
    if (!extra.length && !keep) continue;
    await page.route(pattern, async (route) => {
      const response = await route.fetch();
      const collection = await response.json();
      if (keep) collection.features = collection.features.filter((f) => keep(f.properties));
      collection.features.push(...extra);
      await route.fulfill({ json: collection });
    });
  }
  if (eventGroups) {
    await page.route(/\/app\.js/, async (route) => {
      const response = await route.fetch();
      const src = await response.text();
      const list = /(eventGroups["']?\s*:\s*)\[[^\]]*\]/;
      if (!list.test(src)) throw new Error("no eventGroups in the built app.js");
      await route.fulfill({ response,
        body: src.replace(list, (_, key) => key + JSON.stringify(eventGroups)) });
    });
  }
  if (before) await before(page);
  await page.goto(url + path, { waitUntil: "load" });
  await booted(page);
  // Every context is a first visit, so the modal always comes. A bounded
  // wait here could give up before a slow machine showed it, and the modal
  // would then swallow the scenario's clicks.
  await page.locator("#welcome-modal-close").click();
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
  if (m.getPopup()) popup.append(m.getPopup()._content.cloneNode(true));
  const box = el.getBoundingClientRect();
  const canvas = map.getContainer().getBoundingClientRect();
  const at = map.project(m.getLngLat());
  return {
    name: el.getAttribute("aria-label"),
    className: el.className,
    html: el.innerHTML,
    text: el.textContent,
    hasSvg: !!el.querySelector("svg"),
    glyphFill: el.querySelector("svg")?.getAttribute("fill") ?? null,
    glyphPath: el.querySelector("svg path")?.getAttribute("d") ?? null,
    label: label && label.textContent,
    popupTitle: popup.querySelector(".popup-title")?.textContent ?? null,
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
    await page.waitForFunction(
      () => document.getElementById("search-overlay").classList.contains("is-open"));
  }
  // The list is rebuilt inside the input event, so there is nothing to
  // wait for after it.
  await page.fill("#finder-input", text);
  return page.evaluate(() => [...document.querySelectorAll(".finder-row-poi")].map((row) => ({
    name: row.querySelector(".finder-row-name").textContent,
    meta: row.querySelector(".finder-row-meta").textContent,
    glyph: row.querySelector("svg path")?.getAttribute("d") ?? null,
    fill: getComputedStyle(row.querySelector(".layer-swatch")).backgroundColor,
    ink: getComputedStyle(row.querySelector(".layer-swatch")).color,
    edge: getComputedStyle(row.querySelector(".layer-swatch")).borderTopColor,
    label: row.querySelector(".layer-swatch").textContent,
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
  r.searchAid = names(await search(page, "aid"));
  const allRows = await search(page, "");
  r.searchRowGlyphs = Object.fromEntries(allRows.map((row) => [row.name, row.glyph]));
  r.searchRowFills = Object.fromEntries(allRows.map((row) => [row.name, row.fill]));
  await search(page, "first aid");
  await page.locator(".finder-row-poi").first().click();
  r.chipGlyph = await page.locator("#highlight-chip .highlight-chip-swatch path")
    .first().getAttribute("d");
  await context.close();
  return r;
});

// Picks the Search row for `text` and reads what the pick shows of the
// point's color: the row and the chip.
async function pick(page, text) {
  const [row] = await search(page, text);
  await page.locator(".finder-row-poi").first().click();
  // The chip of this pick, not the one the last pick left.
  await page.waitForFunction(
    (name) => document.getElementById("highlight-chip").textContent.includes(name), row.name);
  return { row, ...await page.evaluate(() => {
    const chip = getComputedStyle(
      document.querySelector("#highlight-chip .highlight-chip-swatch"));
    return {
      chipFill: chip.backgroundColor,
      chipInk: chip.color,
      chipEdge: chip.borderTopColor,
      chipLabel: document.querySelector("#highlight-chip .highlight-chip-swatch").textContent,
    };
  }) };
}

// A colored point of each shape, its group off, then one without a color.
scenario("a point's own color", async () => {
  const { context, page } = await open({
    colorScheme: "light", groups: { infield: false, course: false } });
  const r = {};
  for (const [key, text] of [["pale", "toilets"], ["post", "bravo"], ["plain", "alpha"],
    ["chip", "first aid"]]) {
    r[key] = await pick(page, text);
  }
  await context.close();
  return { ownColor: r };
});

// Opens a marker's card and reads its edge strip and its text.
const readCard = (page, name) => page.evaluate((n) => {
  const marker = [...eventPoiMarkers, ...parkingMarkers]
    .find((m) => m.getElement().getAttribute("aria-label").endsWith(n));
  if (!marker.getPopup()) return null;
  marker.togglePopup();
  const content = marker.getPopup().getElement().querySelector(".maplibregl-popup-content");
  const strip = getComputedStyle(content, "::before");
  const card = {
    strip: strip.content === "none" ? null : strip.backgroundColor,
    stripWidth: strip.width,
    paddingLeft: getComputedStyle(content).paddingLeft,
    description: content.querySelector(".popup-description")?.textContent ?? null,
  };
  marker.togglePopup();
  return card;
}, name);

// The strip on point cards, in both schemes, next to a parking card and a
// zone card, and on a card Search opens for a point of an off group.
scenario("the strip on a point's card", async () => {
  const blue = { color: "#2E6FD9", text_color: "#fff", description: "Cold" };
  const { context, page } = await open({
    colorScheme: "light", groups: { infield: false }, addPoints: [
      point(-83.1825, 42.8018, { name: "Plain card", description: "Cold" }),
      point(-83.1826, 42.8019, { name: "Own card", ...blue }),
      point(-83.1827, 42.8020, { name: "Post card", kind: "post", ...blue }),
      point(-83.1828, 42.8021, { name: "Hidden card", group: "infield", ...blue }),
      point(-83.1829, 42.8022, { name: "Blank", description: " \n " }),
      point(-83.1830, 42.8023, { name: "Drive", description: "  ", directions: true }),
      point(-83.1831, 42.8024, { poi_type: "parking", name: "Lot" }),
    ] });
  const r = {};
  for (const scheme of ["light", "dark"]) {
    if (scheme === "dark") {
      await page.evaluate(() => showColorScheme("dark"));
      await page.waitForTimeout(350);
    }
    const cards = {};
    for (const name of ["Plain card", "Own card", "Post card", "Blank", "Drive", "Lot"]) {
      cards[name] = await readCard(page, name);
    }
    r[scheme] = cards;
  }
  r.zoneStrip = await page.evaluate(() => {
    openEventShapePopup({ name: "Zone", group: "" }, map.getCenter());
    const strip = getComputedStyle(
      document.querySelector(".maplibregl-popup-content"), "::before").content;
    closeTrailPopup();
    return strip;
  });
  await search(page, "hidden card");
  await page.locator(".finder-row-poi").first().click();
  await page.waitForSelector(".popup-event-poi");
  r.searched = await page.evaluate(() => getComputedStyle(
    document.querySelector(".popup-event-poi .maplibregl-popup-content"),
    "::before").backgroundColor);
  await context.close();
  return { strips: r };
});

scenario("the example's colored point", async () => {
  const { context, page } = await openRide(exampleUrl);
  const r = { exampleMarkers: await page.evaluate(readMarkers) };
  await context.close();
  return r;
});

// Which points open a card, on the example: "Aid 1" has a description,
// "Parking" (nameless) has directions=yes, and "Food Trucks" has neither.
scenario("cards only with something to say", async () => {
  const { context, page } = await openRide(exampleUrl);
  const at = (name) => page.evaluate((n) => eventPoiMarkers
    .find((m) => m.getElement().getAttribute("aria-label") === n).getLngLat().toArray(), name);
  const r = {};
  for (const [key, name] of [["described", "Aid 1"], ["directed", "Parking"],
                             ["silent", "Food Trucks"]]) {
    const lngLat = await at(name);
    await lookAt(page, lngLat, 17);
    const element = await page.evaluate((n) => {
      const el = eventPoiMarkers.map((m) => m.getElement())
        .find((e) => e.getAttribute("aria-label") === n);
      const style = getComputedStyle(el);
      return { role: el.getAttribute("role"), tabindex: el.getAttribute("tabindex"),
        cursor: style.cursor, pointerEvents: style.pointerEvents };
    }, name);
    const popups = await tap(page, lngLat);
    r[key] = { ...element, titles: popups.map((p) => p.title),
      text: popupText(popups) };
    await page.keyboard.press("Escape");
    await settled(page);
  }
  // Spectator Parking, well inside the zone.
  const zoneAt = await page.evaluate(() => {
    const f = eventShapesData.features.find((s) => s.properties.name === "Spectator Parking");
    const ring = f.geometry.coordinates[0].slice(0, -1);
    return [0, 1].map((i) => ring.reduce((sum, c) => sum + c[i], 0) / ring.length);
  });
  await lookAt(page, zoneAt, 17);
  r.zoneTitles = (await tap(page, zoneAt)).map((p) => p.title);
  await page.keyboard.press("Escape");
  await settled(page);

  // A Search pick of the silent point: outlined, and no card once the
  // camera has arrived and the pulse, which a card waits for, is over.
  await search(page, "food trucks");
  await page.locator(".finder-row-poi").first().click();
  await page.waitForFunction(() => _highlightedPois.length > 0);
  await page.waitForTimeout(2600);
  r.silentPick = await page.evaluate(() => ({
    outlined: [...document.querySelectorAll(".is-poi-highlighted")]
      .map((el) => el.getAttribute("aria-label")),
    popups: document.querySelectorAll(".maplibregl-popup").length,
  }));
  await context.close();
  return { cards: r };
});

// Points the fixture does not hold: names that repeat, are missing, or
// carry markup.
scenario("awkward names", async () => {
  const { context, page } = await open({ addPoints: [
    point(-83.1825, 42.8018, { name: "ALPHA", kind: "post", group: "course" }),
    point(-83.1826, 42.8019, { kind: "post" }),
    point(-83.1827, 42.8020, { kind: "water", description: "Cold" }),
    point(-83.1828, 42.8021, { description: "Bare" }),
    point(-83.1829, 42.8022,
      { name: '<b>Tent</b> & "Co"', kind: "post", description: "Dry" }),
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
        || m.getPopup()?._content.querySelector("b, i, u")).length),
    alphaUids: await page.evaluate(() =>
      poiIndex.filter((p) => p.name === "ALPHA").map((p) => p.uid)),
    awkwardRows: await search(page, ""),
    searchWater: names(await search(page, "water")),
  };
  r.alphaRow = await search(page, "alpha");
  await page.locator(".finder-row-poi").first().click();
  await page.waitForFunction(() => _highlightedPois.length > 0);
  r.alphaHighlighted = await page.evaluate(() => _highlightedPois.map((p) => p.uid));
  await context.close();
  return r;
});

// The infield and the course in Search: the type line, what each group's
// name finds, the row for each whole group, and same-named points that
// differ in kind or in group.
scenario("groups in search", async () => {
  const { context, page } = await open({ addPoints: [
    point(-83.1825, 42.8018, { name: "Coin", kind: "token" }),
    point(-83.1826, 42.8019, { name: "Feed", kind: "aid" }),
    point(-83.1827, 42.8020, { name: "Odd", kind: "banana" }),
    point(-83.1828, 42.8021, { name: "Twin", kind: "lap" }),
    point(-83.1829, 42.8022, { name: "Twin", kind: "info" }),
    // Tags that overrule their kind's group, and one with no kind to.
    point(-83.1830, 42.8023, { name: "Far Loo", kind: "toilet", group: "course" }),
    point(-83.1831, 42.8024, { name: "Jug", kind: "water", group: "infield" }),
    point(-83.1832, 42.8025, { name: "Jug", kind: "water", group: "infield" }),
    point(-83.1833, 42.8026, { name: "Jug", kind: "water" }),
    point(-83.1834, 42.8027, { name: "Stage", group: "infield" }),
    point(-83.1835, 42.8028, { group: "infield" }),
  ] });
  const rows = async (text) => {
    await search(page, text);
    return page.evaluate(() => [...document.querySelectorAll(".finder-row-poi")].map((row) => ({
      name: row.querySelector(".finder-row-name").textContent,
      meta: row.querySelector(".finder-row-meta").textContent,
      uid: row.dataset.poiUid,
      members: row.dataset.poiUid.startsWith("poi:")
        ? poiIndex.filter((p) => p.uid === row.dataset.poiUid).map((p) => [p.name, p.kind, p.group])
        : poiRefMembers(row.dataset.poiUid).map((p) => [p.name, p.kind, p.group]),
    })));
  };
  const r = { all: await rows(""), course: await rows("course"),
    onCourse: await rows("On Course"), infield: await rows("infield"),
    event: await rows("event marker"), jug: await rows("jug") };
  // The course row, picked and then opened again from its own link.
  await rows("course");
  await page.locator(".finder-row-poi-group").first().click();
  await page.waitForFunction(() => _highlightedPois.length > 0);
  const picked = () => page.evaluate(() => ({
    names: _highlightedPois.map((p) => p.name).sort(),
    chip: document.getElementById("highlight-chip").textContent,
  }));
  r.pickedCourse = await picked();
  const ref = await page.evaluate(() => _poiHighlightRef);
  await page.evaluate(() => clearPoiHighlight());
  await page.evaluate((h) => highlightPoiByRef(h), ref);
  r.reopenedCourse = await picked();
  // A link made when every event point was one category.
  r.oldCategory = await page.evaluate(() => [
    poiRefMembers("category:event").length,
    poiIndex.filter((p) => p.type === "event").length]);
  await context.close();
  return { groupSearch: r };
});

const zone = (west, south, east, north, props) => ({
  type: "Feature",
  geometry: { type: "Polygon", coordinates: [[
    [west, south], [east, south], [east, north], [west, north], [west, south]]] },
  properties: { shape: "zone", name: "", color: "", description: "", group: "infield",
    label_minzoom: 10, ...props },
});
const line = (coordinates, props) => ({
  type: "Feature",
  geometry: { type: "LineString", coordinates },
  properties: { shape: "line", name: "", color: "", group: "infield", ...props },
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
    raceDayRow: !!p.querySelector(".popup-race-day"),
    stripedSwatches: p.querySelectorAll(".popup-route-swatch.is-striped").length,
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

  // The mouse cursor over a line, over empty ground, and with the
  // button held over the line (the start of a drag).
  const hover = async (lngLat) => {
    const at = await page.evaluate((c) => {
      const box = map.getCanvas().getBoundingClientRect();
      const p = map.project(c);
      return [box.left + p.x, box.top + p.y];
    }, lngLat);
    await page.mouse.move(at[0] + 1, at[1] + 1);
    await page.mouse.move(...at);
    return page.evaluate(() => map.getCanvas().style.cursor);
  };
  r.cursorOverLine = await hover(LANE);
  r.cursorOverGround = await hover([LANE[0], 42.80005]);
  await hover(LANE);
  await page.mouse.down();
  r.cursorWhileHeld = await hover(LANE);
  await page.mouse.up();
  r.cursorAfterRelease = await hover(LANE);
  await page.keyboard.press("Escape");
  await settled(page);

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
      zone(-83.1838, 42.7985, -83.1816, 42.8001, { name: "Over the trail", description: "Spectators" }),
      zone(-83.1860, 42.8000, -83.1855, 42.8005,
        { name: "<b>Tent</b>", description: '<img src="x"> & <u>more</u>' }),
      zone(-83.1860, 42.8010, -83.1855, 42.8015, { name: "Quiet" }),
      line([[-83.1860, 42.8002], [-83.1855, 42.8002]], { name: "<i>Chute</i>" }),
    ],
    addPoints: [point(-83.1836, 42.7999,
      { name: "In the zone", kind: "food", description: "Lunch" })],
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
  r.nameOnlyZonePopups = await tap(page, [-83.18575, 42.80125]);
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

// Everything a group controls, read in one look at the infield.
const INFIELD = [(TENTS[0] + PARKING[0]) / 2, TENTS[1]];
async function groupState(page) {
  await lookAt(page, INFIELD, 17);
  return page.evaluate(() => {
    const drawn = (layer) => [...new Set(
      map.queryRenderedFeatures({ layers: [layer] }).map((f) => f.properties.name))].sort();
    const groupRows = [...document.querySelectorAll('[id^="toggle-event-group-"]')];
    const of = (selector) => groupRows.map((row) => row.querySelector(selector));
    return {
      mounted: eventPoiMarkers.map((m) => m.getElement())
        .filter((el) => el.isConnected).map((el) => el.getAttribute("aria-label")).sort(),
      zonesRendered: drawn("event-zone-fill"),
      outlinesRendered: drawn("event-zone-outline"),
      zoneLabels: drawn("event-zone-label"),
      linesRendered: drawn("event-line"),
      sections: [...document.querySelectorAll("#options-overlay .opt-section-title")]
        .map((el) => el.textContent),
      placesRowIds: [...document.getElementById("toggle-markers").closest(".opt-section")
        .querySelectorAll(".opt-row")].map((el) => el.id),
      placesTitle: document.getElementById("toggle-markers").closest(".opt-section")
        .querySelector(".opt-section-title").textContent,
      rows: of(".opt-toggle-row-label").map((el) => el.textContent),
      on: of(".opt-toggle-pill").map((el) => el.getAttribute("aria-checked")),
      pillLabels: of(".opt-toggle-pill").map((el) => el.getAttribute("aria-label")),
      swatches: of(".layer-swatch").map((el) => ({
        first: el.parentElement.firstElementChild === el,
        glyph: el.querySelector("svg path")?.getAttribute("d") ?? null,
        fill: getComputedStyle(el).backgroundColor,
        ink: getComputedStyle(el).color,
        slash: getComputedStyle(el, "::after").content !== "none",
      })),
      stored: Object.fromEntries(Object.entries(localStorage)
        .filter(([key]) => key.includes(".mtb.event."))),
      hash: location.hash,
    };
  });
}
const mountedNames = (page) => page.evaluate(() => eventPoiMarkers.map((m) => m.getElement())
  .filter((el) => el.isConnected).map((el) => el.getAttribute("aria-label")).sort());

const setOptions = (page, open) => page.evaluate((want) => {
  const overlay = document.getElementById("options-overlay");
  if (overlay.classList.contains("is-open") !== want) {
    document.getElementById(want ? "toggle-options" : "options-close").click();
  }
}, open);
const groupRow = (page, name) => page.locator('[id^="toggle-event-group-"]')
  .filter({ has: page.getByText(name, { exact: true }) });

// Flips a group the way a rider does: the row's own text, or the pill
// from the keyboard.
async function flipGroup(page, name, { keyboard = false } = {}) {
  await setOptions(page, true);
  const row = groupRow(page, name);
  if (keyboard) {
    await row.locator(".opt-toggle-pill").focus();
    await page.keyboard.press("Space");
  } else {
    await row.locator(".opt-toggle-row-label").click();
  }
  await setOptions(page, false);
}

async function reload(page) {
  await page.reload({ waitUntil: "load" });
  await booted(page);
}

scenario("groups: first visit, toggles", async () => {
  const { context, page } = await open({ groups: {} });
  const r = { firstVisit: await groupState(page) };
  await flipGroup(page, "On Course");
  r.afterToggle = await groupState(page);
  await flipGroup(page, "On Course");
  await flipGroup(page, "Infield", { keyboard: true });
  await reload(page);
  r.afterToggleAndReload = await groupState(page);
  await context.close();
  return r;
});

// What the fixture lacks: a group whose points share a kind, or a kind and
// a color, and one with no point.
scenario("groups: swatches", async () => {
  const blue = { kind: "aid", color: "#2E6FD9", text_color: "#FFFFFF" };
  const r = { groupSwatches: {} };
  for (const [key, options] of Object.entries({
    mixed: {},
    posts: { keep: (p) => p.kind === "post" || p.shape },
    aid: { keep: (p) => p.shape,
      addPoints: [point(-83.1826, 42.8014, blue), point(-83.1820, 42.8018, blue)] },
  })) {
    const { context, page } = await open({ groups: {}, ...options });
    const { rows, swatches } = await groupState(page);
    r.groupSwatches[key] = Object.fromEntries(rows.map((name, i) => [name, swatches[i]]));
    r.groupGlyphs = await page.evaluate(() => EVENT_GROUP_GLYPHS);
    await context.close();
  }
  return r;
});

scenario("groups: one off", async () => {
  const { context, page } = await open({ groups: {}, colorScheme: "light" });
  await lookAt(page, PARKING, 18);
  const r = { popupsBeforeInfieldOff: await tap(page, PARKING) };
  await flipGroup(page, "Infield");
  r.popupsAfterInfieldOff = await page.locator(".maplibregl-popup").count();
  r.infieldOff = await groupState(page);
  await lookAt(page, PARKING, 18);
  r.infieldOffTaps = [...await tap(page, PARKING), ...await tap(page, LANE)];
  await page.evaluate(() => showColorScheme("dark"));
  r.infieldOffDark = await groupState(page);
  // A rebuild that lost some of the layers.
  r.layersRestored = await page.evaluate((ids) => {
    for (const id of ["event-zone-fill", "event-line", "event-zone-label"]) map.removeLayer(id);
    addEventShapeLayers();
    return ids.filter((id) => map.getLayer(id));
  }, SHAPE_LAYERS);
  r.infieldOffRestored = await groupState(page);
  await flipGroup(page, "Infield");
  r.infieldBackOn = await groupState(page);
  await context.close();
  return r;
});

// The course is off; ALPHA is one of its points. Each round picks it and
// clears it another way.
scenario("groups: search pick", async () => {
  const { context, page } = await open({ groups: { course: false },
    addShapes: [zone(-83.1826, 42.8014, -83.1820, 42.8018, { name: "Far Tent", group: "course" })] });
  const pick = async (text) => {
    await search(page, text);
    await page.locator(".finder-row-poi").first().click();
    await page.waitForFunction(
      (name) => _highlightedPois[0]?.name.toLowerCase() === name, text);
  };
  const r = { searchPick: { mountedAfter: {} } };
  const s = r.searchPick;
  await pick("alpha");
  s.mountedWhilePicked = await mountedNames(page);
  const look = await groupState(page);
  s.zonesWhilePicked = look.zonesRendered;
  s.onWhilePicked = look.on;
  await page.locator("#highlight-chip").click();
  s.mountedAfterClear = await mountedNames(page);
  s.zonesAfterClear = (await groupState(page)).zonesRendered;
  await pick("alpha");
  // The first press closes the info card if it has opened by now.
  for (let i = 0; i < 3 && await page.evaluate(() => _highlightedPois.length > 0); i++) {
    await page.keyboard.press("Escape");
  }
  s.mountedAfter.escape = await mountedNames(page);
  await pick("alpha");
  await pick("first aid");
  s.mountedAfter.anotherPoint = await mountedNames(page);
  await pick("alpha");
  await page.evaluate(() => highlightRoute(Object.keys(CONFIG.routes)[0]));
  s.mountedAfter.route = await mountedNames(page);
  await page.evaluate(() => clearHighlight());
  // Flipping the row under a pick: off keeps the picked point until the
  // pick clears, on outlives it.
  await pick("alpha");
  await flipGroup(page, "On Course");
  await flipGroup(page, "On Course");
  s.mountedOffUnderPick = await mountedNames(page);
  await flipGroup(page, "On Course");
  await page.evaluate(() => clearHighlight());
  s.mountedOnOutlivesPick = await mountedNames(page);
  await flipGroup(page, "On Course");
  s.mountedOffAgain = await mountedNames(page);
  await context.close();

  // A pick alone, with no row touched, stores nothing.
  const fresh = await open({ groups: { course: false } });
  await search(fresh.page, "alpha");
  await fresh.page.locator(".finder-row-poi").first().click();
  await fresh.page.waitForFunction(() => _highlightedPois.length > 0);
  s.shareHash = await fresh.page.evaluate(() => new URL(buildShareUrl()).hash);
  await fresh.page.evaluate(() => clearHighlight());
  s.storedAfter = (await groupState(fresh.page)).stored;
  await fresh.context.close();
  return r;
});

// A link from when a link could name groups, on a map where the rider
// turned one of them off, with a stored choice for a group that is gone.
scenario("groups: an old link", async () => {
  const errors = [];
  const { context, page } = await open({ groups: { Gone: true, infield: false },
    path: "#groups=Gone,%E0%A4%A,Infield&share=15/42.8/-83.18",
    before: (p) => p.on("pageerror", (e) => errors.push(String(e))) });
  const r = { oldGroupsLink: { ...await groupState(page), errors, unavailable: await page.evaluate(
    () => !!document.getElementById("map-unavailable")) } };
  await context.close();
  return r;
});

// The receiving side of a link to one point of a group that is off
// there.
scenario("groups: a shared pick", async () => {
  const sender = await open({ groups: {} });
  await search(sender.page, "alpha");
  await sender.page.locator(".finder-row-poi").first().click();
  await sender.page.waitForFunction(() => _highlightedPois.length > 0);
  const hash = await sender.page.evaluate(() => new URL(buildShareUrl()).hash);
  await sender.context.close();

  const { context, page } = await open({ groups: { course: false }, path: hash });
  await page.waitForFunction(() => _highlightedPois.length > 0);
  const r = {
    path: hash,
    picked: await page.evaluate(() => _highlightedPois.map((p) => p.name)),
    mountedWhilePicked: await mountedNames(page),
  };
  await page.locator("#highlight-chip").click();
  await page.waitForFunction(() => _highlightedPois.length === 0);
  r.mountedAfterClear = await mountedNames(page);
  const { on, stored } = await groupState(page);
  await context.close();
  return { sharedPick: { ...r, on, stored } };
});

// An index.html with no Places section for the rows, with this app.js.
scenario("groups: no Places section", async () => {
  const { context, page } = await open({ groups: {}, before: (p) => p.route(
    (u) => u.pathname === "/", async (route) => {
      const response = await route.fetch();
      const src = await response.text();
      const places = src.split(/(?=<section)/).find((s) => /id="?toggle-markers/.test(s));
      if (!places) throw new Error("no Places section in the built index.html");
      const body = src.replace(places.slice(0, places.indexOf("</section>") + 10), "");
      await route.fulfill({ response, body });
    }) });
  const r = { noPlaces: {
    mounted: await mountedNames(page),
    ...await page.evaluate(() => ({
      places: !!document.getElementById("toggle-markers"),
      rows: document.querySelectorAll('[id^="toggle-event-group-"]').length,
      // init() catches a throw at boot and shows this card instead.
      unavailable: !!document.getElementById("map-unavailable"),
    })),
  } };
  // Taps are wired after the rows are built.
  await lookAt(page, [-83.1825, 42.79975], 18);
  r.noPlaces.trailTap = (await tap(page, [-83.1825, 42.79975])).map((p) => p.title);
  await context.close();
  return r;
});

// An event map from before kinds and groups: points in the YAML, with
// neither.
scenario("groups: none to toggle", async () => {
  const { context, page } = await openRide(inlineUrl);
  const state = await groupState(page);
  const r = { noGroups: { ...state, search: await search(page, ""),
    typed: await search(page, "event marker"),
    course: names(await search(page, "course")),
    config: await page.evaluate(() => CONFIG.eventGroups),
    uids: await page.evaluate(() => poiIndex.filter((p) => p.type === "event").map(poiCategory)),
  } };
  await context.close();
  return r;
});

// The build lists only the groups that hold something.
scenario("groups: one of the two", async () => {
  const { context, page } = await open({ groups: {}, eventGroups: ["course"],
    keep: (p) => p.kind === "post" });
  const r = { oneGroup: await groupState(page) };
  await context.close();
  return r;
});

// A file that parses but is not what the build writes.
scenario("malformed shapes", async () => {
  const { context, page } = await open({ addShapes: [
    { type: "Feature", geometry: null, properties: { shape: "zone", group: "infield" } }] });
  await page.evaluate(() => showColorScheme("dark"));
  await lookAt(page, PARKING, 18);
  const r = { malformedShapes: { ...await shapeState(page), rows: await page.evaluate(
    () => document.querySelectorAll('[id^="toggle-event-group-"]').length) } };
  await context.close();
  return r;
});

// The riding order as the plugin holds it, read from a map of its own.
// `logged` collects what the page says from before its first script runs:
// the plugin only warns when it turns a ride down.
async function openRide(base, before = null) {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: PHONE });
  const page = await context.newPage();
  if (before) await before(page);
  const logged = [];
  page.on("pageerror", (e) => logged.push(String(e && e.message ? e.message : e)));
  page.on("console", (m) => {
    if (!["error", "warning"].includes(m.type())) return;
    // Expected here: the build has no tile archives, this driver blocks
    // the service worker, and software rendering has the browser warn
    // about its own GL calls.
    const expected = /\.pmtiles|pmtiles\.js|service worker|SW update watcher|GL Driver Message/i;
    if (!expected.test(`${m.text()} ${m.location().url}`)) logged.push(m.text());
  });
  await page.goto(base, { waitUntil: "load" });
  await booted(page);
  // As in open(). Under the modal a highlight does not dim the other
  // lanes, which is not how a rider sees one.
  await page.locator("#welcome-modal-close").click();
  // The layer has no lane features until its first layout, a frame or
  // more after the layer itself is there.
  await page.waitForFunction(() => laneLayer.laneFeatures().features.length > 0);
  return { context, page, logged };
}
// Every lane of the graph, with how a directed route rides it: 1, -1, or
// 0 for both ways, and null on any other lane.
const readLanes = (page) => page.evaluate(() => laneGraph.edges.flatMap((e) => e.routes.map((id) => ({
  route: id, trail: e.properties.trail_name,
  ride: laneGraph.rides?.has(id) ? e.direction.get(id) : null,
}))));

scenario("riding order", async () => {
  const { context, page, logged } = await openRide(exampleUrl);
  const r = { ridingOrder: {
    joined: await page.evaluate(() => [...(laneGraph.rides || new Map()).values()].map(
      (steps) => steps.map((s) => s.joined))),
    rides: await page.evaluate(() => Object.fromEntries([...(laneGraph.rides || new Map())].map(
      ([id, steps]) => [id, steps.map((s) => laneGraph.edges[s.edge].properties.trail_name)]))),
    lanes: await readLanes(page),
    console: logged,
  } };
  await context.close();
  return r;
});

scenario("mixed color modes", async () => {
  const { context, page, logged } = await openRide(mixedUrl);
  const scheduled = () => page.evaluate(() => Object.fromEntries(laneGraph.edges.map(
    (e) => [e.properties.trail_name, e.properties.sched_routes ?? null])));
  const r = { mixedModes: {
    rides: await page.evaluate(() => [...(laneGraph.rides || new Map()).keys()]),
    lanes: await readLanes(page),
    scheduled: await scheduled(),
    ownRide: await page.evaluate(() => laneFeaturesByMode()
      .filter((f) => f.properties.color_key === "-101").every((f) => !!f.properties.ride)),
    borrowed: await page.evaluate(() => {
      const all = routesData.features;
      // The Short Course is drawn by rating here and so has no ride to
      // lend. It gets one, or its copies could not show a borrowed ride.
      const lenders = all.map((f) => (f.properties.route_id !== "-102" ? f
        : { ...f, properties: { ...f.properties, ride: [[0, 0, 1]] } }));
      // Whether a shared way's feature under `key` has a ride once
      // `without` has no copies of its own.
      const rides = (without, key) => {
        routesData.features = lenders.filter((f) => f.properties.route_id !== without);
        return laneFeaturesByMode()
          .filter((f) => f.properties.color_key === key && f.properties.route_id === without)
          .map((f) => "ride" in f.properties);
      };
      try {
        return { rating: rides("-102", ""), route: rides("-101", "-101") };
      } finally {
        routesData.features = all;
      }
    }),
  } };
  await page.evaluate(() => {
    visibleRoutes.clear();
    visibleRoutes.add("-101");
    refreshLaneGraph();
  });
  await page.waitForFunction(() => laneGraph.routes.size === 1);
  r.mixedModes.scheduledCourseOnly = await scheduled();
  r.mixedModes.console = logged;
  await context.close();
  return r;
});

// The view holds every course of the example event.
const COURSES_VIEW = [[-83.0875, 43.6075], 15];
const ORCHARD_FLOW = [-83.088933, 43.609548];
// Tags a trail for alternating travel, which the example has none of.
const makeReversible = (page, trail) => page.evaluate((name) => {
  for (const e of laneGraph.edges) {
    if (e.properties.trail_name !== name) continue;
    e.properties.oneway = "reversible";
    // A schedule that never turns it, whatever day the tests run on.
    e.properties.sched_routes = "0";
    e.drawn = 1;  // which the plugin sets on such an edge as it builds
  }
  refreshLaneArrows();
}, trail);

scenario("course arrows", async () => {
  const { context, page, logged } = await openRide(exampleUrl, unforceArrows);
  const r = { row: await arrowsRow(page) };
  r.on = await arrowsAt(page, ...COURSES_VIEW);
  r.rest = await arrowsDrawn(page);
  await flipArrowsRow(page);
  r.off = await drawnArrows(page);
  await flipArrowsRow(page);
  r.onAgain = await drawnArrows(page);
  await arrowsAt(page, ...COURSES_VIEW, "-101");
  r.long = await arrowsDrawn(page);
  await flipArrowsRow(page);
  r.longOff = await drawnArrows(page);
  await flipArrowsRow(page);
  await page.evaluate(() => clearHighlight());
  await arrowsAt(page, ...COURSES_VIEW);
  await makeReversible(page, "Field Crossing");
  r.withReversible = await drawnArrows(page);
  // The one-way trail the Long Course rides in reverse, in the middle of
  // its way so that a tap reaches no other lane.
  await arrowsAt(page, ORCHARD_FLOW, 18);
  r.orchard = await arrowsDrawn(page);
  r.orchardTap = await tap(page, ORCHARD_FLOW);
  await page.keyboard.press("Escape");
  await arrowsAt(page, ORCHARD_FLOW, 18, "-103");
  r.orchardRaceDay = await arrowsDrawn(page);
  r.console = logged;
  await context.close();
  return { courseArrows: r };
});

scenario("course arrow answers", async () => {
  const { context, page, logged } = await openRide(exampleUrl);
  // Each edge's trail and lanes, with the answer the plugin gets.
  // `rode` is how the first course on it rides it, read from the ride and
  // not from the edge, which is where the answer comes from.
  const r = await page.evaluate(() => {
    const answers = () => laneGraph.edges.map((e) => {
      const step = laneGraph.rides.get(e.routes[0])?.find((s) => s.edge === e.id);
      return {
        trail: e.properties.trail_name, lanes: e.routes,
        rode: step ? (step.forward ? 1 : -1) : null, answer: stretchArrowsFor(e),
      };
    });
    const seen = { rest: answers() };
    highlightRoute("-101");
    seen.long = answers();
    highlightRoute("-103");
    seen.undirected = answers();
    clearHighlight();
    // The Long Course as a route with no set direction, featured and not.
    const ride = laneGraph.rides.get("-101");
    laneGraph.rides.delete("-101");
    seen.ordinaryCompany = answers();
    CONFIG.routes["-101"].featured = false;
    seen.contextCompany = answers();
    CONFIG.routes["-101"].featured = true;
    laneGraph.rides.set("-101", ride);
    // Every trail reversible, on no schedule, and drawn against the ride.
    for (const e of laneGraph.edges) {
      const step = laneGraph.rides.get(e.routes[0])?.find((s) => s.edge === e.id);
      e.properties.oneway = "reversible";
      e.drawn = step?.forward ? -1 : 1;
    }
    seen.unscheduledReversible = answers();
    return seen;
  });
  // The arrows themselves around the Short Cut, with the Long Course lifted.
  r.climb = {
    arrows: await arrowsAt(page, [-83.086526, 43.608357], 18, "-101"),
    edges: await page.evaluate(() => laneLayer.getArrows().map(
      (a) => ({ trail: laneGraph.edges[a.edge].properties.trail_name, route: a.route }))),
  };
  r.console = logged;
  await context.close();
  return { courseAnswers: r };
});

// The rules behind the race-day tape, over made-up routes and lines. "c1"
// and "c2" are courses, "r1" and "r2" race-day-only, "x" is not featured.
scenario("race-day tape rules", async () => {
  const { context, page, logged } = await openRide(exampleUrl);
  const r = await page.evaluate(() => {
    const kept = CONFIG.routes;
    const way = (route_id, id) => ({
      type: "Feature", properties: { route_id, way_ids: [id] },
      geometry: { type: "LineString", coordinates: [[id, 0], [id, 1]] } });
    const features = [
      way("c1", 1), way("r1", 1), way("x", 1),  // taped, with ordinary company
      way("r1", 2),                             // no course on it
      way("c1", 3),                             // course only
      way("x", 4), way("r1", 4),                // not featured, so no course
      way("c2", 5), way("r2", 5), way("r1", 5), // two race-day-only routes
    ];
    const runs = (visible) => {
      const marked = raceDayRuns(features, new Set(visible));
      return {
        runs: Object.fromEntries([...marked].map(([k, ids]) => [JSON.parse(k.split("|")[0])[0], ids])),
        lanes: routeLaneFeatures(marked, features).map(({ properties: p }) =>
          [p.way_ids[0], p.route_id, ...("race_day" in p ? [p.race_day] : [])]),
        same: routeLaneFeatures(marked, features) === features,
      };
    };
    const seen = {};
    try {
      CONFIG.routes = { c1: { featured: true }, c2: { featured: true }, x: {},
        r1: { featured: true, noPreride: true }, r2: { featured: true, noPreride: true } };
      seen.all = runs(["c1", "c2", "x", "r1", "r2"]);
      seen.courseHidden = runs(["c2", "x", "r1", "r2"]);
      seen.raceDayHidden = runs(["c1", "c2", "x"]);
      CONFIG.routes = { c1: { featured: true }, c2: { featured: true }, x: {}, r1: {}, r2: {} };
      seen.noRaceDayRoute = runs(["c1", "c2", "x", "r1", "r2"]);
    } finally {
      CONFIG.routes = kept;
    }
    seen.sides = [["a"], ["a", "b"], ["a", "b", "c"]].map(
      (routes) => routes.map((id) => tapeSides(id, routes)));

    const piece = (edge, coords, side = -1, look = "") => ({ edge, coords, side, look });
    const joined = (...pieces) => joinTapePieces(pieces).map(
      ({ coords, side }) => [side, coords.map((c) => c[0]).join(" ")]);
    const at = (...xs) => xs.map((x) => [x, 0]);
    seen.joined = {
      "lane and its connectors": joined(
        piece(1, at(2, 3)), piece(1, at(1, 2)), piece(1, at(3, 4))),
      "both sides of one lane": joined(
        piece(1, at(1, 2)), piece(1, at(1, 2), 1), piece(1, at(2, 3)), piece(1, at(2, 3), 1)),
      "next edge head on": joined(
        piece(1, at(1, 2)), piece(1, at(1, 2), 1), piece(2, at(3, 2)), piece(2, at(3, 2), 1)),
      "another look": joined(piece(1, at(1, 2)), piece(2, at(2, 3), -1, "dimmed")),
      "apart": joined(piece(1, at(1, 2)), piece(2, at(5, 6))),
      "middle of a lane, head on": joined(
        piece(1, at(1, 2), 0), piece(1, at(3, 2), 0), piece(2, at(4, 3), 0)),
    };

    const lane = (kind, ...xs) => ({
      properties: { kind, edge: 7, route: "a", routes: ["a"] }, geometry: { coordinates: at(...xs) } });
    const edgeLane = lane("lane", 1, 2, 3);
    const along = (f, direction) => pointsAlongEdge(f, direction, [edgeLane, f])
      .map((c) => c[0]).join(" ");
    seen.along = {
      "ridden along": along(edgeLane, 1), "ridden against": along(edgeLane, -1),
      "both ways, lane": along(edgeLane, 0),
      "both ways, connector along": along(lane("connector", 3, 4), 0),
      "both ways, connector against": along(lane("connector", 4, 3), 0),
      "both ways, connector away from the start": along(lane("connector", 1, 0), 0),
    };
    return seen;
  });
  r.console = logged;
  await context.close();
  return { tapeRules: r };
});

// The tape on the example, whose Long Course and Race Day Only share
// Orchard Flow, and the popup on it and on a stretch with no course.
const tapeDrawn = (page) => page.evaluate(async () =>
  (await map.getSource(TAPE_SOURCE).getData()).features.map((f) => f.properties));
scenario("race-day tape on the map", async () => {
  const { context, page, logged } = await openRide(exampleUrl);
  const drawn = async (route = null) => {
    await page.evaluate((id) => (id === null ? clearHighlight() : highlightRoute(id)), route);
    await arrowsAt(page, ORCHARD_FLOW, 17);
    return tapeDrawn(page);
  };
  const r = {
    edges: await page.evaluate(() => laneGraph.edges
      .filter((e) => e.routes.includes("-103") || e.properties.race_day)
      .map((e) => [e.properties.trail_name, e.routes, e.properties.race_day ?? null])),
    order: (await drawOrder(page)).filter(
      (id) => id.startsWith("race-day-") || ["dim-tint", "trail-tap-glow", "trail-lanes"].includes(id)),
    rest: await drawn(),
    course: await drawn("-101"),
    other: await drawn("-102"),
    raceDay: await drawn("-103"),
  };
  await page.evaluate(() => clearHighlight());
  r.taps = { taped: await tapLaneOn(page, "Orchard Flow"),
    alone: await tapLaneOn(page, "Field Crossing"), course: await tapLaneOn(page, "Ridge Loop") };
  // With the course hidden, the race-day-only route draws its own lane.
  await page.evaluate(() => { visibleRoutes.delete("-101"); refreshLaneGraph(); });
  await page.waitForFunction(() => !laneGraph.routes.has("-101"));
  r.courseHidden = await page.evaluate(() => laneGraph.edges
    .filter((e) => e.properties.trail_name === "Orchard Flow").map((e) => e.routes));
  r.console = logged;
  await context.close();
  return { tape: r };
});

// The race-day-only route's own lane: which trails its stripes run on, and
// the same map with a one-color style.
const readStripedLanes = (page) => page.evaluate(async () => {
  const lines = (await map.getSource(TAPE_SOURCE).getData()).features
    .filter((f) => f.properties.part === "lane");
  // An end of a trail can touch another trail, so its middle tells.
  const on = laneGraph.edges.filter((e) => {
    const i = Math.floor(e.coords.length / 4) * 2;
    const p = window.maplibreLanes.mercatorToLngLat(e.coords[i], e.coords[i + 1]);
    return lines.some((f) => f.geometry.coordinates.some(
      (c) => Math.hypot(c[0] - p[0], c[1] - p[1]) < 5e-5));
  }).map((e) => e.properties.trail_name).sort();
  return { on, lines: lines.length };
});
// Waits for the stripes to run on the trails of `want`; a toggle reaches
// them after two trips to the plugin's worker.
async function stripedLanes(page, want) {
  let seen;
  for (let i = 0; i < 50; i++) {
    seen = await readStripedLanes(page);
    // A trail whose last route is hidden leaves the graph before its
    // stripes go, so the count of lines must agree.
    if (seen.on.join() === want && !!want === seen.lines > 0) break;
    await page.waitForTimeout(200);
  }
  return seen;
}
const swatchesOf = (page, selector) => page.evaluate((s) => [...document.querySelectorAll(s)]
  .map((el) => ({ striped: el.classList.contains("is-striped"),
    fills: [...new Set([...el.querySelectorAll("[fill], [stroke]")]
      .map((x) => x.getAttribute("fill") ?? x.getAttribute("stroke")))] })), selector);

scenario("race-day lane", async () => {
  const { context, page, logged } = await openRide(exampleUrl);
  await arrowsAt(page, ORCHARD_FLOW, 17);
  const setVisible = (ids) => page.evaluate((want) => {
    visibleRoutes.clear();
    for (const id of want) visibleRoutes.add(id);
    refreshLaneGraph();
  }, ids);
  const r = { rest: await stripedLanes(page, "Field Crossing") };
  const row = (name) => page.evaluate((n) => {
    const el = routeSwatchEl(routeSwatchModel(CONFIG.routes[n]), "route-panel-swatch");
    return [el.classList.contains("is-striped"), el.tagName.toLowerCase()];
  }, name);
  r.models = { raceDay: await row("-103"), course: await row("-101") };
  r.panel = await swatchesOf(page, ".route-panel-swatch");
  await page.evaluate(() => highlightRoute("-103"));
  r.chip = await swatchesOf(page, "#highlight-chip .highlight-chip-swatch");
  await page.evaluate(() => clearHighlight());
  r.popup = (await tapLaneOn(page, "Field Crossing")).map((p) => [p.raceDayRow, p.stripedSwatches]);
  await page.evaluate(() => showColorScheme("dark"));
  await page.waitForTimeout(500);
  r.imageAfterFlip = await page.evaluate(() => map.hasImage(TAPE_IMAGE));
  await setVisible(["-101", "-102"]);
  r.hidden = await stripedLanes(page, "");
  await setVisible(["-102", "-103"]);
  r.courseHidden = await stripedLanes(page, "Field Crossing,Orchard Flow");
  await setVisible(["-101", "-102", "-103"]);
  r.back = await stripedLanes(page, "Field Crossing");
  r.console = logged;
  await context.close();

  const solid = await openRide(oneColorUrl);
  await arrowsAt(solid.page, ORCHARD_FLOW, 17);
  r.oneColor = {
    ...await solid.page.evaluate(() => ({
      image: map.hasImage(TAPE_IMAGE),
      patterns: map.getStyle().layers.filter((l) => l.id.startsWith("race-day-")
        && l.paint["line-pattern"]).length,
      laneLayers: map.getLayersOrder().filter((id) => id.startsWith("race-day-lane")),
      tapeColor: map.getPaintProperty(TAPE_STRIPE_LAYER, "line-color"),
      lane: laneRouteMeta()["-103"],
    })),
    parts: [...new Set((await tapeDrawn(solid.page)).map((p) => p.part))],
    panel: await swatchesOf(solid.page, ".route-panel-swatch"),
    console: solid.logged,
  };
  await solid.context.close();
  return { raceDayLane: r };
});

scenario("no tape without an event relation", async () => {
  const { context, page } = await openRide(inlineUrl);
  const r = await page.evaluate(() => ({
    source: !!map.getSource(TAPE_SOURCE),
    layers: map.getLayersOrder().filter((id) => id.startsWith("race-day-")),
    image: map.hasImage(TAPE_IMAGE),
    shipped: routeLaneFeatures(raceDayRuns()) === routesData.features,
    marked: laneGraph.edges.some((e) => e.properties.race_day),
  }));
  await context.close();
  return { noTape: r };
});

// How the answer for each edge runs on the map, as the points it runs from
// and to: the bare answer is in the edge's own frame, which the graph may
// hold either way round. An edge with arrows both ways reads "both".
const answersOnTheMap = (page, route = null) => page.evaluate((id) => {
  if (id !== null) highlightRoute(id); else clearHighlight();
  return laneGraph.edges.map((e) => {
    const c = e.coords;
    const ends = [0, c.length - 2].map((i) => window.maplibreLanes
      .mercatorToLngLat(c[i], c[i + 1]).map((v) => Number(v.toFixed(4))));
    const answer = stretchArrowsFor(e);
    return {
      lanes: e.routes, route: answer?.route ?? null,
      runs: !answer ? null : answer.direction === 0 ? "both"
        : answer.direction === 1 ? ends : ends.reverse(),
    };
  });
}, route);

// Taps the middle of the first lane edge that route `id` rides, or that
// belongs to a named trail, and returns the popups then open.
const tapLaneOf = (page, id) => tapLaneWhere(page, { id });
const tapLaneOn = (page, trail) => tapLaneWhere(page, { trail });
async function tapLaneWhere(page, which) {
  const at = await page.evaluate(({ id, trail }) => {
    const c = laneGraph.edges.find((e) => (trail
      ? e.properties.trail_name === trail : e.routes.includes(id))).coords;
    const i = Math.floor(c.length / 4) * 2;
    const p = window.maplibreLanes.mercatorToLngLat(c[i], c[i + 1]);
    return [p[0], p[1]];
  }, which);
  await arrowsAt(page, at, 17);
  const popups = await tap(page, at);
  await page.keyboard.press("Escape");
  return popups;
}

scenario("inline event routes", async () => {
  const { context, page, logged } = await openRide(inlineUrl);
  const r = { rest: await answersOnTheMap(page) };
  for (const id of ["against", "loop", "counter", "climb", "lone", "directed", "plain"]) {
    r[id] = await answersOnTheMap(page, id);
  }
  await page.evaluate(() => clearHighlight());
  r.taps = {};
  for (const id of ["loop", "lone"]) r.taps[id] = await tapLaneOf(page, id);
  r.console = logged;
  await context.close();
  return { inlineRoutes: r };
});

scenario("custom routes with a direction", async () => {
  const { context, page, logged } = await openRide(customUrl);
  const r = { rest: await answersOnTheMap(page) };
  for (const id of ["upstream", "farm", "-103"]) r[id] = await answersOnTheMap(page, id);
  // The custom route alone on the mapped way, once the way's route is off.
  await page.evaluate(() => {
    clearHighlight();
    visibleRoutes.delete("-103");
    refreshLaneGraph();
  });
  await page.waitForFunction(() => !laneGraph.routes.has("-103"));
  r.alone = await answersOnTheMap(page);
  await page.evaluate(() => clearHighlight());
  r.taps = { upstream: await tapLaneOf(page, "upstream") };
  r.console = logged;
  await context.close();
  return { customRoutes: r };
});

scenario("an inline route against a one-way trail", async () => {
  const { context, page, logged } = await openRide(inlineOnewayUrl);
  const r = { rest: await answersOnTheMap(page) };
  for (const id of ["upstream", "-103"]) r[id] = await answersOnTheMap(page, id);
  r.console = logged;
  await context.close();
  return { inlineOneway: r };
});

scenario("reversible ways head to head", async () => {
  const { context, page, logged } = await openRide(reversibleUrl);
  await arrowsAt(page, [-87.6, 46.502], 16);
  // The latitudes each edge's arrows run from and to. The graph may hold
  // an edge's coordinates (one flat list, x before y) against its way, so
  // the bare answer would not say which way they point on the map.
  const answers = (reversed) => page.evaluate((ids) => {
    reverseRoutesToday = new Set(ids);
    return laneGraph.edges.map((e) => {
      const c = e.coords;
      const ends = [0, c.length - 2].map(
        (i) => Number(window.maplibreLanes.mercatorToLngLat(c[i], c[i + 1])[1].toFixed(5)));
      const { direction } = stretchArrowsFor(e);
      return direction === 1 ? ends : direction === -1 ? ends.reverse() : null;
    });
  }, reversed);
  const r = {
    tags: await page.evaluate(() => laneGraph.edges.map((e) => e.properties.oneway)),
    reversed: await answers(["-101"]),
    ordinary: await answers([]),
    arrowEdges: await page.evaluate(
      () => [...new Set(laneLayer.getArrows().map((a) => a.edge))].sort()),
  };
  r.console = logged;
  await context.close();
  return { headToHead: r };
});

scenario("arrows on rating lanes", async () => {
  const { context, page, logged } = await openRide(mixedUrl, unforceArrows);
  const r = { row: await arrowsRow(page) };
  await arrowsAt(page, ...COURSES_VIEW);
  await makeReversible(page, "Creek Return");
  r.all = await drawnArrows(page);
  const lit = async (kind, key) => {
    await page.evaluate(([k, id, [center, zoom]]) => {
      if (k === "rating") highlightRating(id); else highlightRoute(id);
      map.jumpTo({ center, zoom });
    }, [kind, key, COURSES_VIEW]);
    return drawnArrows(page);
  };
  r.rating = await lit("rating", "");
  // One-way trails under a lifted rating, here the unrated lanes, whose
  // key is the empty string: the trail's direction, on that lane.
  r.ratingAnswers = await page.evaluate(() => laneGraph.edges.map((e) => ({
    trail: e.properties.trail_name, rated: e.routes.includes(""), answer: stretchArrowsFor(e) })));
  r.course = await lit("route", "-101");
  await lit("route", "-103");
  r.undirected = await page.evaluate(() => [...new Set(
    laneLayer.getArrows().map((a) => laneGraph.edges[a.edge].properties.trail_name))]);
  await page.evaluate(() => clearHighlight());
  r.cleared = await drawnArrows(page);
  r.console = logged;
  await context.close();
  return { ratingArrows: r };
});

// A few at a time: every page renders in software, and with all of them at
// once a slow machine runs past the waits inside a scenario.
const BATCH = 4;
for (let i = 0; i < scenarios.length; i += BATCH) {
  await Promise.all(scenarios.slice(i, i + BATCH).map(async ([name, fn]) => {
    try {
      Object.assign(out, await fn());
    } catch (err) {
      out.crashed[name] = String(err && err.stack ? err.stack : err).slice(0, 1500);
    }
  }));
}
await browser.close();
console.log(JSON.stringify(out));
