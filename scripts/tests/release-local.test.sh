#!/usr/bin/env bash
# Test scripts/release-local.sh. The flag and settings cases run with no signing identity set,
# so each stops at the identity check, before the keychain, the notary profile or a build is
# touched, and checks it stopped there. The later cases run a copy past the build, against
# stand-ins, through notarizing and stapling.
set -uo pipefail
cd "$(dirname "$0")/../.."

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
failures=0
check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected [$2], got [$3]"; failures=$((failures + 1)); fi
}

rl() { env -u APPLE_SIGNING_IDENTITY scripts/release-local.sh "$@" >/dev/null 2>"$tmp/err"; echo $?; }
said() { grep -q "$1" "$tmp/err" && echo yes || echo no; }
said_out() { grep -qF -- "$1" "$tmp/out" && echo yes || echo no; }

check "an unknown flag is a usage error" "2 yes" "$(rl --bogus) $(said usage:)"
check "--test-config without a value is a usage error" "2 yes" "$(rl --test-config) $(said usage:)"
check "--update-url without a value is a usage error" "2 yes" "$(rl --install --update-url) $(said usage:)"
stopped='set APPLE_SIGNING_IDENTITY to your'
check "--test-config announces a test build" "1 yes yes" "$(rl --test-config '{}') $(said 'TEST BUILD') $(said "$stopped")"
check "--update-url announces a test build" "1 yes yes" "$(rl --update-url http://127.0.0.1:1) $(said 'TEST BUILD') $(said "$stopped")"
check "--notes without a value is a usage error" "2 yes" "$(rl --notes) $(said usage:)"
check "--waive without a value is a usage error" "2 yes" "$(rl --waive) $(said usage:)"
check "--waive KEY=REASON runs on to the identity check" "1 yes" "$(rl --waive 'docs=nothing to document') $(said "$stopped")"
for file in "$tmp/none.md" "$tmp/empty.md"; do
  [ "$file" != "$tmp/empty.md" ] || : > "$file"
  check "--notes rejects $file before notarization setup" "1 yes no" "$(rl --notes "$file") $(said 'no release notes in') $(said 'notarizing')"
done
check "a release without --notes warns" yes "$(rl >/dev/null; said 'no --notes FILE')"
echo "- notes" > "$tmp/notes.md"
check "--notes FILE runs on to the identity check" "1 no yes" "$(rl --notes "$tmp/notes.md") $(said 'no --notes FILE') $(said "$stopped")"
check "a plain run is not a test build" "1 no yes" "$(rl --install) $(said 'TEST BUILD') $(said "$stopped")"

# Clerk's settings come from the environment, else `gh variable get`; a stand-in gh answers here.
mkdir -p "$tmp/bin"
# GH_ANSWERS=1 answers every variable; otherwise it lists the only ones that have a value.
printf '#!/bin/sh\n[ "$1 $2" = "variable get" ] && { [ "$GH_ANSWERS" = 1 ] || case " $GH_ANSWERS " in *" $3 "*) true;; *) false;; esac; } && echo "$3-value" && exit 0\nexit 1\n' > "$tmp/bin/gh"
chmod +x "$tmp/bin/gh"
clerk() { env -u YOKE_CLERK_ISSUER -u YOKE_CLERK_CLIENT_ID PATH="$tmp/bin:$PATH" "$@" sh -c 'rl() { env -u APPLE_SIGNING_IDENTITY scripts/release-local.sh >/dev/null 2>"$0"; }; rl' "$tmp/err"; }
clerk GH_ANSWERS=; check "no Clerk settings anywhere warns that sign-in won't work" yes "$(said "can't sign in")"
clerk GH_ANSWERS=1; check "Clerk settings from the repository variables" no "$(said "can't sign in")"
clerk GH_ANSWERS= YOKE_CLERK_ISSUER=https://x YOKE_CLERK_CLIENT_ID=y; check "Clerk settings from the environment" no "$(said "can't sign in")"
clerk GH_ANSWERS=1 YOKE_CLERK_ISSUER=https://x; check "half the Clerk settings in the environment stops the release" yes "$(said 'set both')"
clerk GH_ANSWERS=1 YOKE_CLERK_CLIENT_ID=y; check "the other half alone stops it too" yes "$(said 'set both')"
clerk GH_ANSWERS=1; check "the Mac's own client id wins over the shared one" yes "$(said 'Clerk client YOKE_CLERK_MAC_CLIENT_ID-value')"
clerk GH_ANSWERS="YOKE_CLERK_ISSUER YOKE_CLERK_CLIENT_ID"; check "without the Mac's own client id, the shared one" yes "$(said 'Clerk client YOKE_CLERK_CLIENT_ID-value')"
clerk GH_ANSWERS=1 YOKE_CLERK_ISSUER=https://x YOKE_CLERK_CLIENT_ID=y; check "the environment wins over both" yes "$(said 'Clerk client y$')"

