"""Local fixes to vendored files apply once or stop the build."""

import pytest
from vendor_libs import VENDOR_LIBS, VENDOR_PATCHES

import build


def test_patches_name_bundled_files():
    assert set(VENDOR_PATCHES) <= set(VENDOR_LIBS)


def test_patch_is_applied_to_the_build_copy(tmp_path, monkeypatch):
    monkeypatch.setitem(build.VENDOR_PATCHES, "lib.js", [("a=1,b=2", "a=1,c=3,b=2")])
    src = tmp_path / "lib.js.cached"
    src.write_bytes(b"x;a=1,b=2;y\n")
    dst = tmp_path / "lib.js"
    build._copy_vendor_script(str(src), str(dst))
    assert dst.read_bytes() == b"x;a=1,c=3,b=2;y\n"
    # The cached download stays as upstream published it.
    assert src.read_bytes() == b"x;a=1,b=2;y\n"


@pytest.mark.parametrize("body", [b"x;y\n", b"a=1,b=2;a=1,b=2\n"])
def test_patch_that_does_not_match_once_stops_the_build(tmp_path, monkeypatch, body):
    # A pin bump that moves the patched code must not ship unpatched.
    monkeypatch.setitem(build.VENDOR_PATCHES, "lib.js", [("a=1,b=2", "a=1,c=3,b=2")])
    src = tmp_path / "lib.js.cached"
    src.write_bytes(body)
    with pytest.raises(SystemExit):
        build._copy_vendor_script(str(src), str(tmp_path / "lib.js"))
