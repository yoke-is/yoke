#!/usr/bin/env bash
# Tests for scripts/pre-commit-fmt.sh, the git pre-commit check that refuses a commit staging
# Rust under src-tauri/ while `cargo fmt --check` fails. A stub cargo on PATH stands in for the
# real one, and a throwaway repo stands in for a checkout.
# Run: bash scripts/tests/pre-commit-fmt.test.sh
set -uo pipefail
check="$(cd "$(dirname "$0")/../.." && pwd)/scripts/pre-commit-fmt.sh"
tmp="$(cd "$(mktemp -d)" && pwd -P)"; trap 'rm -rf "$tmp"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 # Or a person's global hooks run on the throwaway commits.
mkdir -p "$tmp/bin" "$tmp/repo/src-tauri/src" "$tmp/repo/relay"
printf '#!/bin/sh\n[ "$2" = --version ] && exit 0\necho "$PWD $*" >> "%s/calls"\n[ -e "%s/fail" ] && { echo "Diff in main.rs"; exit 1; }\nexit 0\n' "$tmp" "$tmp" > "$tmp/bin/cargo"
chmod +x "$tmp/bin/cargo"
# A PATH with git but no cargo.
mkdir -p "$tmp/nocargo"; for t in git bash sh; do ln -s "$(command -v $t)" "$tmp/nocargo/$t"; done
r="$tmp/repo"; g() { git -C "$r" -c user.name=t -c user.email=t@t "$@"; }
g init -q; echo 'fn main() {}' > "$r/src-tauri/src/main.rs"; echo 'x' > "$r/relay/a.ts"
g add -A; g commit -qm init

failures=0
run() { # [PATH] -> exit status; runs from a subfolder, as a hook may not
  rm -f "$tmp/calls"
  (cd "$r/relay" && PATH="${1:-$tmp/bin:$PATH}" bash "$check" >/dev/null 2>"$tmp/err")
}
called() { [ -e "$tmp/calls" ] && echo checked || echo skipped; }
expect() { # name want got
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; failures=$((failures + 1)); fi
}
reset() { g reset -q --hard; g clean -qfd; rm -f "$tmp/fail"; }

run; expect "nothing staged: commits without checking" "0 skipped" "$? $(called)"

echo '// edit' >> "$r/src-tauri/src/main.rs"
run; expect "an unstaged Rust edit isn't checked" "0 skipped" "$? $(called)"
g add -A
run; expect "staged Rust that is formatted commits" "0 checked" "$? $(called)"
expect "the check is cargo fmt --check in src-tauri" "$r/src-tauri fmt --check" "$(cat "$tmp/calls")"
touch "$tmp/fail"
run; expect "staged Rust that isn't formatted stops the commit" "1 checked" "$? $(called)"
grep -q "cargo fmt" "$tmp/err"; expect "and says how to fix it" "0" "$?"
run "$tmp/nocargo"; expect "without cargo on PATH it commits" "0 skipped" "$? $(called)"
grep -q "cargo isn't on PATH" "$tmp/err"; expect "and says formatting wasn't checked" "0" "$?"
reset

echo 'y' >> "$r/relay/a.ts"; g add -A; touch "$tmp/fail"
run; expect "staged non-Rust files aren't checked" "0 skipped" "$? $(called)"
reset

g rm -q src-tauri/src/main.rs; touch "$tmp/fail"
run; expect "a staged Rust deletion isn't checked" "0 skipped" "$? $(called)"
reset

[ "$failures" -eq 0 ] && echo "all passed" || { echo "$failures failed"; exit 1; }
