#!/usr/bin/env bash
# Tests for scripts/no-outside-refs.sh, the Claude Code hook that refuses a commit, pull request,
# issue or release whose text links another organisation's issue or pull request.
# Run: bash scripts/tests/no-outside-refs.test.sh
set -uo pipefail
cd "$(dirname "$0")/../.."
repo=$PWD
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

failures=0
verdict() {
  jq -n --arg c "$1" --arg d "$tmp" '{tool_name: "Bash", cwd: $d, tool_input: {command: $c}}' |
    HOME=$tmp OUTSIDE_REFS_TEST_DIR=$tmp bash "$repo/scripts/no-outside-refs.sh" >/dev/null 2>"$tmp/said"
  local status=${PIPESTATUS[1]}
  case $status in 0) echo allow ;; 2) echo block ;; *) echo "error $status" ;; esac
}
expect() {
  local got; got="$(verdict "$2")"
  if [ "$got" = "$1" ]; then echo "ok   $1: $2"; else echo "FAIL $2: expected $1, got $got"; failures=$((failures + 1)); fi
}
mkdir -p "$tmp/sub dir"
echo 'Same as acme/widgets#12.' >"$tmp/bad.md"
echo 'Same as acme/widgets#12.' >"$tmp/sub dir/deep.md"
echo 'Same as upstream PR 12, and yoke-is/yoke#12.' >"$tmp/good.md"

# Every command that posts text, and both ways of writing the reference.
expect block 'git commit -m "Port acme/widgets#12"'
expect block "git -C /tmp/x -c user.name=me commit -am 'Port acme/widgets#12'"
expect block 'git commit -m "See https://github.com/acme/widgets/pull/12"'
expect block 'git commit -m "See github.com/acme/widgets/issues/12#issuecomment-1"'
expect block 'gh pr create --title "Port (acme/widgets#12)" --body x'
expect block 'gh pr edit 3 --body "Port acme/widgets#12"'
expect block 'gh pr comment 3 --body "Port acme/widgets#12"'
expect block 'gh pr review 3 --approve --body "Port acme/widgets#12"'
expect block 'gh pr merge 3 --squash --subject "Port acme/widgets#12"'
expect block 'gh -R yoke-is/yoke issue create --title x --body "Port acme/widgets#12"'
expect block 'gh release create v1 --notes "Port acme/widgets#12"'
expect block 'cd /tmp && npm test && git commit -m "Port acme/widgets#12"'
expect block 'url="$(gh pr create --title x --body "Port acme/widgets#12")"'
expect block 'out=$(gh pr create --title x --body "Port acme/widgets#12")'
expect block 'BODY="Port acme/widgets#12"; gh pr create --title x --body "$BODY"'
expect block "git commit -m \"\$(cat <<'EOF'
It's the same fix as acme/widgets#12
EOF
)\""
expect block "git commit -F - <<'EOF'
Port acme/widgets#12
EOF"

expect block '# Commit the port
git commit -m "Port acme/widgets#12"'
expect block 'git commit -m "Port acme/widgets#12" # the port'
expect block 'gh pr new --title x --body "Port acme/widgets#12"'
expect block 'git \
  commit -m "Port acme/widgets#12"'

# Message files, wherever the command says they are.
expect block 'git commit -F bad.md'
expect block 'git commit -aF bad.md'
expect block 'git commit --file=bad.md'
expect block 'gh pr create --title x --body-file bad.md'
expect block "gh pr comment 3 --body-file=$tmp/bad.md"
expect block 'gh release create v1 -F bad.md'
expect block 'gh release create v1 --notes-file bad.md'
expect block 'gh pr create --title x --body-file "$OUTSIDE_REFS_TEST_DIR/bad.md"'
expect block "S=$tmp; gh pr create --title x --body-file \"\$S/bad.md\""
expect block 'cd "sub dir" && git commit -F deep.md'
expect block 'git -C "sub dir" commit -F deep.md'
expect block 'gh pr create --title x --body "$(cat bad.md)"'
expect block 'gh pr create --title x --body "$(< bad.md)"'
expect block 'gh pr create --title x --body $(cat bad.md)'
expect block 'BODY=$(<bad.md); gh pr create --title x --body "$BODY"'
expect block 'gh pr create --title x --body "$(cat "sub dir/deep.md")"'
expect block 'gh pr create --head $(git branch --show-current) --body-file bad.md'
expect block 'gh pr create --head "$(git branch --show-current)" --body-file bad.md'
expect block 'gh pr create --head $(git branch --show-current) -F - < bad.md'
expect block 'git -C $(git rev-parse --show-toplevel) commit -m "Port acme/widgets#12"'
expect block 'git commit -m Fix#3 -F bad.md'
expect block "git commit -m \$'don\\'t' -F bad.md"
expect block "echo \$'it\\'s'; git commit -m 'Port acme/widgets#12'"
expect block "git commit -m 'one; two' -F bad.md"
expect block 'BODY=$( (date); cat bad.md); gh pr create --title x --body "$BODY"'
expect block '(cd "sub dir" && git commit -F deep.md)'
expect block 'gh pr create --title x 2>&1 --body-file bad.md'
expect allow 'gh pr create --head $(git branch --show-current) --body-file good.md'
expect allow '(git commit -m x); grep -F bad.md log'
expect block 'BODY=$(date; cat bad.md); gh pr create --title x --body "$BODY"'
expect block 'gh pr create --title x -F - < bad.md'
expect block 'gh pr create --title x -F - <bad.md'
expect block "export S=$tmp; gh pr create --title x --body-file \"\$S/bad.md\""
expect block 'git -C ~/sub\ dir commit -F deep.md'
expect allow 'gh pr create --title x --body "$(cat good.md)"'
expect allow 'cat bad.md && git commit -m "Tidy"'
expect allow 'n=$(wc -l bad.md); git commit -m "Tidy"'
expect allow 'git commit -F good.md'
expect allow 'gh pr create --title x --body-file missing.md'

