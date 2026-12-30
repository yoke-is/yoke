#!/bin/bash
# Test scripts/ci/app-bar-fit-gate.sh: ci-gate passes only when the app-bar fit and chat scroll
# checks ran and passed where they should, in build-and-test's leg with the script tests or in the
# app-bar-fit job.
set -uo pipefail
cd "$(dirname "$0")/../.."

leg='build-and-test (default features)'
steps=('App bar fits with the relay down and up'
  "Chat keeps the reader's scroll through a slow redraw"
  'The message being read stays put through long glides while everything arrives')
runs=('python3 scripts/check-ui.py --timeout 300 -- node scripts/check-app-bar-fit.mjs'
  'python3 scripts/check-ui.py --timeout 240 -- node dev/chatFrozenScroll.check.mjs'
  'python3 scripts/check-ui.py --timeout 240 -- node dev/chatLongStill.check.mjs')
jobs_json() { # the conclusion of the checks' steps in the leg (the default one unless a second
  # argument names another), or none to leave them out. A third argument is the one check it is the
  # conclusion of, by its place in `steps`; the others passed. The voice leg lists a step as skipped,
  # as GitHub does for a step whose `if` is false, unless the step is left out.
  local in=${2:-$leg} only=${3:-} i got list='{"name":"Rust build","conclusion":"success"}' voice='{"name":"Rust build","conclusion":"success"}'
  for i in "${!steps[@]}"; do
    got=$1
    [ -z "$only" ] || [ "$only" = "$i" ] || got=success
    [ "$got" != none ] || continue
    list="$list,{\"name\":\"${steps[$i]}\",\"conclusion\":\"$got\"}"
    voice="$voice,{\"name\":\"${steps[$i]}\",\"conclusion\":\"skipped\"}"
  done
  printf '{"jobs":[{"name":"%s","steps":[%s]},{"name":"build-and-test (voice)","steps":[%s]}]}' "$in" "$list" "$voice"
}
scripts_leg='build-and-test (scripts)'
twice() { # the checks passed in both the default and the scripts leg
  jq -cn --argjson a "$(jobs_json success)" --argjson b "$(jobs_json success "$scripts_leg")" '{jobs: ($a.jobs + $b.jobs)}'
}

fail=0
expect() { # want (pass or fail), name, then the script's arguments; jobs JSON on stdin
  # (a here-string, not a pipe, so a failure here isn't lost in a subshell)
  local want=$1 name=$2 got
  shift 2
  if bash scripts/ci/app-bar-fit-gate.sh "$@" > /dev/null 2>&1; then got=pass; else got=fail; fi
  if [ "$got" = "$want" ]; then
    echo "ok   $want: $name"
  else
    echo "FAIL want $want, got $got: $name"
    fail=1
  fi
}

expect pass "the step passed in the macOS build" true true skipped <<<"$(jobs_json success)"
expect fail "the step failed in the macOS build" true true skipped <<<"$(jobs_json failure)"
expect fail "the step was skipped in a macOS build that should run it" true true skipped <<<"$(jobs_json skipped)"
expect fail "the macOS build has no such step" true true skipped <<<"$(jobs_json none)"
expect fail "the step was cancelled" true true skipped <<<"$(jobs_json cancelled)"
expect fail "the jobs can't be read" true true skipped <<<'not json'
expect fail "the default leg isn't in the run" true true skipped <<<'{"jobs":[]}'
expect pass "the step passed in the scripts leg" true true skipped <<<"$(jobs_json success "$scripts_leg")"
expect fail "the step failed in the scripts leg" true true skipped <<<"$(jobs_json failure "$scripts_leg")"
for i in "${!steps[@]}"; do
  for got in failure skipped cancelled none; do
    expect fail "only '${steps[$i]}' ended $got" true true skipped <<<"$(jobs_json "$got" "$scripts_leg" "$i")"
  done
done
expect fail "the step is in two legs" true true skipped <<<"$(twice)"
expect fail "the step ran in a job outside build-and-test" true true skipped <<<"$(jobs_json success "app-bar-fit")"
expect fail "the separate job ran beside the step" true true success <<<"$(jobs_json success)"
expect pass "the separate job passed while the macOS legs were skipped" true false success <<<"$(jobs_json none)"
expect fail "the separate job failed" true false failure <<<"$(jobs_json none)"
expect fail "the separate job was skipped while the macOS legs were too" true false skipped <<<"$(jobs_json none)"
expect pass "nothing wanted the check" false true skipped <<<"$(jobs_json none)"
expect fail "the separate job ran unwanted" false false success <<<"$(jobs_json none)"

