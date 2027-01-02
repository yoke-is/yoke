#!/bin/bash
# Test scripts/ci/voice-tests.sh: the voice leg runs the tests only its build has and the shared modules,
# the default leg the rest, and ci-gate's check fails when a test of either build ran in neither leg. cargo and the test binaries
# are stand-ins.
# Run: bash scripts/tests/voice-tests.test.sh
set -uo pipefail
cd "$(dirname "$0")/../.."
root=$PWD
script="$root/scripts/ci/voice-tests.sh"
tmp=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$tmp"' EXIT
unset YOKE_CARGO YOKE_CARGO_SLOT_DIR RUNNER_ENVIRONMENT
export CI=1 PATH="$tmp/bin:$PATH" FIX="$tmp"

fail=0
expect() { # name, want, got
  if [ "$2" = "$3" ]; then echo "ok   $1"; else printf 'FAIL %s\n  want [%s]\n  got  [%s]\n' "$1" "$2" "$3"; fail=1; fi
}
has() { # name, text, file
  if grep -qF -- "$2" "$3"; then echo "ok   $1"; else printf 'FAIL %s: no [%s] in\n%s\n' "$1" "$2" "$(cat "$3")"; fail=1; fi
}

# A crate with a voice module of each visibility, a shared module and one behind another feature.
mkdir -p "$tmp/bin" "$tmp/crate/src"
crate() {
  cat > "$tmp/crate/src/lib.rs" <<'RS'
pub mod shared;
#[cfg(feature = "voice")]
pub mod speech;
#[cfg(feature = "other")]
pub mod other;
#[cfg(feature = "voice")]
mod talk;
mod after;
RS
  cat > "$tmp/crate/Cargo.toml" <<'TOML'
[[test]]
name = "render"
harness = false
required-features = ["voice"]

[[bin]]
name = "probe"
TOML
  cat > "$tmp/metadata.json" <<JSON
{"packages":[{"targets":[
  {"kind":["lib"],"name":"app","src_path":"$tmp/crate/src/lib.rs"},
  {"kind":["test"],"name":"render","src_path":"$tmp/crate/tests/render.rs","required-features":["voice"]},
  {"kind":["bin"],"name":"probe","src_path":"$tmp/crate/src/bin/probe.rs","required-features":["voice","dev"]},
  {"kind":["bin"],"name":"tool","src_path":"$tmp/crate/src/bin/tool.rs","required-features":["dev"]}]}]}
JSON
  # Each build's binaries: "SOURCE NAME...", where a name ending in ! is an ignored test.
  printf '%s\n' "src/lib.rs shared::a shared::b chat::c" "src/bin/tool.rs tests::t" > "$tmp/default.tests"
  printf '%s\n' "src/lib.rs shared::a shared::b chat::c speech::s speech::model! talk::k" "src/bin/tool.rs tests::t" \
    "src/bin/probe.rs tests::p" "tests/render.rs -" > "$tmp/voice.tests"
  : > "$tmp/doc.tests"
  : > "$tmp/log"
  # What each call of cargo test ends with.
  for n in 1 2 3 4; do echo "test result: ok. 4 passed; 0 failed; 1 ignored; 0 measured; 9 filtered out" > "$tmp/ends-$n"; done
}
cat > "$tmp/bin/cargo" <<'STUB'
#!/bin/bash
build=default
case "$*" in *voice*) build=voice ;; esac
case "$*" in
  metadata*) cat "$FIX/metadata.json" ;;
  *"--doc -- "*--list) cat "$FIX/doc.tests" ;;
  *--no-run*)
    [ ! -e "$FIX/broken" ] || exit 101
    echo '{"reason":"compiler-artifact","profile":{"test":false},"target":{"src_path":"x"},"executable":"/not/a/test"}'
    while read -r path tests; do
      exe="$FIX/bin/$build-$(basename "$path" .rs)"
      printf '#!/bin/bash\nTESTS="%s" exec "$FIX/bin/binary" "$@"\n' "$tests" > "$exe"
      chmod +x "$exe"
      printf '{"reason":"compiler-artifact","profile":{"test":true},"target":{"src_path":"%s/%s"},"executable":"%s"}\n' "$PWD" "$path" "$exe"
    done < "$FIX/$build.tests" ;;
  *) echo "$*" >> "$FIX/log"; n=$(grep -c . "$FIX/log"); cat "$FIX/ends-$n"; [ ! -e "$FIX/fail-$n" ] ;;
