#!/usr/bin/env bash
# Tests for scripts/slot.sh, the machine-wide limit on heavy work. Each test uses its own slot
# folder under a throwaway directory.
# Run: bash scripts/tests/slot.test.sh
set -uo pipefail
slot="$(cd "$(dirname "$0")/../.." && pwd)/scripts/slot.sh"
tmp="$(cd "$(mktemp -d)" && pwd -P)"; trap 'kill $(jobs -p) 2>/dev/null; rm -rf "$tmp"' EXIT
unset CI YOKE_SLOTS YOKE_SLOT_TIMEOUT YOKE_SLOT_MAX_LOAD YOKE_SLOT_IDLE YOKE_SLOT_URGENT YOKE_SLOT_FIRST
# No test here may depend on how busy the Mac running it is; the tests of that set an idle share.
export YOKE_SLOT_MIN_IDLE=0 YOKE_SLOT_RETRY=1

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

fresh; d="$tmp/loaded"; mkdir -p "$d"
for i in 1 2 3; do YOKE_SLOTS=3 YOKE_SLOT_MIN_IDLE=15 YOKE_SLOT_IDLE=14 bash "$slot" -- sh -c "$(job "$d"); echo x >> $d/ran" 2>> "$tmp/err$n" & done; wait
expect "on a busy machine: three jobs never overlap, and all run" " 3" "$(cat "$d/overlap" 2>/dev/null) $(wc -l < "$d/ran" | tr -d ' ')"
expect "and a waiter says that is why" yes "$(grep -q "only 14% of this machine's processor time is idle, under 15%, so heavy work starts one at a time" "$tmp/err$n" && echo yes)"

for off in '' YOKE_SLOT_MIN_IDLE=0 YOKE_SLOT_MAX_LOAD=0; do
  fresh; mkdir -p "$YOKE_SLOT_DIR/0"
  sleep 30 & live=$!
  printf '%s\n%s\nbusy\n' "$live" "$(started $live)" > "$YOKE_SLOT_DIR/0/owner"
  share=15; [ -z "$off" ] || share=3
  expect "$share% idle${off:+, $off}: a second job starts beside the first" "0 1" "$(YOKE_SLOTS=2 YOKE_SLOT_TIMEOUT=2 env YOKE_SLOT_MIN_IDLE=15 YOKE_SLOT_IDLE=$share ${off:+$off} bash "$slot" -- ls "$YOKE_SLOT_DIR" 2>&1 | paste -sd' ' -)"
  kill $live 2>/dev/null; wait $live 2>/dev/null
done

fresh; echo 3 > "$tmp/share"; mkdir -p "$YOKE_SLOT_DIR/0" "$tmp/bin"
if [ -r /proc/stat ]; then
  # Two readings of the counters, 100 ticks apart.
  printf '#!/bin/sh\nn=$(cat %s.n 2>/dev/null || echo 0); echo $((n + 1)) > %s.n; i=$(cat %s)\nif [ $((n %% 2)) = 0 ]; then echo "cpu 0 0 0 0 0 0 0 0 0 0"; else echo "cpu $((100 - i)) 0 0 $i 0 0 0 0 0 0"; fi\n' "$tmp/share" "$tmp/share" "$tmp/share" > "$tmp/bin/slot-stat"
  printf '#!/bin/sh\n[ "$2" = /proc/stat ] && exec sh %s\nexec /usr/bin/env -i PATH=/usr/bin:/bin grep "$@"\n' "$tmp/bin/slot-stat" > "$tmp/bin/grep"; chmod +x "$tmp/bin/grep"
else
  printf '#!/bin/sh\nprintf "       cpu    load average\\n us sy id   1m   5m   15m\\n  1  1 98  900 900 900\\n 50 20 %%2s  900 900 900\\n" "$(cat %s)"\n' "$tmp/share" > "$tmp/bin/iostat"; chmod +x "$tmp/bin/iostat"
fi
sleep 30 & live=$!
printf '%s\n%s\nbusy\n' "$live" "$(started $live)" > "$YOKE_SLOT_DIR/0/owner"
: > "$tmp/err"; PATH="$tmp/bin:$PATH" YOKE_SLOTS=2 YOKE_SLOT_TIMEOUT=20 YOKE_SLOT_MIN_IDLE=15 bash "$slot" -- true 2> "$tmp/err" & waiter=$!
for _ in $(seq 100); do grep -q 'one at a time' "$tmp/err" && break; sleep 0.1; done
echo 40 > "$tmp/share"; wait $waiter
expect "a waiter starts once the machine has room, whatever its load, with the first job still running" yes "$(grep -q 'got a slot after' "$tmp/err" && kill -0 $live && echo yes)"
kill $live 2>/dev/null; wait $live 2>/dev/null

