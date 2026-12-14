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
# git is a stub: `git diff` prints $CHANGED as the changed paths, and a fetch is logged.
git() {
  case "$1" in
    fetch) echo "fetch $*" >> "$fetched" ;;
    diff) printf '%s\n' $CHANGED ;;
    *) echo "unexpected git $*" >&2; return 2 ;;
  esac
}
export -f git
output=$(mktemp)
fetched=$(mktemp)
export fetched
trap 'rm -f "$output" "$fetched"' EXIT
classify_case() { # event, changed paths, want
  : > "$output"
  : > "$fetched"
  if GROUP_BASE=base123 CHANGED="$2" GITHUB_EVENT_NAME="$1" GITHUB_OUTPUT="$output" \
      bash -eu -c "$classify" > /dev/null && grep -qx "macos=$3" "$output"; then
    echo "ok   $1 [$2] macos=$3"
  else
    echo "FAIL $1 [$2] must set macos=$3"
    fail=1
  fi
}
# A PR or merge group runs the macOS legs only when it changes something they check.
classify_case pull_request src-tauri/src/lib.rs true
classify_case pull_request "src/main.ts docs/ci.md" false
classify_case merge_group "src/main.ts src-tauri/Cargo.lock" true
classify_case merge_group "src/main.ts AGENTS.md" false
# A merge group is compared with the main commit it was built on, which a shallow clone lacks.
classify_case merge_group src/main.ts false
if grep -q 'base123' "$fetched"; then
  echo "ok   merge_group fetches its base commit"
else
  echo "FAIL merge_group must fetch merge_group.base_sha before diffing"
  fail=1
fi
# Main runs seed caches, so they always run the macOS legs.
classify_case workflow_dispatch src/main.ts true
classify_case schedule "" true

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
