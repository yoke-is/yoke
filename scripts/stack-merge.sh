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
# point lets git read them as two inserts. A file your branch didn't change becomes MAIN's copy.
# When your branch already held a newer main than BASE_HEAD, the base is that main if the merge that
# brought it in checks out, or BASE_HEAD merged with it if that merge came before BASE_HEAD or there
# is none, so main's own lines don't count as yours. A file that still conflicts is left with markers
# for you to resolve.
#
# On success it commits the merge and checks that your changes against MAIN are exactly your
# changes against BASE_HEAD. Run again after that, it checks the same merge again; after a
# fast-forward there is no merge to check. For successive merges it checks each earlier merge first,
# then measures the next merge's work from the earlier main. An earlier main without a matching
# first-parent merge, or a merge made without BASE_HEAD, cannot be checked. It compares changed lines, so it
# can miss a line doubled because main and your branch both had it and BASE_HEAD didn't, such as a
# cherry-picked one. It also can't see work of yours that an earlier merge it doesn't
# check dropped, such as one of the base PR.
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

main_merge() {
  git rev-list --first-parent --merges --parents "$1" | awk -v m="$2" 'NF == 3 && $3 == m && !c { c = $1 } END { print c }'
}
# Each merge must preserve the work held before it. Only after checking an older merge
# can its main parent replace the base PR as the baseline for the next comparison.
checked_merges=0
check_transition() {
  local main_sha=$1 before=$2 tip=$3 base=$base unchecked= held prior held_bases
  if ! git merge-base --is-ancestor "$base" "$before"; then
    unchecked="your branch didn't hold the base PR's last head before it merged $main"
  fi
  if [ -z "$unchecked" ]; then
    held_bases=$(git merge-base --all "$before" "$main_sha" || true)
    for held in $held_bases; do
      if ! git merge-base --is-ancestor "$held" "$head"; then
        if [[ $held_bases == *$'\n'* ]]; then
          unchecked="your branch has multiple shared bases with main"
          break
        fi
        prior=$(main_merge "$before" "$held")
        if [ -z "$prior" ]; then
          unchecked="your branch already held commits of main that the base PR's head lacks"
          break
        fi
        echo "stack-merge: checking earlier merge $prior"
        if ! check_transition "$held" "$(git rev-parse "$prior^1")" "$prior"; then
          unchecked="earlier merge $prior could not be verified"
          break
        fi
        base=$held
      fi
    done
  fi
  if [ -n "$unchecked" ]; then
    echo "stack-merge: not checked: $unchecked. Read this diff yourself: it should show all of your own changes and nothing else:"
    echo "  git diff $main_sha $tip"
    return 1
  fi
  if ! same; then
    echo "stack-merge: the diff against $main differs from the diff against the base PR's head"
    name_differing
    echo "compare:"
    echo "  $(compare "$before" "$tip")"
    echo "a line that differs can be one the merge needed, such as a field main's code now requires: read each one"
    return 1
  fi
  checked_merges=$((checked_merges + 1))
}

# A verified main already in the branch is the base of its next merge, including
# the files to re-merge: the original PR head would resurrect main's reverted edits.
file_base=$base; file_label="the base PR's head"
held=$(git merge-base --all "$mine" "$main_sha" || true)
if [[ -n $held && $held != *$'\n'* ]] &&
  ! git merge-base --is-ancestor "$main_sha" "$mine" &&
  ! git merge-base --is-ancestor "$held" "$head"; then
  prior=$(main_merge "$mine" "$held")
  # One made before your branch held the base PR's head can't be checked, nor its main be the base alone.
  if [ -n "$prior" ] && git merge-base --is-ancestor "$base" "$prior^1"; then
    echo "stack-merge: checking earlier merge $prior"
    if ! check_transition "$held" "$(git rev-parse "$prior^1")" "$prior"; then
      echo "stack-merge: not checked: earlier merge $prior could not be verified; nothing merged"
      echo "After reviewing that diff, merge main manually: git merge $main_sha"
      exit 1
    fi
    file_base=$held; file_label="the earlier main"
  fi
fi

# Without a verified main, your branch started from the base PR's head with any newer main it already
# held. Against the head alone, that main's lines would count as yours and land a second time.
unsure=$(mktemp); trap 'rm -f "$unsure"' EXIT
if [ "$file_base" = "$base" ] && ! git merge-base --is-ancestor "$main_sha" "$mine"; then
  for held in $(git merge-base --all "$mine" "$main_sha" || true); do
    ! git merge-base --is-ancestor "$held" "$head" || continue
    status=0; merged_tree=$(mktemp)
    git merge-tree --write-tree --name-only --no-messages -z "$file_base" "$held" >"$merged_tree" || status=$?
    [ "$status" -le 1 ] || { rm -f "$merged_tree"; echo "stack-merge: nothing merged: couldn't work out what your branch started from (above); this needs git 2.38 or newer"; exit 2; }
    # The tree, then each file in which the base PR and that main clash.
    { IFS= read -r -d '' tree; cat >>"$unsure"; } <"$merged_tree"
    rm -f "$merged_tree"
    file_base=$(git commit-tree "$tree" -p "$file_base" -p "$held" -m "what the branch started from")
    file_label="the base PR's head and the main your branch held"
  done
