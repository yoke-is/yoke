# Yoke's own kitchen on this Mac, beside the build this Yoke names, `$kitchen_build` (X.Y.Z-N).
own="$root/bin/kitchen"
own_build() { "$own" --version 2>/dev/null </dev/null | sed -nE '1s/^kitchen ([0-9]+\.[0-9]+\.[0-9]+) \(([0-9]+)\)$/\1-\2/p'; }
# none, broken (it can't even run), older, same, newer, or unread when it runs and doesn't say which
# release it is.
own_age() {
  [ -e "$own" ] || { echo none; return; }
  # A shell takes an empty file for a program that worked.
  [ -s "$own" ] || { echo broken; return; }
  if ! "$own" --version >/dev/null 2>&1 </dev/null && ! "$own" ls >/dev/null 2>&1 </dev/null; then echo broken; return; fi
  have=$(own_build)
  [ -n "$have" ] || { echo unread; return; }
  printf '%s\n%s\n' "$have" "$kitchen_build" | awk -F'[.-]' '
    NR == 1 { for (i = 1; i <= 4; i++) have[i] = $i + 0; next }
    { for (i = 1; i <= 4; i++) if (have[i] != $i + 0) { print (have[i] < $i + 0 ? "older" : "newer"); exit } print "same" }'
}
# Makes the kitchen file $1, of build $2, Yoke's own there: in a closed folder of its own, with
# bin/kitchen linked to it. `kitchen update` replaces the file it runs from, links followed, and
# restarts every supervisor on the Mac. It first makes a lock file beside that file, so in a folder
# it can't write to it stops there with nothing changed.
close_in() {
  dir="$root/kitchen/$2"
  for d in "$root" "$root/bin" "$root/kitchen" "$dir"; do [ ! -L "$d" ] || exit 22; done
  mkdir -p "$dir"
  if ! [ "$1" -ef "$dir/kitchen" ]; then
    chmod 700 "$dir"
    # Links beside and renames over, so the path is never missing between.
    rm -f "$dir/new"
    ln "$1" "$dir/new"
    mv -f "$dir/new" "$dir/kitchen"
  fi
  chmod 500 "$dir"
  rm -f "$own.new.$$"
  ln -s "../kitchen/$2/kitchen" "$own.new.$$"
  mv -f "$own.new.$$" "$own"
}
# Closes in the copy that is there. It stays the same file, so swarms that run it go on as they were.
close_own() {
  [ -f "$own" ] || return 0
  have=$(own_build)
  [ -n "$have" ] || return 0
  if [ -L "$own" ] && ! [ "$own" -ef "$root/kitchen/$have/kitchen" ]; then return 0; fi
  close_in "$own" "$have"
}
