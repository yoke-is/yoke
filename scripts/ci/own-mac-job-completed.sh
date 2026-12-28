#!/bin/bash
# Runs on our own CI Mac after each job, from the runner's ACTIONS_RUNNER_HOOK_JOB_COMPLETED. Empties
# the job's checkout, build output included, so the next job starts clean and the disk doesn't fill.
# It touches only a checkout under the runner's own _work folder.
set -euo pipefail
PATH=/usr/bin:/bin
work=$(cd "$HOME/actions-runner/_work" && pwd -P) # On its own line, so a missing folder stops the script.
here=$(cd "$GITHUB_WORKSPACE" && pwd -P)
[[ "$here" =~ ^"$work"/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+$ ]] || { echo "Not a checkout under $work: $here"; exit 1; }
find "$here" -mindepth 1 -delete
echo "Emptied $here"
