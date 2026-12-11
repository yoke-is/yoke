#!/usr/bin/env bash
# Build Yoke (with voice), sign it with your Developer ID, notarize and staple it, on this Mac.
#
#   APPLE_SIGNING_IDENTITY="Developer ID Application: NAME (TEAMID)" scripts/release-local.sh [--install]
#     [--test-config JSON] [--update-url URL_BASE]
#
# Needs:
#   - that identity in your keychain (`security find-identity -v -p codesigning` lists it);
#   - a notarytool keychain profile, `yoke-notary` unless NOTARY_PROFILE names another,
#     created once (it asks for the secret, which stays in the keychain):
#       xcrun notarytool store-credentials yoke-notary --key AuthKey_ID.p8 --key-id ID --issuer ISSUER
#       xcrun notarytool store-credentials yoke-notary --apple-id YOU@EXAMPLE.COM --team-id TEAMID
#     (the second asks for an app-specific password from account.apple.com);
#   - the updater signing key, ~/.yoke-release/updater.key unless TAURI_SIGNING_PRIVATE_KEY_PATH
#     names another, with its password in TAURI_SIGNING_PRIVATE_KEY_PASSWORD or in the login
#     keychain as the generic password "yoke-updater-key".
#
# Steps: build and sign (Tauri), check the signature, notarize the DMG (which covers the
# app inside it), staple the app and the DMG, check Gatekeeper accepts both, then make the
# auto-update files from the stapled app (scripts/updater-artifacts.sh). --install then
# copies the app to /Applications.
#
# Test builds only: --test-config merges JSON (or a file) into tauri.conf.json, and
# --update-url replaces the release URL in latest.json. A run with either says so and lists
# nothing to upload.
set -euo pipefail
cd "$(dirname "$0")/.."

PROFILE="${NOTARY_PROFILE:-yoke-notary}"
install=0 test_config="" update_url=""
usage() { echo "usage: APPLE_SIGNING_IDENTITY=… scripts/release-local.sh [--install] [--test-config JSON] [--update-url URL_BASE]" >&2; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --install) install=1 ;;
    --test-config) [ $# -ge 2 ] || usage; test_config="$2"; shift ;;
    --update-url) [ $# -ge 2 ] || usage; update_url="$2"; shift ;;
    *) usage ;;
  esac
  shift
done
test_build=""
[ -n "$test_config$update_url" ] && test_build=1 && echo "release-local: TEST BUILD (--test-config / --update-url): not for release" >&2

die() { echo "release-local: $*" >&2; exit 1; }

identity="${APPLE_SIGNING_IDENTITY:-}"
[ -n "$identity" ] || die "set APPLE_SIGNING_IDENTITY to your \"Developer ID Application: NAME (TEAMID)\" identity"
[[ "$identity" =~ ^Developer\ ID\ Application:\ .+\ \(([A-Z0-9]{10})\)$ ]] || die "APPLE_SIGNING_IDENTITY must look like \"Developer ID Application: NAME (TEAMID)\""
team="${BASH_REMATCH[1]}"
identities="$(security find-identity -v -p codesigning)"
grep -qF "\"$identity\"" <<<"$identities" || die "no valid signing identity \"$identity\" in your keychains"

updater_key="${TAURI_SIGNING_PRIVATE_KEY_PATH:-$HOME/.yoke-release/updater.key}"
[ -r "$updater_key" ] || die "no updater signing key at $updater_key (set TAURI_SIGNING_PRIVATE_KEY_PATH)"
updater_pw="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"
if [ -z "$updater_pw" ]; then
  updater_pw="$(security find-generic-password -s yoke-updater-key -w 2>/dev/null)" \
    || die "no updater key password: set TAURI_SIGNING_PRIVATE_KEY_PASSWORD or add the keychain item \"yoke-updater-key\""
fi

# Checked again before notarizing; said now so a missing profile isn't news after the build.
if ! NOTARY_PROFILE="$PROFILE" scripts/notary.sh history >/dev/null 2>&1; then
  echo "release-local: WARNING: notarytool profile '$PROFILE' is missing or rejected; this run will" >&2
  echo "release-local: build and sign, then stop before notarizing. See the top of this script." >&2
