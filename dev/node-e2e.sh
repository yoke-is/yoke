#!/bin/bash
# End to end through a real yoked, with no Claude or Codex credentials. A stub `claude` answers
# `auth status`, speaks Claude Code's stream-json on stdin and stdout, reports on its per-agent
# connection and starts children (one in its own session), then works until stopped. A stub
# `codex` answers `login status` and speaks `codex app-server`'s JSON-RPC for one turn. The node
# runs in a scratch HOME with no machine.json (no pairing) and no `kitchen` on its PATH. Checks
# agent.start, the report, agent.stop's `cancelled`, that every process the agent started is
# gone, and that the Codex agent answers its turn and ends.
#   dev/node-e2e.sh path/to/yoked      (built with: cargo build --features dev-tools --bin yoked)
set -euo pipefail
yoked=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
S=$(mktemp -d)
node=
cleanup() {
  [ -n "$node" ] && kill "$node" 2>/dev/null || :
  for f in "$S"/work/*.pid; do [ -f "$f" ] && kill -9 "$(cat "$f")" 2>/dev/null || :; done
  rm -rf "$S"
}
trap cleanup EXIT
mkdir -p "$S/bin" "$S/work"
cat > "$S/bin/claude" <<'STUB'
#!/bin/sh
[ "$1" = auth ] && { echo '{"loggedIn": true}'; exit 0; }
while read -r line; do
  case "$line" in
    *control_request*) echo '{"type":"control_response","response":{"subtype":"success","request_id":"open"}}' ;;
    *'"type":"user"'*)
      echo '{"type":"system","subtype":"init","session_id":"stub","model":"stub","tools":[]}'
      echo '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"working"}]}}'
      printf '%s\n' '{"request":"r1","method":"report","text":"stub reporting"}' >&3
      read -r answer <&3
      sleep 1000 & echo $! > child.pid
      perl -e 'use POSIX; POSIX::setsid(); sleep 1000' & echo $! > own-session.pid
      echo $$ > root.pid
      echo '{"type":"result","subtype":"success","is_error":false,"result":"still working"}' ;;
  esac
done
wait
STUB
cat > "$S/bin/codex" <<'STUB'
#!/bin/sh
[ "$1" = login ] && { echo 'Logged in'; exit 0; }
while read -r line; do
  printf '%s\n' "$line" >> codex-in.txt
  case "$line" in
    *'"method":"initialize"'*) echo '{"id":1,"result":{}}' ;;
    *'"method":"config/read"'*) echo '{"id":2,"result":{"config":{}}}' ;;
    *'"method":"thread/start"'*) echo '{"id":3,"result":{"thread":{"id":"t1"}}}' ;;
    *'"method":"turn/start"'*)
      echo '{"id":4,"result":{}}'
      echo '{"method":"turn/started","params":{"threadId":"t1","turn":{"id":"u1","status":"inProgress"}}}'
      echo '{"method":"item/completed","params":{"threadId":"t1","item":{"type":"agentMessage","text":"codex stub answered","phase":"final_answer"}}}'
      echo '{"method":"turn/completed","params":{"threadId":"t1","turn":{"id":"u1","status":"completed"}}}' ;;
  esac
done
STUB
chmod 755 "$S/bin/claude" "$S/bin/codex"

say() { printf '%s\n' "$*"; }
call() { printf '%s\n' '{"request":"c0","method":"connect","versions":[1,1]}' "$1" | HOME="$S" "$yoked" call | grep -v '"ping"' | grep -v '"response":"c0"'; }

# A shell yoked doesn't read a login PATH from, so it keeps this PATH and finds the stub, not the
# claude on this Mac's login PATH.
SHELL=/usr/bin/false HOME="$S" PATH="$S/bin:/usr/bin:/bin:/usr/sbin:/sbin" "$yoked" run 2> "$S/yoked.log" &
node=$!
for _ in $(seq 50); do [ -S "$S/.yoke/yoked/call.sock" ] && break; sleep 0.1; done
[ ! -e "$S/.yoke/yoked/machine.json" ] && say "ok: yoked runs with no machine.json (pid $node)"
PATH="$S/bin:/usr/bin:/bin:/usr/sbin:/sbin" command -v kitchen >/dev/null && { say "FAIL: kitchen on the node's PATH"; exit 1; }
say "ok: no kitchen on the node's PATH"

r=$(call "{\"request\":\"e2e-1\",\"method\":\"agent.start\",\"name\":\"stub\",\"project\":\"e2e\",\"folder\":\"$S/work\",\"prompt\":\"work\",\"autonomy\":\"teammate\"}")
say "agent.start: $r"
case "$r" in *'"state":"done"'*) ;; *) say "FAIL: agent.start"; exit 1 ;; esac
for _ in $(seq 100); do [ -s "$S/work/root.pid" ] && break; sleep 0.1; done
pids="$(cat "$S/work/root.pid") $(cat "$S/work/child.pid") $(cat "$S/work/own-session.pid")"
for p in $pids; do kill -0 "$p" || { say "FAIL: $p isn't running"; exit 1; }; done
say "ok: agent tree running: $pids"
if grep -q '"type":' "$S/.yoke/yoked/agents/e2e-1/output.log" 2>/dev/null; then say "FAIL: the agent's stdout is copied to agents/e2e-1/output.log"; exit 1; fi
say "ok: agents/e2e-1/output.log holds no stdout"
ev=$(call '{"request":"a1","method":"attach","since":0}' | grep '"agent.report"' || :)
case "$ev" in *'"agent":"e2e-1"'*'stub reporting'*|*'stub reporting'*'"agent":"e2e-1"'*) say "ok: report came on its own connection: $ev" ;; *) say "FAIL: no report"; exit 1 ;; esac

r=$(call '{"request":"e2e-stop-1","method":"agent.stop","agent":"e2e-1"}')
say "agent.stop: $r"
case "$r" in *'"result":"cancelled"'*) ;; *) say "FAIL: agent.stop"; exit 1 ;; esac
for p in $pids; do
  if ps -o stat= -p "$p" 2>/dev/null | grep -qv Z; then say "FAIL: $p still runs"; exit 1; fi
done
say "ok: every process of the agent is gone: $pids"

mkdir -p "$S/codex-work"
r=$(call "{\"request\":\"e2e-2\",\"method\":\"agent.start\",\"name\":\"stub-codex\",\"project\":\"e2e\",\"folder\":\"$S/codex-work\",\"prompt\":\"work\",\"runtime\":\"codex\",\"autonomy\":\"teammate\"}")
say "agent.start codex: $r"
case "$r" in *'"state":"done"'*) ;; *) say "FAIL: agent.start codex"; exit 1 ;; esac
for _ in $(seq 100); do
  ev=$(call '{"request":"a2","method":"attach","since":0}' | grep '"agent.exited"' | grep '"e2e-2"' || :)
  [ -n "$ev" ] && break; sleep 0.1
done
[ -n "$ev" ] || { say "FAIL: the codex agent didn't end"; exit 1; }
turn=$(call '{"request":"a3","method":"attach","since":0}' | grep '"agent.turn"' | grep '"e2e-2"' || :)
case "$turn" in *'codex stub answered'*) say "ok: codex answered its turn: $turn" ;; *) say "FAIL: no codex turn"; exit 1 ;; esac
grep -q '"permissions":"yoke-folder"' "$S/codex-work/codex-in.txt" && say "ok: codex's thread opened under the yoke-folder profile"
say "ok: codex ended once its turn did: $ev"
say "agent.list: $(call '{"request":"l1","method":"agent.list"}')"
say "node-e2e: ok"
