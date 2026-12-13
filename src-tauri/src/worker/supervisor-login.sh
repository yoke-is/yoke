set -eu
umask 077
[ ! -L "$root" ] && [ ! -L "$CLAUDE_CONFIG_DIR" ] && [ ! -L "$root/claude-current" ] || exit 22
mkdir -p "$root"
# Only a marked attempt whose owning shell has exited can be retired.
if [ -e "$root/claude-current" ]; then
  previous=$(cat "$root/claude-current")
  case "$previous" in "$root"/auth.claude.*) ;; *) exit 22 ;; esac
  suffix=${previous#"$root"/auth.claude.}
  case "$suffix" in ''|*[!A-Za-z0-9]*) exit 22 ;; esac
  [ "${#suffix}" -eq 6 ] || exit 22
  if [ ! -e "$previous" ] && [ ! -L "$previous" ]; then
    rm -f "$root/claude-current"
  else
  [ -d "$previous" ] && [ ! -L "$previous" ] && [ ! -L "$previous/.yoke-owned" ] || exit 22
  [ "$(cat "$previous/.yoke-owned")" = 'Yoke worker Claude sign-in' ] || exit 22
  owner=$(cat "$previous/pid")
  case "$owner" in ''|*[!0-9]*) exit 22 ;; esac
  ! kill -0 "$owner" 2>/dev/null || exit 24
  rm -rf "$previous"
  rm -f "$root/claude-current"
  fi
fi
attempt=$(mktemp -d "$root/auth.claude.XXXXXX")
child=''
cleanup() {
  if [ -n "$child" ]; then kill "$child" 2>/dev/null || :; wait "$child" 2>/dev/null || :; fi
  if [ -f "$root/claude-current" ] && [ ! -L "$root/claude-current" ] && [ "$(cat "$root/claude-current")" = "$attempt" ]; then
    rm -f "$root/claude-current"
  fi
  rm -rf "$attempt"
}
trap cleanup EXIT HUP INT TERM
printf 'Yoke worker Claude sign-in\n' > "$attempt/.yoke-owned"
printf '%s\n' "$$" > "$attempt/pid"
printf '%s\n' "$attempt" > "$attempt/current"
ln "$attempt/current" "$root/claude-current"
mkdir "$attempt/bin"
cat > "$attempt/bin/open" <<'BROWSER'
#!/bin/sh
printf '%s\n' "$1" > "$YOKE_WORKER_SIGNIN_URL"
BROWSER
chmod 700 "$attempt/bin/open"
mkfifo "$attempt/input"
export YOKE_WORKER_SIGNIN_URL="$attempt/url"
export BROWSER="$attempt/bin/open"
export PATH="$attempt/bin:$PATH"
# Keep stdin open for the browser's one-use code; Claude saves credentials on this Mac.
exec 3<> "$attempt/input"
cat > "$attempt/login.cjs" <<'NODE'
const spawn = require('child_process').spawn;
const child = spawn('claude', ['auth', 'login', '--claudeai'], {stdio: 'inherit', detached: true});
const timeoutMs = 600000;
let forceTimer = null;
let stopping = false;
function signalChild(signal) { try { process.kill(-child.pid, signal); } catch (_) {} }
function terminate() {
  if (stopping) return;
  stopping = true;
  signalChild('SIGTERM');
  forceTimer = setTimeout(function () { signalChild('SIGKILL'); }, 2000);
}
const timer = setTimeout(terminate, timeoutMs);
function finish(code) {
  clearTimeout(timer);
  if (forceTimer !== null) clearTimeout(forceTimer);
  process.exitCode = code === 0 ? 0 : 1;
}
child.on('error', function () { finish(1); });
child.on('exit', finish);
['SIGTERM', 'SIGINT', 'SIGHUP'].forEach(function (sig) { process.on(sig, terminate); });
NODE
node "$attempt/login.cjs" < "$attempt/input" > "$attempt/auth.log" 2>&1 & child=$!
wait "$child"