esac
STUB
cat > "$tmp/bin/binary" <<'STUB'
#!/bin/bash
[ "$TESTS" != - ] || { echo "ran $*" >> "$FIX/log"; exit 0; }
[ "$1" = --list ] || exit 2
shift
only=""; [ "${1:-}" != --ignored ] || { only=1; shift; }
skips=() only_these=()
while [ $# -gt 0 ]; do case "$1" in --skip) skips+=("$2"); shift 2 ;; *) only_these+=("$1"); shift ;; esac; done
set -- ${only_these[@]+"${only_these[@]}"}
n=0
for t in $TESTS; do
  case "$t" in *!) t=${t%!} ;; *) [ -z "$only" ] || continue ;; esac
  hit=""; [ $# -gt 0 ] || hit=1
  for f in "$@"; do case "$t" in *"$f"*) hit=1 ;; esac; done
  for f in ${skips[@]+"${skips[@]}"}; do case "$t" in *"$f"*) hit="" ;; esac; done
  [ -z "$hit" ] || { echo "$t: test"; n=$((n + 1)); }
done
printf '\n%s tests, 0 benchmarks\n' "$n"
STUB
chmod +x "$tmp/bin/cargo" "$tmp/bin/binary"

in_crate() { (cd "$tmp/crate" && bash "$script" "$@") > "$tmp/out" 2>&1; }
lists() { in_crate list "$tmp/d" --features dev && in_crate list "$tmp/v" --features voice,dev; }
check() { bash "$script" check "$tmp/d" "$tmp/v" > "$tmp/out" 2>&1; }

crate
in_crate run --features voice,dev
expect "run passes when the tests do" 0 $?
differs=updater::tests::only_test_builds_shorten_the_check_or_restart_by_themselves
share=$(sed 's/$/::/' scripts/ci/voice-leg-share.txt | paste -sd' ' -)
expect "run picks the voice modules, the test whose answer differs, the shared modules, and the targets that need voice" \
  "test --locked --features voice,dev --lib -- speech:: talk::
test --locked --features voice,dev --lib -- --exact $differs
test --locked --features voice,dev --lib -- $share
test --locked --features voice,dev --test render --bin probe" "$(cat "$tmp/log")"
picks=$(cat "$tmp/log")
crate
in_crate rest --features dev
expect "rest runs every target but the shared modules" "test --locked --features dev -- --skip ${share// / --skip }" "$(cat "$tmp/log")"
crate
touch "$tmp/fail-1"
in_crate rest --features dev
expect "rest fails when the tests do" 1 $?
rm "$tmp/fail-1"
# Each is a module lib.rs builds in both builds, and none has a test our own Mac can't run.
for m in $(cat scripts/ci/voice-leg-share.txt); do
  before=$(grep -B1 -E "^(pub )?mod $m;" src-tauri/src/lib.rs) || before=missing
  case "$before" in missing | *'feature ='*) echo "FAIL $m in voice-leg-share.txt isn't a module of both builds"; fail=1 ;; esac
  if hit=$(grep -F "$m::" scripts/ci/own-mac-skip.txt); then echo "FAIL our own Mac can't run $hit, and voice-leg-share.txt gives it that test"; fail=1; fi
done
crate
RUNNER_ENVIRONMENT=github-hosted in_crate run --features voice,dev
expect "run skips nothing on GitHub's Macs" "$picks" "$(cat "$tmp/log")"
crate
sed -i.bak 's/"render"/"speech_render"/; s/render\.rs/speech_render.rs/' "$tmp/metadata.json" "$tmp/crate/Cargo.toml"
RUNNER_ENVIRONMENT=self-hosted in_crate run --features voice,dev
expect "on our own Mac run leaves out the target the list names, and nothing else" \
  "${picks/--test render /}" "$(cat "$tmp/log")"
for n in 1 2 3 4; do
  crate
  touch "$tmp/fail-$n"
  in_crate run --features voice,dev
  expect "run fails when its cargo call $n does" 1 $?
  rm "$tmp/fail-$n"
done