fi

bundle=src-tauri/target/release/bundle
rm -rf "$bundle/macos" "$bundle/dmg" "$bundle/updater"

echo "==> Building and signing (team $team)…"
# Only the keychain identity: Tauri signs and skips its own notarization, which this
# script does from the keychain profile below. CI=true makes Tauri's DMG script skip the
# Finder layout step, which needs Automation permission for Finder.
env -u APPLE_CERTIFICATE -u APPLE_CERTIFICATE_PASSWORD \
  -u APPLE_ID -u APPLE_PASSWORD -u APPLE_TEAM_ID \
  -u APPLE_API_KEY -u APPLE_API_ISSUER -u APPLE_API_KEY_PATH \
  -u TAURI_SIGNING_PRIVATE_KEY -u TAURI_SIGNING_PRIVATE_KEY_PATH -u TAURI_SIGNING_PRIVATE_KEY_PASSWORD \
  APPLE_SIGNING_IDENTITY="$identity" CI=true \
  npx tauri build --features voice ${test_config:+--config "$test_config"}

shopt -s nullglob
apps=("$bundle"/macos/*.app)
dmgs=("$bundle"/dmg/*.dmg)
[ ${#apps[@]} -eq 1 ] || die "expected one .app in $bundle/macos, found ${#apps[@]}"
[ ${#dmgs[@]} -eq 1 ] || die "expected one .dmg in $bundle/dmg, found ${#dmgs[@]}"
app="${apps[0]}" dmg="${dmgs[0]}"

echo "==> Checking the signature…"
scripts/verify-bundle.sh --team "$team" "$app" "$dmg"

echo "==> Notarizing with keychain profile '$PROFILE'…"
if ! err="$(NOTARY_PROFILE="$PROFILE" scripts/notary.sh history 2>&1 >/dev/null)"; then
  cat >&2 <<EOF

release-local: NOT NOTARIZED. The notarytool keychain profile '$PROFILE' is missing or rejected:
  ${err//$'\n'/$'\n'  }

The app and DMG above are signed but not notarized, so Gatekeeper will refuse them on
other Macs. Create the profile once, then run this script again:
  xcrun notarytool store-credentials $PROFILE --key AuthKey_ID.p8 --key-id ID --issuer ISSUER
  xcrun notarytool store-credentials $PROFILE --apple-id YOU@EXAMPLE.COM --team-id $team
EOF
  exit 1
fi

rc=0
result="$(NOTARY_PROFILE="$PROFILE" scripts/notary.sh submit "$dmg" --wait --output-format json)" || rc=$?
echo "$result"
if [ "$rc" != 0 ] || ! grep -q '"status" *: *"Accepted"' <<<"$result"; then
  die "Apple did not accept the submission; for the reasons, with the id from the result above: NOTARY_PROFILE=$PROFILE scripts/notary.sh log <id>"
fi

echo "==> Stapling…"
xcrun stapler staple "$app"
xcrun stapler staple "$dmg"
scripts/verify-bundle.sh --team "$team" "$app" "$dmg" --notarized

echo "==> Making the auto-update files…"
env -u TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PATH="$updater_key" TAURI_SIGNING_PRIVATE_KEY_PASSWORD="$updater_pw" \
  scripts/updater-artifacts.sh "$app" "$bundle/updater" ${update_url:+"$update_url"}
unset updater_pw

if [ "$install" = 1 ]; then
  pgrep -f '/Applications/Yoke.app/Contents/MacOS/' >/dev/null && die "quit Yoke before installing"
  rm -rf /Applications/Yoke.app
  ditto "$app" /Applications/Yoke.app
  echo "==> Installed /Applications/Yoke.app"
fi

echo
echo "Signed, notarized and stapled:"
echo "  $app"
echo "  $dmg"
if [ -n "$test_build" ]; then
  echo "TEST BUILD: not for release. Update files: $bundle/updater"
else
  echo "To upload to the release, with the DMG also as Yoke.dmg:"
  for f in "$dmg" "$bundle"/updater/*; do echo "  $f"; done
fi
