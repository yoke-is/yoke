#!/usr/bin/env bash
# Tests for scripts/no-app-window.sh, the Claude Code hook that refuses Bash commands
# that would open a Yoke window. Run: bash scripts/tests/no-app-window.test.sh
set -uo pipefail
cd "$(dirname "$0")/../.."

failures=0
# verdict COMMAND [VAR=…]: "block" or "allow", from the hook's exit status for that Bash call.
verdict() {
  local cmd="$1"; shift
  jq -n --arg c "$cmd" '{tool_name: "Bash", tool_input: {command: $c, description: "run target/debug/yoke"}}' 2>/dev/null |
    env -u YOKE_AGENT_MAY_OPEN_APP "$@" bash scripts/no-app-window.sh >/dev/null 2>&1
  # The hook's own status: with pipefail, a hook that exits before reading leaves jq a broken pipe.
  local status=${PIPESTATUS[1]}
  case $status in 0) echo allow ;; 2) echo block ;; *) echo "error $status" ;; esac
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
expect block "cargo run"
expect block "cd src-tauri && cargo +nightly run --features voice"
expect block "bash -c \"target/debug/yoke\""
expect block "timeout 5 src-tauri/target/debug/yoke"
expect block "env -u FOO target/debug/yoke"
expect block "FOO=\"a b\" target/debug/yoke"
expect block "open -n -a Yoke"
expect block "npm run tauri dev"
expect allow "cargo run --bin yoke-chat --features dev-tools -- --thread x hi"
expect allow "git commit -m \"document tauri dev\""
expect allow "grep -rn \"tauri dev\" ."
expect allow "echo open -a Yoke"
expect block "cargo run && cargo run --bin yoke-chat"
expect block "cargo run -- --bin yoke-x"
expect block "cargo run; echo --bin yoke-foo"
expect block "cargo run --bin yoke"
expect block "cargo r"
expect block "sudo target/debug/yoke"
expect block "sh -c 'target/debug/yoke'"
expect block "env -i FOO=x target/debug/yoke"
expect block "/usr/bin/open -a Yoke"
expect block "bun run tauri dev"
expect block "npx --yes tauri dev"
expect block "echo \$(target/debug/yoke)"
expect allow "npx tauri build --config dev"
expect allow "grep -c \"tauri dev\" docs/"
expect block "bash -lc \"target/debug/yoke\""
expect block "zsh -ic 'cargo run'"
expect block "if true; then cargo run; fi"
expect block "{ target/debug/yoke; }"
expect block $'cargo\trun'
expect block "cargo -q run"
expect block "pnpm tauri dev"
expect allow "cargo run --bin=yoke-chat 2>&1"
expect block "if false; then :; elif cargo run; then :; fi"
expect block "! cargo run"
expect block "bash -l -c \"cargo run\""
# Separators inside quotes don't start a new command: prose, regexes and quoted arguments.
expect allow "git commit -m \"Refuse; cargo run now\""
expect allow "bd comments add yoke-x \"To check it, run (target/debug/yoke) by hand\""
expect allow "gh pr comment 1 --body 'steps: cd src-tauri && target/debug/yoke'"
expect allow "pgrep -fl 'yoke-chat|target/debug/yoke'"
expect allow "check 'x; cargo run' block && check \"a | target/debug/yoke\" block"
expect allow "echo \"it's fine; cargo run\""
# A shell's -c string is still split into its commands, and a $( inside quotes still runs.
expect block "bash -c \"cd src-tauri && target/debug/yoke\""
expect block "sh -c 'echo hi; cargo run'"
expect block "eval \"echo hi; cargo run\""
# A quote nested in a -c string may hold commands too.
expect block "bash -c 'sh -c \"cd src-tauri; cargo run\"'"
expect block "bash -c \"echo '\$(open -a Yoke)'\""
expect block "bash -c \"echo 'a; b'; target/debug/yoke\""
expect block "echo \"\$(target/debug/yoke)\""
expect block "echo \"done\" && target/debug/yoke"
expect block "out=\"\$(cd src-tauri && cargo run 2>&1)\""
expect block "echo \"\`cd src-tauri; cargo run\`\""
expect block "bash -o pipefail -c \"cd src-tauri; cargo run\""
expect block "bash -euo pipefail -c 'cd src-tauri; cargo run'"
expect block $'git commit -m "subject\n\nbody" && cargo run'
expect block $'echo hi # it\'s\ncd src-tauri; cargo run'
expect block "echo \\\" ; target/debug/yoke"
# A newline always ends a command and later lines ignore quotes, so heredoc bodies stay checked:
# a line of multi-line quoted text that starts with a launch is refused too (a known false positive).
expect block $'bd create --description "first line\ntarget/debug/yoke on its own line"'
expect allow "cargo tauri dev" YOKE_AGENT_MAY_OPEN_APP=1
# The hook may exit before reading its input; a long command makes that certain, and the
# verdict is still the hook's own, not the feeding jq's broken pipe.
expect allow "cargo tauri dev $(printf '%0100000d' 0)" YOKE_AGENT_MAY_OPEN_APP=1

# Without jq, or with unreadable input, the hook lets the command through and says so.
nojq="$(mktemp -d)"; trap 'rm -rf "$nojq"' EXIT
ln -s "$(command -v bash)" "$nojq/bash"
got="$(printf '{}' | env -i PATH="$nojq" "$nojq/bash" scripts/no-app-window.sh 2>&1; echo "exit $?")"
case "$got" in *"jq not found"*"exit 0") echo "ok   allow: no jq, with a warning" ;; *) echo "FAIL no jq: $got"; failures=$((failures + 1)) ;; esac
got="$(printf 'not json' | bash scripts/no-app-window.sh 2>/dev/null; echo $?)"
if [ "$got" = 0 ]; then echo "ok   allow: unreadable input"; else echo "FAIL unreadable input: exit $got"; failures=$((failures + 1)); fi

# A command of many lines is checked with a few greps, not several per line, which took over a minute on a busy Mac.
count="$(mktemp -d)"; trap 'rm -rf "$nojq" "$count"' EXIT
printf '#!/bin/bash\necho >>"%s/starts"\nexec "%s" "$@"\n' "$count" "$(command -v grep)" >"$count/grep"; chmod +x "$count/grep"
long="$(printf 'cat > notes <<EOF\n'; for i in {1..60}; do echo "line $i"; done; echo EOF)"
expect allow "$long" PATH="$count:$PATH"
expect block "$long"$'\ncargo run' PATH="$count:$PATH"
starts=$(($(wc -l <"$count/starts")))
if [ "$starts" -gt 0 ] && [ "$starts" -le 20 ]; then echo "ok   few greps for a long command ($starts)"; else echo "FAIL a long command started grep $starts times"; failures=$((failures + 1)); fi

if [ "$failures" -gt 0 ]; then echo "$failures failure(s)"; exit 1; fi
echo "all passed"
