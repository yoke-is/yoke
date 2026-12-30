#!/usr/bin/env bash
# Tests for scripts/slot.sh, the machine-wide limit on heavy work. Each test uses its own slot
# folder under a throwaway directory.
# Run: bash scripts/tests/slot.test.sh
set -uo pipefail
slot="$(cd "$(dirname "$0")/../.." && pwd)/scripts/slot.sh"
tmp="$(cd "$(mktemp -d)" && pwd -P)"; trap 'kill $(jobs -p) 2>/dev/null; rm -rf "$tmp"' EXIT
unset CI YOKE_SLOTS YOKE_SLOT_TIMEOUT

failures=0
expect() { # name want got
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; failures=$((failures + 1)); fi
}
n=0
fresh() { n=$((n + 1)); export YOKE_SLOT_DIR="$tmp/slots$n"; }
# A job that notes when another job was inside at the same time.
job() { printf '[ -e %s/in ] && echo x >> %s/overlap; touch %s/in; sleep 1; rm -f %s/in' "$1" "$1" "$1" "$1"; }
started() { ps -o lstart= -p "$1"; }

fresh
bash "$slot" -- sh -c 'exit 7' 2> "$tmp/err"
expect "the exit status is the command's" 7 $?
expect "a run that didn't wait says nothing" "" "$(cat "$tmp/err")"
expect "the slot is given back afterwards" "" "$(ls "$YOKE_SLOT_DIR")"

fresh
expect "a command given without -- runs under a slot" 0 "$(bash "$slot" ls "$YOKE_SLOT_DIR" 2>&1)"
bash "$slot" --label tests sh -c 'exit 7' 2> "$tmp/err"
expect "and keeps its own options, after a label too" 7 $?
bash "$slot" --lable tests -- true 2> "$tmp/err"
expect "a misspelled option is still refused" "2 slot.sh: unknown option --lable" "$? $(cat "$tmp/err")"
bash "$slot" --hold true < /dev/null > /dev/null 2> "$tmp/err"
expect "--hold still refuses a command, which it would never run" 2 $?

fresh; d="$tmp/one"; mkdir -p "$d"
for i in 1 2 3; do YOKE_SLOTS=1 bash "$slot" -- sh -c "$(job "$d")" 2>/dev/null & done; wait
expect "one slot: three jobs never overlap" "" "$(cat "$d/overlap" 2>/dev/null)"

fresh; d="$tmp/three"; mkdir -p "$d"
for i in 1 2 3; do YOKE_SLOTS=3 bash "$slot" -- sh -c "$(job "$d")" & done; wait
expect "three slots: the same jobs do overlap" yes "$([ -s "$d/overlap" ] && echo yes)"

fresh; mkdir -p "$YOKE_SLOT_DIR/0"
sh -c 'exit 0' & dead=$!; wait $dead
printf '%s\nlong gone\ngone\n' "$dead" > "$YOKE_SLOT_DIR/0/owner"
s=$(date +%s); YOKE_SLOTS=1 YOKE_SLOT_TIMEOUT=20 bash "$slot" -- true
expect "a slot whose holder died is taken back at once" yes "$([ $(( $(date +%s) - s )) -lt 5 ] && echo yes)"

fresh; mkdir -p "$YOKE_SLOT_DIR/0"
sleep 30 & live=$!
printf '%s\n%s\nbusy\n' "$live" "$(started $live)" > "$YOKE_SLOT_DIR/0/owner"
s=$(date +%s); YOKE_SLOTS=1 YOKE_SLOT_TIMEOUT=2 bash "$slot" -- sh -c 'exit 3' 2> "$tmp/err"
st=$?; waited=$(( $(date +%s) - s ))
expect "a waiter says it is waiting" yes "$(grep -q 'slots are busy' "$tmp/err" && echo yes)"
expect "a timed-out waiter says the work runs without a slot" yes "$(grep -Eq 'no slot came free in [0-9]+s; running anyway' "$tmp/err" && echo yes)"
expect "a full pool runs the command anyway after the timeout" 3 "$st"
expect "and waited for the timeout first" yes "$([ "$waited" -ge 2 ] && [ "$waited" -lt 10 ] && echo yes)"
expect "a live holder's slot is left alone" "$live" "$(head -1 "$YOKE_SLOT_DIR/0/owner")"
kill $live 2>/dev/null; wait $live 2>/dev/null

fresh; mkdir -p "$YOKE_SLOT_DIR/0"
sleep 30 & live=$!
printf '%s\n%s\nbusy\n' "$live" "$(started $live)" > "$YOKE_SLOT_DIR/0/owner"
: > "$tmp/err"; YOKE_SLOTS=1 YOKE_SLOT_TIMEOUT=10 bash "$slot" -- true 2> "$tmp/err" & waiter=$!
# The holder goes only once the waiter has said it is waiting, so a slow start can't skip the wait.
for _ in $(seq 100); do grep -q 'slots are busy' "$tmp/err" && break; sleep 0.1; done
kill $live 2>/dev/null; wait $live 2>/dev/null; wait $waiter
expect "a waiter that gets a slot says how long it waited before starting" yes "$(grep -Eq 'got a slot after [0-9]+s; starting' "$tmp/err" && echo yes)"