# The gate finds each check by its legs' and step's names, so ci.yml must still give them: the legs
# with the script tests (ui) run them whenever they are wanted, the voice leg doesn't, and the
# separate job runs only without them.
wf=.github/workflows/ci.yml
in_job() { # job, then the lines that must follow each other in it, ignoring indentation
  local job=$1
  shift
  WANT=$(printf '%s\n' "$@") awk -v job="$job" '
    BEGIN { n = split(ENVIRON["WANT"], w, "\n") }
    $0 == "  " job ":" { found = 1; next }
    found && /^  [^ ]/ { exit }
    found {
      line = $0; sub(/^ +/, "", line)
      if (line == w[i + 1]) { i++; if (i == n) { ok = 1; exit } } else { i = (line == w[1]) }
    }
    END { exit !ok }
  ' "$wf"
}
if in_job build-and-test 'name: build-and-test (${{ matrix.name }})' &&
    grep -qF '{"name":"default features","ui":true,' "$wf" &&
    grep -qF '{"name":"scripts","ui":true}' "$wf" &&
    grep -qF '{"name":"voice","rust":true,' "$wf" &&
    in_job app-bar-fit "if: needs.changes.outputs.app_bar_fit == 'true' && needs.changes.outputs.macos != 'true'"; then
  echo "ok   $wf has the macOS legs the gate reads, and runs app-bar-fit only without them"
else
  echo "FAIL $wf must keep the names of the macOS legs, and run app-bar-fit only without them"
  fail=1
fi
for i in "${!steps[@]}"; do
  if in_job build-and-test "- name: ${steps[$i]}" "if: matrix.ui && needs.changes.outputs.app_bar_fit == 'true'" "run: ${runs[$i]}" &&
      in_job app-bar-fit "- name: ${steps[$i]}" "run: ${runs[$i]}"; then
    echo "ok   '${steps[$i]}' runs in the macOS leg with the script tests and in app-bar-fit"
  else
    echo "FAIL $wf must run '${steps[$i]}' in the ui leg whenever app_bar_fit is wanted, and in app-bar-fit"
    fail=1
  fi
done
# A check added to the separate job alone would be missing from every group whose macOS legs run.
in_app_bar_fit=$(awk '/^  app-bar-fit:/ { job = 1; next } job && /^  [^ ]/ { exit } job && /^ *(- )?run:/ { sub(/^ *(- )?run: */, ""); print }' "$wf")
setup=('npm ci' 'npx playwright-core install --with-deps chromium')
if [ "$in_app_bar_fit" = "$(printf '%s\n' "${setup[@]}" "${runs[@]}")" ]; then
  echo "ok   app-bar-fit runs no other check"
else
  echo "FAIL app-bar-fit runs a check this test doesn't know: add it to the macOS leg, to app-bar-fit-gate.sh and here"
  fail=1
fi

# ci-gate's own run block from ci.yml, so the test also covers how the workflow wires the script
# in: which jobs it reads and what it passes. gh is a stand-in that prints $JOBS for this run's
# jobs and fails for anything else; JOBS=fail makes the read itself fail.
gate=$(awk '
  /^  ci-gate:/ { job = 1; next }
  job && /^  [^ ]/ { exit }
  job && /^        run: \|/ { body = 1; next }
  body && /^          / { sub(/^          /, ""); print; next }
  body { exit }
' .github/workflows/ci.yml)
if [ -z "$gate" ]; then
  echo "FAIL can't read ci-gate's run block in .github/workflows/ci.yml"
  exit 1
fi
gh() {
  [ "$*" = "api repos/yoke-is/yoke/actions/runs/42/jobs?filter=latest&per_page=100" ] || return 2
  [ "$JOBS" != fail ] || return 1
  printf '%s' "$JOBS"
}
export -f gh
gate_case() { # want (pass or fail), name, the step's conclusion (or none, or fail to fail the read),
  # the separate job's result, WANT_APP_BAR_FIT, WANT_MACOS
  local got macos=skipped
  [ "$6" != true ] || macos=success
  if [ "$3" = fail ]; then JOBS=fail; else JOBS=$(jobs_json "$3"); fi
  if env JOBS="$JOBS" GITHUB_REPOSITORY=yoke-is/yoke GITHUB_RUN_ID=42 CHANGES=success WEB=success \
      RELAY=success RUST_FMT=success RUST_CLIPPY_LINUX=success MACOS="$macos" WANT_MACOS="$6" \
      APP_BAR_FIT="$4" WANT_APP_BAR_FIT="$5" CAPTURE=skipped WANT_CAPTURE=false \
      WEB_PROJECT=skipped WANT_WEB_PROJECT=false bash -e -c "$gate" > /dev/null 2>&1; then
    got=pass
  else
    got=fail
  fi
  if [ "$got" = "$1" ]; then
    echo "ok   ci-gate $1: $2"
  else
    echo "FAIL ci-gate want $1, got $got: $2"
    fail=1
  fi
}
gate_case pass "the check passed inside the macOS build" success skipped true true
gate_case fail "the check failed inside the macOS build" failure skipped true true
gate_case fail "the check was skipped by mistake inside the macOS build" skipped skipped true true
gate_case fail "the macOS build lost the check" none skipped true true
gate_case fail "this run's jobs can't be read" fail skipped true true
gate_case pass "the separate job passed, no macOS build" none success true false
gate_case fail "the separate job failed, no macOS build" none failure true false
gate_case fail "the separate job was skipped by mistake, no macOS build" none skipped true false
gate_case pass "no check wanted" none skipped false true
exit $fail
