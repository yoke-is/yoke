#!/bin/bash
# Prints the name of the build-and-test leg this run sends to our own CI Mac, or nothing for GitHub's
# Macs. ci.yml's changes job runs it. Only the first entry in the merge queue goes there: that is at
# most one job at a time for the one Mac, and the entry holds a single pull request, so whether it
# comes from a fork can be checked. It stays on GitHub's Macs when it could change what the speech
# engine test finds, since only this leg runs that and it can't on our Mac (scripts/ci/own-mac.md). Any
# doubt prints nothing.
#
# Takes GITHUB_EVENT_NAME, GITHUB_REPOSITORY, GH_TOKEN, SWITCH (the YOKE_OWN_MAC repository variable,
# "on" to use the Mac), BASE and HEAD_REF (the merge group's base_sha and head_ref).
set -uo pipefail
stay() { echo "GitHub's Macs: $1" >&2; exit 0; }
[ "${GITHUB_EVENT_NAME:-}" = merge_group ] || stay "not the merge queue"
[ "${SWITCH:-}" = on ] || stay "YOKE_OWN_MAC isn't on"
re='^refs/heads/gh-readonly-queue/main/pr-([0-9]+)-([0-9a-f]{40})$'
[[ "${HEAD_REF:-}" =~ $re ]] || stay "can't read the pull request from ${HEAD_REF:-an empty ref}"
pr=${BASH_REMATCH[1]}
[ "${BASH_REMATCH[2]}" = "${BASE:-}" ] || stay "the ref and the base differ"
main=$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/main" --jq .object.sha) || stay "couldn't read main"
[ "$main" = "$BASE" ] || stay "not first in the queue"
from=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$pr" --jq '.head.repo.full_name // "a deleted fork"') || stay "couldn't read #$pr"
[ "$from" = "$GITHUB_REPOSITORY" ] || stay "#$pr is from $from"
files=$(gh api --paginate "repos/$GITHUB_REPOSITORY/pulls/$pr/files?per_page=100" --jq '.[] | .filename, (.previous_filename // empty)') || stay "couldn't read the files of #$pr"
[ -n "$files" ] && [ "$(wc -l <<<"$files")" -lt 3000 ] || stay "can't list every file of #$pr" # GitHub lists 3,000 at most.
if hit=$(grep -m1 -E '^(src-tauri/src/speech|src-tauri/tests/speech_render\.rs$|scripts/ci/voice-tests\.sh$|src-tauri/(Cargo\.|build\.rs$)|Cargo\.|\.cargo/|(src-tauri/)?rust-toolchain|\.github/)' <<<"$files"); then
  stay "#$pr changes $hit"
fi
echo "Our own Mac: #$pr is first in the queue" >&2
echo voice
