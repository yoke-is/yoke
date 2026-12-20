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
      [ "$*" = "diff --name-only --no-renames base123 HEAD" ] || { echo "unexpected git $*" >&2; return 2; }
      [ -n "$CHANGED" ] && tr ' ' '\n' <<<"$CHANGED"
      return 0
      ;;
    *) echo "unexpected git $*" >&2; return 2 ;;
  esac
}
export -f git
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
classify_case merge_group relay/src/worker.ts false false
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
web_project_case pull_request relay/src/projectLog.ts false
for changed in relay/src/projectLog.ts relay/package-lock.json src/web/main.ts src/logic.ts web/worker.mjs \
  dev/webProject.check.mjs vite.web.config.ts vite.config.ts web.html tsconfig.json public/fonts/a.woff2 \
  scripts/web-bundle-origin.ts scripts/check-web-build.mjs package-lock.json .github/workflows/ci.yml; do
  web_project_case merge_group "$changed" true
done
for changed in docs/ci.md src-tauri/src/lib.rs dev/mock.ts scripts/screenshots/capture.mjs; do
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
# Run the three Chromium install steps with the Ubuntu runner's Microsoft feed down.
chromium_install() (
  apt_fixture=$(mktemp -d) || exit 1
  trap 'rm -rf "$apt_fixture"' EXIT
  export apt_fixture
  export RUNNER_OS="$3" install_status="$4" browsers="${5:-}"
  touch "$apt_fixture/ubuntu.sources" "$apt_fixture/microsoft-prod.list"
  sudo() {
    [ "$*" = 'rm -f /etc/apt/sources.list.d/microsoft-prod.list' ] || return 2
    rm -f "$apt_fixture/microsoft-prod.list"
  }
  npx() {
    [ "$*" = "playwright-core install --with-deps chromium${browsers:+ $browsers}" ] || return 2
    if [ "$RUNNER_OS" = Linux ] && [ -f "$apt_fixture/microsoft-prod.list" ]; then
      echo 'packages.microsoft.com 403 Forbidden' >&2
      return 100
    fi
    touch "$apt_fixture/attempted"
    return "$install_status"
  }
  export -f sudo npx
  install=$(awk -v job="$2" '
    $0 == "  " job ":" { found = 1; next }
    found && /^  [^ ]/ { exit }
    found && /run: .*install.*chromium/ { sub(/^.*run: /, ""); print; exit }
  ' "$1")
  [ -n "$install" ] || exit 1
  status=0
  bash -eu -c "$install" || status=$?
  [ "$status" = "$install_status" ] && [ -f "$apt_fixture/attempted" ] && [ -f "$apt_fixture/ubuntu.sources" ] || exit 1
  if [ "$RUNNER_OS" = macOS ]; then
    [ -f "$apt_fixture/microsoft-prod.list" ]
  fi
)
for wf in .github/workflows/ci.yml .github/workflows/screenshots.yml; do
  if chromium_install "$wf" capture Linux 0 && chromium_install "$wf" capture Linux 42; then
    echo "ok   $wf capture installs Chromium during a Microsoft APT outage and propagates install failures"
  else
    echo "FAIL $wf capture must install Chromium during a Microsoft APT outage and propagate install failures"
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
if chromium_install .github/workflows/ci.yml app-bar-fit macOS 0; then
  echo "ok   app-bar-fit installs Chromium on macOS without touching APT"
else
  echo "FAIL app-bar-fit must install Chromium on macOS without touching APT"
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
