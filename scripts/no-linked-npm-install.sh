#!/usr/bin/env bash
# Claude Code PreToolUse hook (.claude/settings.json): refuse an npm command that rewrites
# node_modules (ci, install, uninstall, update, prune, dedupe) when that node_modules is a
# symlink. On a Mac many agents share, checkouts link node_modules to one shared copy per
# package-lock.json; npm ci through the link empties that copy for every checkout using it.
# Follows a `cd DIR` earlier in the command and --prefix. Best-effort text matching, not a sandbox.
set -uo pipefail
command -v jq >/dev/null || exit 0
input=$(cat)
cmd=$(jq -r '.tool_input.command // empty' <<<"$input" 2>/dev/null) || exit 0
dir=$(jq -r '.cwd // empty' <<<"$input" 2>/dev/null) || exit 0
[ -n "$dir" ] || dir=$PWD

verbs=' ci clean-install ic install-clean isntall install i in add it install-test uninstall remove rm un r update up upgrade prune dedupe ddp '
resolve() { case $1 in /*) printf '%s' "$1" ;; *) printf '%s/%s' "$dir" "$1" ;; esac; }

# One command per ; & | or newline. Quotes are not parsed: a quoted "npm ci" is not at a
# command's start, so it never matches.
while IFS= read -r seg; do
  read -ra w <<<"$seg" || true
  i=0
  while [ $i -lt ${#w[@]} ] && [[ ${w[$i]} =~ ^[A-Za-z_][A-Za-z0-9_]*= || ${w[$i]} =~ ^(exec|time|env|command|sudo|nohup)$ ]]; do i=$((i + 1)); done
  [ $i -lt ${#w[@]} ] || continue
  case ${w[$i]} in
    cd) [ -n "${w[$((i + 1))]:-}" ] && dir=$(resolve "${w[$((i + 1))]}"); continue ;;
    npm | */npm) ;;
    *) continue ;;
  esac
  target=$dir verb=
  for ((j = i + 1; j < ${#w[@]}; j++)); do
    case ${w[$j]} in
      --prefix=*) target=$(resolve "${w[$j]#--prefix=}") ;;
      --prefix) j=$((j + 1)); target=$(resolve "${w[$j]:-.}") ;;
      -*) ;;
      *) [ -z "$verb" ] && verb=${w[$j]} ;;
    esac
  done
  [[ -n $verb && $verbs == *" $verb "* ]] || continue
  if [ -L "$target/node_modules" ]; then
    echo "Refused: $target/node_modules is a link to a node_modules that other checkouts share." >&2
    echo "npm $verb would rewrite it for all of them. Relink it with this Mac's shared-copy setup," >&2
    echo "or, to install packages of your own, remove the link first (rm node_modules, not rm -r)." >&2
    exit 2
  fi
done < <(printf '%s\n' "$cmd" | tr ';&|' '\n\n\n')
exit 0
