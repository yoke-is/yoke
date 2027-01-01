#!/usr/bin/env bash
# Tests for scripts/cargo-slot.sh, the machine-wide limit on cargo builds. A stub stands in for
# cargo, and each test uses its own slot folder under a throwaway directory.
# Run: bash scripts/tests/cargo-slot.test.sh
set -uo pipefail
script="$(cd "$(dirname "$0")/../.." && pwd)/scripts/cargo-slot.sh"
slot="$(cd "$(dirname "$0")/../.." && pwd)/scripts/slot.sh"
tmp="$(cd "$(mktemp -d)" && pwd -P)"; trap 'kill $(jobs -p) 2>/dev/null; rm -rf "$tmp"' EXIT
export YOKE_SLOT_MIN_IDLE=0 YOKE_SLOT_RETRY=1 # the caps below hold however busy this Mac is
unset CI YOKE_SLOTS YOKE_SLOT_DIR YOKE_SLOT_HELD YOKE_CARGO_SLOT_HELD YOKE_CARGO_SLOT_OWNER YOKE_SLOT_TIMEOUT YOKE_CARGO_SLOTS YOKE_CARGO_SLOT_DIR \
  YOKE_CARGO_LOAD CARGO_BUILD_JOBS RUST_TEST_THREADS YOKE_CARGO_MIN_FREE_GIB CARGO_TARGET_DIR GIT_CONFIG_GLOBAL

failures=0
expect() { # name want got
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; failures=$((failures + 1)); fi
}
n=0
fresh() { n=$((n + 1)); export YOKE_CARGO_SLOT_DIR="$tmp/slots$n"; }

# The stub cargo: prints its arguments and the build settings it got, and with STUB_DIR set,
# records the most builds it saw running at once.
stub="$tmp/cargo"
cat > "$stub" <<'EOF'
#!/usr/bin/env bash
echo "args: $*"
echo "jobs: ${CARGO_BUILD_JOBS:-unset} threads: ${RUST_TEST_THREADS:-unset}"
[ -z "${STUB_POOL:-}" ] || echo "pool: $YOKE_SLOT_DIR $YOKE_SLOTS held by $YOKE_SLOT_HELD"
[ -z "${STUB_GIT:-}" ] || echo "git config: ${GIT_CONFIG_GLOBAL:-default}"
# With STUB_TEMP set, it leaves a write-protected folder in the temp folder it got, as some tests do.
if [ -n "${STUB_TEMP:-}" ]; then
  mkdir -p "$TMPDIR/.tmpX/shut"; touch "$TMPDIR/.tmpX/shut/file"; chmod 500 "$TMPDIR/.tmpX/shut"
  echo "metrics off: ${BD_DISABLE_METRICS:-no}"
  echo "$TMPDIR" > "$STUB_TEMP"; sleep "${STUB_SLEEP:-0}"
fi
if [ -n "${STUB_DIR:-}" ]; then
  touch "$STUB_DIR/in.$$"
  now=$(ls "$STUB_DIR" | grep -c '^in\.')
  echo "$now" >> "$STUB_DIR/seen"
  sleep 2
  rm -f "$STUB_DIR/in.$$"
fi
# With STUB_NESTED set, cargo asks slot.sh for a slot itself, as a build script might.
[ -z "${STUB_NESTED:-}" ] || bash "$STUB_NESTED" -- echo nested-ran
exit "${STUB_EXIT:-0}"
EOF
chmod +x "$stub"
export YOKE_CARGO="$stub" YOKE_CARGO_WARM_DIR="" # cargo-warm.test.sh covers the warm copy
export YOKE_CARGO_MAX_GIB=0 # cargo-prune.test.sh covers the size limit
# Plenty of free disk, so the floor tests below are the only ones a full runner disk can change.
export YOKE_CARGO_FREE_KIB=$((1000 * 1048576))
export YOKE_BUILD_HOLD="$tmp/hold" # Not this Mac's own.
most() { sort -n "$1/seen" | tail -1; }

