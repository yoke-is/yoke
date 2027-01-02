#!/bin/bash
# Run cargo under a machine-wide cap on concurrent cargo builds, so agents on one Mac queue their
# builds instead of all compiling at once. Use it in place of `cargo`:
#
#   scripts/cargo-slot.sh test --features dev-tools,update-e2e
#   scripts/cargo-slot.sh clippy --all-targets --features dev-tools,update-e2e -- -D warnings
#   scripts/cargo-slot.sh --status     the cargo cap and the builds holding its slots
#   scripts/cargo-slot.sh --hold       take a cargo slot, print "held", keep it until stdin closes. Builds
#                                      run meanwhile with YOKE_CARGO_SLOT_HELD set to its PID share it
#                                      (scripts/mutate-list.py)
#
# A build or --hold started by work that already holds a cargo slot (a script run under one, a build
# script) shares that slot: waiting for a second one would keep the first from everyone else.
#
# It holds one cargo slot (scripts/slot.sh, in a pool of its own) for the whole run. Each build
# gets 4 jobs and 4 test threads unless the caller set CARGO_BUILD_JOBS or RUST_TEST_THREADS.
# Afterwards it notes when the machine's load passed its core count, since a timing test that
# failed may only have been slow. Like slot.sh it never blocks for good, and its exit status is
# cargo's. A new checkout's first build starts from the third-party crates another checkout compiled
# (scripts/cargo-warm.py). After a build, a build folder over its size limit loses the object files
# of builds since replaced (scripts/cargo-prune.py).
#
# `test` runs without the person's global git config, so the repos the tests make don't run their hooks;
# set GIT_CONFIG_GLOBAL to give it one. Its temp folder (TMPDIR) is its own, and is removed when the
# run ends or is stopped. `fmt` compiles nothing, so it runs at once, with no slot.
#
# Settings:
#   YOKE_CARGO_SLOTS     cargo builds at once machine-wide (default 2)
#   YOKE_CARGO_SLOT_DIR  where the cargo slots live (default ~/.cache/yoke/cargo-slots)
#   YOKE_SLOT_TIMEOUT    seconds to wait before building anyway (slot.sh's, default 3600)
#   YOKE_SLOT_MIN_IDLE   the percent of processor time that must be idle before more than one build may
#                        start at a time (slot.sh's, default 15; 0 turns it off)
#   YOKE_CARGO_WARM_DIR  where those compiled crates are kept (default ~/.cache/yoke/cargo-warm;
#                        empty turns it off)
#   CI                   when set, and YOKE_CARGO_SLOT_DIR isn't, cargo runs unchanged: a CI
#                        runner has the machine to itself.
#   YOKE_CARGO_MIN_FREE_GIB  `cargo-slot.sh [+toolchain] SUB` for a SUB that builds (build, check,
#                        clippy, test, run, bench, doc, fix, rustc, install, and the short
#                        forms) refuses (exit 28) while the disk holding CARGO_TARGET_DIR, or
#                        else the current folder, has less free space than this (default 20 or
#                        1% of that disk, whichever is more; 0 turns it off), checked before the
#                        slot wait and again once the slot is held. A Rust build needs several
#                        GiB, and one that runs out fails late with 'No space left on device'.
#   YOKE_CARGO_MAX_GIB   the most the build folder's debug/ may hold before replaced objects are removed
#                        (default 60; 0 turns it off)
#   YOKE_BUILD_HOLD      a file (default ~/.cache/yoke/build-hold; empty turns this off). While it exists, a
#                        whole Rust suite (`test` that names no test, or all of node_e2e) refuses (exit 75)
#                        with the file's text, which says why and who lifts it; a test you name, and every
#                        build, still runs. For a Mac short of power: `echo WHY > FILE` acts on the
#                        next run, also on one waiting for a slot, and removing the file ends it.
#   YOKE_CARGO, YOKE_CARGO_LOAD, YOKE_CARGO_FREE_KIB, YOKE_CARGO_SIZE_KIB  the cargo to run, a load,
#                        and the free and total KiB to report, for tests
# Works with macOS's bash 3.2.

here="$(cd "$(dirname "$0")" && pwd)"
cargo="${YOKE_CARGO:-cargo}"