# Where anonymous usage goes: anything but an https address stops the release before the build.
events() { clerk YOKE_EVENTS_URL= YOKE_CLERK_ISSUER=https://x YOKE_CLERK_CLIENT_ID=y "$@"; }
events GH_ANSWERS=; check "no address for usage warns and goes on" "yes yes" "$(said "can't share anonymous usage") $(said "$stopped")"
events GH_ANSWERS= YOKE_EVENTS_URL=https://x/ph/app; check "an address goes on" "no yes" "$(said "can't share anonymous usage") $(said "$stopped")"
events GH_ANSWERS= YOKE_EVENTS_URL=http://x/ph/app; check "an open one stops it" "yes no" "$(said "isn't an https:// address") $(said "$stopped")"
events GH_ANSWERS=YOKE_EVENTS_URL; check "the repository variable is read, and checked too" "yes no" "$(said "isn't an https:// address") $(said "$stopped")"

# Notarization: the keychain profile unless NOTARY_PROFILE is unset and an App Store Connect key
# (or Apple ID) is given, in which case notary.sh's route is used, and a partial one stops at once.
notary() { env -u NOTARY_PROFILE -u APPLE_API_KEY -u APPLE_API_ISSUER -u APPLE_API_KEY_PATH \
  -u APPLE_ID -u APPLE_PASSWORD -u APPLE_TEAM_ID -u APPLE_SIGNING_IDENTITY "$@" \
  scripts/release-local.sh --notes "$tmp/notes.md" >/dev/null 2>"$tmp/err"; echo $?; }
: > "$tmp/AuthKey.p8"
check "no notary settings use the keychain profile yoke-notary" "1 yes yes" \
  "$(notary) $(said "keychain profile 'yoke-notary'") $(said "$stopped")"
check "NOTARY_PROFILE names the profile" "1 yes" "$(notary NOTARY_PROFILE=other) $(said "keychain profile 'other'")"
check "an App Store Connect key replaces the profile" "1 yes no yes" \
  "$(notary APPLE_API_KEY=ABC APPLE_API_ISSUER=iss APPLE_API_KEY_PATH="$tmp/AuthKey.p8") $(said 'App Store Connect key') $(said 'keychain profile') $(said "$stopped")"
check "NOTARY_PROFILE wins over a key" "1 yes no" \
  "$(notary NOTARY_PROFILE=p APPLE_API_KEY=ABC APPLE_API_ISSUER=iss APPLE_API_KEY_PATH="$tmp/AuthKey.p8") $(said "keychain profile 'p'") $(said 'App Store Connect key')"
check "half an App Store Connect key stops the release" "1 yes no" \
  "$(notary APPLE_API_KEY=ABC) $(said 'incomplete App Store Connect key') $(said "$stopped")"
check "a stray APPLE_ID or APPLE_TEAM_ID keeps the profile" "1 yes yes" \
  "$(notary APPLE_ID=a@b.c APPLE_TEAM_ID=T) $(said "keychain profile 'yoke-notary'") $(said "$stopped")"
check "a whole Apple ID trio replaces the profile" "1 yes no" \
  "$(notary APPLE_ID=a@b.c APPLE_PASSWORD=pw APPLE_TEAM_ID=T) $(said 'Apple ID credentials') $(said 'keychain profile')"
check "a key path that isn't a file stops the release" "1 yes no" \
  "$(notary APPLE_API_KEY=ABC APPLE_API_ISSUER=iss APPLE_API_KEY_PATH="$tmp/none.p8") $(said 'not a file') $(said "$stopped")"

# A whole run past the build: a copy of release-local.sh and notary.sh in a scratch repo, with
# stand-ins for the release gate, the build, the bundle checks and every tool that signs or
# reaches Apple. The fake xcrun accepts each upload and logs every call; FAKE_NOTARY (every
# upload) or FAKE_NOTARY_DMG (the DMG's) names another status, and FAKE_NOTARY_EXIT makes
# notarytool fail. Everything runs under /bin/bash, macOS's bash 3.2, as on a stock Mac.
repo="$tmp/repo" log="$tmp/calls"
mkdir -p "$repo/scripts" "$tmp/fake"
cp scripts/release-local.sh scripts/notary.sh "$repo/scripts/"
ln -s /bin/bash "$tmp/fake/bash"
stub() { # file body: an executable that logs its name and arguments, then runs body
  printf '#!/bin/bash\necho "%s $*" >> "%s"\n%s\n' "$(basename "$1")" "$log" "$2" > "$1"
  chmod +x "$1"
}
for s in build-tmux.sh verify-bundle.sh updater-artifacts.sh; do stub "$repo/scripts/$s" ''; done
stub "$tmp/fake/security" 'echo "  1) ABC \"Developer ID Application: Test (ABCDE12345)\""'
for t in node codesign gh python3; do stub "$tmp/fake/$t" ''; done
# DITTO=full fails partway through a symbol file's zip, as on a full disk; DITTO=killed kills the release there.
stub "$tmp/fake/ditto" 'for a; do z="$a"; done; echo part > "$z"
case "$DITTO $z" in "full "*/symbols/*) exit 1 ;; "killed "*/symbols/*) kill -KILL "$PPID" ;; esac'
# Tauri's build: an app and a DMG, with the DMG script and icon it leaves beside the DMG.
# The names of the variables it was handed are kept (never their values).
stub "$tmp/fake/npx" 'compgen -e > "'"$tmp"'/build-env"
env | sed -n "s/^CARGO_PROFILE_RELEASE_//p" | sort | paste -sd " " - > "'"$tmp"'/profile"
for p in yoke yoke-session yoked; do d=src-tauri/target/release; mkdir -p "$d/out-$p/$p.dSYM"; ln -sfn "out-$p/$p.dSYM" "$d/$p.dSYM"; done
b=src-tauri/target/release/bundle
mkdir -p "$b/macos/Yoke.app" "$b/dmg"; : > "$b/dmg/Yoke_1.0_aarch64.dmg"; : > "$b/dmg/icon.icns"
cp "'"$tmp"'/bundle_dmg.sh" "$b/dmg/"'
# Tauri's create-dmg script: makes the DMG named next to last, from the app named last.
printf '#!/bin/bash\nwhile [ $# -gt 2 ]; do shift; done\n: > "$1"\n' > "$tmp/bundle_dmg.sh"
chmod +x "$tmp/bundle_dmg.sh"
# Each program and its symbol file have one build id, but for the program NO_SYMBOLS names. The one NO_ID names has none.
stub "$tmp/fake/dwarfdump" 'p="$(basename "$2" .dSYM)"; [ "$2" = "${2%.dSYM}" ] || [ "$p" != "$NO_SYMBOLS" ] || p=older
[ "$p" != "$NO_ID" ] || exit 0
echo "UUID: ID-$p (arm64) $2"'
# HOG_HANGS=1 never finishes, and neither does a program it started. Each upload notes whether
# the release's last file exists, and a folder that doesn't.
stub "$tmp/fake/hog" '[ -d "$3" ] || echo "hog: no such folder" >> "'"$log"'"
[ -e "'"$repo"'/src-tauri/target/release/bundle/Yoke.dmg" ] && echo "after the last file" >> "'"$log"'"
[ -z "$HOG_HANGS" ] || { sleep 60 & echo $! >> "'"$tmp"'/hung"; wait; }
[ -z "$HOG_FAILS" ]'
stub "$tmp/fake/xcrun" 'if [ "$1 $2" = "notarytool submit" ]; then
  s="${FAKE_NOTARY:-Accepted}"
  for a; do case "$a" in *.dmg) s="${FAKE_NOTARY_DMG:-$s}" ;; esac; done
  echo "{\"id\":\"1\",\"status\":\"$s\"}"; exit "${FAKE_NOTARY_EXIT:-0}"
fi'
release() { # VAR=…: run the copy with those settings, and any flags in $flags; prints its exit code
  : > "$log"; rm -f "$tmp/build-env"
  env -u NOTARY_PROFILE -u APPLE_API_KEY -u APPLE_API_ISSUER -u APPLE_API_KEY_PATH \
    -u APPLE_ID -u APPLE_PASSWORD -u APPLE_TEAM_ID -u FAKE_NOTARY -u FAKE_NOTARY_DMG -u FAKE_NOTARY_EXIT \
    -u HOG_PERSONAL_API_KEY HOME="$tmp/home" \
    PATH="$tmp/fake:$PATH" APPLE_SIGNING_IDENTITY="Developer ID Application: Test (ABCDE12345)" \
    TAURI_SIGNING_PRIVATE_KEY_PATH="$tmp/notes.md" TAURI_SIGNING_PRIVATE_KEY_PASSWORD=pw \
    YOKE_CLERK_ISSUER=https://x YOKE_CLERK_CLIENT_ID=y "$@" \
    /bin/bash "$repo/scripts/release-local.sh" --notes "$tmp/notes.md" ${flags:-} >"$tmp/out" 2>"$tmp/err"
  echo $?
}
# Named on purpose, the keychain profile is used even with no terminal attached, as here.
with_profile() { release NOTARY_PROFILE=yoke-notary "$@"; }
# The gate, uploads, staples, the DMG's window and signature, final check and update files, in
# order, with paths shortened.
steps() { grep -E '^(node|xcrun (notarytool submit|stapler)|verify-bundle.sh .*--notarized|updater-artifacts.sh|python3|codesign)' "$log" \
  | sed "s|$repo/||g; s|src-tauri/target/release/bundle/||g; s|$tmp/||g"; }
# The notary and updater credentials the build was handed, if any; "unseen" if it never ran.
leaked() { [ -s "$tmp/build-env" ] || { echo unseen; return; }
  grep -xE 'APPLE_(API_KEY|API_ISSUER|API_KEY_PATH|ID|PASSWORD|TEAM_ID)|TAURI_SIGNING_PRIVATE_KEY[A-Z_]*|HOG_PERSONAL_API_KEY' "$tmp/build-env"; }
P=--keychain-profile
copy="node scripts/changelog/release-copy.mjs notes.md"
gate="$copy
node scripts/ci/release-gate.mjs --log release-gate.log --notes notes.md"
app_up="xcrun notarytool submit macos/Yoke.zip --wait --output-format json --no-s3-acceleration $P yoke-notary"
dmg_up="xcrun notarytool submit dmg/Yoke_1.0_aarch64.dmg --wait --output-format json --no-s3-acceleration $P yoke-notary"
# The window goes in before the signature, which covers it.
dmg_made="python3 -I scripts/dmg_window.py dmg/Yoke_1.0_aarch64.dmg
codesign --force --sign Developer ID Application: Test (ABCDE12345) --timestamp dmg/Yoke_1.0_aarch64.dmg"
staged="$gate
$app_up
xcrun stapler staple macos/Yoke.app
$dmg_made
$dmg_up
xcrun stapler staple dmg/Yoke_1.0_aarch64.dmg
verify-bundle.sh --team ABCDE12345 macos/Yoke.app dmg/Yoke_1.0_aarch64.dmg --notarized
updater-artifacts.sh macos/Yoke.app updater"
check "a release gates, notarizes and staples the app then the DMG, makes the update files, and the build sees no credential" "0
$staged
" "$(with_profile)
$(steps)
$(leaked)"
check "it ends by naming what it signed, notarized and stapled" yes "$(grep -q 'Signed, notarized and stapled' "$tmp/out" && echo yes)"
# The symbol files: kept on this Mac by build id, readable by its person alone, and uploaded only with a key.
kept="$(cd "$tmp/home/.yoke-release/symbols" && find . -type f | sort | paste -sd ' ' -) $(stat -f %Lp "$tmp/home/.yoke-release/symbols")"
check "without a PostHog key the symbol files are kept, not uploaded, and it says so" \
  "./ID-yoke-session.zip ./ID-yoke.zip ./ID-yoked.zip 700 yes 0" \
  "$kept $(said 'symbol files not uploaded') $(grep -c '^hog' "$log")"
check "the build is told to put the names in symbol files" "DEBUG=line-tables-only SPLIT_DEBUGINFO=packed STRIP=symbols" "$(cat "$tmp/profile")"
uploads="$(for p in yoke yoke-session yoked; do echo "hog error-tracking upload $(cd "$repo" && pwd -P)/src-tauri/target/release/out-$p"; done)"
check "with a key each is uploaded, and the build never sees the key" "0 no
$uploads
" "$(with_profile HOG_PERSONAL_API_KEY=fake) $(said 'symbol files')
$(grep '^hog' "$log")
$(leaked)"
rm -f "$repo/src-tauri/target/release/bundle/Yoke.dmg"
with_profile HOG_PERSONAL_API_KEY=fake >/dev/null
check "the uploads come last, after every release file and the publish steps" "updater-artifacts.sh hog after hog after hog after publish" \
  "$(sed -n '/^updater-artifacts/,$p' "$log" | grep -vE '^(git|gh|node) ' | awk '{ print $1 }' | paste -sd ' ' -) $(sed '/Uploading its symbol files/,$d' "$tmp/out" | grep -q 'gh release edit' && echo publish)"
check "a test build never uploads, even with a key" "0 yes yes 0" \
  "$(flags='--update-url http://127.0.0.1:1' with_profile HOG_PERSONAL_API_KEY=fake) $(said 'TEST BUILD') $(said 'symbol files not uploaded') $(grep -c '^hog' "$log")"
rm -f "$tmp/hung"
check "an upload that hangs is stopped with what it started, warns, and the release goes on" "0 3 3 yes yes 0" \
  "$(with_profile HOG_PERSONAL_API_KEY=fake HOG_HANGS=1 SYMBOL_UPLOAD_SECONDS=2) $(grep -c 'hog: stopped after 2 seconds' "$tmp/err") $(grep -c "PostHog didn't get" "$tmp/err") $(said_out 'Signed, notarized and stapled') $([ -s "$tmp/hung" ] && echo yes) $(ps -o stat= -p "$(paste -sd , "$tmp/hung")" | grep -vc Z)"
check "an upload that fails warns and the release goes on" "0 yes yes" \
  "$(with_profile HOG_PERSONAL_API_KEY=fake HOG_FAILS=1) $(said "PostHog didn't get the symbol files") $(grep -q 'Signed, notarized and stapled' "$tmp/out" && echo yes)"
check "a program whose symbol file is another build's stops it before Apple" "1 yes
$gate" "$(with_profile NO_SYMBOLS=yoked) $(said "yoked.dSYM isn't the symbol file")
$(steps)"
check "a program with no build id stops it before Apple" "1 yes
$gate" "$(with_profile NO_ID=yoked) $(said "yoked.dSYM isn't the symbol file")
$(steps)"
zips() { find "$tmp/$1/.yoke-release/symbols" -name '*.zip' | grep -c .; }
check "a full disk stops it before Apple, says why, and leaves no part of a symbol file" "1 yes 0 0
$gate" "$(with_profile HOME="$tmp/full" DITTO=full) $(said "couldn't keep the symbol file of yoke in") $(zips full) $(find "$tmp/full" -type f | grep -c .)
$(steps)"
check "a run killed while keeping one leaves no cut-off zip" "137 0" "$(with_profile HOME="$tmp/killed" DITTO=killed 2>/dev/null) $(zips killed)"
mkdir -p "$tmp/open/.yoke-release/symbols"; chmod 755 "$tmp/open/.yoke-release/symbols"
check "a symbols folder others could open is made private" "0 700" \
  "$(with_profile HOME="$tmp/open") $(stat -f %Lp "$tmp/open/.yoke-release/symbols")"
# The command to try again, pasted into a shell from a checkout whose path has a space.
mv "$repo" "$tmp/re po"; repo="$tmp/re po"
with_profile HOG_PERSONAL_API_KEY=fake HOG_FAILS=1 >/dev/null
: > "$log"; sed -n 's/.*before the next build: //p' "$tmp/err" | PATH="$tmp/fake:$PATH" /bin/bash
check "the command to try again works from a folder with a space" "$(sed 's|/repo/|/re po/|' <<<"$uploads")" "$(grep '^hog' "$log")"
repo="$tmp/repo"; mv "$tmp/re po" "$repo"
with_profile >/dev/null
mkdir -p "$repo/src-tauri"; printf '{\n  "productName": "Yoke",\n  "version": "0.1.30",\n' > "$repo/src-tauri/tauri.conf.json"
with_profile >/dev/null
check "the publish steps name the version tauri.conf.json gives" yes "$(said_out "gh release edit v0.1.30 --draft=false")"
rm -r "$repo/src-tauri/tauri.conf.json"
with_profile >/dev/null
check "it prints the publish steps, with the notes it was given and the DMG also as Yoke.dmg" "yes yes yes yes" \
  "$(said_out "--draft --target BUMP_COMMIT_SHA --title 'Yoke vX.Y.Z' --notes-file $tmp/notes.md") $(said_out "/Yoke.dmg ") $(said_out 'gh release edit vX.Y.Z --draft=false') $([ -e "$repo/src-tauri/target/release/bundle/Yoke.dmg" ] && echo yes)"
# Run the printed export and publish steps as a person would paste them, against stand-ins.
step() { grep -F -- "$1" "$tmp/out" | sed 's/^ *//'; }
mkdir -p "$tmp/site/tools"
stub "$tmp/fake/python3" 'case " $* " in *" -- "*) ;; *) exit 0 ;; esac
while [ "$1" != -- ]; do shift; done; shift; YOKE_MOCK_URL=http://127.0.0.1:1/dev/mock.html exec "$@"'
stub "$tmp/fake/node" 'echo "$YOKE_APP_DIR $YOKE_APP_URL $PLAYWRIGHT_MODULE $*"'
app="$(cd "$repo" && pwd -P)"
check "the export step runs yoke-website's exporter on this checkout, with the tag and the notes" \
  "$app http://127.0.0.1:1/dev/mock.html $app/node_modules/playwright-core/index.mjs $tmp/site/tools/export-release-visuals.mjs vX.Y.Z $tmp/notes.md" \
  "$(cd "$app" && step export-release-visuals.mjs | sed "s|YOKE_WEBSITE_CHECKOUT|$tmp/site|" | PATH="$tmp/fake:$PATH" /bin/bash)"
check "between the export and the merge, it says to list the pictures in yoke-website's release-changes.js" "export list merge" \
  "$(grep -oE 'export-release-visuals.mjs|pictured item of vX.Y.Z in yoke-website.s src/release-changes.js|^Merge it' "$tmp/out" \
    | sed 's/^export.*/export/; s/^pictured.*/list/; s/^Merge.*/merge/' | paste -sd ' ' -)"
tip=0123456789abcdef0123456789abcdef01234567
stub "$tmp/fake/gh" 'if [ "$1" = api ]; then echo '"$tip"'; fi'
: > "$log"; step 'gh workflow run' | PATH="$tmp/fake:$PATH" /bin/bash
check "the deploy step dispatches yoke-site's Deploy with yoke-website main's full sha" \
  "gh api repos/yoke-is/yoke-website/commits/main -q .sha
gh workflow run deploy.yml -R yoke-is/yoke-site -f sha=$tip" "$(cat "$log")"
stub "$tmp/fake/gh" ''
: > "$log"; step 'gh workflow run' | PATH="$tmp/fake:$PATH" /bin/bash
check "the deploy step starts nothing when gh gives no sha" "gh api repos/yoke-is/yoke-website/commits/main -q .sha" "$(cat "$log")"
: > "$log"; step 'gh run list' | PATH="$tmp/fake:$PATH" /bin/bash
check "a step after it shows yoke-site's Deploy run" "gh run list -R yoke-is/yoke-site -w deploy.yml -L 1" "$(cat "$log")"
# An interactive zsh has no comments: it hands a pasted "# note" to the command as arguments.
check "no step ends in a note, which zsh would pass to the command" "" "$(grep -E '^  (gh|curl|python3|sha=)' "$tmp/out" | grep -E '(^|[[:space:]])#')"
# GH_REPO, or another remote's default, would send a release step without -R to another repository.
check "every release step names Yoke's repository" \
  "create yes, upload yes, view yes, edit yes" \
  "$(for s in create upload view edit; do
    [ "$(step "gh release $s" | grep -c .)" = 1 ] && step "gh release $s" | grep -qE ' -R yoke-is/yoke( |$)' && r=yes || r=no
    printf '%s %s' "$s" "$r"; [ "$s" = edit ] || printf ', '
  done)"
