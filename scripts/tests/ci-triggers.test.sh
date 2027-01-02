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
# Execute the classifier block as Actions does, with git and gh stubbed below.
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
# git is a stub: `git diff` prints $CHANGED as the changed paths when it is asked for the names of
# the changes between the fetched base commit and HEAD, and fails otherwise.
git() {
  case "$1" in
    fetch) echo "$*" >> "$fetched" ;;
    diff)
      [ "$*" = "diff --name-only --no-renames base123 HEAD" ] ||
        { [ "$GITHUB_EVENT_NAME" = pull_request ] && [ "$*" = "diff --name-only --no-renames prbase...prhead" ]; } || { echo "unexpected git $*" >&2; return 2; }
      [ "$CHANGED" != fail ] || { echo "fatal: no merge base" >&2; return 128; }
      [ -n "$CHANGED" ] && tr ' ' '\n' <<<"$CHANGED"
      return 0
      ;;
    *) echo "unexpected git $*" >&2; return 2 ;;
  esac
}
export -f git
export PR_BASE=prbase PR_HEAD=prhead
# gh is a stub for the merge-queue check a scheduled run makes. $RUNS lists unfinished merge-group
# runs as id:count, the count being that run's unfinished macOS jobs; "fail" makes the run listing
# fail, and a count of "fail" or "bad" makes that run's jobs call fail or print a non-number.
gh() {
  local runs="api repos/yoke-is/yoke/actions/workflows/ci.yml/runs?event=merge_group&per_page=50"
  case "$*" in
    "$runs --jq "*)
      [ "$RUNS" = fail ] && { echo "gh: HTTP 502" >&2; return 1; }
      for r in $RUNS; do echo "${r%%:*}"; done
      ;;
    "api repos/yoke-is/yoke/actions/runs/"*"/jobs?per_page=100 --jq "*)
      local id=${2#repos/yoke-is/yoke/actions/runs/}
      id=${id%%/*}
      for r in $RUNS; do
        [ "${r%%:*}" = "$id" ] || continue
        case "${r#*:}" in
          fail) echo "gh: HTTP 502" >&2; return 1 ;;
          bad) echo null ;;
          *) echo "${r#*:}" ;;
        esac
        return 0
      done
      echo "unexpected run $id" >&2; return 2
      ;;
    *) echo "unexpected gh $*" >&2; return 2 ;;
  esac
}
export -f gh
output=$(mktemp)
fetched=$(mktemp)
export fetched
trap 'rm -f "$output" "$fetched"' EXIT
# Only a merge group diffs against its base, so only it fetches the base commit first.
classify_case() { # event, changed paths, want macOS build, want app-bar fit[, merge-group runs]
  : > "$output"
  : > "$fetched"
  want_fetch=""
  [ "$1" = merge_group ] && want_fetch='fetch --no-tags --depth=1 origin base123'
  if BASE=base123 CHANGED="$2" RUNS="${5:-}" GITHUB_REPOSITORY=yoke-is/yoke GITHUB_EVENT_NAME="$1" GITHUB_OUTPUT="$output" \
      bash -eu -c "$classify" > /dev/null 2>&1 && grep -qx "macos=$3" "$output" && grep -qx "app_bar_fit=$4" "$output" &&
      [ "$(cat "$fetched")" = "$want_fetch" ]; then
    echo "ok   $1 [$2] macos=$3 app_bar_fit=$4 fetched=[${want_fetch:-nothing}]"
  else
    echo "FAIL $1 [$2] must set macos=$3 app_bar_fit=$4 and fetch [${want_fetch:-nothing}], fetched [$(cat "$fetched")]"
    fail=1
  fi
}
# GitHub runs only 5 macOS jobs at once, so a PR never runs them: the merge queue does, before
# anything lands. ci-gate accepts the skipped legs because they are not wanted.
for changed in src-tauri/src/lib.rs "src/main.ts src-tauri/Cargo.lock" src/styles.css package-lock.json \
  scripts/check-app-bar-fit.mjs .github/workflows/ci.yml docs/ci.md; do
  classify_case pull_request "$changed" false false
done
# A merge group runs the macOS legs only when it changes something they check, compared with the
# base commit, which the shallow clone has to fetch first.
classify_case merge_group src-tauri/src/lib.rs true false
classify_case merge_group "src/main.ts src-tauri/Cargo.lock" true true
classify_case merge_group "src/main.ts docs/ci.md" false true
classify_case merge_group src/styles.css false true
classify_case merge_group src/components/toolbar.ts false true
classify_case merge_group package-lock.json true true
classify_case merge_group scripts/check-app-bar-fit.mjs true true
classify_case merge_group docs/ci.md false false
classify_case merge_group AGENTS.md false false
classify_case merge_group "AGENTS.md src-tauri/src/lib.rs" true false
classify_case merge_group relay/src/worker.ts false false
# The legs build-and-test runs then: both Rust feature sets and the script tests, or
# the script tests alone when only scripts, other workflows or package files changed.
rust_legs='[{"name":"default features","rust":true,"rest":true,"features":"--features dev-tools,update-e2e"},{"name":"voice","rust":true,"features":"--features voice,dev-tools"},{"name":"scripts","ui":true}]'
script_legs='[{"name":"scripts","ui":true}]'
legs_case() { # event, changed paths, want macos, want macos_legs
  : > "$output"
  if BASE=base123 CHANGED="$2" RUNS= GITHUB_REPOSITORY=yoke-is/yoke GITHUB_EVENT_NAME="$1" GITHUB_OUTPUT="$output" \
      bash -eu -c "$classify" > /dev/null && grep -qx "macos=$3" "$output" && grep -qxF "macos_legs=$4" "$output"; then
    echo "ok   $1 [$2] macos_legs=$4"
  else
    echo "FAIL $1 [$2] must set macos=$3 macos_legs=$4, set [$(grep macos "$output")]"
    fail=1
  fi
}
legs_case merge_group src-tauri/src/lib.rs true "$rust_legs"
legs_case merge_group "scripts/notary.sh src-tauri/src/lib.rs" true "$rust_legs"
legs_case merge_group .github/workflows/ci.yml true "$rust_legs"
legs_case merge_group scripts/build-tmux.sh true "$rust_legs"
legs_case merge_group scripts/notary.sh true "$script_legs"
legs_case merge_group ".github/workflows/cache-warm.yml scripts/ci/cache-warm-plan.sh docs/ci.md" true "$script_legs"
legs_case merge_group package-lock.json true "$script_legs"
legs_case merge_group docs/ci.md false '[]'
legs_case workflow_dispatch "" true "$rust_legs"
legs_case schedule "" true "$rust_legs"
# The classify step's legs reach the job's matrix.
for line in '      macos_legs: ${{ steps.classify.outputs.macos_legs }}' '        include: ${{ fromJSON(needs.changes.outputs.macos_legs) }}'; do
  if grep -qxF "$line" .github/workflows/ci.yml; then echo "ok   ci.yml has: $line"; else echo "FAIL ci.yml must have: $line"; fail=1; fi
done
# In the script-test leg every step that is Rust's alone is skipped, and no script test is. The voice
# clean-up step reads matrix.features, which that leg doesn't have.
steps=$(awk '
  /^  build-and-test:/ { job = 1; next }
  job && /^  [^ ]/ { exit }
  job && /^      - / { name = $0; sub(/^      - (name: |uses: )?/, "", name); cond[name] = ""; order[++n] = name }
  job && /^        if: / && name { c = $0; sub(/^        if: /, "", c); cond[name] = c }
  END { for (i = 1; i <= n; i++) print order[i] "|" cond[order[i]] }
' .github/workflows/ci.yml)
step_case() { # step, want condition
  if grep -qxF "$1|$2" <<<"$steps"; then
    echo "ok   build-and-test step '$1' runs if: ${2:-always}"
  else
    echo "FAIL build-and-test step '$1' must have if: ${2:-nothing}, has [$(grep -F "$1|" <<<"$steps")]"
    fail=1
  fi
}
for step in "Rust build" "Install bd" "List this build's Rust tests" actions/upload-artifact@v4 Clippy; do
  step_case "$step" matrix.rust
done
step_case Swatinem/rust-cache@v2 "matrix.rust && runner.environment == 'github-hosted'"
# Between them these two run in every leg with Rust.
step_case "Rust tests" matrix.rest
step_case "Rust tests of the voice leg" "matrix.rust && !matrix.rest"
for step in "Release script tests" "Script tests under bash 3.2"; do step_case "$step" matrix.ui; done
# The tests that mount real disk images run in one step of one leg, and nothing else switches them on.
step_case "Private image on the real hdiutil" matrix.rest
switches=$(grep -rn 'YOKE_REAL_HDIUTIL' .github | grep -v '^[^:]*:[0-9]*:[[:space:]]*#')
if [ "$(grep -c . <<<"$switches")" = 1 ] && grep -q "^.github/workflows/ci.yml:.*YOKE_REAL_HDIUTIL: '1'" <<<"$switches"; then
  echo "ok   one step switches the real hdiutil tests on"
else
  echo "FAIL only ci.yml's hdiutil step may set YOKE_REAL_HDIUTIL, found [$switches]"
  fail=1
fi
# A PR skips the macOS legs, so a Linux job checks Rust formatting on every run, and ci-gate
# requires it: a fmt slip shows on the PR instead of dropping it from the merge queue.
fmt_job=$(awk '
  /^  rust-fmt:/ { job = 1; print; next }
  job && /^  [^ ]/ { exit }
  job { print }
' .github/workflows/ci.yml)
gate=$(awk '/^  ci-gate:/ { g = 1 } g' .github/workflows/ci.yml)
if grep -q 'runs-on: ubuntu-latest' <<<"$fmt_job" && grep -q 'run: cargo fmt --check' <<<"$fmt_job" &&
    ! grep -q '^    if:' <<<"$fmt_job"; then
  echo "ok   rust-fmt runs cargo fmt --check on Linux, on every run"
else
  echo "FAIL ci.yml needs a rust-fmt job on ubuntu-latest that always runs cargo fmt --check"
  fail=1
fi
if grep -qE '^    needs: \[(.*[[:space:],])?rust-fmt[],]' <<<"$gate" &&
    grep -qF 'RUST_FMT: ${{ needs.rust-fmt.result }}' <<<"$gate" && grep -qF '[ "$RUST_FMT" = success ]' <<<"$gate"; then
  echo "ok   ci-gate requires rust-fmt"
else
  echo "FAIL ci-gate must need rust-fmt and require its result to be success"
  fail=1
fi
# Main runs seed caches, so they always run the macOS legs.
classify_case workflow_dispatch src/main.ts true true
classify_case schedule "" true true
# GitHub starts scheduled runs hours late, often while the queue is busy; a scheduled run then
# leaves the Macs to queued or running macOS jobs of merge groups. A group with none (UI or docs
# only, or done with its Macs) doesn't count. If the runs can't be read, it runs them as before.
classify_case schedule "" false false "11:0 12:1"
classify_case schedule "" true true "11:0 12:0"
classify_case schedule "" true true fail
classify_case schedule "" true true "11:2 12:fail"
classify_case schedule "" true true "11:bad"
classify_case workflow_dispatch src/main.ts true true "11:2"

# The screenshot captures (standard and release scenes) run on Linux in a merge group that touches
# what they render or read, so a UI change that strands one can't land; a PR runs them in the
# App screenshots workflow instead.
capture_case() { # event, changed paths, want capture
  : > "$output"
  if BASE=base123 CHANGED="$2" RUNS= GITHUB_REPOSITORY=yoke-is/yoke GITHUB_EVENT_NAME="$1" GITHUB_OUTPUT="$output" \
      bash -eu -c "$classify" > /dev/null && grep -qx "capture=$3" "$output"; then
    echo "ok   $1 [$2] capture=$3"
  else
    echo "FAIL $1 [$2] must set capture=$3, set [$(grep capture= "$output")]"
    fail=1
  fi
}
capture_case pull_request src/main.ts false
for changed in src/main.ts dev/mock.ts scripts/screenshots/capture.mjs scripts/screenshots/release-scenes.mjs \
  scripts/check-ui.py src-tauri/tauri.conf.json package-lock.json .github/workflows/ci.yml; do
  capture_case merge_group "$changed" true
done
for changed in docs/ci.md src-tauri/src/lib.rs relay/src/worker.ts; do
  capture_case merge_group "$changed" false
done
capture_case workflow_dispatch "" true
capture_case schedule "" true

# Comments are left out: YAML takes one at any indent, so it doesn't end the job.
web_job=$(awk '
  /^ *#/ { next }
  /^  web-project:/ { job = 1; print; next }
  job && /^  [^ ]/ { exit }
  job { print }
' .github/workflows/ci.yml)
app_checks=$(awk '
  /^      - / { step = 0 }
  /^      - name: Web app checks$/ { step = 1; next }
  step && $0 == "        if: matrix.part == \047app\047" { next }
  step && /^        (if|continue-on-error):/ { print "exit 3" }
  step && /^          / { sub(/^          /, ""); print }
' <<<"$web_job")
# Run the step with one check failing (or none): every check still runs, and the step fails with it.
app_checks_case() { # the check that fails, or none; then the status the step should have
  : > "$output"
  (
    record() { grep -oE 'web[A-Za-z]+\.check' <<<"$*" >> "$output"; ! grep -q "$BROKEN" <<<"$*"; }
    node() { record "$@"; }
    python3() { record "$@"; }
    export -f record node python3
    export output BROKEN="$1" RUNNER_TEMP=/nowhere
    bash -e -c "$app_checks"
  ) > /dev/null
  local got=$? ran
  ran=$(sort "$output" | paste -sd' ' -)
  if [ "$got" = "$2" ] && [ "$ran" = "webArrival.check webInvite.check webMacBanner.check webPhoneTaps.check webShell.check webStart.check" ]; then
    echo "ok   web app checks with $1 broken: all six run, exit $2"
  else
    echo "FAIL web app checks with $1 broken must run all six and exit $2, ran [$ran] and exited $got"
    fail=1
  fi
}
app_checks_case none 0
for name in webMacBanner webStart webPhoneTaps webArrival webShell webInvite; do app_checks_case "$name" 1; done
# One job for both parts came near its time limit in the queue, so each part has a leg. The slowest
# check needs the relay and stays in the merge queue, which keeps a PR's run short.
web_leg() { # what it does, then a line the job must have, then the line right after it, if that matters
  if grep -xF -A1 -- "$2" <<<"$web_job" | grep -qxF -- "${3-$2}"; then
    echo "ok   web-project $1"
  else
    echo "FAIL web-project $1: ci.yml must have [$2]${3:+ and then [$3]}"
    fail=1
  fi
}
# The whole strategy, word for word: a leg lost to an `exclude:` is one ci-gate never hears of.
# Comments are skipped first, as one indented like the job's keys would look like the block's end.
strategy=$(awk '/^ *(#|$)/ { next } /^    strategy:/ { on = 1; next } on && /^    [^ ]/ { exit } on' <<<"$web_job")
if [ "$strategy" = "      fail-fast: false
      matrix:
        part: \${{ fromJSON(github.event_name == 'pull_request' && '[\"app\"]' || '[\"app\", \"project\"]') }}" ]; then
  echo "ok   web-project runs the app leg everywhere and the project leg outside PRs, each to its end"
else
  echo "FAIL web-project must run the app leg everywhere and the project leg outside PRs, each to its end, has [$strategy]"
  fail=1
fi
web_leg "runs the web app checks in the app leg" "      - name: Web app checks" "        if: matrix.part == 'app'"
web_leg "runs the web project check in the project leg" "      - name: Web project check" "        if: matrix.part == 'project'"
web_leg "names each leg's artifact for the leg, as two of one name fail the upload" \
  "          name: queue-web-project-\${{ matrix.part }}-\${{ github.sha }}"
# Any other condition could leave a step out of both legs, and the job would pass without it. YAML
# reads a quoted key as the same key, takes any space after a step's dash, and allows a step in braces.
if [ "$(grep -cE "(^ +(-[[:space:]]+)?|[{,][[:space:]]*)['\"]?(if|continue-on-error)['\"]?[[:space:]]*:" <<<"$web_job")" = 4 ] && grep -qxF '        if: failure()' <<<"$web_job"; then
  echo "ok   web-project has no other condition"
else
  echo "FAIL web-project may have only its own if, one for each part and failure() on the upload"
  fail=1
fi
# Run the project leg's step with its check passing and failing: the step must end as the check does.
project_check=$(awk '
  /^      - / { step = 0 }
  /^      - name: Web project check$/ { step = 1; next }
  step && /^        run: [^|>]/ { sub(/^        run: /, ""); print; next }
  step && /^          / { sub(/^          /, ""); print }
' <<<"$web_job")
for want in 0 1; do
  : > "$output"
  (
    node() { grep -oE 'webProject\.check' <<<"$*" >> "$output"; return "$want"; }
    export -f node
    export output want RUNNER_TEMP=/nowhere
    bash -e -c "$project_check"
  ) > /dev/null
  got=$?
  if [ "$got" = "$want" ] && [ "$(cat "$output")" = webProject.check ]; then
    echo "ok   web project check exiting $want: its step exits $want"
  else
    echo "FAIL the web project step must run its check once and exit as it does ($want), ran [$(cat "$output")] and exited $got"
    fail=1
  fi
done

# The web project check (the web app against the relay under wrangler dev) runs in a merge group
# that touches the web app, the relay or the check, and ci-gate requires it then.
web_project_case() { # event, changed paths, want web_project
  : > "$output"
  if BASE=base123 CHANGED="$2" RUNS= GITHUB_REPOSITORY=yoke-is/yoke GITHUB_EVENT_NAME="$1" GITHUB_OUTPUT="$output" \
      bash -eu -c "$classify" > /dev/null && grep -qx "web_project=$3" "$output"; then
    echo "ok   $1 [$2] web_project=$3"
  else
    echo "FAIL $1 [$2] must set web_project=$3, set [$(grep web_project= "$output")]"
    fail=1
  fi
}
# A PR runs the job only for the web app's own files, so a break in them shows before queueing. The
# app's shared code (src/) changes in about a third of PRs, so it waits for the queue.
for changed in src/web/main.ts src/web/shell.css src/guest.ts web/worker.mjs web.html vite.web.config.ts \
  dev/webArrival.check.mjs dev/webInvite.check.mjs dev/webMacBanner.check.mjs dev/webPhoneTaps.check.mjs dev/webProject.check.mjs \
  dev/webShell.check.mjs dev/webStart.check.mjs dev/webBuild.mjs dev/screenshotFolder.mjs "docs/ci.md src/guest.ts"; do
  web_project_case pull_request "$changed" true
  web_project_case merge_group "$changed" true
done
for changed in src/logic.ts src/guestLogic.ts relay/src/projectLog.ts dev/webGuest.check.mjs dev/mock.ts docs/ci.md package-lock.json; do
  web_project_case pull_request "$changed" false
done
if grep -qF 'PR_BASE: ${{ github.event.pull_request.base.sha }}' .github/workflows/ci.yml &&
    grep -qF 'PR_HEAD: ${{ github.event.pull_request.head.sha }}' .github/workflows/ci.yml; then
  echo "ok   the change check knows the PR's two commits"
else
  echo "FAIL the change check must be given PR_BASE and PR_HEAD"
  fail=1
fi
# A PR whose files can't be read runs it.
web_project_case pull_request fail true
for changed in relay/src/projectLog.ts relay/package-lock.json src/web/main.ts src/logic.ts web/worker.mjs \
  dev/webProject.check.mjs vite.web.config.ts vite.config.ts web.html tsconfig.json public/fonts/a.woff2 \
  scripts/web-bundle-origin.ts scripts/check-web-build.mjs scripts/screenshots/install-chromium.sh \
  package-lock.json .github/workflows/ci.yml; do
  web_project_case merge_group "$changed" true
done
# webPhoneTaps also reads the mock page, through check-ui: anything in dev/ but the other checks, and
# what the page and the web build take from outside src/ and dev/.
for changed in dev/mock.ts dev/mock.html dev/visualWorkEntry.ts dev/memoryFixture.ts dev/voice-events.json \
  test-fixtures/audit-gate.json src-tauri/agent-names.txt scripts/check-ui.py scripts/slot.sh scripts/vitest-slot.mjs .nvmrc \
  "dev/arci.check.mjs dev/mock.ts"; do
  web_project_case merge_group "$changed" true
done
for changed in docs/ci.md src-tauri/src/lib.rs dev/arci.check.mjs scripts/screenshots/capture.mjs; do
  web_project_case merge_group "$changed" false
done
web_project_case workflow_dispatch "" true
web_project_case schedule "" true
if grep -qE '^    needs: \[(.*[[:space:],])?web-project[],]' <<<"$gate" &&
    grep -qF 'WEB_PROJECT: ${{ needs.web-project.result }}' <<<"$gate" && grep -qF '[ "$WEB_PROJECT" = success ]' <<<"$gate" &&
    grep -qF '[ "$WEB_PROJECT" = skipped ]' <<<"$gate"; then
  echo "ok   ci-gate requires the web project check when it is wanted, and its skip otherwise"
else
  echo "FAIL ci-gate must need web-project, require success when wanted and skipped otherwise"
  fail=1
fi

# The Settings checks (dev/settings*.check.mjs) run in a merge group's capture job when it touches
# Settings or the checks; a PR runs them in the App screenshots workflow instead.
settings_case() { # event, changed paths, want settings
  : > "$output"
  if BASE=base123 CHANGED="$2" RUNS= GITHUB_REPOSITORY=yoke-is/yoke GITHUB_EVENT_NAME="$1" GITHUB_OUTPUT="$output" \
      bash -eu -c "$classify" > /dev/null && grep -qx "settings=$3" "$output"; then
    echo "ok   $1 [$2] settings=$3"
  else
    echo "FAIL $1 [$2] must set settings=$3, set [$(grep settings= "$output")]"
    fail=1
  fi
}
settings_case pull_request src/settings.ts false
for changed in src/settings.ts src/settings.css src/settingsNavLogic.ts dev/settingsNav.check.mjs dev/settings.mjs \
  dev/mock.ts dev/mockAgents.ts scripts/check-ui.py .github/workflows/ci.yml .github/workflows/screenshots.yml; do
  settings_case merge_group "$changed" true
  # The step lives in the capture job, which must run whenever it is wanted.
  capture_case merge_group "$changed" true
done
for changed in src/main.ts dev/webProject.check.mjs docs/ci.md src-tauri/src/lib.rs .github/workflows/release.yml; do
  settings_case merge_group "$changed" false
done
settings_case workflow_dispatch "" true
settings_case schedule "" true
capture_job=$(awk '/^  capture:/ { job = 1; next } job && /^  [^ ]/ { exit } job' .github/workflows/ci.yml)
shots_job=$(awk '/^  capture:/ { job = 1; next } job && /^  [^ ]/ { exit } job' .github/workflows/screenshots.yml)
if grep -qF "if: needs.changes.outputs.settings == 'true'" <<<"$capture_job"; then
  echo "ok   the merge queue's capture job runs the Settings checks when they are wanted"
else
  echo "FAIL ci.yml's capture job must run the Settings checks when settings is true"
  fail=1
fi
# Both workflows pick the PRs that run the checks with one pattern, written out in each.
settings_paths() { grep -oE "grep -E '\^\(src/settings[^']*'" <<<"$1"; }
ci_paths=$(settings_paths "$(awk '/      - id: classify/ { s = 1 } s' .github/workflows/ci.yml)")
shots_paths=$(settings_paths "$shots_job")
if [ -n "$ci_paths" ] && [ "$ci_paths" = "$shots_paths" ]; then
  echo "ok   ci.yml and screenshots.yml pick the Settings checks' PRs with the same pattern"
else
  echo "FAIL the Settings path patterns differ: ci.yml [$ci_paths], screenshots.yml [$shots_paths]"
  fail=1
fi
# Run each workflow's Settings step as Actions does (bash -e), with check-ui stubbed to log the check
# it was given and fail for $FAILING. Every check runs, and one failure fails the step and is named.
settings_step() { # workflow file, check that fails or ""
  local body tmp status
  body=$(awk '
    /^      - name: Settings checks$/ { step = 1; next }
    step && /^        run: \|/ { run = 1; next }
    run && /^          / { sub(/^          /, ""); print; next }
    run { exit }
  ' "$1")
  [ -n "$body" ] || { echo "no Settings checks step"; return 99; }
  tmp=$(mktemp -d)
  python3() { [ "$1" = scripts/check-ui.py ] || return 2; echo "ran ${@: -2:1}"; [ "${@: -2:1}" != "$FAILING" ]; }
  export -f python3
  status=0
  RUNNER_TEMP=$tmp FAILING="$2" BASE=base123 CHANGED=src/settings.ts bash -e -c "$body" || status=$?
  unset -f python3
  rm -rf "$tmp"
  return "$status"
}
checks=$(ls dev/settings*.check.mjs)
first=$(head -n 1 <<<"$checks")
last=$(tail -n 1 <<<"$checks")
for wf in .github/workflows/ci.yml .github/workflows/screenshots.yml; do
  out=$(settings_step "$wf" "")
  status=$?
  if [ "$status" = 0 ] && [ "$(grep '^ran ' <<<"$out" | sed 's/^ran //')" = "$checks" ]; then
    echo "ok   $wf runs every Settings check and passes when they pass"
  else
    echo "FAIL $wf must run each of [$(paste -sd' ' - <<<"$checks")] and pass, ran [$(paste -sd' ' - <<<"$out")] status $status"
    fail=1
  fi
  out=$(settings_step "$wf" "$first")
  status=$?
  if [ "$status" = 1 ] && grep -qx "ran $last" <<<"$out" && grep -qx "Failed: $first" <<<"$out"; then
    echo "ok   $wf runs the rest after a failing check, then fails naming it"
  else
    echo "FAIL $wf must run on past failing $first, then fail naming it; got [$(paste -sd' ' - <<<"$out")] status $status"
    fail=1
  fi
done
# Run the three Chromium install steps with the Ubuntu runner's Microsoft feed down. The sixth
# argument is how the package download, tried before the install, ends (124 or 137: cut short).
# The seventh changes the runner: no-mirrors (no mirror file), azure-only, stuck (an apt-get that
# can't be ended), or stopped (the script is stopped during the download).
chromium_install() (
  apt_fixture=$(mktemp -d) || exit 1
  trap 'rm -rf "$apt_fixture"' EXIT
  export apt_fixture
  export RUNNER_OS="$3" install_status="$4" browsers="${5:-}" download_status="${6:-0}" runner="${7:-}"
  export YOKE_APT_MIRRORS="$apt_fixture/apt-mirrors.txt"
  printf 'http://azure.archive.ubuntu.com/ubuntu/\tpriority:1\nhttps://archive.ubuntu.com/ubuntu/\tpriority:2\n' > "$YOKE_APT_MIRRORS"
  case "$runner" in
    no-mirrors) rm "$YOKE_APT_MIRRORS" ;;
    azure-only) sed -i.bak '/azure/!d' "$YOKE_APT_MIRRORS" ;;
  esac
  touch "$apt_fixture/ubuntu.sources" "$apt_fixture/microsoft-prod.list"
  sudo() {
    case "$*" in
      'rm -f /etc/apt/sources.list.d/microsoft-prod.list') rm -f "$apt_fixture/microsoft-prod.list" ;;
      "env PATH=$PATH APT_CONFIG="*" timeout -s KILL 90 npx playwright-core install-deps chromium${browsers:+ $browsers}")
        local config="${3#APT_CONFIG=}"
        grep -qx 'APT::Get::Download-Only "true";' "$config" || return 2
        echo "$config" > "$apt_fixture/config"
        [ "$runner" != stopped ] || kill -TERM $$
        touch "$apt_fixture/downloaded"
        # On the runner, timeout ends npx but the apt-get it started lives on, holding apt's lock.
        [ "$download_status" = 0 ] || touch "$apt_fixture/apt-running"
        return "$download_status"
        ;;
      'pkill -KILL -x apt-get')
        [ -f "$apt_fixture/apt-running" ] || return 1
        if [ "$runner" = stuck ]; then
          echo >> "$apt_fixture/kills"
          [ "$(wc -l < "$apt_fixture/kills")" -lt 100 ] || touch "$apt_fixture/spun"
          [ ! -f "$apt_fixture/spun" ]
          return
        fi
        rm -f "$apt_fixture/apt-running"
        ;;
      "sed -i "*) sed -i.bak "$3" "$4" ;;
      *) return 2 ;;
    esac
  }
  npx() {
    [ "$*" = "playwright-core install --with-deps chromium${browsers:+ $browsers}" ] || return 2
    if [ "$RUNNER_OS" = Linux ]; then
      if [ -f "$apt_fixture/microsoft-prod.list" ]; then
        echo 'packages.microsoft.com 403 Forbidden' >&2
        return 100
      fi
      [ -f "$apt_fixture/downloaded" ] || return 2
      if [ -f "$apt_fixture/apt-running" ]; then
        echo 'E: Could not get lock /var/lib/apt/lists/lock' >&2
        return 100
      fi
      # The install stays on the runner's first mirror unless the download from it failed.
      if [ "$download_status" = 0 ]; then
        grep -q azure "$YOKE_APT_MIRRORS" || return 2
      else
        case "$runner" in
          no-mirrors) [ ! -e "$YOKE_APT_MIRRORS" ] || return 2 ;;
          azure-only) grep -q azure "$YOKE_APT_MIRRORS" || return 2 ;;
          *) [ "$(cat "$YOKE_APT_MIRRORS")" = "$(printf 'https://archive.ubuntu.com/ubuntu/\tpriority:2')" ] || return 2 ;;
        esac
      fi
    fi
    touch "$apt_fixture/attempted"
    return "$install_status"
  }
  sleep() { :; }
  export -f sudo npx sleep
  install=$(awk -v job="$2" '
    $0 == "  " job ":" { found = 1; next }
    found && /^  [^ ]/ { exit }
    found && /run: .*install.*chromium/ { sub(/^.*run: /, ""); print; exit }
  ' "$1")
  [ -n "$install" ] || exit 1
  status=0
  bash -eu -c "$install" || status=$?
  # The script's own temporary file is gone, however it ended.
  [ ! -e "$apt_fixture/config" ] || [ ! -e "$(cat "$apt_fixture/config")" ] || exit 1
  if [ "$runner" = stopped ]; then
    [ "$status" = 143 ] && [ -s "$apt_fixture/config" ] && [ ! -f "$apt_fixture/attempted" ]
    exit
  fi
  if [ "$runner" = stuck ]; then
    [ "$status" = 100 ] && [ ! -f "$apt_fixture/spun" ]
    exit
  fi
  [ "$status" = "$install_status" ] && [ -f "$apt_fixture/attempted" ] && [ -f "$apt_fixture/ubuntu.sources" ] || exit 1
  if [ "$RUNNER_OS" = macOS ]; then
    [ -f "$apt_fixture/microsoft-prod.list" ]
  fi
)
for wf in .github/workflows/ci.yml .github/workflows/screenshots.yml; do
  if chromium_install "$wf" capture Linux 0 webkit && chromium_install "$wf" capture Linux 42 webkit; then
    echo "ok   $wf capture installs Chromium and WebKit during a Microsoft APT outage and propagates install failures"
  else
    echo "FAIL $wf capture must install Chromium and WebKit during a Microsoft APT outage and propagate install failures"
    fail=1
  fi
done
if chromium_install .github/workflows/ci.yml web-project Linux 0 webkit &&
    chromium_install .github/workflows/ci.yml web-project Linux 42 webkit; then
  echo "ok   web-project installs Chromium and WebKit during a Microsoft APT outage and propagates install failures"
else
  echo "FAIL web-project must install Chromium and WebKit during a Microsoft APT outage and propagate install failures"
  fail=1
fi
for job in app-bar-fit build-and-test; do
  if chromium_install .github/workflows/ci.yml "$job" macOS 0; then
    echo "ok   $job installs Chromium on macOS without touching APT"
  else
    echo "FAIL $job must install Chromium on macOS without touching APT"
    fail=1
  fi
done

for cut in 124 137 100; do
  if chromium_install .github/workflows/ci.yml web-project Linux 0 webkit "$cut" &&
      chromium_install .github/workflows/ci.yml web-project Linux 42 webkit "$cut"; then
    echo "ok   a package download that ends with $cut is tried again on another mirror, and a failure there still fails"
  else
    echo "FAIL a package download that ends with $cut must be tried again on another mirror, and a failure there must fail"
    fail=1
  fi
done

for runner in no-mirrors azure-only; do
  if chromium_install .github/workflows/ci.yml web-project Linux 0 webkit 137 "$runner"; then
    echo "ok   $runner: the install is tried again with the mirrors as they were"
  else
    echo "FAIL $runner: the install must be tried again with the mirrors as they were"
    fail=1
  fi
done
if chromium_install .github/workflows/ci.yml web-project Linux 0 webkit 137 stuck 2>/dev/null; then
  echo "ok   an apt-get that can't be ended fails the install instead of holding the job"
else
  echo "FAIL an apt-get that can't be ended must fail the install, not hold the job"
  fail=1
fi

if chromium_install .github/workflows/ci.yml web-project Linux 0 webkit 0 stopped 2>/dev/null; then
  echo "ok   a stopped install leaves no temporary file"
else
  echo "FAIL a stopped install must remove its temporary file"
  fail=1
fi

# A cache saved from a PR or queue ref is visible only to that ref, so it fills the repository's
# cache quota without warming any later run. Caches save only on main: setup-node's `cache:`
# input saves on every ref, and every actions/cache/save step needs a main-only condition.
wf=.github/workflows/ci.yml
if grep -nE '^[[:space:]]+cache:[[:space:]]' "$wf"; then
  echo "FAIL $wf uses setup-node's cache input, which saves on every ref"
  fail=1
else
  echo "ok   $wf leaves setup-node's per-ref cache off"
fi
unguarded=$(awk '
  /^      - / { if (save && !main) print start; save = 0; main = 0; start = NR }
  /uses: actions\/cache\/save@/ { save = 1 }
  /^        if: .*github\.ref == .refs\/heads\/main./ { main = 1 }
  END { if (save && !main) print start }
' "$wf" | paste -sd, -)
if [ -n "$unguarded" ]; then
  echo "FAIL $wf saves a cache on any ref (steps at lines $unguarded)"
  fail=1
else
  echo "ok   $wf saves caches only on main"
fi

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

# GitHub keeps 10 GB of caches per repository and evicts the oldest past that. A Rust cache saved
# from a pull request or queue ref (about 1 GB each) helps no later run, but it can evict main's.
# Every rust-cache step must save only on main.
for wf in .github/workflows/*.yml; do
  uses=$(grep -c 'uses: Swatinem/rust-cache@' "$wf")
  scoped=$(grep -c "save-if: \${{ github.ref == 'refs/heads/main' }}" "$wf")
  if [ "$uses" -le "$scoped" ]; then
    echo "ok   $wf saves Rust caches on main only"
  else
    echo "FAIL $wf has $uses rust-cache step(s) but $scoped main-only save-if"
    fail=1
  fi
done
exit $fail
