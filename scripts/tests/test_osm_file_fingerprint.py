"""An edited local .osm file changes the trails fetch fingerprint."""
import os

from cache_signatures import _trails_fetch_fingerprint


def _cfg(path):
    return {"relations": [1], "osm_file": str(path)}


def test_unchanged_file_keeps_its_fingerprint(tmp_path):
    f = tmp_path / "a.osm"
    f.write_text("<osm/>")
    assert _trails_fetch_fingerprint(_cfg(f)) == _trails_fetch_fingerprint(_cfg(f))


def test_changed_size_or_mtime_changes_the_fingerprint(tmp_path):
    f = tmp_path / "a.osm"
    f.write_text("<osm/>")
    before = _trails_fetch_fingerprint(_cfg(f))
    st = f.stat()
    os.utime(f, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))
    touched = _trails_fetch_fingerprint(_cfg(f))
    assert touched != before
    f.write_text("<osm><!-- edited --></osm>")
    os.utime(f, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))
    assert _trails_fetch_fingerprint(_cfg(f)) != touched


def test_missing_file_does_not_raise(tmp_path):
    assert _trails_fetch_fingerprint(_cfg(tmp_path / "nope.osm")).startswith("trails-fp=")


def test_config_without_osm_file_is_unaffected():
    # Digest computed by the pre-change function; it must not drift, or
    # every Overpass map refetches once.
    assert _trails_fetch_fingerprint({"relations": [3, 1]}) == "trails-fp=63554ea198e055e3"
