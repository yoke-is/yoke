set -eu
umask 077
[ ! -L "$root" ] || exit 22
mkdir -p "$root"
[ ! -L "$root/auth.log" ] || exit 22
: > "$root/auth.log"
chmod 600 "$root/auth.log"
# No credentials are copied from the main Mac; Codex owns its remote sign-in store.
codex login --device-auth > "$root/auth.log" 2>&1 </dev/null & child=$!
trap 'kill "$child" 2>/dev/null || :; rm -f "$root/auth.log"' EXIT HUP INT TERM
wait "$child"
