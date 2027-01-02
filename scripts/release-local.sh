#!/usr/bin/env bash
# Build Yoke (with voice), sign it with your Developer ID, notarize and staple it, on this Mac.
#
#   APPLE_SIGNING_IDENTITY="Developer ID Application: NAME (TEAMID)" scripts/release-local.sh [--install]
#     [--notes FILE] [--waive KEY=REASON]... [--test-config JSON] [--update-url URL_BASE]
#
# Needs:
#   - that identity in your keychain (`security find-identity -v -p codesigning` lists it);
#   - a notarytool keychain profile, `yoke-notary` unless NOTARY_PROFILE names another,
#     created once (it asks for the secret, which stays in the keychain):
#       xcrun notarytool store-credentials yoke-notary --key AuthKey_ID.p8 --key-id ID --issuer ISSUER
#       xcrun notarytool store-credentials yoke-notary --apple-id YOU@EXAMPLE.COM --team-id TEAMID
#     (the second asks for an app-specific password from account.apple.com);
#     or, with NOTARY_PROFILE unset, an App Store Connect key in APPLE_API_KEY, APPLE_API_ISSUER
#     and APPLE_API_KEY_PATH (or the APPLE_ID trio), as scripts/notary.sh takes them. The keychain
#     profile can't be read while the screen is locked; a key file can. So a run with no terminal
#     (an agent's, or a background job) uses the profile only if NOTARY_PROFILE names it;
#   - optional: HOG_PERSONAL_API_KEY (PostHog, scope error_tracking:write) and HOG_PROJECT_ID, with
#     PostHog's `hog` installed, to upload the build's symbol files once the release is finished
#   - the updater signing key, ~/.yoke-release/updater.key unless TAURI_SIGNING_PRIVATE_KEY_PATH
#     names another, with its password in TAURI_SIGNING_PRIVATE_KEY_PASSWORD or in the login
#     keychain as the generic password "yoke-updater-key".
#
# Steps: build and sign (Tauri), check the signature, notarize and staple the app, then
# remake the DMG around the stapled app (Tauri's DMG holds the app as it was before
# stapling, which a Mac offline at first launch can't check), give it the window that shows
# Yoke beside Applications (scripts/dmg_window.py), sign, notarize and staple the DMG, check
# Gatekeeper accepts both and the app inside the DMG carries its ticket, then make the
# auto-update files from the stapled app (scripts/updater-artifacts.sh). --install then
# copies the app to /Applications. Last, with every file made and the publish steps printed,
# upload the symbol files; a slow or failed upload only warns.
#
# Before building, the release gate (scripts/ci/release-gate.mjs) lists the user-visible changes
# since the last release and stops the release when the docs, the yoke.is Features page or the
# changelog didn't catch up, or when the notes picture fewer new features than the changelog
# lists. It also lists the relay and Clerk changes since that release and
# stops until they are checked against the release's scope (--waive switches=…).
# --waive KEY=REASON (repeatable) lets one gap through; the reason goes into the gate's
# report, kept as bundle/release-gate.log. Test builds skip the gate.
#
# --notes FILE puts the release notes (Markdown, as in the GitHub Release) into latest.json, so
# the app can show "What's new" after the update restarts it.
#
# Test builds only: --test-config merges JSON (or a file) into tauri.conf.json, and
# --update-url replaces the release URL in latest.json. A run with either says so and lists
# nothing to upload.
set -euo pipefail
cd "$(dirname "$0")/.."
# A release compiles everything in this checkout's own target/, never in a build cache shared
# with other worktrees (a parent .cargo/config.toml can set one), so nothing built elsewhere
# ends up in a signed release.
export CARGO_BUILD_BUILD_DIR='{workspace-root}/target'

install=0 default_profile="" test_config="" update_url="" notes="" waivers=()
usage() { echo "usage: APPLE_SIGNING_IDENTITY=… scripts/release-local.sh [--install] [--notes FILE] [--waive KEY=REASON]... [--test-config JSON] [--update-url URL_BASE]" >&2; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --install) install=1 ;;
    --test-config) [ $# -ge 2 ] || usage; test_config="$2"; shift ;;
    --update-url) [ $# -ge 2 ] || usage; update_url="$2"; shift ;;
    --notes) [ $# -ge 2 ] || usage; notes="$2"; shift ;;
    --waive) [ $# -ge 2 ] || usage; waivers+=(--waive "$2"); shift ;;
    *) usage ;;
  esac
  shift
