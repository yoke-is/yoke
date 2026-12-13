#!/bin/bash
# Machine-wide slots for heavy work (cargo, test runs, typechecks, bundling, headless browsers),
# so many agents on one Mac can't all build at once. Agents spend most of their time waiting on
# the network; it is their builds and test runs that pile up and swamp the machine.
#
#   scripts/slot.sh [--label TEXT] -- COMMAND [ARGS...]   run COMMAND holding one slot
#   scripts/slot.sh --hold [--label TEXT]                 take a slot, print "held", keep it until
#                                                         stdin closes (for a caller that can't
#                                                         wrap its work in one command)
#   scripts/slot.sh --status                              print the cap and current holders
#
# A slot is a directory slots/<i> under YOKE_SLOT_DIR; mkdir is atomic, so exactly one process
# wins it. The holder writes its PID and start time there, and a waiter reclaims a slot whose
# holder is gone (killed, crashed), so a dead holder can't wedge everyone.
#
# Never in the way: if no slot comes free within YOKE_SLOT_TIMEOUT seconds, or the slot folder
# can't be used, COMMAND runs anyway. The exit status is always COMMAND's.
#
# Settings:
#   YOKE_SLOTS        how many at once (default: cores / 3, at least 1)
#   YOKE_SLOT_DIR     where slots live (default: ~/.cache/yoke/slots)
#   YOKE_SLOT_TIMEOUT seconds to wait before running anyway (default 900)
#   CI                when set, and YOKE_SLOT_DIR isn't, slots are skipped: a CI runner has the
#                     machine to itself.
# Works with macOS's bash 3.2.

slots_dir="${YOKE_SLOT_DIR:-$HOME/.cache/yoke/slots}"
timeout="${YOKE_SLOT_TIMEOUT:-900}"
label=""
mode=run

cap() {
  local n="${YOKE_SLOTS:-}"
  if ! [[ $n =~ ^[1-9][0-9]*$ ]]; then
    n=$(( $(sysctl -n hw.ncpu 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 3) / 3 ))
    [ "$n" -ge 1 ] || n=1
  fi
  echo "$n"
}

# A process's start time, trimmed: ps pads it, and `read` strips what it reads back.
started() { ps -o lstart= -p "$1" 2>/dev/null | sed 's/^ *//; s/ *$//'; }

# A slot is stale when its owner file names a process that no longer exists, or a different
# process that reused the PID. A slot with no owner file yet is being taken right now; it is
# stale only once it is older than a few seconds.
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
  [ "$(started "$pid")" != "$start" ]
}

held=""
acquire() {
  local n i d deadline
  n=$(cap)
  mkdir -p "$slots_dir" 2>/dev/null || return 1
  deadline=$(( $(date +%s) + timeout ))
  while :; do
    for (( i = 0; i < n; i++ )); do
      d="$slots_dir/$i"
      if mkdir "$d" 2>/dev/null; then
        # Written aside and renamed in, so a reader never sees a half-written owner.
        if ! { printf '%s\n%s\n%s\n' "$$" "$(started $$)" "$label" > "$d/.owner" &&
               mv "$d/.owner" "$d/owner"; }; then
          rm -rf "$d"; return 1
        fi
        held="$d"
        return 0
      fi
      # Reclaim by renaming first, so two waiters can't both remove a slot a third just took.
      if stale "$d" && mv "$d" "$d.stale.$$" 2>/dev/null; then
        rm -rf "$d.stale.$$"
      fi
    done
    [ "$(date +%s)" -lt "$deadline" ] || return 1
    sleep 1
  done
}

release() {
  if [ -n "$held" ]; then rm -rf "$held"; held=""; fi
}

while [ $# -gt 0 ]; do
  case "$1" in
    --label) label="$2"; shift 2 ;;
    --hold) mode=hold; shift ;;
    --status) mode=status; shift ;;
    --) shift; break ;;
    *) echo "slot.sh: unknown option $1" >&2; exit 2 ;;
  esac
done

if [ "$mode" = status ]; then
  echo "slots: $(cap) in $slots_dir"
  for d in "$slots_dir"/*; do
    [ -f "$d/owner" ] || continue
    { read -r pid; read -r _; read -r what; } < "$d/owner"
    echo "  ${d##*/}: pid $pid ${what}"
  done
  exit 0
fi

skip=""
if [ -n "${CI:-}" ] && [ -z "${YOKE_SLOT_DIR:-}" ]; then skip=1; fi

# The work runs in the background and we wait for it: bash runs a trap only once the foreground
# command ends, so a stopped slot.sh would otherwise keep its slot until the work finished.
# `<&0` keeps the work's stdin, which a background job would otherwise lose.
child=""
stop() { [ -z "$child" ] || kill "-$1" "$child" 2>/dev/null; release; exit "$2"; }
trap release EXIT
trap 'stop INT 130' INT
trap 'stop TERM 143' TERM

if [ "$mode" = hold ]; then
  [ -n "$skip" ] || acquire || true
  echo held
  # Keep the slot until the caller closes our stdin or dies.
  cat > /dev/null <&0 & child=$!
  wait "$child"
  exit 0
fi

[ $# -gt 0 ] || { echo "usage: slot.sh [--label TEXT] -- COMMAND [ARGS...]" >&2; exit 2; }
[ -n "$label" ] || label="$*"
[ -n "$skip" ] || acquire || true
"$@" <&0 & child=$!
wait "$child"
status=$?
release
exit "$status"
