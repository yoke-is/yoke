#!/bin/bash
# Which open pull requests would newly conflict with this branch over one file, and where in a
# section a new line can go without conflicting with any of them.
#
#   scripts/docs-conflicts.sh FILE                   new conflicts between HEAD and open PRs
#   scripts/docs-conflicts.sh FILE --section HEADING  also each bullet boundary under "## HEADING"
#                                                     where a new line conflicts with none of them
#
# Both read FILE as HEAD has it, so commit your edit before the first form. --section tries a
# line at each spot on top of HEAD's FILE, so run it before adding your line; line numbers are
# HEAD's. It takes a few minutes with 40-odd open PRs: each spot is one merge per PR.
#
# A PR counts only when it changes FILE and merges cleanly with origin/main: one that already
# conflicts with main has to be fixed by its author whatever this branch does. Each PR head is
# fetched from origin (so DOCS_CONFLICTS_REPO must be origin's repo) and used by the SHA gh names,
# never through FETCH_HEAD, which the next fetch moves.
# Exit 0 when nothing new conflicts, 1 when something does, 2 when the answer is incomplete: a
# usage or read error, or a PR whose head couldn't be fetched.
set -uo pipefail

repo=${DOCS_CONFLICTS_REPO:-yoke-is/yoke}
base=${DOCS_CONFLICTS_BASE:-origin/main}
limit=5000

usage() { echo "usage: scripts/docs-conflicts.sh FILE [--section HEADING]" >&2; exit 2; }
[ $# -ge 1 ] || usage
file=$1
shift
section=
if [ $# -gt 0 ]; then
  [ "$1" = "--section" ] && [ $# -eq 2 ] || usage
  section=$2
fi

git rev-parse -q --verify "$base^{commit}" >/dev/null || { echo "can't read $base" >&2; exit 2; }
git cat-file -e "HEAD:$file" 2>/dev/null || { echo "HEAD has no $file" >&2; exit 2; }
git diff --quiet HEAD -- "$file" || echo "note: $file has uncommitted changes, which this leaves out" >&2

if ! listed=$(gh pr list -R "$repo" --state open --limit "$limit" --json number,headRefOid,files); then
  echo "can't list the open pull requests of $repo" >&2
  exit 2
fi
# gh lists at most 100 files a PR, so a PR at that cap is checked with git once fetched.
prs=$(jq -r --arg f "$file" '.[] | select(any(.files[]; .path == $f) or (.files | length) >= 100) |
  "\(.number) \(.headRefOid) \(if any(.files[]; .path == $f) then "listed" else "capped" end)"' <<<"$listed") || {
  echo "can't read gh's answer" >&2
  exit 2
}
if [ "$(jq length <<<"$listed")" -ge "$limit" ]; then
  echo "gh returned $limit open PRs, its limit here: the list may be cut short" >&2
  exit 2
fi

has() { git cat-file -e "$1^{commit}" 2>/dev/null; }
# 0 when the two merge cleanly, 1 when they conflict; any other answer from git stops the script,
# since reading an error as a conflict would hide every PR.
clean() {
  git merge-tree --write-tree "$1" "$2" >/dev/null 2>&1
  case $? in
    0) return 0 ;;
    1) return 1 ;;
    *) echo "git merge-tree failed on $1 and $2" >&2; exit 2 ;;
  esac
}

# The PRs that change FILE and merge cleanly with main, as "number sha" lines.
candidates=
skipped=
while read -r n sha how; do
  [ -n "$n" ] || continue
  if ! has "$sha"; then
    git fetch -q origin "$sha" 2>/dev/null || git fetch -q origin "refs/pull/$n/head" 2>/dev/null
  fi
  if ! has "$sha"; then
    echo "skipped #$n: can't fetch its head ${sha:0:8}" >&2
    skipped="$skipped #$n"
    continue
  fi
  if [ "$how" = capped ]; then
    if ! fork=$(git merge-base "$base" "$sha"); then
      echo "skipped #$n: no merge base with $base" >&2
      skipped="$skipped #$n"
      continue
    fi
    git diff --quiet "$fork" "$sha" -- "$file" && continue
  fi
  if clean "$base" "$sha"; then
    candidates="$candidates$n $sha"$'\n'
  else
    echo "already conflicts with main: #$n" >&2
  fi
