#!/usr/bin/env node
// Contact sheet of built maps, for a look before a deploy or after a
// change that could alter the drawing.
//
//   node tools/snap.mjs [--build build] [--out snap.png] [--size 390x700]
//                       [--plugin file.js] <slug>[#<share hash>] ...
//
// Each map is opened from <build>/<slug>/ in headless Chromium, once in
// light and once in dark, with its real tiles, and all the shots land
// side by side in one PNG. A `#...` after the slug is passed to the page
// as its share link position, so a sheet can sit on a known junction:
// copy it from the address bar of the view you want. --plugin swaps the
// lanes plugin for another build of it, to compare a candidate release
// against the pinned one without rebuilding the maps.
//
// Any page error or failed boot is printed and makes the exit status 1,
// so the sheet doubles as a boot check of the real maps. Needs the same
// optional tooling as the browser tests (`corepack pnpm install`, and a
// Chromium that Playwright cached).

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const opts = { build: path.join(REPO, "build"), out: "snap.png", size: "390x700", plugin: null };
const maps = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith("--") && a.slice(2) in opts) opts[a.slice(2)] = argv[++i];
  else if (a.startsWith("--")) { console.error(`unknown option ${a}`); process.exit(2); }
  else maps.push(a);
}
if (!maps.length) {
  console.error("usage: node tools/snap.mjs [--build dir] [--out file.png] [--size WxH] " +
    "[--plugin file.js] <slug>[#<share hash>] ...");
  process.exit(2);
}
const [width, height] = opts.size.split("x").map(Number);

function findChromium() {
  if (process.env.TRAILMAPS_CHROMIUM) return process.env.TRAILMAPS_CHROMIUM;
  const cache = path.join(homedir(), ".cache", "ms-playwright");
  const dirs = existsSync(cache) ? readdirSync(cache).sort().reverse() : [];
  for (const [prefix, rel] of [
    ["chromium_headless_shell-", "chrome-headless-shell-linux64/chrome-headless-shell"],
    ["chromium-", "chrome-linux64/chrome"],
  ]) {
    for (const d of dirs) {
      const exe = path.join(cache, d, rel);
      if (d.startsWith(prefix) && existsSync(exe)) return exe;
    }
  }
  return null;
}
const executablePath = findChromium();
if (!executablePath) {
  console.error("no Chromium under ~/.cache/ms-playwright (set TRAILMAPS_CHROMIUM)");
  process.exit(2);
}

const port = 20000 + Math.floor(Math.random() * 20000);
const python = existsSync(path.join(REPO, ".venv/bin/python"))
  ? path.join(REPO, ".venv/bin/python") : "python3";
const server = spawn(python, [path.join(REPO, "scripts/serve.py"), opts.build, "--port", String(port)],
  { stdio: "ignore" });
const portOpen = () => new Promise((resolve) => {
  const s = connect(port, "127.0.0.1");
  s.once("connect", () => { s.destroy(); resolve(true); });
  s.once("error", () => resolve(false));
});
for (let i = 0; i < 200 && !(await portOpen()); i++) await new Promise((r) => setTimeout(r, 50));

const browser = await chromium.launch({
  executablePath,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});
const shots = [];
let failed = false;
try {
  for (const spec of maps) {
    const [slug, hash] = spec.split(/#(.*)/s);
    for (const scheme of ["light", "dark"]) {
      const context = await browser.newContext({
        serviceWorkers: "block", colorScheme: scheme, viewport: { width, height },
      });
      await context.addInitScript(([key, value]) => localStorage.setItem(key, value),
        [`${slug}.mtb.colorScheme`, scheme]);
      if (opts.plugin) {
        const body = readFileSync(opts.plugin);
        await context.route("**/maplibre-gl-lanes*.js",
          (r) => r.fulfill({ body, contentType: "text/javascript" }));
      }
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(String(e && e.message ? e.message : e)));
      await page.goto(`http://127.0.0.1:${port}/${slug}/${hash ? `#${hash}` : ""}`,
        { waitUntil: "load" });
      const settled = () => page.waitForFunction(
        () => typeof map !== "undefined" && map.loaded() && map.areTilesLoaded() && !map.isMoving(),
        null, { timeout: 45000 }).then(() => true, () => false);
      let ok = await settled();
      const close = page.locator("#welcome-modal-close");
      if (await close.waitFor({ state: "visible", timeout: 2000 }).then(() => true, () => false)) {
        await close.click().catch(() => {});
      }
      ok = (await settled()) && ok;
      // Arrows and names settle a moment after the tiles do.
      await page.waitForTimeout(1200);
      if (!ok) errors.push("the map did not finish loading");
      if (errors.length) {
        failed = true;
        console.error(`${slug} (${scheme}): ${errors.join("; ")}`);
      }
      shots.push({
        label: `${spec} · ${scheme}${errors.length ? " · ERROR" : ""}`,
        png: (await page.screenshot()).toString("base64"),
      });
      await context.close();
    }
    console.error(`${slug} done`);
  }

  // Lay the shots out on a plain page and photograph that: no image
  // library needed.
  const columns = Math.min(shots.length, 6);
  const sheet = await browser.newPage({
    viewport: { width: columns * (width + 12) + 12, height: 800 },
  });
  await sheet.setContent(`<body style="margin:12px 0 0 12px;background:#888;font:13px sans-serif">
    <div style="display:grid;grid-template-columns:repeat(${columns},${width}px);gap:12px">
    ${shots.map((s) => `<figure style="margin:0"><img width="${width}" height="${height}"
      src="data:image/png;base64,${s.png}"><figcaption style="color:#fff;padding:2px 0 8px">
      ${s.label.replace(/[&<]/g, (c) => (c === "&" ? "&amp;" : "&lt;"))}</figcaption></figure>`).join("")}
    </div></body>`, { waitUntil: "load" });
  writeFileSync(opts.out, await sheet.screenshot({ fullPage: true }));
  console.error(`wrote ${opts.out}`);
} finally {
  await browser.close();
  server.kill();
}
process.exit(failed ? 1 : 0);
