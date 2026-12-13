set -eu
[ ! -L "$root" ] || exit 22
[ -d "$root" ] || exit 0
for scratch in "$root"/download.*; do
  [ -d "$scratch" ] && [ ! -L "$scratch" ] || continue
  [ -f "$scratch/.yoke-owned" ] && [ ! -L "$scratch/.yoke-owned" ] || continue
  [ "$(cat "$scratch/.yoke-owned")" = 'Yoke worker download scratch' ] || continue
  # Every installer has a 15-minute limit; a day-old owned scratch directory is orphaned.
  [ -n "$(find "$scratch" -prune -mmin +1440 -print)" ] || continue
  rm -rf "$scratch"
done
