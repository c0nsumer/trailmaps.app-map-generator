"""Third-party browser libraries every map bundles into vendor/.

Lives in its own file so the app version (template_inject
._engine_app_version) can key off it alongside templates/: a pin bump
changes code riders run, so it must advance the About version and the
gallery date the same way a templates/ commit does.
"""

# CDN libraries to bundle locally for offline/PWA support.
# Update versions here when upgrading dependencies.
VENDOR_LIBS = {
    # MapLibre GL JS 6 is ESM only: an entry module and the worker,
    # which the entry starts as a module worker from a URL beside itself
    # (with a ?v=<version> query, which sw.js drops when it matches the
    # precache). Both must sit in vendor/ under their upstream names.
    # Since 6.13.0 the worker is self-contained. Upstream still ships
    # maplibre-gl-shared.mjs, but as an empty file that nothing imports,
    # so it is not bundled. index.html loads the entry with a module
    # script that sets window.maplibregl for the classic scripts after
    # it. A file missing here still works online and fails offline,
    # since the service worker precaches only what the build wrote to
    # vendor/.
    "maplibre-gl.css": "https://unpkg.com/maplibre-gl@6.21.0/dist/maplibre-gl.css",
    "maplibre-gl.mjs": "https://unpkg.com/maplibre-gl@6.21.0/dist/maplibre-gl.mjs",
    "maplibre-gl-worker.mjs": "https://unpkg.com/maplibre-gl@6.21.0/dist/maplibre-gl-worker.mjs",
    "pmtiles.js": "https://unpkg.com/pmtiles@4.4.1/dist/pmtiles.js",
    "basemaps.js": "https://unpkg.com/@protomaps/basemaps@5.7.2/dist/basemaps.js",
    # Client-side contour isolines from the terrain raster-dem
    # (templates/app.js addContourLayers). Upstream ships index.min.js;
    # renamed here to match the vendor/ one-lib-one-name convention.
    # 0.1.1 is the floor: 0.1.0 returned its cached ArrayBuffer itself,
    # MapLibre detached it on transfer to its worker, and the next cache
    # hit lost that tile's contours on the worker:false path this app
    # uses (fixed in onthegomap/maplibre-contour#437).
    "maplibre-contour.js": "https://unpkg.com/maplibre-contour@0.1.1/dist/index.min.js",
    # QR code encoder for the Options Share sheet (renderQrSheet in
    # app.js): ES module, about 27 KB, MIT, Project Nayuki's generator
    # as packaged by Anthony Fu. app.js imports it on the sheet's first
    # open; the code box stays hidden when it cannot load.
    "uqr.mjs": "https://unpkg.com/uqr@0.1.3/dist/index.mjs",
    # Draws every route, so a page without it cannot start. The
    # classic-script build (global maplibreLanes) with its workers
    # inlined, so it needs no sibling files. 1.3.0 is the floor: the
    # inside-corner bevel that ended the low-zoom lane spike, the
    # loop-removal cut anchor, every route at every overview zoom, and
    # the dash phase fixed to the map.
    #
    # The tap glow needs 1.5.0: each piece of a connector belongs to
    # the edge on its side of the node, so a glow, a bright edge, and a
    # color change picked by edge end on the junction. Before it a
    # connector belonged whole to the edge it arrived from, and a
    # tapped trail lit a few meters of its neighbor.
    #
    # app.js passes `onewayProperty`, which needs 1.6.0: at a junction
    # a route's legs join by their one-way flow, not by straightness
    # alone. An older build ignores the option, and an event route
    # that passes a T twice then draws its turn from the wrong side.
    #
    # app.js passes `restBuild` and `dashFade`, which need 1.7.0: the
    # lanes are built again for the zoom the map rests on, and a dashed
    # route's old pattern dissolves into the new one. An older build
    # ignores both, and dashes sit stretched and uneven after a zoom.
    #
    # 1.8.0 holds a single lane to its path at a sharp corner, so a
    # one-way arrow at a switchback sits on the lane, and joins lanes
    # both ways across a merged junction. No app.js option goes with
    # it; it is pinned for the look.
    #
    # app.js relies on 1.9.0 for the look of a one-color dashed route
    # (dashDrawsBare): each dash is cased on its own with the gaps open
    # to the map, `cap: square` draws real square caps, and a dashed
    # lane ends in its dash's shape. An older build draws a solid
    # casing under the whole pattern, which shows in the gaps as a line.
    #
    # app.js calls `setArrowsFor`, which needs 1.10.0: the map decides
    # which stretches show a direction arrow and which way it points,
    # and the plugin draws them on the lanes. An older build has no
    # such method, and the lanes fail to load.
    #
    # 1.11.0 stacks crossing routes in one order per map, the same at
    # every zoom. No app.js option goes with it; it is pinned for the
    # look: an older build picks the order again at each zoom, so two
    # routes can swap which one is on top as the map zooms.
    #
    # 1.12.0 settles the stacking junction by junction: a route that
    # passes through a junction is drawn over the lanes that end there.
    # No option goes with it either.
    "maplibre-gl-lanes.js": "https://unpkg.com/maplibre-gl-lanes@1.12.0/dist/maplibre-gl-lanes.js",
}

