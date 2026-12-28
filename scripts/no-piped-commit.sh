#!/usr/bin/env bash
# Claude Code PreToolUse hook (.claude/settings.json): refuse a git commit or push chained with &&
# onto a pipeline (`cargo clippy | tail -3 && git commit`). A pipeline's status is its last
# command's, so tail or grep succeeds and the commit goes in after the check failed. Allowed when
# the command sets pipefail or reads PIPESTATUS. Best-effort text matching, not a sandbox: quoted
# text, comments and heredoc bodies are dropped first, so a | in a commit message is no pipe. An
# escaped quote outside quotes (\') or a $'...' string can still confuse it.
set -uo pipefail
for tool in jq perl; do
  command -v $tool >/dev/null || { echo "no-piped-commit: $tool not found, so commits are not checked" >&2; exit 0; }
done
cmd=$(jq -r '.tool_input.command // empty' 2>/dev/null) || exit 0

# Heredoc bodies out (not a <<< here-string), then quoted text and comments in one pass from the
# left, so a quote inside the other kind or inside a comment opens nothing, then backslash line
# continuations joined. What is left is the shell's own words.
text=$(awk '
  end != "" { t = $0; sub(/^\t+/, "", t); if (t == end) end = ""; next }
  { print; if (match($0, /(^|[^<])<<-?[ \t]*["\047]?[A-Za-z_][A-Za-z0-9_]*/)) { end = substr($0, RSTART, RLENGTH); sub(/^[^<]?<<-?[ \t]*["\047]?/, "", end) } }
' <<<"$cmd" | perl -0pe "s/'[^']*'|\"(?:[^\"\\\\]|\\\\[\s\S])*\"|(?:^|(?<=[\s;&|(]))#[^\n]*//gm; s/\\\\\n//g")
status_kept='set[[:space:]]+-[a-z]*o[[:space:]]+pipefail|PIPESTATUS'
[[ $text =~ $status_kept ]] && exit 0

AND=$'\x02' OR=$'\x01'
# git's first word that isn't an option (-C DIR and -c K=V take one) is commit or push.
verb='(^|[[:space:](])git([[:space:]]+-[Cc][[:space:]]+[^[:space:]]+|[[:space:]]+-[^[:space:]]+)*[[:space:]]+(commit|push)([[:space:]]|$)'
armed= carry=
# One list per line or `;`, each starting unarmed, unless the line before ended in && (the list
# goes on) or | (the pipeline goes on, so this line's first command is piped).
while IFS= read -r list; do
  # A blank line (a comment, once stripped) leaves the list as it was.
  [[ $list == *[![:space:]]* ]] || continue
  case $carry in '&&') ;; '|') armed= list="|$list" ;; *) armed= ;; esac
  trimmed=${list%"${list##*[![:space:]]}"}
  case $trimmed in *'&&') carry='&&' ;; *'||') carry= ;; *'|') carry='|' ;; *) carry= ;; esac
  list=${list//'||'/$OR}
  list=${list//'&&'/$AND}
  while [ -n "$list" ]; do
    seg=${list%%[$AND$OR]*}
    rest=${list:${#seg}}
    op=${rest:0:1}
    list=${rest:1}
    if [ -n "$armed" ] && [[ $seg =~ $verb ]]; then
      printf '%s\n' "Refused: a git ${BASH_REMATCH[3]} chained with && onto a pipeline runs on the last command's status" \
        "(tail, grep), not the check's, so it goes in after the check failed. Run the check unpiped, add" \
        "set -o pipefail, or commit in a separate step after reading the result." >&2
      exit 2
    fi
    if [ "$op" = "$AND" ] && [[ $seg == *'|'* ]]; then armed=1; fi
  done
done <<<"$(tr ';' '\n' <<<"$text")"
exit 0
