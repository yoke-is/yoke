set -eu
umask 077
[ ! -L "$root" ] && [ ! -L "$CLAUDE_CONFIG_DIR" ] && [ ! -L "$root/claude-current" ] || exit 22
started() { ps -o lstart= -p "$1" 2>/dev/null | sed 's/^ *//; s/ *$//'; }
# An identity file holds "PID START"; a PID counts as the recorded process only
# while its start time still matches, so a recycled PID is never signaled.
identity() {
  pid=''; start=''
  [ -e "$1" ] || return 0
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  line=$(head -n 1 "$1")
  pid=${line%% *}
  start=${line#* }
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  [ -n "$start" ] && [ "$start" != "$line" ] || return 1
}
same() { [ "$(started "$1")" = "$2" ]; }
# Ask a recorded process to finish (it ends its own auth group) and wait for it.
retire_process() {
  identity "$1" || return 1
  [ -n "$pid" ] && same "$pid" "$start" || return 0
  kill -TERM "$pid" 2>/dev/null || :
  n=0
  while same "$pid" "$start"; do
    n=$((n + 1))
    [ "$n" -le 100 ] || return 1
    sleep 0.1
  done
}
# The auth group outlived its watchdog: end it while its leader still proves the
# group is ours, then wait for it to empty. Signal 0 to a group of unreaped
# zombies fails with EPERM on macOS, which also means nothing in it still runs.
retire_group() {
  identity "$1" || return 1
  [ -n "$pid" ] && same "$pid" "$start" || return 0
  kill -KILL -"$pid" 2>/dev/null || :
  n=0
  while kill -0 -"$pid" 2>/dev/null; do
    n=$((n + 1))
    [ "$n" -le 50 ] || return 1
    sleep 0.1
  done
}
if [ -e "$root/claude-current" ]; then
  previous=$(cat "$root/claude-current")
  case "$previous" in "$root"/auth.claude.*) ;; *) exit 22 ;; esac
  suffix=${previous#"$root"/auth.claude.}
  case "$suffix" in ''|*[!A-Za-z0-9]*) exit 22 ;; esac
  [ "${#suffix}" -eq 6 ] || exit 22
  if [ -e "$previous" ] || [ -L "$previous" ]; then
    [ -d "$previous" ] && [ ! -L "$previous" ] && [ ! -L "$previous/.yoke-owned" ] || exit 22
    [ "$(cat "$previous/.yoke-owned")" = 'Yoke worker Claude sign-in' ] || exit 22
    owner=$(cat "$previous/pid")
    case "$owner" in ''|*[!0-9]*) exit 22 ;; esac
    # An attempt without a recorded start time can't be told from a recycled PID.
    [ -e "$previous/owner" ] || ! kill -0 "$owner" 2>/dev/null || exit 24
    retire_process "$previous/owner" || exit 24
    retire_process "$previous/watchdog" || exit 24
    retire_group "$previous/group" || exit 24
    rm -rf "$previous"
  fi
  if [ -f "$root/claude-current" ] && [ "$(cat "$root/claude-current")" = "$previous" ]; then
    rm -f "$root/claude-current"
  fi
fi
