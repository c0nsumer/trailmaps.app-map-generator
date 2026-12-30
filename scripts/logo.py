"""Logo image processing for the build pipeline.

Resamples a raster logo to ~2x its on-screen render size, or copies an SVG
with an explicit intrinsic size, and derives the output filename. Pillow is
imported lazily inside process_logo so the engine still runs without it.
"""

import os
import re
import shutil
import xml.etree.ElementTree as ET

import console

# Logo render bounding box: secondary logos fit it as is, and the main
# logo (#brand-img in templates/style.css) keeps its 200 px width but
# takes its height from brand_logo_heights below. The source is
# resampled to ~2× the box on its longer side, so retina displays
# render cleanly without shipping the often much larger original.
LOGO_DESKTOP_W = 200
LOGO_DESKTOP_H = 48

# The main logo's height follows its shape, so a square or tall mark is
# not a fraction of a wordmark's size: the height that gives it the area
# of a 3:1 wordmark at the base height, held between the base and twice
# the base. (phone, desktop) px; style.css reads them as --brand-logo-h
# and --brand-logo-h-wide.
BRAND_BASE_HEIGHTS = (48, 64)
BRAND_REFERENCE_ASPECT = 3


def brand_logo_heights(width, height):
    """The main logo's (phone, desktop) height caps in px for its shape."""
    aspect = width / height
    return tuple(
        round(min(2 * base, max(base, (base * base * BRAND_REFERENCE_ASPECT / aspect) ** 0.5)))
        for base in BRAND_BASE_HEIGHTS
    )


# Corner radius, as a fraction of the shorter side, for the bundled
# placeholder's on-page copy. The placeholder is a square full-bleed
# tile, and everywhere else it shows (home screens, map listings) a
# platform or page rounds it, 7px on a 26px tile being typical; square
# on the page, it read as a different mark. Only the logo.webp is
# rounded: the PWA icons stay square because the platforms mask them.
DEFAULT_BRAND_CORNER_RATIO = 7 / 26


def logo_output_filename(source_path, stem="logo"):
    """Return the filename the logo asset should be written as in the build dir.

    SVG sources are left as SVG (the browser scales them cleanly via CSS and
    Pillow can't rasterize them without extra deps). Everything else is
    normalized to WebP so the output is predictable for templating.

    `stem` names the variant: "logo" for the primary, "logo-dark" for its
    dark-mode file, "logo-2" / "logo-2-dark" for the additional logos.
    """
    ext = os.path.splitext(source_path)[1].lower()
    return f"{stem}.svg" if ext == ".svg" else f"{stem}.webp"


# Pillow-readable raster extensions used by the icon-source resolver
# below. SVG and PDF aren't readable by Pillow, so a logo with one of
# those extensions can't fall back to icon source - generate_icons
# would crash.
_PIL_READABLE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tiff", ".tif"}


def is_pil_readable(path):
    """Whether Pillow can open this file, by extension. One answer for the
    icon fallback and the accent pick, so neither hands Pillow an SVG or
    a PDF the other would have refused."""
    return os.path.splitext(path)[1].lower() in _PIL_READABLE_EXTS


def resolve_icon_source(config):
    """Return the resolved icon source path, or "" if none exists.

    Three input shapes, in priority order:
      1. config["icon"]: explicit. Returned as-is when set (any value,
         even non-raster, is the curator's call - generate_icons will
         flag the failure if Pillow can't read it).
      2. config["logo"]: automatic fallback when icon: is unset, but
         only when the logo file exists AND has a Pillow-readable
         extension. SVG logos can't fall back (Pillow won't read).
      3. Empty string: no usable source. Caller should skip icon
         generation AND strip the icon links from the HTML.

    Used by both _process_index_html (to decide whether to keep the icons
    HTML block) AND copy_assets (to decide whether to call
    generate_icons). One function so they can't drift - the previous
    bug was copy_templates checking only `icon:` while copy_assets
    also accepted `logo:`, producing builds with manifest+icons on
    disk but no <link rel="manifest"> in the HTML.
    """
    icon_path = config.get("icon", "")
    if icon_path:
        return icon_path
    logo_path = config.get("logo", "")
    if logo_path:
        if is_pil_readable(logo_path) and os.path.isfile(logo_path):
            return logo_path
    return ""


