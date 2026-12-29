#!/usr/bin/env python3
"""Make the JOSM support files from kinds.py.

    python3 tools/josm/make.py            write everything
    python3 tools/josm/make.py --check    write nothing; exit 1 if a file is out of step

It writes:

- icons/: the chip for each kind, drawn to the app's own numbers.
- The generated parts of trailmaps-event-preset.xml, trailmaps-event.mapcss,
  and trailmaps-event.validator.mapcss (between their BEGIN GENERATED and END
  GENERATED lines).
- trailmaps-event-josm.zip: the preset, the style, and the icons, for JOSM to
  load. It is kept in git, so it can be downloaded and used as it is. The
  validator rules load from their own file.

The kinds are in kinds.py and the CSS color names are in css_colors.py. The
README says how to add a kind.
"""

import io
import re
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))

from css_colors import CSS_COLORS  # noqa: E402
from kinds import FALLBACK_GLYPH, GROUPS, KINDS  # noqa: E402

PRESET = "trailmaps-event-preset.xml"
STYLE = "trailmaps-event.mapcss"
VALIDATOR = "trailmaps-event.validator.mapcss"
ZIP = "trailmaps-event-josm.zip"
ICON_LICENSE = "icons/LICENSE-material-design-icons.txt"

# The app's chip, from templates/style.css: .poi-marker and .event-poi-marker.
EVENT_RED = "#D32F2F"  # --event-poi-color's default
CHIP = 26  # --poi-marker-size
RADIUS = 4  # --poi-marker-radius
BORDER = 2  # --poi-marker-border, white
GLYPH = 14  # --poi-marker-svg-size
SHADOW_DY, SHADOW_BLUR, SHADOW_ALPHA = 1, 4, 0.3  # --poi-marker-map-shadow
# Room around the chip for its shadow, so the chip stays centered on the node.
MARGIN = 5

# The glyph on a chip, by the generator's on-accent rule (_best_text_color in
# scripts/colors.py): white unless the near-black has the higher contrast.
INK = {"light": "#FFFFFF", "dark": "#14140F"}


def _luminance(hex_color):
    """WCAG relative luminance of "#RRGGBB", as scripts/colors.py works it out."""

    def channel(c):
        c /= 255.0
        return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4

    r, g, b = (int(hex_color[i : i + 2], 16) for i in (1, 3, 5))
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)


def _contrast(lum_a, lum_b):
    return (max(lum_a, lum_b) + 0.05) / (min(lum_a, lum_b) + 0.05)


def ink_for(hex_color):
    """ "light" or "dark": which glyph a chip of this color takes. A tie is light."""
    lum = _luminance(hex_color)
    return "light" if _contrast(lum, 1.0) >= _contrast(lum, _luminance(INK["dark"])) else "dark"


# The same rule as one number: a fill takes the dark glyph when its luminance is
# over this. White wins when 1.05 / (L + 0.05) >= (L + 0.05) / (Ldark + 0.05).
DARK_ABOVE = (1.05 * (_luminance(INK["dark"]) + 0.05)) ** 0.5 - 0.05


# ----------------------------------------------------------------------
# Icons
# ----------------------------------------------------------------------


def _rounded_rect(x, y, size, r):
    """Path data for a square with rounded corners."""
    e = x + size
    f = y + size
    return (
        f"M{x + r},{y}H{e - r}A{r},{r} 0 0,1 {e},{y + r}V{f - r}A{r},{r} 0 0,1 {e - r},{f}"
        f"H{x + r}A{r},{r} 0 0,1 {x},{f - r}V{y + r}A{r},{r} 0 0,1 {x + r},{y}Z"
    )


def _svg(size, body):
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}" '
        f'viewBox="0 0 {size} {size}">{body}</svg>\n'
    )


def _glyph(path, at, fill):
    scale = GLYPH / 24
    offset = at + (CHIP - GLYPH) / 2
    return f'<path transform="translate({offset:g} {offset:g}) scale({scale:.5f})" fill="{fill}" d="{path}"/>'


