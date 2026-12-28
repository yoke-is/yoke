#!/bin/bash
# Tests scripts/ci/forbidden-names.sh on scratch repos.   bash scripts/tests/forbidden-names.test.sh
set -uo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
script="$root/scripts/ci/forbidden-names.sh"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/forbidden-names-test.XXXX"); trap 'rm -rf "${tmp:?}"' EXIT
# The first listed name, joined from its pieces, so this file never holds it whole.
name=$(grep -v '^#' "$root/scripts/ci/forbidden-names.txt" | grep -m1 . | tr -d ' ')
upper=$(tr '[:lower:]' '[:upper:]' <<<"$name")
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 # Or a person's global hooks run on the throwaway commits.
fails=0
repo() { # a fresh repo with one clean commit on main; prints its path
  local d="$tmp/$1"; git init -q -b main "$d"
  git -C "$d" -c user.email=t@example.com -c user.name=T commit -q --allow-empty -m "start"
  echo "$d"
}
commit() { git -C "$1" add -A && git -C "$1" -c user.email=t@example.com -c user.name=T commit -q -m "$2"; }
run() { out=$(cd "$1" && bash "$script" main HEAD 2>&1); code=$?; }
check() { if eval "$2"; then echo "ok   $1: $3"; else echo "FAIL $1: $3"; printf '%s\n' "$out" | sed 's/^/     /'; fails=$((fails+1)); fi; }

d=$(repo clean); git -C "$d" checkout -q -b pr; echo "Hooli" >"$d/a.txt"; commit "$d" "add Hooli"
run "$d"; check clean '[ $code -eq 0 ] && grep -q "ok: no forbidden name in 1 commit" <<<"$out"' "a clean branch passes"

d=$(repo content); git -C "$d" checkout -q -b pr; echo "about $upper here" >"$d/a.txt"; commit "$d" "notes"
run "$d"; check content '[ $code -eq 1 ] && grep -q "adds a forbidden name in its content" <<<"$out" && ! grep -qiF "$name" <<<"$out"' "an added line is caught in any case, and the output never prints the name"

d=$(repo removed); git -C "$d" checkout -q -b pr; echo "$name" >"$d/a.txt"; commit "$d" "one"; echo clean >"$d/a.txt"; commit "$d" "two"
run "$d"; check removed '[ $code -eq 1 ] && [ $(grep -c "adds a forbidden name" <<<"$out") -eq 1 ]' "a name a later commit removes is still in the branch's history"

d=$(repo message); git -C "$d" checkout -q -b pr; echo x >"$d/a.txt"; commit "$d" "fix for $name"
run "$d"; check message '[ $code -eq 1 ] && grep -q "in its message" <<<"$out"' "a commit message is checked"

d=$(repo path); git -C "$d" checkout -q -b pr; mkdir -p "$d/docs"; echo x >"$d/docs/$name-notes.md"; commit "$d" "docs"
run "$d"; check path '[ $code -eq 1 ] && grep -q "in its path" <<<"$out"' "a file path is checked"

d=$(repo binary); git -C "$d" checkout -q -b pr; printf '\x00\x01PNG%s\x00\xff' "$name" >"$d/shot.png"; commit "$d" "shot"
run "$d"; check binary '[ $code -eq 1 ] && grep -q "in its content" <<<"$out"' "a binary file is checked"

# The case after a history rewrite: an old main that still holds the name is merged into a branch.
d=$(repo merged); git -C "$d" checkout -q -b old; echo "$name" >"$d/old.txt"; commit "$d" "old history"
git -C "$d" checkout -q main; git -C "$d" checkout -q -b pr; echo y >"$d/b.txt"; commit "$d" "work"
git -C "$d" -c user.email=t@example.com -c user.name=T merge -q --no-edit old
run "$d"; check merged '[ $code -eq 1 ] && grep -q "adds a forbidden name" <<<"$out"' "old history merged into a branch is caught"

d=$(repo onmain); echo "$name" >"$d/a.txt"; commit "$d" "already on main"; git -C "$d" checkout -q -b pr; echo z >"$d/b.txt"; commit "$d" "clean work"
run "$d"; check onmain '[ $code -eq 0 ]' "commits already on the base aren't the branch's to answer for"

# A hit early in a big diff: a matcher that stops reading must not leave its feeder to die of a
# closed pipe and turn the hit into a pass.
d=$(repo large); git -C "$d" checkout -q -b pr
{ echo "$name"; yes 'filler line filler line filler line filler line filler line filler line' | head -n 100000; } >"$d/big.txt"; commit "$d" "big"
run "$d"; check large '[ $code -eq 1 ] && grep -q "in its content" <<<"$out"' "a name at the top of a multi-MB diff is caught"

