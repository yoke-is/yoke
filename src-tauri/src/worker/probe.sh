# Only machine facts and a device code leave this script; no login-status output or tokens.
printf 'os=%s\narch=%s\n' "$(uname -s)" "$(uname -m)"
printf 'free_kb=%s\n' "$(df -Pk "$HOME" | awk 'END {print $4}')"
for t in codex rustc node kitchen tmux; do
  case "$t" in codex|rustc|node) "$t" --version >/dev/null 2>&1 ;; *) command -v "$t" >/dev/null 2>&1 ;; esac
  if [ "$?" -eq 0 ]; then printf '%s=1\n' "$t"; else printf '%s=0\n' "$t"; fi
done
[ -d "$folder" ] && printf 'folder=1\n' || printf 'folder=0\n'
if command -v codex >/dev/null 2>&1 && codex login status >/dev/null 2>&1; then printf 'signed_in=1\n'; else printf 'signed_in=0\n'; fi
if [ -f "$root/auth.log" ] && [ ! -L "$root/auth.log" ]; then
  # Codex device authentication codes are XXXX-XXXXX or XXXX-XXXX, never bearer tokens.
  code=$(LC_ALL=C grep -Eo '[A-Z0-9]{4}-[A-Z0-9]{4,5}' "$root/auth.log" | head -n 1)
  [ -z "$code" ] || printf 'code=%s\n' "$code"
fi
exit 0
