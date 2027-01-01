#!/bin/bash
# CI's two macOS Rust legs build the app with different features, and all but about a hundred of the
# voice build's tests are also in the default build, so each of those runs in one leg: the voice leg
# takes the modules voice-leg-share.txt names, so that both legs end at about the same time, and the
# default leg the rest. ci-gate uses `check` to fail when a test of either build ran in neither leg.
# Usage, from src-tauri:
#   ../scripts/ci/voice-tests.sh run FEATURE_ARGS...        the voice leg: the tests only its build
#                                                           has, `differs` and the shared modules
#   ../scripts/ci/voice-tests.sh rest FEATURE_ARGS...       the default leg: all but the shared modules
#   ../scripts/ci/voice-tests.sh list DIR FEATURE_ARGS...   write DIR/all.txt (every test this build
#                                                           has), DIR/picked.txt (those its leg runs)
#                                                           and DIR/skipped.txt (those `run` leaves out)
# and from anywhere:
#   scripts/ci/voice-tests.sh check DEFAULT_DIR VOICE_DIR   compare the two legs' lists
# `run` picks the modules under #[cfg(feature = "voice")] in src/lib.rs and the Cargo targets whose
# required-features name voice, so a new one of either needs no change here. A voice-only test
# anywhere else, or a doc test, fails `check`. `run` fails when the library tests it picked didn't run.
# On our own Mac `run` leaves out the targets own-mac-skip.txt names (scripts/ci/own-mac.md), and `check`
# says so and passes. It never leaves out a library test.
# `check` goes by name, so a test in both builds that expects something else in each belongs in
# `differs` below; voice-tests.test.sh fails when another `cfg!(feature …)` appears.
set -euo pipefail

skips="$(cd "$(dirname "$0")" && pwd)/own-mac-skip.txt"
# libtest's filters match anywhere in a name, so a line here also takes another module's `x::NAME::`.
# Both legs filter by the same words, so no such test is lost or run twice. Don't name a module that
# own-mac-skip.txt has a test of: the voice leg can run on that Mac.
share=$(sed 's/$/::/' "$(cd "$(dirname "$0")" && pwd)/voice-leg-share.txt")
skip_share=()
for m in $share; do skip_share+=(--skip "$m"); done
cargo="$(cd "$(dirname "$0")/.." && pwd)/cargo-slot.sh" # plain cargo on CI
# The one test in both builds that checks each build's own answer: only this leg is built without
# update-e2e, as a release is.
differs=updater::tests::only_test_builds_shorten_the_check_or_restart_by_themselves
die() { printf 'voice-tests: %s\n' "$*" >&2; exit 1; }

