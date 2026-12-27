// The direction arrows as the lanes plugin draws them, for the drivers
// that count them (runtime_behaviors.mjs, event_runtime.mjs).

// The build forces the arrows on by default, which hides their Options
// row. This serves the page an app.js that forces nothing.
export async function unforceArrows(page) {
  await page.route(/\/app\.js/, async (route) => {
    const response = await route.fetch();
    const src = await response.text();
    const list = /("forcedVisible":\s*)\[[^\]]*\]/;
    if (!list.test(src)) throw new Error("no forcedVisible in the built app.js");
    await route.fulfill({ response, body: src.replace(list, "$1[]") });
  });
}

// The lanes as built for the zoom the map is at. Arrows are placed on
// that build, so a count taken before it lands belongs to another view.
export const lanesBuilt = (page) => page.waitForFunction(() => {
  const info = laneLayer && laneLayer.getBuildInfo();
  return !!info && !map.isMoving() && Math.abs(info.zoom - map.getZoom()) < 1e-6;
}, null, { timeout: 30000 });

export async function arrowsAt(page, center, zoom) {
  await page.evaluate(([c, z]) => map.jumpTo({ center: c, zoom: z }), [center, zoom]);
  await lanesBuilt(page);
  return drawnArrows(page);
}

// The plugin counts arrows as it draws them, so a change shows in the
// count one frame later.
export const drawnArrows = (page) => page.evaluate(() => new Promise((resolve) => {
  map.once("render", () => resolve(laneLayer.getArrowCount()));
  map.triggerRepaint();
}));

export const arrowsRow = (page) => page.evaluate(() => {
  const row = document.getElementById("toggle-direction-arrows");
  return {
    shown: !row.classList.contains("hidden"),
    on: row.getAttribute("data-on") === "true",
    help: document.getElementById("direction-arrows-help").textContent,
  };
});

export const flipArrowsRow = (page) => page.evaluate(
  () => document.querySelector("#toggle-direction-arrows .opt-toggle-pill").click());

export const chevronLayers = (page) => page.evaluate(
  () => map.getLayersOrder().filter((id) => id.startsWith("decor-chevron")));