def menu_chip(path):
    """The whole chip in the event red, with no shadow: for the preset's menus."""
    return _svg(
        CHIP,
        f'<path fill="#FFFFFF" d="{_rounded_rect(0, 0, CHIP, RADIUS)}"/>'
        f'<path fill="{EVENT_RED}" d="{_rounded_rect(BORDER, BORDER, CHIP - 2 * BORDER, RADIUS - BORDER)}"/>'
        + _glyph(path, 0, "#FFFFFF"),
    )


def map_chip(path, ink):
    """The chip's white border and glyph, with a clear middle.

    The paint style draws the fill under it, so one icon serves every color.
    """
    m = MARGIN
    outer = _rounded_rect(m, m, CHIP, RADIUS)
    inner = _rounded_rect(m + BORDER, m + BORDER, CHIP - 2 * BORDER, RADIUS - BORDER)
    return _svg(
        CHIP + 2 * m,
        f'<path fill="#FFFFFF" fill-rule="evenodd" d="{outer}{inner}"/>' + _glyph(path, m, INK[ink]),
    )


def map_shadow():
    """The chip's shadow alone. The paint style draws it under the fill."""
    m = MARGIN
    return _svg(
        CHIP + 2 * m,
        '<defs><filter id="blur" x="-50%" y="-50%" width="200%" height="200%">'
        f'<feGaussianBlur stdDeviation="{SHADOW_BLUR / 2:g}"/></filter></defs>'
        f'<path transform="translate(0 {SHADOW_DY})" fill="#000000" fill-opacity="{SHADOW_ALPHA}" '
        f'filter="url(#blur)" d="{_rounded_rect(m, m, CHIP, RADIUS)}"/>',
    )


# The hazard tape of a race-day-only route: diagonal stripes in the map's two
# default colors. One repeat is three times as long as the tape is wide, half
# in each color, and leans by three quarters of the width, as the map's own
# tile does (registerTapeImage in templates/app.js).
TAPE = ("#000000", "#FFD400")
TAPE_LANE = 6  # px: a race-day-only way that no course rides
TAPE_SIDE = 4  # px: down each side of a course's band
TAPE_EDGE = 1  # px: the outline past each edge of the tape
# The outline, by the background the labels are set for: the map's trailCasing
# in its light and dark looks (templates/app.js). Without it the black stripes
# are lost on a dark background.
TAPE_EDGES = {"light": ("#000000", 0.5), "dark": ("#FFFFFF", 0.3)}


def tape_tile(width, background):
    """One repeat of the stripes and their outline, for JOSM to lay end to end
    along a way."""
    w, h, lean, e = 3 * width, width, 0.75 * width, TAPE_EDGE
    stripe = "".join(
        f"M{x:g},{e}H{x + w / 2:g}L{x + w / 2 - lean:g},{e + h}H{x - lean:g}Z" for x in (0, w)
    )
    color, alpha = TAPE_EDGES[background]
    edge = f'<path fill="{color}" fill-opacity="{alpha}" d="M0,0H{w}V{e}H0ZM0,{e + h}H{w}V{h + 2 * e}H0Z"/>'
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h + 2 * e}" viewBox="0 0 {w} {h + 2 * e}">'
        f'<rect y="{e}" width="{w}" height="{h}" fill="{TAPE[0]}"/><path fill="{TAPE[1]}" d="{stripe}"/>{edge}</svg>\n'
    )