fresh
out=$(STUB_EXIT=5 bash "$script" clippy --all-targets -- -D warnings 2> "$tmp/err"); st=$?
expect "cargo gets the arguments as given" "args: clippy --all-targets -- -D warnings" "$(echo "$out" | head -1)"
expect "the exit status is cargo's" 5 "$st"
expect "jobs and test threads default to 4" "jobs: 4 threads: 4" "$(echo "$out" | sed -n 2p)"
expect "the slot is given back afterwards" "" "$(ls "$YOKE_CARGO_SLOT_DIR")"

fresh
out=$(CARGO_BUILD_JOBS=2 RUST_TEST_THREADS=1 bash "$script" test 2>/dev/null)
expect "settings the caller chose are kept" "jobs: 2 threads: 1" "$(echo "$out" | sed -n 2p)"

# A caller that holds a slot for several builds: they share it, even with every slot taken, and still
# check the disk. A caller that is gone shares nothing.
fresh; export YOKE_CARGO_SLOTS=1
mkfifo "$tmp/hold-in"
YOKE_SLOT_HELD=$$ bash "$script" --hold --label "a list" < "$tmp/hold-in" > "$tmp/hold-out" 2>&1 & holder=$!
exec 9> "$tmp/hold-in"
for _ in $(seq 100); do grep -q held "$tmp/hold-out" && break; sleep 0.1; done
expect "a held slot is a cargo slot, also for a caller with a general one" "a list" "$(sed -n 3p "$YOKE_CARGO_SLOT_DIR/0/owner" 2>/dev/null)"
out=$(YOKE_CARGO_SLOT_HELD=$holder YOKE_SLOT_TIMEOUT=0 bash "$script" test one 2>&1)
expect "a build shares its caller's slot" "args: test one|jobs: 4 threads: 4" "$(echo "$out" | paste -sd '|' -)"
# cargo-prune.py goes by these: whose slot is this build's own, and which others to wait for.
expect "a build that shares a slot sees the cargo pool and its holder" \
  "pool: $YOKE_CARGO_SLOT_DIR 1 held by $(head -1 "$YOKE_CARGO_SLOT_DIR/0/owner")" \
  "$(STUB_POOL=1 YOKE_SLOT_DIR=/elsewhere YOKE_CARGO_SLOT_HELD=$holder bash "$script" test one 2>/dev/null | grep '^pool')"
YOKE_CARGO_SLOT_HELD=$holder YOKE_CARGO_FREE_KIB=0 bash "$script" test one > /dev/null 2>&1
expect "a build that shares a slot still checks the disk" 28 "$?"
out=$(YOKE_CARGO_SLOT_HELD=999999 YOKE_SLOT_TIMEOUT=0 bash "$script" test one 2>&1)
expect "a caller that is gone shares nothing" 1 "$(echo "$out" | grep -c 'no slot came free')"
exec 9>&-; wait "$holder"
expect "the held slot is given back when the caller closes it" "" "$(ls "$YOKE_CARGO_SLOT_DIR")"

# Work wrapped in a cargo slot whose own builds use this script too: they share the slot, and say so.
fresh
printf '#!/bin/bash\nYOKE_CARGO=%q YOKE_SLOT_TIMEOUT=0 exec bash %q test one\n' "$stub" "$script" > "$tmp/wrapped"; chmod +x "$tmp/wrapped"
out=$(YOKE_CARGO="$tmp/wrapped" bash "$script" build 2>&1)
expect "a build started inside a cargo slot shares it" "1 0 1" \
  "$(echo "$out" | grep -c '^args: test one') $(echo "$out" | grep -c 'no slot came free') $(echo "$out" | grep -c 'shares that one')"