# The cargo pool's settings, for slot.sh. (Cargo, slot.sh's child, sees them too; anything it
# runs that asks slot.sh for a slot skips the wait anyway, since YOKE_SLOT_HELD is set.)
pool() { YOKE_SLOT_DIR="${YOKE_CARGO_SLOT_DIR:-$HOME/.cache/yoke/cargo-slots}" YOKE_SLOTS="${YOKE_CARGO_SLOTS:-2}" "$@"; }
if [ "${1:-}" = --status ]; then pool bash "$here/slot.sh" --status; exit; fi
# Prints the PID that holds the cargo slot this runs under, if any. A general slot isn't in the cargo
# pool. A caller that takes a slot for its own builds overwrites the two _HELD ones, even when its
# holder only shares a slot; YOKE_CARGO_SLOT_OWNER, set below, still names the one that has it.
in_slot() {
  local above owner pid start now
  for above in "${YOKE_CARGO_SLOT_OWNER:-}" "${YOKE_CARGO_SLOT_HELD:-}" "${YOKE_SLOT_HELD:-}"; do
    [ -n "$above" ] && kill -0 "$above" 2>/dev/null || continue
    for owner in "${YOKE_CARGO_SLOT_DIR:-$HOME/.cache/yoke/cargo-slots}"/*/owner; do
      pid=""; start=""; { { read -r pid; read -r start; } < "$owner"; } 2>/dev/null
      [ "$pid" = "$above" ] || continue
      # As in slot.sh: another start time means the PID was reused, and the slot's holder is gone.
      now=$(ps -o lstart= -p "$pid" 2>/dev/null | sed 's/^ *//; s/ *$//')
      if [ -z "$now" ] || [ -z "$start" ] || [ "$now" = "$start" ]; then echo "$pid"; return; fi
    done
  done
}
# As for a build below, a general slot the caller holds doesn't stand in for a cargo one.
if [ "${1:-}" = --hold ]; then YOKE_SLOT_HELD="$(in_slot)" pool exec bash "$here/slot.sh" "$@"; fi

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

case "${1:-}" in +*) sub="${2:-}" ;; *) sub="${1:-}" ;; esac
if [ "$sub" = fmt ]; then exec "$cargo" "$@"; fi

