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

export const drawnArrows = (page) => page.evaluate(() => laneLayer.getArrows().length);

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

// Each drawn arrow with where it is and which way it points, for
// arrow_headings.py to compare with the line it should follow. `stored`
// is the line of its graph edge, in the order the plugin holds it, which
// shows whether a view has any edge held against its way.
export const arrowsDrawn = (page) => page.evaluate(() => laneLayer.getArrows().map((a) => {
  const c = laneGraph.edges[a.edge].coords;
  const stored = [];
  for (let i = 0; i < c.length; i += 2) {
    stored.push(window.maplibreLanes.mercatorToLngLat(c[i], c[i + 1]));
  }
  return { at: a.lngLat, bearing: a.bearing, route: a.route, stored };
}));
