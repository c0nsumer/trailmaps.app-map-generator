// Service worker driver for test_offline_update.py.
//
// Usage: node offline_update.mjs <json>
//   { python, servePy, site, v2, v3, v4, port, upstreamPort, browser, executablePath }
//
// Every other browser test blocks the service worker, so sw.js and the
// page's update code ran in no test, and that is where the worst field
// failures came from (an update that looped, a decorated link that
// missed offline). This driver runs them for real: it owns the static
// server so it can take the network away by stopping it, and it swaps
// the served files for a newer build to make an update.
//
// Prints one JSON object of observations; the Python test judges them.
// Exit 2 means the browser could not launch.

import { spawn } from "node:child_process";
import { cpSync } from "node:fs";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import * as playwright from "playwright-core";

const cfg = JSON.parse(process.argv[2]);
const url = `http://127.0.0.1:${cfg.port}/`;
const BOOT_MS = 30000;

// serve.py runs the whole time on upstreamPort; the browser talks to a
// small pass-through on cfg.port. Closing the pass-through is the
// network going away, and it can hold one file back to stand in for a
// slow link, which a static server cannot do.
const upstream = spawn(cfg.python, [cfg.servePy, cfg.site, "--port", String(cfg.upstreamPort)],
  { stdio: "ignore" });
