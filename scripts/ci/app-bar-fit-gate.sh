#!/bin/bash
# Decide ci-gate's verdict on the app-bar fit check. The check runs as a step of the default macOS
# build when that leg runs (one Mac per queue entry fewer), and as its own app-bar-fit job only
# when the macOS legs are skipped. Reads this run's jobs JSON (the REST jobs list) on stdin.
# Usage: app-bar-fit-gate.sh WANT_APP_BAR_FIT WANT_MACOS APP_BAR_FIT_JOB_RESULT
# Fails closed: unreadable JSON, a missing leg or step, or any conclusion but the one expected.
set -uo pipefail

want=$1 want_macos=$2 job=$3
LEG='build-and-test (default features)'
STEP='App bar fits with the relay down and up'

if [ "$want" != true ]; then
  [ "$job" = skipped ] || { echo "the app-bar fit check should have been skipped"; exit 1; }
  echo "the app-bar fit check was not needed"
  exit 0
fi
if [ "$want_macos" != true ]; then
  [ "$job" = success ] || { echo "the app-bar fit check did not pass"; exit 1; }
  echo "the app-bar fit job passed"
  exit 0
fi
[ "$job" = skipped ] || { echo "the separate app-bar fit job should have been skipped: the macOS build runs the check"; exit 1; }
if ! step=$(jq -r --arg leg "$LEG" --arg step "$STEP" '
    [.jobs[] | select(.name == $leg) | .steps[]? | select(.name == $step) | .conclusion // "none"]
    | if length == 1 then .[0] else "found \(length) times" end'); then
  echo "couldn't read this run's jobs"
  exit 1
fi
case "$step" in
  success) echo "the app-bar fit check passed in $LEG" ;;
  "found 0 times") echo "$LEG has no step '$STEP'"; exit 1 ;;
  *) echo "the app-bar fit check in $LEG did not pass: $step"; exit 1 ;;
esac
