#!/usr/bin/env bash
# Tests for scripts/cargo-prune.py through scripts/cargo-slot.sh: a build folder over its limit
# loses the object files of replaced builds, and nothing else: no whole output, nothing in use,
# nothing of a build that didn't finish, nothing outside the folder. A stub stands in for cargo and
# the folders are made here, except in the last tests, which build crates with the real cargo.
# Needs macOS. Run: bash scripts/tests/cargo-prune.test.sh
set -uo pipefail
script="$(cd "$(dirname "$0")/../.." && pwd)/scripts/cargo-slot.sh"
tmp="$(cd "$(mktemp -d)" && pwd -P)"; trap 'kill $(jobs -p) 2>/dev/null; rm -rf "${tmp:?}"' EXIT
export YOKE_SLOT_MIN_IDLE=0 # the slots below are given out however busy this Mac is
unset CI YOKE_SLOTS YOKE_SLOT_DIR YOKE_SLOT_HELD YOKE_SLOT_TIMEOUT YOKE_CARGO_SLOTS YOKE_CARGO CARGO_TARGET_DIR \
  CARGO_BUILD_TARGET_DIR CARGO_BUILD_BUILD_DIR RUSTC_WRAPPER
export YOKE_CARGO_WARM_DIR="" YOKE_CARGO_LOAD=0 YOKE_CARGO_MIN_FREE_GIB=0 CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"
# Several tests run the real cargo, which a shell's PATH may leave out though rustup put it here.
export PATH="$CARGO_HOME/bin:$PATH"
command -v cargo > /dev/null || { echo "FAIL cargo is neither on PATH nor in $CARGO_HOME/bin, and several of these tests run it"; exit 1; }
# Other builds on this Mac don't count, except in the test that looks for them.
export YOKE_CARGO_PS="" YOKE_CARGO_PRUNE_WAIT=1 YOKE_CARGO_PRUNE_EVERY=0 YOKE_CARGO_PRUNE_WAIT_EVERY=0
# The real builds below leave objects behind only when they are incremental, which CI's Rust cache turns off.
export CARGO_INCREMENTAL=1
# Room for three of the 3 MiB files made below.
export YOKE_CARGO_MAX_GIB=0.01

failures=0
expect() { # name want got
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; failures=$((failures + 1)); fi
}

