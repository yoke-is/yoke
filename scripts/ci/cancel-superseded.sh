#!/usr/bin/env bash
# Cancel CI runs for merge-queue groups the queue has thrown away.
#
# When a PR leaves the queue or fails, GitHub rebuilds every group behind it under new
# gh-readonly-queue refs and deletes the old ones, but the old groups' CI runs keep their place in
# line for the few macOS runners. Their results can no longer land anything. A run whose branch no
# longer points at its commit is one of those, so it is cancelled. The group that started this
# sweep ($GITHUB_SHA) is never touched.
set -euo pipefail
repo=${GITHUB_REPOSITORY:?}

# Runs first, refs second: a group's ref exists before its run, so every run listed here whose
# group is still live has its ref in the later lookup. Either lookup failing cancels nothing.
runs=""
for status in queued in_progress waiting pending requested; do
  runs+=$(gh api --paginate "repos/$repo/actions/runs?event=merge_group&status=$status&per_page=100" \
    --jq '.workflow_runs[] | select(.path == ".github/workflows/ci.yml") | "\(.id) \(.head_branch) \(.head_sha)"')$'\n'
done

# "branch sha" for every group the queue holds now.
live=$(gh api --paginate "repos/$repo/git/matching-refs/heads/gh-readonly-queue/" \
  --jq '.[] | (.ref | ltrimstr("refs/heads/")) + " " + .object.sha')

while read -r id branch sha; do
  [ -n "${id:-}" ] || continue
  if [ "$sha" = "${GITHUB_SHA:-}" ] || grep -qxF "$branch $sha" <<<"$live"; then
    echo "keep   $id $branch"
  else
    echo "cancel $id $branch"
    gh run cancel "$id" -R "$repo" || echo "could not cancel $id (it may have just finished)"
  fi
done <<<"$runs"