stub "$tmp/fake/node" ''
stub "$tmp/fake/curl" '[ -n "$LIVE" ] || exit 22
printf "{\n  \"tag\": \"vX.Y.Z\",\n  \"source\": \"%s\",\n" "$LIVE"'
published() { # LIVE: the commit yoke.is's export names, empty for none
  : > "$log"; step 'gh release edit' | LIVE="$1" PATH="$tmp/fake:$PATH" /bin/bash >/dev/null
  grep -E '^(curl|gh)' "$log" | sed 's/^curl .* //'; }
live=https://yoke.is/release-visuals/vX.Y.Z.json
check "the publish step holds the release while its export isn't live" "$live" "$(published '')"
check "an export from another commit holds it too" "$live" "$(published 0123abc)"
check "with this commit's export live, it publishes" "$live
gh release edit vX.Y.Z --draft=false -R yoke-is/yoke" "$(published BUMP_COMMIT_SHA)"
check "the zip that carried the app to Apple is gone" no "$([ -e "$repo/src-tauri/target/release/bundle/macos/Yoke.zip" ] && echo yes || echo no)"
K="--key AuthKey.p8 --key-id ABC --issuer iss"
check "an App Store Connect key notarizes both, and the build never sees it" "0
${staged//$P yoke-notary/$K}
" "$(release APPLE_API_KEY=ABC APPLE_API_ISSUER=iss APPLE_API_KEY_PATH="$tmp/AuthKey.p8")
$(steps)
$(leaked)"
A="--apple-id a@b.c --password pw --team-id T"
check "an Apple ID notarizes both, and the build never sees it" "0
${staged//$P yoke-notary/$A}
" "$(release APPLE_ID=a@b.c APPLE_PASSWORD=pw APPLE_TEAM_ID=T)
$(steps)
$(leaked)"
check "Apple rejecting the app stops the release before anything is stapled" "1 yes
$gate
$app_up" "$(with_profile FAKE_NOTARY=Invalid) $(said 'Apple did not accept')
$(steps)"
check "notarytool failing stops it the same way, whatever it printed" "1 yes
$gate
$app_up" "$(with_profile FAKE_NOTARY_EXIT=1) $(said 'Apple did not accept')
$(steps)"
check "Apple rejecting the DMG stops the release with only the app stapled" "1 yes
$gate
$app_up
xcrun stapler staple macos/Yoke.app
$dmg_made
$dmg_up" "$(with_profile FAKE_NOTARY_DMG=Invalid) $(said 'Apple did not accept')
$(steps)"
check "with no terminal, the profile nobody named stops it before the gate and the build" "1 yes
$copy
unseen" "$(release </dev/null) $(said 'no terminal')
$(steps)
$(leaked)"
# script(1) gives the run a terminal.
export -f release
export tmp log repo
script -q /dev/null /bin/bash -c release </dev/null >/dev/null
check "at a terminal, the profile needs no naming" "$staged
" "$(steps)
$(leaked)"
# The first HISTORY_OK credential checks pass, and the rest fail.
stub "$tmp/fake/xcrun" '[ "$2" = history ] || exit 0
[ "$(grep -c "^xcrun notarytool history" "'"$log"'")" -le "${HISTORY_OK:-0}" ] || { echo "Error: no such profile" >&2; exit 1; }'
check "rejected notary credentials stop it before the gate and the build, with Apple's reason" "1 yes yes
$copy
unseen" "$(with_profile) $(said 'nothing was built') $(said 'Error: no such profile')
$(steps)
$(leaked)"
check "a profile that stops answering during the build stops it before any upload" "1 yes
$gate
" "$(with_profile HISTORY_OK=1) $(said 'NOT NOTARIZED')
$(steps)
$(leaked)"

# macOS's bash 3.2 reads a UTF-8 byte straight after $name as part of the name, so
# "$x…" fails under set -u. Brace such names: "${x}…".
check "no \$name runs straight into a non-ASCII character in scripts/" "" \
  "$(perl -ne 'print "$ARGV:$.\n" if /\$[A-Za-z_][A-Za-z0-9_]*[\x80-\xff]/; close ARGV if eof' scripts/*.sh scripts/ci/*.sh 2>/dev/null)"

[ "$failures" = 0 ] && echo "all passed" || { echo "$failures failed"; exit 1; }
