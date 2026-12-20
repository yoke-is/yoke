#!/bin/bash
# Run a noninteractive test in the root of a patched checkout of the current commit.
# Include any setup the test needs. Terminal stdin is replaced with /dev/null.
set -euo pipefail

if [ "$#" -lt 3 ] || [ "$2" != -- ]; then
  printf 'usage: %s PATCH -- COMMAND [ARGS...]\n' "$0" >&2
  exit 2
fi
patch=$1
shift 2
if [ ! -f "$patch" ]; then
  printf 'Cannot read patch file %s\n' "$patch" >&2
  exit 2
fi

repo=$(git rev-parse --show-toplevel)
revision=$(git rev-parse --verify HEAD)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/yoke-mutation.XXXXXX")
scratch=$(cd "$scratch" && pwd -P)
checkout="$scratch/checkout"
test_pid=

stop_test_group() {
  if [ -z "$test_pid" ] || ! kill -s "$1" -- "-$test_pid" 2>/dev/null; then
    return 0
  fi
  for attempt in 1 2 3 4 5; do
    sleep 0.2
    kill -0 -- "-$test_pid" 2>/dev/null || return 0
  done
  kill -s KILL -- "-$test_pid" 2>/dev/null || true
}

cleanup() {
  local status=$?
  trap '' HUP INT TERM
  stop_test_group TERM
  if [ -f "$checkout/.git" ] && ! git -C "$repo" worktree remove --force "$checkout"; then
    printf 'Temporary worktree still at %s\n' "$checkout" >&2
    [ "$status" -ne 0 ] || status=1
  elif ! rm -rf "${scratch:?}"; then
    [ "$status" -ne 0 ] || status=1
  fi
  exit "$status"
}

interrupt() {
  local signal=$1 status=$2
  trap '' HUP INT TERM
  stop_test_group "$signal"
  if [ -n "$test_pid" ]; then
    wait "$test_pid" 2>/dev/null || true
    test_pid=
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'interrupt HUP 129' HUP
trap 'interrupt INT 130' INT
trap 'interrupt TERM 143' TERM

git -C "$repo" worktree add --quiet --detach "$checkout" "$revision"
git -C "$checkout" apply - < "$patch" || { printf 'Patch does not apply to HEAD\n' >&2; exit 2; }
cd "$checkout"
# Job control gives the test and its children a group that can be signalled together.
set -m
if [ -t 0 ]; then
  exec </dev/null
fi
"$@" <&0 &
test_pid=$!
wait "$test_pid"
