# JOSM support files for trailmaps.app event relations

A tagging preset and a map paint style for [JOSM](https://josm.openstreetmap.de/),
for editing the `type=event` relation that a trailmaps.app event map is built
from. The preset fills in the tags and roles. The paint style draws the event's
courses, points, zones, and lines roughly as the built map does, so they're easy
to tell from the park's own data.

These tags are trailmaps.app's own. They are not OpenStreetMap tags or presets,
and a file that holds an event relation is private: it must never be uploaded to
OpenStreetMap. Keep `upload='never'` on the file's `<osm>` element.

The schema itself is in [`docs/event-mode.md`](../../docs/event-mode.md). As of
this writing (2026-Dec-27) these files match it, and were checked against JOSM
r19700.

## Files

- `trailmaps-event-preset.xml`: the tagging preset.
- `trailmaps-event.mapcss`: the map paint style.
- `icons/`: the icons both of them use (written by `make_icons.py`).
- `dist/trailmaps-event-josm.zip`: all of the above in one file, which is what
  JOSM loads (written by `build_zip.py`, and not kept in git).

## Loading in JOSM

JOSM loads the one zip as both a preset and a style, and finds the icons inside
it. Build it first, from the repo root:

```bash
python3 tools/josm/build_zip.py
```

Then, for the preset:

1. Go to Presets -> Preset preferences.
2. Click the + beside Active presets.
3. In URL / File pick `tools/josm/dist/trailmaps-event-josm.zip`, and click OK
   twice.

The items are then under Presets -> trailmaps.app Event, and in the preset
search (F3).

And for the paint style:

1. Go to Edit -> Preferences -> Map Paint Styles. (The Map Paint Styles panel's
   own preferences button goes to the same place.)
2. Click the + beside Active styles.
3. In URL / File pick `tools/josm/dist/trailmaps-event-josm.zip`, and click OK
   twice.

The style is added on top of JOSM's own, so leave the JOSM default style on.

To see it all working, open
[`configs/example/example-event.osm`](../../configs/example/example-event.osm).

After changing the preset, the style, or an icon, run `build_zip.py` again
and restart JOSM. (A style alone reloads from the Map Paint Styles panel: right
click it and pick Reload from file.)

The paint style also loads unzipped, straight from `trailmaps-event.mapcss`,
as it finds `icons/` beside itself. The preset loads unzipped too, but without
its icons.

## The preset

There are six items, under Presets -> trailmaps.app Event:

- Event: the `type=event` relation, with `name` and `ref`.
- Event Course: a route relation (`type=route`, `route=mtb`) with `name`,
  `colour`, and a check box for `oneway=yes`.
- Event Race-Day-Only Route: the same, for a `no_preride` member. It has no
  `colour`, as the map doesn't use it.
- Event Point: a node, with `name`, `kind`, `description`, `directions=yes`,
  and `group`.
- Event Zone: a closed way, with `name`, `colour`, `description`, and `group`.
- Event Line: a way, with `name`, `colour`, and `group`.

A preset sets tags, and nothing else. What makes a node a point (or a way a
zone) is its role in the event relation, so each member still has to be added
to the relation by hand. In the relation editor the Role box offers the five
roles: `course`, `no_preride`, `point`, `zone`, and `line`. JOSM's validator
then warns about a role that isn't one of the five, and about a member of the
wrong type for its role (eg: a way as a `point`).

The Group box completes from the group names already in the file, which helps
keep one spelling per group.

## The paint style

Every rule selects through the event relation, so anything that isn't in an
event keeps JOSM's normal look.

- Course: a wide translucent band under the trail, in the course's `colour=`
  (gray with none).
- Race-day-only route: a black and red dash under the trail.
- Zone: a translucent fill with a solid outline in its `colour=` (gray with
  none), and its name in the middle.
- Line: a plain line in its `colour=`. With none it's light with a dark edge.
- Point: an icon chip per `kind`, in the event red (#D32F2F), with its name
  below. A `location` is a pin with its name beside it. An unknown kind, or no
  kind, gets the flag.

A `colour=` draws when the map would use it: a 3 or 6 digit hex color, or a CSS
color name. Anything else (eg: `#RRGGBBAA`) keeps the default look, as the build
drops it.

Mistakes draw in magenta, so they're hard to miss:

- A zone that isn't closed: a magenta dash and "zone is not closed". (The build
  stops on this.)
- A way under any role but `zone` or `line`, or a node under any role but
  `point`: a magenta dash or ring, and "check its role". (The build drops these,
  and they're gone from the park's own data too.)

The style has one setting, in the Map Paint Styles panel's right-click menu:
"Show each member's group after its name" (on by default). It adds eg:
`[Marshals]` to a point's or zone's label.

## What it doesn't draw

- A way in two courses shows only one course's color. (The built map draws them
  side by side.) Select a course in the Relations panel to see all of it.
- Course direction. A paint style can't see the order of a route's members, so
  there are no arrows. JOSM's relation editor shows whether the members connect
  in order.
- A course or `no_preride` member that isn't a route relation. The validator
  warning from the preset covers this one.
- A tagged point, zone, or line that was never added to the event. It looks
  like any other node or way.
- A `colour=` name that isn't a real color (eg: `wite`) draws gray. JOSM also
  logs a warning for it.

## Adding a kind

A kind is in three places:

1. `make_icons.py`: add a line to `KINDS` with the Material Design Icons
   name and path, then run the script.
2. `trailmaps-event-preset.xml`: add a `list_entry` to the `kinds` chunk.
3. `trailmaps-event.mapcss`: add the kind to the list in the "kind= values of a
   point" rule.

Then run `build_zip.py`. The kind also has to exist in the map generator itself
(`EVENT_KINDS` in `scripts/validate_config.py`, and its glyph in
`templates/app.js`), or the build treats it as unknown.

## Icons

The kind glyphs are [Material Design Icons](https://pictogrammers.com/library/mdi/)
by Pictogrammers, under the Apache 2.0 license, the same glyphs the built map
uses. The license text is in `icons/LICENSE-material-design-icons.txt`. The menu
icons (event, course, race-day-only, zone, line, and warning) are drawn by
`make_icons.py`.
