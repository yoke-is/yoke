#!/bin/bash
# stack-merge.sh [-m MESSAGE | -F FILE] BASE_HEAD [MAIN]
# Brings a stacked branch up to date after the PR it was stacked on squash-merged into MAIN
# (default origin/main), with a merge commit and no force-push.
#
# A plain `git merge MAIN` uses the old fork point as its merge base, so every line the base PR
# added and your branch then edited conflicts with the squashed copy of the same lines. This
# merges MAIN, then re-merges each conflicted file, and each file your branch changed, with the base
# PR's last head (BASE_HEAD, e.g. `gh pr view N --json headRefOid -q .headRefOid`) as the base,
# which leaves only your own edits on top of main, and deletes again each file your branch deleted.
# A file git merged with no conflict can still hold the base PR's lines twice, when the old fork
# point lets git read them as two inserts. A file that still conflicts is left with markers for
# you to resolve.
#
# On success it commits the merge and checks that your changes against MAIN are exactly your
# changes against BASE_HEAD. Run again after that, it checks the same merge again; after a
# fast-forward there is no merge to check. It can't check a branch that already held commits of main
# BASE_HEAD lacks, or didn't hold BASE_HEAD, before it merged MAIN. It compares changed lines, so it
# can miss a line doubled because main and your branch both had it and BASE_HEAD didn't, such as a
# cherry-picked one. It also can't see work of yours that an earlier merge on your branch dropped.
# Exit: 0 merged and checked; 1 conflicts left, or the check failed or could not be made;
# 2 usage or setup, or copies of the base PR's commits it can't match to BASE_HEAD.
#
# -m MESSAGE or -F FILE is the message of the commit that merges MAIN, as for git commit; without
# one it gets git's own. When conflicts are left, it is kept for the commit you make after
# resolving them. A branch only behind MAIN fast-forwards, with no commit to carry it, and the run
# says so. A merge of the base PR's later review fixes keeps git's message.
set -euo pipefail
usage="usage: stack-merge.sh [-m MESSAGE | -F FILE] BASE_HEAD [MAIN]"
message=; has_message=0
while getopts ':m:F:' opt; do
  case $opt in
    m|F)
      [ "$has_message" -eq 0 ] || { echo "stack-merge: give one -m or one -F for the merge message"; exit 2; }
      has_message=1
      if [ "$opt" = m ]; then message=$OPTARG
      else
        # Read now: the run moves to the top of the checkout below, where a relative path means another file.
        message=$(cat -- "$OPTARG" 2>/dev/null) || { echo "stack-merge: can't read $OPTARG"; exit 2; }
      fi
      # git strips whitespace and refuses what is left empty, which would stop the run mid-merge.
      [[ $message =~ [^[:space:]] ]] || { echo "stack-merge: the merge message is empty"; exit 2; } ;;
    *) echo "$usage"; exit 2 ;;
  esac