out=$(YOKE_SLOT_DIR="$YOKE_CARGO_SLOT_DIR" bash "$slot" -- "$tmp/wrapped" 2>&1)
expect "also when slot.sh gave out the cargo slot" "1 0" "$(echo "$out" | grep -c 'shares that one') $(echo "$out" | grep -c 'no slot came free')"
# As scripts/mutate-list.py does under a slot: take one with --hold, and point the builds at that holder.
cat > "$tmp/list" <<EOF
#!/bin/bash
YOKE_SLOT_TIMEOUT=0 bash "$script" --hold < /dev/null 2>&1
sleep 30 & holder=\$!
YOKE_SLOT_HELD=\$holder YOKE_CARGO_SLOT_HELD=\$holder STUB_POOL=1 "$tmp/wrapped" 2>&1
echo "slot 0: \$(head -1 "$YOKE_CARGO_SLOT_DIR/0/owner")"
kill \$holder
EOF
chmod +x "$tmp/list"
out=$(YOKE_CARGO="$tmp/list" bash "$script" build 2>&1)
expect "--hold inside a cargo slot shares it too" "1 0" "$(echo "$out" | grep -c '^held$') $(echo "$out" | grep -c 'no slot came free')"
expect "and builds under that holder still see who has the slot" "$(echo "$out" | sed -n 's/^slot 0: //p')" "$(echo "$out" | sed -n 's/^pool: .* held by //p')"
: > "$tmp/hold-out"
YOKE_SLOT_DIR="$YOKE_CARGO_SLOT_DIR" bash "$slot" --hold < "$tmp/hold-in" > "$tmp/hold-out" 2>&1 & holder=$!
exec 9> "$tmp/hold-in"
for _ in $(seq 100); do grep -q held "$tmp/hold-out" && break; sleep 0.1; done
out=$(YOKE_SLOT_DIR="$tmp/general" bash "$slot" -- "$tmp/wrapped" 2>&1)
expect "a general slot doesn't stand in for a cargo one" "0 1" "$(echo "$out" | grep -c 'shares that one') $(echo "$out" | grep -c 'no slot came free')"
exec 9>&-; wait "$holder"
# A slot left behind by a process that is gone, whose PID another process has now.
sleep 60 & reused=$!
for how in "test one" --hold; do
  fresh; mkdir -p "$YOKE_CARGO_SLOT_DIR/0"
  printf '%s\nThu Jan  1 00:00:00 1970\nold build\n' "$reused" > "$YOKE_CARGO_SLOT_DIR/0/owner"
  out=$(YOKE_CARGO_SLOT_OWNER=$reused YOKE_SLOT_TIMEOUT=0 bash "$script" $how < /dev/null 2>&1)
  expect "$how doesn't share a slot whose PID went to another process" "1 0 0 " \
    "$(echo "$out" | grep -cE '^(args: test one|held)$') $(echo "$out" | grep -c 'shares that one') $(echo "$out" | grep -c 'no slot came free') $(ls "$YOKE_CARGO_SLOT_DIR")"
done
kill $reused; wait $reused 2>/dev/null
unset YOKE_CARGO_SLOTS

# With every slot held and the disk full, fmt still runs at once.
fresh; mkdir -p "$YOKE_CARGO_SLOT_DIR/0"
sleep 30 & live=$!
printf '%s\n%s\ncargo build (somewhere)\n' "$live" "$(ps -o lstart= -p $live)" > "$YOKE_CARGO_SLOT_DIR/0/owner"
for cmd in "fmt --check" "+stable fmt"; do
  # shellcheck disable=SC2086 # one word per argument
  out=$(YOKE_CARGO_SLOTS=1 YOKE_SLOT_TIMEOUT=2 YOKE_CARGO_FREE_KIB=1 STUB_EXIT=1 bash "$script" $cmd 2>&1); st=$?
  expect "'$cmd' takes no slot, and its exit status is cargo's" "args: $cmd|jobs: unset threads: unset|1" "$(echo "$out" | paste -sd'|' -)|$st"
done
kill $live 2>/dev/null; wait $live 2>/dev/null

# Which global git config cargo sees, for each command.
gitconfig() { STUB_GIT=1 bash "$script" "$@" 2>/dev/null | sed -n 's/^git config: //p'; }
fresh
expect "tests don't get the person's global git config" /dev/null "$(gitconfig test --lib)"
expect "nor with a toolchain and the short form" /dev/null "$(gitconfig +stable t)"
expect "a git config the caller chose is kept" "$tmp/mine" "$(GIT_CONFIG_GLOBAL="$tmp/mine" gitconfig test)"
expect "a build keeps the person's" default "$(gitconfig build)"