function portOpen(port) {
  return new Promise((resolve) => {
    const s = connect(port, "127.0.0.1");
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("error", () => resolve(false));
  });
}
let held = null; // { name, release: Promise }
function holdBack(name) {
  let open;
  held = { name, release: new Promise((r) => { open = r; }) };
  return () => { held = null; open(); };
}
let server = null;
// Requests the browser has open, for the report when a step times out.
const inFlight = new Set();
const sockets = new Set();
async function startServer() {
  server = createServer(async (req, res) => {
    const entry = `${req.method} ${req.url} ${req.headers.range || ""}`.trim();
    inFlight.add(entry);
    res.once("close", () => inFlight.delete(entry));
    if (held && req.url.includes(held.name)) await held.release;
    // One connection per request: serve.py closes each one after its
    // answer, and a pooled socket it had already closed would fail the
    // next request that picked it up.
    const fwd = request({ host: "127.0.0.1", port: cfg.upstreamPort, path: req.url,
      method: req.method, headers: req.headers, agent: false }, (up) => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    fwd.on("error", () => res.destroy());
    req.pipe(fwd);
  });
  server.on("connection", (s) => { sockets.add(s); s.once("close", () => sockets.delete(s)); });
  await new Promise((r) => server.listen(cfg.port, "127.0.0.1", r));
}
async function stopServer() {
  if (!server) return;
  const closed = new Promise((r) => server.close(r));
  for (const s of sockets) s.destroy();
  await closed;
  server = null;
}
for (let i = 0; i < 200 && !(await portOpen(cfg.upstreamPort)); i++) {
  await new Promise((r) => setTimeout(r, 50));
}

let browser;
try {
  const type = playwright[cfg.browser];
  browser = await type.launch({
    executablePath: cfg.executablePath || undefined,
    // Without a software GL stack Chromium gives MapLibre no WebGL.
    args: cfg.browser === "chromium"
      ? ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"]
      : [],
  });
} catch (err) {
  console.error(String(err && err.stack ? err.stack : err));
  process.exit(2);
}

const out = { pageErrors: [], toasts: [], steps: {} };
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 700 } });
  // The page decides between the silent swap and the toast by how long
  // it has been open. A skew kept in localStorage lets a step age the
  // page past that window without waiting a minute.
  await context.addInitScript(() => {
    const real = Date.now.bind(Date);
    Date.now = () => real() + Number(localStorage.getItem("__testSkewMs") || 0);
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => out.pageErrors.push(String(e && e.message ? e.message : e)));

  // A reload can land in the middle of any of these, which destroys the
  // execution context; the caller polls, so a throw reads as "not yet".
  const tryEval = (fn, arg) => page.evaluate(fn, arg).catch(() => undefined);
  async function until(what, fn, arg, ms = BOOT_MS) {
    const deadline = Date.now() + ms;
    for (;;) {
      const v = await tryEval(fn, arg);
      if (v) return v;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  const booted = () => until("boot", () =>
    typeof map !== "undefined" && map.loaded && map.loaded() && document.title);
  const titleHas = (word, ms) => until(`title with ${word}`, (w) =>
    document.title.includes(w) && typeof map !== "undefined" && map.loaded && map.loaded() &&
    document.title, word, ms);
  // The worker in charge has verified every precache URL is stored.
  const precached = (ms = 90000) => until("precache", async () => {
    if (!navigator.serviceWorker.controller) return false;
    const names = await caches.keys();
    for (const name of names) {
      const cache = await caches.open(name);
      if (await cache.match(new URL("__precache-complete__", location.href).href)) {
        return names;
      }
    }
    return false;
  }, null, ms);
  const toastText = () => tryEval(() => {
    const el = document.getElementById("map-toast");
    return el && el.classList.contains("visible") ? el.innerText.trim() : null;
  });
  const works = () => tryEval(async () => {
    const range = await fetch("basemap.pmtiles", { headers: { Range: "bytes=0-6" } });
    const head = await fetch("terrain.pmtiles", { method: "HEAD" });
    const trails = await fetch("trails.geojson");
    return {
      rangeStatus: range.status,
      rangeBody: await range.text(),
      headOk: head.ok,
      trailFeatures: (await trails.json()).features.length,
      controlled: !!navigator.serviceWorker.controller,
      title: document.title,
    };
  });
  const setSkew = (ms) => tryEval((v) => localStorage.setItem("__testSkewMs", String(v)), ms);
  const deploy = (dir) => cpSync(dir, cfg.site, { recursive: true, force: true });
  const checkForUpdate = () => tryEval(async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    await reg.update();
  });

  globalThis.__diagnose = () => page.evaluate(async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    const toast = document.getElementById("map-toast");
    const ask = (sw) => new Promise((resolve) => {
      if (!sw) return resolve(null);
      const ch = new MessageChannel();
      ch.port1.onmessage = (e) => resolve(e.data);
      setTimeout(() => resolve("no answer"), 3000);
      sw.postMessage({ type: "DEBUG_PENDING" }, [ch.port2]);
    });
    return {
      title: document.title,
      toast: toast && toast.classList.contains("visible") ? toast.innerText.trim() : null,
      active: reg && reg.active && reg.active.state,
      waiting: reg && reg.waiting && reg.waiting.state,
      installing: reg && reg.installing && reg.installing.state,
      caches: await caches.keys(),
      activeWork: await ask(reg && reg.active),
      waitingWork: await ask(reg && reg.waiting),
    };
  });

  globalThis.__title = () => page.evaluate(() => document.title).catch(() => null);

  // 1. First visit: the map saves itself and does not offer an update.
  await startServer();
  await page.goto(url, { waitUntil: "load" });
  await booted();
  out.steps.firstVisit = { caches: await precached(), toast: await toastText(), ...(await works()) };

  // 2. No network, and a link a social app decorated with a query.
  await stopServer();
  await page.goto(`${url}?utm_source=test&fbclid=abc`, { waitUntil: "load" });
  await booted();
  out.steps.offline = await works();

  // 3. A returning rider meets a new build: it swaps in by itself.
  deploy(cfg.v2);
  await startServer();
  await page.goto(url, { waitUntil: "load" });
  out.steps.silentUpdate = { title: await titleHas("v2", 60000) };
  out.steps.silentUpdate.caches = await precached();
  await stopServer();
  await page.goto(url, { waitUntil: "load" });
  await booted();
  out.steps.silentUpdate.offline = await works();

  // 4. A build lands while the page has been open a while: the toast
  // offers it, and Reload lands on the new build.
  await startServer();
  await setSkew(0);
  await page.goto(url, { waitUntil: "load" });
  await booted();
  await setSkew(120000);
  deploy(cfg.v3);
  await checkForUpdate();
  const offered = await until("the update toast", () => {
    const el = document.getElementById("map-toast");
    return el && el.classList.contains("visible") &&
      el.innerText.includes("Updated map available") && el.innerText.trim();
  }, null, 60000);
  out.steps.toastUpdate = { toast: offered, titleBefore: await tryEval(() => document.title) };
  await page.locator(".map-toast-action", { hasText: "Reload" }).click();
  out.steps.toastUpdate.title = await titleHas("v3", 60000);
  await precached();

  // 5. A page from an older build taps Reload before the new files are
  // in. It posts SKIP_WAITING with no reply port, and cannot hear "not
  // ready". The worker must keep the old map working, and swap once the
  // core is stored. The core cannot finish while trails.geojson is
  // held back.
  await setSkew(0);
  await page.goto(url, { waitUntil: "load" });
  await booted();
  await setSkew(120000);
  deploy(cfg.v4);
  const release = holdBack("trails.geojson");
  await tryEval(() => {
    window.__swapped = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => { window.__swapped = true; });
  });
  await checkForUpdate();
  await until("a waiting worker", async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg.waiting) return false;
    reg.waiting.postMessage({ type: "SKIP_WAITING" });
    return true;
  });
  await new Promise((r) => setTimeout(r, 4000));
  out.steps.earlyTap = {
    swappedEarly: await tryEval(() => window.__swapped),
    stillWorks: await works(),
  };
  release();
  const swapped = await until("the kept tap to swap", () => window.__swapped, null, 30000)
    .then(() => true, () => false);
  out.steps.earlyTap.swappedLater = swapped;
  await page.goto(url, { waitUntil: "load" });
  await booted();
  out.steps.earlyTap.after = await works();
} catch (err) {
  out.failure = String(err && err.stack ? err.stack : err);
  out.atFailure = await globalThis.__diagnose?.().catch((e) => String(e));
  out.requestsOpen = [...inFlight];
  // Does the swap land if left alone, and how much later?
  const t0 = Date.now();
  out.landedLater = await (async () => {
    for (;;) {
      const t = await globalThis.__title?.();
      if (t && t.includes("v2")) return Date.now() - t0;
      if (Date.now() - t0 > 150000) return null;
      await new Promise((r) => setTimeout(r, 1000));
    }
  })().catch((e) => String(e));
} finally {
  await stopServer().catch(() => {});
  upstream.kill();
  await browser.close();
}
console.log(JSON.stringify(out));