fi
is_unsure() {
  local u
  while IFS= read -r -d '' u; do [ "$u" != "$1" ] || return 0; done <"$unsure"
  return 1
}
# COMMIT FILE: the file's mode and content there, empty when it has none.
entry() { git --literal-pathspecs ls-tree "$1" -- "$2"; }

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
  # Each file git left conflicted, each file your branch changed that git merged on its own, and
  # each other file that didn't come out as main has it.
  while IFS= read -r -d '' f; do
    clash=0; [ -n "$(git --literal-pathspecs ls-files -u -- "$f")" ] && clash=1
    # The base PR and the main your branch held clash here, so nothing says which lines are yours.
    if is_unsure "$f"; then
      if [ "$clash" -eq 1 ]; then left+=("$f (left as git left it: the base PR and the main your branch held clash in it)")
      else echo "kept git's own merge, so read it (the base PR and the main your branch held clash in it): $f"; fi
      continue
    fi
    # Only main has this path, such as a file it renamed: git carried your edits there. It isn't
    # re-merged, so lines git doubled in it stay for the check below to flag.
    if [ -z "$(entry "$mine" "$f")$(entry "$file_base" "$f")" ]; then
      [ "$clash" -eq 0 ] || left+=("$f (left as git left it: your branch has no file of this name)")
      continue
    fi
    if [ "$(entry "$mine" "$f")" = "$(entry "$file_base" "$f")" ]; then
      if [ -n "$(entry "$main_sha" "$f")" ]; then git --literal-pathspecs checkout -q "$main_sha" -- "$f"
      else git --literal-pathspecs rm -q -f --ignore-unmatch -- "$f"; fi
      echo "took main's copy, as your branch didn't change it: $f"
      continue
    fi
    # A file the base PR added and your branch deleted is absent at the old fork point, so git
    # takes main's squashed copy as a fresh add and brings it back.
    if ! git cat-file -e "$mine:$f" 2>/dev/null; then
      [ -n "$(git --literal-pathspecs ls-files -- "$f")" ] || continue
      if [ "$(git rev-parse -q --verify "$main_sha:$f" || true)" = "$(git rev-parse -q --verify "$file_base:$f" || true)" ]; then
        git --literal-pathspecs rm -q -f -- "$f"; echo "kept deleted, as your branch has it: $f"
      else
        left+=("$f (your branch deleted it and main changed it since $file_label: keep it, or git rm it)")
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
    if git show "$mine:$f" >"$ours" 2>/dev/null && git show "$main_sha:$f" >"$theirs" 2>/dev/null && git show "$file_base:$f" >"$old" 2>/dev/null; then
      status=0; git merge-file -L mine -L "$file_base" -L "$main" "$ours" "$old" "$theirs" || status=$?
      if [ "$status" -eq 0 ]; then
        if [ "$clash" -eq 1 ]; then
          echo "resolved against $file_label: $f"
        elif ! cmp -s "$ours" "$f"; then
          echo "re-merged against $file_label: $f"
        fi
        cat "$ours" >"$f"; git add -- "$f"
      elif [ "$clash" -eq 0 ]; then
        echo "kept git's own merge (it doesn't re-merge against $file_label): $f"
      elif [ "$status" -le 127 ]; then
        # Markers now show only what clashes with your own edits.
        cat "$ours" >"$f"; left+=("$f (markers against $file_label)")
      else
        left+=("$f (left as git left it: merge-file can't merge it)")
      fi
    elif [ "$clash" -eq 1 ]; then
      left+=("$f (added or deleted on one side: left as git left it)")
    fi
    rm -f "$ours" "$theirs" "$old"
  done < <({ git diff -z --name-only --diff-filter=U; git diff -z --no-renames --name-only "$file_base" "$mine"; git diff -z --cached --no-renames --name-only "$main_sha"; } | sort -zu)
  [ "$conflicted" -eq 1 ] || echo "stack-merge: $main merged with no conflicts"
  if [ ${#left[@]} -gt 0 ]; then
    echo "stack-merge: still conflicted; resolve these by hand, git add them and commit:"
    [ "$has_message" -eq 0 ] || echo "  (git commit --no-edit keeps the message you passed)"
    printf '  %s\n' "${left[@]}"
    echo "then compare with your own changes; only the lines you resolved should differ:"
    echo "  $(base=$file_base; compare "$mine")"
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
checked_merges=0
if check_transition "$main_sha" "$before" "$tip"; then
  if [ "$tip" = HEAD ]; then what="the diff against $main"; else what="that merge's diff against $main"; fi
  if [ "$checked_merges" -gt 1 ]; then
    echo "stack-merge: checked, each of $checked_merges merges preserves the work held before it"
  else
    echo "stack-merge: checked, $what equals the diff against the base PR's head"
  fi
  echo "$build"
else
  echo "$build"
  exit 1
fi
