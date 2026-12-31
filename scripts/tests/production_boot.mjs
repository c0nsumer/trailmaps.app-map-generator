// Driver for test_production_boot.py.
//
// Usage: node production_boot.mjs <url> <browser> [executable]
//
// The other browser tests boot an unminified build with no tiles, so
// nothing ran the scripts as a deploy ships them, drew a real basemap
// or hillshade, or looked at what reached the screen. This boots the
// minified build with its tiles in light and in dark, and reports what
// it drew and what went wrong.
//
// Prints one JSON object; the Python test judges it. Exit 2 means the
// browser could not launch.

import * as playwright from "playwright-core";

const [url, browserName, executablePath] = process.argv.slice(2);
const IDLE_MS = 30000;

let browser;
try {
  browser = await playwright[browserName].launch({
    executablePath: executablePath || undefined,
    args: browserName === "chromium"
      ? ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"]
      : [],
  });
} catch (err) {
  console.error(String(err && err.stack ? err.stack : err));
  process.exit(2);
}

// Decoded on a blank page: the map's own page has a content security
// policy, and the screenshot is what the rider sees, canvas and chrome.
async function readPixels(blank, png) {
  return blank.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    const { data } = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    const colors = new Set();
    let light = 0;
    const n = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      // Coarse buckets, so antialiasing alone does not count as variety.
      colors.add((data[i] >> 4) << 8 | (data[i + 1] >> 4) << 4 | (data[i + 2] >> 4));
      light += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    }
    return { colors: colors.size, brightness: Math.round(light / n) };
  }, png.toString("base64"));
}

async function boot(scheme) {
  const seen = { pageErrors: [], consoleErrors: [], badResponses: [], failedRequests: [] };
  // The service worker would answer from its cache; this is about the
  // scripts and the drawing.
  const context = await browser.newContext({
    serviceWorkers: "block",
    colorScheme: scheme,
    viewport: { width: 390, height: 700 },
  });
  await context.addInitScript((wanted) => {
    // The rider's stored choice wins over the map's default scheme.
    const slug = location.pathname.split("/").filter(Boolean).pop() || "example";
    localStorage.setItem(`${slug}.mtb.colorScheme`, wanted);
    window.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (e) => {
      window.__cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  }, scheme);
  const page = await context.newPage();
  let shooting = false;
  page.on("pageerror", (e) => seen.pageErrors.push(String(e && e.message ? e.message : e)));
  // Safari does not know the viewport's interactive-widget key and says
  // so on every load; the key is for Chrome's on-screen keyboard.
  page.on("console", (m) => {
    if (m.type() !== "error" || shooting || /interactive-widget/.test(m.text())) return;
    seen.consoleErrors.push(m.text());
  });
  page.on("response", (r) => { if (r.status() >= 400) seen.badResponses.push(`${r.status()} ${r.url()}`); });
  // MapLibre cancels tile reads it no longer needs; that is not a failure.
  page.on("requestfailed", (r) => {
    const why = (r.failure() && r.failure().errorText) || "";
    if (!/abort|cancel/i.test(why)) seen.failedRequests.push(`${why} ${r.url()}`);
  });

  await page.goto(url, { waitUntil: "load" });
  await page.waitForFunction(
    () => typeof map !== "undefined" && map.loaded && map.loaded(), null, { timeout: IDLE_MS })
    .catch(() => {});
  const close = page.locator("#welcome-modal-close");
  if (await close.waitFor({ state: "visible", timeout: 2000 }).then(() => true, () => false)) {
    await close.click().catch(() => {});
  }
  // Tiles, glyphs and hillshade arrive after the first load.
  await page.waitForFunction(
    () => typeof map !== "undefined" && map.loaded() && map.areTilesLoaded() && !map.isMoving(),
    null, { timeout: IDLE_MS }).catch(() => {});
  await page.waitForTimeout(500);

  const state = await page.evaluate(() => {
    const drawn = map.queryRenderedFeatures();
    const count = (pred) => drawn.filter(pred).length;
    // The app replaces two private parts of MapLibre's Locate control.
    // A MapLibre upgrade that renames either one breaks Locate without
    // an error, so the control has to still have them. _updateCamera
    // is read from a fresh control: the app's own is already replaced.
    const fresh = new maplibregl.GeolocateControl({});
    return {
      scheme: document.documentElement.getAttribute("data-color-scheme"),
      basemapFeatures: count((f) => f.source === "basemap"),
      basemapLabels: count((f) => f.source === "basemap" && f.layer.type === "symbol"),
      trailFeatures: count((f) => f.source === "trails"),
      hillshade: !!map.getLayer("hillshade"),
      terrainLoaded: !!map.getSource("terrain") && map.isSourceLoaded("terrain"),
      locateHooks: {
        updateCamera: typeof fresh._updateCamera,
        watchState: typeof geolocateControl._watchState,
      },
      csp: window.__cspViolations,
      zoom: map.getZoom(),
    };
  }).catch((e) => ({ evaluateFailed: String(e) }));

  const blank = await context.newPage();
  // Playwright adds a style element of its own for the screenshot;
  // WebKit holds it to the page's policy and reports it as the page's.
  shooting = true;
  const shot = await page.screenshot();
  shooting = false;
  const pixels = await readPixels(blank, shot);
  await context.close();
  return { ...seen, ...state, pixels };
}

let result;
try {
  result = { light: await boot("light"), dark: await boot("dark") };
} finally {
  await browser.close();
}
console.log(JSON.stringify(result));
