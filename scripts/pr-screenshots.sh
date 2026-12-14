#!/bin/bash
# Publish screenshots for a PR body: scripts/pr-screenshots.sh PR_NUMBER IMAGE...
# Adds each image as PR_NUMBER/<file name> on the single `pr-screenshots` branch and prints a
# Markdown image line per file to paste into the PR. It never checks anything out or touches
# your index: it builds the commit in a temporary index and pushes it as a fast-forward.
# PR_SCREENSHOTS_REMOTE (default origin) and PR_SCREENSHOTS_REPO (default yoke-is/yoke) exist
# for tests.
set -euo pipefail
remote=${PR_SCREENSHOTS_REMOTE:-origin}
repo=${PR_SCREENSHOTS_REPO:-yoke-is/yoke}
branch=pr-screenshots

pr=${1:-}
if ! [[ $pr =~ ^[0-9]+$ ]] || [ $# -lt 2 ]; then
  echo "usage: $0 PR_NUMBER IMAGE..." >&2
  exit 2
fi
shift

index=$(mktemp)
trap 'rm -f "$index"' EXIT
export GIT_INDEX_FILE=$index
rm -f "$index"

parent=
if git fetch -q "$remote" "+refs/heads/$branch:refs/pr-screenshots/tip" 2>/dev/null; then
  parent=$(git rev-parse refs/pr-screenshots/tip)
  git read-tree "$parent"
else
  git read-tree --empty
fi

for file in "$@"; do
  name=$(basename "$file")
  blob=$(git hash-object -w -- "$file")
  git update-index --add --cacheinfo "100644,$blob,$pr/$name"
done

tree=$(git write-tree)
commit=$(git commit-tree "$tree" ${parent:+-p "$parent"} -m "Screenshots for PR $pr")
git push -q "$remote" "$commit:refs/heads/$branch"
git update-ref -d refs/pr-screenshots/tip 2>/dev/null || true

for file in "$@"; do
  name=$(basename "$file")
  echo "![${name%.*}](https://raw.githubusercontent.com/$repo/$branch/$pr/$name)"
done