stub="$tmp/cargo"
cat > "$stub" <<'EOS'
#!/usr/bin/env bash
if [ "$1" = metadata ]; then
  echo "{\"build_directory\": \"$STUB_TARGET\", \"packages\": [{\"name\": \"${STUB_PACKAGE:-app}\"}]}"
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
unit() { # digit days [source]: a compiled piece named by 16 of that digit, its build finished
  local d; d="$debug/build/${package:-app}/$(printf '%016d' 0 | tr 0 "$1")"
  mkdir -p "$d/out" "$d/fingerprint"; data "$d/out/libapp.rlib"
  printf '%s: %s\n\n%s:\n' "$d/out/libapp.rlib" "${3:-$tmp/src/lib.rs}" "${3:-$tmp/src/lib.rs}" > "$d/out/app.d"
  touch "$d/fingerprint/invoked.timestamp"; sleep 0.1; echo done > "$d/fingerprint/lib-app"
  aged "$d" "$2"
}
at() { echo "$debug/build/${package:-app}/$(printf '%016d' 0 | tr 0 "$1")"; }
# digit count: count objects of builds before the one that last ran, which then finished
replaced() {
  local d i; d=$(at "$1"); for i in $(seq "$2"); do data "$d/out/app.a.$1$i$RANDOM.rcgu.o"; done
  sleep 0.1; touch "$d/fingerprint/invoked.timestamp"; sleep 0.1; touch "$d/fingerprint/lib-app"
}
current() { data "$(at "$1")/out/app.a.$1now.rcgu.o"; } # digit: an object of the build that last ran
objects() { find "$debug" -name '*.rcgu.o' | wc -l | tr -d ' '; }
left() { (cd "$debug" && ls -d build/*/* incremental/* 2>/dev/null | sed -E 's/([0-9a-f])[0-9a-f]{15}$/\1/' | paste -sd' ' -); }

fresh; unit 1 5; replaced 1 2
expect "a folder under the limit is left alone, quietly" "|2" "$(prune)|$(objects)"
unit 2 4; replaced 2 2; current 2
out=$(prune)
expect "over it, the objects of replaced builds go, and nothing else" "1|build/app/1 build/app/2|libapp.rlib libapp.rlib" "$(objects)|$(left)|$(ls "$debug"/build/app/*/out/libapp.rlib | xargs -n1 basename | paste -sd' ' -)"
expect "the object of the build that last ran stays" yes "$([ -f "$(at 2)/out/app.a.2now.rcgu.o" ] && echo yes)"
expect "and it says what it removed" yes "$(echo "$out" | grep -q 'cargo-prune: removed 4 object files of replaced builds' && echo yes)"
expect "the slots are given back" "" "$(ls "$YOKE_CARGO_SLOT_DIR")"

over() { fresh; unit 1 5; replaced 1 2; unit 2 4; replaced 2 2; } # 18 MiB, 12 of it replaced objects
over
expect "YOKE_CARGO_MAX_GIB raises the limit" "|4" "$(YOKE_CARGO_MAX_GIB=1 prune)|$(objects)"
expect "YOKE_CARGO_MAX_GIB=0 turns it off" "|4" "$(YOKE_CARGO_MAX_GIB=0 prune)|$(objects)"
out=$(YOKE_CARGO_MAX_GIB=60G prune)
expect "a limit that isn't a number says so and removes nothing" "yes|4" "$(echo "$out" | grep -q 'YOKE_CARGO_MAX_GIB=60G is not a number' && echo yes)|$(objects)"
STUB_EXIT=7 prune >/dev/null; st=$?
expect "the exit status is still cargo's" "7|0" "$st|$(objects)"

# A build that failed, or still runs: it started after the last good binary but wrote no fingerprint,
# and that binary names the objects before it for its debug info.
fresh; unit 1 5; unit 2 4; d=$(at 2); data "$d/out/app.a.1.rcgu.o"; data "$d/out/app.a.2.rcgu.o"; sleep 0.1; touch "$d/fingerprint/invoked.timestamp"
sleep 0.1; echo error > "$d/fingerprint/output-lib-app"; echo dep > "$d/fingerprint/dep-lib-app" # cargo writes these after a failed build too
out=$(prune)
expect "the objects stay while the newest build didn't finish" "2|yes" "$(objects)|$(echo "$out" | grep -q 'is still over its 0.01 GiB limit' && echo yes)"

: > "$d/fingerprint/lib-app" # cargo empties it before it compiles anything, and stops there if what the unit needs fails
expect "and while cargo has only emptied its fingerprint" 2 "$(prune >/dev/null; objects)"
echo done > "$d/fingerprint/lib-app"
expect "a full pass that could remove nothing holds off the next, though it left that output out" "|2" "$(YOKE_CARGO_PRUNE_EVERY=3600 prune)|$(objects)"
expect "and then they go, the build having finished" "0" "$(prune >/dev/null; objects)"

# Only a full pass holds off the next, for YOKE_CARGO_PRUNE_EVERY, and not one that removed some and left some out.
fresh; for i in 1 2 3 4; do unit $i 5; done
out=$(YOKE_CARGO_PRUNE_EVERY=3600 prune); replaced 1 2
expect "a full pass that leaves the folder over its limit says so" yes "$(echo "$out" | grep -q 'is still over its 0.01 GiB limit' && echo yes)"
expect "and holds off the next" "|2" "$(YOKE_CARGO_PRUNE_EVERY=3600 prune)|$(objects)"
touch -t "$(date -v-2H +%Y%m%d%H%M)" "$debug/.pruned-over"
expect "until its time is up" "0" "$(YOKE_CARGO_PRUNE_EVERY=3600 prune >/dev/null; objects)"
replaced 1 2; touch -t "$(date -v+2y +%Y%m%d%H%M)" "$debug/.pruned-over"
expect "a mark from the future doesn't hold it off" "0" "$(YOKE_CARGO_PRUNE_EVERY=3600 prune >/dev/null; objects)"
over; exec 8< "$(at 1)/out/libapp.rlib"; YOKE_CARGO_PRUNE_EVERY=3600 prune >/dev/null; left_out=$(objects); exec 8<&-
expect "a pass that removed some objects and left out others, in use, is tried again soon" "2|0" "$left_out|$(YOKE_CARGO_PRUNE_EVERY=3600 prune >/dev/null; objects)"
over; YOKE_CARGO_PRUNE_EVERY=3600 prune >/dev/null; unit 3 3; replaced 3 2
expect "a pass that got under the limit doesn't hold off the next" "0" "$(YOKE_CARGO_PRUNE_EVERY=3600 prune >/dev/null; objects)"
over; YOKE_CARGO_PRUNE_EVERY=3600 YOKE_CARGO_MAX_GIB=1 prune >/dev/null; touch "$debug/.pruned-over"; YOKE_CARGO_MAX_GIB=1 prune >/dev/null
expect "nor does a stale mark on a folder now under its limit" "0" "$(YOKE_CARGO_PRUNE_EVERY=3600 prune >/dev/null; objects)"

over; exec 8< "$(at 1)/out/libapp.rlib"; prune >/dev/null
expect "an output a process has open keeps its objects" "2" "$(objects)"
exec 8<&-
over; ln "$(at 2)/out/libapp.rlib" "$debug/app"; exec 9< "$debug/app"; prune >/dev/null
expect "by its other name too" "2" "$(objects)"
exec 9<&-
over; (cd "$(at 1)/out" && exec sleep 60) & inside=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do /usr/sbin/lsof -a -p $inside -d cwd 2>/dev/null | grep -q 1111 && break; sleep 0.2; done
prune >/dev/null
expect "and as a process's folder" "2" "$(objects)"
kill $inside; wait $inside 2>/dev/null

# rustc hard-links its objects from incremental/ into build/: a name that stays there frees nothing.
fresh; unit 1 5; unit 2 4; mkdir -p "$debug/incremental/app-aaa/s-1"
for i in 1 2; do data "$debug/incremental/app-aaa/s-1/o$i.o"; ln "$debug/incremental/app-aaa/s-1/o$i.o" "$(at 1)/out/app.a.$i.rcgu.o"; done
d=$(at 1); sleep 0.1; touch "$d/fingerprint/invoked.timestamp"; sleep 0.1; touch "$d/fingerprint/lib-app"; data "$debug/more"
out=$(prune)
expect "a file with several names counts once, and one kept in incremental/ frees nothing" "0|2|yes" "$(objects)|$(ls "$debug/incremental/app-aaa/s-1" | wc -l | tr -d ' ')|$(echo "$out" | grep -q 'now 0.0' && echo "$out" | grep -q 'still over' && echo yes)"

fresh; unit 1 5 "$CARGO_HOME/registry/src/index/app-1.0/src/lib.rs"; replaced 1 2; package=other unit 2 5; package=other replaced 2 2
expect "third-party crates keep theirs, one with our name included" "4" "$(prune >/dev/null; objects)"

# Everything that isn't a replaced object, or isn't in the folder, is as it was. Links lead out of it.
fresh; out="$tmp/t$n/outside"; mkdir -p "$out" "$target/release/build/app/1111111111111111/out" "$debug/build/app/notes"
for d in "$out" "$target/release/build/app/1111111111111111/out" "$debug/build/app/notes"; do data "$d/keep.rcgu.o"; done
unit 1 9; replaced 1 2; ln -s "$out" "$(at 1)/out/linked"; ln -s "$out" "$debug/build/app/3333333333333333"
aged "$out" 9
everything() { find "$tmp/t$n" -name '*.rcgu.o' -path "$(at 1)/*" -prune -o \( -type f -o -type l \) -exec stat -f '%N %z %m %Y' {} + | sort; }
before=$(everything)
prune >/dev/null
expect "only replaced objects go, never what a link leads to" "same|0" "$([ "$before" = "$(everything)" ] && echo same)|$(find "$(at 1)" -name '*.rcgu.o' | wc -l | tr -d ' ')"
fresh; unit 1 9; replaced 1 4; mkdir "$tmp/t$n/outside"; mv "$debug/build/app" "$tmp/t$n/outside/app"; ln -s "$tmp/t$n/outside/app" "$debug/build/app"
prune >/dev/null
expect "a linked package folder isn't entered" 4 "$(find "$tmp/t$n/outside/app" -name '*.rcgu.o' | wc -l | tr -d ' ')"
over; rm "$debug/.cargo-build-lock"
expect "a folder cargo never built in is left alone" "4" "$(prune >/dev/null; objects)"

# lsof may give either name of a file that has two, so its number is checked as well.
fresh; unit 2 5
out=$(python3 - "$(dirname "$script")/cargo-prune.py" "$(at 2)" <<'EOS'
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

over; YOKE_SLOT_MIN_IDLE=15 YOKE_SLOT_IDLE=3 prune >/dev/null
expect "a machine too busy for slot.sh's limit doesn't stop it" 0 "$(objects)"

# A test run holds its slot, but not cargo's lock.
hold() { mkdir -p "$YOKE_CARGO_SLOT_DIR/0"; sleep "$1" & holder=$!; printf '%s\n%s\ntests\n' "$holder" "$(ps -o lstart= -p $holder)" > "$YOKE_CARGO_SLOT_DIR/0/owner"; }
over; hold 60
out=$(prune)
expect "while another build holds a slot, nothing goes" "yes|4" "$(echo "$out" | grep -q 'left the build folder as it is: other builds are running' && echo yes)|$(objects)"
expect "and only that build's slot is still taken" 0 "$(ls "$YOKE_CARGO_SLOT_DIR")"
kill $holder; wait $holder 2>/dev/null; hold 3
YOKE_CARGO_PRUNE_WAIT=30 prune >/dev/null
expect "it waits for that build to finish" 0 "$(objects)"

# This build's cargo starts another build, which queues for a slot before the clearing does.
over; hold 60
queueing="$tmp/queueing-cargo"
cat > "$queueing" <<EOS
#!/usr/bin/env bash
if [ "\$1" != metadata ]; then
  YOKE_SLOT_HELD="" YOKE_SLOT_RETRY=0.1 bash "${script%/*}/slot.sh" -- sh -c "find '$debug' -name '*.rcgu.o' | wc -l | tr -d ' ' > '$tmp/queued-saw'" > /dev/null 2>&1 &
  until [ -n "\$(ls "$YOKE_CARGO_SLOT_DIR.waiting" 2>/dev/null)" ]; do sleep 0.1; done
fi
exec "$stub" "\$@"
EOS
chmod +x "$queueing"
YOKE_CARGO="$queueing" YOKE_CARGO_PRUNE_WAIT=30 bash "$script" build > /dev/null 2>&1 & pruning=$!
for _ in $(seq 200); do [ "$(ls "$YOKE_CARGO_SLOT_DIR.waiting" 2>/dev/null | wc -l)" -eq 2 ] && break; sleep 0.1; done
kill $holder; wait $holder 2>/dev/null; wait $pruning
for _ in $(seq 100); do [ -s "$tmp/queued-saw" ] && break; sleep 0.1; done
expect "the clearing goes ahead of a build already queued" 0 "$(cat "$tmp/queued-saw")"

# A build waits for the slots now and then; between, it clears the folder only if they are free.
over; hold 60; export YOKE_CARGO_PRUNE_EVERY=3600 YOKE_CARGO_PRUNE_WAIT_EVERY=600
out=$(prune)
expect "with a slot busy, a build waits for it" "yes|4" "$(echo "$out" | grep -q 'waiting up to 1s' && echo yes)|$(objects)"
expect "the next one doesn't wait, and says nothing" "|4" "$(YOKE_CARGO_PRUNE_WAIT=30 prune)|$(objects)"
touch -t "$(date -v-11M +%Y%m%d%H%M)" "$YOKE_CARGO_SLOT_DIR/.prune-waited"
expect "a while later one waits again" yes "$(prune | grep -q 'waiting up to 1s' && echo yes)"
kill $holder; wait $holder 2>/dev/null
rm "$YOKE_CARGO_SLOT_DIR/.prune-waited"; out=$(prune)
expect "and a build that finds the slots free clears it at once, without counting as one that waited" "0|no|" "$(objects)|$(echo "$out" | grep -q waiting && echo yes || echo no)|$(ls "$YOKE_CARGO_SLOT_DIR/.prune-waited" 2>/dev/null)"
replaced 1 2; unit 3 3; touch "$YOKE_CARGO_SLOT_DIR/.prune-waited"
expect "nor does another build's recent wait hold it off" "0" "$(prune >/dev/null; objects)"
export YOKE_CARGO_PRUNE_EVERY=0 YOKE_CARGO_PRUNE_WAIT_EVERY=0

over; mkdir -p "$YOKE_CARGO_SLOT_DIR"
sleep 60 & holder=$!
mkdir "$YOKE_CARGO_SLOT_DIR/5"; printf '%s\n%s\ntests\n' "$holder" "$(ps -o lstart= -p $holder)" > "$YOKE_CARGO_SLOT_DIR/5/owner"
prune >/dev/null
expect "a build given a higher cap counts too" 4 "$(objects)"
kill $holder; wait $holder 2>/dev/null

over
mkdir -p "$tmp/bin"; ln -sf /bin/sleep "$tmp/bin/cargo"; "$tmp/bin/cargo" 60 & bare=$!
sleep 0.5
out=$(unset YOKE_CARGO_PS; prune)
expect "a cargo running outside the slots stops it" "yes|4" "$(echo "$out" | grep -Eq "outside the build slots \(pid (.*, )?$bare[,)]" && echo yes)|$(objects)"
kill $bare; wait $bare 2>/dev/null

python3 -c 'import fcntl, sys, time; f = open(sys.argv[1], "a"); fcntl.flock(f, fcntl.LOCK_EX); print("locked", flush=True); time.sleep(60)' "$debug/.cargo-build-lock" > "$tmp/locked" & locker=$!
until [ -s "$tmp/locked" ]; do sleep 0.1; done
out=$(prune)
expect "cargo's own lock stops it" "yes|4" "$(echo "$out" | grep -q 'a cargo is building in it' && echo yes)|$(objects)"
kill $locker; wait $locker 2>/dev/null

printf '#!/bin/sh\nsleep 30\n' > "$tmp/bin/lsof"; chmod +x "$tmp/bin/lsof"
began=$(date +%s); out=$(YOKE_CARGO_LSOF="$tmp/bin/lsof" YOKE_CARGO_LSOF_SECONDS=1 prune)
expect "an lsof that doesn't answer stops it, soon" "yes|4|yes" "$(echo "$out" | grep -q "lsof didn't answer in 1s" && echo yes)|$(objects)|$([ $(($(date +%s) - began)) -lt 20 ] && echo yes)"

# A pass stops when its time is up, and a later one goes on. The clock here moves a second each time it is read.
printf '#!/bin/sh\nsleep 0.2; echo "p$PPID"\n' > "$tmp/bin/quick"; chmod +x "$tmp/bin/quick" # an lsof that finds nothing in use
ticking() { # seconds: one pass that may take that long
  YOKE_CARGO_LSOF="$tmp/bin/quick" YOKE_CARGO_PRUNE_SECONDS=$1 YOKE_CARGO_PRUNE_EVERY=3600 python3 - "$(dirname "$script")/cargo-prune.py" "$stub" 2>&1 <<'EOS'
import importlib.util, itertools, os, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("cargo_prune", sys.argv[1])
prune = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prune)
os.environ.update(YOKE_SLOT_DIR=os.environ["YOKE_CARGO_SLOT_DIR"], YOKE_SLOTS="1")
os.makedirs(os.environ["YOKE_SLOT_DIR"], exist_ok=True)
ticks = itertools.count()
prune.time.monotonic = lambda: next(ticks)
try:
    prune.main([sys.argv[2]])
except prune.Skip as why:
    prune.say(why)
EOS
}
fresh; unit 1 5; unit 2 4; replaced 1 9; replaced 2 9; for i in 3 4 5 6; do unit $i 5; done
out=$(ticking 8); some=$(objects)
expect "a pass stops when its time is up" yes "$([ "$some" -gt 0 ] && [ "$some" -lt 18 ] && echo "$out" | grep -q 'a later build carries on' && echo yes || echo "no: $some left: $out")"
expect "and the next goes on from there, with no hour's wait" "0" "$(YOKE_CARGO_PRUNE_EVERY=3600 prune >/dev/null; objects)"

# Looking through outputs with nothing to remove takes time as well. Passes that each see only a few get to the last.
fresh; for i in 1 2 3 4 5 6 7 8; do unit $i 5; done; unit 9 5; replaced 9 2
out=$(ticking 4)
expect "a pass stops in time though it finds nothing to remove, with no hour's wait" "yes|2|" "$(echo "$out" | grep -q 'a later build carries on' && echo yes)|$(objects)|$(ls "$debug/.pruned-over" 2>/dev/null)"
for _ in 1 2 3 4 5 6; do ticking 4 >/dev/null; done
expect "and those after it reach what it didn't" "0" "$(objects)"
fresh; for i in 1 2 3 4 5 6; do unit $i 5; done; passes=0
until [ -e "$debug/.pruned-over" ] || [ $passes -ge 9 ]; do ticking 4 >/dev/null; passes=$((passes + 1)); done
expect "once they have looked at everything between them, the hour starts" yes "$([ $passes -gt 1 ] && [ $passes -lt 9 ] && echo yes || echo "no: $passes passes")"
fresh; for i in 1 2 3 4 5 6; do unit $i 5; done; replaced 1 2; data "$(at 2)/out/app.a.2.rcgu.o"; sleep 0.1; touch "$(at 2)/fingerprint/invoked.timestamp"
passes=0; while ticking 4 >/dev/null; passes=$((passes + 1)); [ -e "$debug/.prune-next" ] && [ $passes -lt 9 ]; do :; done
expect "unless between them they removed some objects and left others out" "yes|1|" "$([ $passes -gt 1 ] && [ $passes -lt 9 ] && echo yes)|$(objects)|$(ls "$debug/.pruned-over" 2>/dev/null)"
fresh; unit 1 5; replaced 1 2; for i in 1 2 3 4 5 6; do package=zed unit $i 5; done; STUB_PACKAGE=zed ticking 4 >/dev/null
expect "a project doesn't go on from where another one's pass stopped" "yes|0" "$([ -e "$debug/.prune-next" ] && echo yes)|$(prune >/dev/null; objects)"
fresh; for i in 1 2 3 4 5 6; do unit $i 5; done; replaced 1 2; echo nonsense > "$debug/.prune-next"
expect "a place to go on from that can't be read is the start" "0|" "$(prune >/dev/null; objects)|$(ls "$debug/.prune-next" 2>/dev/null)"
fresh; unit 1 5; replaced 1 9; for i in 2 3 4; do unit $i 5; done; ticking 0 >/dev/null
expect "a pass with no time left still gets something done" 8 "$(objects)"
expect "and gives lsof a second" 7 "$(YOKE_CARGO_LSOF="$tmp/bin/quick" YOKE_CARGO_PRUNE_SECONDS=0.1 prune >/dev/null; objects)"

# rustc gives one object several names in an output. Removing one of them makes the others look new.
fresh; unit 1 5; unit 2 5; unit 3 5; d=$(at 1)
for i in 1 2 3; do data "$d/out/app.a.$i.rcgu.o"; for more in b c d; do ln "$d/out/app.a.$i.rcgu.o" "$d/out/app.$more.$i.rcgu.o"; done; done
sleep 0.1; touch "$d/fingerprint/invoked.timestamp"; sleep 0.1; touch "$d/fingerprint/lib-app"
ticking 0 >/dev/null
expect "a pass cut off partway leaves no object with only some of its names gone" "8|4 4" "$(objects)|$(find "$d/out" -name '*.rcgu.o' -exec stat -f '%i %l' {} + | sort -u | cut -d' ' -f2 | paste -sd' ' -)"
expect "so the next, with no build in between, removes the rest" 0 "$(prune >/dev/null; objects)"

# slot.sh gives a slot whose owner can't be read to the next build, so it doesn't count as held.
over; mkdir -p "$YOKE_CARGO_SLOT_DIR/7"; echo 1 > "$YOKE_CARGO_SLOT_DIR/7/owner"; chmod 000 "$YOKE_CARGO_SLOT_DIR/7/owner"
expect "a slot whose owner can't be read doesn't stop it" 0 "$(prune >/dev/null; objects)"

# The folder asked about is the build's: --target-dir outranks a --config, as it does for the build.
mkdir -p "$tmp/ask/src" "$tmp/a \"dir\"/debug" "$tmp/b/debug" "$tmp/ask/rel/debug"; : > "$tmp/ask/src/lib.rs"
printf '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[workspace]\n' > "$tmp/ask/Cargo.toml"
for d in "$tmp/a \"dir\"" "$tmp/b" "$tmp/ask/rel"; do : > "$d/debug/.cargo-build-lock"; done
asked() { (cd "$tmp/ask" && python3 -c '
import importlib.util, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("cargo_prune", sys.argv[1])
prune = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prune)
found = prune.build_folder("cargo", sys.argv[2:])
print(found and found[0])' "$(dirname "$script")/cargo-prune.py" "$@"); }
expect "--config names the folder" "$tmp/b/debug" "$(asked build --config "build.target-dir='$tmp/b'")"
expect "--target-dir outranks it, whatever is in its name" "$tmp/a \"dir\"/debug" "$(asked build --target-dir "$tmp/a \"dir\"" --config "build.target-dir='$tmp/b'")"
expect "and may be relative" "$tmp/ask/rel/debug" "$(asked build --target-dir rel)"

# --dry-run names what a pass would remove, whoever is building, and changes nothing.
all() { find "$tmp/t$n" "$YOKE_CARGO_SLOT_DIR" -exec stat -f '%N %i %z %m %c' {} + 2>/dev/null | sort; }
dry() { YOKE_CARGO="$stub" python3 "$(dirname "$script")/cargo-prune.py" --dry-run "$stub" "$@"; }
over; current 2; hold 60; touch "$debug/.pruned-over"; before=$(all); named=$(dry 2>"$tmp/said" | sort)
expect "--dry-run changes nothing" same "$([ "$before" = "$(all)" ] && echo same)"
expect "and says how much would go" yes "$(grep -q 'would remove 4 object files of replaced builds' "$tmp/said" && grep -q 'nothing was changed' "$tmp/said" && echo yes || cat "$tmp/said")"
kill $holder; wait $holder 2>/dev/null; rm "$debug/.pruned-over"; was=$(find "$debug" -name '*.rcgu.o' | sort); prune >/dev/null
expect "and names just what a pass then removes" "$(comm -23 <(echo "$was") <(find "$debug" -name '*.rcgu.o' | sort))" "$named"
fresh; before=$(all); dry >/dev/null 2>&1
expect "--dry-run leaves a folder with no slots without them" "same|" "$([ "$before" = "$(all)" ] && echo same)|$(ls -d "$YOKE_CARGO_SLOT_DIR" 2>/dev/null)"

expect "a cargo that isn't there is said plainly" "cargo-prune: left the build folder as it is: can't find cargo; put cargo on PATH (it is usually in ~/.cargo/bin)" \
  "$(cd "$tmp" && PATH=/usr/bin:/bin python3 "$(dirname "$script")/cargo-prune.py" --dry-run 2>&1)"

# The real cargo. A test binary built days ago that cargo finds fresh, which doesn't move its access
# time on macOS, is still there when the command that printed its path ends.
fresh; crate="$tmp/crate"; mkdir -p "$crate/src" "$crate/tests"; cd "$crate" || exit 1
printf '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[workspace]\n' > Cargo.toml
echo 'pub fn one() -> u8 { 1 }' > src/lib.rs
echo '#[test] fn waits() { assert_eq!(app::one(), 1); while !std::path::Path::new(&std::env::var("GO").unwrap()).exists() { std::thread::sleep(std::time::Duration::from_millis(50)); } }' > tests/slow.rs
export GO="$tmp/go" CARGO_TARGET_DIR="$tmp/real" CARGO_TERM_COLOR=never; debug="$CARGO_TARGET_DIR/debug"
cargo test --no-run >/dev/null 2>&1; aged "$debug" 3; mine=$(ls -d "$debug"/build/app/* | paste -sd' ' -)
YOKE_CARGO_MAX_GIB=0.00001 bash "$script" metadata --no-deps --format-version=1 >/dev/null 2>&1
expect "a cargo command that builds nothing removes nothing" "$mine" "$(ls -d "$debug"/build/app/* | paste -sd' ' -)"
binary=$(YOKE_CARGO_MAX_GIB=0.00001 bash "$script" test --no-run 2>&1 | sed -nE 's/.*Executable tests\/slow.rs \((.*)\)/\1/p')
expect "a test binary the same command printed is still there" "yes|$mine" "$([ -x "$binary" ] && echo yes)|$(ls -d "$debug"/build/app/* | paste -sd' ' -)"
YOKE_CARGO="$tmp/no-build"; cat > "$YOKE_CARGO" <<'EOS'
#!/usr/bin/env bash
[ "$1" != metadata ] || exec cargo "$@"
EOS
chmod +x "$YOKE_CARGO"; only_prune=$YOKE_CARGO; unset YOKE_CARGO

for i in 2 3 4 5; do echo "pub fn one() -> u8 { $i / $i }" > src/lib.rs; cargo test --no-run >/dev/null 2>&1; done
objects() { find "$debug/build" -name '*.rcgu.o' | wc -l | tr -d ' '; }
many=$(objects); binary=$(cargo test --no-run 2>&1 | sed -nE 's/.*Executable tests\/slow.rs \((.*)\)/\1/p')
out=$(YOKE_CARGO="$only_prune" YOKE_CARGO_MAX_GIB=0.00001 bash "$script" build 2>&1)
expect "rebuilds leave objects that go" yes "$([ "$(objects)" -lt "$many" ] && [ "$(objects)" -gt 0 ] && echo "$out" | grep -Eq 'removed [1-9][0-9]* object files of replaced builds' && echo yes || echo "no: $many, now $(objects): $out")"
expect "and cargo builds nothing again without them" "" "$(cargo test --no-run 2>&1 | grep Compiling)"
missing=$(nm -ap "$binary" | awk '$5 == "OSO" {print $6}' | sed 's/(.*//' | grep 'rcgu.o$' | while IFS= read -r o; do [ -e "$o" ] || echo "$o"; done)
expect "nor is an object missing that the binary names for debugging" "" "$missing"
# The next build fails: the objects of the last good binary, which it names for its debug info, stay.
echo '#[test] fn waits() { assert_eq!(app::one(), 1); }' > tests/slow.rs; cargo test --no-run >/dev/null 2>&1
binary=$(cargo test --no-run 2>&1 | sed -nE 's/.*Executable tests\/slow.rs \((.*)\)/\1/p')
echo '#[test] fn waits() { nope }' > tests/slow.rs; cargo test --no-run >/dev/null 2>&1
YOKE_CARGO="$only_prune" YOKE_CARGO_MAX_GIB=0.00001 bash "$script" build >/dev/null 2>&1
missing=$(nm -ap "$binary" | awk '$5 == "OSO" {print $6}' | sed 's/(.*//' | grep 'rcgu.o$' | while IFS= read -r o; do [ -e "$o" ] || echo "$o"; done)
expect "after a failed build, the last good binary's objects are all there" "" "$missing"
# Then the library fails too. Cargo had emptied the test's fingerprint by then, though it never compiled the test.
echo 'pub fn one() -> u8 { nope }' > src/lib.rs; cargo test --no-run >/dev/null 2>&1
YOKE_CARGO="$only_prune" YOKE_CARGO_MAX_GIB=0.00001 bash "$script" build >/dev/null 2>&1
missing=$(nm -ap "$binary" | awk '$5 == "OSO" {print $6}' | sed 's/(.*//' | grep 'rcgu.o$' | while IFS= read -r o; do [ -e "$o" ] || echo "$o"; done)
expect "and after a second one, in what it depends on" "" "$missing"

# The folder cleared is the one the build used, not the one it was started in.
unset CARGO_TARGET_DIR; for c in here there; do
  mkdir -p "$tmp/$c/src"; printf '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[workspace]\n' > "$tmp/$c/Cargo.toml"
  for t in "$tmp/$c/target" "$tmp/$c/other"; do
    for i in 1 2 3; do echo "pub fn one() -> u8 { $i }" > "$tmp/$c/src/lib.rs"; (cd "$tmp/$c" && cargo build --target-dir "$t" >/dev/null 2>&1); done
  done
done
count() { find "$tmp/$1" -name '*.rcgu.o' | wc -l | tr -d ' '; }
clear() { (cd "$tmp/here" && YOKE_CARGO="$only_prune" YOKE_CARGO_MAX_GIB=0.00001 bash "$script" "$@" >/dev/null 2>&1); }
fewer() { [ "$1" -gt 1 ] && [ "$2" -lt "$1" ] && echo fewer || echo "$1 to $2"; }
h=$(count here); t=$(count there/target); clear test filter -- --manifest-path "$tmp/there/Cargo.toml"
expect "what follows -- is the test binary's, not cargo's" "$t" "$(count there/target)"
h=$(count here); t=$(count there); clear run x --target-dir "$tmp/there/target"
expect "cargo run may be passing it to the program, so nothing goes" "$h|$t" "$(count here)|$(count there)"
t=$(count there/target); clear build --manifest-path "$tmp/there/Cargo.toml"
expect "--manifest-path: that project's folder is cleared, and not this one" "fewer|$h" "$(fewer "$t" "$(count there/target)")|$(count here)"
t=$(count there/other); clear build --manifest-path="$tmp/there/Cargo.toml" --target-dir="$tmp/there/other"
expect "--target-dir: that folder" "fewer|$h" "$(fewer "$t" "$(count there/other)")|$(count here)"
t=$(count here/other); clear build --target-dir other
expect "or one named from the folder the build ran in" fewer "$(fewer "$t" "$(count here/other)")"

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
echo "all passed"