ran_none() { # name, call, how it ended, what run must say
  crate
  echo "$3" > "$tmp/ends-$2"
  in_crate run --features voice,dev
  expect "run fails when $1" 1 $?
  has "run says so when $1" "$4: no test ran" "$tmp/out"
}
none="test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 9 filtered out"
ran_none "no voice module's test ran" 1 "$none" "the voice modules"
ran_none "every voice module's test is ignored" 1 "test result: ok. 0 passed; 0 failed; 3 ignored; 0 measured; 9 filtered out" "the voice modules"
ran_none "cargo ends without a result" 1 "" "the voice modules"
ran_none "the test whose answer differs is gone or renamed" 2 "$none" "$differs"
ran_none "no shared module's test ran" 3 "$none" "the shared modules"
# The name is the real one, in a module that lib.rs builds, and its two answers are still in it.
awk '/fn only_test_builds_shorten_the_check_or_restart_by_themselves\(/ { on = 1 } on; on && /^    }$/ { exit }' \
  src-tauri/src/updater.rs > "$tmp/differs.rs"
has "the updater test still checks each build's own answer" 'cfg!(feature = "update-e2e")' "$tmp/differs.rs"
expect "no other test's answer depends on the build" "src-tauri/src/updater.rs:2" \
  "$(grep -rcF 'cfg!(feature' src-tauri/src | grep -v ':0$')"

crate
sed -i.bak "s/talk::k/talk::k $differs/" "$tmp/voice.tests"
sed -i.bak "s/shared::b/shared::b $differs/" "$tmp/default.tests"
lists
has "picked.txt has the test whose answer differs" "src/lib.rs $differs" "$tmp/v/picked.txt"

crate
lists
expect "both lists are written" 0 $?
expect "all.txt has every test, with the ignored ones marked" \
  "src/lib.rs shared::a
src/lib.rs shared::b
src/lib.rs chat::c
src/lib.rs speech::s
src/lib.rs speech::model (ignored)
src/lib.rs talk::k
src/bin/tool.rs tests::t
src/bin/probe.rs tests::p
tests/render.rs (its own main)" "$(cat "$tmp/v/all.txt")"
expect "picked.txt has what run picks" \
  "src/lib.rs chat::c
src/lib.rs speech::s
src/lib.rs speech::model (ignored)
src/lib.rs talk::k
src/bin/probe.rs tests::p
tests/render.rs (its own main)" "$(cat "$tmp/v/picked.txt")"
expect "the default leg's picked.txt has what rest runs" "src/lib.rs shared::a
src/lib.rs shared::b
src/bin/tool.rs tests::t" "$(cat "$tmp/d/picked.txt")"
expect "listing never runs a test that has its own main" "" "$(cat "$tmp/log")"
check
expect "check passes when every voice test ran in a leg" 0 $?
has "check counts the default leg's tests" "default leg: ran 3 of the 4 tests" "$tmp/out"
has "check counts the voice leg's tests" "voice leg: ran 6 of the 9 tests" "$tmp/out"

own_mac() { # what the voice leg's Mac is
  crate
  sed -i.bak 's/"render"/"speech_render"/; s/render\.rs/speech_render.rs/' "$tmp/metadata.json" "$tmp/crate/Cargo.toml"
  sed -i.bak 's/render\.rs/speech_render.rs/' "$tmp/voice.tests"
  in_crate list "$tmp/d" --features dev && RUNNER_ENVIRONMENT=$1 in_crate list "$tmp/v" --features voice,dev
  check
}
left_out="ran in neither leg, because our own Mac took this one (scripts/ci/own-mac.md): tests/speech_render.rs (its own main)"
own_mac self-hosted
expect "check passes when our own Mac left out a target" 0 $?
has "check names the target our own Mac left out" "$left_out" "$tmp/out"
has "and doesn't count it as run" "voice leg: ran 5 of the 9 tests" "$tmp/out"
own_mac github-hosted
has "on GitHub's Macs it counts as run" "voice leg: ran 6 of the 9 tests" "$tmp/out"
crate
lists
rm "$tmp/v/skipped.txt"
check
expect "check fails without the voice leg's list of what it left out" 1 $?

