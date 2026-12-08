"""copy_assets removes logo files an earlier build wrote and this one did not."""
from PIL import Image


def _run(tmp_path, monkeypatch, out_dir, **extra):
    import template_inject
    from conftest import MINIMAL_CONFIG

    logo = tmp_path / "logo.png"
    Image.new("RGBA", (64, 64), (200, 30, 30, 255)).save(logo)
    config = dict(MINIMAL_CONFIG, logo=str(logo), **extra)
    monkeypatch.setattr(template_inject, "generate_icons", lambda *a, **k: [])
    template_inject.copy_assets(config, str(out_dir))


def test_orphan_logo_files_are_swept(tmp_path, monkeypatch):
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    for name in ("logo-3.webp", "logo.svg", "logo-dark.webp", "logo-2-dark.svg"):
        (out_dir / name).write_bytes(b"old")
    _run(tmp_path, monkeypatch, out_dir)
    assert sorted(p.name for p in out_dir.glob("logo*")) == ["logo.webp"]


def test_current_logos_survive_and_unrelated_files_are_untouched(tmp_path, monkeypatch):
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    for name in ("logo-notes.txt", "logos.json", "logo-2.png", "logo.webp.br"):
        (out_dir / name).write_bytes(b"keep")
    sponsor = tmp_path / "sponsor.png"
    Image.new("RGBA", (40, 20), (0, 0, 200, 255)).save(sponsor)
    _run(tmp_path, monkeypatch, out_dir, additional_logos=[{"path": str(sponsor)}])
    assert (out_dir / "logo.webp").is_file()
    assert (out_dir / "logo-2.webp").is_file()
    for name in ("logo-notes.txt", "logos.json", "logo-2.png", "logo.webp.br"):
        assert (out_dir / name).read_bytes() == b"keep"