def resolve_logo_source(config):
    """Return the primary logo source path, or "" if there is none.

    `logo:` when set and the file exists; else `icon:` when `logo:` is
    unset and the icon file exists; else "". A `logo:` that is set but
    missing resolves to "" rather than falling back to the icon, so a
    typo shows up as a missing logo (plus copy_assets' warning) instead
    of silently branding the map with the icon.

    One function for copy_assets (writes the file), the CONFIG logoUrl,
    the index.html brand-img, and the auto accent pick, so none of them
    can point at a logo file the build never wrote. Paths are already
    absolute (build.load_config resolves them against the config dir).
    """
    logo_path = config.get("logo") or ""
    if logo_path:
        return logo_path if os.path.isfile(logo_path) else ""
    icon_path = config.get("icon") or ""
    return icon_path if icon_path and os.path.isfile(icon_path) else ""


def resolve_logo_dark_source(config):
    """Return the primary logo's dark-mode source path, or "" if none.

    `logo_dark:` when it is set, its file exists, and `logo:` itself
    resolves. The dark file replaces the light one on the dark scheme, so
    without a light logo there is nothing for it to stand in for. One
    function for copy_assets, CONFIG.logoDarkUrl, and the index.html
    brand-img-dark, for the same reason as resolve_logo_source.
    """
    dark = config.get("logo_dark") or ""
    if not dark or not os.path.isfile(dark):
        return ""
    logo = config.get("logo") or ""
    return dark if logo and os.path.isfile(logo) else ""


def aspect_mismatch(light_dims, dark_dims, tolerance=0.05):
    """True when both sizes are known and their aspect ratios differ by
    more than `tolerance`. A dark logo of another shape resizes the brand
    mark when the scheme toggles."""
    (lw, lh), (dw, dh) = light_dims, dark_dims
    if not (lw and lh and dw and dh):
        return False
    light, dark = lw / lh, dw / dh
    return abs(light - dark) / light > tolerance


def svg_script_problem(path):
    """Why this SVG must not ship, or None when it is clean.

    An SVG is copied into the build unchanged. Inside the page it sits in
    an <img>, where script does not run, but opened directly it is a
    document on the map's own origin and its script runs there. So an SVG
    that carries script, an event handler, a foreignObject, an iframe,
    embed, or object (an XHTML one inside the SVG is a nested document
    on the map's origin), or a javascript: link is refused. The file is
    parsed with the same expat XML parser the .osm loader uses, and
    elements and attributes are read case-insensitively with namespaces
    stripped, so a prefix or odd casing cannot hide one.
    """
    try:
        root = ET.parse(path).getroot()
    except (ET.ParseError, OSError) as e:
        return f"is not a readable XML document ({e})"
    for el in root.iter():
        if not isinstance(el.tag, str):
            continue
        name = el.tag.rsplit("}", 1)[-1].lower()
        if name in ("script", "foreignobject", "iframe", "embed", "object"):
            return f"contains a <{name}> element"
        for attr, val in el.attrib.items():
            attr = attr.rsplit("}", 1)[-1].lower()
            if attr.startswith("on"):
                return f"contains the event-handler attribute {attr}="
            # Any attribute, not only href: an <animate> or <set> can
            # write a javascript: URL into a link through `to`/`values`.
            if "javascript:" in re.sub(r"[\x00-\x20]", "", val).lower():
                return f"contains a javascript: URL in {attr}="
    return None


