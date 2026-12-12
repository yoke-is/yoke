#!/usr/bin/env bash
# Claude Code Stop hook (.claude/settings.json): when this branch changed Rust code
# (committed or not, compared with where it left origin/main), run `cargo check` before
# the agent stops, and send it back to work if that fails. A cheap first check with CI's
# default features, not CI itself: clippy, tests and the voice build still run there.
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
cd src-tauri || exit 0
if ! out="$(cargo check --quiet --features dev-tools,update-e2e 2>&1)"; then
  printf '%s\n' "$out" | tail -n 40 >&2
  echo "cargo check failed for this branch's Rust changes; fix it before stopping." >&2
  exit 2
fi
exit 0
