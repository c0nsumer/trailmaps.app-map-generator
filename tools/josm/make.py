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

The kinds are in kinds.py and the CSS color names are in css_colors.py. Nothing
else names a kind by hand. The README says how to add one.
"""

import io
import re
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))

from css_colors import CSS_COLORS  # noqa: E402
from kinds import FALLBACK_GLYPH, KINDS  # noqa: E402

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

    The paint style draws the fill under it, so one icon serves every colour.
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
        '<path fill="none" stroke="#FFD400" stroke-width="4" d="M2,12H22"/>'
        '<path fill="none" stroke="#000000" stroke-width="4" stroke-dasharray="5 2.5" d="M2,12H22"/>'
    ),
    "zone": (
        '<path fill="#2E6FD9" fill-opacity="0.35" stroke="#2E6FD9" stroke-width="2" '
        'stroke-linejoin="round" d="M3,6L20,3L21,19L5,21Z"/>'
    ),
    "line": (
        '<path fill="none" stroke="#263238" stroke-width="6" stroke-linecap="round" d="M4,19L20,5"/>'
        '<path fill="none" stroke="#ECEFF1" stroke-width="3.5" stroke-linecap="round" d="M4,19L20,5"/>'
    ),
    # A location has no chip on the map: it is its name in a label.
    "location-label": (
        f'<rect x="1" y="6" width="22" height="12" rx="3" fill="#FFFFFF"/>'
        f'<rect x="2.5" y="7.5" width="19" height="9" rx="1.5" fill="{EVENT_RED}"/>'
        '<path fill="none" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" d="M6,12H18"/>'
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
    # A location has no chip on the map (see "location-label" above).
    del glyphs["location"]
    for name, path in glyphs.items():
        files[f"{name}.svg"] = menu_chip(path)
        for ink in INK:
            files[f"chip/{name}-{ink}.svg"] = map_chip(path, ink)
    files["chip/shadow.svg"] = map_shadow()
    for name, body in MENU_ICONS.items():
        files[f"{name}.svg"] = _svg(24, body)
    return files


# ----------------------------------------------------------------------
# The generated parts of the preset and the style
# ----------------------------------------------------------------------


def preset_kinds():
    lines = []
    for kind, (name, _mdi, _path) in KINDS.items():
        if kind == "location":
            lines.append(
                f'        <list_entry value="{kind}" display_value="{name}" '
                'short_description="A named spot, drawn as a name label. '
                'The group says what it is for (eg: Marshals)." icon="icons/location-label.svg" />'
            )
        else:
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
    course = 'relation[type=route]{}[JOSM_search("child type=event role:course")] > way::tm_course'
    rules = [
        "/* A colour= the map would use: a 3 or 6 digit hex colour, or a CSS colour name. */",
        f'{member}[colour=~/^{HEX}$/] {{ tm_colour: tag("colour"); }}',
        f'{member}[colour=~{_names_regex(known)}] {{ tm_colour: lower(tag("colour")); }}',
    ]
    rules += [
        f'{member}[colour=~{_names_regex([name])}] {{ tm_colour: "{CSS_COLORS[name]}"; }}' for name in sorted(by_hand)
    ]
    rules += [
        "",
        "/* The same for a course, whose colour= is on its route relation. */",
        course.format(f"[colour=~/^{HEX}$/]") + ' { color: parent_tag("colour"); }',
        course.format(f"[colour=~{_names_regex(known)}]") + ' { color: lower(parent_tag("colour")); }',
    ]
    rules += [
        course.format(f"[colour=~{_names_regex([name])}]") + f" {{ color: {CSS_COLORS[name]}; }}"
        for name in sorted(by_hand)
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
        "/* A point on a pale colour takes the dark glyph, by the app's rule: white",
        f"   unless {INK['dark']} has the higher WCAG contrast. That is a luminance",
        f"   over {DARK_ABOVE:.4f}. The names are worked out by make.py. */",
        f'{POINT}[colour=~{_names_regex(pale)}] {{ tm_ink: "dark"; }}',
        f"{POINT}[colour=~/^{HEX}$/] {{\n{channels}\n}}",
        f'{POINT}[is_prop_set("tm_r")] {{\n    tm_luminance: eval({linear});\n}}',
        f'{POINT}[is_prop_set("tm_luminance")][prop("tm_luminance") > {DARK_ABOVE:.4f}] {{ tm_ink: "dark"; }}',
    ]
    return "\n".join(rules)


def _warning(selector, level, message):
    return f'{selector} {{\n    {level}: tr("{message}");\n    group: tr("trailmaps.app event");\n}}'


def validator_kinds():
    kinds = "|".join(KINDS)
    return "\n\n".join(
        [
            _warning(
                f"{POINT}[kind][kind!~/^({kinds})$/]",
                "throwWarning",
                "event point with an unknown kind= (it draws as a flag)",
            ),
            _warning(
                f'node[kind=~/^({kinds})$/][!JOSM_search("child type=event")]',
                "throwOther",
                "node with an event kind= that is in no event relation (add it to the event with the role point)",
            ),
        ]
    )


def validator_colours():
    usable = "/^(?i)(" + HEX + "|" + "|".join(sorted(CSS_COLORS)) + ")$/"
    return _warning(
        f"relation[type=event] > *[colour][colour!~{usable}]",
        "throwWarning",
        "colour= that the map cannot use (it takes a CSS color name, or a 3 or 6 digit hex color; the default is drawn)",
    )


def _fill(text, name, body, opener, closer):
    """Put body between the BEGIN GENERATED and END GENERATED lines for name."""
    begin = f"{opener} BEGIN GENERATED: {name} (by make.py from kinds.py; do not edit) {closer}"
    end = f"{opener} END GENERATED: {name} {closer}"
    pattern = re.compile(r"([ \t]*)" + re.escape(begin) + r"\n(?:.*?\n)?[ \t]*" + re.escape(end), re.S)
    if len(pattern.findall(text)) != 1:
        raise SystemExit(f"make.py: expected one '{begin}' ... '{end}' pair")
    return pattern.sub(lambda m: f"{m.group(1)}{begin}\n{body}\n{m.group(1)}{end}", text)


def text_files():
    """The preset and the style with their generated parts filled in."""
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
        PRESET: _fill(preset, "kinds", preset_kinds(), "<!--", "-->"),
        STYLE: _fill(
            _fill(style, "kinds", style_kinds(), "/*", "*/"),
            "colours",
            style_colours(),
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
            held = [(i.filename, z.read(i), i.date_time, i.external_attr, i.compress_type) for i in z.infolist()]
    except zipfile.BadZipFile:
        return False
    return held == [(n, d, (1980, 1, 1, 0, 0, 0), 0o100644 << 16, zipfile.ZIP_DEFLATED) for n, d in entries]


def main():
    check = "--check" in sys.argv[1:]
    texts = text_files()
    icons = icon_files()
    wanted = dict(texts)
    wanted.update({f"icons/{name}": text for name, text in icons.items()})

    stale = [name for name, text in wanted.items() if not (ROOT / name).is_file() or (ROOT / name).read_text() != text]
    on_disk = {str(p.relative_to(ROOT)) for p in (ROOT / "icons").rglob("*.svg")}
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
