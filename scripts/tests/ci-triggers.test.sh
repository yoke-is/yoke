#!/bin/bash
# Test .github/workflows/ci.yml's triggers. Main lands only through the merge queue, which tests
# the exact commit it lands, so a push run on main would test the same commit a second time.
set -uo pipefail
cd "$(dirname "$0")/../.."

# The event names under the top-level `on:` key, one per line.
triggers=$(awk '
  /^on:/ { on = 1; next }
  on && /^[^ #]/ { exit }
  on && /^  [a-z_]+:/ { sub(/^  /, ""); sub(/:.*/, ""); print }
' .github/workflows/ci.yml)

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
check push absent
exit $fail
