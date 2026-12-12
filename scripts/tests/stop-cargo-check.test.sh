#!/usr/bin/env bash
# Tests for scripts/stop-cargo-check.sh, the Claude Code Stop hook that runs cargo check
# when Rust files changed. A stub cargo on PATH stands in for the real one.
# Run: bash scripts/tests/stop-cargo-check.test.sh
set -uo pipefail
hook="$(cd "$(dirname "$0")/../.." && pwd)/scripts/stop-cargo-check.sh"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/repo/src-tauri"
printf '#!/bin/sh\necho "$PWD $*" >> "%s/calls"\n[ -e "%s/fail" ] && { echo "error[E0425]: boom"; exit 101; }\nexit 0\n' "$tmp" "$tmp" > "$tmp/bin/cargo"
chmod +x "$tmp/bin/cargo"
git -C "$tmp/repo" init -q
echo 'fn main() {}' > "$tmp/repo/src-tauri/main.rs"
git -C "$tmp/repo" add -A && git -C "$tmp/repo" -c user.name=t -c user.email=t@t commit -qm init

failures=0
run() { # stdin-json -> exit status
  printf '%s' "$1" | PATH="$tmp/bin:$PATH" CLAUDE_PROJECT_DIR="$tmp/repo" bash "$hook" >/dev/null 2>"$tmp/err"
}
expect() { # name want got
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; failures=$((failures + 1)); fi
}

rm -f "$tmp/calls"; run '{}'; expect "clean tree stops without checking" "0 no-call" "$? $([ -e "$tmp/calls" ] && echo call || echo no-call)"
echo '// edit' >> "$tmp/repo/src-tauri/main.rs"
run '{}'; expect "Rust change that checks clean stops" 0 $?
expect "check runs in src-tauri with dev-tools" "$tmp/repo/src-tauri check --quiet --features dev-tools" "$(tail -n1 "$tmp/calls" | sed "s#^$(cd "$tmp" && pwd -P)#$tmp#")"
touch "$tmp/fail"
run '{"stop_hook_active":false}'; expect "failed check sends the agent back" 2 $?
grep -q E0425 "$tmp/err"; expect "failure output reaches the agent" 0 $?
run '{"stop_hook_active":true}'; expect "second stop after a failure is let through" 0 $?
git -C "$tmp/repo" checkout -q -- src-tauri; echo x > "$tmp/repo/README.md"
run '{}'; expect "change outside src-tauri stops" 0 $?

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
echo "all passed"
