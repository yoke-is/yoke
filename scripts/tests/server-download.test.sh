#!/bin/bash
# Test .github/workflows/server-download.yml's "Check and upload" step, run as written against a
# stand-in for gh: the checksum beside a release's server download is that download's own.
set -uo pipefail
cd "$(dirname "$0")/../.."
fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fail=1; }
tmp=$(mktemp -d); trap 'rm -rf "${tmp:?}"' EXIT
awk '/- name: Check and upload/ { step = 1 } step && on { sub(/^ {10}/, ""); print } step && /^        run: \|$/ { on = 1 }' \
  .github/workflows/server-download.yml > "$tmp/step.sh"
grep -q 'gh release upload' "$tmp/step.sh" || { echo "FAIL the step wasn't found"; exit 1; }

mkdir "$tmp/bin"
# RELEASE is the folder that stands for the release's files.
cat > "$tmp/bin/gh" <<'GH'
#!/bin/bash
case "$*" in
  *isDraft*) echo false ;;
  *"--json assets"*) ls "$RELEASE" ;;
  "release download"*) cp "$RELEASE"/* on-release/ ;;
  "release upload"*) cp "${!#}" "$RELEASE/" ;;
  "release delete-asset"*) rm "$RELEASE/$4" ;;
  *) echo "unexpected: gh $*" >&2; exit 2 ;;
esac
GH
chmod +x "$tmp/bin/gh"
command -v sha256sum >/dev/null || { printf '#!/bin/bash\nexec shasum -a 256 "$@"\n' > "$tmp/bin/sha256sum"; chmod +x "$tmp/bin/sha256sum"; }
export PATH="$tmp/bin:$PATH"

name=yoke-server-1.2.3.tar.gz
# A folder holding the download and its checksum; "other" makes the checksum a second file's.
pair() {
  rm -rf "${tmp:?}/${1:?}"; mkdir "$tmp/$1"
  (cd "$tmp/$1" && echo "server for $1" > "$name" && sha256sum "$name" > "$name.sha256"
    if [ "${2:-}" = other ]; then echo other > other.txt; sha256sum other.txt > "$name.sha256"; fi)
}
run() { (cd "$tmp/built" && RELEASE="$tmp/release" TAG=v1.2.3 VERSION=1.2.3 GITHUB_REPOSITORY=o/r bash "$tmp/step.sh") > "$tmp/out" 2>&1; }
empty() { rm -rf "${tmp:?}/release"; mkdir "$tmp/release"; }

pair built; empty
run && cmp -s "$tmp/built/$name" "$tmp/release/$name" && cmp -s "$tmp/built/$name.sha256" "$tmp/release/$name.sha256" \
  && ok "uploads the download and its checksum" || { bad "didn't upload a good pair"; cat "$tmp/out"; }
pair built; pair release
run && ok "leaves a release's good pair alone" || { bad "refused a release's good pair"; cat "$tmp/out"; }

pair built other; empty
run && bad "uploaded a checksum that is another file's" || ok "refuses a built checksum that is another file's"
[ -z "$(ls "$tmp/release")" ] && ok "and uploads nothing" || bad "uploaded something after a wrong checksum"
pair built; pair release other
run && bad "accepted a release's checksum that is another file's" || ok "refuses a release's checksum that is another file's"
grep -q "doesn't match its checksum" "$tmp/out" && ok "and says why" || { bad "gave another reason"; cat "$tmp/out"; }
exit $fail
