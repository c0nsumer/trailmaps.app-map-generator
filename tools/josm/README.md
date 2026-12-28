# JOSM Support Files for trailmaps.app Event Relations

A tagging preset, a map paint style, and validator rules for
[JOSM](https://josm.openstreetmap.de/), for editing the `type=event` relation
that a trailmaps.app event map is built from. The preset fills in the tags and
roles. The paint style draws the event's courses, points, zones, and lines as
the built map does (as far as JOSM can), so they're easy to tell from the park's
own data. The validator rules list what the map's build would warn about, drop,
or stop on.

These tags are trailmaps.app's own. They are not OpenStreetMap tags or presets,
and a file that holds an event relation is private: it must never be uploaded to
OpenStreetMap. Keep `upload='never'` on the file's `<osm>` element.

The schema itself is in [`docs/event-mode.md`](../../docs/event-mode.md). As of
this writing (2026-Dec-27) these files match it, and were checked against JOSM
r19700.

## Files

- `trailmaps-event-preset.xml`: the tagging preset.
- `trailmaps-event.mapcss`: the map paint style.
- `trailmaps-event.validator.mapcss`: the validator rules.
- `kinds.py`: the kinds of a point. The one list everything else is made from.
- `css_colors.py`: the CSS color names a `colour=` may hold.
- `make.py`: writes the icons, the kind, colour, and course parts of the preset, the
  style, and the validator rules, and the zip.
- `icons/`: the icons (written by `make.py`).
- `trailmaps-event-josm.zip`: the preset, the style, and the icons in one file,
  which is what JOSM loads (written by `make.py`, and kept in git).
- `check/`: a check of all of the above against JOSM itself.

## Loading in JOSM

JOSM loads the one zip as both a preset and a style, and finds the icons inside
it. The validator rules load from their own file.

The zip in the repo is ready to use as downloaded, so there's nothing to build:
download `tools/josm/trailmaps-event-josm.zip` (and
`tools/josm/trailmaps-event.validator.mapcss` for the validator rules), or use
them from a clone.

For the preset:

1. Go to Presets -> Preset preferences.
2. Click the + beside Active presets.
3. In URL / File pick `tools/josm/trailmaps-event-josm.zip`, and click OK
   twice.

The items are then under Presets -> trailmaps.app Event, and in the preset
search (F3).

And for the paint style:

1. Go to Edit -> Preferences -> Map Paint Styles. (The Map Paint Styles panel's
   own preferences button goes to the same place.)
2. Click the + beside Active styles.
3. In URL / File pick `tools/josm/trailmaps-event-josm.zip`, and click OK
   twice.

The style is added on top of a base style, so leave one on: JOSM's default
style, or Potlatch 2. In the Active styles list the event style has to be below
the base style, as a style lower in the list wins. If you add or turn on
Potlatch 2 after this style, move this style back down below it (the arrow
buttons beside the list do that).

And for the validator rules:

1. Go to Edit -> Preferences -> Data validator -> Tag checker rules.
2. Click the + beside Active rules.
3. In URL / File pick `tools/josm/trailmaps-event.validator.mapcss`, and click
   OK twice.

(The rules aren't in the zip. With two `.mapcss` files in one zip, JOSM takes
the wrong one as the paint style.)

To see it all working, open
[`configs/example/example-event.osm`](../../configs/example/example-event.osm).

After changing anything here, run `python3 tools/josm/make.py` from the repo
root, which writes the zip again, and restart JOSM. (A style alone reloads from
the Map Paint Styles panel: right click it and pick Reload from file.) `make.py`
writes the zip only when what's in it changed, so it only shows up in
`git status` then. Commit it with the change. (Made twice on one machine, the
zip is the same byte for byte. Another machine's zlib can pack the same files to
different bytes, which is why `make.py` compares what's in the zip.)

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
- Event Point: a node, with `name`, `kind`, `colour`, `description`,
  `directions=yes`, and `group`. Kind is a list of the sixteen kinds, each with
  its icon. Group is a list of the two values, `infield` and `course`.
- Event Zone: a closed way, with `name`, `colour`, `description`, and `group`.
- Event Line: a way, with `name`, `colour`, and `group`.

Each field says whether it's optional, and what the map does without it.

A preset sets tags, and nothing else. What makes a node a point (or a way a
zone) is its role in the event relation, so each member still has to be added
to the relation by hand. In the relation editor the Role box offers the five
roles: `course`, `no_preride`, `point`, `zone`, and `line`. JOSM's validator
then warns about a role that isn't one of the five, and about a member of the
wrong type for its role (eg: a way as a `point`).

A group is one of the map's two sets, Infield and On Course. Each is an on/off
row in the map's Options and a category in its Search. `group=` is optional, and
only for exceptions: with none, a point is sorted by its kind, and a zone or
line is Infield.

- On Course: start, finish, lap, split, merge, token, aid, water, post, and
  neutral support.
- Infield: parking, toilets, medical, food, info, and awards.

A point with no kind and no group is always shown. The build warns about any
other `group=` value and ignores it.

## The paint style

Every rule but one selects through the event relation, so anything that isn't
in an event keeps the base style's look. (The one is the Potlatch 2 setting,
below.)

- Course: a solid band under the trail's own line, in the course's `colour=`
  (gray with none, or with one the map can't use).
- A way in two or more courses: each course's color. The first is the band, and
  each of the others is a ring around it, 4 px to a side. A course with no
  `colour=` is the outermost ring, in gray.
- Race-day-only route: the map's hazard tape, in diagonal black and yellow
  (#FFD400) stripes. Where no course rides the way, the way is a lane of it.
  Where a course does, the course keeps its band, and a strip of tape runs down
  each side of it.
- Route label: the names of the event routes a way is in, in small bold text
  along the way (eg: "Long Course + Short Course"). It's left off a way that's
  too short for it at the current zoom, so zoom in to see it there.
- A way that's only in one of the park's own route relations gets no band and no
  label. So a way with no band is in no course.
- Zone: a translucent fill with a solid outline in its `colour=` (gray with
  none), and its name in the middle.
- Line: a plain line in its `colour=`. With none it's light with a dark edge.
- Point: the app's chip, to the app's own numbers (from `templates/style.css`).
  That's a 26 px box with 4 px corners, a 2 px white border, a 14 px glyph, and
  a soft shadow, with the point's name below. The fill is the point's `colour=`,
  or the event red (#D32F2F) with none. On a pale fill the glyph is near-black
  (#14140F), not white, by the same contrast rule the app uses. An unknown
  kind, or no kind, gets the flag.
- Post (a point with `kind=post`): a chip with a pin glyph, like any other
  point.

A `colour=` draws when the map would use it: a 3 or 6 digit hex color, or a CSS
color name in any case. Anything else (eg: `#RRGGBBAA`, or `wite`) keeps the
default look, as the build drops it.

Mistakes draw in magenta, so they're hard to miss:

- A zone that isn't closed: a magenta dash and "not closed". (The build stops on
  this.)
- A way under any role but `zone` or `line`, or a node under any role but
  `point`: a magenta dash or ring, and "event role?". (The build drops these,
  and they're gone from the park's own data too.)
- The ways of a relation under any role but `course` or `no_preride` (eg: a
  multipolygon as a zone, or a route under `courses`): the same magenta dash.

The style has four settings, in the Map Paint Styles panel's right-click menu:

- Show a member's group= after its name: on (It adds `[Infield]` or
  `[On Course]` to the label of a point or zone that has a `group=`. A member
  with none shows nothing, though the map still sorts it by its kind.)
- Labels for a dark background: on (Light text with a dark edge, as the app's
  dark mode has. Turn it off over the Potlatch 2 style, which has a light
  background, or over light imagery. Labels then have the light mode's dark text
  with a light edge.)
- Name the event routes along each way they use: on (The route labels.)
- Highlight the event's routes only: on (The Potlatch 2 style washes every way
  of every route relation in one color, the park's own routes included. That
  wash says nothing about the event and it tints the course bands, so this
  setting hides it. Turn it off to get the wash back. With JOSM's default style
  the setting does nothing.)

## The validator rules

Run JOSM's validator (Shift+V, or the Validate button in the Validation Results
panel) and the findings are listed under "trailmaps.app Event". Every rule
selects through a `type=event` relation, so the park's own data is left alone.

Errors, which stop the build:

- A zone that isn't a closed way.
- A `course` or `no_preride` member that isn't a relation.

Warnings, which the build drops, ignores, or warns about:

- A member under a role that isn't one of the five.
- A point that isn't a node, or a zone or line that isn't a way.
- A point, zone, or line that is one of the park's own objects (it has eg:
  `highway=` or `amenity=`). It would be gone from the park's data.
