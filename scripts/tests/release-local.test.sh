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

[ "$failures" = 0 ] && echo "all passed" || { echo "$failures failed"; exit 1; }
