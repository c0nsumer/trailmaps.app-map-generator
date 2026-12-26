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
// are extra features appended to pois.geojson on its way to the page.
async function open({ groups = Object.fromEntries(GROUPS.map((g) => [g, true])),
                      addPoints = [], path = "", ...contextOpts } = {}) {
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
  if (addPoints.length) {
    await page.route(/\/pois\.geojson/, async (route) => {
      const response = await route.fetch();
      const pois = await response.json();
      pois.features.push(...addPoints);
      await route.fulfill({ json: pois });
    });
  }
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
  ] });
  const r = {
    awkwardMarkers: (await page.evaluate(readMarkers)).slice(-8),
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

await Promise.all(scenarios.map(async ([name, fn]) => {
  try {
    Object.assign(out, await fn());
  } catch (err) {
    out.crashed[name] = String(err && err.stack ? err.stack : err).slice(0, 1500);
  }
}));
await browser.close();
console.log(JSON.stringify(out));
