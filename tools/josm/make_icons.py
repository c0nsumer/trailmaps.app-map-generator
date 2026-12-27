#!/usr/bin/env python3
"""Write the SVG icons in icons/ that the preset and the paint style use.

Run it from anywhere:

    python3 tools/josm/make_icons.py

The glyph paths are Material Design Icons (Pictogrammers, Apache 2.0), the
same glyphs the built map draws. See icons/LICENSE-material-design-icons.txt.

To add a kind: add a line to KINDS here, run this script, then add the kind
to the combo in trailmaps-event-preset.xml and to the kind list in
trailmaps-event.mapcss. The README has the steps.
"""

from pathlib import Path

EVENT_RED = "#D32F2F"

# kind= value: (Material Design Icons name, path data on a 24x24 grid)
KINDS = {
    "start": ("flag-variant", "M6,3A1,1 0 0,1 7,4V4.88C8.06,4.44 9.5,4 11,4C14,4 14,6 16,6C19,6 20,4 20,4V12C20,12 19,14 16,14C13,14 13,12 11,12C8,12 7,14 7,14V21H5V4A1,1 0 0,1 6,3Z"),
    "finish": ("flag-checkered", "M14.4,6H20V16H13L12.6,14H7V21H5V4H14L14.4,6M14,14H16V12H18V10H16V8H14V10L13,8V6H11V8H9V6H7V8H9V10H7V12H9V10H11V12H13V10L14,12V14M11,10V8H13V10H11M14,10H16V12H14V10Z"),
    "aid": ("food-apple", "M20,10C22,13 17,22 15,22C13,22 13,21 12,21C11,21 11,22 9,22C7,22 2,13 4,10C6,7 9,7 11,8V5C5.38,8.07 4.11,3.78 4.11,3.78C4.11,3.78 6.77,0.19 11,5V3H13V8C15,7 18,7 20,10Z"),
    "water": ("water", "M12,20A6,6 0 0,1 6,14C6,10 12,3.25 12,3.25C12,3.25 18,10 18,14A6,6 0 0,1 12,20Z"),
    "toilet": ("human-male-female", "M7.5,2A2,2 0 0,1 9.5,4A2,2 0 0,1 7.5,6A2,2 0 0,1 5.5,4A2,2 0 0,1 7.5,2M6,7H9A2,2 0 0,1 11,9V14.5H9.5V22H5.5V14.5H4V9A2,2 0 0,1 6,7M16.5,2A2,2 0 0,1 18.5,4A2,2 0 0,1 16.5,6A2,2 0 0,1 14.5,4A2,2 0 0,1 16.5,2M15,22V16H12L14.59,8.41C14.84,7.59 15.6,7 16.5,7C17.4,7 18.16,7.59 18.41,8.41L21,16H18V22H15Z"),
    "first_aid": ("medical-bag", "M10,3L8,5V7H5C3.85,7 3.12,8 3,9L2,19C1.88,20 2.54,21 4,21H20C21.46,21 22.12,20 22,19L21,9C20.88,8 20.06,7 19,7H16V5L14,3H10M10,5H14V7H10V5M11,10H13V13H16V15H13V18H11V15H8V13H11V10Z"),
    "parking": ("parking", "M13.2,11H10V7H13.2A2,2 0 0,1 15.2,9A2,2 0 0,1 13.2,11M13,3H6V21H10V15H13A6,6 0 0,0 19,9C19,5.68 16.31,3 13,3Z"),
    "location": ("map-marker", "M12,11.5A2.5,2.5 0 0,1 9.5,9A2.5,2.5 0 0,1 12,6.5A2.5,2.5 0 0,1 14.5,9A2.5,2.5 0 0,1 12,11.5M12,2A7,7 0 0,0 5,9C5,14.25 12,22 12,22C12,22 19,14.25 19,9A7,7 0 0,0 12,2Z"),
    "token": ("ticket-confirmation", "M13,8.5H11V6.5H13V8.5M13,13H11V11H13V13M13,17.5H11V15.5H13V17.5M22,10V6C22,4.89 21.1,4 20,4H4A2,2 0 0,0 2,6V10C3.11,10 4,10.9 4,12A2,2 0 0,1 2,14V18A2,2 0 0,0 4,20H20A2,2 0 0,0 22,18V14A2,2 0 0,1 20,12A2,2 0 0,1 22,10Z"),
    "food": ("food", "M18.06 23H19.72C20.56 23 21.25 22.35 21.35 21.53L23 5.05H18V1H16.03V5.05H11.06L11.36 7.39C13.07 7.86 14.67 8.71 15.63 9.65C17.07 11.07 18.06 12.54 18.06 14.94V23M1 22V21H16.03V22C16.03 22.54 15.58 23 15 23H2C1.45 23 1 22.54 1 22M16.03 15C16.03 7 1 7 1 15H16.03M1 17H16V19H1V17Z"),
    "info": ("information", "M13,9H11V7H13M13,17H11V11H13M12,2A10,10 0 0,0 2,12A10,10 0 0,0 12,22A10,10 0 0,0 22,12A10,10 0 0,0 12,2Z"),
}

