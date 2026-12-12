#!/usr/bin/env bash
# Tests for scripts/no-app-window.sh, the Claude Code hook that refuses Bash commands
# that would open a Yoke window. Run: bash scripts/tests/no-app-window.test.sh
set -uo pipefail
cd "$(dirname "$0")/../.."

failures=0
# verdict COMMAND [VAR=…]: "block" or "allow", from the hook's exit status for that Bash call.
verdict() {
  local cmd="$1"; shift
  jq -n --arg c "$cmd" '{tool_name: "Bash", tool_input: {command: $c, description: "run target/debug/yoke"}}' |
    env -u YOKE_AGENT_MAY_OPEN_APP "$@" bash scripts/no-app-window.sh >/dev/null 2>&1
  case $? in 0) echo allow ;; 2) echo block ;; *) echo "error $?" ;; esac
}
expect() { # expected command [VAR=…]
  local want="$1"; shift
  local got; got="$(verdict "$@")"
  if [ "$got" = "$want" ]; then echo "ok   $want: $1"; else echo "FAIL $1: expected $want, got $got"; failures=$((failures + 1)); fi
}

expect block "src-tauri/target/debug/yoke"
expect block "cd src-tauri && ./target/debug/yoke 2>&1 | head"
expect block "RUST_LOG=debug target/release/yoke &"
expect block "npx tauri dev --features voice"
expect block "cargo tauri dev"
expect block "npm run tauri -- dev"
expect block "open src-tauri/target/release/bundle/macos/Yoke.app"
expect block "open -a Yoke"
expect block "/Applications/Yoke.app/Contents/MacOS/yoke"
expect allow "cargo test --features dev-tools"
expect block "(cd src-tauri; exec target/debug/yoke)"
expect block "nohup src-tauri/target/debug/yoke >/dev/null 2>&1 &"
expect allow "ls -la src-tauri/target/debug/yoke"
expect allow "codesign -dv /Applications/Yoke.app/Contents/MacOS/yoke"
expect allow "target/debug/yoke-roundtrip --project yoke"
expect allow "./target/debug/yoke-chat --thread x hi"
expect allow "npx tauri build --no-bundle"
expect allow "npm run dev"
expect allow "cargo tauri dev" YOKE_AGENT_MAY_OPEN_APP=1

if [ "$failures" -gt 0 ]; then echo "$failures failure(s)"; exit 1; fi
echo "all passed"