done <<<"$prs"

new=0
others=
while read -r n sha; do
  [ -n "$n" ] || continue
  if clean HEAD "$sha"; then
    others="$others$n $sha"$'\n'
  else
    files=$(git merge-tree --write-tree --name-only HEAD "$sha" 2>/dev/null | sed -n '2,/^$/p' | grep . | tr '\n' ' ')
    echo "NEW CONFLICT #$n at ${sha:0:8} in ${files% }"
    new=1
  fi
done <<<"$candidates"
count=$(grep -c . <<<"$candidates")
[ $new -eq 0 ] && echo "no new conflicts in $file with $count open PRs that change it"
if [ -n "$skipped" ]; then
  echo "INCOMPLETE: couldn't fetch$skipped, so they weren't checked"
  [ $new -eq 0 ] && new=2
fi

[ -n "$section" ] || exit $new

# Try a probe line at each bullet boundary in the section, on top of HEAD's file, against the PRs
# HEAD already merges with: one HEAD conflicts with would rule out every spot.
text=$(git show "HEAD:$file")
start=$(awk -v h="## $section" '/^```/ { fence = !fence } !fence && $0 == h { print NR; exit }' <<<"$text")
[ -n "$start" ] || { echo "no '## $section' heading in $file" >&2; exit 2; }
end=$(awk -v s="$start" '/^```/ { fence = !fence } NR > s && !fence && /^##? / { print NR - 1; exit }' <<<"$text")
[ -n "$end" ] || end=$(printf '%s\n' "$text" | wc -l | tr -d ' ')
# Step back over the blank lines that close the section.
while [ "$end" -gt "$start" ] && [ -z "$(sed -n "${end}p" <<<"$text")" ]; do end=$((end - 1)); done

# Boundaries: before each top-level bullet after the first, and after the section's last line.
spots=$(awk -v s="$start" -v e="$end" '/^```/ { fence = !fence } NR > s && NR <= e && !fence && /^- / { if (seen) print NR; seen = 1 }' <<<"$text")
spots="$spots"$'\n'"$((end + 1))"

mode=$(git ls-tree HEAD -- "$file" | awk '{ print $1 }')
index=$(mktemp)
trap 'rm -f "$index"' EXIT
GIT_INDEX_FILE=$index git read-tree HEAD
echo "clean spots in '## $section' (a new line inserted before the line named):"
found=0
while read -r at; do
  [ -n "$at" ] || continue
  blob=$(awk -v at="$at" 'NR == at { print "- docs-conflicts probe line" } { print } END { if (NR < at) print "- docs-conflicts probe line" }' <<<"$text" | git hash-object -w --stdin)
  GIT_INDEX_FILE=$index git update-index --cacheinfo "$mode,$blob,$file"
  probe=$(GIT_AUTHOR_NAME=probe GIT_AUTHOR_EMAIL=probe@invalid GIT_COMMITTER_NAME=probe GIT_COMMITTER_EMAIL=probe@invalid \
    git commit-tree "$(GIT_INDEX_FILE=$index git write-tree)" -p HEAD -m probe)
  [ -n "$probe" ] || { echo "couldn't make a probe commit" >&2; exit 2; }
  ok=1
  while read -r n sha; do
    [ -n "$n" ] || continue
    clean "$probe" "$sha" || { ok=0; break; }
  done <<<"$others"
  if [ $ok -eq 1 ]; then
    found=1
    if [ "$at" -gt "$end" ]; then
      echo "  line $at: end of section, after: $(sed -n "${end}p" <<<"$text" | cut -c1-70)"
    else
      echo "  line $at: $(sed -n "${at}p" <<<"$text" | cut -c1-70)"
    fi
  fi
done <<<"$spots"
[ $found -eq 1 ] || echo "  none"
[ -z "$skipped" ] || echo "INCOMPLETE: these spots weren't checked against$skipped"
exit $new
