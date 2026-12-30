#!/bin/bash
# Test which merge queue entries scripts/ci/own-mac-leg.sh sends to our own Mac, and how ci.yml uses
# its answer.
set -uo pipefail
cd "$(dirname "$0")/../.."
fail=0
base=$(printf 'a1%.0s' {1..20})
ref=refs/heads/gh-readonly-queue/main/pr-12-$base
gh() { # MAIN, FROM and FILES are what GitHub answers; "fail" makes that call fail.
  local v
  case "$*" in
    "api repos/yoke-is/yoke/git/ref/heads/main --jq .object.sha") v=$MAIN ;;
    "api repos/yoke-is/yoke/pulls/12 --jq "*) v=$FROM ;;
    "api --paginate repos/yoke-is/yoke/pulls/12/files?per_page=100 --jq "*) v=$FILES ;;
    *) echo "unexpected gh $*" >&2; return 2 ;;
  esac
  [ "$v" != fail ] || return 1
  echo "$v"
}
export -f gh
leg() { # what is tested, wanted output, then variables to change
  local name=$1 want=$2 got
  shift 2
  got=$(env GITHUB_EVENT_NAME=merge_group GITHUB_REPOSITORY=yoke-is/yoke SWITCH=on BASE="$base" HEAD_REF="$ref" \
    MAIN="$base" FROM=yoke-is/yoke FILES=src-tauri/src/chat.rs "$@" bash scripts/ci/own-mac-leg.sh 2>/dev/null)
  if [ "$got" = "$want" ]; then echo "ok   $name"; else echo "FAIL $name: got '$got', want '$want'"; fail=1; fi
}
leg "the first entry goes to our Mac" voice
leg "a pull request doesn't" "" GITHUB_EVENT_NAME=pull_request
leg "a manual run doesn't" "" GITHUB_EVENT_NAME=workflow_dispatch
leg "nothing does while the switch is unset" "" SWITCH=
leg "nor when it is off" "" SWITCH=off
leg "a later entry doesn't" "" MAIN=ffff
leg "a fork's doesn't" "" FROM=someone/yoke
leg "a deleted fork's doesn't" "" "FROM=a deleted fork"
leg "nor when main can't be read" "" MAIN=fail
leg "nor when the pull request can't be read" "" FROM=fail
for f in src-tauri/src/speech/mac.rs src-tauri/src/speech.rs src-tauri/tests/speech_render.rs scripts/ci/voice-tests.sh src-tauri/Cargo.toml src-tauri/Cargo.lock .github/actions/rust/action.yml; do
  leg "nor one that changes $f" "" "FILES=src/a.ts"$'\n'"$f"
done
leg "nor when its files can't be read" "" FILES=fail
leg "nor when they are empty" "" FILES=
leg "nor when there may be more of them" "" "FILES=$(seq 3000)"
leg "nor with an unreadable ref" "" HEAD_REF=refs/heads/x
leg "nor when the ref names another base" "" BASE=ffff MAIN=ffff

ci=.github/workflows/ci.yml
runs=$(grep -n 'self-hosted' .github/workflows/*.yml)
want="github.event_name == 'merge_group' && needs.changes.outputs.own_mac_leg == matrix.name && fromJSON('[\"self-hosted\",\"yoke-bravo\"]') || 'macos-latest'"
if [ "$(wc -l <<<"$runs" | tr -d ' ')" = 1 ] && [[ "$runs" == "$ci:"* && "$runs" == *"runs-on: \${{ $want }}" ]]; then
  echo "ok   one job can use our Mac, only from the merge queue"
else
  echo "FAIL self-hosted is used as: $runs"; fail=1
fi
# The leg sent there has no script tests, so it never mounts a disk image.
if grep -qF '{"name":"voice","rust":true,' "$ci"; then echo "ok   the voice leg runs Rust only"; else echo "FAIL the voice leg changed"; fail=1; fi

# A test skipped on our Mac still runs in the other Rust leg, on GitHub's, but for speech_render (above). The list names real tests only.
while read -r t; do
  if ! grep -rqF "fn ${t##*::}(" src-tauri/src && ! [ -f "src-tauri/tests/$t.rs" ]; then echo "FAIL no such test: $t"; fail=1; fi
done < scripts/ci/own-mac-skip.txt
if grep -qF '{"name":"default features","ui":true,"rust":true,' "$ci" && ! grep -q 'own-mac-skip.txt' "$ci"; then
  echo "ok   the leg that stays on GitHub runs what ours skips"
else
  echo "FAIL the default features leg changed, or skips tests"; fail=1
fi
exit $fail
