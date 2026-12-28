#!/bin/bash
# Test which merge queue entries scripts/ci/own-mac-leg.sh sends to our own Mac, how ci.yml uses its
# answer, and that scripts/ci/own-mac-job-completed.sh empties only the runner's own checkout.
set -uo pipefail
cd "$(dirname "$0")/../.."
fail=0
base=$(printf 'a1%.0s' {1..20})
ref=refs/heads/gh-readonly-queue/main/pr-12-$base
gh() { # MAIN and FROM are what GitHub answers; "fail" makes that call fail.
  local v
  case "$*" in
    "api repos/yoke-is/yoke/git/ref/heads/main --jq .object.sha") v=$MAIN ;;
    "api repos/yoke-is/yoke/pulls/12 --jq "*) v=$FROM ;;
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
    MAIN="$base" FROM=yoke-is/yoke "$@" bash scripts/ci/own-mac-leg.sh 2>/dev/null)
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

home=$(mktemp -d); trap 'rm -rf "$home"' EXIT
mkdir -p "$home/actions-runner/_work/yoke/yoke/.git" "$home/other/a/b"
touch "$home/actions-runner/_work/yoke/yoke/file" "$home/actions-runner/_work/keep" "$home/other/a/b/file"
ln -s "$home/other/a/b" "$home/actions-runner/_work/yoke/link"
clean() { HOME=$home GITHUB_WORKSPACE=$1 bash -e scripts/ci/own-mac-job-completed.sh >/dev/null 2>&1; }
if clean "$home/actions-runner/_work/yoke/yoke" && [ -z "$(ls -A "$home/actions-runner/_work/yoke/yoke")" ] && [ -e "$home/actions-runner/_work/keep" ]; then
  echo "ok   a finished job's checkout is emptied"
else echo "FAIL the checkout wasn't emptied"; fail=1; fi
for path in "$home/other/a/b" "$home/actions-runner/_work/yoke/link" "$home/actions-runner/_work" "$home/missing"; do
  if ! clean "$path" && [ -e "$home/other/a/b/file" ] && [ -e "$home/actions-runner/_work/keep" ]; then echo "ok   ${path#"$home"/} is left alone"
  else echo "FAIL ${path#"$home"/} was accepted"; fail=1; fi
done
# With no _work folder nothing is emptied. `find` is a stub here, and the system protects /usr/bin.
find() { echo "find $*"; }
export -f find
if out=$(HOME=$home/other GITHUB_WORKSPACE=/usr/bin bash -e scripts/ci/own-mac-job-completed.sh 2>/dev/null) || [ -n "$out" ]; then
  echo "FAIL without a _work folder it ran: $out"; fail=1
else echo "ok   without a _work folder nothing is emptied"; fi
exit $fail
