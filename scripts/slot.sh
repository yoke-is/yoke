#!/bin/bash
# Machine-wide slots for heavy work (cargo, test runs, typechecks, bundling, headless browsers),
# so many agents on one Mac can't all build at once. Agents spend most of their time waiting on
# the network; it is their builds and test runs that pile up and swamp the machine.
#
#   scripts/slot.sh [--label TEXT] [--] COMMAND [ARGS...] run COMMAND holding one slot
#   scripts/slot.sh --hold [--label TEXT]                 take a slot, print "held", keep it until
#                                                         stdin closes (for a caller that can't
#                                                         wrap its work in one command)
#   scripts/slot.sh --status                              print the cap and current holders
#
# A slot is a directory slots/<i> under YOKE_SLOT_DIR; mkdir is atomic, so exactly one process
# wins it. The holder writes its PID and start time there, and a waiter reclaims a slot whose
# holder is gone (killed, crashed), so a dead holder can't wedge everyone.
#
# Waiters go in the order they came: each keeps a file in slots.waiting, renewed at every try, and
# leaves a free slot to those ahead of it that could take it. One that is gone, or hasn't tried for
# a minute, holds nobody back. Urgent work goes ahead of ordinary work, but when two urgent jobs in a
# row have gone ahead of waiting ordinary ones, the next slot goes to whoever came first.
#
# While less than YOKE_SLOT_MIN_IDLE percent of the machine's processor time is idle, only slot 0 is
# given out: work already running goes on, and new work starts one at a time until there is room. It
# goes by idle time, not the load number: that also counts threads that wait without using a
# processor, so a browser with many pages can keep it high on a Mac with room to spare.
#
# Never in the way for good: if no slot comes free within YOKE_SLOT_TIMEOUT seconds, or the slot
# folder can't be used, COMMAND runs anyway. The exit status is always COMMAND's.
#
# Settings:
#   YOKE_SLOTS        how many at once (default: cores / 4, at least 1, since a job
#                     here runs about four workers)
#   YOKE_SLOT_MIN_IDLE  the percent of processor time that must be idle before more than one may
#                     start at a time (default 15; 0 turns this off, for work that can't wait)
#   YOKE_SLOT_MAX_LOAD  0 turns it off too; any other value does nothing
#   YOKE_SLOT_DIR     where slots live (default: ~/.cache/yoke/slots)
#   YOKE_SLOT_TIMEOUT seconds to wait before running anyway (default 3600)
#   YOKE_SLOT_RETRY   seconds between tries for a slot (default 5: each try starts a few
#                     processes per slot, which adds up when many wait)
#   YOKE_SLOT_URGENT  when set, this is work for a P0 or P1 task: go ahead of ordinary waiters
#   YOKE_SLOT_FIRST   when set, go ahead of everyone waiting (cargo-prune.py, which needs every slot
#                     for a moment)
#   CI                when set, and YOKE_SLOT_DIR isn't, slots are skipped: a CI runner has the
#                     machine to itself.
#   YOKE_SLOT_IDLE    the idle percent to go by instead of the machine's, for tests
# Works with macOS's bash 3.2.

slots_dir="${YOKE_SLOT_DIR:-$HOME/.cache/yoke/slots}"
timeout="${YOKE_SLOT_TIMEOUT:-3600}"
label=""
mode=run

cores=$(sysctl -n hw.ncpu 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)
cap() {
  local n="${YOKE_SLOTS:-}"
  if ! [[ $n =~ ^[1-9][0-9]*$ ]]; then
    n=$(( cores / 4 ))
    [ "$n" -ge 1 ] || n=1
  fi
  echo "$n"
}

min_idle="${YOKE_SLOT_MIN_IDLE:-}"
[[ $min_idle =~ ^[0-9]+$ ]] || min_idle=15
[ "${YOKE_SLOT_MAX_LOAD:-}" != 0 ] || min_idle=0
idle=""
# Prints the percent of processor time that was idle over the next two seconds.
measure_idle() {
  if [ -r /proc/stat ]; then
    { grep '^cpu ' /proc/stat; sleep 2; grep '^cpu ' /proc/stat; } |
      awk '{ t = 0; for (i = 2; i <= 9; i++) t += $i; if (NR == 2 && t > all) print int(100 * ($5 - free) / (t - all)); all = t; free = $5 }'
  else
    iostat -n 0 -w 2 -c 2 2>/dev/null | awk 'END { print $3 }'
  fi
}
# Reads the idle percent into `idle`. One that can't be read never holds work back.
busy_machine() {
  [ "$min_idle" -gt 0 ] || return 1
  idle="${YOKE_SLOT_IDLE:-$(measure_idle)}"
  [[ $idle =~ ^[0-9]+$ ]] && [ "$idle" -lt "$min_idle" ]
}

