#!/usr/bin/env bash
# Tests for scripts/stop-cargo-check.sh, the Claude Code Stop hook that runs cargo check
# when the branch changed Rust code. A stub cargo on PATH stands in for the real one, and
# a throwaway repo with an origin/main ref stands in for a worktree.
# Run: bash scripts/tests/stop-cargo-check.test.sh
set -uo pipefail
unset YOKE_CARGO
export YOKE_CARGO_WARM_DIR="" YOKE_CARGO_MAX_GIB=0 # Only the hook's own cargo call is counted here.
hook="$(cd "$(dirname "$0")/../.." && pwd)/scripts/stop-cargo-check.sh"
tmp="$(cd "$(mktemp -d)" && pwd -P)"; trap 'rm -rf "$tmp"' EXIT
export YOKE_CARGO_SLOT_DIR="$tmp/slots" # The stub needs none of this Mac's build slots.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 # Or a person's global hooks run on the throwaway commits.
mkdir -p "$tmp/bin" "$tmp/repo/src-tauri/src"
printf '#!/bin/sh\necho "$PWD $*" >> "%s/calls"\necho "$YOKE_SLOT_TIMEOUT" > "%s/wait"\n[ -e "%s/fail" ] && { echo "error[E0425]: boom"; exit 101; }\nexit 0\n' "$tmp" "$tmp" "$tmp" > "$tmp/bin/cargo"
chmod +x "$tmp/bin/cargo"
# A PATH with git but no jq, to show the hook doesn't need it.
mkdir -p "$tmp/nojq"; for t in git grep cat bash tail; do ln -s "$(command -v $t)" "$tmp/nojq/$t"; done
r="$tmp/repo"; g() { git -C "$r" -c user.name=t -c user.email=t@t "$@"; }
g init -q; echo 'fn main() {}' > "$r/src-tauri/src/main.rs"; echo '{}' > "$r/src-tauri/tauri.conf.json"
g add -A; g commit -qm init; g update-ref refs/remotes/origin/main HEAD

failures=0
run() { # json [PATH] -> hook exit status
  rm -f "$tmp/calls"
  printf '%s' "$1" | PATH="${2:-$tmp/bin:$PATH}" CLAUDE_PROJECT_DIR="$r" bash "$hook" >/dev/null 2>"$tmp/err"
}
called() { [ -e "$tmp/calls" ] && echo checked || echo skipped; }
expect() { # name want got
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; failures=$((failures + 1)); fi
}
reset() { rm -f "$r/.git/stop-cargo-check.ok"; g checkout -q main 2>/dev/null || g checkout -q master; g reset -q --hard "$(git -C "$r" rev-parse origin/main)"; g clean -qfd; rm -f "$tmp/fail"; }

run '{}'; expect "nothing changed: stops without checking" "0 skipped" "$? $(called)"

echo '// edit' >> "$r/src-tauri/src/main.rs"
run '{}'; expect "uncommitted Rust change that checks clean stops" "0 checked" "$? $(called)"
expect "check runs in src-tauri with the features CI's test job passes" "$r/src-tauri check --quiet --features dev-tools,update-e2e" "$(cat "$tmp/calls")"

limit=$(grep -A1 'scripts/stop-cargo-check.sh' "$(dirname "$hook")/../.claude/settings.json" | sed -n 's/.*"timeout": \([0-9]*\).*/\1/p')
expect "the wait for a slot leaves the check at least half the hook's time limit" yes "$([ "$(cat "$tmp/wait")" -le $(( limit / 2 )) ] && echo yes)"

run '{}'; expect "same state after a pass is not checked again" "0 skipped" "$? $(called)"
echo '// more' >> "$r/src-tauri/src/main.rs"
run '{}'; expect "a further Rust edit is checked again" "0 checked" "$? $(called)"

g commit -qam rust
run '{}'; expect "committing checked work doesn't build again" "0 skipped" "$? $(called)"
rm -f "$r/.git/stop-cargo-check.ok"
run '{}'; expect "committed Rust change is still checked" "0 checked" "$? $(called)"

reset; echo 'fn x() {}' > "$r/src-tauri/src/new.rs"
run '{}'; expect "untracked new .rs file is checked" "0 checked" "$? $(called)"
echo '// edit' >> "$r/src-tauri/src/new.rs"
run '{}'; expect "editing that untracked file after a pass is checked again" "0 checked" "$? $(called)"
mv "$r/src-tauri/src/new.rs" "$r/src-tauri/src/moved.rs"
run '{}'; expect "renaming that untracked file is checked again" "0 checked" "$? $(called)"

