set -eu
umask 077
[ ! -L "$root" ] && [ ! -L "$CLAUDE_CONFIG_DIR" ] && [ ! -L "$root/claude-current" ] || exit 22
mkdir -p "$root"
# Only a marked attempt whose owning shell has exited can be retired.
if [ -e "$root/claude-current" ]; then
  previous=$(cat "$root/claude-current")
  case "$previous" in "$root"/auth.claude.*) ;; *) exit 22 ;; esac
  [ -d "$previous" ] && [ ! -L "$previous" ] && [ ! -L "$previous/.yoke-owned" ] || exit 22
  [ "$(cat "$previous/.yoke-owned")" = 'Yoke worker Claude sign-in' ] || exit 22
  owner=$(cat "$previous/pid")
  case "$owner" in ''|*[!0-9]*) exit 22 ;; esac
  ! kill -0 "$owner" 2>/dev/null || exit 24
  rm -rf "$previous"
  rm -f "$root/claude-current"
fi
attempt=$(mktemp -d "$root/auth.claude.XXXXXX")
child=''
cleanup() {
  [ -z "$child" ] || kill "$child" 2>/dev/null || :
  if [ -f "$root/claude-current" ] && [ ! -L "$root/claude-current" ] && [ "$(cat "$root/claude-current")" = "$attempt" ]; then
    rm -f "$root/claude-current"
  fi
  rm -rf "$attempt"
}
trap cleanup EXIT HUP INT TERM
printf 'Yoke worker Claude sign-in\n' > "$attempt/.yoke-owned"
printf '%s\n' "$$" > "$attempt/pid"
printf '%s\n' "$attempt" > "$attempt/current"
ln "$attempt/current" "$root/claude-current"
mkdir "$attempt/bin"
cat > "$attempt/bin/open" <<'BROWSER'
#!/bin/sh
printf '%s\n' "$1" > "$YOKE_WORKER_SIGNIN_URL"
BROWSER
chmod 700 "$attempt/bin/open"
mkfifo "$attempt/input"
export YOKE_WORKER_SIGNIN_URL="$attempt/url"
export BROWSER="$attempt/bin/open"
export PATH="$attempt/bin:$PATH"
# Keep stdin open for the browser's one-use code; Claude saves credentials on this Mac.
exec 3<> "$attempt/input"
claude auth login --claudeai < "$attempt/input" > "$attempt/auth.log" 2>&1 & child=$!
wait "$child"
