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
// the first-visit Welcome modal up.
async function open(opts = {}) {
  const { welcomed = true, init, ...contextOpts } = opts;
  const context = await browser.newContext({
    serviceWorkers: "block", viewport: PHONE, ...contextOpts,
  });
  if (init) await context.addInitScript(init);
  const page = await context.newPage();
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

await Promise.all(Object.values(lanes).map(async (groups) => {
  for (const run of groups) await run();
}));
await browser.close();
console.log(JSON.stringify(out));
