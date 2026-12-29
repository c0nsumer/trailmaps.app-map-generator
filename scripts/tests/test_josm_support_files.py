"""The JOSM support files in tools/josm/ stay in step with the engine.

The preset, the paint style, the validator rules, and the icons are
made from tools/josm/kinds.py and css_colors.py, which repeat two of
the engine's own lists so the folder can be used without the engine.
A kind or a color name added on one side only would give a JOSM file
that offers a value the build refuses, or the other way around.
"""

import ast
import re
import subprocess
import sys
from pathlib import Path

from validate_config import CSS_COLOR_NAMES, EVENT_KINDS

JOSM = Path(__file__).resolve().parents[2] / "tools" / "josm"


def _literal(path, name):
    """The value assigned to `name` in a file of plain literals, read
    without importing it: the folder is not a package."""
    for node in ast.parse(path.read_text()).body:
        if isinstance(node, ast.Assign) and node.targets[0].id == name:
            return ast.literal_eval(node.value)
    raise AssertionError(f"{path.name} assigns no {name}")


def test_josm_kinds_are_the_engines_in_order():
    assert list(_literal(JOSM / "kinds.py", "KINDS")) == list(EVENT_KINDS)


def test_josm_groups_are_the_maps_names_and_glyphs():
    src = (JOSM.parents[1] / "templates" / "app.js").read_text(encoding="utf-8")
    names = dict(re.findall(
        r'(\w+): "([^"]+)"',
        re.search(r"const EVENT_GROUP_NAMES = \{(.*?)\};", src).group(1)))
    glyphs = dict(re.findall(
        r'(\w+): "(M[^"]+)"',
        re.search(r"const EVENT_GROUP_GLYPHS = \{(.*?)\n\};", src, re.S).group(1)))
    groups = _literal(JOSM / "kinds.py", "GROUPS")
    assert list(groups) == list(names)
    assert {key: (name, path) for key, (name, _icon, path) in groups.items()} == {
        key: (names[key], glyphs[key]) for key in names}


def test_josm_color_names_are_the_engines():
    assert set(_literal(JOSM / "css_colors.py", "CSS_COLORS")) == set(CSS_COLOR_NAMES)


def test_josm_files_are_in_step_with_their_kind_list():
    done = subprocess.run(
        [sys.executable, str(JOSM / "make.py"), "--check"],
        capture_output=True, text=True, check=False,
    )
    assert done.returncode == 0, done.stdout + done.stderr
