#!/usr/bin/env bash
# Claude Code Stop hook (.claude/settings.json): when this branch changed Rust code
# (committed or not, compared with where it left origin/main), run `cargo check` before
# the agent stops, and send it back to work if that fails. A state that passed is
# remembered, so turns that change no Rust don't build again. A cheap first check with the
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
stamp="$(git rev-parse --path-format=absolute --git-path stop-cargo-check.ok 2>/dev/null)" || stamp=/dev/null
state="$( { git rev-parse HEAD; git diff "$base" -- src-tauri; printf '%s\n' "$changed"; } 2>/dev/null | git hash-object --stdin)"
[ "$(cat "$stamp" 2>/dev/null)" = "$state" ] && exit 0
cd src-tauri || exit 0
if ! out="$(cargo check --quiet --features dev-tools,update-e2e 2>&1)"; then
  printf '%s\n' "$out" | tail -n 40 >&2
  echo "cargo check failed for this branch's Rust changes; fix it before stopping." >&2
  exit 2
fi
printf '%s\n' "$state" > "$stamp"
exit 0