# An added line whose text starts with "++ " is drawn as "+++ ...", like a file header.
d=$(repo plusplus); git -C "$d" checkout -q -b pr; printf '++ %s\n' "$name" >"$d/a.txt"; commit "$d" "pp"
run "$d"; check plusplus '[ $code -eq 1 ] && grep -q "in its content" <<<"$out"' "an added line that starts with ++ is checked"

# A list saved with Windows line endings must still match. The list lives outside the scanned
# repo, so only a.txt can match.
mkdir -p "$tmp/crlfbin"; cp "$script" "$tmp/crlfbin/"
printf '  # hooli\r\n%s\r\n' "$(grep -v '^#' "$root/scripts/ci/forbidden-names.txt" | grep -m1 .)" >"$tmp/crlfbin/forbidden-names.txt"
d=$(repo crlf); git -C "$d" checkout -q -b pr; echo "$name" >"$d/a.txt"; commit "$d" "crlf"
out=$(cd "$d" && bash "$tmp/crlfbin/forbidden-names.sh" main HEAD 2>&1); code=$?
check crlf '[ $code -eq 1 ] && [ $(grep -c "adds a forbidden name" <<<"$out") -eq 1 ]' "a list with CRLF line endings still matches"
# Its indented comment would read as the name "#hooli" if it weren't skipped; the branch adds that.
d=$(repo comment); git -C "$d" checkout -q -b pr; echo "#hooli" >"$d/b.txt"; commit "$d" "fiction"
out=$(cd "$d" && bash "$tmp/crlfbin/forbidden-names.sh" main HEAD 2>&1); code=$?
check comment '[ $code -eq 0 ]' "an indented comment in the list is not a name"

# A shallow clone has no common history to compare: exit 2, never a pass on a cut range.
d=$(repo deep); git -C "$d" checkout -q -b pr; echo x >"$d/a.txt"; commit "$d" "one"; echo y >"$d/a.txt"; commit "$d" "two"
git clone -q --depth 1 --no-local --branch pr "file://$d" "$tmp/shallow" 2>/dev/null
out=$(cd "$tmp/shallow" && git fetch -q --depth 1 origin main 2>&1 && bash "$script" FETCH_HEAD HEAD 2>&1); code=$?
check shallow '[ $code -eq 2 ] && grep -q "fetch both in full" <<<"$out"' "cut history exits 2"

# Cut history that a merge of main at the tip hides from merge-base still exits 2.
d=$(repo tipmerge); echo m >"$d/m.txt"; commit "$d" "main work"
git -C "$d" checkout -q -b pr main~1; for i in 1 2 3; do echo $i >"$d/p.txt"; commit "$d" "pr $i"; done
git -C "$d" -c user.email=t@example.com -c user.name=T merge -q --no-edit main
base=$(git -C "$d" rev-parse main)
git clone -q --depth 2 --no-local --branch pr "file://$d" "$tmp/tipshallow" 2>/dev/null
out=$(cd "$tmp/tipshallow" && bash "$script" "$base" HEAD 2>&1); code=$?
check tipmerge '[ $code -eq 2 ] && grep -q "history is cut" <<<"$out"' "a shallow range that merge-base can't see is cut still exits 2"

d=$(repo author); git -C "$d" checkout -q -b pr; echo x >"$d/a.txt"; git -C "$d" add -A
git -C "$d" -c user.email="dev@$name.example" -c user.name=T commit -q -m "plain"
run "$d"; check author '[ $code -eq 1 ] && grep -q "in its author" <<<"$out" && ! grep -q "message" <<<"$out"' "author and committer fields are checked"
d=$(repo committer); git -C "$d" checkout -q -b pr; echo x >"$d/a.txt"; git -C "$d" add -A
GIT_COMMITTER_EMAIL="ci@$name.example" git -C "$d" -c user.email=t@example.com -c user.name=T commit -q -m "plain"
run "$d"; check committer '[ $code -eq 1 ] && grep -q "in its author" <<<"$out"' "a committer-only hit is caught too"

d=$(repo badrange); out=$(cd "$d" && bash "$script" main nosuchref 2>&1); code=$?
check badrange '[ $code -eq 2 ]' "an unreadable range exits 2, not 0"
[ $fails -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
