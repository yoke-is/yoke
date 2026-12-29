#!/usr/bin/env bash
# Claude Code Stop hook (.claude/settings.json): when this branch changed Rust code
# (committed or not, compared with where it left origin/main), run `cargo check` before
# the agent stops, and send it back to work if that fails. A state that passed (the
# branch's src-tauri diff, untracked files included) is remembered, so turns that change
# no Rust don't build again. A cheap first check with the
# features CI's main test job passes, not CI itself: clippy, test code and the voice build
# are still checked there.
# A second stop right after a failure (stop_hook_active) is let through, so a failure
# the agent can't fix doesn't loop.
set -uo pipefail
input="$(cat)"
printf '%s' "$input" | grep -Eq '"stop_hook_active"[[:space:]]*:[[:space:]]*true' && exit 0
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0
[ -d src-tauri ] || exit 0
base="$(git merge-base HEAD origin/main 2>/dev/null || git rev-parse HEAD 2>/dev/null)" || exit 0
changed="$( { git diff --name-only "$base" -- src-tauri; git ls-files --others --exclude-standard -- src-tauri; } 2>/dev/null)"
printf '%s\n' "$changed" | grep -Eq '(\.rs|/Cargo\.(toml|lock))$' || exit 0
gitdir="$(git rev-parse --absolute-git-dir 2>/dev/null)" && stamp="$gitdir/stop-cargo-check.ok" || stamp=/dev/null
state="$( { echo "$base"; printf '%s\n' "$changed"; git diff "$base" -- src-tauri
  git ls-files --others --exclude-standard -z -- src-tauri | xargs -0 git hash-object --; } 2>/dev/null | git hash-object --stdin)"
[ -n "$state" ] && [ "$(cat "$stamp" 2>/dev/null)" = "$state" ] && exit 0
# roborev's daemon runs its review agents in the author's worktree, so they get this hook
# too. They change no code (a daemon fix job only captures a patch, checked wherever it is
# applied), and the message an agent writes after a hook complaint is what roborev stores
# as the review. So say nothing under the daemon: run directly, or as a script under
# bash/sh/zsh/env.
under_roborev_daemon() {
  local pid=$PPID cmd first second third _rest
  while [ "${pid:-0}" -gt 1 ]; do
    cmd="$(ps -ww -o command= -p "$pid" 2>/dev/null)" || return 1
    read -r first second third _rest <<< "$cmd"
    case "${first##*/}" in bash|sh|zsh|env) first="$second"; second="$third" ;; esac
    [ "${first##*/}" = roborev ] && [ "$second" = daemon ] && return 0
    pid="$(ps -o ppid= -p "$pid" 2>/dev/null)"; pid="${pid//[[:space:]]/}"
  done
  return 1
}
under_roborev_daemon && exit 0
# A session launched from a GUI can lack ~/.cargo/bin on PATH; use rustup's cargo there.
# With no cargo at all there is nothing to check, and a complaint only sends the agent
# back to write about the hook.
if ! command -v "${YOKE_CARGO:-cargo}" >/dev/null 2>&1; then
  [ -x "$HOME/.cargo/bin/cargo" ] || exit 0
  export YOKE_CARGO="$HOME/.cargo/bin/cargo"
fi
cargo_slot="$(cd "$(dirname "$0")" && pwd)/cargo-slot.sh"
cd src-tauri || exit 0
# Takes one of the machine-wide cargo slots, so many agents stopping at once don't all build. Claude Code
# ends this hook after 600 s (.claude/settings.json), so the wait for a slot leaves time for the check.
if ! out="$(YOKE_SLOT_TIMEOUT=240 bash "$cargo_slot" check --quiet --features dev-tools,update-e2e 2>&1)"; then
  printf '%s\n' "$out" | tail -n 40 >&2
  echo "cargo check failed for this branch's Rust changes; fix it before stopping." >&2
  exit 2
fi
printf '%s\n' "$state" > "$stamp"
exit 0