# Icons for the preset's menu entries that are not kinds. These are drawn
# here, not taken from Material Design Icons.
MENU_ICONS = {
    "event": (
        f'<rect x="1" y="1" width="22" height="22" rx="5" fill="{EVENT_RED}"/>'
        '<path fill="#FFFFFF" d="M12,4.5L14.2,9.4L19.5,10L15.5,13.6L16.6,18.8L12,16.1L7.4,18.8L8.5,13.6L4.5,10L9.8,9.4Z"/>'
    ),
    "course": (
        '<path fill="none" stroke="#7A1F5C" stroke-width="4" stroke-linecap="round" '
        'd="M3,19C3,9 12,17 12,9C12,3 21,8 21,4"/>'
    ),
    "no_preride": (
        '<clipPath id="bar"><rect x="1" y="8" width="22" height="8" rx="1"/></clipPath>'
        f'<g clip-path="url(#bar)"><rect x="0" y="8" width="24" height="8" fill="{TAPE[0]}"/>'
        f'<path fill="{TAPE[1]}" d="M-2,8H4L-2,16H-8ZM10,8H16L10,16H4ZM22,8H28L22,16H16Z"/></g>'
    ),
    "zone": (
        '<path fill="#2E6FD9" fill-opacity="0.35" stroke="#2E6FD9" stroke-width="2" '
        'stroke-linejoin="round" d="M3,6L20,3L21,19L5,21Z"/>'
    ),
    "line": (
        '<path fill="none" stroke="#263238" stroke-width="6" stroke-linecap="round" d="M4,19L20,5"/>'
        '<path fill="none" stroke="#ECEFF1" stroke-width="3.5" stroke-linecap="round" d="M4,19L20,5"/>'
    ),
    "warning": (
        '<circle cx="12" cy="12" r="10" fill="none" stroke="#FF00FF" stroke-width="3"/>'
        '<path fill="#FF00FF" d="M10.7,6H13.3V14H10.7ZM10.7,15.6H13.3V18.2H10.7Z"/>'
    ),
}


def icon_files():
    """Every icon as {path under icons/: text}."""
    files = {}
    glyphs = {kind: path for kind, (_name, _mdi, path) in KINDS.items()}
    glyphs["flag"] = FALLBACK_GLYPH[1]
    for name, path in glyphs.items():
        files[f"{name}.svg"] = menu_chip(path)
        for ink in INK:
            files[f"chip/{name}-{ink}.svg"] = map_chip(path, ink)
    files["chip/shadow.svg"] = map_shadow()
    for background in TAPE_EDGES:
        files[f"tape/lane-on-{background}.svg"] = tape_tile(TAPE_LANE, background)
        files[f"tape/side-on-{background}.svg"] = tape_tile(TAPE_SIDE, background)
    for group, (_name, _mdi, path) in GROUPS.items():
        files[f"group-{group}.svg"] = menu_chip(path)
    for name, body in MENU_ICONS.items():
        files[f"{name}.svg"] = _svg(24, body)
    return files


# ----------------------------------------------------------------------
# The generated parts of the preset, the style, and the validator rules
# ----------------------------------------------------------------------


def preset_groups():
    return "\n".join(
        f'            <list_entry value="{group}" display_value="{name}" icon="icons/group-{group}.svg" />'
        for group, (name, _mdi, _path) in GROUPS.items()
    )


def preset_kinds():
    lines = []
    for kind, (name, _mdi, _path) in KINDS.items():
        lines.append(f'        <list_entry value="{kind}" display_value="{name}" icon="icons/{kind}.svg" />')
    return "\n".join(lines)


POINT = "relation[type=event] >[role=point] node"
HEX = "#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})"


def style_kinds():
    rules = []
    for kind, (name, _mdi, _path) in KINDS.items():
        rules.append(f'{POINT}[kind={kind}] {{ tm_glyph: "{kind}"; tm_kind_name: "{name}"; }}')
    return "\n".join(rules)


def _names_regex(names):
    return "/^(?i)(" + "|".join(sorted(names)) + ")$/"


