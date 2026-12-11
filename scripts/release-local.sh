#!/usr/bin/env bash
# Build Yoke (with voice), sign it with your Developer ID, notarize and staple it, on this Mac.
#
#   APPLE_SIGNING_IDENTITY="Developer ID Application: NAME (TEAMID)" scripts/release-local.sh [--install]
#
# Needs:
#   - that identity in your keychain (`security find-identity -v -p codesigning` lists it);
#   - a notarytool keychain profile, `yoke-notary` unless NOTARY_PROFILE names another,
#     created once (it asks for the secret, which stays in the keychain):
#       xcrun notarytool store-credentials yoke-notary --key AuthKey_ID.p8 --key-id ID --issuer ISSUER
#       xcrun notarytool store-credentials yoke-notary --apple-id YOU@EXAMPLE.COM --team-id TEAMID
#     (the second asks for an app-specific password from account.apple.com).
#
# Steps: build and sign (Tauri), check the signature, notarize the DMG (which covers the
# app inside it), staple the app and the DMG, check Gatekeeper accepts both. --install
# then copies the app to /Applications.
set -euo pipefail
cd "$(dirname "$0")/.."

PROFILE="${NOTARY_PROFILE:-yoke-notary}"
install=0
for a in "$@"; do
  case "$a" in
    --install) install=1 ;;
    *) echo "usage: APPLE_SIGNING_IDENTITY=… scripts/release-local.sh [--install]" >&2; exit 2 ;;
  esac
done

die() { echo "release-local: $*" >&2; exit 1; }

identity="${APPLE_SIGNING_IDENTITY:-}"
[ -n "$identity" ] || die "set APPLE_SIGNING_IDENTITY to your \"Developer ID Application: NAME (TEAMID)\" identity"
[[ "$identity" =~ ^Developer\ ID\ Application:\ .+\ \(([A-Z0-9]{10})\)$ ]] || die "APPLE_SIGNING_IDENTITY must look like \"Developer ID Application: NAME (TEAMID)\""
team="${BASH_REMATCH[1]}"
identities="$(security find-identity -v -p codesigning)"
grep -qF "\"$identity\"" <<<"$identities" || die "no valid signing identity \"$identity\" in your keychains"

# Checked again before notarizing; said now so a missing profile isn't news after the build.
if ! NOTARY_PROFILE="$PROFILE" scripts/notary.sh history >/dev/null 2>&1; then
  echo "release-local: WARNING: notarytool profile '$PROFILE' is missing or rejected; this run will" >&2
  echo "release-local: build and sign, then stop before notarizing. See the top of this script." >&2
fi

bundle=src-tauri/target/release/bundle
rm -rf "$bundle/macos" "$bundle/dmg"

echo "==> Building and signing (team $team)…"
# Only the keychain identity: Tauri signs and skips its own notarization, which this
# script does from the keychain profile below. CI=true makes Tauri's DMG script skip the
# Finder layout step, which needs Automation permission for Finder.
env -u APPLE_CERTIFICATE -u APPLE_CERTIFICATE_PASSWORD \
  -u APPLE_ID -u APPLE_PASSWORD -u APPLE_TEAM_ID \
  -u APPLE_API_KEY -u APPLE_API_ISSUER -u APPLE_API_KEY_PATH \
  APPLE_SIGNING_IDENTITY="$identity" CI=true \
  npx tauri build --features voice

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
  id="$(sed -nE 's/.*"id" *: *"([^"]+)".*/\1/p' <<<"$result" | head -1)"
  die "Apple did not accept the submission${id:+ $id}; for the reasons: NOTARY_PROFILE=$PROFILE scripts/notary.sh log ${id:-<id>}"
fi

echo "==> Stapling…"
xcrun stapler staple "$app"
xcrun stapler staple "$dmg"
scripts/verify-bundle.sh --team "$team" "$app" "$dmg" --notarized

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
