#!/bin/sh
# A filesystem-backed CLI contract double. Only _tick advances its fake schedule;
# suspend/resume-only are reached through Yoke's real KitchenBridge, never a supervisor.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
printf '%s\n' "$*" >> "$root/schedule-calls"
case "${1:-}" in
  ls)
    running=true
    [ ! -e "$root/suspended" ] || running=false
    printf '{"operations":["resume-only","start-delivery"],"kitchens":[{"id":"i1","name":"chef","cwd":"/work/chef","running":%s}]}\n' "$running"
    ;;
  suspend)
    [ "$*" = 'suspend --kitchen-id i1' ]
    : > "$root/suspended"
    ;;
  resume-only)
    [ "$*" = 'resume-only --kitchen-id i1' ]
    rm -f "$root/suspended"
    : > "$root/awaiting-release"
    echo '{"code":"resumed","attempt":"a1"}'
    ;;
  status)
    echo '{"kitchen_id":"i1","agents":[{"alive":true,"agent":{"name":"sous","role":"sous","ready":true}}],"delivery":{"awaiting_release":"a1"}}'
    ;;
  start-delivery)
    [ "$*" = 'start-delivery a1 --kitchen-id i1' ]
    rm -f "$root/awaiting-release"
    echo '{"code":"released"}'
    ;;
  _tick)
    if [ ! -e "$root/suspended" ] && [ ! -e "$root/awaiting-release" ]; then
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
