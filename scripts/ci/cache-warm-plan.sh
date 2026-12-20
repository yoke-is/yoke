#!/bin/bash
# Which CI legs need main's caches warmed, as a JSON array: the macOS legs (for a job matrix) and
# the Linux clippy leg, marked "linux": true.
#   cache-warm-plan.sh CACHES_JSON RUST_INPUTS_CHANGED_AT NOW TMUX_KEY
# CACHES_JSON is GitHub's cache list for refs/heads/main. A leg's Rust cache is rebuilt when main
# has none, when it predates the last change to the Rust key's inputs (Cargo files), or when it's
# over a week old (rust-cache's key also carries the stable toolchain's version, which can't be
# read here). The tmux bundle's key is exact, so it is rebuilt only when that key is missing.
# The Linux leg's cache uses rust-cache's shared-key, so its key carries no job id.
set -euo pipefail
caches=$1 changed=$2 now=$3 tmux=$4
jq -c --arg changed "$changed" --arg now "$now" --arg tmux "$tmux" '
  def t: sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601;
  .actions_caches as $all
  | def newest($prefix): [$all[] | select(.key | startswith($prefix)) | .created_at | t] | max;
    def stale($prefix): newest($prefix) as $at
      | $at == null or $at < ($changed | t) or ($now | t) - $at > 7 * 86400;
  [ {name: "default features", features: "--features dev-tools,update-e2e", ui: true},
    {name: "voice", features: "--features voice,dev-tools", ui: false} ]
  | map(. + {
      rust: stale("v0-rust-\(.name)-build-and-test-"),
      tmux: (.ui and ([$all[] | select(.key == $tmux)] | length) == 0)
    })
  | . + [{name: "linux clippy", linux: true, rust: stale("v0-rust-linux-clippy-"), tmux: false}]
  | map(select(.rust or .tmux))
' "$caches"
