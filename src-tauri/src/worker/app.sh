set -eu
yoke_app_runs || exit 25
[ -z "$(yoke_app)" ] || exit 0
# An account that can't add to /Applications gets the app in its own folder.
dest=$apps
[ -w "$dest" ] || { dest="$HOME/Applications"; mkdir -p "$dest"; }
stage=''
trap '[ -z "$stage" ] || rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM
# Beside its final place, so putting it there is one rename.
stage=$(mktemp -d "$dest/.yoke-setup.XXXXXX")
curl --proto '=https' --tlsv1.2 --fail --silent --show-error --location --max-time 400 --retry 1 "$app_url" -o "$stage/app.tar.gz"
printf '%s  %s\n' "$app_sha256" "$stage/app.tar.gz" | shasum -a 256 -c - >/dev/null
# Every account on this Mac can open it, as after dragging it there.
(umask 022; tar -xzf "$stage/app.tar.gz" -C "$stage")
[ -x "$stage/Yoke.app/Contents/MacOS/yoke" ] && [ ! -L "$stage/Yoke.app" ] || exit 1
# One may have come or been opened during the download.
[ -z "$(yoke_app)" ] || exit 0
# rename(2) refuses a folder that holds anything, where mv would put the app inside it.
if /usr/bin/perl -e 'rename($ARGV[0], $ARGV[1]) or exit 1' "$stage/Yoke.app" "$dest/Yoke.app"; then
  printf 'app_placed=%s\n' "$dest/Yoke.app"
else
  [ -e "$dest/Yoke.app" ]
fi
