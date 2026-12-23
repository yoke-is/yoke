#!/usr/bin/env bash
# Check a built Yoke for iPhone shows Yoke's icon, not the one Tauri's Xcode project starts with.
#   scripts/ios-check-icon.sh APP
# Also refuses an icon set with an alpha channel, as App Store Connect does at upload.
# Xcode re-encodes the icon it packs, so this compares the pictures, not the files.
set -euo pipefail
app="$1"
icons="$(cd "$(dirname "$0")/.." && pwd)/src-tauri-ios/icons/ios"
want="$icons/AppIcon-60x60@2x.png"
for icon in "$icons"/*.png; do
  case "$(sips -g hasAlpha "$icon")" in
    *"hasAlpha: no"*) ;;
    *) echo "ios-check-icon: $icon has an alpha channel, which App Store Connect refuses: run scripts/ios-icons.mjs" >&2; exit 1 ;;
  esac
done
got="$app/AppIcon60x60@2x.png"
test -f "$got" || { echo "ios-check-icon: $app has no AppIcon60x60@2x.png" >&2; exit 1; }
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
sips -s format bmp "$want" --out "$tmp/want.bmp" >/dev/null
sips -s format bmp "$got" --out "$tmp/got.bmp" >/dev/null
python3 -I - "$tmp/want.bmp" "$tmp/got.bmp" <<'PY' || { echo "ios-check-icon: $got isn't Yoke's icon ($want)" >&2; exit 1; }
import struct, sys

def pixels(path):
    data = open(path, "rb").read()
    start, = struct.unpack_from("<I", data, 10)
    width, height = struct.unpack_from("<ii", data, 18)
    step = struct.unpack_from("<H", data, 28)[0] // 8
    row = (width * step + 3) // 4 * 4
    rows = [data[start + y * row:][:width * step] for y in range(abs(height))]
    if height > 0:
        rows.reverse()
    return width, [r[x + c] for r in rows for x in range(0, width * step, step) for c in range(3)]

(want_width, want), (got_width, got) = map(pixels, sys.argv[1:])
if want_width != got_width or len(want) != len(got):
    sys.exit("the sizes differ")
apart = sum(abs(a - b) for a, b in zip(want, got)) / len(want)
if apart > 4:
    sys.exit(f"the pictures are {apart:.1f} of 255 apart on average")
PY
echo "ios-check-icon: $app has Yoke's icon"