def style_colours():
    """Which colour= values are used, and which of them take the dark glyph."""
    # JOSM knows every CSS name but this one.
    by_hand = {"rebeccapurple"}
    known = set(CSS_COLORS) - by_hand
    pale = {name for name, value in CSS_COLORS.items() if ink_for(value) == "dark"}
    member = "relation[type=event] > *"
    rules = [
        "/* A colour= the map would use: a 3 or 6 digit hex color, or a CSS color name. */",
        f'{member}[colour=~/^{HEX}$/] {{ tm_colour: tag("colour"); }}',
        f'{member}[colour=~{_names_regex(known)}] {{ tm_colour: lower(tag("colour")); }}',
    ]
    rules += [
        f'{member}[colour=~{_names_regex([name])}] {{ tm_colour: "{CSS_COLORS[name]}"; }}' for name in sorted(by_hand)
    ]
    channels = "\n".join(
        f'    tm_{c}: {fn}(html2color(tag("colour")));' for c, fn in (("r", "red"), ("g", "green"), ("b", "blue"))
    )
    # Multiplied by reciprocals: JOSM reads two "/" in one expression as a regex.
    linear = " + ".join(
        f'{weight} * cond(prop("tm_{c}") <= 0.03928, prop("tm_{c}") * {1 / 12.92:.10f}, '
        f'exp(2.4 * log((prop("tm_{c}") + 0.055) * {1 / 1.055:.10f})))'
        for c, weight in (("r", "0.2126"), ("g", "0.7152"), ("b", "0.0722"))
    )
    rules += [
        "",
        "/* A point on a pale color takes the dark glyph, by the app's rule: white",
        f"   unless {INK['dark']} has the higher WCAG contrast. That is a luminance",
        f"   over {DARK_ABOVE:.4f}. The names are worked out by make.py. */",
        f'{POINT}[colour=~{_names_regex(pale)}] {{ tm_ink: "dark"; }}',
        f"{POINT}[colour=~/^{HEX}$/] {{\n{channels}\n}}",
        f'{POINT}[is_prop_set("tm_r")] {{\n    tm_luminance: eval({linear});\n}}',
        f'{POINT}[is_prop_set("tm_luminance")][prop("tm_luminance") > {DARK_ABOVE:.4f}] {{ tm_ink: "dark"; }}',
    ]
    return "\n".join(rules)


# How many of a way's routes the style looks at: the colors of its courses,
# and the names of its event routes. JOSM gives a way the colour= values (and
# the name= values) of all the relations it is in, as one sorted list each, so
# the park's own routes take up places in it too.
ROUTE_SLOTS = 6
BAND = 11  # px: the band of a way's first course
RING = 8  # px: what each further course adds to the width (half on each side)
NO_COLOUR = "#9E9E9E"
LABEL_GLYPH = 6  # px: room allowed for each character of a route label
# Web Mercator meters to a pixel at zoom 0. A way is at least this many pixels
# long at zoom z: its length in meters, times 2 to the z, divided by this.
ZOOM_0 = 156543.03
LABEL_ZOOMS = range(15, 24)


