set -eu
[ -f "$root/claude-current" ] && [ ! -L "$root/claude-current" ] || exit 22
attempt=$(cat "$root/claude-current")
case "$attempt" in "$root"/auth.claude.*) ;; *) exit 22 ;; esac
[ -d "$attempt" ] && [ ! -L "$attempt" ] && [ ! -L "$attempt/.yoke-owned" ] || exit 22
[ "$(cat "$attempt/.yoke-owned")" = 'Yoke worker Claude sign-in' ] || exit 22
owner=$(cat "$attempt/pid")
case "$owner" in ''|*[!0-9]*) exit 22 ;; esac
kill -0 "$owner" 2>/dev/null || exit 24
[ -p "$attempt/input" ] && [ ! -L "$attempt/input" ] || exit 22
printf '%s\n' "$code" > "$attempt/input"