fresh; mkdir -p "$YOKE_SLOT_DIR/0"
sleep 30 & live=$!
printf '%s\n%s\nbusy\n' "$live" "$(started $live)" > "$YOKE_SLOT_DIR/0/owner"
expect "an idle share that can't be read holds nothing back" "0 1" "$(YOKE_SLOTS=2 YOKE_SLOT_TIMEOUT=2 YOKE_SLOT_MIN_IDLE=15 YOKE_SLOT_IDLE=none bash "$slot" -- ls "$YOKE_SLOT_DIR" 2>&1 | paste -sd' ' -)"
kill $live 2>/dev/null; wait $live 2>/dev/null
mkdir -p "$tmp/none"; printf '#!/bin/sh\ntouch %s\n' "$tmp/measured" > "$tmp/none/iostat"; chmod +x "$tmp/none/iostat"; cp "$tmp/none/iostat" "$tmp/none/sleep"
fresh; PATH="$tmp/none:$PATH" YOKE_SLOT_MIN_IDLE=15 bash "$slot" -- true
expect "a free slot 0 is given out without measuring" "" "$(ls "$tmp/measured" 2>/dev/null)"
expect "--status says when the machine is too busy" "slots: 3 in $YOKE_SLOT_DIR|  9% of processor time is idle, under 15%: only slot 0 is given out" "$(YOKE_SLOTS=3 YOKE_SLOT_MIN_IDLE=15 YOKE_SLOT_IDLE=9 bash "$slot" --status | paste -sd'|' -)"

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

fresh; mkdir -p "$YOKE_SLOT_DIR/0"
sleep 30 & live=$!
printf '%s\n%s\nbusy\n' "$live" "$(started $live)" > "$YOKE_SLOT_DIR/0/owner"
: > "$tmp/err"; YOKE_SLOTS=1 YOKE_SLOT_RETRY=15 bash "$slot" -- true 2> "$tmp/err" & waiter=$!
for _ in $(seq 100); do grep -q 'slots are busy' "$tmp/err" && break; sleep 0.1; done
sleep 0.5; s=$(date +%s); kill -TERM $waiter; wait $waiter 2>/dev/null; st=$?
expect "a waiter that is stopped ends at once, not at its next try" "143 yes" "$st $([ $(( $(date +%s) - s )) -lt 8 ] && echo yes)"
kill $live 2>/dev/null; wait $live 2>/dev/null

# Fills slot 0 with a live process, in $live.
busy() { mkdir -p "$YOKE_SLOT_DIR/0"; sleep 60 & live=$!; printf '%s\n%s\nbusy\n' "$live" "$(started $live)" > "$YOKE_SLOT_DIR/0/owner"; }
idle() { kill $live 2>/dev/null; wait $live 2>/dev/null; }
said() { for _ in $(seq 100); do grep -q 'waiting' "$1" && return; sleep 0.1; done; }

fresh; busy; : > "$tmp/err"
YOKE_SLOTS=1 YOKE_SLOT_RETRY=5 bash "$slot" -- sh -c "echo older >> $tmp/order" 2> "$tmp/err" & older=$!
said "$tmp/err"; idle
YOKE_SLOTS=1 bash "$slot" -- sh -c "echo newer >> $tmp/order" 2> "$tmp/err2"; wait $older
expect "a new waiter doesn't overtake an older one that is between tries" "older newer" "$(paste -sd' ' - < "$tmp/order")"
expect "and says why it waits beside a free slot" yes "$(grep -q 'earlier work is waiting' "$tmp/err2" && echo yes)"
expect "and nothing is left in the queue" "" "$(ls "$YOKE_SLOT_DIR.waiting")"

