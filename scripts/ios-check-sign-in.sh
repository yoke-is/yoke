#!/usr/bin/env bash
# Check that Yoke for iPhone can sign people in: its Clerk issuer and OAuth client id are both
# public and compiled in (src-tauri-ios/src/auth.rs). Without them the app builds, launches and
# pairs, then says "Sign-in isn't set up in this build of Yoke."
#   scripts/ios-check-sign-in.sh         YOKE_CLERK_ISSUER and YOKE_CLERK_CLIENT_ID can be used
#   scripts/ios-check-sign-in.sh APP     and the built .app holds both
# The second is the one that proves a build: the values can be set for the job and still not reach
# the compiler, since the Tauri CLI passes Xcode only some variables (src-tauri-ios/build.rs).
set -euo pipefail
fail() { echo "ios-check-sign-in: $*" >&2; exit 1; }

issuer="${YOKE_CLERK_ISSUER:-}" client="${YOKE_CLERK_CLIENT_ID:-}"
[ -n "$issuer" ] || fail "YOKE_CLERK_ISSUER is empty: set it in the repository's Actions variables"
[ -n "$client" ] || fail "YOKE_CLERK_CLIENT_ID is empty: set it in the repository's Actions variables"
[[ $issuer =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?/*$ ]] || fail "YOKE_CLERK_ISSUER isn't an https:// address with only a host: '$issuer'"
[[ $client =~ ^[A-Za-z0-9_-]+$ ]] || fail "YOKE_CLERK_CLIENT_ID isn't a client id: '$client'"
if [ $# -eq 0 ]; then
  echo "ios-check-sign-in: YOKE_CLERK_ISSUER and YOKE_CLERK_CLIENT_ID are set"
  exit 0
fi

app="$1"
name=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Info.plist" 2>/dev/null || true)
[ -n "$name" ] && [ -f "$app/$name" ] || fail "$app has no executable to check"
# The app drops slashes at the issuer's end.
while [ "${issuer%/}" != "$issuer" ]; do issuer="${issuer%/}"; done
# An id of 8 characters or so can be compiled into instructions, where this wouldn't find it and
# would refuse a good build. Clerk's are 16.
holds() { LC_ALL=C grep -aqF -- "$1" "$app/$name"; }
holds "$issuer" || fail "$app wasn't built with YOKE_CLERK_ISSUER ($issuer): sign-in would say it isn't set up"
holds "$client" || fail "$app wasn't built with YOKE_CLERK_CLIENT_ID ($client): sign-in would say it isn't set up"
echo "ios-check-sign-in: $app was built with $issuer and client $client"