# Our own references, plain words, and links that leave no mark on the other side.
expect allow 'git commit -m "Follow yoke-is/yoke#12 and yoke-is/yoke-site#3"'
expect allow "git commit -m \$'Fix\\n\\nyoke-is/yoke#12'"
expect block "git commit -m \$'Fix\\nacme/widgets#12'"
expect allow 'git commit -m "Follow https://github.com/yoke-is/yoke/pull/12"'
expect allow 'git commit -m "Port upstream PR 12 (#40)"'
expect allow 'git commit -m "See https://redirect.github.com/acme/widgets/pull/12"'
expect allow 'git commit -m "See https://github.com/acme/widgets/blob/main/README.md"'
expect allow 'git commit -m "Use acme/widgets#main, acme/widgets#12px and a/b/c#12"'
# A project's own page naming its own pull request marks nobody else's.
expect allow 'gh pr comment 12 -R acme/widgets --body "Review of acme/widgets#12"'
expect allow 'R=Acme/Widgets; gh pr comment 12 --repo="$R" --body "See https://github.com/acme/Widgets/pull/9"'
expect allow 'gh pr comment https://github.com/acme/widgets/pull/12 --body "As in acme/widgets#9"'
expect allow 'gh pr comment 12 -R https://github.com/acme/widgets --body "As in acme/widgets#9"'
expect block 'gh pr comment 12 -R acme/widgets --body "Review of acme/other#12"'
expect block 'gh pr comment 1 -R acme/widgets --body ok && git commit -m "Port acme/widgets#12"'
expect block 'gh pr comment 1 -R acme/widgets --body ok && gh pr comment 3 --body "Port acme/widgets#12"'
expect block 'gh pr comment https://github.com/acme/widgets/pull/12 --body "As in acme/other#9"'
expect allow 'gh pr review --approve https://github.com/acme/widgets/pull/12 --body thanks'
expect allow 'gh pr comment --body thanks https://github.com/acme/widgets/pull/12'
expect block 'gh pr comment 3 --body="See https://github.com/acme/widgets/pull/12"'
expect allow 'gh pr review --comment https://github.com/acme/widgets/pull/12 --body thanks'
expect block 'gh pr close 3 --comment https://github.com/acme/widgets/pull/12'
expect block 'gh pr close 3 -dc https://github.com/acme/widgets/pull/12'
expect block 'gh pr review 3 -ab https://github.com/acme/widgets/pull/12'
expect block 'gh pr comment 3 --body https://github.com/acme/widgets/pull/12'
expect block 'gh pr view 12 -R acme/widgets; gh pr comment 3 --body "Port acme/widgets#12"'

# Commands that post nothing, though they name one.
expect allow 'gh pr view https://github.com/acme/widgets/pull/12'
expect allow 'gh pr list --search "acme/widgets#12"'
expect allow 'git log --grep "acme/widgets#12"'
expect allow 'grep -rn "acme/widgets#12" . # git commit'
expect allow "cat > notes.md <<'EOF'
git commit -m x, as in acme/widgets#12
EOF"
expect allow 'git status'
expect allow ''

verdict 'git commit -m "Port acme/widgets#12"' >/dev/null
if grep -q 'acme/widgets#12' "$tmp/said"; then echo "ok   the refusal names the reference"; else echo "FAIL the refusal doesn't name the reference"; failures=$((failures + 1)); fi
echo 'not json' | bash scripts/no-outside-refs.sh 2>/dev/null; status=$?
if [ $status = 0 ]; then echo "ok   input it can't read is let through"; else echo "FAIL unreadable input: exit $status"; failures=$((failures + 1)); fi
if jq -e '[.hooks.PreToolUse[].hooks[].command | select(contains("scripts/no-outside-refs.sh"))] | length == 1' .claude/settings.json >/dev/null; then
  echo "ok   .claude/settings.json runs it"; else echo "FAIL .claude/settings.json doesn't run it"; failures=$((failures + 1)); fi

[ "$failures" = 0 ] && echo "all passed" || { echo "$failures failed"; exit 1; }
