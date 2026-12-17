#!/bin/bash
# Tests scripts/ci/forbidden-names.sh on scratch repos.   bash scripts/tests/forbidden-names.test.sh
set -uo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
script="$root/scripts/ci/forbidden-names.sh"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/forbidden-names-test.XXXX"); trap 'rm -rf "${tmp:?}"' EXIT
# The first listed name, joined from its pieces, so this file never holds it whole.
name=$(grep -v '^#' "$root/scripts/ci/forbidden-names.txt" | grep -m1 . | tr -d ' ')
upper=$(tr '[:lower:]' '[:upper:]' <<<"$name")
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
run "$d"; check content '[ $code -eq 1 ] && grep -q "adds forbidden name #1 in its content" <<<"$out" && ! grep -qiF "$name" <<<"$out"' "an added line is caught in any case, and the output never prints the name"

d=$(repo removed); git -C "$d" checkout -q -b pr; echo "$name" >"$d/a.txt"; commit "$d" "one"; echo clean >"$d/a.txt"; commit "$d" "two"
run "$d"; check removed '[ $code -eq 1 ] && [ $(grep -c "adds forbidden name" <<<"$out") -eq 1 ]' "a name a later commit removes is still in the branch's history"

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
run "$d"; check merged '[ $code -eq 1 ] && grep -q "adds forbidden name" <<<"$out"' "old history merged into a branch is caught"

d=$(repo onmain); echo "$name" >"$d/a.txt"; commit "$d" "already on main"; git -C "$d" checkout -q -b pr; echo z >"$d/b.txt"; commit "$d" "clean work"
run "$d"; check onmain '[ $code -eq 0 ]' "commits already on the base aren't the branch's to answer for"

d=$(repo badrange); out=$(cd "$d" && bash "$script" main nosuchref 2>&1); code=$?
check badrange '[ $code -eq 2 ]' "an unreadable range exits 2, not 0"
[ $fails -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
