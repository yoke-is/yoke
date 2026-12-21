#!/usr/bin/env python3
"""Builds the brand kit in docs/brand/ from the app's own logo files in src/assets/.

Writes each mark (the wordmark, the stacked and one-line lockups, the symbol) as an SVG for light
and for dark backgrounds, a transparent PNG of each at 1x and 2x (with rsvg-convert), and
docs/brand/yoke-brand.zip holding all of them with the README. Run it again after a logo changes:
    python3 -I docs/brand/build.py
"""
import re
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ASSETS = ROOT / "src" / "assets"
OUT = ROOT / "docs" / "brand"
INK = "#15140F"
INK_ON_DARK = "#F4F2EC"
AMBER = "#FFB200"
# Width in pixels of the 1x PNG; the 2x one is twice that.
WIDTH = {"wordmark": 400, "lockup": 480, "lockup-line": 640, "symbol": 256}


def wordmark(logo: str) -> str:
    """The letters alone, cut from the stacked lockup: every path but the rake's."""
    letters = [p for p in re.findall(r"<path\b[^>]*/>", logo) if 'stroke-width="9.2"' in p]
    if len(letters) != 2:
        sys.exit(f"expected the letters and the o in yoke-logo.svg, found {len(letters)} paths")
    body = "\n".join(letters)
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-6 -74 192 104" role="img" aria-label="Yoke">\n'
        f"<title>Yoke</title>\n{body}\n</svg>\n"
    )


def marks() -> dict[str, str]:
    logo = (ASSETS / "yoke-logo.svg").read_text()
    return {
        "wordmark": wordmark(logo),
        "lockup": logo,
        "lockup-line": (ASSETS / "yoke-lockup-line.svg").read_text(),
        "symbol": (ASSETS / "yoke-symbol.svg").read_text(),
    }


def main() -> None:
    renderer = shutil.which("rsvg-convert")
    if not renderer:
        sys.exit("rsvg-convert is needed for the PNGs (brew install librsvg)")
    if OUT.exists():
        for old in OUT.glob("yoke-*"):  # this script's own output; README.md and build.py stay
            old.unlink()
    OUT.mkdir(parents=True, exist_ok=True)
    files = []
    for name, svg in marks().items():
        if AMBER not in svg or INK not in svg:
            sys.exit(f"{name}: expected the ink {INK} and the amber {AMBER}")
        for background, ink in (("on-light", INK), ("on-dark", INK_ON_DARK)):
            stem = f"yoke-{name}-{background}"
            svg_path = OUT / f"{stem}.svg"
            svg_path.write_text(svg.replace(INK, ink).rstrip("\n") + "\n")
            files.append(svg_path)
            for scale in (1, 2):
                png = OUT / f"{stem}@{scale}x.png"
                width = str(WIDTH[name] * scale)
                subprocess.run([renderer, "-w", width, "-o", str(png), str(svg_path)], check=True)
                files.append(png)
    readme = OUT / "README.md"
    with zipfile.ZipFile(OUT / "yoke-brand.zip", "w", zipfile.ZIP_DEFLATED) as zf:
        for f in [readme, *files]:
            # A fixed date keeps the ZIP's bytes the same when nothing in it changed.
            entry = zipfile.ZipInfo(f"yoke-brand/{f.name}", date_time=(2026, 1, 1, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_DEFLATED
            # Unix rw-r--r--, so every unzip makes readable files.
            entry.create_system = 3
            entry.external_attr = 0o644 << 16
            zf.writestr(entry, f.read_bytes())
    print(f"wrote {len(files)} files and yoke-brand.zip in {OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
