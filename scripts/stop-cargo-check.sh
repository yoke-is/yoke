#!/usr/bin/env bash
# Claude Code Stop hook (.claude/settings.json): when the session changed Rust files,
# run `cargo check` before the agent stops, and send it back to work if that fails.
# Exits 0 (stop) when nothing under src-tauri/ changed, or when this hook already
# sent the agent back once (stop_hook_active), so a failure it can't fix doesn't loop.
set -uo pipefail
input="$(cat)"
if command -v jq >/dev/null && [ "$(printf '%s' "$input" | jq -r '.stop_hook_active // false' 2>/dev/null)" = true ]; then
  exit 0
fi
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0
[ -n "$(git status --porcelain -- src-tauri 2>/dev/null)" ] || exit 0
cd src-tauri || exit 0
if ! out="$(cargo check --quiet --features dev-tools 2>&1)"; then
  printf '%s\n' "$out" | tail -n 40 >&2
  echo "cargo check failed for the Rust changes in this session; fix it before stopping." >&2
  exit 2
fi
exit 0
