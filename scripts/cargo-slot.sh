#!/bin/bash
# Run cargo under a machine-wide cap on concurrent cargo builds, so agents on one Mac queue their
# builds instead of all compiling at once. Use it in place of `cargo`:
#
#   scripts/cargo-slot.sh test --features dev-tools,update-e2e
#   scripts/cargo-slot.sh clippy --all-targets --features dev-tools,update-e2e -- -D warnings
#   scripts/cargo-slot.sh --status     the cargo cap and the builds holding its slots
#
# It holds one cargo slot (scripts/slot.sh, in a pool of its own) for the whole run. Each build
# gets 4 jobs and 4 test threads unless the caller set CARGO_BUILD_JOBS or RUST_TEST_THREADS.
# Afterwards it notes when the machine's load passed its core count, since a timing test that
# failed may only have been slow. Like slot.sh it never blocks for good, and its exit status is
# cargo's. A new checkout's first build starts from the third-party crates another checkout compiled
# (scripts/cargo-warm.py).
#
# Settings:
#   YOKE_CARGO_SLOTS     cargo builds at once machine-wide (default 2)
#   YOKE_CARGO_SLOT_DIR  where the cargo slots live (default ~/.cache/yoke/cargo-slots)
#   YOKE_SLOT_TIMEOUT    seconds to wait before building anyway (slot.sh's, default 900)
#   YOKE_CARGO_WARM_DIR  where those compiled crates are kept (default ~/.cache/yoke/cargo-warm;
#                        empty turns it off)
#   YOKE_CARGO_MIN_FREE_GB  free space a build, check, clippy or test needs before it starts, on
#                        the volume of CARGO_TARGET_DIR or, without one, the folder it runs in
#                        (default 20; 0 turns the check off). It reads the subcommand only first
#                        or after a +toolchain (not after global flags), ignores a target-dir set
#                        in a cargo config, and skips itself when df's output can't be read.
#   CI                   when set, and YOKE_CARGO_SLOT_DIR isn't, cargo runs unchanged: a CI
#                        runner has the machine to itself.
#   YOKE_CARGO, YOKE_CARGO_LOAD, YOKE_CARGO_FREE_GB  the cargo to run, and a load and free space
#                        to report, for tests
# Works with macOS's bash 3.2.

here="$(cd "$(dirname "$0")" && pwd)"
cargo="${YOKE_CARGO:-cargo}"

# The cargo pool's settings, for slot.sh. (Cargo, slot.sh's child, sees them too; anything it
# runs that asks slot.sh for a slot skips the wait anyway, since YOKE_SLOT_HELD is set.)
pool() { YOKE_SLOT_DIR="${YOKE_CARGO_SLOT_DIR:-$HOME/.cache/yoke/cargo-slots}" YOKE_SLOTS="${YOKE_CARGO_SLOTS:-2}" "$@"; }
if [ "${1:-}" = --status ]; then pool bash "$here/slot.sh" --status; exit; fi

# A non-login shell may not have rustup's ~/.cargo/bin on PATH. With no cargo anywhere, say so
# now rather than after the slot wait.
if [ -z "${YOKE_CARGO:-}" ] && ! command -v cargo >/dev/null 2>&1; then
  if [ -x "$HOME/.cargo/bin/cargo" ]; then
    export PATH="$HOME/.cargo/bin:$PATH"
  else
    echo "cargo-slot: cargo is not on PATH or in ~/.cargo/bin; install Rust with rustup (https://rustup.rs)." >&2
    exit 127
  fi
fi

# slot.sh runs this script again once it has a slot, so copying crates waits its turn too.
if [ "${1:-}" = --holding-slot ]; then
  shift
  warmed=""
  case "${1:-}" in
    build|check|clippy|test) warmed=$(python3 "$here/cargo-warm.py" fill "$cargo") ;;
  esac
  "$cargo" "$@"
  status=$?
  [ -z "$warmed" ] || python3 "$here/cargo-warm.py" save "$warmed"
  exit "$status"
fi

if [ -n "${CI:-}" ] && [ -z "${YOKE_CARGO_SLOT_DIR:-}" ]; then exec "$cargo" "$@"; fi

# A build that runs out of disk fails part-way, and its half-written files fill the volume for every
# other build on the Mac: refuse to start one while the volume is nearly full.
sub="${1:-}"
case "$sub" in +*) sub="${2:-}" ;; esac
case "$sub" in
  build|b|check|c|clippy|test|t|run|r|bench|doc)
    floor="${YOKE_CARGO_MIN_FREE_GB:-20}"
    case "$floor" in *[!0-9]*) echo "cargo-slot: YOKE_CARGO_MIN_FREE_GB=$floor is not a whole number of GiB; using 20" >&2; floor=20 ;; esac
    # Where the build writes: CARGO_TARGET_DIR's nearest existing folder, or here.
    at="${CARGO_TARGET_DIR:-.}"
    while [ ! -d "$at" ] && [ "$at" != / ] && [ "$at" != . ]; do at=$(dirname "$at"); done
    free="${YOKE_CARGO_FREE_GB:-$(df -Pk "$at" 2>/dev/null | awk 'NR == 2 && $4 ~ /^[0-9]+$/ { print int($4 / 1048576) }')}"
    if [ -n "$free" ] && [ "$floor" -gt 0 ] && [ "$free" -lt "$floor" ]; then
      echo "cargo-slot: only $free GiB free on the volume this build writes to, and a build needs $floor (YOKE_CARGO_MIN_FREE_GB). Free space first: stale worktrees, their target/ folders, and build-dirs no checkout uses (.build-cache/bin/prune-build-dirs on the shared Mac)." >&2
      exit 75
    fi
    ;;
esac

export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}"
export RUST_TEST_THREADS="${RUST_TEST_THREADS:-4}"

# The 1-minute load average, as a whole number.
load() {
  local l="${YOKE_CARGO_LOAD:-}"
  if [ -z "$l" ]; then
    l=$(sysctl -n vm.loadavg 2>/dev/null | tr -d '{}' | awk '{print $1}')
    [ -n "$l" ] || l=$(awk '{print $1}' /proc/loadavg 2>/dev/null)
  fi
  printf '%.0f\n' "${l:-0}" 2>/dev/null || echo 0
}
cores=$(sysctl -n hw.ncpu 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)

before=$(load)
# The cargo pool is separate from slot.sh's general one, so a build run under `slot.sh --` still
# waits for a cargo slot: unset YOKE_SLOT_HELD, which would otherwise let it skip the wait.
YOKE_SLOT_HELD="" pool bash "$here/slot.sh" --label "cargo $* ($PWD)" -- bash "$here/cargo-slot.sh" --holding-slot "$@"
status=$?
after=$(load)
peak=$(( before > after ? before : after ))
if [ "$peak" -gt "$cores" ]; then
  echo "cargo-slot: machine load was $peak on $cores cores around this build: a timing test that failed may only be slow. Rerun the failing tests alone before trusting the failure." >&2
fi
exit "$status"
