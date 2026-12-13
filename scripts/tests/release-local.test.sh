#!/usr/bin/env bash
# Test scripts/release-local.sh's flags. With no signing identity set, every run stops at
# the identity check, before the keychain, the notary profile or a build is touched; each
# case checks it stopped there.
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

check "an unknown flag is a usage error" "2 yes" "$(rl --bogus) $(said usage:)"
check "--test-config without a value is a usage error" "2 yes" "$(rl --test-config) $(said usage:)"
check "--update-url without a value is a usage error" "2 yes" "$(rl --install --update-url) $(said usage:)"
stopped='set APPLE_SIGNING_IDENTITY to your'
check "--test-config announces a test build" "1 yes yes" "$(rl --test-config '{}') $(said 'TEST BUILD') $(said "$stopped")"
check "--update-url announces a test build" "1 yes yes" "$(rl --update-url http://127.0.0.1:1) $(said 'TEST BUILD') $(said "$stopped")"
check "--notes without a value is a usage error" "2 yes" "$(rl --notes) $(said usage:)"
check "--waive without a value is a usage error" "2 yes" "$(rl --waive) $(said usage:)"
check "--waive KEY=REASON runs on to the identity check" "1 yes" "$(rl --waive 'docs=nothing to document') $(said "$stopped")"
check "--notes naming an empty or missing file fails" "1 yes" "$(rl --notes "$tmp/none.md") $(said 'no release notes in')"
check "a release without --notes warns" yes "$(rl >/dev/null; said 'no --notes FILE')"
echo "- notes" > "$tmp/notes.md"
check "--notes FILE runs on to the identity check" "1 no yes" "$(rl --notes "$tmp/notes.md") $(said 'no --notes FILE') $(said "$stopped")"
check "a plain run is not a test build" "1 no yes" "$(rl --install) $(said 'TEST BUILD') $(said "$stopped")"

# Clerk's settings come from the environment, else `gh variable get`; a stand-in gh answers here.
mkdir -p "$tmp/bin"
printf '#!/bin/sh\n[ "$1 $2" = "variable get" ] && [ -n "$GH_ANSWERS" ] && echo "$3-value" && exit 0\nexit 1\n' > "$tmp/bin/gh"
chmod +x "$tmp/bin/gh"
clerk() { env -u YOKE_CLERK_ISSUER -u YOKE_CLERK_CLIENT_ID PATH="$tmp/bin:$PATH" "$@" sh -c 'rl() { env -u APPLE_SIGNING_IDENTITY scripts/release-local.sh >/dev/null 2>"$0"; }; rl' "$tmp/err"; }
clerk GH_ANSWERS=; check "no Clerk settings anywhere warns that sign-in won't work" yes "$(said "can't sign in")"
clerk GH_ANSWERS=1; check "Clerk settings from the repository variables" no "$(said "can't sign in")"
clerk GH_ANSWERS= YOKE_CLERK_ISSUER=https://x YOKE_CLERK_CLIENT_ID=y; check "Clerk settings from the environment" no "$(said "can't sign in")"
clerk GH_ANSWERS=1 YOKE_CLERK_ISSUER=https://x; check "half the Clerk settings in the environment stops the release" yes "$(said 'set both')"
clerk GH_ANSWERS=1 YOKE_CLERK_CLIENT_ID=y; check "the other half alone stops it too" yes "$(said 'set both')"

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

# macOS's bash 3.2 reads a UTF-8 byte straight after $name as part of the name, so
# "$x…" fails under set -u. Brace such names: "${x}…".
check "no \$name runs straight into a non-ASCII character in scripts/" "" \
  "$(perl -ne 'print "$ARGV:$.\n" if /\$[A-Za-z_][A-Za-z0-9_]*[\x80-\xff]/; close ARGV if eof' scripts/*.sh scripts/ci/*.sh 2>/dev/null)"

[ "$failures" = 0 ] && echo "all passed" || { echo "$failures failed"; exit 1; }