# SHA-256 of each file above, checked after a download and on every cache
# read. The bytes are the app, and unpkg is the only party vouching for
# them; these were also checked against the npm registry tarballs (its
# dist.integrity), an independent source. To bump a pin, change the URL
# AND the hash here together: fetch the new file, compare it against the
# registry tarball for that version, then paste its `sha256sum`. A build
# fails on any mismatch, so a forgotten hash cannot ship quietly.
VENDOR_SHA256 = {
    "maplibre-gl.css": "a90798a1953017790e590f7e1bd35ff103a8a4263972cb47290b78adf86f8c20",
    "maplibre-gl.mjs": "4e2ae64b895d3e7830fafb50b17a3ef4a11ccd648e5ddcc7c35d6263a4e4b8f1",
    "maplibre-gl-worker.mjs": "ca8f8620e73ccfbb761624c9a54773630c7e2cff6ce1d2db52839a801aaddba8",
    "pmtiles.js": "36bcbe1ba97cc07b3fc90cee9cba11729b04e25ec8790cf65a0787d5b38e091b",
    "basemaps.js": "551864f01da1bfe3005e99987197f22f56d0c35f9a10fa1727a889e2434af16d",
    "maplibre-contour.js": "055e45d0a76aaeaaf5a96765b8ce524abba3272456be75e715081e235ebd1262",
    "uqr.mjs": "7f0e61c2f13bb3724edee7bfb876e13c54ac9ee4fcfa283c9fa93cfb1241c325",
    "maplibre-gl-lanes.js": "3c408163486149fdc91ec48c74dc1df4fc9c414401be1141ca4af7d66e1f36a8",
}

# Local fixes to a file above, as (old, new) text pairs, applied to the
# build's copy after the pristine download passed its hash. Each `old`
# must occur exactly once or the build fails, so a pin bump that moves
# the code cannot ship unpatched without anyone noticing. Keep this to
# fixes that are waiting on an upstream release, and drop each one when
# the pinned version has it.
VENDOR_PATCHES = {
    # Hillshade seam after a light/dark switch. The switch reloads the
    # terrain tiles in place. A raster-dem tile's record of which
    # neighbors have filled its 1 px border is reset when its request
    # starts, so a neighbor that finishes first fills the border of the
    # data about to be replaced and marks it done, and the new data
    # keeps its own edge: a faint line along the tile edge. The fix
    # resets the record again when the new data arrives. Not fixed
    # upstream as of 6.21.0; remove when a pinned release has it.
    "maplibre-gl.mjs": [
        (
            "e.dem=await e.actor.sendAsync({type:`LDT`,data:i}),e.needsHillshadePrepare=!0",
            "e.dem=await e.actor.sendAsync({type:`LDT`,data:i}),"
            "e.neighboringTiles=this._getNeighboringTiles(e.tileID),e.needsHillshadePrepare=!0",
        ),
    ],
}

# The license text for every file above, by file under assets/licenses/.
# MIT and BSD-3-Clause both ask that the copyright notice and the license
# travel with copies, most of these files ship without a header, and each
# built map is a copy. The build joins the texts into vendor/LICENSES.txt
# beside the libraries (the About panel does not link to it). A library
# added above without an entry here fails the tests, so a new one cannot
# ship without its notice.
VENDOR_LICENSES = {
    "maplibre-gl.css": "maplibre-gl.txt",
    "maplibre-gl.mjs": "maplibre-gl.txt",
    "maplibre-gl-worker.mjs": "maplibre-gl.txt",
    "pmtiles.js": "pmtiles.txt",
    "basemaps.js": "protomaps-basemaps.txt",
    "maplibre-contour.js": "maplibre-contour.txt",
    "uqr.mjs": "uqr.txt",
    "maplibre-gl-lanes.js": "maplibre-gl-lanes.txt",
}

# Bundled work that is not a vendor/ file but asks the same: heading to
# license file. The UI icons are Material Design Icons paths, inline in
# index.html and app.js, and Apache 2.0 asks for a copy of the license.
EXTRA_LICENSES = {
    "Material Design Icons (the UI icons, inline in the page)": "material-design-icons.txt",
}

# The name vendor/ ships the joined texts under.
VENDOR_LICENSES_FILE = "LICENSES.txt"
