#!/bin/bash
# Make scripts/dmg/background.tiff, one picture at 1x and 2x, from background.svg.
# Needs rsvg-convert (brew install librsvg) and macOS, for tiffutil and Helvetica.
set -euo pipefail
cd "$(dirname "$0")"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
rsvg-convert -w 660 -o "$tmp/bg.png" background.svg
rsvg-convert -w 1320 -o "$tmp/bg@2x.png" background.svg
sips -s dpiWidth 144 -s dpiHeight 144 "$tmp/bg@2x.png" >/dev/null
tiffutil -cathidpicheck "$tmp/bg.png" "$tmp/bg@2x.png" -out "$tmp/raw.tiff"
tiffutil -lzw "$tmp/raw.tiff" -out background.tiff