done
die() { echo "release-local: $*" >&2; exit 1; }

# Reject invalid public notes before any build or credential lookup.
if [ -n "$notes" ]; then
  [ -s "$notes" ] || die "no release notes in $notes"
  node scripts/changelog/release-copy.mjs "$notes"
fi
test_build=""
[ -n "$test_config$update_url" ] && test_build=1 && echo "release-local: TEST BUILD (--test-config / --update-url): not for release" >&2

# Notarize with the keychain profile, unless NOTARY_PROFILE is unset and the environment holds
# an App Store Connect key (any of its three variables: a partial key stops here) or a whole
# Apple ID trio. A lone APPLE_ID or APPLE_TEAM_ID, common in a shell, keeps the profile.
if [ -z "${NOTARY_PROFILE:-}" ] && { [ -n "${APPLE_API_KEY:-}${APPLE_API_ISSUER:-}${APPLE_API_KEY_PATH:-}" ] \
  || { [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_PASSWORD:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ]; }; }; then
  route="$(env -u NOTARY_PROFILE scripts/notary.sh route)" || die "fix the notary credentials above"
  case "$route" in
    api-key) notary_desc="App Store Connect key" ;;
    *) notary_desc="Apple ID credentials" ;;
  esac
  notary() { env -u NOTARY_PROFILE scripts/notary.sh "$@"; }
  notary_fix="Check the APPLE_* variables named at the top of this script, then run it again."
else
  [ -n "${NOTARY_PROFILE:-}" ] || default_profile=1
  PROFILE="${NOTARY_PROFILE:-yoke-notary}"
  notary_desc="keychain profile '$PROFILE'"
  notary() { NOTARY_PROFILE="$PROFILE" scripts/notary.sh "$@"; }
  notary_fix="Create the profile once, then run this script again:
  xcrun notarytool store-credentials $PROFILE --key AuthKey_ID.p8 --key-id ID --issuer ISSUER
  xcrun notarytool store-credentials $PROFILE --apple-id YOU@EXAMPLE.COM --team-id TEAMID"
fi
echo "release-local: notarizing with the $notary_desc" >&2
[ -n "$notes$test_build" ] || echo "release-local: WARNING: no --notes FILE; latest.json will carry no release notes" >&2

# Clerk's issuer and the Mac's OAuth client id are public and compiled into the app
# (src-tauri/src/auth.rs): both from the environment, else both from this repository's variables.
# There the Mac's own client (YOKE_CLERK_MAC_CLIENT_ID) wins over the one the iPhone and web share.
if [ "${YOKE_CLERK_ISSUER:+set}" != "${YOKE_CLERK_CLIENT_ID:+set}" ]; then
  echo "release-local: set both YOKE_CLERK_ISSUER and YOKE_CLERK_CLIENT_ID, or neither" >&2; exit 1
fi
repo_var() { gh variable get "$1" --repo yoke-is/yoke 2>/dev/null || true; }
if [ -z "${YOKE_CLERK_ISSUER:-}" ]; then
  YOKE_CLERK_ISSUER="$(repo_var YOKE_CLERK_ISSUER)"
  YOKE_CLERK_CLIENT_ID="$(repo_var YOKE_CLERK_MAC_CLIENT_ID)"
  [ -n "$YOKE_CLERK_CLIENT_ID" ] || YOKE_CLERK_CLIENT_ID="$(repo_var YOKE_CLERK_CLIENT_ID)"
  export YOKE_CLERK_ISSUER YOKE_CLERK_CLIENT_ID
fi
[ -z "$YOKE_CLERK_CLIENT_ID" ] || echo "release-local: Clerk client $YOKE_CLERK_CLIENT_ID" >&2
if [ -z "$YOKE_CLERK_ISSUER" ] || [ -z "$YOKE_CLERK_CLIENT_ID" ]; then
  echo "release-local: WARNING: no YOKE_CLERK_ISSUER or YOKE_CLERK_CLIENT_ID (environment or repository variables):" >&2
  echo "release-local: this build can't sign in, so rooms won't work" >&2
fi