# What a test run leaves in its temp folder goes with it, whether it ends or is stopped.
fresh; mkdir "$tmp/T"
temp() { TMPDIR="$tmp/T/" STUB_TEMP="$tmp/temp" STUB_EXIT=5 bash "$script" "$@" 2>/dev/null; }
out=$(temp +stable test --lib); st=$?
expect "a test run leaves nothing in the temp folder" "" "$(ls -A "$tmp/T")"
expect "it had one of its own there, and its status is cargo's" "$tmp/T 5" "$(dirname "$(cat "$tmp/temp")") $st"
expect "bd sends no usage from tests" "metrics off: 1" "$(echo "$out" | grep metrics)"
rm "$tmp/temp"; set -m
STUB_SLEEP=30 temp test > /dev/null & run=$!
set +m
for _ in $(seq 200); do [ -s "$tmp/temp" ] && break; sleep 0.05; done
kill -TERM -- "-$run"; wait "$run" 2>/dev/null
for _ in $(seq 100); do [ -z "$(ls -A "$tmp/T")" ] && break; sleep 0.05; done
expect "nor does one that is stopped" "yes " "$([ -s "$tmp/temp" ] && echo yes) $(ls -A "$tmp/T")"
temp build > /dev/null
expect "a build keeps the caller's temp folder" "$tmp/T/" "$(cat "$tmp/temp")"
chmod -R u+w "$tmp/T"

fresh; d="$tmp/default"; mkdir -p "$d"
for i in 1 2 3 4; do STUB_DIR="$d" bash "$script" build >/dev/null 2>&1 & done; wait
expect "by default two builds run at once, never more" 2 "$(most "$d")"

fresh; d="$tmp/one"; mkdir -p "$d"
for i in 1 2 3; do YOKE_CARGO_SLOTS=1 STUB_DIR="$d" bash "$script" build >/dev/null 2>&1 & done; wait
expect "YOKE_CARGO_SLOTS=1: builds never overlap" 1 "$(most "$d")"

# Under scripts/slot.sh the general slot is held, but the cargo cap still applies.
fresh; d="$tmp/nested"; mkdir -p "$d"
for i in 1 2 3; do
  YOKE_SLOT_DIR="$tmp/general" YOKE_SLOTS=3 YOKE_CARGO_SLOTS=1 STUB_DIR="$d" \
    bash "$slot" -- bash "$script" build >/dev/null 2>&1 &
done; wait
expect "inside scripts/slot.sh the cargo cap still holds" 1 "$(most "$d")"

# On a busy machine, with a build in cargo slot 0: one started under a general slot takes slot 1 at
# once, since waiting would keep the general pool shut too. One started by itself waits.
for under in yes no; do
  fresh; mkdir -p "$YOKE_CARGO_SLOT_DIR/0"
  sleep 60 & live=$!
  printf '%s\n%s\ncargo build (somewhere)\n' "$live" "$(ps -o lstart= -p $live)" > "$YOKE_CARGO_SLOT_DIR/0/owner"
  set -- bash "$script" build; [ $under = no ] || set -- bash "$slot" -- "$@"
  out=$(YOKE_SLOT_DIR="$tmp/general$n" YOKE_SLOT_MIN_IDLE=15 YOKE_SLOT_IDLE=3 YOKE_SLOT_TIMEOUT=2 "$@" 2>&1)
  ran=$(echo "$out" | grep -c '^args: build'); waited=$(echo "$out" | grep -c 'one at a time')
  expect "on a busy machine, a build under slot.sh ($under) runs, and waits only by itself" "1 $([ $under = yes ] && echo 0 || echo 1)" "$ran $waited"
  kill $live 2>/dev/null; wait $live 2>/dev/null
done

fresh
s=$(date +%s)
out=$(YOKE_CARGO_SLOTS=1 YOKE_SLOT_TIMEOUT=20 STUB_NESTED="$slot" bash "$script" build 2>/dev/null)
took=$(( $(date +%s) - s ))
expect "slot.sh asked from inside cargo runs its work" nested-ran "$(echo "$out" | grep -o nested-ran)"
expect "and doesn't wait on the cargo pool" yes "$([ "$took" -lt 10 ] && echo yes || echo "no, ${took}s")"

