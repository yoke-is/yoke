#!/usr/bin/env bash
# Tests for scripts/no-loud-roborev-review.sh, the Claude Code hook that refuses `roborev review`
# without --quiet, which reinstalls the post-commit hook every checkout on a Mac can share.
# Run: bash scripts/tests/no-loud-roborev-review.test.sh
set -uo pipefail
cd "$(dirname "$0")/../.."

failures=0
verdict() {
  jq -n --arg c "$1" '{tool_name: "Bash", tool_input: {command: $c}}' 2>/dev/null |
    bash scripts/no-loud-roborev-review.sh >/dev/null 2>&1
  local status=${PIPESTATUS[1]}
  case $status in 0) echo allow ;; 2) echo block ;; *) echo "error $status" ;; esac
}
expect() {
  local got; got="$(verdict "$2")"
  if [ "$got" = "$1" ]; then echo "ok   $1: $2"; else echo "FAIL $2: expected $1, got $got"; failures=$((failures + 1)); fi
}

expect block 'roborev review'
expect block 'roborev review 5d6258e1'
expect block '/Users/me/.local/bin/roborev review 5d6258e1'
expect block 'cd /tmp/checkout && roborev review HEAD'
# The way it went wrong: a full path, a quoted ref, a redirection and a pipe.
expect block 'cd /tmp/checkout; H=$(git rev-parse HEAD); /Users/me/.local/bin/roborev review "$H" 2>&1 | tail -3; sleep 5'
expect block 'roborev review --branch --wait'
expect block 'PATH=$HOME/.local/bin:$PATH roborev review HEAD'
expect block '"$HOME/.local/bin/roborev" review HEAD'
expect block "'/Users/me/.local/bin/roborev' review HEAD"
expect block 'roborev -v review HEAD'
expect block 'roborev --server 127.0.0.1:7373 review HEAD'
expect block 'roborev review --quiet=false HEAD'
expect block 'for s in a b; do roborev review $s; done'
expect block 'out=$(roborev review HEAD)'
expect block 'echo "$(roborev review "$SHA")"'
expect block 'echo "`roborev review HEAD`"'
expect block 'roborev \
  review HEAD'
# A redirection can stand anywhere among the words, and its file is no option or subcommand.
expect block 'roborev 2>review.log review HEAD'
expect block 'roborev 2> review.log review HEAD'
expect block 'roborev >/dev/null 2>&1 review HEAD'
expect block 'roborev &>review.log review HEAD'
expect block 'roborev >|review.log review HEAD'
expect block 'roborev </dev/null review HEAD'
expect block 'roborev <<<"some text" review HEAD'
expect block 'roborev >"my log.txt" review HEAD'
expect block 'roborev > >(tee review.log) review HEAD'
expect block 'roborev >$(date +%F).log review HEAD'
expect block '>review.log roborev review HEAD'
expect block 'roborev review HEAD > --quiet'
expect block 'roborev review HEAD 2>--quiet'
expect block "roborev review HEAD > '--quiet'"
expect block 'echo hi > $(roborev review HEAD)'
expect block 'roborev --server $(cat addr) review HEAD'
# A --quiet that belongs to another command doesn't count.
expect block 'roborev review $(git fetch --quiet; git rev-parse HEAD)'
expect block 'roborev review HEAD && git fetch --quiet origin'
expect block 'git fetch --quiet origin; roborev review HEAD'
expect block 'roborev review HEAD # not --quiet'
expect block "cat <<'EOF' > notes.txt
text
EOF
roborev review HEAD"

expect allow 'roborev review --quiet 5d6258e1'
expect allow 'roborev review 5d6258e1 --quiet'
expect allow 'roborev review -q HEAD'
expect allow "roborev review '--quiet' HEAD"
expect allow 'cd /tmp/checkout && /Users/me/.local/bin/roborev review --quiet "$H" 2>&1 | tail -3'
expect allow 'roborev review "$H" 2>&1 --quiet'
expect allow 'roborev review HEAD --quiet > review.log'
expect allow 'roborev >review.log review --quiet HEAD'
expect allow 'roborev review HEAD >review.log --quiet'
expect allow 'roborev review $(git rev-parse HEAD) --quiet'
expect allow 'roborev review `git rev-parse HEAD` --quiet'
expect allow 'echo "$(roborev review "$SHA" --quiet)"'
expect allow 'roborev review \
  --quiet HEAD'
expect allow 'roborev review --help'
expect allow 'roborev help review'
expect allow 'roborev show --job 137272'
expect allow 'roborev wait HEAD'
expect allow 'bash $KITCHEN_NOTES/roborev-jobs.sh --review 5d6258e1'
expect allow 'git status'
# Naming the command isn't running it.
expect allow "grep -rn 'roborev review' AGENTS.md"
expect allow 'git commit -m "Say when roborev review is refused"'
expect allow "git commit -m \"don't run roborev review by hand\""
expect allow 'printf "%s\n" roborev review HEAD'
expect allow 'echo roborev review HEAD'
expect allow 'grep -rn roborev review AGENTS.md'
expect allow 'rg roborev review AGENTS.md'
expect block 'echo asking; roborev review HEAD'
expect allow 'git status # then roborev review HEAD'
expect allow "cat > notes.md <<'EOF'
roborev review HEAD
EOF"
expect allow 'git commit -q -F - <<MSG
roborev review HEAD
MSG'

# The refusal says what to run instead.
said=$(jq -n '{tool_input: {command: "roborev review HEAD"}}' | bash scripts/no-loud-roborev-review.sh 2>&1)
for want in 'roborev-jobs.sh --review SHA' 'roborev review --quiet SHA'; do
  case $said in *"$want"*) echo "ok   names: $want" ;; *) echo "FAIL refusal doesn't name: $want"; failures=$((failures + 1)) ;; esac
done

if [ "$failures" -gt 0 ]; then echo "$failures failure(s)"; exit 1; fi
echo "all passed"
