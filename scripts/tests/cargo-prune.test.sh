#!/usr/bin/env bash
# Tests for scripts/cargo-prune.py through scripts/cargo-slot.sh: a build folder over its limit
# loses its oldest output, and nothing in use or outside the folder. A stub stands in for cargo and
# the folders are made here, except in the last test, which builds a crate with the real cargo.
# Needs macOS. Run: bash scripts/tests/cargo-prune.test.sh
set -uo pipefail
script="$(cd "$(dirname "$0")/../.." && pwd)/scripts/cargo-slot.sh"
tmp="$(cd "$(mktemp -d)" && pwd -P)"; trap 'kill $(jobs -p) 2>/dev/null; rm -rf "${tmp:?}"' EXIT
unset CI YOKE_SLOTS YOKE_SLOT_DIR YOKE_SLOT_HELD YOKE_SLOT_TIMEOUT YOKE_CARGO_SLOTS YOKE_CARGO CARGO_TARGET_DIR \
  CARGO_BUILD_TARGET_DIR CARGO_BUILD_BUILD_DIR RUSTC_WRAPPER
export YOKE_CARGO_WARM_DIR="" YOKE_CARGO_LOAD=0 YOKE_CARGO_MIN_FREE_GIB=0 CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"
# Other builds on this Mac don't count, except in the test that looks for them.
export YOKE_CARGO_PS="" YOKE_CARGO_PRUNE_WAIT=1
# Room for three of the 3 MiB outputs made below. Over it, the folder is brought down to two.
export YOKE_CARGO_MAX_GIB=0.01

failures=0
expect() { # name want got
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; failures=$((failures + 1)); fi
}

stub="$tmp/cargo"
cat > "$stub" <<'EOS'
#!/usr/bin/env bash
if [ "$1" = metadata ]; then
  echo "{\"build_directory\": \"$STUB_TARGET\", \"packages\": [{\"name\": \"app\"}]}"
else
  exit "${STUB_EXIT:-0}"
fi
EOS
chmod +x "$stub"
prune() { YOKE_CARGO="$stub" bash "$script" build 2>&1; }