# A point with an unknown kind, or no kind, draws with this glyph.
FLAG = ("flag", "M14.4,6L14,4H5V21H7V14H12.6L13,16H20V6H14.4Z")

# The kinds that draw as the bare glyph, not as a chip. On the built map a
# location is a bordered name label; in JOSM it is a pin beside its name.
BARE = {"location"}

SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">{}</svg>\n'


def chip(path):
    """A white glyph on a round chip in the event red."""
    return SVG.format(
        f'<circle cx="12" cy="12" r="12" fill="{EVENT_RED}"/>'
        f'<path transform="translate(12 12) scale(0.62) translate(-12 -12)" fill="#FFFFFF" d="{path}"/>'
    )


def bare(path):
    """The glyph alone in the event red, with a white edge so it shows on dark imagery."""
    return SVG.format(
        f'<path fill="#FFFFFF" stroke="#FFFFFF" stroke-width="2" stroke-linejoin="round" d="{path}"/>'
        f'<path fill="{EVENT_RED}" d="{path}"/>'
    )


# Icons for the preset's menu entries. These are drawn here, not taken from
# Material Design Icons.
MENU = {
    "event": (
        f'<rect x="1" y="1" width="22" height="22" rx="5" fill="{EVENT_RED}"/>'
        '<path fill="#FFFFFF" d="M12,4.5L14.2,9.4L19.5,10L15.5,13.6L16.6,18.8L12,16.1L7.4,18.8L8.5,13.6L4.5,10L9.8,9.4Z"/>'
    ),
    "course": (
        '<path fill="none" stroke="#7A1F5C" stroke-width="4" stroke-linecap="round" '
        'd="M3,19C3,9 12,17 12,9C12,3 21,8 21,4"/>'
    ),
    "no_preride": (
        '<path fill="none" stroke="#FF0000" stroke-width="4" d="M2,12H22"/>'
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
    "warning": (
        '<circle cx="12" cy="12" r="10" fill="none" stroke="#FF00FF" stroke-width="3"/>'
        '<path fill="#FF00FF" d="M10.7,6H13.3V14H10.7ZM10.7,15.6H13.3V18.2H10.7Z"/>'
    ),
}


def main():
    out = Path(__file__).resolve().parent / "icons"
    out.mkdir(exist_ok=True)
    for kind, (_mdi_name, path) in KINDS.items():
        (out / f"{kind}.svg").write_text(bare(path) if kind in BARE else chip(path))
    (out / "flag.svg").write_text(chip(FLAG[1]))
    for name, body in MENU.items():
        (out / f"{name}.svg").write_text(SVG.format(body))
    print(f"wrote {len(KINDS) + 1 + len(MENU)} icons to {out}")


if __name__ == "__main__":
    main()