reset; echo '{"a":1}' > "$r/src-tauri/tauri.conf.json"
run '{}'; expect "non-Rust change under src-tauri is skipped" "0 skipped" "$? $(called)"

reset; echo x > "$r/README.md"
run '{}'; expect "change outside src-tauri is skipped" "0 skipped" "$? $(called)"

reset; echo '// edit' >> "$r/src-tauri/src/main.rs"; touch "$tmp/fail"
run '{"stop_hook_active":false}'; expect "failed check sends the agent back" 2 $?
grep -q E0425 "$tmp/err"; expect "failure output reaches the agent" 0 $?
run '{}'; expect "a failed state is checked again on the next turn" 2 $?
run '{"stop_hook_active": true}'; expect "second stop after a failure is let through" 0 $?
run '{"stop_hook_active": true}' "$tmp/nojq:$tmp/bin"; expect "loop guard works without jq" 0 $?


# Without cargo the check can't run, and complaining would only send the agent back to
# write about the hook (a roborev review stores that message in place of its review).
# Every command on this machine's PATH but cargo, linked into one directory, and a HOME
# with none.
nocargo="$tmp/nocargo"; mkdir -p "$nocargo"; IFS=: read -ra dirs <<< "$PATH"
for d in "${dirs[@]}"; do [ -n "$d" ] || continue; for f in "$d"/*; do n="${f##*/}"
  [ "$n" != cargo ] && [ -f "$f" ] && [ -x "$f" ] && [ ! -e "$nocargo/$n" ] && ln -s "$f" "$nocargo/$n"
done; done
expect "the cargo-free PATH has git but no cargo" "git" "$(PATH="$nocargo" command -v git >/dev/null && echo git)$(PATH="$nocargo" command -v cargo)"
reset; echo '// edit' >> "$r/src-tauri/src/main.rs"
rm -f "$tmp/calls"
printf '{}' | HOME="$tmp/home" PATH="$nocargo" CLAUDE_PROJECT_DIR="$r" bash "$hook" >/dev/null 2>"$tmp/err"
expect "no cargo anywhere: stops quietly" "0 skipped" "$? $(called)"
expect "no cargo anywhere: says nothing" "" "$(cat "$tmp/err")"
mkdir -p "$tmp/home/.cargo/bin"; cp "$tmp/bin/cargo" "$tmp/home/.cargo/bin/cargo"; touch "$tmp/fail"
printf '{}' | HOME="$tmp/home" PATH="$nocargo" CLAUDE_PROJECT_DIR="$r" bash "$hook" >/dev/null 2>"$tmp/err"
expect "cargo only in ~/.cargo/bin: still checked" "2 checked" "$? $(called)"
rm -rf "$tmp/home"

# roborev's daemon runs review agents as its descendants. A stand-in daemon named roborev
# (a script, so it shows as `bash .../roborev daemon run`) runs the hook below it.
mkdir -p "$tmp/rr"
cat > "$tmp/rr/roborev" <<'SH'
#!/usr/bin/env bash
bash -c 'bash "$HOOK"'
SH
chmod +x "$tmp/rr/roborev"; cp "$tmp/rr/roborev" "$tmp/rr/not-roborev"
under() { # name args... -> hook exit status, run beneath "$tmp/rr/<name> args..."
  local name="$1"; shift; rm -f "$tmp/calls"
  printf '{}' | HOOK="$hook" PATH="$tmp/bin:$PATH" CLAUDE_PROJECT_DIR="$r" "$tmp/rr/$name" "$@" >/dev/null 2>"$tmp/err"
}
under roborev daemon run; expect "under the roborev daemon: stops quietly without checking" "0 skipped" "$? $(called)"
expect "under the roborev daemon: says nothing" "" "$(cat "$tmp/err")"
run '{}'; expect "outside roborev the same failing change still sends the agent back" 2 $?
under roborev refine; expect "under a roborev command other than the daemon: still checks" "2 checked" "$? $(called)"
under not-roborev roborev daemon; expect "an ancestor merely naming roborev in its arguments: still checks" "2 checked" "$? $(called)"

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
echo "all passed"
