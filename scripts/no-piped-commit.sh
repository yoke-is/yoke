#!/usr/bin/env bash
# Claude Code PreToolUse hook (.claude/settings.json): refuse a git commit or push chained with &&
# onto a pipeline (`cargo clippy | tail -3 && git commit`). A pipeline's status is its last
# command's, so tail or grep succeeds and the commit goes in after the check failed. Allowed when
# the command sets pipefail or reads PIPESTATUS. Best-effort text matching, not a sandbox: quoted
# text and heredoc bodies are dropped first, so a | in a commit message is no pipe, and an
# escaped quote can confuse it.
set -uo pipefail
command -v jq >/dev/null || { echo "no-piped-commit: jq not found, so commits are not checked" >&2; exit 0; }
cmd=$(jq -r '.tool_input.command // empty' 2>/dev/null) || exit 0
case $cmd in *pipefail* | *PIPESTATUS*) exit 0 ;; esac

# Heredoc bodies out, then quoted text, then one list per line: `;` and newlines run the next
# command whatever the last one's status.
text=$(awk '
  end != "" { t = $0; sub(/^\t+/, "", t); if (t == end) end = ""; next }
  { print; if (match($0, /<<-?[ \t]*["\047]?[A-Za-z_][A-Za-z0-9_]*/)) { end = substr($0, RSTART, RLENGTH); sub(/^<<-?[ \t]*["\047]?/, "", end) } }
' <<<"$cmd" | sed -e "s/'[^']*'//g" -e 's/"[^"]*"//g' | tr ';' '\n')

AND=$'\x02' OR=$'\x01'
git_word='(^|[[:space:](])git[[:space:]]' verb='[[:space:]](commit|push)([[:space:]]|$)'
while IFS= read -r list; do
  list=${list//'||'/$OR}
  list=${list//'&&'/$AND}
  armed=
  while [ -n "$list" ]; do
    seg=${list%%[$AND$OR]*}
    rest=${list:${#seg}}
    op=${rest:0:1}
    list=${rest:1}
    if [ -n "$armed" ] && [[ $seg =~ $git_word ]] && [[ $seg =~ $verb ]]; then
      printf '%s\n' "Refused: a git ${BASH_REMATCH[1]} chained with && onto a pipeline runs on the last command's status" \
        "(tail, grep), not the check's, so it goes in after the check failed. Run the check unpiped, add" \
        "set -o pipefail, or commit in a separate step after reading the result." >&2
      exit 2
    fi
    if [ "$op" = "$AND" ] && [[ $seg == *'|'* ]]; then armed=1; fi
  done
done <<<"$text"
exit 0
