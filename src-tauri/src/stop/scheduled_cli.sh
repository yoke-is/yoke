#!/bin/sh
# A filesystem-backed CLI contract double. Only _tick advances its fake schedule;
# suspend/open are reached through Yoke's real KitchenBridge, never a supervisor.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
printf '%s\n' "$*" >> "$root/schedule-calls"
case "${1:-}" in
  ls)
    running=true
    [ ! -e "$root/suspended" ] || running=false
    printf '{"kitchens":[{"id":"i1","name":"chef","cwd":"/work/chef","running":%s}]}\n' "$running"
    ;;
  suspend)
    [ "$*" = 'suspend --kitchen-id i1' ]
    : > "$root/suspended"
    ;;
  open)
    [ "$*" = 'open --kitchen-id i1 --resume --detach --no-wait' ]
    rm -f "$root/suspended"
    ;;
  _tick)
    if [ ! -e "$root/suspended" ]; then
      now=$(cat "$root/now")
      next=$(cat "$root/next")
      if [ "$now" -ge "$next" ]; then
        fired=$(cat "$root/fired")
        printf '%s\n' "$((fired + 1))" > "$root/fired"
        printf '%s\n' "$((now + 60))" > "$root/next"
      fi
    fi
    ;;
  *) exit 2 ;;
esac
