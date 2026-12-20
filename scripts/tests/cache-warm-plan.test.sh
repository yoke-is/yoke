#!/bin/bash
# Test scripts/ci/cache-warm-plan.sh: which legs the cache warm-up runs after a merge.
set -uo pipefail
cd "$(dirname "$0")/../.."

caches=$(mktemp)
trap 'rm -f "$caches"' EXIT
NOW=2026-12-14T18:00:00Z
CHANGED=2026-12-13T20:00:00Z
TMUX=tmux-macOS-ARM64-abc
cache() { # key, created_at
  printf '{"key":"%s","created_at":"%s"}' "$1" "$2"
}
with() { # the cache entries main holds
  local IFS=,
  printf '{"actions_caches":[%s]}' "$*" > "$caches"
}
fresh="2026-12-14T10:00:00.123456Z"
all=(
  "$(cache "v0-rust-default features-build-and-test-Darwin-arm64-5711143c-355cd422" "$fresh")"
  "$(cache "v0-rust-voice-build-and-test-Darwin-arm64-5711143c-355cd422" "$fresh")"
  "$(cache "$TMUX" "$fresh")"
  "$(cache "v0-rust-linux-clippy-Linux-x64-5711143c-355cd422" "$fresh")"
)

fail=0
expect() { # description, then the legs wanted as "name:rust:tmux" words
  local what=$1 got want
  shift
  got=$(scripts/ci/cache-warm-plan.sh "$caches" "$CHANGED" "$NOW" "$TMUX" | jq -r '.[] | "\(.name):\(.rust):\(.tmux)"' | tr '\n' ' ')
  want="$*"
  [ -n "$want" ] && want="$want "
  if [ "$got" = "$want" ]; then
    echo "ok   $what"
  else
    echo "FAIL $what: want [$want], got [$got]"
    fail=1
  fi
}

with "${all[@]}"
expect "warm caches need nothing"
with "${all[1]}" "${all[2]}" "${all[3]}"
expect "a missing Rust cache warms its leg" "default features:true:false"
with "${all[0]}" "${all[1]}" "${all[3]}"
expect "a missing tmux bundle warms only tmux, on the default leg" "default features:false:true"
with "$(cache "v0-rust-default features-build-and-test-Darwin-arm64-1-2" "2026-12-13T19:00:00Z")" "${all[1]}" "${all[2]}" "${all[3]}"
expect "a Rust cache older than the last Cargo change is rebuilt" "default features:true:false"
with "$(cache "v0-rust-voice-build-and-test-Darwin-arm64-1-2" "2026-12-06T17:00:00Z")" "${all[0]}" "${all[2]}" "${all[3]}"
expect "a Rust cache over a week old is rebuilt, for a newer toolchain" "voice:true:false"
with
expect "an empty main warms everything" "default features:true:true" "voice:true:false" "linux clippy:true:false"
with "$(cache "v0-rust-voice-extra-build-and-test-x" "$fresh")" "${all[0]}" "${all[2]}" "${all[3]}"
expect "another key that merely starts alike doesn't count" "voice:true:false"
with "${all[0]}" "${all[1]}" "${all[2]}"
expect "a missing Linux clippy cache warms the Linux leg" "linux clippy:true:false"
with "${all[@]:0:3}" "$(cache "v0-rust-linux-clippy-Linux-x64-1-2" "2026-12-13T19:00:00Z")"
expect "a Linux clippy cache older than the last Cargo change is rebuilt" "linux clippy:true:false"
exit $fail