def _copy_svg_with_intrinsic_size(source_path, output_path):
    """Copy an SVG, ensuring the root <svg> tag has pixel width/height.

    HTML <img> needs intrinsic pixel dimensions (or a definite aspect ratio)
    for `width:auto; height:auto; max-width/max-height` CSS to compute a
    non-zero render box. Many designer-exported SVGs use width="100%"
    height="100%" with only a viewBox; loaded via <img> with auto sizing
    they collapse to 0x0. We patch the root tag so width/height match the
    viewBox in pixels. The viewBox is preserved so nothing about the
    rendered geometry changes -- this purely gives the browser an
    intrinsic size to anchor layout.

    If the SVG already has non-percentage width/height, or has no viewBox
    to derive from, the file is copied verbatim.

    Returns (width, height) as integers when the SVG has known pixel
    dimensions (either definite width/height attributes or a viewBox we
    could parse), otherwise (None, None). Callers use this to set the
    brand-img element's HTML width/height attributes for CLS prevention.
    """

    try:
        with open(source_path, encoding="utf-8") as f:
            text = f.read()
    except (OSError, UnicodeDecodeError) as e:
        console.warn(f"Could not read SVG ({e}) - copying verbatim")
        shutil.copy2(source_path, output_path)
        return (None, None)

    def _copy_verbatim(dims=(None, None)):
        shutil.copy2(source_path, output_path)
        console.detail(
            f"Copied {os.path.basename(output_path)} "
            f"({os.path.getsize(source_path)} bytes, vector)"
        )
        return dims

    svg_open = re.search(r"<svg\b[^>]*>", text)
    if not svg_open:
        return _copy_verbatim()

    tag = svg_open.group(0)
    width_m = re.search(r'\bwidth\s*=\s*"([^"]*)"', tag)
    height_m = re.search(r'\bheight\s*=\s*"([^"]*)"', tag)
    viewbox_m = re.search(r'\bviewBox\s*=\s*"([^"]*)"', tag)

    def _is_definite_pixel(v):
        if not v:
            return False
        v = v.strip()
        if v.endswith("%"):
            return False
        # Bare number or px / pt / em etc. -- the browser treats these as
        # definite intrinsic sizes.
        return bool(re.match(r"^-?\d+(\.\d+)?", v))

    def _parse_pixel(v):
        """Extract a numeric pixel value from "100", "100px", "100.5pt", etc.
        Returns int or None. Used to recover dimensions from existing
        width/height attributes for the brand-img HTML attribute.
        """
        if not v:
            return None
        m = re.match(r"^-?\d+(\.\d+)?", v.strip())
        if not m:
            return None
        try:
            return int(round(float(m.group(0))))
        except ValueError:
            return None

    has_definite = (
        width_m
        and _is_definite_pixel(width_m.group(1))
        and height_m
        and _is_definite_pixel(height_m.group(1))
    )

    if has_definite:
        return _copy_verbatim((_parse_pixel(width_m.group(1)), _parse_pixel(height_m.group(1))))
    if not viewbox_m:
        return _copy_verbatim()

    parts = viewbox_m.group(1).split()
    if len(parts) != 4:
        return _copy_verbatim()
    try:
        vb_w = float(parts[2])
        vb_h = float(parts[3])
    except ValueError:
        return _copy_verbatim()

    # Format pixel values without a trailing ".0" when integer-valued.
    def _fmt(v):
        return str(int(v)) if v.is_integer() else str(v)

    new_w = _fmt(vb_w)
    new_h = _fmt(vb_h)

    new_tag = tag
    if width_m:
        new_tag = re.sub(r'\bwidth\s*=\s*"[^"]*"', f'width="{new_w}"', new_tag, count=1)
    else:
        new_tag = new_tag[:-1] + f' width="{new_w}">'
    if height_m:
        new_tag = re.sub(r'\bheight\s*=\s*"[^"]*"', f'height="{new_h}"', new_tag, count=1)
    else:
        new_tag = new_tag[:-1] + f' height="{new_h}">'

    new_text = text[: svg_open.start()] + new_tag + text[svg_open.end() :]
    try:
        with open(output_path, "w", encoding="utf-8") as f:
            f.write(new_text)
    except OSError as e:
        console.warn(f"Could not write SVG ({e}) - copying verbatim")
        shutil.copy2(source_path, output_path)
        return (None, None)

    console.detail(
        f"Wrote {os.path.basename(output_path)} ({new_w}×{new_h} from viewBox, "
        f"{os.path.getsize(output_path)} bytes, vector)"
    )
    return (int(round(vb_w)), int(round(vb_h)))


def _round_corners(img, ratio):
    """Return img (RGBA) with its corners cut to a radius of `ratio` times
    the shorter side, antialiased by drawing the mask at 4x."""
    from PIL import Image, ImageChops, ImageDraw

    img = img.convert("RGBA")
    w, h = img.size
    ss = 4
    mask = Image.new("L", (w * ss, h * ss), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        (0, 0, w * ss - 1, h * ss - 1), radius=ratio * min(w, h) * ss, fill=255,
    )
    mask = mask.resize((w, h), Image.Resampling.LANCZOS)
    img.putalpha(ImageChops.multiply(img.getchannel("A"), mask))
    return img