def style_courses():
    """The band of each course a way is in, its hazard tape, and the names of
    its event routes.

    MapCSS matches a way to one parent relation only, so a way in two courses
    cannot be styled once for each. Instead the way asks for the colour= of
    every relation it is in, and a search then says which of those belong to
    one of the event's courses. Each such color takes the next band out."""
    in_course = 'way[is_prop_set("tm_in_course", "default")]'
    in_plain_course = 'way[is_prop_set("tm_in_plain_course", "default")]'
    in_no_preride = 'way[is_prop_set("tm_in_no_preride", "default")]'
    and_in_course = '[is_prop_set("tm_in_course", "default")]'
    and_in_plain_course = '[is_prop_set("tm_in_plain_course", "default")]'
    not_in_course = '[!is_prop_set("tm_in_course", "default")]'
    by_hand = "rebeccapurple"  # JOSM knows every CSS name but this one
    usable = "^(#([0-9a-f]{3}|[0-9a-f]{6})|" + "|".join(sorted(CSS_COLORS)) + ")$"

    def search(key, value, roles):
        # The value goes into a search inside double quotes.
        quoted = f'replace(replace({value}, "\\\\", "\\\\\\\\"), "\\"", "\\\\\\"")'
        return f'JOSM_search(concat("child ({roles} {key}=\\"", {quoted}, "\\" child type=event)"))'

    def is_role(role, more=""):
        return f'relation{more}[JOSM_search("child type=event role:{role}")] > way'

    last = f'any(prop("tm_next", "tm_course_{ROUTE_SLOTS - 1}"), 0)'
    rules = [
        "/* Which ways are in the event's routes. They are marked on the default",
        "   layer, so the rules below run on these ways alone. */",
        f"{is_role('course')} {{ tm_in_course: 1; }}",
        f"{is_role('course', '[!colour]')}{and_in_course} {{ tm_in_plain_course: 1; }}",
        f"{is_role('no_preride')} {{ tm_in_no_preride: 1; }}",
        "",
    ]
    for slot in range(ROUTE_SLOTS):
        layer = f"tm_course_{slot}"
        before = f'any(prop("tm_next", "tm_course_{slot - 1}"), 0)' if slot else "0"
        colour = f'prop("tm_route_colour", "{layer}")'
        # A search takes no account of case, so "Orange" and "orange" would
        # each find the same course: a color is drawn once.
        new = "".join(
            f'[lower({colour}) != any(prop("tm_drawn", "tm_course_{earlier}"), "")]' for earlier in range(slot)
        )
        rules += [
            f"/* The colour= in place {slot + 1} of the way's relations. */",
            f"{in_course}::{layer} {{\n"
            f'    tm_route_colour: get(parent_tags("colour"), {slot});\n'
            f"    tm_rank: {before};\n"
            f"    tm_next: {before};\n"
            "}",
            f'{in_course}[is_prop_set("tm_route_colour", "{layer}")]{new}'
            f'[{search("colour", colour, "role:course")}]::{layer} {{\n'
            f"    z-index: {-5 - slot / 100:.2f};\n"
            f'    width: eval({BAND} + {RING} * prop("tm_rank"));\n'
            f'    color: eval(cond(lower(prop("tm_route_colour")) == "{by_hand}", "{CSS_COLORS[by_hand]}", '
            f'cond(regexp_test("{usable}", lower(prop("tm_route_colour"))), lower(prop("tm_route_colour")), '
            f'"{NO_COLOUR}")));\n'
            "    opacity: 0.85;\n"
            '    tm_drawn: eval(lower(prop("tm_route_colour")));\n'
            '    tm_next: eval(prop("tm_rank") + 1);\n'
            "}",
            "",
        ]
    plain = (
        "    z-index: -5.99;\n"
        f"    width: eval({BAND} + {RING} * {last});\n"
        f"    color: {NO_COLOUR};\n"
        "    opacity: 0.85;\n"
    )
    def tape_image(name):
        return (
            f'eval(cond(setting("dark_background"), "icons/tape/{name}-on-dark.svg", '
            f'"icons/tape/{name}-on-light.svg"))'
        )

    outer = f'({BAND} + {RING} * (prop("tm_bands", "tm_tape") - 1)) * 0.5 + {TAPE_SIDE / 2 + TAPE_EDGE:g}'
    side = "\n".join(
        f"{in_no_preride}{and_in_course}::tm_tape_{name} {{\n"
        "    z-index: -4;\n"
        f"    repeat-image: {tape_image('side')};\n"
        "    repeat-image-align: center;\n"
        f"    repeat-image-offset: eval({sign}({outer}));\n"
        "}"
        for name, sign in (("left", ""), ("right", "-"))
    )
    rules += [
        "/* A course with no colour= is the outermost band, in gray. So is a course",
        f"   whose colour= was not among the first {ROUTE_SLOTS} of the way's relations: a way in",
        "   a course always has a band. */",
        f"{in_course}[{last} == 0]::tm_course_plain {{\n{plain}}}",
        f"{in_plain_course}::tm_course_plain {{\n{plain}}}",
        "",
        "/* A race-day-only route. Where no course rides the way, it is a lane of hazard tape.",
        "   Where one does, the tape runs down both sides of the course's bands, which",
        "   are as wide as the number of them (tm_bands) makes them. */",
        f"{in_no_preride}{and_in_course}::tm_tape {{ tm_bands: eval(max(1, {last})); }}",
        f"{in_no_preride}{and_in_plain_course}[{last} > 0]::tm_tape {{ tm_bands: eval({last} + 1); }}",
        f"{in_no_preride}{not_in_course}::tm_tape_lane {{\n"
        "    z-index: -4;\n"
        f"    repeat-image: {tape_image('lane')};\n"
        "    repeat-image-align: center;\n"
        "}",
        side,
        "",
        "/* The names of the event routes a way is in, of the names of all its",
        "   relations. A name is taken once, whatever its case. */",
    ]
    names = ['    tm_names: "";']
    for slot in range(ROUTE_SLOTS):
        name = f'get(parent_tags("name"), {slot})'
        seen = f' || lower({name}) == lower(any(get(parent_tags("name"), {slot - 1}), ""))' if slot else ""
        is_ours = search("name", name, "(role:course or role:no_preride)")
        names.append(
            f'    tm_names: eval(cond(any({name}, "") == ""{seen}, prop("tm_names"), cond({is_ours}, '
            f'cond(prop("tm_names") == "", {name}, concat(prop("tm_names"), " + ", {name})), prop("tm_names"))));'
        )
    body = "\n".join(names)
    rules += [
        f'{in_course}[setting("show_route_names")]::tm_route_names,\n'
        f'{in_no_preride}[setting("show_route_names")]::tm_route_names {{\n{body}\n}}',
        "",
        "/* The label is drawn only where the way is long enough for it: JOSM draws a",
        "   label that is longer than its way in a corner of the map. tm_min_z is the",
        "   first zoom at which the way is long enough, and there is no label below",
        f"   zoom {LABEL_ZOOMS[0]}. One rule matches a way, so its style is worked out again at one",
        "   zoom only, not at each. */",
    ]
    need = f'length(prop("tm_names")) * {LABEL_GLYPH} + {2 * LABEL_GLYPH}'
    min_z = "0"
    for zoom in reversed(LABEL_ZOOMS):
        min_z = f"cond(waylength() * {2**zoom / ZOOM_0:.6f} >= {need}, {zoom}, {min_z})"
    named = '[is_prop_set("tm_names", "tm_route_names")][prop("tm_names", "tm_route_names") != ""]'
    rules.append(f"way{named}::tm_route_names {{ tm_min_z: eval({min_z}); }}")
    for zoom in LABEL_ZOOMS:
        rules.append(
            f'way|z{zoom}-[is_prop_set("tm_min_z", "tm_route_names")][prop("tm_min_z", "tm_route_names") == {zoom}]'
            '::tm_route_names { text: prop("tm_names"); }'
        )
    return "\n".join(rules)


