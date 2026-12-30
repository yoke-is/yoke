#!/bin/bash
# Decide ci-gate's verdict on the app-bar fit and chat scroll checks. They run as steps of
# build-and-test's leg with the script tests ("default features", or "scripts" when no Rust leg runs)
# when the macOS legs run (one Mac per queue entry fewer), and as the app-bar-fit job only when those
# are skipped. Reads this run's jobs JSON (the REST jobs list) on stdin.
# Usage: app-bar-fit-gate.sh WANT_APP_BAR_FIT WANT_MACOS APP_BAR_FIT_JOB_RESULT
# Fails closed: unreadable JSON, a missing leg or step, or any conclusion but the one expected.
set -uo pipefail

want=$1 want_macos=$2 job=$3
LEGS='build-and-test ('
STEPS=('App bar fits with the relay down and up'
  "Chat keeps the reader's scroll through a slow redraw"
  'The message being read stays put through long glides while everything arrives')

if [ "$want" != true ]; then
  [ "$job" = skipped ] || { echo "the app-bar-fit job should have been skipped"; exit 1; }
  echo "the app-bar fit and chat scroll checks were not needed"
  exit 0
fi
if [ "$want_macos" != true ]; then
  [ "$job" = success ] || { echo "the app-bar-fit job did not pass"; exit 1; }
  echo "the app-bar-fit job passed"
  exit 0
fi
[ "$job" = skipped ] || { echo "the separate app-bar-fit job should have been skipped: the macOS build runs its checks"; exit 1; }
jobs=$(cat)
for name in "${STEPS[@]}"; do
  # GitHub also lists the step, as skipped, in a leg whose `if` leaves it out (voice), so only the
  # legs that ran it count; skipped in every leg is a failure.
  if ! step=$(printf '%s' "$jobs" | jq -r --arg legs "$LEGS" --arg step "$name" '
      [.jobs[] | select(.name | startswith($legs)) | .steps[]? | select(.name == $step) | .conclusion // "none"]
      | . as $all | map(select(. != "skipped"))
      | if length == 1 then .[0]
        elif length == 0 and ($all | length) > 0 then "skipped"
        else "found \(length) times" end'); then
    echo "couldn't read this run's jobs"
    exit 1
  fi
  case "$step" in
    success) echo "'$name' passed in build-and-test" ;;
    "found 0 times") echo "no build-and-test leg has the step '$name'"; exit 1 ;;
    *) echo "'$name' in build-and-test did not pass: $step"; exit 1 ;;
  esac
done