missed() { # name, the line check must print; the fixture is already changed
  lists
  check
  expect "check fails: $1" 1 $?
  has "check names it: $1" "ran in neither leg: $2" "$tmp/out"
  crate
}
sed -i.bak 's/shared::b/shared::b shared::voice_only/' "$tmp/voice.tests"
missed "a voice-only test in a shared module" "src/lib.rs shared::voice_only"
sed -i.bak 's/shared::b/shared::b!/' "$tmp/default.tests"
missed "a test the default build ignores and the voice build runs" "src/lib.rs shared::b"
sed -i.bak 's/tests::t/tests::t tests::spoken/' "$tmp/voice.tests"
missed "a voice-only test in a shared binary" "src/bin/tool.rs tests::spoken"
sed -i.bak 's/^mod talk;/#[allow(dead_code)]\nmod talk;/' "$tmp/crate/src/lib.rs"
missed "a voice module run doesn't recognize" "src/lib.rs talk::k"
sed -i.bak 's/chat::c/chat::c chat::default_only/' "$tmp/default.tests"
missed "a test of a shared module that only the default build has" "src/lib.rs chat::default_only"
sed -i.bak 's/tests::t/tests::t chat::in_a_binary/' "$tmp/default.tests"
missed "a test outside the library that a shared module's name takes" "src/bin/tool.rs chat::in_a_binary"
echo 'src/speech.rs - speech::say (line 3): test' > "$tmp/doc.tests"
lists
sed -i.bak '/^doc /d' "$tmp/d/all.txt" "$tmp/d/picked.txt"
check
expect "check fails: a voice-only doc test" 1 $?
has "check names the doc test" "ran in neither leg: doc src/speech.rs - speech::say (line 3)" "$tmp/out"

crate
lists
for f in d/all.txt d/picked.txt v/all.txt v/picked.txt; do
  cp "$tmp/$f" "$tmp/kept"
  : > "$tmp/$f"
  check
  expect "check fails when $f is empty" 1 $?
  cp "$tmp/kept" "$tmp/$f"
done
rm -r "$tmp/d"
check
expect "check fails when a leg left no list" 1 $?

crate
touch "$tmp/broken"
in_crate list "$tmp/v" --features voice,dev
expect "list fails when the build does" 1 "$(($? != 0))"
rm "$tmp/broken"
printf 'src/lib.rs -\n' > "$tmp/voice.tests"
in_crate list "$tmp/v" --features voice,dev
expect "list fails when a binary doesn't answer --list" 1 $?
crate
sed -i.bak '/feature = "voice"/d' "$tmp/crate/src/lib.rs"
in_crate run --features voice,dev
expect "run fails when it finds no voice module" 1 $?

# How ci.yml wires it in: each Rust leg runs its part, both
# keep their lists, and ci-gate compares them whenever the Rust legs ran.
wf=.github/workflows/ci.yml
wired() { # name, job, then lines that must follow each other in it, ignoring indentation
  local name=$1 job=$2
  shift 2
  if WANT=$(printf '%s\n' "$@") awk -v job="$job" '
    BEGIN { n = split(ENVIRON["WANT"], w, "\n") }
    $0 == "  " job ":" { found = 1; next }
    found && /^  [^ ]/ { exit }
    found {
      line = $0; sub(/^ +/, "", line)
      if (line == w[i + 1]) { i++; if (i == n) { ok = 1; exit } } else { i = (line == w[1]) }
    }
    END { exit !ok }
  ' "$wf"; then echo "ok   $name"; else echo "FAIL $wf: $name"; fail=1; fi
}
wired "the default leg runs all but the shared modules" build-and-test "- name: Rust tests" "if: matrix.ui && matrix.rust" \
  "working-directory: src-tauri" 'run: ../scripts/ci/voice-tests.sh rest ${{ matrix.features }}'
wired "the voice leg runs its part" build-and-test "- name: Rust tests of the voice leg" \
  "if: matrix.rust && !matrix.ui" "working-directory: src-tauri" 'run: ../scripts/ci/voice-tests.sh run ${{ matrix.features }}'
wired "both Rust legs list their tests" build-and-test "- name: List this build's Rust tests" "if: matrix.rust" \
  "working-directory: src-tauri" 'run: ../scripts/ci/voice-tests.sh list "$RUNNER_TEMP/rust-tests" ${{ matrix.features }}'
wired "both Rust legs keep their lists" build-and-test "- uses: actions/upload-artifact@v4" "if: matrix.rust" "with:" \
  'name: rust-tests-${{ matrix.name }}' 'path: ${{ runner.temp }}/rust-tests'
rust_ran="if: contains(needs.changes.outputs.macos_legs, '\"rust\":true')"
wired "ci-gate fetches the lists when the Rust legs ran" ci-gate "$rust_ran" "uses: actions/download-artifact@v4" "with:" \
  "pattern: rust-tests-*" "path: rust-tests"
wired "ci-gate compares the lists when the Rust legs ran" ci-gate "$rust_ran" \
  "run: scripts/ci/voice-tests.sh check 'rust-tests/rust-tests-default features' rust-tests/rust-tests-voice"
exit $fail
