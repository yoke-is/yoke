#!/bin/bash
# stack-merge.sh BASE_HEAD [MAIN]
# Brings a stacked branch up to date after the PR it was stacked on squash-merged into MAIN
# (default origin/main), with a merge commit and no force-push.
#
# A plain `git merge MAIN` uses the old fork point as its merge base, so every line the base PR
# added and your branch then edited conflicts with the squashed copy of the same lines. This
# merges MAIN, then re-merges each conflicted file with the base PR's last head (BASE_HEAD,
# e.g. `gh pr view N --json headRefOid -q .headRefOid`) as the base, which leaves only your own
# edits on top of main. A file that still conflicts is left with markers for you to resolve.
#
# On success it commits the merge and checks that your changes against MAIN are exactly your
# changes against BASE_HEAD. Exit: 0 merged and checked; 1 conflicts left, or the check failed;
# 2 usage or setup.
set -euo pipefail
base=${1:?usage: stack-merge.sh BASE_HEAD [MAIN]}
main=${2:-origin/main}
git rev-parse -q --verify "$base^{commit}" >/dev/null || { echo "stack-merge: $base is not a commit here (git fetch first?)"; exit 2; }
git rev-parse -q --verify "$main^{commit}" >/dev/null || { echo "stack-merge: $main is not a commit here"; exit 2; }
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "stack-merge: commit or set aside your changes first"; exit 2; }

# Review fixes pushed to the base PR after you branched come in first, as an ordinary merge.
if ! git merge-base --is-ancestor "$base" HEAD; then
  git merge -q --no-edit "$base" || { echo "stack-merge: merging the base PR's last head $base conflicted; resolve and commit it, then run this again"; exit 1; }
fi
mine=$(git rev-parse HEAD)

if git merge -q --no-edit "$main" >/dev/null 2>&1; then
  echo "stack-merge: $main merged with no conflicts"
else
  left=()
  while IFS= read -r f; do
    ours=$(mktemp); theirs=$(mktemp); old=$(mktemp)
    if git show ":2:$f" >"$ours" 2>/dev/null && git show ":3:$f" >"$theirs" 2>/dev/null && git show "$base:$f" >"$old" 2>/dev/null; then
      # Written either way: what still conflicts is only what clashes against the base PR's head.
      if git merge-file -L mine -L "$base" -L "$main" "$ours" "$old" "$theirs"; then
        cat "$ours" >"$f"; git add -- "$f"; echo "resolved against the base PR's head: $f"
      else
        cat "$ours" >"$f"; left+=("$f")
      fi
    else
      left+=("$f")
    fi
    rm -f "$ours" "$theirs" "$old"
  done < <(git diff --name-only --diff-filter=U)
  if [ ${#left[@]} -gt 0 ]; then
    echo "stack-merge: still conflicted (added, deleted or edited on both sides), resolve by hand, commit, then check with: git diff $main vs git diff $base $mine"
    printf '  %s\n' "${left[@]}"
    exit 1
  fi
  git commit -q --no-edit
fi

# Your work is what you changed on top of the base PR; after the merge, main plus that same work.
changes() { git diff -U0 "$1" "$2" | grep -v -e '^index ' -e '^@@'; }
if [ "$(changes "$main" HEAD)" = "$(changes "$base" "$mine")" ]; then
  echo "stack-merge: checked, the diff against $main equals the diff against the base PR's head"
else
  echo "stack-merge: the diff against $main differs from the diff against $base; compare:"
  echo "  diff <(git diff -U0 $main HEAD) <(git diff -U0 $base $mine)"
  exit 1
fi
