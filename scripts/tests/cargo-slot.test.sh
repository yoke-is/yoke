#!/usr/bin/env bash
# Tests for scripts/cargo-slot.sh, the machine-wide limit on cargo builds. A stub stands in for
# cargo, and each test uses its own slot folder under a throwaway directory.
# Run: bash scripts/tests/cargo-slot.test.sh
set -uo pipefail
script="$(cd "$(dirname "$0")/../.." && pwd)/scripts/cargo-slot.sh"
slot="$(cd "$(dirname "$0")/../.." && pwd)/scripts/slot.sh"
tmp="$(cd "$(mktemp -d)" && pwd -P)"; trap 'kill $(jobs -p) 2>/dev/null; rm -rf "$tmp"' EXIT
unset CI YOKE_SLOTS YOKE_SLOT_DIR YOKE_SLOT_HELD YOKE_SLOT_TIMEOUT YOKE_CARGO_SLOTS YOKE_CARGO_SLOT_DIR \
  YOKE_CARGO_LOAD CARGO_BUILD_JOBS RUST_TEST_THREADS YOKE_CARGO_FREE_GB
# The disk floor has its own tests below; the rest run whatever this machine has free.
export YOKE_CARGO_MIN_FREE_GB=0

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

# Below the free-space floor a build refuses before taking a slot or running cargo; other commands,
# and a build with room, go ahead.
fresh
out=$(YOKE_CARGO_MIN_FREE_GB=20 YOKE_CARGO_FREE_GB=5 bash "$script" test 2>&1); st=$?
expect "under the floor a build refuses, says why" "75|yes|no" "$st|$(echo "$out" | grep -q 'only 5 GiB free on the volume this build writes to, and a build needs 20' && echo yes)|$(echo "$out" | grep -q '^args:' && echo yes || echo no)"
expect "and takes no slot" "" "$(ls -A "$YOKE_CARGO_SLOT_DIR" 2>/dev/null)"
fresh
out=$(YOKE_CARGO_MIN_FREE_GB=20 YOKE_CARGO_FREE_GB=5 bash "$script" metadata 2>/dev/null)
expect "a command that builds nothing still runs" "args: metadata" "$(echo "$out" | head -1)"
fresh
out=$(YOKE_CARGO_MIN_FREE_GB=20 YOKE_CARGO_FREE_GB=20 bash "$script" build 2>/dev/null)
expect "at the floor a build runs" "args: build" "$(echo "$out" | head -1)"
fresh
out=$(env -u YOKE_CARGO_MIN_FREE_GB YOKE_CARGO_FREE_GB=19 bash "$script" clippy 2>&1); st=$?
expect "the floor defaults to 20 GiB" "75" "$st"
fresh
out=$(YOKE_CARGO_MIN_FREE_GB=0 YOKE_CARGO_FREE_GB=1 bash "$script" check 2>/dev/null)
expect "YOKE_CARGO_MIN_FREE_GB=0 turns the check off" "args: check" "$(echo "$out" | head -1)"
fresh
YOKE_CARGO_MIN_FREE_GB=20 YOKE_CARGO_FREE_GB=5 bash "$script" +stable t >/dev/null 2>&1; st=$?
expect "a toolchain and an alias don't slip past it" 75 "$st"
fresh
out=$(YOKE_CARGO_MIN_FREE_GB=20GB YOKE_CARGO_FREE_GB=5 bash "$script" build 2>&1); st=$?
expect "a floor that isn't a number falls back to 20, and says so" "75|yes" "$st|$(echo "$out" | grep -q 'not a whole number' && echo yes)"
out=$(env -u YOKE_CARGO_SLOT_DIR HOME="$tmp/home" CI=1 YOKE_CARGO_MIN_FREE_GB=20 YOKE_CARGO_FREE_GB=1 bash "$script" test 2>/dev/null)
expect "CI's own path runs without the check" "args: test" "$(echo "$out" | head -1)"
# The real df: its fourth column read in KiB, for the folder CARGO_TARGET_DIR's nearest existing
# parent; output it can't read skips the check.
mkdir -p "$tmp/dfbin" "$tmp/target-parent"
cat > "$tmp/dfbin/df" <<'EOF2'
#!/bin/sh
echo "$2" > "$DF_SEEN"
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n%s\n' "$DF_LINE"
EOF2
chmod +x "$tmp/dfbin/df"
fresh
DF_SEEN="$tmp/df-seen" DF_LINE='/dev/disk 100 90 10485760 99% /' PATH="$tmp/dfbin:$PATH" CARGO_TARGET_DIR="$tmp/target-parent/not-yet" YOKE_CARGO_MIN_FREE_GB=20 bash "$script" build >/dev/null 2>&1; st=$?
expect "df's KiB read as 10 GiB, on the target's existing parent" "75|$tmp/target-parent" "$st|$(cat "$tmp/df-seen")"
fresh
out=$(DF_SEEN=/dev/null DF_LINE='garbled' PATH="$tmp/dfbin:$PATH" YOKE_CARGO_MIN_FREE_GB=20 bash "$script" build 2>/dev/null)
expect "df output it can't read skips the check" "args: build" "$(echo "$out" | head -1)"

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
echo "all passed"