fresh; mkdir -p "$YOKE_CARGO_SLOT_DIR/0"
sleep 30 & live=$!
printf '%s\n%s\ncargo build (somewhere)\n' "$live" "$(ps -o lstart= -p $live)" > "$YOKE_CARGO_SLOT_DIR/0/owner"
out=$(bash "$script" --status)
expect "--status names the cargo cap and its holders" "slots: 2 in $YOKE_CARGO_SLOT_DIR|  0: pid $live cargo build (somewhere)" "$(echo "$out" | paste -sd'|' -)"
kill $live 2>/dev/null; wait $live 2>/dev/null

fresh
YOKE_CARGO_LOAD=90 bash "$script" check >/dev/null 2> "$tmp/err"
expect "a load above the core count is noted" yes "$(grep -Eq 'cargo-slot: machine load was 90 on [0-9]+ cores' "$tmp/err" && echo yes)"
YOKE_CARGO_LOAD=0 bash "$script" check >/dev/null 2> "$tmp/err"
expect "a calm machine gets no note" "" "$(cat "$tmp/err")"

mkdir -p "$tmp/home"
out=$(env -u YOKE_CARGO_SLOT_DIR HOME="$tmp/home" CI=1 bash "$script" --status)
expect "--status works on CI too" "slots: 2 in $tmp/home/.cache/yoke/cargo-slots" "$out"
out=$(env -u YOKE_CARGO_SLOT_DIR HOME="$tmp/home" CI=1 bash "$script" test 2>/dev/null)
expect "CI runs cargo unchanged" "jobs: unset threads: unset" "$(echo "$out" | sed -n 2p)"
expect "CI takes no slot" "" "$(ls -A "$tmp/home")"
fresh
out=$(CI=1 bash "$script" test 2>/dev/null)
expect "CI with YOKE_CARGO_SLOT_DIR set still caps builds" "jobs: 4 threads: 4" "$(echo "$out" | sed -n 2p)"

# A non-login shell may not have ~/.cargo/bin on PATH: cargo there is found, and none anywhere fails at once.
mkdir -p "$tmp/rusty/.cargo/bin" "$tmp/bare"; cp "$stub" "$tmp/rusty/.cargo/bin/cargo"
fresh
out=$(env -u YOKE_CARGO HOME="$tmp/rusty" PATH=/usr/bin:/bin bash "$script" metadata 2>/dev/null); st=$?
expect "cargo in ~/.cargo/bin runs when PATH lacks it" "args: metadata|0" "$(echo "$out" | head -1)|$st"
fresh
out=$(env -u YOKE_CARGO HOME="$tmp/bare" PATH=/usr/bin:/bin bash "$script" metadata 2>&1); st=$?
expect "no cargo anywhere fails at once, with the hint" "127|yes" "$st|$(echo "$out" | grep -q 'cargo-slot: cargo is not on PATH or in ~/.cargo/bin' && echo yes)"
expect "and takes no slot" "" "$(ls -A "$YOKE_CARGO_SLOT_DIR" 2>/dev/null)"

