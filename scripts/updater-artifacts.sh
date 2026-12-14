#!/usr/bin/env bash
# Make the auto-update files for a signed, notarized and stapled Yoke.app:
#   Yoke_<version>_aarch64.app.tar.gz   the app, as the updater installs it
#   Yoke_<version>_aarch64.app.tar.gz.sig
#   latest.json                         the manifest the app checks
#
#   scripts/updater-artifacts.sh APP OUT_DIR [URL_BASE]
#
# latest.json points at URL_BASE/<archive>; URL_BASE defaults to this version's GitHub
# Release, https://github.com/yoke-is/yoke/releases/download/v<version>.
# NOTES_FILE, when set, names a Markdown file whose text becomes latest.json's `notes`, which
# the app shows after the update restarts it.
# The signature names the version (`--app-version`), which the app requires. The key comes
# from TAURI_SIGNING_PRIVATE_KEY (its contents) or TAURI_SIGNING_PRIVATE_KEY_PATH, with
# TAURI_SIGNING_PRIVATE_KEY_PASSWORD; the Tauri CLI reads them.
set -euo pipefail
cd "$(dirname "$0")/.."

[ $# -ge 2 ] && [ $# -le 3 ] || { echo "usage: scripts/updater-artifacts.sh APP OUT_DIR [URL_BASE]" >&2; exit 2; }
app="${1%/}"
out="$2"
[ -f "$app/Contents/Info.plist" ] || { echo "updater-artifacts: not an app bundle: $app" >&2; exit 1; }
# Validate public copy before touching output or invoking the signer.
if [ -n "${NOTES_FILE:-}" ]; then
  node scripts/changelog/release-copy.mjs "$NOTES_FILE"
fi
version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")"
base="${3:-https://github.com/yoke-is/yoke/releases/download/v$version}"
name="Yoke_${version}_aarch64.app.tar.gz"

mkdir -p "$out"
rm -f "$out/$name" "$out/$name.sig" "$out/latest.json"
# The archive starts at Yoke.app/ (the updater drops the first path component); no
# AppleDouble files beside it.
COPYFILE_DISABLE=1 tar -czf "$out/$name" -C "$(dirname "$app")" "$(basename "$app")"
npx tauri signer sign --app-version "$version" "$out/$name" >/dev/null
[ -s "$out/$name.sig" ] || { echo "updater-artifacts: signing produced no signature" >&2; exit 1; }

VERSION="$version" URL="${base%/}/$name" SIG="$out/$name.sig" NOTES_FILE="${NOTES_FILE:-}" node -e '
  const fs = require("fs");
  const notes = process.env.NOTES_FILE ? fs.readFileSync(process.env.NOTES_FILE, "utf8").trim() : "";
  const manifest = {
    version: process.env.VERSION,
    ...(notes && { notes }),
    pub_date: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    platforms: {
      "darwin-aarch64": { signature: fs.readFileSync(process.env.SIG, "utf8").trim(), url: process.env.URL },
    },
  };
  process.stdout.write(JSON.stringify(manifest, null, 2) + "\n");
' > "$out/latest.json"
echo "updater-artifacts: $out/$name, its .sig and latest.json (v$version, $base)"
