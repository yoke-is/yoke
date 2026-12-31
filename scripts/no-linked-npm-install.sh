#!/usr/bin/env bash
# Claude Code PreToolUse hook (.claude/settings.json): refuse an npm command that rewrites
# node_modules (ci, install, uninstall, update, prune, dedupe) when that node_modules is a
# symlink. On a Mac many agents share, checkouts link node_modules to one shared copy per
# package-lock.json; npm ci through the link empties that copy for every checkout using it.
# Follows a `cd DIR` earlier in the command and --prefix, and refuses when a cd's folder can't
# be read from the text ($VAR, backticks). Best-effort text matching, not a sandbox: quotes
# aren't parsed, so a ; or newline inside quoted text followed by `npm ci` is refused too. So is
# a heredoc line that starts like one, unless the delimiter is quoted (<<'EOF') and nothing else in
# the command could run the text (a shell, a .sh file, eval, source, make, chmod).
set -uo pipefail
command -v jq >/dev/null || { echo "no-linked-npm-install: jq not found, so npm commands are not checked" >&2; exit 0; }
input=$(cat)
cmd=$(jq -r '.tool_input.command // empty' <<<"$input" 2>/dev/null) || exit 0
dir=$(jq -r '.cwd // empty' <<<"$input" 2>/dev/null) || exit 0
[ -n "$dir" ] || dir=$PWD

# The command without its quoted-delimiter heredoc bodies. One whose closing line never comes stays,
# so a << that opens no heredoc can't hide the commands after it.
prose=$(awk '
  end != "" { body = body $0 "\n"; t = $0; sub(/^\t+/, "", t); if (t == end) end = body = ""; next }
  { print; if (match($0, /(^|[^<])<<-?[ \t]*("[^"]+"|\047[^\047]+\047)/)) { end = substr($0, RSTART, RLENGTH - 1); sub(/^[^"\047]*["\047]/, "", end) } }
  END { printf "%s", body }
' <<<"$cmd")
runs='(^|[^[:alnum:]_-])((ba|z|da|k|fi|s)?sh|eval|source|make|chmod)([^[:alnum:]_-]|$)|(^|[;&|(])[[:space:]]*\.[[:space:]]'
grep -Eq -- "$runs" <<<"$prose" || cmd=$prose

verbs=' ci clean-install ic install-clean isntall install i in add it install-test uninstall remove rm un r update up upgrade prune dedupe ddp '
# Commands that leave node_modules alone; anything after them is their own arguments.
others=' run run-script rum urn test t tst start stop restart exec x view v info show ls list ll la outdated pack publish version config c get set help why explain audit doctor root bin prefix whoami search s cache '
unquote() { local p=${1#[\"\']}; p=${p%[\"\']}; case $p in "~") p=$HOME ;; "~/"*) p=$HOME/${p#\~/} ;; esac; printf '%s' "$p"; }
# '?' is a folder the text doesn't tell (a $VAR, a backtick, cd -), and anything relative to it.
resolve() { case $1 in *'$'* | *'`'* | -) printf '?' ;; /*) printf '%s' "$1" ;; *) [ "$dir" = '?' ] && printf '?' || printf '%s/%s' "$dir" "$1" ;; esac; }
# npm works in the nearest folder up that has package.json or node_modules.
project() { local d=$1; while [[ $d == /?* ]] && [ ! -e "$d/package.json" ] && [ ! -e "$d/node_modules" ]; do d=$(dirname "$d"); done; printf '%s' "$d"; }
# npm flags whose value is the next word, so it isn't read as the command.
valued=' -w --workspace --loglevel --cache --userconfig --globalconfig --registry --tag --omit --include --before --location '
q="[\"']"
refuse() { printf '%s\n' "Refused: $1" "npm $verb would rewrite a node_modules that other checkouts share. Relink it with this Mac's" \
  "shared-copy setup, or, to install packages of your own, remove the link first (rm node_modules, not rm -r)." >&2; exit 2; }

while IFS= read -r seg; do
  read -ra w <<<"$seg" || true
  i=0
  while [ $i -lt ${#w[@]} ]; do
    word=${w[$i]#[({]}
    if [ -z "$word" ] || [[ $word =~ ^[A-Za-z_][A-Za-z0-9_]*= || $word =~ ^(exec|time|env|command|sudo|nohup)$ ]]; then
      i=$((i + 1)); while [ $i -lt ${#w[@]} ] && [[ ${w[$i]} == -* ]]; do i=$((i + 1)); done
    else break; fi
  done
  [ $i -lt ${#w[@]} ] || continue
  case ${w[$i]#[({]} in
    cd) j=$((i + 1)); while [[ ${w[$j]:-} == -?* ]]; do j=$((j + 1)); done; p=${w[$j]:-}
        # A quoted folder with spaces was split into words: join them up to the closing quote.
        while [[ $p =~ ^$q && ! $p =~ .$q$ && $((j + 1)) -lt ${#w[@]} ]]; do j=$((j + 1)); p="$p ${w[$j]}"; done
        [ -n "$p" ] && dir=$(resolve "$(unquote "$p")"); continue ;;
    npm | */npm) ;;
    *) continue ;;
  esac
  target=$dir verb= local_tree=1
  for ((j = i + 1; j < ${#w[@]}; j++)); do
    a=${w[$j]%[)\}]}
    case $a in
      --prefix=*) target=$(resolve "$(unquote "${a#--prefix=}")") ;;
      --prefix | -C) j=$((j + 1)); target=$(resolve "$(unquote "${w[$j]:-.}")") ;;
      --global | --global=true | --location=global | --dry-run | --package-lock-only | -g* | -[!-]*g*) local_tree= ;;
      -*) [[ $valued == *" $a "* ]] && j=$((j + 1)) ;;
      *) [ -n "$verb" ] && continue
         if [[ $verbs == *" $a "* ]]; then verb=$a; elif [[ $others == *" $a "* ]]; then break; fi ;;
    esac
  done
  [ -n "$verb" ] && [ -n "$local_tree" ] || continue
  [ "$target" != '?' ] || refuse "the folder this runs in comes from a variable or cd -, so its node_modules can't be checked; cd to the literal path first."
  root=$(project "$target")
  [ ! -L "$root/node_modules" ] || refuse "$root/node_modules is a link."
done < <(printf '%s\n' "$cmd" | tr ';&|' '\n\n\n')
exit 0
