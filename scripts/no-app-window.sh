#!/usr/bin/env bash
# Claude Code PreToolUse hook (.claude/settings.json): refuse Bash commands that would
# open a Yoke window. An agent's run puts a window over the person's own Yoke on their
# screen; check changes with tests, dev/mock.html in a headless browser, or CI instead.
# Set YOKE_AGENT_MAY_OPEN_APP=1 in the agent's environment when a window is wanted.
# Best-effort text matching of the usual spellings, not a sandbox.
set -uo pipefail
[ "${YOKE_AGENT_MAY_OPEN_APP:-}" = 1 ] && exit 0

if ! command -v jq >/dev/null; then
  echo "no-app-window: jq not found, so commands are not checked" >&2
  exit 0
fi
cmd="$(jq -r '.tool_input.command // empty')" || exit 0
end='($|[^-[:alnum:]_.])'
# Where a command word starts: line start, after ; & | ( $( or -c " (bash -c "…"),
# past VAR=x, and past wrappers such as exec, nohup, env -u X, timeout 5, sudo.
wrap='(exec|nohup|time|sudo|caffeinate|arch|env|timeout)( +-[^ ]+( +[^- ][^ ]*)?)*( +[0-9.]+[smh]?)?'
run="(^|[;&|(]|\\\$\\(|-c +[\"']) *([[:alnum:]_]+=(\"[^\"]*\"|'[^']*'|[^ ]*) +|$wrap +)*"
patterns=(
  "${run}[^ ;&|\"']*target/(debug|release)/yoke$end"  # the app binary, not yoke-chat and the other checks
  "${run}[^ ;&|\"']*Yoke\.app/Contents/MacOS/yoke$end"
  "${run}((npx|bunx|pnpm|yarn|cargo|npm( +run)?) +)?tauri( +--)? +([^ ]+ +)*dev$end"
  "${run}cargo +(\+[^ ]+ +)?run$end"                   # src-tauri's default binary is the app
  "${run}open +([^ ]+ +)*([^ ]*Yoke\.app|-a +[\"']?Yoke$end)"
)
for p in "${patterns[@]}"; do
  printf '%s\n' "$cmd" | grep -Eq -- "$p" || continue
  if [[ "$p" == *"cargo +"* ]] && printf '%s\n' "$cmd" | grep -Eq -- "--bin[ =]yoke-[[:alnum:]-]+"; then
    continue
  fi
  echo "Refused: this would open a Yoke window on the screen of the person using this Mac." >&2
  echo "Check app changes with cargo test, npm test, dev/mock.html in a headless browser, or CI." >&2
  echo "If they asked for the app to open, rerun with YOKE_AGENT_MAY_OPEN_APP=1 set for the agent." >&2
  exit 2
done
exit 0
