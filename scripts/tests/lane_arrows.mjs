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

// Moves the map, with `route` highlighted if one is given, and counts the
// arrows of a build made for that view. The highlight and the jump share
// a task, so the jump ends the camera's flight to the route before it
// starts. A move at one zoom may rebuild nothing, and the count then
// belongs to a build culled to the view before. Handing the layer its own
// sizes again makes it build anew, and drops a build still under way for
// the old view, so the next one to land is this view's.
export async function arrowsAt(page, center, zoom, route = null) {
  const last = await page.evaluate(([c, z, id]) => {
    if (id !== null) highlightRoute(id);
    map.jumpTo({ center: c, zoom: z });
    const info = laneLayer.getBuildInfo();
    laneLayer.setSizes(laneStyleAt);
    return info ? info.build : 0;
  }, [center, zoom, route]);
  await page.waitForFunction((n) => {
    const info = laneLayer.getBuildInfo();
    return !!info && info.build > n;
  }, last, { timeout: 30000 });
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