# Where the app sends anonymous usage (src-tauri/src/usage.rs). Without it the app counts and sends
# none. It holds no PostHog key: yoke.is adds that.
[ -n "${YOKE_EVENTS_URL:-}" ] || YOKE_EVENTS_URL="$(repo_var YOKE_EVENTS_URL)"
export YOKE_EVENTS_URL
case "$YOKE_EVENTS_URL" in
  '') echo "release-local: WARNING: no YOKE_EVENTS_URL (environment or repository variable): this build can't share anonymous usage" >&2 ;;
  https://?*) ;;
  *) echo "release-local: YOKE_EVENTS_URL isn't an https:// address" >&2; exit 1 ;;
esac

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

# A check now can't show that the profile will still be readable after the build: the screen may
# lock in between. With no terminal, nobody is there to keep it unlocked.
if [ -n "$default_profile" ] && [ ! -t 0 ]; then
  die "no terminal, so the screen may lock during the build, and the $notary_desc can't be read
while it's locked; nothing was built. Set APPLE_API_KEY, APPLE_API_ISSUER and APPLE_API_KEY_PATH (see the
top of this script), or NOTARY_PROFILE=$PROFILE if the screen will stay unlocked"
fi
# Checked again before notarizing, after the build.
if ! err="$(notary history 2>&1 >/dev/null)"; then
  die "the $notary_desc is missing or rejected, so nothing was built:
  ${err//$'\n'/$'\n'  }
$notary_fix"
fi

bundle=src-tauri/target/release/bundle
rm -rf "$bundle/macos" "$bundle/dmg" "$bundle/updater"

if [ -z "$test_build" ]; then
  echo "==> Release gate: docs, Features page and changelog…"
  mkdir -p "$bundle"
  rm -f "$bundle/release-gate.log"
  node scripts/ci/release-gate.mjs --log "$bundle/release-gate.log" ${notes:+--notes "$notes"} ${waivers[@]+"${waivers[@]}"} \
    || die "the release gate stopped this release (see above; a report, if it ran, is in $bundle/release-gate.log)"
fi

echo "==> Building and signing (team $team)…"
scripts/build-tmux.sh >/dev/null
# Only the keychain identity: Tauri signs and skips its own notarization, which this
# script does with the notary credentials chosen above. CI=true makes Tauri's DMG script skip the
# Finder layout step, which needs Automation permission for Finder; scripts/dmg_window.py does it below.
env -u APPLE_CERTIFICATE -u APPLE_CERTIFICATE_PASSWORD \
  -u APPLE_ID -u APPLE_PASSWORD -u APPLE_TEAM_ID \
  -u APPLE_API_KEY -u APPLE_API_ISSUER -u APPLE_API_KEY_PATH \
  -u TAURI_SIGNING_PRIVATE_KEY -u TAURI_SIGNING_PRIVATE_KEY_PATH -u TAURI_SIGNING_PRIVATE_KEY_PASSWORD \
  -u HOG_PERSONAL_API_KEY \
  CARGO_PROFILE_RELEASE_DEBUG=line-tables-only CARGO_PROFILE_RELEASE_SPLIT_DEBUGINFO=packed CARGO_PROFILE_RELEASE_STRIP=symbols \
  APPLE_SIGNING_IDENTITY="$identity" CI=true \
  npx tauri build --features voice --config src-tauri/tauri.bundle-tmux.json ${test_config:+--config "$test_config"}

shopt -s nullglob
apps=("$bundle"/macos/*.app)
dmgs=("$bundle"/dmg/*.dmg)
[ ${#apps[@]} -eq 1 ] || die "expected one .app in $bundle/macos, found ${#apps[@]}"
[ ${#dmgs[@]} -eq 1 ] || die "expected one .dmg in $bundle/dmg, found ${#dmgs[@]}"
app="${apps[0]}" dmg="${dmgs[0]}"

echo "==> Checking the signature…"
scripts/verify-bundle.sh --team "$team" "$app" "$dmg"

# The app carries no function names, so a crash can be read only with these files, each kept under
# its program's build id. They hold this Mac's folder paths: never put them with a release's files.
echo "==> Keeping the symbol files…"
build_id() { dwarfdump --uuid "$1" | awk '{ print $2 }'; }
symbols="$HOME/.yoke-release/symbols" folders=()
(umask 077 && mkdir -p "$symbols")
chmod 700 "$symbols" # one made earlier may be open to others
for program in yoke yoke-session yoked; do
  dsym="src-tauri/target/release/$program.dSYM"
  id="$(build_id "$app/Contents/MacOS/$program")" || id=""
  [ -n "$id" ] && [ "$id" = "$(build_id "$dsym")" ] || die "$dsym isn't the symbol file of the $program in the app"
  dsym="$(cd -P "$dsym" && pwd)" # Cargo leaves a link to it
  # Named .zip only once whole, so a full disk or a killed run can't leave a cut-off one.
  if ! ditto -c -k --keepParent "$dsym" "$symbols/$id.zip.part" || ! mv -f "$symbols/$id.zip.part" "$symbols/$id.zip"; then
    rm -f "$symbols/$id.zip.part"
    die "couldn't keep the symbol file of $program in $symbols"
  fi
  folders+=("$(dirname "$dsym")")
done

echo "==> Notarizing with the ${notary_desc}…"
if ! err="$(notary history 2>&1 >/dev/null)"; then
  cat >&2 <<EOF

release-local: NOT NOTARIZED. The $notary_desc is missing or rejected:
  ${err//$'\n'/$'\n'  }

The app and DMG above are signed but not notarized, so Gatekeeper will refuse them on
other Macs. $notary_fix
EOF
  exit 1
fi

notarize() { # file
  local rc=0 result
  result="$(notary submit "$1" --wait --output-format json)" || rc=$?
  echo "$result"
  if [ "$rc" != 0 ] || ! grep -q '"status" *: *"Accepted"' <<<"$result"; then
    die "Apple did not accept $1; for the reasons, with the id from the result above: scripts/notary.sh log <id>, with the same notary settings as this run"
  fi
}

# notarytool takes an app only as a zip; the zip is just the envelope for the upload.
zip="$bundle/macos/$(basename "$app" .app).zip"
ditto -c -k --keepParent "$app" "$zip"
notarize "$zip"
rm -f "$zip"
echo "==> Stapling the app…"
xcrun stapler staple "$app"

echo "==> Remaking the DMG around the stapled app…"
# The same create-dmg script and arguments Tauri used for the first DMG (CI=true: no Finder
# layout step), run on the stapled app.
dmg_dir="$(dirname "$dmg")" dmg_name="$(basename "$dmg")" app_name="$(basename "$app")"
[ -x "$dmg_dir/bundle_dmg.sh" ] && [ -f "$dmg_dir/icon.icns" ] || die "Tauri left no bundle_dmg.sh and icon.icns in $dmg_dir"
rm -f "$dmg"
(cd "$(dirname "$app")" && "../dmg/bundle_dmg.sh" --volname "${app_name%.app}" --icon "$app_name" 180 170 \
  --app-drop-link 480 170 --window-size 660 400 --hide-extension "$app_name" --volicon ../dmg/icon.icns \
  --skip-jenkins "$dmg_name" "$app_name")
mv "$(dirname "$app")/$dmg_name" "$dmg"
python3 -I scripts/dmg_window.py "$dmg"
codesign --force --sign "$identity" --timestamp "$dmg"
scripts/verify-bundle.sh --team "$team" "$app" "$dmg"

echo "==> Notarizing the DMG…"
notarize "$dmg"
echo "==> Stapling the DMG…"
xcrun stapler staple "$dmg"
scripts/verify-bundle.sh --team "$team" "$app" "$dmg" --notarized

echo "==> Making the auto-update files…"
env -u TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PATH="$updater_key" TAURI_SIGNING_PRIVATE_KEY_PASSWORD="$updater_pw" \
  NOTES_FILE="$notes" scripts/updater-artifacts.sh "$app" "$bundle/updater" ${update_url:+"$update_url"}
unset updater_pw

if [ "$install" = 1 ]; then
  pgrep -f '/Applications/Yoke.app/Contents/MacOS/' >/dev/null && die "quit Yoke before installing"
  rm -rf /Applications/Yoke.app
  ditto "$app" /Applications/Yoke.app
  echo "==> Installed /Applications/Yoke.app"
fi

q() { printf '%q' "$1"; }
echo
echo "Signed, notarized and stapled:"
echo "  $app"
echo "  $dmg"
if [ -n "$test_build" ]; then
  echo "TEST BUILD: not for release. Update files: $bundle/updater"
else
  echo "Release gate report: $bundle/release-gate.log"
  # The DMG goes up twice: under its versioned name, and as Yoke.dmg for the site's download link.
  cp "$dmg" "$bundle/Yoke.dmg"
  version="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' src-tauri/tauri.conf.json 2>/dev/null | head -1 || true)"
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || version=X.Y.Z
  tag="v$version"
  sha="$(git rev-parse HEAD 2>/dev/null || echo BUMP_COMMIT_SHA)"
  notes_file="${notes:-docs/releases/$tag.md}"
  echo "To publish it, from this checkout (publishing, the last step, can't be undone):"
  echo "  gh release create $tag --draft --target $sha --title 'Yoke $tag' --notes-file $(q "$notes_file") -R yoke-is/yoke"
  echo "  gh release upload $tag $(q "$dmg") $(q "$bundle/Yoke.dmg") $(q "$bundle/updater")/* --clobber -R yoke-is/yoke"
  echo "  gh release view $tag --json assets -q '.assets[].name' -R yoke-is/yoke"
  echo "That lists the assets: the versioned DMG, Yoke.dmg, latest.json, the .app.tar.gz and its .sig."
  echo "The release email shows this release's banners and demo stills only if yoke.is has them when it"
  echo "goes out. yoke.is ships from yoke-is/yoke-website. Export them into a checkout of it and open a PR there:"
  # shellcheck disable=SC2016 # expanded by the shell check-ui.py starts
  echo '  python3 scripts/check-ui.py --timeout 600 -- sh -c '\''YOKE_APP_DIR="$PWD" YOKE_APP_URL="$YOKE_MOCK_URL" PLAYWRIGHT_MODULE="$PWD/node_modules/playwright-core/index.mjs" node "$@"'\'' sh' \
    "YOKE_WEBSITE_CHECKOUT/tools/export-release-visuals.mjs $tag $(q "$notes_file")"
  echo "In the same PR, list each pictured item of $tag in yoke-website's src/release-changes.js, with the changes"
  echo "it covers or an empty list (tools/release-visuals.md there says how). Its Test run fails until you do."
  echo "Merge it. Once yoke-website's Test run has passed on main's tip, deploy that tip, all 40 characters,"
  echo "with yoke-is/yoke-site's Deploy workflow (it refuses any other commit):"
  # shellcheck disable=SC2016 # run by the person, who pastes it
  echo '  sha="$(gh api repos/yoke-is/yoke-website/commits/main -q .sha)" && [ -n "$sha" ] && gh workflow run deploy.yml -R yoke-is/yoke-site -f sha="$sha"'
  echo "Watch that run until it succeeds; yoke.is/deployed-sha.txt then names the commit:"
  echo "  gh run list -R yoke-is/yoke-site -w deploy.yml -L 1"
  echo "Publish. This does nothing until yoke.is serves the export made from this commit:"
  echo "  curl -fsS https://yoke.is/release-visuals/$tag.json | grep -F '\"source\": \"$sha\"' && gh release edit $tag --draft=false -R yoke-is/yoke"
fi

# Last, so nothing above waits for PostHog. macOS has no `timeout`: perl stops the command and
# whatever it started, which are in a process group of their own. Interrupting the script stops them too.
limit() { # seconds command…
  perl -e '
    my $seconds = shift;
    my $pid = fork // die "fork: $!\n";
    if (!$pid) { setpgrp; exec { $ARGV[0] } @ARGV or die "$ARGV[0]: $!\n" }
    setpgrp $pid, $pid;
    my $stop = sub { kill KILL => -$pid; waitpid $pid, 0 };
    $SIG{ALRM} = sub { $stop->(); die "$ARGV[0]: stopped after $seconds seconds\n" };
    for my $signal (qw(INT TERM HUP)) {
      $SIG{$signal} = sub { $stop->(); $SIG{$signal} = "DEFAULT"; kill $signal => $$ };
    }
    alarm $seconds;
    waitpid $pid, 0;
    exit($? ? 1 : 0);
  ' "$@" </dev/null
}
if [ -n "$test_build" ] || [ -z "${HOG_PERSONAL_API_KEY:-}" ]; then
  echo "release-local: WARNING: symbol files not uploaded to PostHog (a test build, or no HOG_PERSONAL_API_KEY); they're only in $symbols" >&2
else
  echo "==> The release is finished. Uploading its symbol files to PostHog…"
  for folder in "${folders[@]}"; do
    limit "${SYMBOL_UPLOAD_SECONDS:-600}" hog error-tracking upload "$folder" \
      || echo "release-local: WARNING: PostHog didn't get the symbol files. To try again before the next build: hog error-tracking upload $(q "$folder")" >&2
  done
fi