def _warning(selector, level, message):
    return f'{selector} {{\n    {level}: tr("{message}");\n    group: tr("trailmaps.app Event");\n}}'


def validator_kinds():
    kinds = "|".join(KINDS)
    return "\n\n".join(
        [
            _warning(
                f"{POINT}[kind][kind!~/^({kinds})$/]",
                "throwWarning",
                "event point with an unknown kind= (draws as a flag)",
            ),
            _warning(
                ",\n".join(
                    f'{what}:new[{key}][!JOSM_search("child type=event")]'
                    for what in ("node", "way")
                    for key in ("kind", "group")
                ),
                "throwWarning",
                "new node or way with kind= or group= that is in no event",
            ),
        ]
    )


def validator_colours():
    usable = "/^(?i)(" + HEX + "|" + "|".join(sorted(CSS_COLORS)) + ")$/"
    return _warning(
        f"relation[type=event] >[role=~/^(course|point|zone|line)$/] *[colour][colour!~{usable}]",
        "throwWarning",
        "unusable colour= (use a CSS color name or 3 or 6 digit hex; ignored)",
    )


def _fill(text, name, body, opener, closer):
    """Put body between the BEGIN GENERATED and END GENERATED lines for name."""
    begin = f"{opener} BEGIN GENERATED: {name} (by make.py; do not edit) {closer}"
    end = f"{opener} END GENERATED: {name} {closer}"
    pattern = re.compile(r"([ \t]*)" + re.escape(begin) + r"\n(?:.*?\n)?[ \t]*" + re.escape(end), re.S)
    if len(pattern.findall(text)) != 1:
        raise SystemExit(f"make.py: expected one '{begin}' ... '{end}' pair")
    return pattern.sub(lambda m: f"{m.group(1)}{begin}\n{body}\n{m.group(1)}{end}", text)