# A build refuses before taking a slot while the disk is under the free-space floor.
fresh
out=$(YOKE_CARGO_FREE_KIB=$((5 * 1048576)) bash "$script" test 2>&1); st=$?
expect "a build under the 20 GiB floor refuses with exit 28" "28|yes" "$st|$(echo "$out" | grep -q 'cargo-slot: only 5 GiB free' && echo yes)"
expect "and never runs cargo" "" "$(echo "$out" | grep '^args:')"
expect "and takes no slot" "" "$(ls -A "$YOKE_CARGO_SLOT_DIR" 2>/dev/null)"
out=$(YOKE_CARGO_FREE_KIB=$((25 * 1048576)) bash "$script" test 2>/dev/null); st=$?
expect "a build above the floor runs" "args: test|0" "$(echo "$out" | head -1)|$st"
out=$(YOKE_CARGO_MIN_FREE_GIB=0 YOKE_CARGO_FREE_KIB=1 bash "$script" build 2>/dev/null)
expect "YOKE_CARGO_MIN_FREE_GIB=0 turns the check off" "args: build" "$(echo "$out" | head -1)"
out=$(YOKE_CARGO_FREE_KIB=1 bash "$script" metadata 2>/dev/null)
expect "a command that builds nothing isn't checked" "args: metadata" "$(echo "$out" | head -1)"
out=$(YOKE_CARGO_FREE_KIB=unreadable bash "$script" build 2>/dev/null)
expect "an unreadable reading doesn't block" "args: build" "$(echo "$out" | head -1)"
out=$(YOKE_CARGO_LOAD=0 YOKE_CARGO_FREE_KIB= bash "$script" build 2>&1)
expect "an empty reading doesn't block, quietly" "args: build|jobs: 4 threads: 4" "$(echo "$out" | paste -sd'|' -)"
out=$(YOKE_CARGO_MIN_FREE_GIB=20G YOKE_CARGO_FREE_KIB=1 bash "$script" build 2>&1)
expect "a floor that isn't a number says so and doesn't block" "yes|yes" "$(echo "$out" | grep -q 'YOKE_CARGO_MIN_FREE_GIB=20G is not a whole number' && echo yes)|$(echo "$out" | grep -q '^args: build' && echo yes)"
# A stand-in df: a device name with spaces, 3 GiB available, and the path it was asked about.
mkdir -p "$tmp/fakebin" "$tmp/target-parent"
cat > "$tmp/fakebin/df" <<EOS
#!/bin/sh
echo "\$2" > "$tmp/df-asked"
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
echo "map auto home 100000000 96854528 3145728 97% /Volumes/My Disk"
EOS
chmod +x "$tmp/fakebin/df"
out=$(env -u YOKE_CARGO_FREE_KIB PATH="$tmp/fakebin:$PATH" CARGO_TARGET_DIR="$tmp/target-parent/not-yet" bash "$script" build 2>&1); st=$?
expect "df's Available is read past a device name with spaces" "28|yes" "$st|$(echo "$out" | grep -q 'only 3 GiB free' && echo yes)"
expect "a target dir not made yet is measured on its parent's disk" "$tmp/target-parent" "$(cat "$tmp/df-asked")"
out=$(YOKE_CARGO_MIN_FREE_GIB=08 YOKE_CARGO_FREE_KIB=$((5 * 1048576)) bash "$script" build 2>&1); st=$?
expect "a zero-padded floor reads as decimal" "28|yes" "$st|$(echo "$out" | grep -q 'under the 8 GiB' && echo yes)"
for cmd in "+nightly build" t c; do
  out=$(YOKE_CARGO_FREE_KIB=1 bash "$script" $cmd 2>/dev/null); st=$?
  expect "cargo $cmd is checked too" 28 "$st"
done
out=$(env -u YOKE_CARGO_FREE_KIB YOKE_CARGO_MIN_FREE_GIB=999999999 bash "$script" check 2>&1); st=$?
expect "the real disk reading is used when none is given" "28|yes" "$st|$(echo "$out" | grep -Eq 'cargo-slot: only [0-9]+ GiB free on the disk holding' && echo yes)"

