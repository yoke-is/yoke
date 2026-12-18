#!/usr/bin/env bash
# Tests for scripts/no-linked-npm-install.sh, the Claude Code hook that refuses npm installs
# into a node_modules that is a link. Run: bash scripts/tests/no-linked-npm-install.test.sh
set -uo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d "${TMPDIR:-/tmp}/no-linked-npm.XXXXXX"); trap 'rm -rf "${tmp:?}"' EXIT
mkdir -p "$tmp/shared" "$tmp/linked/relay" "$tmp/real/node_modules" "$tmp/none"
ln -s "$tmp/shared" "$tmp/linked/node_modules"
ln -s "$tmp/shared" "$tmp/linked/relay/node_modules"

failures=0
# verdict CWD COMMAND: "block" or "allow", from the hook's exit status for that Bash call.
verdict() {
  jq -n --arg c "$2" --arg d "$1" '{tool_name: "Bash", cwd: $d, tool_input: {command: $c}}' |
    bash scripts/no-linked-npm-install.sh >/dev/null 2>&1
  case ${PIPESTATUS[1]} in 0) echo allow ;; 2) echo block ;; *) echo "error ${PIPESTATUS[1]}" ;; esac
}
expect() { # expected cwd command
  local got; got="$(verdict "$2" "$3")"
  if [ "$got" = "$1" ]; then echo "ok   $1: ($2) $3"; else echo "FAIL ($2) $3: expected $1, got $got"; failures=$((failures + 1)); fi
}

L=$tmp/linked R=$tmp/real
expect block "$L" "npm ci"
expect block "$L" "npm install"
expect block "$L" "npm i -D vitest"
expect block "$L" "npm --loglevel=warn clean-install"
expect block "$L" "CI=1 npm ci --no-audit"
expect block "$L" "npm uninstall left-pad"
expect block "$L" "npm prune"
expect block "$R" "cd $L && npm ci"
expect block "$R" "cd $L; npm install"
expect block "$L" "cd relay && npm ci"
expect block "$L" "npm --prefix relay ci"
expect block "$R" "npm ci --prefix=$L"
expect allow "$R" "npm ci"
expect allow "$tmp/none" "npm install"
expect allow "$L" "npm test"
expect allow "$L" "npm run build"
expect allow "$L" "npx tsc --noEmit"
expect allow "$L" "git commit -m 'run npm ci later'"
expect allow "$L" "cd $R && npm ci"
got="$(printf 'not json' | bash scripts/no-linked-npm-install.sh 2>/dev/null; echo $?)"
if [ "$got" = 0 ]; then echo "ok   allow: unreadable input"; else echo "FAIL unreadable input: exit $got"; failures=$((failures + 1)); fi

if [ "$failures" -gt 0 ]; then echo "$failures failure(s)"; exit 1; fi
echo "all passed"
