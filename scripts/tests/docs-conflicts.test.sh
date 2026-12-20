#!/bin/bash
# Test scripts/docs-conflicts.sh against a throwaway origin whose pull requests a gh stand-in lists.
set -uo pipefail
script="$(cd "$(dirname "$0")/.." && pwd)/docs-conflicts.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fail=1; }
has() { grep -qF -- "$2" <<<"$1" && ok "$3" || { bad "$3"; printf '%s\n' "$1" | sed 's/^/     /'; }; }
lacks() { grep -qF -- "$2" <<<"$1" && { bad "$3"; printf '%s\n' "$1" | sed 's/^/     /'; } || ok "$3"; }

export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
g() { git -C "$tmp/work" "$@"; }

git init -q --bare "$tmp/origin.git"
git -C "$tmp/origin.git" config uploadpack.allowAnySHA1InWant true
git -C "$tmp/origin.git" symbolic-ref HEAD refs/heads/main
git init -q -b main "$tmp/work"
g remote add origin "$tmp/origin.git"
cat > "$tmp/work/AGENTS.md" <<'EOF'
# Doc

## How we work
- one
- two
- three
- four
- five
- six

## Other
- other one
EOF
echo x > "$tmp/work/other.txt"
g add -A && g commit -q -m base
g push -q origin main
fork=$(g rev-parse HEAD)

# A pull request: its branch from FROM, with LINE replaced by NEW in FILE, pushed as refs/pull/N/head.
pr() { # N FROM FILE LINE NEW
  g checkout -q --detach "$2"
  sed -i.bak "s/^$4\$/$5/" "$tmp/work/$3" && rm -f "$tmp/work/$3.bak"
  g commit -q -am "pr $1"
  g push -q origin "HEAD:refs/pull/$1/head"
  g rev-parse HEAD
}
a=$(pr 11 "$fork" AGENTS.md "- two" "- two, as PR 11 says")
c=$(pr 13 "$fork" AGENTS.md "- six" "- six, as PR 13 says")
d=$(pr 14 "$fork" other.txt "x" "y")
b=$(pr 12 "$fork" AGENTS.md "- four" "- four, as PR 12 says")

# Main moves on and changes the line PR 12 changed, so PR 12 already conflicts with main.
g checkout -q main
sed -i.bak 's/^- four$/- four, as main says/' "$tmp/work/AGENTS.md" && rm -f "$tmp/work/AGENTS.md.bak"
g commit -q -am "main moves"
g push -q origin main
g fetch -q origin

# This branch changes the lines PR 11 and PR 12 change, and none that PR 13 changes.
g checkout -q -b mine origin/main
sed -i.bak -e 's/^- two$/- two, as this branch says/' -e 's/^- four, as main says$/- four, as this branch says/' "$tmp/work/AGENTS.md"
rm -f "$tmp/work/AGENTS.md.bak"
g commit -q -am mine

# gh stand-in: lists the four PRs, each with its files; logs each call.
mkdir -p "$tmp/bin"
cat > "$tmp/bin/gh" <<EOF
#!/bin/bash
echo "gh \$*" >> "$tmp/gh.log"
cat <<'JSON'
[{"number":11,"headRefOid":"$a","files":[{"path":"AGENTS.md"}]},
 {"number":12,"headRefOid":"$b","files":[{"path":"AGENTS.md"}]},
 {"number":13,"headRefOid":"$c","files":[{"path":"AGENTS.md"}]},
 {"number":14,"headRefOid":"$d","files":[{"path":"other.txt"}]}]
JSON
EOF
chmod +x "$tmp/bin/gh"

# PR heads aren't fetched yet: the script must fetch them itself, by SHA.
rm -rf "$tmp/clone"
# --no-local: a plain local clone copies every object, PR heads included.
git clone -q --no-local "$tmp/origin.git" "$tmp/clone"
git -C "$tmp/clone" fetch -q "$tmp/work" mine:mine
git -C "$tmp/clone" checkout -q mine

out=$(cd "$tmp/clone" && PATH="$tmp/bin:$PATH" bash "$script" AGENTS.md 2>&1)
code=$?
[ "$code" -eq 1 ] && ok "exits 1 on a new conflict" || bad "exit $code, want 1"
[ -s "$tmp/gh.log" ] && ok "the gh stand-in ran" || bad "the gh stand-in never ran"
has "$out" "NEW CONFLICT #11 at ${a:0:8} in AGENTS.md" "names PR 11, which only this branch conflicts with"
lacks "$out" "NEW CONFLICT #12" "leaves out PR 12, which already conflicts with main"
has "$out" "already conflicts with main: #12" "says PR 12 already conflicts with main"
lacks "$out" "#13" "leaves out PR 13, which merges cleanly"
lacks "$out" "#14" "leaves out PR 14, which doesn't change the file"
git -C "$tmp/clone" cat-file -e "$a^{commit}" 2>/dev/null && ok "fetched PR 11's head by its SHA" || bad "PR 11's head isn't in the clone"

# Clean spots: on main's file, a line can't go beside PR 11's or PR 13's changed lines.
git -C "$tmp/clone" checkout -q --detach origin/main
out=$(cd "$tmp/clone" && PATH="$tmp/bin:$PATH" bash "$script" AGENTS.md --section "How we work" 2>&1)
code=$?
[ "$code" -eq 0 ] && ok "exits 0 with nothing new" || bad "exit $code, want 0"
has "$out" "no new conflicts in AGENTS.md with 2 open PRs that change it" "counts the two PRs that merge with main"
has "$out" "line 7: - four" "before 'four' is clean"
has "$out" "line 8: - five" "before 'five' is clean"
lacks "$out" "line 5: - two" "before 'two' conflicts with PR 11"
lacks "$out" "line 6: - three" "after 'two' conflicts with PR 11"
lacks "$out" "line 9: - six" "before 'six' conflicts with PR 13"
lacks "$out" "end of section" "after 'six' conflicts with PR 13"

out=$(cd "$tmp/clone" && PATH="$tmp/bin:$PATH" bash "$script" AGENTS.md --section "Nowhere" 2>&1)
code=$?
[ "$code" -eq 2 ] && ok "exits 2 for a missing section" || bad "exit $code, want 2"
has "$out" "no '## Nowhere' heading in AGENTS.md" "names the missing section"

exit $fail