# Unset, the floor is 1% of a big disk: 50 GiB free of 10,000 GiB is under its 100.
out=$(YOKE_CARGO_SIZE_KIB=$((10000 * 1048576)) YOKE_CARGO_FREE_KIB=$((50 * 1048576)) bash "$script" build 2>&1); st=$?
expect "a big disk's floor is 1% of it" "28|yes" "$st|$(echo "$out" | grep -q 'under the 100 GiB' && echo yes)"
out=$(YOKE_CARGO_SIZE_KIB=$((500 * 1048576)) YOKE_CARGO_FREE_KIB=$((19 * 1048576)) bash "$script" build 2>&1); st=$?
expect "a small disk keeps the 20 GiB floor" "28|yes" "$st|$(echo "$out" | grep -q 'under the 20 GiB' && echo yes)"
out=$(YOKE_CARGO_MIN_FREE_GIB=30 YOKE_CARGO_SIZE_KIB=$((10000 * 1048576)) YOKE_CARGO_FREE_KIB=$((50 * 1048576)) bash "$script" build 2>/dev/null)
expect "a floor that was set wins over the 1%" "args: build" "$(echo "$out" | head -1)"
# The disk fills while a build waits for its slot: a stand-in df reports 500 GiB free of 1,000 at
# the first reading and 2 GiB after, so the check once the slot is held refuses it.
cat > "$tmp/fakebin/df" <<EOS
#!/bin/sh
n=\$(cat "$tmp/df-count" 2>/dev/null || echo 0); echo \$((n + 1)) > "$tmp/df-count"
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
if [ "\$n" -eq 0 ]; then echo "/dev/disk1 1048576000 524288000 524288000 50% /"; else echo "/dev/disk1 1048576000 1046478848 2097152 99% /"; fi
EOS
fresh
out=$(env -u YOKE_CARGO_FREE_KIB PATH="$tmp/fakebin:$PATH" bash "$script" test 2>&1); st=$?
expect "a disk that fills during the slot wait refuses once the slot is held" "28|yes|2" "$st|$(echo "$out" | grep -q 'only 2 GiB free' && echo yes)|$(cat "$tmp/df-count")"
expect "and never runs cargo" "" "$(echo "$out" | grep '^args:')"
expect "and gives the slot back" "" "$(ls -A "$YOKE_CARGO_SLOT_DIR" 2>/dev/null)"

# On hold, a whole suite is refused at once and says why; a named test and a build still run.
echo "battery at 40%; the lead lifts it" > "$YOKE_BUILD_HOLD"; fresh
held() { bash "$script" "$@" > "$tmp/out" 2> "$tmp/err"; echo "$? $(grep -c '^args:' "$tmp/out")"; }
F="--features dev-tools,update-e2e"
for whole in "test" "+stable t" "test $F" "test --lib $F -- --quiet" "test $F -- --test-threads 1 --skip slow" "test $F --test node_e2e" "test --test=node_e2e"; do
  # shellcheck disable=SC2086 # one word per argument
  expect "on hold, '$whole' is refused" "75 0" "$(held $whole)"
done
expect "with the reason" yes "$(held test >/dev/null; grep -q 'battery at 40%; the lead lifts it' "$tmp/err" && echo yes)"
for part in "test $F yoked::tests::one" "test --lib $F -- --quiet --exact a::b" "test $F --test files" "test --test node_e2e joins" "test joins --test node_e2e" "test --no-run --test node_e2e" "test -p yoke-redact" "test --no-run $F" "build" "clippy --all-targets" "check --quiet"; do
  # shellcheck disable=SC2086
  expect "on hold, '$part' still runs" "0 1" "$(held $part)"
done
expect "an empty YOKE_BUILD_HOLD turns it off" "0 1" "$(YOKE_BUILD_HOLD="" held test)"
rm "$YOKE_BUILD_HOLD"
expect "lifting it lets the whole suite run" "0 1" "$(held test)"
# The hold is set while a run waits for a slot.
fresh; mkdir -p "$tmp/busy"
soon() { for _ in $(seq 600); do "$@" 2>/dev/null && return; sleep 0.05; done; echo "FAIL not within 30 s: $*"; failures=$((failures + 1)); }
YOKE_SLOT_DIR="$YOKE_CARGO_SLOT_DIR" YOKE_SLOTS=1 bash "$slot" -- bash -c 'until [ -e "$1" ]; do sleep 0.05; done' - "$tmp/busy/done" & busy=$!
soon test -e "$YOKE_CARGO_SLOT_DIR/0/owner"
YOKE_CARGO_SLOTS=1 bash "$script" test > "$tmp/out" 2> "$tmp/err" & waiting=$!
soon grep -q waiting "$tmp/err"
echo late > "$YOKE_BUILD_HOLD"; touch "$tmp/busy/done"; wait "$busy"; wait "$waiting"
expect "a hold set during the slot wait refuses the run" "75 0" "$? $(grep -c '^args:' "$tmp/out")"
rm "$YOKE_BUILD_HOLD"

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
echo "all passed"
