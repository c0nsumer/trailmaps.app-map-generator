#!/usr/bin/env python3
"""Pack the preset, the paint style, and the icons into one zip for JOSM.

    python3 tools/josm/build_zip.py

JOSM loads the same zip as a tagging preset and as a map paint style, and
finds the icons inside it. See the README.
"""

import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
FILES = ["trailmaps-event-preset.xml", "trailmaps-event.mapcss"]


def main():
    out = ROOT / "dist" / "trailmaps-event-josm.zip"
    out.parent.mkdir(exist_ok=True)
    icons = sorted(p for p in (ROOT / "icons").iterdir() if p.is_file())
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for name in FILES:
            z.write(ROOT / name, name)
        for p in icons:
            z.write(p, f"icons/{p.name}")
    print(f"wrote {out}")


if __name__ == "__main__":
    main()