- A point with no `kind=`, or an unknown one (it draws as a flag).
- A `colour=` the map can't use, on a course, point, zone, or line.
- A `group=` on a point, zone, or line that isn't `infield` or `course`.
- A `group=` on a course.
- A `oneway=` on a course or race-day-only route, or a `directions=` on a point,
  with any value but `yes`. (The build reads only `yes`.)
- An event with no course and no race-day-only route. (The build stops, unless
  the map's config adds a route of its own.)

Informational, which are allowed but worth a look:

- An event with no `ref=`, or no `name=`. (The `ref` matters when a file holds
  more than one event.)
- A course or race-day-only route with no `name=`, or that isn't tagged
  `type=route`.
- A `colour=` on a race-day-only route, where it isn't used.
- A new node or way with a `kind=` or a `group=` that is in no event relation.
  (New means never uploaded, which is every object you draw in an event file.)

JOSM hides the informational level by default. To see those, turn on Edit ->
Preferences -> Data validator -> Tests -> Show informational level.

The rules don't cover everything the build checks. Among what they can't see:
whether the file has `upload='never'`, whether a directed course's ways connect
in order, whether a course rides a one-way trail in reverse, and whether two
events share a `ref=`.

## Where JOSM differs from the map

- The style shows the map's default look. A map's own styling is in its YAML,
  which JOSM never sees, so it doesn't show here (eg: with
  `event_mode.poi_color` set, a point with no `colour=` is still #D32F2F).
- A post is a bordered label on the map: the name on the app's sheet color,
  with a 2 px border in the point's color. JOSM can't draw a box behind text, so
  a post is a chip with a pin glyph there, and its name is below.
- Labels are in JOSM's own font, not the app's Inter, and in bold, as JOSM has
  no semi-bold.
- A way in two or more courses shows them as a band with rings. (The built map
  draws them side by side.) The order is that of the `colour=` values, not of
  the courses in the event, and two courses in one color show as one band.
- The style looks at the first six `colour=` values, and the first six names,
  among all the relations a way is in. A way in more relations than that can
  miss a name, or show a course's band in gray. It always has a band if it's in
  a course.
- A file with two events draws both at once: the style can't tell one event's
  routes from the other's.
- A course that is a super-relation (a relation of route relations) isn't drawn.
  The build takes one, but the style only looks at the ways of the course
  relation itself.
- A route label is left off when the way looks too short for it, and at any zoom
  below 15. The style works the way's length in pixels out from its length and
  the zoom, and guesses the label's width at 6 px a character. If JOSM's font is
  wider than that, a label that doesn't quite fit can be drawn in a corner of
  the map view.
- Course direction isn't drawn. A paint style can't see the order of a route's
  members, so there are no arrows. JOSM's relation editor shows whether the
  members connect in order.
- A tagged point, zone, or line that was never added to the event looks like any
  other node or way. (The validator rules find one by its `kind=` or `group=`,
  at the informational level. A zone or line with no `group=` has no tag to find
  it by.)

## Adding a kind

A kind is in one place: `kinds.py`. Add a line to `KINDS` with the kind, the
map's name for it, and the Material Design Icons name and path, in the same
order as the map generator's list. Then:

```bash
python3 tools/josm/make.py
```

That writes the kind's icons, its entry in the preset's Kind list, its rule in
the style, and its place in the validator's list of kinds. It also writes the
zip again. To take a kind away, delete its line and run `make.py`, which
removes its icons too.

The kind also has to exist in the map generator itself (`EVENT_KINDS` in
`scripts/validate_config.py`, and its glyph in `templates/app.js`), or the build
treats it as unknown.

The parts of the preset, the style, and the validator rules between
`BEGIN GENERATED` and `END GENERATED` are written by `make.py`, so don't edit
those by hand. The rest of each file is edited as usual.

## Checking it

To check that nothing is out of step with `kinds.py`, and that the zip holds
exactly the current preset, style, and icons (this needs only Python, and
writes nothing):

```bash
python3 tools/josm/make.py --check
```

To check everything against JOSM itself, with no JOSM installed:

```bash
tools/josm/check/run.sh
```

This needs Docker, and the network the first time: it builds a small image (a
JDK and `xmllint`) and downloads JOSM's tested jar into `dist/`. It then:

- validates the preset against JOSM's own `tagging-preset.xsd`,
- loads the zip as a preset and as a style, and the validator rules, with JOSM's
  own classes,
- applies the style and the rules to the example event and to
  `check/mistakes.osm`, and
- renders both with JOSM's renderer to `dist/check-example.png` and
  `dist/check-mistakes.png`.

It fails on a parse error, an icon that doesn't load (the kinds' icons in the
preset's list included), a color JOSM can't read, a CSS color name JOSM doesn't
know (but `rebeccapurple`, which the style handles itself), or any warning in
JOSM's log. In `check/mistakes.osm` it fails on a point that draws in the wrong
fill or glyph color, a way with the wrong course bands, hazard tape, or route
label, and a route label that isn't left off when zoomed out. It also fails if
the validator rules flag anything in the example event, or flag an object of
`check/mistakes.osm` at any level but the one the object names (or flag one that
names none). The two images are there to look at: the check can't judge them.

The check runs the style with its settings as they come, and only at the two
zooms above. It prints each setting's label as JOSM shows it.

`check/mistakes.osm` holds one point of every kind, points and zones in each
sort of `colour=`, ways in one, two, and three courses and in one of the park's
own routes, a way in more relations than the style looks at, and each mistake
the style or the rules mark. Its `check:`
tags say what the check expects of an object. It isn't an example of a good
event file.

## Icons

The kind glyphs are [Material Design Icons](https://pictogrammers.com/library/mdi/)
by Pictogrammers (@mdi/svg 7.4.47), under the Apache 2.0 license. They're the
same glyphs the built map uses. The license text is in
`icons/LICENSE-material-design-icons.txt`. The other menu icons (event, course,
race-day-only, zone, line, and warning) are drawn by `make.py`. So are the two
tape tiles in `icons/tape/`, which JOSM lays end to end along a way.
