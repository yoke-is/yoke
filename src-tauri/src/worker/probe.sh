# Only machine facts and a device code leave this script; no login-status output or tokens.
printf 'os=%s\narch=%s\n' "$(uname -s)" "$(uname -m)"
printf 'free_kb=%s\n' "$(df -Pk "$HOME" | awk 'END {print $4}')"
# The kitchen counts only if it is the one the app runs there and it can list its swarms, which is
# the app's first call. A path that went missing is looked up again; one that can't list is reported.
kitchen_ls=0
if [ -n "${yoke_kitchen-}" ]; then
  if [ ! -x "$yoke_kitchen" ]; then printf 'kitchen_stale=1\n'
  elif "$yoke_kitchen" ls >/dev/null 2>&1 </dev/null; then kitchen_ls=1
  else printf 'kitchen_failed=1\n'; fi
fi
# The bd that counts is the one the app and its agents find: the login shell's PATH, then Yoke's.
setup_path=$PATH
for t in codex rustc node kitchen tmux claude bd; do
  [ "$t" != bd ] || PATH=$login_path
  # Ready means the tool runs here, not only that its name is on PATH: a leftover shim whose
  # program is gone is found but fails. The kitchen was checked above, as the app's own.
  case "$t" in node) node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)' >/dev/null 2>&1 ;; tmux) tmux -V >/dev/null 2>&1 ;; kitchen) [ "$kitchen_ls" = 1 ] ;; *) "$t" --version >/dev/null 2>&1 ;; esac
  if [ "$?" -eq 0 ]; then printf '%s=1\n' "$t"; else printf '%s=0\n' "$t"; continue; fi
  # Whether the copy that runs is the one setup installed for Yoke, or the shim it put in ~/.local/bin.
  # The kitchen that runs is the app's own, wherever PATH points.
  if [ "$t" = kitchen ]; then at=$yoke_kitchen; else at=$(command -v "$t"); fi
  case "$at" in "$root"/*) printf '%s_for_yoke=1\n' "$t" ;; *)
    if [ "$at" = "$HOME/.local/bin/$t" ] && sed -n 2p "$at" 2>/dev/null | grep -qx '# Yoke worker tool shim'; then printf '%s_for_yoke=1\n' "$t"; fi ;;
  esac
done
PATH=$setup_path
if [ -n "$(yoke_app)" ]; then printf 'app=1\n'; elif yoke_app_runs; then printf 'app=0\n'; fi
# Setup finished here within a day, so these are the latest tools it installs. A stamp from the
# future (a clock that was ahead) says nothing.
[ -L "$root/latest" ] || [ -z "$(find "$root/latest" -prune -type f -mmin -1440 ! -newermt '1 minute' -print 2>/dev/null)" ] || printf 'latest=1\n'
[ ! -d "$folder" ] || printf 'folder_real=%s\n' "$(cd "$folder" && pwd -P)"
[ -d "$folder" ] && printf 'folder=1\n' || printf 'folder=0\n'
if command -v codex >/dev/null 2>&1 && codex login status >/dev/null 2>&1; then printf 'signed_in=1\n'; else printf 'signed_in=0\n'; fi
if [ -f "$root/auth.log" ] && [ ! -L "$root/auth.log" ]; then
  # Codex device authentication codes are XXXX-XXXXX or XXXX-XXXX, never bearer tokens.
  code=$(LC_ALL=C grep -Eo '[A-Z0-9]{4}-[A-Z0-9]{4,5}' "$root/auth.log" | head -n 1)
  [ -z "$code" ] || printf 'code=%s\n' "$code"
fi
if command -v claude >/dev/null 2>&1 && claude auth status --json 2>/dev/null | tr -d '[:space:]' | grep -q '"loggedIn":true'; then
  printf 'supervisor_signed_in=1\n'
else
  printf 'supervisor_signed_in=0\n'
fi
if [ -f "$root/claude-current" ] && [ ! -L "$root/claude-current" ]; then
  attempt=$(cat "$root/claude-current")
  case "$attempt" in "$root"/auth.claude.*)
    if [ -d "$attempt" ] && [ ! -L "$attempt" ] && [ ! -L "$attempt/.yoke-owned" ] && [ "$(cat "$attempt/.yoke-owned" 2>/dev/null)" = 'Yoke worker Claude sign-in' ]; then
      owner=$(cat "$attempt/pid" 2>/dev/null)
      case "$owner" in ''|*[!0-9]*) ;; *)
        if kill -0 "$owner" 2>/dev/null && [ -f "$attempt/url" ] && [ ! -L "$attempt/url" ]; then
          printf 'signin_url=%s\n' "$(head -c 8192 "$attempt/url")"
        fi ;;
      esac
    fi ;;
  esac
fi
exit 0