# Refuses (exit 28) a cargo SUB that builds while the disk is under the floor. It runs before the
# slot wait and again once the slot is held: a build can wait up to YOKE_SLOT_TIMEOUT for a slot,
# and others fill the disk meanwhile.
check_floor() {
  local sub="$1" floor disk df_line free_kib size_kib readable
  case "$sub" in +*) sub="${2:-}" ;; esac
  case "$sub" in
    build|b|check|c|clippy|test|t|run|r|bench|doc|fix|rustc|install) ;;
    *) return 0 ;;
  esac
  floor="${YOKE_CARGO_MIN_FREE_GIB:-}"
  case "$floor" in
    *[!0-9]*) echo "cargo-slot: YOKE_CARGO_MIN_FREE_GIB=$floor is not a whole number of GiB; not checking free disk." >&2; return 0 ;;
  esac
  # A target dir not made yet lands on the disk of its nearest existing parent.
  disk="${CARGO_TARGET_DIR:-$PWD}"
  while [ ! -d "$disk" ] && [ "$disk" != "$(dirname "$disk")" ]; do disk=$(dirname "$disk"); done
  # Size and Available are the third and first fields before the NN% capacity one, so a space in
  # the device or mount name doesn't shift them.
  if [ -n "${YOKE_CARGO_FREE_KIB+set}" ]; then
    free_kib="$YOKE_CARGO_FREE_KIB"; size_kib="${YOKE_CARGO_SIZE_KIB:-0}"
  else
    df_line=$(df -Pk "$disk" 2>/dev/null | awk 'NR==2{for(i=2;i<=NF;i++) if ($i ~ /^[0-9]+%$/) {print $(i-3), $(i-1); exit}}')
    size_kib="${df_line% *}"; free_kib="${df_line#* }"
  fi
  case "$size_kib" in ""|*[!0-9]*) size_kib=0 ;; esac
  # Unset, the floor is 20 GiB or 1% of the disk, whichever is more: two builds at once each add
  # several GiB, and on a big shared disk 20 GiB goes before anyone notices.
  if [ -z "$floor" ]; then
    floor=$((10#$size_kib / 100 / 1048576)); [ "$floor" -ge 20 ] || floor=20
  fi
  readable=yes; case "$free_kib" in ""|*[!0-9]*) readable=no ;; esac # never blocks a build
  if [ "$readable" = yes ] && [ "$((10#$floor))" -gt 0 ] && [ "$((10#$free_kib))" -lt $((10#$floor * 1048576)) ]; then
    echo "cargo-slot: only $((10#$free_kib / 1048576)) GiB free on the disk holding $disk, under the $((10#$floor)) GiB a build needs; not starting cargo $sub. Free space first (YOKE_CARGO_MIN_FREE_GIB=0 skips this check)." >&2
    return 28
  fi
}
# Whether these cargo arguments run a whole suite: `test` with no test, test file or package named.
whole_suite() {
  local after="" some="" file="" e2e=""
  case "${1:-}" in +*) shift ;; esac
  case "${1:-}" in test|t) shift ;; *) return 1 ;; esac
  while [ $# -gt 0 ]; do
    case "$1" in
      --) after=1 ;;
      --test) if [ "${2:-}" = node_e2e ]; then e2e=1; else file=1; fi; shift ;;
      --test=node_e2e) e2e=1 ;;
      --help|-h|--no-run|--list) some=1 ;;
      --test=*|--package=*|-p?*) file=1 ;;
      --package|-p) file=1; shift ;;
      --features|-F|--manifest-path|--target-dir|--target|--profile|--jobs|-j|--color|--message-format|--config|-Z|--exclude) shift ;;
      --test-threads|--skip|--format|--logfile) [ -z "$after" ] || shift ;;
      -*) ;;
      *) some=1 ;;
    esac
    [ $# -eq 0 ] || shift
  done
  [ -z "$some" ] && { [ -n "$e2e" ] || [ -z "$file" ]; }
}
# Refuses (exit 75) a whole suite while this Mac is on hold, before the slot wait and again after it.
check_hold() {
  local file="${YOKE_BUILD_HOLD-$HOME/.cache/yoke/build-hold}"
  [ -n "$file" ] && [ -f "$file" ] && whole_suite "$@" || return 0
  echo "cargo-slot: this Mac is on hold, so the whole suite isn't started: $(head -c 500 "$file")" >&2
  echo "cargo-slot: name the tests your change touches, and leave the full suite to CI." >&2
  return 75
}
# slot.sh runs this script again once it has a slot, so copying crates waits its turn too.
if [ "${1:-}" = --holding-slot ]; then
  shift
  export YOKE_CARGO_SLOT_OWNER="${YOKE_SLOT_HELD:-}"
  check_hold "$@" || exit 75
  check_floor "$@" || exit 28
  warmed=""
  case "${1:-}" in
    build|check|clippy|test) warmed=$(python3 "$here/cargo-warm.py" fill "$cargo") ;;
  esac
  sub="${1:-}"; case "$sub" in +*) sub="${2:-}" ;; esac
  # The tests make throwaway git repos, and a global core.hooksPath would run this person's own
  # commit hooks in each one. A repo's own settings still apply.
  case "$sub" in test|t)
    export GIT_CONFIG_GLOBAL="${GIT_CONFIG_GLOBAL:-/dev/null}"
    # A test's node, a background pass or bd's usage sender can write once more after the test removed
    # its folder, which brings the folder back. So the whole run gets one, removed when it ends.
    export BD_DISABLE_METRICS=1
    temp="${TMPDIR:-/tmp}"
    if temp=$(mktemp -d "${temp%/}/yt.XXXXXX"); then # short: a socket's path fits 103 bytes
      finish() { chmod -R u+rwX "$temp" 2>/dev/null; rm -rf "$temp"; }
      trap finish EXIT
      trap 'exit 130' INT
      trap 'exit 143' TERM
      export TMPDIR="$temp"
    fi ;;
  esac
  "$cargo" "$@"
  status=$?
  [ -z "$warmed" ] || python3 "$here/cargo-warm.py" save "$warmed"
  case "$sub" in
    build|b|check|c|clippy|test|t|run|r|bench) python3 "$here/cargo-prune.py" "$cargo" "$@" ;;
  esac
  exit "$status"
fi

if [ -n "${CI:-}" ] && [ -z "${YOKE_CARGO_SLOT_DIR:-}" ]; then exec "$cargo" "$@"; fi

check_hold "$@" || exit 75
check_floor "$@" || exit 28

export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}"
export RUST_TEST_THREADS="${RUST_TEST_THREADS:-4}"

above=$(in_slot)
if [ -n "$above" ] && [ "$above" != "${YOKE_CARGO_SLOT_HELD:-}" ]; then
  echo "cargo-slot: this runs inside a cargo slot already (PID $above), so it shares that one." >&2
  YOKE_CARGO_SLOT_HELD="$above"
fi
if [ -n "${YOKE_CARGO_SLOT_HELD:-}" ] && kill -0 "$YOKE_CARGO_SLOT_HELD" 2>/dev/null; then
  YOKE_SLOT_HELD="$YOKE_CARGO_SLOT_HELD" pool exec bash "$here/cargo-slot.sh" --holding-slot "$@"
fi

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

# Work that holds a general slot has already been let past the idle limit. Held back here again, it
# would keep that slot, the only one given out while the machine is busy, from everyone else.
if [ -n "${YOKE_SLOT_HELD:-}" ] && kill -0 "$YOKE_SLOT_HELD" 2>/dev/null; then export YOKE_SLOT_MIN_IDLE=0; fi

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