def process_logo(source_path, output_path, corner_ratio=None, brand=False):
    """Resample a logo source down to ~2× its on-screen render size and save.

    For raster sources the output is always WebP (even if the input was PNG/
    JPEG/etc.) with render dimensions inside the LOGO_DESKTOP_W × LOGO_DESKTOP_H
    box: wide wordmarks (aspect wider than the 200×48 box, ≈ 4.17:1) are
    width-bound at 200 px, anything else is height-bound at 48 px (the
    main logo at its own height, see `brand`). We never upscale; small
    sources are saved at their original dimensions.

    SVG sources skip Pillow entirely; they are copied with one defensive
    rewrite -- if the root <svg> uses percentage width/height (or omits them)
    we substitute pixel values derived from the viewBox so the browser has an
    intrinsic size for our `width: auto; height: auto; max-*` CSS to anchor.
    Without this, e.g. `<svg width="100%" height="100%" viewBox="0 0 600 600">`
    renders at 0x0 inside an <img>.

    `brand` marks the main logo, whose height cap follows its shape
    (brand_logo_heights) in place of the fixed 48 px.

    `corner_ratio` (raster only) rounds the output's corners to that
    fraction of its shorter side; see DEFAULT_BRAND_CORNER_RATIO.

    Returns (width, height) integers - the dimensions actually written to
    output_path - for the caller to substitute into the brand-img HTML
    width/height attributes (CLS prevention). Returns (None, None) when
    dimensions can't be determined (e.g., Pillow missing, SVG without
    pixel size + viewBox, IO failure); callers should fall back to
    omitting the attributes.
    """
    ext = os.path.splitext(source_path)[1].lower()
    if ext == ".svg":
        return _copy_svg_with_intrinsic_size(source_path, output_path)

    try:
        from PIL import Image, ImageOps
    except ImportError:
        console.warn(f"Pillow not installed - copying logo verbatim to {output_path}")
        shutil.copy2(source_path, output_path)
        return (None, None)

    try:
        # Before any size read: a phone-shot JPEG stores its rotation as
        # an EXIF tag, and an unrotated read ships it sideways with
        # width and height swapped.
        img = ImageOps.exif_transpose(Image.open(source_path))
        src_w, src_h = img.size
        if src_w <= 0 or src_h <= 0:
            raise ValueError(f"invalid logo dimensions {src_w}x{src_h}")

        aspect = src_w / src_h
        # Bounding-box decision: wider than the target box -> width-bound,
        # else height-bound. (target box aspect = LOGO_DESKTOP_W /
        # LOGO_DESKTOP_H - see constants at top of file)
        box_h = brand_logo_heights(src_w, src_h)[0] if brand else LOGO_DESKTOP_H
        if aspect >= LOGO_DESKTOP_W / box_h:
            render_w = LOGO_DESKTOP_W
            render_h = LOGO_DESKTOP_W / aspect
        else:
            render_h = box_h
            render_w = box_h * aspect

        # Preserve alpha when present; otherwise convert to RGB so WEBP
        # encoding doesn't choke on palette-based modes. Before the
        # resize: Pillow resamples an indexed ("P") or bilevel image
        # with nearest-neighbor whatever filter is asked for, which
        # ships a jagged logo.
        if img.mode not in ("RGB", "RGBA"):
            img = img.convert("RGBA" if "A" in img.mode or img.mode == "P" else "RGB")

        # Resample to 2× the render's longer side for retina sharpness;
        # never upscale.
        target_long = 2 * max(render_w, render_h)
        long_side = max(src_w, src_h)
        if long_side > target_long:
            scale = target_long / long_side
            new_size = (
                max(1, int(round(src_w * scale))),
                max(1, int(round(src_h * scale))),
            )
            img = img.resize(new_size, Image.Resampling.LANCZOS)

        if corner_ratio:
            img = _round_corners(img, corner_ratio)

        img.save(output_path, "WEBP", quality=90, method=6)
        out_w, out_h = img.size
        console.detail(
            f"Wrote {os.path.basename(output_path)} "
            f"({out_w}×{out_h}, {os.path.getsize(output_path)} bytes)"
        )
        return (out_w, out_h)
    except Exception as e:
        console.warn(f"Failed to process logo ({e}) - copying source verbatim")
        try:
            shutil.copy2(source_path, output_path)
        except Exception as e2:
            console.error(f"Could not write logo: {e2}")
        return (None, None)