# True when slot 0 is free and nobody else waits: it is given out however busy the machine is, so
# there is no need to measure first.
at_once() {
  local f
  [ ! -d "$slots_dir/0" ] || return 1
  for f in "$slots_dir.waiting"/*; do
    [ ! -f "$f" ] || [ "$f" = "$place" ] || return 1
  done
}

# A process's start time, trimmed: ps pads it, and `read` strips what it reads back.
started() { ps -o lstart= -p "$1" 2>/dev/null | sed 's/^ *//; s/ *$//'; }

# kill -0 fails for another user's process, and ps may be unavailable in a sandbox: either
# one seeing the PID counts.
alive() { kill -0 "$1" 2>/dev/null || ps -p "$1" > /dev/null 2>&1; }

# A slot is stale when its owner file names a process that no longer exists, or a different
# process that reused the PID. When a start time can't be read, a live PID counts as the holder.
# A slot with no owner file yet is being taken right now; it is stale only once it is older
# than a few seconds.
stale() {
  local d="$1" pid start
  if [ ! -f "$d/owner" ]; then
    local m
    m=$(stat -c %Y "$d" 2>/dev/null || stat -f %m "$d" 2>/dev/null) || return 1
    [ $(( $(date +%s) - m )) -gt 5 ]
    return
  fi
  { read -r pid; read -r start; } < "$d/owner"
  [ -n "$pid" ] || return 0
  alive "$pid" || return 0
  local now
  now=$(started "$pid")
  [ -n "$now" ] && [ -n "$start" ] && [ "$now" != "$start" ]
}

# Prints a path's age in seconds.
age() {
  local m
  m=$(stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null) || return 1
  echo $(( $(date +%s) - m ))
}

# Takes the slots in `free` that earlier waiters may use out of it, one each. A waiter's file is
# named TIME.PID and says how many slots it may choose from, which its cap and the machine's idle time decide.
leave_to_earlier() {
  local f pid may i kept gave old
  for f in "$slots_dir.waiting"/*; do
    [ -n "$free" ] && [ "$f" != "$place" ] || return 0
    [ -f "$f" ] || continue # it left the queue just now
    pid="${f##*.}"
    alive "$pid" || { rm -f "$f"; continue; }
    old=$(age "$f") && [ "$old" -le 60 ] || continue
    read -r may < "$f" 2>/dev/null
    [[ $may =~ ^[0-9]+$ ]] || may=1
    kept=""; gave=""
    for i in $free; do
      if [ -z "$gave" ] && [ "$i" -lt "$may" ]; then gave=1; else kept="$kept $i"; fi
    done
    free="$kept"
  done
}

# Sets `at` to this waiter's place in the queue: a file name, which waiters are sorted by. Urgent work's
# starts with a 0, except when it is ordinary work's turn.
jumped="$slots_dir.jumped" # how many urgent jobs in a row went ahead of ordinary ones
stand() {
  local front="" row=0
  read -r row 2>/dev/null < "$jumped"
  [[ $row =~ ^[0-9]+$ ]] || row=0
  if [ -n "${YOKE_SLOT_FIRST:-}" ]; then front=00
  elif [ -n "${YOKE_SLOT_URGENT:-}" ] && [ "$row" -lt 2 ]; then front=0; fi
  at="$slots_dir.waiting/$front$1.$$"
}

# Counts a slot just taken from that place.
count_turn() {
  local row=0
  case "${at##*/}" in
    00*) return ;;
    0*) if ls "$slots_dir.waiting" 2>/dev/null | grep -q '^[1-9]'; then read -r row 2>/dev/null < "$jumped"; row=$(( ${row:-0} + 1 )); fi ;;
  esac
  echo "$row" 2>/dev/null > "$jumped"
}

