#!/bin/bash
# Publish screenshots for a PR body: scripts/pr-screenshots.sh [PR_NUMBER] IMAGE...
# With no number it takes the open PR of the branch you are on, and says which. That is safer than a
# number read from what `gh pr create` prints: gh can print hints after the link.
# Adds each image as PR_NUMBER/<file name> on the single `pr-screenshots` branch and prints a
# Markdown image line per file to paste into the PR. Given a bead id (yoke-abc12.3) instead of a
# number, it adds them under bead-<id>/, for evidence a bead keeps that no PR carries, such as an
# audit's shots; a bead id is checked for its shape only. It never checks anything out or touches
# your index: it builds the commit in a temporary index and pushes it as a fast-forward.
# It refuses a number that isn't a PR in the repo, which it asks a signed-in `gh` about, and a
# file that isn't a PNG, JPEG, GIF or WebP.
# PR_SCREENSHOTS_REMOTE (default origin) and PR_SCREENSHOTS_REPO (default yoke-is/yoke) exist
# for tests.
set -euo pipefail
remote=${PR_SCREENSHOTS_REMOTE:-origin}
repo=${PR_SCREENSHOTS_REPO:-yoke-is/yoke}
branch=pr-screenshots

pr=${1:-}
# An image comes first: no number was given.
if ! [[ $pr =~ ^[1-9][0-9]*$ ]] && [ -f "$pr" ]; then
  head=$(git symbolic-ref -q --short HEAD) || { echo "you aren't on a branch: give the PR's number" >&2; exit 2; }
  # A fork's branch can have the same name, so those are left out.
  if ! found=$(gh pr list --repo "$repo" --head "$head" --state open --json number,isCrossRepository --jq '.[] | select(.isCrossRepository | not) | .number'); then
    echo "couldn't ask gh for the PR of $head" >&2
    exit 1
  fi
  if ! [[ $found =~ ^[1-9][0-9]*$ ]]; then
    if [ -z "$found" ]; then found="no open PR"; else found="several open PRs ("${found//$'\n'/, }")"; fi
    echo "$repo has $found from $head: give the PR's number" >&2
    exit 2
  fi
  echo "PR #$found, from $head" >&2
  set -- "$found" "$@"
  pr=$found
fi
bead=
if [[ $pr =~ ^[a-z][a-z0-9]*-[a-z0-9]+(\.[0-9]+)*$ ]]; then bead=$pr; fi
if { [ -z "$bead" ] && ! [[ $pr =~ ^[1-9][0-9]*$ ]]; } || [ $# -lt 2 ]; then
  echo "usage: $0 [PR_NUMBER|BEAD_ID] IMAGE..." >&2
  exit 2
fi
shift
folder=${bead:+bead-$bead}
folder=${folder:-$pr}
for file in "$@"; do
  # The name goes into a URL and Markdown alt text unescaped.
  if ! [[ $(basename "$file") =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "rename $file: use only letters, digits, '.', '_' and '-'" >&2
    exit 2
  fi
  # PNG, JPEG, GIF or WebP, by their first bytes.
  magic=
  if [ -f "$file" ]; then magic=$(od -An -tx1 -N12 -- "$file" | tr -d ' \n'); fi
  case $magic in
    89504e470d0a1a0a* | ffd8ff* | 47494638* | 52494646????????57454250) ;;
    *) echo "$file isn't a PNG, JPEG, GIF or WebP image" >&2; exit 2 ;;
  esac
done
# A typo or a probe would otherwise push a folder for a PR that doesn't exist.
# Keeps gh's stderr only (stdout is dropped), all of it: the cause and gh's hints can come in any order.
if [ -z "$bead" ] && ! err=$(gh pr view "$pr" --repo "$repo" --json number 2>&1 >/dev/null); then
  # gh's wording for a missing PR. If it changes, a missing PR is still refused, as a gh failure.
  if [[ $err =~ "Could not resolve to a PullRequest"|"no pull requests found" ]]; then
    echo "$repo has no PR #$pr" >&2
    exit 2
  fi
  echo "couldn't check PR #$pr with gh:" >&2
  sed 's/^/  /' <<<"${err:-(gh failed with no message)}" >&2
  exit 1
fi

# Hash once so every push attempt uses the same screenshots that passed the duplicate check.
files=("$@")
blobs=()
names=()
for i in "${!files[@]}"; do
  blob=$(git hash-object -w -- "${files[i]}")
  name=$(basename "${files[i]}")
  for previous in "${!blobs[@]}"; do
    if [ "$blob" = "${blobs[previous]}" ]; then
      printf 'identical screenshots: %s and %s; attach one copy\n' "${files[previous]}" "${files[i]}" >&2
      exit 2
    fi
    if [ "$name" = "${names[previous]}" ]; then
      printf 'Cannot upload %s and %s to the same path (%s). Rename one file.\n' \
        "${files[previous]}" "${files[i]}" "$folder/$name" >&2
      exit 2
    fi
  done
  blobs[i]=$blob
  names[i]=$name
done

index=$(mktemp)
trap 'rm -f "$index"' EXIT

# Build on the branch's current tip; a rejected push means another run got there first.
for attempt in 1 2 3; do
  # Take the tip's id from ls-remote, not FETCH_HEAD: any other fetch in this checkout rewrites
  # FETCH_HEAD. If the tip moves before the fetch, the older id is still fetched (an ancestor)
  # and the push below is rejected and retried.
  parent=$(git ls-remote "$remote" "refs/heads/$branch" | cut -f1)
  if [ -n "$parent" ]; then
    git fetch -q "$remote" "refs/heads/$branch"
    git cat-file -e "$parent^{commit}"
  fi
  rm -f "$index"
  if [ -n "$parent" ]; then GIT_INDEX_FILE=$index git read-tree "$parent"; fi
  for i in "${!files[@]}"; do
    GIT_INDEX_FILE=$index git update-index --add --cacheinfo "100644,${blobs[i]},$folder/${names[i]}"
  done
  tree=$(GIT_INDEX_FILE=$index git write-tree)
  commit=$(git commit-tree "$tree" ${parent:+-p "$parent"} -m "Screenshots for ${bead:+bead }${bead:-PR $pr}")
  if git push -q "$remote" "$commit:refs/heads/$branch"; then break; fi
  if [ "$attempt" = 3 ]; then exit 1; fi
done

for name in "${names[@]}"; do
  echo "![${name%.*}](https://raw.githubusercontent.com/$repo/$branch/$folder/$name)"
done