def text_files():
    """The preset, the style, and the validator rules with their generated parts filled in."""
    preset = (ROOT / PRESET).read_text()
    style = (ROOT / STYLE).read_text()
    validator = (ROOT / VALIDATOR).read_text()
    return {
        VALIDATOR: _fill(
            _fill(validator, "kinds", validator_kinds(), "/*", "*/"),
            "colours",
            validator_colours(),
            "/*",
            "*/",
        ),
        PRESET: _fill(
            _fill(preset, "kinds", preset_kinds(), "<!--", "-->"), "groups", preset_groups(), "<!--", "-->"
        ),
        STYLE: _fill(
            _fill(
                _fill(style, "kinds", style_kinds(), "/*", "*/"),
                "colours",
                style_colours(),
                "/*",
                "*/",
            ),
            "courses",
            style_courses(),
            "/*",
            "*/",
        ),
    }


# ----------------------------------------------------------------------


def zip_entries(texts, icons):
    """What the zip holds, in its order: the preset, the style, and the icons.
    The validator rules stay out of it: with two .mapcss files in one zip, JOSM
    takes the wrong one as the style."""
    entries = [(name, texts[name].encode()) for name in (PRESET, STYLE)]
    entries += [(f"icons/{name}", text.encode()) for name, text in sorted(icons.items())]
    entries.append((ICON_LICENSE, (ROOT / ICON_LICENSE).read_bytes()))
    return entries


def zip_bytes(entries):
    """The zip, the same each time for the same entries: every entry has the
    same fixed date and permissions, and nothing of the machine it is made on."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as z:
        for name, data in entries:
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.create_system = 3  # Unix, so the permissions below mean the same everywhere
            info.external_attr = 0o100644 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, data, compresslevel=9)
    return buffer.getvalue()


def zip_in_step(entries):
    """Whether the zip on disk holds exactly these entries, in this order, with
    the fixed date and permissions. It compares what is in the zip, not the
    file's bytes, as another zlib can pack the same entries differently."""
    path = ROOT / ZIP
    if not path.is_file():
        return False
    try:
        with zipfile.ZipFile(path) as z:
            held = [
                (i.filename, z.read(i), i.date_time, i.external_attr, i.compress_type, i.create_system)
                for i in z.infolist()
            ]
    except zipfile.BadZipFile:
        return False
    return held == [(n, d, (1980, 1, 1, 0, 0, 0), 0o100644 << 16, zipfile.ZIP_DEFLATED, 3) for n, d in entries]


def main():
    check = "--check" in sys.argv[1:]
    texts = text_files()
    icons = icon_files()
    wanted = dict(texts)
    wanted.update({f"icons/{name}": text for name, text in icons.items()})

    stale = [name for name, text in wanted.items() if not (ROOT / name).is_file() or (ROOT / name).read_text() != text]
    on_disk = {p.relative_to(ROOT).as_posix() for p in (ROOT / "icons").rglob("*.svg")}
    extra = sorted(on_disk - set(wanted))

    # The check's test file holds one point of every kind.
    fixture = (ROOT / "check" / "mistakes.osm").read_text()
    untested = [kind for kind in KINDS if f"<tag k='kind' v='{kind}' />" not in fixture]

    entries = zip_entries(texts, icons)
    zip_stale = bool(stale) or not zip_in_step(entries)

    if check:
        for kind in untested:
            print(f"no point of kind={kind} in check/mistakes.osm: add one")
        for name in stale:
            print(f"out of step with kinds.py: {name}")
        for name in extra:
            print(f"not made from kinds.py: {name}")
        if zip_stale:
            print(f"out of step with the files it is made from: {ZIP}")
        if stale or extra or zip_stale:
            print("run: python3 tools/josm/make.py")
        if stale or extra or zip_stale or untested:
            return 1
        print(f"in step: {len(KINDS)} kinds, {len(icons)} icons")
        return 0

    for name in stale:
        path = ROOT / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(wanted[name])
    for name in extra:
        (ROOT / name).unlink()
    # The zip is written only when what it holds has changed, so git stays clean.
    if zip_stale:
        (ROOT / ZIP).write_bytes(zip_bytes(entries))
    print(f"{len(KINDS)} kinds, {len(icons)} icons; {len(stale)} files written, {len(extra)} removed")
    print(f"{ZIP}: {'written' if zip_stale else 'already in step'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
