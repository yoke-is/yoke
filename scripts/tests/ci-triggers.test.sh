#!/bin/bash
# Test .github/workflows/ci.yml's triggers. Main lands only through the merge queue, which tests
# the exact commit it lands, so a push run on main would test the same commit a second time.
set -uo pipefail
cd "$(dirname "$0")/../.."

# The event names under the top-level `on:` key, one per line, read at the indent of its first
# child: the plain block form this file uses. It guards against re-adding a push trigger in that
# form, not against unusual YAML; an inline `on:` (a list or a single event) fails every check
# rather than pass unread, but quoted keys are not read.
triggers=$(awk '
  /^on:/ { on = 1; if ($0 !~ /^on:[ \t]*(#.*)?$/) { print "?unparsed"; exit } next }
  on && /^[^ #]/ { exit }
  on && /^ +[a-z_]+:/ {
    match($0, /^ +/)
    if (!indent) indent = RLENGTH
    if (RLENGTH == indent) { sub(/^ +/, ""); sub(/:.*/, ""); print }
  }
' .github/workflows/ci.yml)
if [ -z "$triggers" ] || grep -qx '?unparsed' <<<"$triggers"; then
  echo "FAIL can't read the triggers under on: in .github/workflows/ci.yml"
  exit 1
fi

fail=0
check() { # name, then want: present or absent
  if grep -qx "$1" <<<"$triggers"; then got=present; else got=absent; fi
  if [ "$got" = "$2" ]; then
    echo "ok   $1 $2"
  else
    echo "FAIL $1 is $got, want $2"
    fail=1
  fi
}

check pull_request present
check merge_group present
check workflow_dispatch present
check schedule present
check push absent
# Execute the classifier block as Actions does; no GitHub token or changed-file API is needed.
classify=$(awk '
  /      - id: classify/ { step = 1; next }
  step && /^        run: \|/ { body = 1; next }
  body && /^          / { sub(/^          /, ""); print; next }
  body { exit }
' .github/workflows/ci.yml)
if [ -z "$classify" ]; then
  echo "FAIL can't read the classify run block in .github/workflows/ci.yml"
  exit 1
fi
# The gh stub exercises the old changed-file classifier if it is reintroduced.
# A Rust PR used to request the same macOS matrix twice (here and in its merge group).
gh() { printf '%s\n' src-tauri/src/lib.rs; }
export -f gh
output=$(mktemp)
trap 'rm -f "$output"' EXIT
for event in pull_request merge_group workflow_dispatch schedule; do
  : > "$output"
  if [ "$event" = pull_request ]; then want=false; else want=true; fi
  if GITHUB_REPOSITORY=yoke-is/yoke PR=1 GITHUB_EVENT_NAME="$event" GITHUB_OUTPUT="$output" bash -eu -c "$classify" &&
      grep -qx "macos=$want" "$output"; then
    echo "ok   $event macos=$want"
  else
    echo "FAIL $event must set macos=$want"
    fail=1
  fi
done

# ci.yml names each release-script test, so one added to scripts/tests/ without a line there would
# never run. Every test file must have its own `bash <file>` line (present, not proven to run).
# Read once, not piped into grep -q: under pipefail, grep exiting at its match can fail the writer.
ci_lines=$(sed 's/^[[:space:]]*//; s/[[:space:]]*$//' .github/workflows/ci.yml)
for t in scripts/tests/*.test.sh; do
  if grep -qxF "bash $t" <<<"$ci_lines"; then
    echo "ok   $t runs in CI"
  else
    echo "FAIL $t is not run by .github/workflows/ci.yml"
    fail=1
  fi
done
exit $fail
