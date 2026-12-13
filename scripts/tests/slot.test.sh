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
bash "$slot" -- sh -c 'exit 7'
expect "the exit status is the command's" 7 $?
expect "the slot is given back afterwards" "" "$(ls "$YOKE_SLOT_DIR")"

fresh; d="$tmp/one"; mkdir -p "$d"
for i in 1 2 3; do YOKE_SLOTS=1 bash "$slot" -- sh -c "$(job "$d")" & done; wait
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
s=$(date +%s); YOKE_SLOTS=1 YOKE_SLOT_TIMEOUT=2 bash "$slot" -- sh -c 'exit 3'
st=$?; waited=$(( $(date +%s) - s ))
expect "a full pool runs the command anyway after the timeout" 3 "$st"
expect "and waited for the timeout first" yes "$([ "$waited" -ge 2 ] && [ "$waited" -lt 10 ] && echo yes)"
expect "a live holder's slot is left alone" "$live" "$(head -1 "$YOKE_SLOT_DIR/0/owner")"
kill $live 2>/dev/null; wait $live 2>/dev/null

fresh; mkfifo "$tmp/in$n"
YOKE_SLOTS=1 bash "$slot" --hold --label vitest < "$tmp/in$n" > "$tmp/out$n" & holder=$!
exec 3> "$tmp/in$n"
for _ in $(seq 50); do [ -s "$tmp/out$n" ] && break; sleep 0.1; done
expect "--hold says when it holds a slot" held "$(cat "$tmp/out$n")"
expect "--hold keeps the slot while stdin is open" vitest "$(sed -n 3p "$YOKE_SLOT_DIR/0/owner")"
exec 3>&-; wait $holder
expect "--hold gives the slot back when stdin closes" "" "$(ls "$YOKE_SLOT_DIR")"

fresh
YOKE_SLOTS=1 bash "$slot" -- sh -c "echo \$\$ > $tmp/work; exec sleep 30" & runner=$!
for _ in $(seq 50); do [ -f "$YOKE_SLOT_DIR/0/owner" ] && break; sleep 0.1; done
s=$(date +%s); kill -TERM $runner; wait $runner 2>/dev/null
expect "a stopped run gives its slot back at once" "yes " "$([ $(( $(date +%s) - s )) -lt 5 ] && echo yes) $(ls "$YOKE_SLOT_DIR")"
sleep 0.5; expect "and stops its command" gone "$(kill -0 "$(cat "$tmp/work")" 2>/dev/null && echo running || echo gone)"

fresh
expect "the command keeps its stdin" hi "$(echo hi | bash "$slot" -- cat)"

unset YOKE_SLOT_DIR
HOME="$tmp/home" CI=1 bash "$slot" -- true
expect "CI skips slots when no slot folder is set" "" "$(ls -A "$tmp/home" 2>/dev/null)"

[ "$failures" -eq 0 ] && echo "all slot tests passed" || { echo "$failures slot test(s) failed"; exit 1; }