# Name filters for the modules lib.rs compiles only into the voice build, one per line.
voice_modules() {
  awk '
    voice && /^(pub )?mod [a-z0-9_]+;/ { sub(/^pub /, ""); sub(/^mod /, ""); sub(/;.*/, ""); print $0 "::" }
    { voice = ($0 == "#[cfg(feature = \"voice\")]") }
  ' src/lib.rs
}
# "KIND NAME PATH" for each target that needs the voice feature.
voice_targets() {
  cargo metadata --locked --no-deps --format-version 1 | jq -r --arg root "$PWD/" '
    .packages[].targets[] | select((.["required-features"] // []) | index("voice"))
    | "\(.kind[0]) \(.name) \(.src_path | ltrimstr($root))"'
}
# Test files with a main() of their own. They take no --list, so each counts as one test.
own_main() {
  awk '
    /^\[/ { name = ""; test = ($0 ~ /^\[\[test\]\]/) }
    test && /^name *=/ { split($0, q, "\""); name = q[2] }
    test && /^harness *= *false/ { print "tests/" name ".rs" }
  ' Cargo.toml
}

# Whether this run leaves out the target of that name.
skipped() { [ "${RUNNER_ENVIRONMENT:-github-hosted}" != github-hosted ] && grep -qxF -- "$1" "$skips"; }

pick() { # sets modules and targets
  modules=$(voice_modules)
  targets=$(voice_targets)
  [ -n "$modules" ] || die 'found no module under #[cfg(feature = "voice")] in src/lib.rs'
  [ -n "$targets" ] || die 'found no Cargo target that needs the voice feature'
}

# Runs library tests, then fails unless some passed: a filter that matches nothing passes too, and so
# do tests that are all ignored.
lib_tests() { # what they are, then cargo's arguments
  local what=$1 log passed
  shift
  log=$(mktemp)
  "$cargo" test --locked "$@" | tee "$log"
  passed=$(awk '/test result: ok\./ { for (i = 2; i <= NF; i++) if ($i ~ /^passed/) n += $(i - 1) } END { print n + 0 }' "$log")
  rm -f "$log"
  [ "$passed" -gt 0 ] || die "$what: no test ran"
}

run() {
  local kind name path args=()
  pick
  # One word per module: names have no spaces.
  # shellcheck disable=SC2086
  lib_tests "the voice modules" "$@" --lib -- $modules
  lib_tests "$differs" "$@" --lib -- --exact "$differs"
  # shellcheck disable=SC2086
  lib_tests "the shared modules" "$@" --lib -- $share
  while read -r kind name path; do
    if skipped "$name"; then echo "voice-tests: $name can't run on our own Mac"; continue; fi
    case "$kind" in
      test | bin) args+=("--$kind" "$name") ;;
      *) die "can't run the $kind target $name ($path)" ;;
    esac
  done <<<"$targets"
  [ ${#args[@]} -eq 0 ] || "$cargo" test --locked "$@" "${args[@]}"
}

rest() { "$cargo" test --locked "$@" -- "${skip_share[@]}"; }

# "PATH NAME" for each test in a test binary, with " (ignored)" after one that only --ignored runs:
# a test one build ignores and the other runs is not the same test. Further arguments are filters.
names() { # source path, binary
  local path=$1 exe=$2 all ignored
  shift 2
  all=$("$exe" --list "$@") || die "couldn't list the tests in $path"
  ignored=$("$exe" --list --ignored "$@") || die "couldn't list the ignored tests in $path"
  grep -Eq '^[0-9]+ tests?, ' <<<"$all" || die "$path didn't answer --list with a list of tests"
  awk -v path="$path" '
    !sub(/: test$/, "") { next }
    NR == FNR { ignored[$0] = 1; next }
    { print path " " $0 (($0 in ignored) ? " (ignored)" : "") }
  ' <(printf '%s\n' "$ignored") <(printf '%s\n' "$all")
}

list() {
  local dir=$1 built binaries own path exe docs target to voice=''
  shift
  case " $* " in *voice*) voice=1 ;; esac
  pick
  mkdir -p "$dir"
  built=$("$cargo" test --locked "$@" --no-run --message-format=json-render-diagnostics)
  binaries=$(jq -r --arg root "$PWD/" '
    select(.reason == "compiler-artifact" and .profile.test and .executable != null)
    | "\(.target.src_path | ltrimstr($root))\t\(.executable)"' <<<"$built")
  [ -n "$binaries" ] || die "cargo built no test binaries"
  own=$(own_main)
  : > "$dir/all.txt"
  : > "$dir/picked.txt"
  : > "$dir/skipped.txt"
  while IFS=$'\t' read -r path exe; do
    if grep -qxF "$path" <<<"$own"; then
      echo "$path (its own main)" >> "$dir/all.txt"
    else
      names "$path" "$exe" >> "$dir/all.txt"
    fi
    if [ -z "$voice" ]; then
      if grep -qxF "$path" <<<"$own"; then
        echo "$path (its own main)" >> "$dir/picked.txt"
      else
        names "$path" "$exe" "${skip_share[@]}" >> "$dir/picked.txt"
      fi
    elif [ "$path" = src/lib.rs ]; then
      # shellcheck disable=SC2086
      names "$path" "$exe" $modules "$differs" $share >> "$dir/picked.txt"
    elif target=$(awk -v path="$path" '$3 == path { print $2; found = 1 } END { exit !found }' <<<"$targets"); then
      to=picked
      if skipped "$target"; then to=skipped; fi
      grep -F "$path " "$dir/all.txt" >> "$dir/$to.txt" || true # a target with no tests
    fi
  done <<<"$binaries"
  docs=$("$cargo" test --locked "$@" --doc -- --list)
  sed -n 's/^\(.*\): test$/doc \1/p' <<<"$docs" >> "$dir/all.txt"
  if [ -z "$voice" ]; then
    docs=$("$cargo" test --locked "$@" --doc -- "${skip_share[@]}" --list)
    sed -n 's/^\(.*\): test$/doc \1/p' <<<"$docs" >> "$dir/picked.txt"
  fi
  echo "this build has $(count "$dir/all.txt") tests; $(count "$dir/picked.txt") are its leg's to run"
}

count() { sort -u "$1" | grep -c . || true; }

check() {
  local default=$1/all.txt rest=$1/picked.txt voice=$2/all.txt picked=$2/picked.txt left=$2/skipped.txt f missed
  for f in "$default" "$rest" "$voice" "$picked"; do
    [ -s "$f" ] || die "$f is missing or empty"
  done
  [ -f "$left" ] || die "$left is missing"
  missed=$(LC_ALL=C comm -23 <(LC_ALL=C sort -u "$default" "$voice") <(LC_ALL=C sort -u "$rest" "$picked" "$left"))
  echo "default leg: ran $(count "$rest") of the $(count "$default") tests of its build"
  echo "voice leg: ran $(count "$picked") of the $(count "$voice") tests of its build"
  sed 's/^/  ran in neither leg, because our own Mac took this one (scripts\/ci\/own-mac.md): /' "$left"
  if [ -n "$missed" ]; then
    printf '%s\n' "$missed" | sed 's/^/  ran in neither leg: /'
    echo "If voice-leg-share.txt names their module, the voice build doesn't have them or they aren't in"
    echo "the library: take that module off the list. If not, only the voice build has these tests, and"
    echo "its leg didn't pick them. Move them into a module"
    echo 'under #[cfg(feature = "voice")] in src-tauri/src/lib.rs, or into a target that requires the'
    echo "voice feature, or have scripts/ci/voice-tests.sh pick them."
    return 1
  fi
  echo "every other test of either build ran in a leg"
}

cmd=${1:-}
[ $# -eq 0 ] || shift
case "$cmd" in
  run) run "$@" ;;
  rest) rest "$@" ;;
  list) [ $# -ge 1 ] || die "list needs a folder"; list "$@" ;;
  check) [ $# -eq 2 ] || die "check needs the default leg's folder and the voice leg's"; check "$@" ;;
  *) die "usage: voice-tests.sh run|rest|list|check (see the top of the script)" ;;
esac
