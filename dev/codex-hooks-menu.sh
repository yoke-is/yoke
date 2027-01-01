#!/bin/sh
# Opens the real Codex at its "Hooks need review" menu, presses the keys you name and prints the
# screen before and after each: what Yoke presses there is checked against Codex itself.
#
#   sh dev/codex-hooks-menu.sh            the menu as it opens
#   sh dev/codex-hooks-menu.sh 2 Enter    the menu, then after 2, then after Return
#
# Keys are tmux's names. CODEX=/path/to/codex picks another Codex. Each run starts afresh in a
# throwaway home, project and tmux server, removed at the end. Nobody is signed in, the model's
# address goes nowhere and the hook it asks about only runs `true`.
set -eu
codex=$(command -v "${CODEX:-codex}") || { echo "no Codex here: ${CODEX:-codex}" >&2; exit 2; }
command -v tmux >/dev/null || { echo "tmux isn't installed" >&2; exit 2; }
# Cleaning up deletes $root, so it is only ever a folder this run made: `cd ""` stays where it is.
made=$(mktemp -d /tmp/codex-menu.XXXXXX) && [ -n "$made" ] || { echo "couldn't make a folder in /tmp" >&2; exit 2; }
root=$(cd "$made" && pwd -P)
# Codex gets its environment from this tmux server: nothing of the caller's, such as a key, reaches it.
t() {
  env -i PATH="$PATH" LANG=en_US.UTF-8 HOME="$root/home" CODEX_HOME="$root/home/.codex" \
    GIT_ALLOW_PROTOCOL=file tmux -u -S "$root/tmux" -f /dev/null "$@"
}
cleanup() {
  t kill-server 2>/dev/null || true
  # Codex can still be writing its home for a moment after its terminal has gone.
  for _ in 1 2 3 4 5; do
    rm -rf "$root" 2>/dev/null && return
    sleep 1
  done
  echo "couldn't remove $root" >&2
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

mkdir -p "$root/home/.codex" "$root/project/.codex"
git init -q "$root/project"
cat > "$root/home/.codex/config.toml" <<END
model = "none"
model_provider = "nowhere"
check_for_update_on_startup = false
[analytics]
enabled = false
[model_providers.nowhere]
name = "nowhere"
base_url = "http://127.0.0.1:9/v1"
[projects."$root/project"]
trust_level = "trusted"
END
cat > "$root/project/.codex/hooks.json" <<'END'
{"hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": "true"}]}]}}
END

screen() { t capture-pane -p -t menu 2>/dev/null || echo "(Codex has closed)"; }
show() { echo "== $1"; screen | grep . || true; }

"$codex" --version 2>/dev/null
# GIT_ALLOW_PROTOCOL above stops Codex cloning its plugin list, and --no-daemon its helpers: both
# outlive the terminal.
t new-session -d -s menu -x 110 -y 34 -c "$root/project" "$codex" --no-daemon
tries=0
until screen | grep -q 'Hooks need review'; do
  tries=$((tries + 1))
  if [ "$tries" -gt 60 ]; then
    show "no hooks menu after 60 seconds" >&2
    exit 1
  fi
  sleep 1
done
sleep 1
show "the menu"
for key; do
  t send-keys -t menu "$key"
  sleep 2
  show "after $key"
  if screen | grep -q 'Hooks need review'; then echo "-- the question is still up"; else echo "-- the question has gone"; fi
done
