#!/usr/bin/env bash
# Claude Code PreToolUse hook (.claude/settings.json): refuse Bash commands that would
# open a Yoke window. An agent's run puts a window over the person's own Yoke on their
# screen; check changes with tests, dev/mock.html in a headless browser, or CI instead.
# Set YOKE_AGENT_MAY_OPEN_APP=1 in the agent's environment when a window is wanted.
# Best-effort text matching of the usual spellings, not a sandbox. A ; & | ( inside quotes on
# one line doesn't start a command. Every newline does, and from a quoted -c or eval string, a
# $( or backtick in double quotes, or a quote left open at a line's end, splitting ignores
# quotes, so a heredoc line, or a line of multi-line quoted text, that starts like a launch
# (or has one after a ;) is refused too.
set -uo pipefail
[ "${YOKE_AGENT_MAY_OPEN_APP:-}" = 1 ] && exit 0

if ! command -v jq >/dev/null; then
  echo "no-app-window: jq not found, so commands are not checked" >&2
  exit 0
fi
cmd="$(jq -r '.tool_input.command // empty' | tr '\t' ' ')" || exit 0

end='($|[^-[:alnum:]_.])'
# A segment's command word comes after VAR=x words, control words (then, do, {, !),
# wrappers (env -u X, timeout 5, sudo…) and a shell's -c quote.
wrap='(exec|nohup|time|sudo|caffeinate|arch|env|timeout)( +-[^ ]+( +[^- ][^ ]*)?)*( +[0-9.]+[smh]?)?'
start="^ *([[:alnum:]_]+=(\"[^\"]*\"|'[^']*'|[^ ]*) +|(then|do|else|elif|if|while|until|\\{|!) +|$wrap +|[^ ]*sh( +-[[:alpha:]]+)* +-[[:alpha:]]*c +[\"'])*"
flags='( +-[^ ]+)*'
cargo_run="${start}cargo$flags +(\+[^ ]+ +)?(run|r)$end" # src-tauri's default binary is the app
patterns=(
  "${start}[^ \"']*target/(debug|release)/yoke$end" # the app binary, not yoke-chat and the other checks
  "${start}[^ \"']*Yoke\.app/Contents/MacOS/yoke$end"
  "${start}((npx|bunx|cargo|(npm|pnpm|yarn|bun)( +(run|exec))?)$flags +)?tauri$flags( +--)? +dev$end"
  "$cargo_run"
  "${start}[^ ]*open +([^ ]+ +)*([^ ]*Yoke\.app|-a +[\"']?Yoke$end)"
)
cli='--bin[ =]yoke-[[:alnum:]-]+' # cargo run of a command-line check, before any --
shell_c='(^| )(-[[:alpha:]]*c|eval) +$' # a quote opened here holds commands

refuse() {
  echo "Refused: this would open a Yoke window on the screen of the person using this Mac." >&2
  echo "Check app changes with cargo test, npm test, dev/mock.html in a headless browser, or CI." >&2
  echo "If they asked for the app to open, rerun with YOKE_AGENT_MAY_OPEN_APP=1 set for the agent." >&2
  exit 2
}
any=(); for p in "${patterns[@]}"; do any+=(-e "$p"); done
# One grep picks out the segments that match any pattern, so a long heredoc doesn't start several per line.
while IFS= read -r seg; do
  for i in "${!patterns[@]}"; do
    printf '%s\n' "$seg" | grep -Eq -- "${patterns[$i]}" || continue
    if [ "${patterns[$i]}" = "$cargo_run" ] && printf '%s\n' "${seg%% -- *}" | grep -Eq -- "$cli"; then continue; fi
    refuse
  done
done < <(printf '%s\n' "$cmd" | awk -v shc="$shell_c" '
  # One segment per command: ; & | ( and a newline end one. Inside quotes they do not. Where the
  # quotes cannot be trusted (a quoted string after a -c flag or eval, which is itself commands,
  # a $( or backtick inside double quotes, or a quote still open at the end of a line), this line
  # from there on and every later line split as if there were no quotes.
  {
    n = split($0, ch, ""); seg = ""; q = ""
    for (i = 1; i <= n; i++) {
      c = ch[i]
      if (c == "\\" && !loose && q != "'\''") { seg = seg c ch[i + 1]; i++; continue }
      if (q != "") {
        if (q == "\"" && (c == "`" || (c == "(" && ch[i - 1] == "$"))) { loose = 1; q = ""; print seg; seg = ""; continue }
        if (c == q) q = ""
        seg = seg c; continue
      }
      if (!loose && (c == "\"" || c == "'\''")) {
        if (seg ~ shc) loose = 1
        else q = c
        seg = seg c; continue
      }
      if (index(";&|(", c)) { print seg; seg = ""; continue }
      seg = seg c
    }
    if (q != "") loose = 1
    print seg
  }' | grep -E "${any[@]}")
exit 0