fresh; busy; mkdir -p "$tmp/slow"; rm -f "$tmp/order"
printf '#!/bin/sh\ntouch %s; sleep 3; echo 1 1 98\n' "$tmp/measuring" > "$tmp/slow/iostat"
printf '#!/bin/sh\n[ "$2" = /proc/stat ] && touch %s\nPATH=/usr/bin:/bin exec grep "$@"\n' "$tmp/measuring" > "$tmp/slow/grep"; chmod +x "$tmp/slow"/*
PATH="$tmp/slow:$PATH" YOKE_SLOTS=1 YOKE_SLOT_MIN_IDLE=15 bash "$slot" -- sh -c "echo older >> $tmp/order" 2>/dev/null & older=$!
for _ in $(seq 100); do [ -e "$tmp/measuring" ] && break; sleep 0.1; done
idle; YOKE_SLOTS=1 bash "$slot" -- sh -c "echo newer >> $tmp/order" 2>/dev/null; wait $older
expect "nor one that is still measuring when the slot comes free" "older newer" "$(paste -sd' ' - < "$tmp/order")"

# Queues a job that notes its name and holds the slot for a moment; it is waiting when this returns.
waits() { # name [VAR=value]
  : > "$tmp/err.$1"
  env "${2:-X=}" YOKE_SLOTS=1 bash "$slot" -- sh -c "echo $1 >> $tmp/order$n; sleep 2" 2> "$tmp/err.$1" &
  said "$tmp/err.$1"
}
fresh; busy
for i in 1 2 3 4 5; do waits "p3"; done; waits p1 YOKE_SLOT_URGENT=1
idle; wait
expect "an urgent job behind five ordinary ones gets the next free slot, and they all still run" "p1 p3 p3 p3 p3 p3" "$(paste -sd' ' - < "$tmp/order$n")"

fresh; busy
waits p3; for i in 1 2 3 4; do waits p1 YOKE_SLOT_URGENT=1; done
idle; wait
expect "with urgent jobs still waiting, every third slot goes to the oldest waiter" "p1 p1 p3 p1 p1" "$(paste -sd' ' - < "$tmp/order$n")"

fresh
for i in 1 2; do YOKE_SLOT_URGENT=1 YOKE_SLOTS=1 bash "$slot" -- true; done
busy; waits p3; waits p1 YOKE_SLOT_URGENT=1
idle; wait
expect "urgent jobs that passed nobody don't use up a later one's turn" "p1 p3" "$(paste -sd' ' - < "$tmp/order$n")"

for sig in TERM KILL; do
  fresh; busy; : > "$tmp/err"
  YOKE_SLOTS=1 YOKE_SLOT_RETRY=2 bash "$slot" -- true 2> "$tmp/err" & older=$!
  said "$tmp/err"; kill -$sig $older; wait $older 2>/dev/null; idle
  s=$(date +%s); YOKE_SLOTS=1 YOKE_SLOT_TIMEOUT=30 bash "$slot" -- true 2>/dev/null
  expect "a waiter ended by SIG$sig holds nobody back" "yes " "$([ $(( $(date +%s) - s )) -lt 10 ] && echo yes) $(ls "$YOKE_SLOT_DIR.waiting")"
done

fresh; mkdir -p "$YOKE_SLOT_DIR.waiting"
sleep 60 & live=$!
echo 1 > "$YOKE_SLOT_DIR.waiting/1000000000.$live"; touch -t 202001010000 "$YOKE_SLOT_DIR.waiting/1000000000.$live"
s=$(date +%s); YOKE_SLOTS=1 YOKE_SLOT_TIMEOUT=30 bash "$slot" -- true 2>/dev/null
expect "a place whose process stopped trying (or whose PID was reused) holds nobody back" yes "$([ $(( $(date +%s) - s )) -lt 10 ] && echo yes)"
idle

fresh; busy; : > "$tmp/err"
YOKE_SLOTS=2 YOKE_SLOT_MIN_IDLE=15 YOKE_SLOT_IDLE=9 bash "$slot" -- true 2> "$tmp/err" & older=$!
said "$tmp/err"
s=$(date +%s); YOKE_SLOTS=2 YOKE_SLOT_TIMEOUT=30 bash "$slot" -- true 2>/dev/null
expect "a waiter a busy machine keeps to slot 0 doesn't reserve slot 1" yes "$([ $(( $(date +%s) - s )) -lt 10 ] && echo yes)"
idle; wait $older

fresh; d="$tmp/cap"; mkdir -p "$d"
for i in 1 2 3 4 5; do YOKE_SLOTS=2 bash "$slot" -- sh -c "touch $d/in.\$\$; ls $d | grep -c '^in' >> $d/seen; sleep 1; rm $d/in.\$\$" 2>/dev/null & done; wait
expect "queued jobs all run, never more than the cap at once" "5 2" "$(wc -l < "$d/seen" | tr -d ' ') $(sort -n "$d/seen" | tail -1)"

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