done
shift $((OPTIND - 1))
[ $# -ge 1 ] && [ $# -le 2 ] || { echo "$usage"; exit 2; }
base=$1
main=${2:-origin/main}
git rev-parse -q --verify "$base^{commit}" >/dev/null || { echo "stack-merge: $base is not a commit here (git fetch first?)"; exit 2; }
git rev-parse -q --verify "$main^{commit}" >/dev/null || { echo "stack-merge: $main is not a commit here"; exit 2; }
base=$(git rev-parse "$base^{commit}"); head=$base; main_sha=$(git rev-parse "$main^{commit}")
# Git names conflicted files from the top of the checkout, so work from there.
cd "$(git rev-parse --show-toplevel)"
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "stack-merge: commit or set aside your changes first"; exit 2; }
# Changed lines only: blob ids and line numbers differ between the two diffs even when the work is the same.
# --binary, or any two changes to a binary file would look alike. grep -a, or a NUL byte in a text
# file's diff turns all of it into one "Binary file matches" line.
keep="LC_ALL=C grep -a -v -e '^index ' -e '^@@'"
# FROM TO [FILE]
changes() { git --literal-pathspecs diff --binary -U0 "$1" "$2" ${3:+-- "$3"} | eval "$keep"; }
# MINE [TIP]: the merged tip against MAIN, beside MINE against the base PR's head.
compare() { echo "diff -a <(git diff --binary -U0 $main_sha ${2:-HEAD} | $keep) <(git diff --binary -U0 $base $1 | $keep)"; }
# Whether the merge that made $tip from $before kept the work: in FILE, or in every file without one.
# Compared as bytes, since a shell variable drops the NULs.
same() { cmp -s <(changes "$main_sha" "$tip" "$@") <(changes "$base" "$before" "$@"); }
# The compare shows a binary file as lines of data with no name, so the files are named beside it.
name_differing() {
  local f files=()
  while IFS= read -r -d '' f; do
    same "$f" || files+=("$f")
  done < <({ git diff -z --no-renames --name-only "$main_sha" "$tip"; git diff -z --no-renames --name-only "$base" "$before"; } | sort -zu)
  [ ${#files[@]} -eq 0 ] || { echo "these files' changes differ:"; printf '  %s\n' "${files[@]}"; }
}
# Git merges text, not code: a hunk that merged cleanly can still call what the other side changed.
build="before you push, build and test the merged tree (npm run test:affected, and scripts/cargo-slot.sh clippy --all-targets for Rust): a hunk that merged with no conflict can still call code that main or the base PR changed"

# Returns 1 for conflicts left to resolve; any other failure stops here with git's own words.
merge() {
  local out opt caller_commits=0
  # git merge runs no post-commit hook, so commit through git commit, which does. A caller that
  # passes --no-commit commits the merge itself, after re-merging files.
  for opt in "${@:2}"; do [ "$opt" = --no-commit ] && caller_commits=1; done
  if out=$(git merge -q --no-commit "${@:2}" "$1" 2>&1); then
    if [ "$caller_commits" -eq 0 ] && git rev-parse -q --verify MERGE_HEAD >/dev/null; then
      git commit -q --no-edit || { echo "stack-merge: committing the merge of $1 failed (above); git merge --abort undoes it"; exit 2; }
    fi
    return 0
  fi
  if git rev-parse -q --verify MERGE_HEAD >/dev/null && [ -n "$(git diff --name-only --diff-filter=U)" ]; then return 1; fi
  printf '%s\n' "$out"
  echo "stack-merge: merging $1 failed for a reason other than conflicts (above)"
  if git rev-parse -q --verify MERGE_HEAD >/dev/null; then echo "a merge is still in progress: git merge --abort undoes it"; fi
  exit 2
}

# The branch may hold its own copies of the base PR's commits under other SHAs, and merging the real
# head on top of those conflicts in every file they touch. A commit with the very same tree stands
# in for the head, since everything below reads only the files in it. Not one that got that tree from
# a merge, though: a merge of main that dropped your work, or found none, can hold those files too. Copies without such a commit
# stop here: taking one that also holds your own work as the base would drop that work.
if ! git merge-base --is-ancestor "$base" HEAD; then
  tree=$(git rev-parse "$base^{tree}")
  # Newest first. A commit whose parent has the same tree got it from that parent.
  copy=$(git log --format='%T %H %P' HEAD "^$base" "^$main_sha" | awk -v t="$tree" '
    $1 == t { c[++n] = $2; parent[$2] = $3; merge[$2] = NF > 3 }
    END {
      for (i = 1; i <= n; i++) {
        from = c[i]
        while (!merge[from] && (parent[from] in parent)) from = parent[from]
        if (!merge[from]) { print c[i]; exit }
      }
    }')
  if [ -n "$copy" ]; then
    echo "stack-merge: your branch holds a copy of the base PR's last head $base: using $copy, whose files are all the same"
    base=$copy
  else
    copies=$(git cherry "$base" HEAD "$main_sha" | sed -n 's/^- /  /p')
    if [ -n "$copies" ]; then
      echo "stack-merge: nothing merged. Your branch holds copies of the base PR's commits, oldest first, but no commit with the same files as its last head $base, or only one that got them from a merge:"
      echo "$copies"
      echo "if the last one holds all of the base PR and none of your own work, run this again with it in place of $base"
      echo "otherwise git merge $base, resolve and commit, then run this again as you did now"
      exit 2
    fi
  fi
fi

# Review fixes pushed to the base PR after you branched come in first, as an ordinary merge.
if ! git merge-base --is-ancestor "$base" HEAD; then
  merge "$base" || { echo "stack-merge: merging the base PR's last head $base conflicted; resolve it, git add and commit, then run this again"; exit 1; }
fi
mine=$(git rev-parse HEAD)

# git commit --no-edit, here or by hand after resolving, takes the message from MERGE_MSG.
keep_message() {
  if [ "$has_message" -eq 1 ] && git rev-parse -q --verify MERGE_HEAD >/dev/null; then
    printf '%s\n' "$message" >"$(git rev-parse --git-path MERGE_MSG)"
  fi
}

if [ "$has_message" -eq 1 ] && git merge-base --is-ancestor "$main_sha" "$mine"; then
  echo "stack-merge: $main is already in your branch, so the message you passed went unused"
fi

conflicted=0
if git merge-base --is-ancestor "$mine" "$main_sha"; then
  if [ "$has_message" -eq 0 ]; then
    merge "$main"
  else
    # A fast-forward makes no commit; with merge.ff=false git leaves one for the message.
    merge "$main" --no-commit
    if git rev-parse -q --verify MERGE_HEAD >/dev/null; then
      keep_message
      git commit -q --no-edit || { echo "stack-merge: committing the merge of $main failed (above); git merge --abort undoes it"; exit 2; }
    elif [ "$mine" != "$main_sha" ]; then
      echo "stack-merge: $main fast-forwarded with no merge commit, so the message you passed went unused"
    fi
  fi
  echo "stack-merge: $main merged with no conflicts"
elif ! merge "$main" --no-commit; then
  conflicted=1
fi
keep_message
if git rev-parse -q --verify MERGE_HEAD >/dev/null; then
  left=()
  # Each file git left conflicted, then each file your branch changed that git merged on its own.
  while IFS= read -r -d '' f; do
    clash=0; [ -n "$(git --literal-pathspecs ls-files -u -- "$f")" ] && clash=1
    # A file the base PR added and your branch deleted is absent at the old fork point, so git
    # takes main's squashed copy as a fresh add and brings it back.
    if ! git cat-file -e "$mine:$f" 2>/dev/null; then
      [ -n "$(git --literal-pathspecs ls-files -- "$f")" ] || continue
      if [ "$(git rev-parse -q --verify "$main_sha:$f" || true)" = "$(git rev-parse -q --verify "$base:$f" || true)" ]; then
        git --literal-pathspecs rm -q -f -- "$f"; echo "kept deleted, as your branch has it: $f"
      else
        left+=("$f (your branch deleted it and main changed it since the base PR: keep it, or git rm it)")
      fi
      continue
    fi
    # Only a plain file is re-merged: a symlink's blob is its target, and writing the result
    # would write through the link.
    if [ -L "$f" ] || ! git --literal-pathspecs ls-tree "$mine" -- "$f" | grep -qE '^100(644|755) blob'; then
      [ "$clash" -eq 0 ] || left+=("$f (not a plain file: left as git left it)")
      continue
    fi
    ours=$(mktemp); theirs=$(mktemp); old=$(mktemp)
    if git show "$mine:$f" >"$ours" 2>/dev/null && git show "$main_sha:$f" >"$theirs" 2>/dev/null && git show "$base:$f" >"$old" 2>/dev/null; then
      status=0; git merge-file -L mine -L "$base" -L "$main" "$ours" "$old" "$theirs" || status=$?
      if [ "$status" -eq 0 ]; then
        if [ "$clash" -eq 1 ]; then
          echo "resolved against the base PR's head: $f"
        elif ! cmp -s "$ours" "$f"; then
          echo "re-merged against the base PR's head: $f"
        fi
        cat "$ours" >"$f"; git add -- "$f"
      elif [ "$clash" -eq 0 ]; then
        echo "kept git's own merge (it doesn't re-merge against the base PR's head): $f"
      elif [ "$status" -le 127 ]; then
        # Markers now show only what clashes against the base PR's head.
        cat "$ours" >"$f"; left+=("$f (markers against the base PR's head)")
      else
        left+=("$f (left as git left it: merge-file can't merge it)")
      fi
    elif [ "$clash" -eq 1 ]; then
      left+=("$f (added or deleted on one side: left as git left it)")
    fi
    rm -f "$ours" "$theirs" "$old"
  done < <({ git diff -z --name-only --diff-filter=U; git diff -z --no-renames --name-only "$base" "$mine"; } | sort -zu)
  [ "$conflicted" -eq 1 ] || echo "stack-merge: $main merged with no conflicts"
  if [ ${#left[@]} -gt 0 ]; then
    echo "stack-merge: still conflicted; resolve these by hand, git add them and commit:"
    [ "$has_message" -eq 0 ] || echo "  (git commit --no-edit keeps the message you passed)"
    printf '  %s\n' "${left[@]}"
    echo "then compare with your own changes; only the lines you resolved should differ:"
    echo "  $(compare "$mine")"
    echo "$build"
    exit 1
  fi
  git commit -q --no-edit
fi

# Your work is what you changed on top of the base PR; after the merge, main plus that same work.
# A branch that already held main merged nothing this run, and its work now holds main's other PRs,
# so the check goes back to the merge that brought this main in.
before=$mine; tip=HEAD; unchecked=; others="nothing else"
if git merge-base --is-ancestor "$main_sha" "$mine"; then
  others="other PRs' only if your branch holds a newer main than $main"
  merged=$(git rev-list --first-parent --merges --parents "$mine" | awk -v m="$main_sha" '$3 == m && !c { c = $1 } END { print c }')
  if [ -n "$merged" ]; then before=$(git rev-parse "$merged^1"); tip=$merged; else unchecked="$main is already in your branch, and not by a merge this can check"; fi
fi
# The two diffs prove something only when the branch held, before that merge, all of the base PR's
# head and nothing of main beyond it. Without the head, a review fix the merge lost shows in both;
# with a main merged in earlier, so can lines that either merge lost or doubled. A copy standing in
# for the head may be such a merge itself, so what the head holds of main is read from the head.
if [ -z "$unchecked" ] && ! git merge-base --is-ancestor "$base" "$before"; then
  unchecked="your branch didn't hold the base PR's last head before it merged $main"
fi
if [ -z "$unchecked" ]; then
  for held in $(git merge-base --all "$before" "$main_sha" || true); do
    git merge-base --is-ancestor "$held" "$head" || unchecked="your branch already held commits of main that the base PR's head lacks"
  done
fi
if [ -n "$unchecked" ]; then
  echo "stack-merge: not checked: $unchecked. Read this diff yourself: it should show all of your own changes, and $others:"
  echo "  git diff $main_sha HEAD"
  echo "$build"
  exit 1
fi
if [ "$tip" != HEAD ]; then
  echo "stack-merge: $main is already in your branch, so this checks the merge that brought it in (${merged:0:9})"
  later=$(git rev-list --count "$merged..HEAD")
  [ "$later" -eq 0 ] || echo "stack-merge: the $later commit(s) on your branch since that merge aren't part of this check"
fi
if same; then
  if [ "$tip" = HEAD ]; then what="the diff against $main"; else what="that merge's diff against $main"; fi
  echo "stack-merge: checked, $what equals the diff against the base PR's head"
  echo "$build"
else
  echo "stack-merge: the diff against $main differs from the diff against the base PR's head"
  name_differing
  echo "compare:"
  echo "  $(compare "$before" "$tip")"
  echo "a line that differs can be one the merge needed, such as a field main's code now requires: read each one"
  echo "$build"
  exit 1
fi