fresh; mkfifo "$tmp/in$n"
YOKE_SLOTS=1 bash "$slot" --hold --label vitest < "$tmp/in$n" > "$tmp/out$n" & holder=$!
exec 3> "$tmp/in$n"
for _ in $(seq 50); do [ -s "$tmp/out$n" ] && break; sleep 0.1; done
expect "--hold says when it holds a slot" held "$(cat "$tmp/out$n")"
expect "--hold keeps the slot while stdin is open" vitest "$(sed -n 3p "$YOKE_SLOT_DIR/0/owner")"
exec 3>&-; wait $holder
expect "--hold gives the slot back when stdin closes" "" "$(ls "$YOKE_SLOT_DIR")"

fresh; mkfifo "$tmp/in$n"
YOKE_SLOTS=1 bash "$slot" --hold < "$tmp/in$n" > /dev/null & holder=$!
exec 3> "$tmp/in$n"
for _ in $(seq 50); do [ -f "$YOKE_SLOT_DIR/0/owner" ] && break; sleep 0.1; done
for _ in $(seq 50); do readers=$(pgrep -P $holder) && break; sleep 0.1; done
expect "--hold reads its stdin in a child" yes "$([ -n "$readers" ] && echo yes)"
kill -TERM $holder; for _ in $(seq 30); do [ -z "$(ls "$YOKE_SLOT_DIR")" ] && break; sleep 0.1; done
expect "a stopped --hold gives its slot back with stdin still open" "" "$(ls "$YOKE_SLOT_DIR")"
sleep 0.3; expect "and leaves no reader of its stdin behind" "" "$(for r in $readers; do kill -0 "$r" 2>/dev/null && echo "$r"; done)"
exec 3>&-; wait $holder 2>/dev/null

fresh
YOKE_SLOTS=1 bash "$slot" -- sh -c "echo \$\$ > $tmp/work; exec sleep 30" & runner=$!
for _ in $(seq 50); do [ -s "$tmp/work" ] && break; sleep 0.1; done
# As when a whole process group is stopped (Ctrl-C, or killing an agent's tree).
s=$(date +%s); kill -TERM $runner "$(cat "$tmp/work")"; wait $runner 2>/dev/null
expect "a stopped run gives its slot back at once" "yes " "$([ $(( $(date +%s) - s )) -lt 5 ] && echo yes) $(ls "$YOKE_SLOT_DIR")"

fresh
s=$(date +%s); YOKE_SLOTS=1 YOKE_SLOT_TIMEOUT=20 bash "$slot" -- bash "$slot" -- true
expect "work under a slot that asks again uses the same slot" yes "$([ $(( $(date +%s) - s )) -lt 5 ] && echo yes)"
fresh; mkdir -p "$YOKE_SLOT_DIR/0"
sleep 30 & live=$!
printf '%s\n%s\nbusy\n' "$live" "$(started $live)" > "$YOKE_SLOT_DIR/0/owner"
s=$(date +%s); YOKE_SLOTS=1 YOKE_SLOT_TIMEOUT=2 bash "$slot" -- bash "$slot" -- true 2>/dev/null
expect "after a timeout, nested work doesn't wait again" yes "$([ $(( $(date +%s) - s )) -lt 4 ] && echo yes)"
kill $live 2>/dev/null; wait $live 2>/dev/null

fresh
sh -c 'exit 0' & gone=$!; wait $gone
expect "a marker left by a finished holder is ignored: the work takes a slot" 0 "$(YOKE_SLOT_HELD=$gone bash "$slot" -- ls "$YOKE_SLOT_DIR")"

fresh; mkdir -p "$YOKE_SLOT_DIR"; chmod 500 "$YOKE_SLOT_DIR"
s=$(date +%s); YOKE_SLOT_TIMEOUT=20 bash "$slot" -- sh -c 'exit 4'
st=$?; expect "an unwritable slot folder runs the work at once" "4 yes" "$st $([ $(( $(date +%s) - s )) -lt 5 ] && echo yes)"
chmod 700 "$YOKE_SLOT_DIR"

fresh
expect "the command keeps its stdin" hi "$(echo hi | bash "$slot" -- cat)"

unset YOKE_SLOT_DIR
HOME="$tmp/home" CI=1 bash "$slot" -- true
expect "CI skips slots when no slot folder is set" "" "$(ls -A "$tmp/home" 2>/dev/null)"

[ "$failures" -eq 0 ] && echo "all slot tests passed" || { echo "$failures slot test(s) failed"; exit 1; }
