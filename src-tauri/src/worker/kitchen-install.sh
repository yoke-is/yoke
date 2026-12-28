# Puts the verified kitchen in `$scratch` in Yoke's worker folder, unless the copy there is to stay.
# `kitchen update` replaces the file it runs from, links followed, and restarts every supervisor on
# the Mac. It first makes a lock file beside that file, so in a folder it can't write to it stops
# there with nothing changed. So each build has a closed folder of its own, and bin/kitchen links to it.
close_in() {
  dir="$root/kitchen/$2"
  [ ! -L "$root/kitchen" ] && [ ! -L "$dir" ] || exit 22
  mkdir -p "$dir"
  chmod 700 "$dir"
  if ! [ "$1" -ef "$dir/kitchen" ]; then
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
age=$(own_age)
case "$age" in
  none) put=1 ;;
  # An older build may refuse what a newer one saved.
  newer|unread) put= ;;
  *) put=1
    if printf '%s  %s\n' "$hash" "$own" | shasum -a 256 -c - >/dev/null 2>&1; then put=
    elif [ -n "$keep" ] && "$own" ls >/dev/null 2>&1 </dev/null; then put=; fi ;;
esac
if [ -n "$put" ]; then
  fetch_artifact
  close_in "$scratch/kitchen" "$kitchen_build"
elif [ "$age" != unread ] && { [ ! -L "$own" ] || [ "$own" -ef "$root/kitchen/$(own_build)/kitchen" ]; }; then
  # The same file, from its own closed folder: swarms that run it go on as they were.
  close_in "$own" "$(own_build)"
fi
