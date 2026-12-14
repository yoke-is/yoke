set -eu
umask 077
[ ! -L "$root" ] && [ ! -L "$CLAUDE_CONFIG_DIR" ] && [ ! -L "$root/claude-current" ] || exit 22
# A fixed locale and zone make start times from different sessions comparable.
started() { LC_ALL=C TZ=UTC ps -o lstart= -p "$1" 2>/dev/null | sed 's/^ *//; s/ *$//'; }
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
  [ -n "$pid" ] || return 0
  if ! same "$pid" "$start"; then
    # A live PID whose start time can't be read can't be told from the recorded one.
    [ -n "$(started "$pid")" ] || ! kill -0 "$pid" 2>/dev/null || return 1
    return 0
  fi
  kill -TERM "$pid" 2>/dev/null || :
  n=0
  while same "$pid" "$start"; do
    n=$((n + 1))
    [ "$n" -le 100 ] || return 1
    sleep 0.1
  done
}
# The auth group outlived its watchdog: end it while it is provably ours, then
# wait for it to empty. Its leader proves that while alive; once the leader is
# gone, a group ID can't be reused while any member remains, and the watchdog
# deletes the record once it sees the group empty, so members still in a
# recorded group are the attempt's own. Signal 0 to a group of unreaped zombies
# fails with EPERM on macOS, which also means nothing in it still runs.
retire_group() {
  identity "$1" || return 1
  [ -n "$pid" ] || return 0
  if ! same "$pid" "$start"; then
    if kill -0 "$pid" 2>/dev/null; then
      [ -n "$(started "$pid")" ] || return 1
      return 0
    fi
    kill -0 -"$pid" 2>/dev/null || return 0
  fi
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
