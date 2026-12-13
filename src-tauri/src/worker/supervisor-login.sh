# Runs after supervisor-stop.sh (see SUPERVISOR_LOGIN), which sets the shell options and defines `started`.
mkdir -p "$root"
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
printf '%s %s\n' "$$" "$(started "$$")" > "$attempt/owner"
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
const execFileSync = require('child_process').execFileSync;
const fs = require('fs');
const path = require('path');
const child = spawn('claude', ['auth', 'login', '--claudeai'], {stdio: 'inherit', detached: true});
const timeoutMs = 600000;
let forceTimer = null;
let stopping = false;
let finished = false;
function signalChild(signal) { try { process.kill(-child.pid, signal); } catch (_) {} }
// Signal 0 to a group of unreaped zombies fails with EPERM on macOS: nothing in it still runs.
function groupGone() {
  if (!child.pid) return true;
  try { process.kill(-child.pid, 0); return false; } catch (error) { return error.code === 'ESRCH' || error.code === 'EPERM'; }
}
// Record the auth group with its leader's start time, so a later attempt signals it only while it is still ours.
if (process.argv[2] && child.pid) {
  try {
    const start = execFileSync('ps', ['-o', 'lstart=', '-p', String(child.pid)], {env: Object.assign({}, process.env, {LC_ALL: 'C', TZ: 'UTC'})}).toString().trim();
    if (start) fs.writeFileSync(path.join(process.argv[2], 'group'), child.pid + ' ' + start + '\n', {mode: 0o600});
  } catch (_) {}
}
function terminate() {
  if (stopping || finished) return;
  stopping = true;
  signalChild('SIGTERM');
  forceTimer = setTimeout(function () { signalChild('SIGKILL'); }, 2000);
}
const timer = setTimeout(terminate, timeoutMs);
// The leader can exit before its descendants: the attempt ends only once its whole group has.
function finish(code) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  if (forceTimer !== null) clearTimeout(forceTimer);
  const began = Date.now();
  let forced = false;
  if (!groupGone()) signalChild('SIGTERM');
  (function drain() {
    if (groupGone()) {
      // An empty group's ID can be reused; drop its record so nothing signals it later.
      if (process.argv[2]) { try { fs.unlinkSync(path.join(process.argv[2], 'group')); } catch (_) {} }
      process.exitCode = code === 0 ? 0 : 1;
      return;
    }
    const waited = Date.now() - began;
    if (waited >= 5000) { process.exitCode = 1; return; }
    if (!forced && waited >= 2000) { forced = true; signalChild('SIGKILL'); }
    setTimeout(drain, 50);
  })();
}
child.on('error', function () { finish(1); });
child.on('exit', finish);
['SIGTERM', 'SIGINT', 'SIGHUP'].forEach(function (sig) { process.on(sig, terminate); });
NODE
node "$attempt/login.cjs" "$attempt" < "$attempt/input" > "$attempt/auth.log" 2>&1 & child=$!
printf '%s %s\n' "$child" "$(started "$child")" > "$attempt/watchdog"
wait "$child"