n=0
fresh() { # an empty build folder, and slots of its own
  n=$((n + 1)); target="$tmp/t$n/target"; debug="$target/debug"
  export STUB_TARGET="$target" YOKE_CARGO_SLOT_DIR="$tmp/slots$n"
  mkdir -p "$debug/build/app" "$debug/incremental"; : > "$debug/.cargo-build-lock"
}
aged() { # folder days: everything in it was last written and read that long ago
  find "$1" -exec touch -h -t "$(date -v-"$2"d +%Y%m%d%H%M)" {} +
}
data() { dd if=/dev/zero of="$1" bs=1048576 count=3 2>/dev/null; }
unit() { # digit days [source]: a compiled piece named by 16 of that digit
  local d; d="$debug/build/${package:-app}/$(printf '%016d' 0 | tr 0 "$1")"
  mkdir -p "$d/out" "$d/fingerprint"; echo done > "$d/fingerprint/lib-app"; data "$d/out/libapp.rlib"
  printf '%s: %s\n\n%s:\n' "$d/out/libapp.rlib" "${3:-src/lib.rs}" "${3:-src/lib.rs}" > "$d/out/app.d"
  aged "$d" "$2"
}
incremental() { mkdir -p "$debug/incremental/app-$1/s-1"; data "$debug/incremental/app-$1/s-1/dep-graph.bin"; aged "$debug/incremental/app-$1" "$2"; }
left() { (cd "$debug" && ls -d build/*/* incremental/* 2>/dev/null | sed -E 's/([0-9a-f])[0-9a-f]{15}$/\1/' | paste -sd' ' -); }

fresh; unit 1 5; incremental aaa 4; unit 2 3; unit 3 2; incremental bbb 1
out=$(prune)
expect "the output unused longest goes first, compiled and incremental alike" "build/app/3 incremental/app-bbb" "$(left)"
expect "and it says what it removed" yes "$(echo "$out" | grep -q 'cargo-prune: removed 0 object files of replaced builds and 3 old outputs' && echo yes)"
expect "the slots are given back" "" "$(ls "$YOKE_CARGO_SLOT_DIR")"
expect "nothing is left half-removed" "" "$(ls -d "$debug/.pruned" 2>/dev/null)"

fresh; unit 1 5; unit 2 4; unit 3 3
expect "a folder under the limit is left alone, quietly" "|build/app/1 build/app/2 build/app/3" "$(prune)|$(left)"
unit 4 2
expect "YOKE_CARGO_MAX_GIB raises the limit" "|build/app/1 build/app/2 build/app/3 build/app/4" "$(YOKE_CARGO_MAX_GIB=1 prune)|$(left)"
expect "YOKE_CARGO_MAX_GIB=0 turns it off" "|build/app/1 build/app/2 build/app/3 build/app/4" "$(YOKE_CARGO_MAX_GIB=0 prune)|$(left)"
out=$(YOKE_CARGO_MAX_GIB=60G prune)
expect "a limit that isn't a number says so and removes nothing" "yes|build/app/1 build/app/2 build/app/3 build/app/4" "$(echo "$out" | grep -q 'YOKE_CARGO_MAX_GIB=60G is not a number' && echo yes)|$(left)"
STUB_EXIT=7 prune >/dev/null; st=$?
expect "the exit status is still cargo's" "7|build/app/3 build/app/4" "$st|$(left)"

fresh; unit 1 9; unit 2 8; unit 3 7; unit 4 6
touch -a "$debug/build/app/1111111111111111/fingerprint/lib-app" # as cargo's reading it does
touch -a -t "$(date -v-1H +%Y%m%d%H%M)" "$debug/build/app/1111111111111111/fingerprint/lib-app"
touch -a "$debug/build/app/2222222222222222/out/app.d" # as cargo-warm.py's does
prune >/dev/null
expect "a build that found output fresh counts as use, and reading its .d file doesn't" "build/app/1 build/app/4" "$(left)"

# A file that keeps a name elsewhere frees nothing.
fresh; unit 1 9; unit 2 8; unit 3 7; unit 4 6; ln "$debug/build/app/1111111111111111/out/libapp.rlib" "$debug/app"
prune >/dev/null
expect "removing goes on until the space is really free" "build/app/4" "$(left)"

fresh; unit 1 9; unit 2 8; unit 3 7; unit 4 6; ln "$debug/build/app/1111111111111111/out/libapp.rlib" "$debug/build/app/1111111111111111/out/again"
aged "$debug/build/app/1111111111111111" 9; prune >/dev/null
expect "a file with both names in one output is free when that goes" "build/app/3 build/app/4" "$(left)"
fresh; unit 1 8; unit 2 0; unit 3 7; unit 4 6; incremental aaa 9
ln "$debug/incremental/app-aaa/s-1/dep-graph.bin" "$debug/build/app/2222222222222222/out/app.a.1111111.rcgu.o"
sleep 0.1; touch "$debug/build/app/2222222222222222/fingerprint/invoked.timestamp"; prune >/dev/null
expect "a replaced object that keeps a name in incremental/ is free when that goes" "build/app/2 build/app/4" "$(left)"

# Checkouts share an output, and each rebuild leaves the objects of the one before.
fresh; unit 1 9; unit 2 0; now="$debug/build/app/2222222222222222"
data "$now/out/app.a.1111111.rcgu.o"; data "$now/out/app.a.2222222.rcgu.o"; data "$now/out/notes.o"
sleep 0.1; touch "$now/fingerprint/invoked.timestamp"; sleep 0.1; data "$now/out/app.a.3333333.rcgu.o"
aged "$debug/build/app/1111111111111111" 9; touch -t "$(date -v-9d +%Y%m%d%H%M)" "$now/out/app.a.3333333.rcgu.o"
out=$(YOKE_CARGO_MAX_GIB=0.014 prune) # 18 MiB held; 12 left without the replaced objects, over four fifths of 14.3
expect "objects of replaced builds go from output in use a moment ago" "app.a.3333333.rcgu.o app.d libapp.rlib notes.o" "$(ls "$now/out" | paste -sd' ' -)"
expect "and it counts them" yes "$(echo "$out" | grep -q 'removed 2 object files of replaced builds and 1 old outputs' && echo yes)"
fresh; unit 1 9; unit 2 0; now="$debug/build/app/2222222222222222"
data "$now/out/app.a.1111111.rcgu.o"; data "$now/out/app.a.2222222.rcgu.o"; sleep 0.1; touch "$now/fingerprint/invoked.timestamp"
exec 8< "$now/out/libapp.rlib"; prune >/dev/null
expect "but not from output a process has open" "build/app/2 4" "$(left) $(ls "$now/out" | wc -l | tr -d ' ')"
exec 8<&-; unit 1 9; prune >/dev/null
expect "and when that is enough, no whole output goes" "build/app/1 build/app/2 2" "$(left) $(ls "$now/out" | wc -l | tr -d ' ')"

fresh; unit 1 0; unit 2 0; unit 3 0; unit 4 0
out=$(prune)
expect "output used in the last ten minutes stays, even over the limit" "build/app/1 build/app/2 build/app/3 build/app/4" "$(left)"
expect "and it says the folder is still over" yes "$(echo "$out" | grep -q 'is still over its 0.01 GiB limit' && echo yes)"

# rustc hard-links its objects from incremental/ into build/.
fresh; unit 1 5; unit 2 4; incremental aaa 3
for i in 1 2; do ln "$debug/incremental/app-aaa/s-1/dep-graph.bin" "$debug/build/app/$(printf '%016d' 0 | tr 0 $i)/out/object.o"; done
expect "a file with several names counts once" "|build/app/1 build/app/2 incremental/app-aaa" "$(prune)|$(left)"

fresh; unit 1 9 "$CARGO_HOME/registry/src/index/app-1.0/src/lib.rs"; package=other unit 2 9; unit 3 5; unit 4 4
prune >/dev/null
expect "third-party crates stay, one with our name included" "build/app/1 build/other/2" "$(left)"

# Everything that isn't cargo's output, or isn't in the folder, is as it was. Links lead out of it.
fresh; out="$tmp/t$n/outside"; mkdir -p "$out/build" "$target/release/build/app/1111111111111111" "$target/tool/debug/incremental/tool-abc" \
  "$debug/build/app/notes" "$debug/incremental/my notes"
for d in "$out" "$out/build" "$target/release/build/app/1111111111111111" "$target/tool/debug/incremental/tool-abc" "$debug/build/app/notes" "$debug/incremental/my notes"; do data "$d/keep"; done
data "$debug/app"
unit 1 9; unit 2 8; ln -s "$out" "$debug/build/app/1111111111111111/out/linked"
ln -s "$out" "$debug/build/app/3333333333333333"; ln -s "$out" "$debug/incremental/app-linked"
aged "$tmp/t$n" 9
everything() { find "$tmp/t$n" \( -path "$debug/build/app/[12]*" -o -name .cargo-build-lock \) -prune -o \( -type f -o -type l \) -exec stat -f '%N %z %m %Y' {} + | sort; }
before=$(everything)
prune >/dev/null
expect "only cargo's own output goes, never what a link leads to" "same|build/app/3 build/app/notes" "$([ "$before" = "$(everything)" ] && echo same)|$(cd "$debug" && ls -d build/app/* | sed -E 's/([0-9a-f])[0-9a-f]{15}$/\1/' | paste -sd' ' -)"
fresh; unit 1 9; unit 2 9; unit 3 9; unit 4 9; mkdir "$tmp/t$n/outside"; mv "$debug/build/app" "$tmp/t$n/outside/app"; ln -s "$tmp/t$n/outside/app" "$debug/build/app"
incremental aaa 1; incremental bbb 1; incremental ccc 1; incremental ddd 1
prune >/dev/null
expect "a linked package folder isn't entered" 4 "$(ls "$tmp/t$n/outside/app" | wc -l | tr -d ' ')"
fresh; unit 1 9; unit 2 8; unit 3 7; unit 4 6; rm "$debug/.cargo-build-lock"
prune >/dev/null
expect "a folder cargo never built in is left alone" "build/app/1 build/app/2 build/app/3 build/app/4" "$(left)"

fresh; unit 1 9; unit 2 8; unit 3 7; unit 4 6; unit 5 5
exec 8< "$debug/build/app/1111111111111111/out/libapp.rlib"
ln "$debug/build/app/2222222222222222/out/libapp.rlib" "$debug/app"; exec 9< "$debug/app"
(cd "$debug/build/app/3333333333333333/out" && exec sleep 60) & inside=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do /usr/sbin/lsof -a -p $inside -d cwd 2>/dev/null | grep -q 3333 && break; sleep 0.2; done
prune >/dev/null
expect "output a process has open stays, by its other name and as its folder too" "build/app/1 build/app/2 build/app/3" "$(left)"
exec 8<&- 9<&-; kill $inside; wait $inside 2>/dev/null

# lsof may give either name of a file that has two, so its number is checked as well.
out=$(python3 - "$(dirname "$script")/cargo-prune.py" "$debug/build/app/2222222222222222" <<'EOS'
import importlib.util, os, pathlib, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("cargo_prune", sys.argv[1])
prune = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prune)
output = prune.Output(pathlib.Path(sys.argv[2]))
print(prune.busy(output, set(), {os.stat(f"{sys.argv[2]}/out/libapp.rlib").st_ino}), prune.busy(output, set(), {0}))
EOS
)
expect "a file open under a name outside its output is found by its number" "True False" "$out"

# A test run holds its slot, but not cargo's lock.
hold() { mkdir -p "$YOKE_CARGO_SLOT_DIR/0"; sleep "$1" & holder=$!; printf '%s\n%s\ntests\n' "$holder" "$(ps -o lstart= -p $holder)" > "$YOKE_CARGO_SLOT_DIR/0/owner"; }
all="build/app/1 build/app/2 build/app/3 build/app/4"
fresh; unit 1 9; unit 2 8; unit 3 7; unit 4 6; hold 60
out=$(prune)
expect "while another build holds a slot, nothing goes" "yes|$all" "$(echo "$out" | grep -q 'left the build folder as it is: other builds are running' && echo yes)|$(left)"
expect "and only that build's slot is still taken" 0 "$(ls "$YOKE_CARGO_SLOT_DIR")"
kill $holder; wait $holder 2>/dev/null; hold 3
YOKE_CARGO_PRUNE_WAIT=30 prune >/dev/null
expect "it waits for that build to finish" "build/app/3 build/app/4" "$(left)"
for i in 1 2 3 4 5; do unit $i 5; done; rm -rf "${YOKE_CARGO_SLOT_DIR:?}"; hold 4; mkdir "$tmp/queued"
YOKE_CARGO_PRUNE_WAIT=30 prune > "$tmp/pruned" & pruner=$!
until [ -f "$YOKE_CARGO_SLOT_DIR/.prune" ]; do sleep 0.1; done
for i in 1 2 3 4 5 6; do YOKE_SLOT_DIR="$YOKE_CARGO_SLOT_DIR" YOKE_SLOTS=2 bash "$(dirname "$script")/slot.sh" -- sh -c "sleep 1; ls '$debug/build/app' | wc -l > '$tmp/queued/$i'" 2>/dev/null & done
wait $pruner
expect "it gets a slot ahead of the builds already queueing" "0 2" "$(ls "$tmp/queued" | wc -l | tr -d ' ') $(ls "$debug/build/app" | wc -l | tr -d ' ')"
kill $(jobs -p) 2>/dev/null; wait 2>/dev/null

fresh; unit 1 9; unit 2 8; unit 3 7; unit 4 6; mkdir -p "$YOKE_CARGO_SLOT_DIR"
sleep 60 & holder=$!
mkdir "$YOKE_CARGO_SLOT_DIR/5"; printf '%s\n%s\ntests\n' "$holder" "$(ps -o lstart= -p $holder)" > "$YOKE_CARGO_SLOT_DIR/5/owner"
prune >/dev/null
expect "a build given a higher cap counts too" "$all" "$(left)"
kill $holder; wait $holder 2>/dev/null

fresh; unit 1 9; unit 2 8; unit 3 7; unit 4 6
mkdir -p "$tmp/bin"; ln -sf /bin/sleep "$tmp/bin/cargo"; "$tmp/bin/cargo" 60 & bare=$!
sleep 0.5
out=$(unset YOKE_CARGO_PS; prune)
expect "a cargo running outside the slots stops it" "yes|$all" "$(echo "$out" | grep -Eq "outside the build slots \(pid (.*, )?$bare[,)]" && echo yes)|$(left)"
kill $bare; wait $bare 2>/dev/null

python3 -c 'import fcntl, sys, time; f = open(sys.argv[1], "a"); fcntl.flock(f, fcntl.LOCK_EX); print("locked", flush=True); time.sleep(60)' "$debug/.cargo-build-lock" > "$tmp/locked" & locker=$!
until [ -s "$tmp/locked" ]; do sleep 0.1; done
out=$(prune)
expect "cargo's own lock stops it" "yes|$all" "$(echo "$out" | grep -q 'a cargo is building in it' && echo yes)|$(left)"
kill $locker; wait $locker 2>/dev/null

mkdir "$debug/.pruned"; data "$debug/.pruned/half"
prune >/dev/null
expect "what an interrupted run left goes" "|build/app/3 build/app/4" "$(ls -d "$debug/.pruned" 2>/dev/null)|$(left)"

# The real cargo: a test binary that is running stays, and what went is built again.
fresh; crate="$tmp/crate"; mkdir -p "$crate/src" "$crate/tests"; cd "$crate" || exit 1
printf '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[workspace]\n' > Cargo.toml
echo 'pub fn one() -> u8 { 1 }' > src/lib.rs
echo '#[test] fn waits() { assert_eq!(app::one(), 1); while !std::path::Path::new(&std::env::var("GO").unwrap()).exists() { std::thread::sleep(std::time::Duration::from_millis(50)); } }' > tests/slow.rs
export GO="$tmp/go" CARGO_TARGET_DIR="$tmp/real" CARGO_TERM_COLOR=never; debug="$CARGO_TARGET_DIR/debug"
binary=$(cargo test --no-run 2>&1 | sed -nE 's/.*Executable tests\/slow.rs \((.*)\)/\1/p')
"$binary" > "$tmp/ran" 2>&1 & running=$!
sleep 1; aged "$debug" 3
YOKE_CARGO_MAX_GIB=0.00001 bash "$script" metadata --no-deps --format-version=1 >/dev/null 2>&1
expect "a cargo command that builds nothing removes nothing" yes "$([ "$(ls -d "$debug"/build/app/* | wc -l)" -gt 1 ] && echo yes)"
YOKE_CARGO="$tmp/no-build"; cat > "$YOKE_CARGO" <<'EOS'
#!/usr/bin/env bash
[ "$1" != metadata ] || exec cargo "$@"
EOS
chmod +x "$YOKE_CARGO"; export YOKE_CARGO
YOKE_CARGO_MAX_GIB=0.00001 bash "$script" build >/dev/null 2>&1
expect "a running test binary stays, and the rest goes" "$(dirname "$(dirname "$binary")")" "$(ls -d "$debug"/build/app/*)"
touch "$GO"; wait $running
expect "and it finishes" 0 "$?"
only_prune=$YOKE_CARGO; unset YOKE_CARGO
bash "$script" test > "$tmp/ran" 2>&1; st=$?
expect "the next build makes what went again" "0|yes" "$st|$(grep -q 'waits ... ok' "$tmp/ran" && echo yes)"

for i in 2 3 4 5; do echo "pub fn one() -> u8 { $i / $i }" > src/lib.rs; cargo test --no-run >/dev/null 2>&1; done
objects() { find "$debug/build" -name '*.rcgu.o' | wc -l | tr -d ' '; }
many=$(objects); binary=$(cargo test --no-run 2>&1 | sed -nE 's/.*Executable tests\/slow.rs \((.*)\)/\1/p')
out=$(YOKE_CARGO="$only_prune" YOKE_CARGO_MAX_GIB=0.00001 bash "$script" build 2>&1)
expect "rebuilds leave objects that go" yes "$([ "$(objects)" -lt "$many" ] && [ "$(objects)" -gt 0 ] && echo "$out" | grep -Eq 'removed [1-9][0-9]* object files of replaced builds and 0 old' && echo yes || echo "no: $many, now $(objects): $out")"
expect "and cargo builds nothing again without them" "" "$(cargo test --no-run 2>&1 | grep Compiling)"
missing=$(nm -ap "$binary" | awk '$5 == "OSO" {print $6}' | sed 's/(.*//' | grep 'rcgu.o$' | while IFS= read -r o; do [ -e "$o" ] || echo "$o"; done)
expect "nor is an object missing that the binary names for debugging" "" "$missing"

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
echo "all passed"
