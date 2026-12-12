#!/usr/bin/env bash
# Claude Code PreToolUse hook (.claude/settings.json): refuse Bash commands that would
# open a Yoke window. An agent's run puts a window over the person's own Yoke on their
# screen; check changes with tests, dev/mock.html in a headless browser, or CI instead.
# Set YOKE_AGENT_MAY_OPEN_APP=1 in the agent's environment when a window is wanted.
set -uo pipefail
[ "${YOKE_AGENT_MAY_OPEN_APP:-}" = 1 ] && exit 0

cmd="$(jq -r '.tool_input.command // empty' 2>/dev/null)" || exit 0
end='($|[^-[:alnum:]_.])'
# Where a command starts: line start, after ; & | ( $( , past VAR=x and exec/nohup/env/time.
run='(^|[;&|(]|\$\() *([[:alnum:]_]+=[^ ]* +|(exec|nohup|env|time) +)*[^ ;&|]*'
patterns=(
  "${run}target/(debug|release)/yoke$end"     # the app binary, not yoke-chat and the other checks
  "${run}Yoke\.app/Contents/MacOS/yoke$end"    # an installed or bundled app, run directly
  "tauri[\"' ]+(--[[:alnum:]-]+ +)*dev$end"   # npx/cargo tauri dev
  "tauri +-- +dev$end"                        # npm run tauri -- dev
  "open +(-[[:alpha:]]+ +)*[^ ]*Yoke\.app"     # open …/Yoke.app
  "open +-a +[\"']?Yoke$end"                  # open -a Yoke
)
for p in "${patterns[@]}"; do
  if printf '%s' "$cmd" | grep -Eq -- "$p"; then
    echo "Refused: this would open a Yoke window on the screen of the person using this Mac." >&2
    echo "Check app changes with cargo test, npm test, dev/mock.html in a headless browser, or CI." >&2
    echo "If they asked for the app to open, rerun with YOKE_AGENT_MAY_OPEN_APP=1 set for the agent." >&2
    exit 2
  fi
done
exit 0