held=""
place=""
at=""
acquire() {
  local all n i d deadline began free open
  all=$(cap)
  mkdir -p "$slots_dir" 2>/dev/null && [ -w "$slots_dir" ] || return 1
  began=$(date +%s)
  deadline=$(( began + timeout ))
  # Without a place in the queue (its folder can't be made), it just tries for any free slot.
  stand "$began"
  mkdir -p "$slots_dir.waiting" 2>/dev/null && place="$at"
  # Queued before the first measurement, which takes two seconds: a newcomer may not pass meanwhile.
  [ -z "$place" ] || echo 1 2>/dev/null > "$place" || place=""
  local said="" quick=yes
  while :; do
    [ -n "$quick" ] && at_once || quick=""
    n=$all; if [ -n "$quick" ] || busy_machine; then n=1; fi
    stand "$began"
    if [ -n "$place" ] && [ "$place" != "$at" ]; then rm -f "$place"; place="$at"; fi
    [ -z "$place" ] || echo "$n" 2>/dev/null > "$place" || place=""
    free=""
    for (( i = 0; i < n; i++ )); do
      d="$slots_dir/$i"
      # Reclaim by renaming first, so two waiters don't both remove the same slot. A waiter can
      # still, rarely, move a slot that a third process took a moment after it was judged stale:
      # that lets one extra job through, which a limiter that fails open already tolerates.
      if [ -d "$d" ] && stale "$d" && mv "$d" "$d.stale.$$" 2>/dev/null; then
        rm -rf "$d.stale.$$"
      fi
      [ -d "$d" ] || free="$free $i"
    done
    open="$free"
    [ -z "$place" ] || leave_to_earlier
    for i in $free; do
      d="$slots_dir/$i"
      if mkdir "$d" 2>/dev/null; then
        # Written aside and renamed in, so a reader never sees a half-written owner.
        if ! { printf '%s\n%s\n%s\n' "$$" "$(started $$)" "$label" > "$d/.owner" &&
               mv "$d/.owner" "$d/owner"; }; then
          rm -rf "$d"; return 1
        fi
        held="$d"
        leave_queue
        count_turn
        # Said only after a wait, so a log can tell time spent queueing from the work's own time.
        [ -z "$said" ] || echo "slot.sh: got a slot after $(( $(date +%s) - began ))s; starting" >&2
        return 0
      fi
    done
    if [ "$(date +%s)" -ge "$deadline" ]; then
      echo "slot.sh: no slot came free in $(( $(date +%s) - began ))s; running anyway" >&2
      return 1
    fi
    # Someone else took slot 0 first: measure, to see if another may be given out.
    if [ -n "$quick" ]; then quick=""; continue; fi
    if [ -z "$said" ]; then
      if [ "$n" -lt "$all" ]; then
        echo "slot.sh: only $idle% of this machine's processor time is idle, under $min_idle%, so heavy work starts one at a time; waiting (scripts/slot.sh --status lists what runs)" >&2
      elif [ -n "$open" ]; then
        echo "slot.sh: earlier work is waiting for the free slot; waiting" >&2
      else
        echo "slot.sh: all $n heavy-work slots are busy; waiting (scripts/slot.sh --status lists them)" >&2
      fi
      said=1
    fi
    # In the background, or a signal would only be answered once the sleep had ended.
    sleep "${YOKE_SLOT_RETRY:-5}" > /dev/null 2>&1 &
    wait $!
  done
}

leave_queue() { [ -z "$place" ] || rm -f "$place"; place=""; }

release() {
  leave_queue
  if [ -n "$held" ]; then rm -rf "$held"; held=""; fi
}

while [ $# -gt 0 ]; do
  case "$1" in
    --label) label="$2"; shift 2 ;;
    --hold) mode=hold; shift ;;
    --status) mode=status; shift ;;
    --) shift; break ;;
    -*) echo "slot.sh: unknown option $1" >&2; exit 2 ;;
    *) [ "$mode" = run ] && break; echo "slot.sh: --$mode takes no command" >&2; exit 2 ;;
  esac
done

if [ "$mode" = status ]; then
  echo "slots: $(cap) in $slots_dir"
  if busy_machine; then echo "  $idle% of processor time is idle, under $min_idle%: only slot 0 is given out"; fi
  for d in "$slots_dir"/*; do
    [ -f "$d/owner" ] || continue
    { read -r pid; read -r _; read -r what; } < "$d/owner"
    echo "  ${d##*/}: pid $pid ${what}"
  done
  exit 0
fi

skip=""
if [ -n "${CI:-}" ] && [ -z "${YOKE_SLOT_DIR:-}" ]; then skip=1; fi
# Work started under a slot (say `slot.sh -- npm test`, whose vitest asks again) uses that slot,
# while the slot.sh holding it is still running.
if [ -n "${YOKE_SLOT_HELD:-}" ] && alive "$YOKE_SLOT_HELD"; then skip=1; fi

# The work runs in the foreground, so Ctrl-C reaches it and its children as usual. A trap runs
# once the work has ended, so the slot is held exactly as long as the work runs.
reader=""
finish() { [ -z "$reader" ] || kill "$reader" 2>/dev/null; reader=""; release; }
trap finish EXIT
trap 'finish; exit 130' INT
trap 'finish; exit 143' TERM

if [ "$mode" = hold ]; then
  [ -n "$skip" ] || acquire || leave_queue
  echo held
  # Keep the slot until the caller closes our stdin or dies. cat runs in the background so a
  # signal to this process releases the slot at once rather than when stdin closes.
  cat > /dev/null <&0 &
  reader=$!
  wait "$reader"
  exit 0
fi

[ $# -gt 0 ] || { echo "usage: slot.sh [--label TEXT] [--] COMMAND [ARGS...]" >&2; exit 2; }
[ -n "$label" ] || label="$*"
[ -n "$skip" ] || acquire || leave_queue
# Nested work defers to this run, whether it got a slot or waited out the timeout.
if [ -z "$skip" ]; then YOKE_SLOT_HELD=$$ "$@"; else "$@"; fi
status=$?
release
exit "$status"
