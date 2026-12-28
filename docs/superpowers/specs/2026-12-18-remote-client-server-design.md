# Remote agents over a client and server, not SSH: design

Date: 2026-12-18 · Epic: yoke-mfus9 · Status: superseded by `2026-12-19-yoke-nodes-design.md`, which the founder agreed on 2026-12-19. Kept for its sources and for the reasoning behind that design; build from the newer spec. Risk high: it changes how the app reaches every agent on another Mac, adds a long-running Yoke process on that Mac, and sends a new kind of data through the relay.

Goal, in the founder's words (msg-01MA51SR0ZBW6M1WMGE6HFW5KP): agents on another Mac keep "jamming 100% of the time". Change the infrastructure to Alex's client/server model, "keep the public endpoint model; we're not making tailscale private".

Sources: that message; the technical proposal in Chief capture 6cf4cbbc (16:41 to 17:01, read in full, though the fetched copy of 16:37 to 16:52 was a summary, not the transcript); the code on main as of 2026-12-18; and this Mac's `~/Library/Logs/is.yoke.app/yoke.log` (12 to 18 December).

## Open questions for the founder

Each has a recommendation. Nothing below is built until these are answered; chunks that depend on an answer say so.

1. **What does "the public endpoint" carry?** Two readings. (a) Both Macs reach each other through Yoke's relay at `yoke.is`, which is already public, and neither Mac opens a port. (b) The remote Mac's server listens on its own public address (a forwarded port or a public IP), and the app connects to it directly. **Recommendation: (a).** No Mac exposes a port to the internet, it works behind home routers and on networks that change, it needs no Tailscale at all, and it reuses the relay connection, sealing and reconnect code the phone's control room already runs (§5). (b) would put a remote-control service for agents on the open internet of each person's Mac, with its own TLS certificate, and would still break behind NAT.
2. **May the relay carry this traffic?** It is a new kind of data through an existing hosted piece, which AGENTS.md says needs a person's yes: the app's requests to the remote Mac's agents (ticket text, key presses, board reads) and their answers (replies, agent status, board rows). Everything is sealed with a key the relay never sees (§6). **Recommendation: yes, pass-through only.** The relay forwards these frames between the two Macs and stores none of them, as it already does for `presence` frames; durability comes from a log on each Mac (§7), not from the relay.
3. **How does the remote Mac's server sign in to the relay?** It runs with no browser and no person at it. **Recommendation: a machine token.** When you pair the Mac, your app (signed in as you) asks the relay for a token that opens only that Mac's machine room; the relay keeps only its hash, and Settings → Macs has Unpair, which revokes it. The alternative, copying your own Clerk sign-in to the other Mac, gives that Mac your whole account; not recommended.
4. **How is a Mac paired?** **Recommendation: over the SSH connection you already have, once.** Every remote Mac Yoke talks to today is already reached over SSH, so pairing copies the server, its key and its token there and starts it: one press in Settings → Macs, no codes. A Mac with no SSH (a friend's, a new one) could later pair with a six-digit code shown on both screens, the same check Link a device uses; that is deferred out of this epic until someone needs it (chunk .8 is kept as a placeholder only).
5. **What happens while the relay link is down?** **Recommendation: the app reaches the same server over SSH.** Pairing makes the relay a new dependency for a paired Mac: yoke.is being down, a Cloudflare problem, or the TLS-handshake stalls this Mac's log already shows (#1630) would otherwise cut off a Mac that SSH still reaches. So when the link is down, the app sends the same frames to the same `yoked` over SSH, one call per frame (`ssh host ~/.yoke/yoked/bin/yoked call`, frame on stdin, answer on stdout; §10). Requests keep their ids and go through the same done list, so sends fall back too and still go once; reads come from `yoked`'s log by cursor. Today's scripts run for a paired Mac only when `yoked` itself isn't running, and then only for reads (§10). A send waits as "Queued for imac: it goes when the Mac is back" only when neither path reaches `yoked`. The old SSH scripts are removed in one release once every Mac you use runs the server (chunk .9); SSH itself stays, for pairing, updates and this fallback.
6. **May the server keep the Mac awake while an agent is working?** A Mac that sleeps stops its agents, whatever the connection. **Recommendation: yes, on power only.** The server holds macOS's "prevent idle sleep" assertion while any agent there is busy or has queued work and the Mac is on power; the display can still sleep, and the lid or the Apple menu still sleeps it. Settings → Macs shows "Keeps imac awake while agents work" with a switch. This changes how someone's Mac behaves, so it is your call.
7. **Should routing between Macs work while the app is closed?** Alex's third step. Today the host Mac's app is the router: it keeps the thread, and an agent's request to an agent on another Mac goes through it. **Recommendation: not in this epic.** With the server, agents on the remote Mac keep working and everything they send waits in its log until the app is back, so nothing is lost; only the hand-off between Macs waits. Moving the thread or the routing off the host Mac is a separate design (who holds the thread, how Stop reaches it) and worth doing only if closed-app waits show up as the next stall.

## 1. How remote agents run today

### 1.1 What connects

Every call from the app to another Mac goes through one gateway, `KitchenBridge` (`src-tauri/src/bridge.rs`). Each call is a fresh `ssh` process that rides a shared connection to that host when one is alive (`ssh_args`, `bridge.rs:2769`):

```
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8 -o ServerAliveInterval=15
    -o ControlMaster=auto -o ControlPath=~/.yoke/ssh/cm-%C -o ControlPersist=600 -T -- <host> "/bin/sh -s"
```

- **The host** is whatever the project stores in `KitchenRef.host` (`store.rs:17`): an alias from `~/.ssh/config`, `user@host`, a Tailscale name or IP, or a short Mac name. A short name that doesn't resolve is tried once more as `<name>.local` (`bridge.rs:919-943`, `2799-2821`). Yoke has no list of Macs of its own; Settings → Macs finds candidates with `dns-sd` (`nearby.rs`).
- **Auth** is the person's own SSH keys or agent (`BatchMode=yes`) and a known host key (`StrictHostKeyChecking=yes`).
- **The script goes on stdin.** Every call first loads PATH from the remote login shell (`login_script`, `bridge.rs:2651`) and reserves exit codes 255 (ssh failed), 96 (cached tool path stale) and 97 (folder missing) (`remote_script`, `bridge.rs:2688`).
- **Nothing of Yoke's runs on the remote Mac.** The `kitchen` supervisor and its tmux sessions are the only long-running pieces (installed by worker setup, `worker.rs`); `yoke-session` runs there only while an MCP client keeps its SSH connection open (`session_members.rs:186`). The one launchd job is the one-shot `is.yoke.resume.*` that Resume starts and removes (`bridge.rs:2719-2748`).

### 1.2 What runs over it

All of it is the app polling, each tick one blocking Tauri command (`lib.rs:604`):

| What | How often | Call |
|---|---|---|
| Replies to open messages | every 4 s per thread with an open message, for 24 h (`src/chat.ts:83`, `:87`) | `POLL_SCRIPT` cats `~/.yoke/replies/<id>*.md` (`bridge.rs:2509`); `ACK_SCRIPT` moves them to `shown/` |
| Agents' outbox (their requests to people and other agents) | every 15 s per project (`chat.ts:85`) | `OUTBOX_POLL_SCRIPT` claims and cats files (`bridge.rs:2561`) |
| Status lights | every 15 s per project, beads every 4th round (`src/statusLights.ts:16`) | `kitchen status` |
| Board | every 4 s while shown (`src/board.ts:154`) | `bd list`, 120 s timeout on reads (`beads.rs:1326`) |
| Agent activity | every 30 s, 300 s after a failure (`chat/activity.rs:122-125`) | `kitchen status --full` |
| Here/Away | rewritten every 30 s (`presence.rs`) | `PRESENCE_SCRIPT` writes `~/.yoke/presence.json`, 8 s timeout |
| Live view, agent preview | every 2 s and 2.5 s while shown | `kitchen peek` |
| A send | each message | `kitchen peek` (and, at a permission prompt, Escape and up to 5 more peeks: `remote_recovery.rs:86-162`), then `kitchen ticket` (`bridge.rs:1506-1680`) |
| Stop, Resume | on the key | `kitchen suspend` (20 s), `open --resume` through a one-shot launchd job (`bridge.rs:2702`) |

Counted on main: about 37 `kitchen_call` sites in 10 files, 28 `run_script` sites (bridge, instructions, deploy, starter CI, autoscale, session inbox and others), 11 `worker_script` sites and 4 file uploads (`put_temp_file`, attachments and screenshots).

### 1.3 What drops, and why agents stall

The SSH session itself is fine when it is up. What hurts is what happens around a drop, because every one of the loops above is a short-lived `ssh` that either answers within its timeout or fails, and the state lives in neither end.

1. **A shared connection that died stays in use.** `ControlPersist=600` keeps the master for 10 minutes. After the remote Mac sleeps or either network changes, new calls attach to a master whose TCP connection is gone; they hang until the call's 30 s timeout or the master's keepalives give up (about 45 s with the default `ServerAliveCountMax` of 3). `ConnectTimeout=8` doesn't apply to a multiplexed call, and nothing runs `ssh -O check` or `-O exit`. In this Mac's log: 8 calls failed with `mux_client_request_session: read from master failed: Broken pipe` after waiting 30 s.
2. **Name lookups fail for a moment after a network change.** The log has `Could not resolve hostname imac` and `imac.local`, and `connect to host imac port 22: Operation timed out`, including against a Tailscale address. `stop.rs:25-28` already retries Resume for this reason.
3. **A send that times out is never retried.** If `kitchen ticket` may have run, the send becomes `Unconfirmed` (`bridge.rs:1661`, `:1678`) and Yoke won't resend it, by design, because it can't tell whether the ticket went. The agent never gets the work and the person has to check by hand. This is the case Alex's diagram calls "Delivery unconfirmed. Yoke won't resend by itself".
4. **Requests from agents wait for the next good poll.** An agent's request to another agent or to a person sits in its outbox until a 15 s poll gets through. During a run of failures it waits minutes; a remote agent waiting on an answer is idle.
5. **Every call pays for a login shell, and slow calls pile up.** Each call starts `$SHELL -l`; on a loaded Mac that plus `bd` is slow (`beads.rs:1326` raises the read timeout to 120 s for that reason, and this Mac's log has 295 local `bd` reads timing out under load, which shows how slow `bd` gets even without SSH). Each waiting call holds an app thread; one SSH master carries every loop's sessions, and sshd's default `MaxSessions` is 10, so bursts can be refused and show as "can't reach" (an inference: no such line is in this log). `yoked` removes the login shell per call and the pile-up of SSH sessions, not `bd`'s own slowness: a slow `bd` stays slow on a loaded Mac, and the two-Mac proof (§12) is not evidence that it got faster.
6. **The app is the only memory.** Replies, outbox claims and Stop are files the app moves over SSH. If the app is closed or the link is down, nothing on the remote Mac knows what has been shown, acknowledged or stopped. Stop reaches a remote Mac only if SSH works at that moment (`stop.rs:723` counts it as unreachable otherwise).
7. **A sleeping Mac stops its agents.** Not an SSH problem, but the most direct cause of agents not working, and nothing on the remote Mac prevents it.

This Mac's log has 46 failed calls to the iMac between 13 and 16 December (outbox reads, Here/Away writes, activity reads), in bursts of several within minutes, the pattern of a Mac that slept or a network that changed (the log doesn't say which). The lights already soften single timeouts (amber "slow to answer", red only after 3 in a row, `statusLights.ts:23-47`), so what a person sees is a Mac that goes amber, red and back, and sends that need checking.

## 2. Alex's proposal, and what this design changes

What Alex proposed (technical points only, from the capture):

- **Split metadata from work.** Working state, names, versions and auth go on their own protocol with retries, apart from task delegation.
- **A server on each Mac, "yoked", one per Mac.** It watches the files, keeps an event log with a cursor, sends results by id, remembers Stop, and routes requests. Services that can restart without losing state, plus a status and version service.
- **One open stream instead of polling.** "SSH, or a local socket" for work; metadata "maybe HTTP". Remove polling in `chat.ts`.
- **Requests carry ids.** After a drop, the client reconnects and resends the same id; the answer is "Already queued", so a request is "queued, and sent only once". If the server stops halfway through a ticket, the result is unknown and shows as unconfirmed.
- **Build order:** (1) a read-only event stream over SSH, (2) sends with saved ids, (3) a background service that routes while the app is closed. Stop saved on every Mac.
- **Tailscale** as a private network, so internal endpoints need no auth.

| Alex | This design | Why |
|---|---|---|
| A server on each Mac (`yoked`) with an event log, cursor, results by id, Stop remembered | **Kept**, as `yoked` (§4) | It is the fix for §1.3 items 3, 4 and 6. |
| Requests with ids, resent after a drop, done once | **Kept**, with the done list on disk (§7) | It turns "Unconfirmed" into "Queued" for every drop. Only a ticket whose own outcome `yoked` can't know (a crash or a failed `kitchen ticket` mid-run, §7) is unknown, as Alex also says. |
| Metadata on its own channel from work | **Kept** as separate frame kinds on one connection, with heartbeats and versions (§6) | One connection and one queue per side is enough at this size; `status` and `beat` go ahead of everything else in it, so status never waits behind a send. |
| Stream over SSH or a local socket; metadata maybe over HTTP | **Changed:** one outbound WebSocket from each Mac to the relay | The founder keeps the public endpoint and no private Tailscale. The relay is already public, both Macs already reach it, it needs no open port, and its client already reconnects and seals (§5). An SSH stream keeps item 1 and 2 of §1.3. |
| Tailscale so endpoints need no auth | **Not taken** (the founder's call) | Instead: a sealed room only the owner's devices can join, and a revocable machine token (§6, §8). |
| Each service its own process | **Changed:** one `yoked` process, restarted by launchd, with its state on disk | At a handful of Macs, one process is simpler to install, update and reason about. It gets the property Alex wanted (restart without losing work) from the on-disk log, not from process boundaries. Split later if one part needs it. |
| Build step 1, a read-only stream over SSH | **Skipped** as its own step | SSH instead carries the same frames to the same `yoked` (`yoked call`, §10) as the fallback, so nothing is built twice. |
| Step 3, routing while the app is closed | **Deferred** (question 7) | It moves the thread off the host Mac: its own design. |

## 3. The shape

```
 host Mac                                  relay (yoke.is)                     remote Mac (imac)
 ┌──────────────┐                     ┌───────────────────┐               ┌──────────────────────┐
 │ Yoke.app     │  wss, sealed frames │ machine room      │  wss, sealed  │ yoked (launchd agent)│
 │  MachineLink ├────────────────────►│  host  ⇄  machine ├◄──────────────┤  log, cursor, done   │
 │  per Mac     │◄────────────────────┤  (pass-through)   │──────────────►│  kitchen, bd, files  │
 │  SSH fallback│                     └───────────────────┘               │  FSEvents on ~/.yoke │
 └──────┬───────┘                                                         └──────────┬───────────┘
        └──────────────── ssh (yoked call fallback, pairing, updates) ────────────────┘
```

Both ends dial out. Neither Mac listens on a port. The relay forwards and stores nothing of this traffic.

## 4. The server: `yoked` on the remote Mac

- **What it is.** A Rust binary built from this repo (`src-tauri/src/bin/yoked.rs`, with its logic in `src-tauri/src/yoked/`), shipped inside Yoke.app beside `yoke-session` and signed with the same Developer ID. Pairing copies it to `~/.yoke/yoked/bin/yoked` on the remote Mac and checks its SHA-256 there.
- **How it runs.** A per-user launchd agent, `~/Library/LaunchAgents/is.yoke.yoked.plist`, in the `gui/<uid>` domain (the same domain Resume uses today, so kitchens it starts run in the desktop session), with `KeepAlive` and `RunAtLoad`. It restarts within seconds of a crash and starts at login.
- **What it holds, all under `~/.yoke/yoked/`, plain files the person can read:**
  - `machine.json`: the machine room's id and relay address, the paired owner's Clerk id, and the folders of the projects paired with this Mac. The room key and machine token are in the remote Mac's login Keychain (`is.yoke.yoked`), owned by `yoked`. They are in a file only from pairing until `yoked`'s first start (the handoff file, §8).
  - `log/`: an append-only event log, one JSON line per event with a sequence number that only rises (`seq`), rotated by day, kept 7 days. Events are replies seen, outbox requests claimed, agent status changes and answers to requests.
  - `done.jsonl`: the id of each request with an effect that it has accepted (`ticket`, `cancel`, `press`, `suspend`, `resume`, `stop`, `unstop` and `bd` writes), with its state (`queued`, `running`, `done` with the answer, `failed`, or `unknown`) and when, kept 7 days. Reads (`peek`, `bd` reads, `presence`) carry no id and aren't kept, so the 2 s live view can't roll it over.
  - `stopped.json`: whether everything is stopped, as the owner's Stop last said (§9).
- **What it does.**
  - Watches `~/.yoke/replies/`, `~/.yoke/outbox/` and `~/.yoke/sessions/` with FSEvents, with a full scan every 60 s as a backstop, and appends what it finds to the log. It takes over the claim and acknowledge moves the app's scripts do today, with the same files and folders, so agents change nothing.
  - Reads `kitchen status --full` every 10 s and logs only what changed.
  - Carries out requests (§6.3) by running the same `kitchen` and `bd` commands the bridge runs today, locally, with PATH resolved once at start and again when a tool goes missing. No login shell per call. A `bd` request runs only in a folder listed in `machine.json`.
  - Takes frames from `yoked call` too: that command, run over SSH, hands one frame on stdin to the running `yoked` through a local socket in `~/.yoke/yoked/` (mode 0600) and prints the answer on stdout. It exits 3 when `yoked` isn't running, so the app can tell that apart from a failed SSH (255).
  - Writes `presence.json` itself from what the app tells it, so Here/Away no longer depends on an SSH write every 30 s.
  - Holds the keep-awake assertion if question 6 says yes.
- **What it never does.** Run arbitrary shell. Requests are a fixed list of typed operations (§6.3); there is no "run this script" operation. Anything not yet on the list stays on SSH until a chunk adds it.
- **Updates, over SSH.** `welcome` carries `yoked`'s version, its protocol major and the request kinds it takes. When the version is older than the `yoked` bundled in the app, the app re-runs pairing's install step over SSH: copy the binary, check its SHA-256 there, `launchctl kickstart -k gui/<uid>/is.yoke.yoked`, and wait for a new `welcome`. Until then the app sends only the request kinds that `welcome` listed. On a protocol major mismatch the app refuses to link, uses today's SSH path for that Mac, and the row says "imac needs Yoke's server updated" with an Update control that runs the same step. SSH stays for pairing for good (§10), so no update travels over the link; that would be needed only for Macs paired by code, which is deferred.

## 5. Transport: the relay's machine room

- **A new room kind, `machine`,** beside `project` and `control` (`relay/src/index.ts:56`, `relay/src/room.ts:57`). One per remote Mac, created by the owner's app. Like a control room it has no invites. Two kinds of socket may join: the owner's app (Clerk session whose `sub` is the room's creator, `device: "host"`) and the paired `yoked` (a machine token for this room, `device: "machine"`).
- **Pass-through.** Machine-room frames are forwarded to the other side and never stored, like `presence` today (`relay/src/room.ts:1277`). If the other side isn't connected, the relay answers `absent` at once, so the sender knows to keep the frame in its own queue. Durability is the two logs (§7), not the relay.
- **Why the relay and not SSH or a direct socket.** Both Macs already keep a WebSocket to the relay; it works behind any router, on hotel Wi-Fi and through a network change, and its client already reconnects with backoff (`relay.rs:885-930`) and seals frames (`seal.rs`). The phone's control room already proves the pattern: one room per Mac, only the owner's devices, typed commands done once by id (`control.rs`).
- **Cost.** One more socket per remote Mac on each side, and a few frames a second at most. Durable Object usage stays within what the control rooms use.

## 6. Auth, keys and the protocol

### 6.1 Who may connect

- The owner's app: a Clerk session for the room's creator, as for control rooms.
- `yoked`: a **machine token**. At pairing the owner's app asks `POST /api/rooms/<room>/machine-token` with the owner's Clerk session; the relay makes 32 random bytes, stores only their SHA-256 with the room, and returns the token once. The app hands it to `yoked` in the handoff file it writes over SSH at pairing (§8, chunk .3). The relay accepts a machine socket only with a token whose hash it holds for that room, and Unpair (`DELETE …/machine-token`) drops it and closes the socket with 4003.
- Nobody else: a project's members, guests and phones are refused (4001).

### 6.2 Sealing

Frames are sealed with the machine room's own 32-byte key, made by the owner's app at pairing and never sent to the relay, using the room seal that already exists (`seal.rs`, `v2` bodies with sender and kind in the associated data). Unpair deletes the key on both Macs; pairing again makes a new room and key. The relay sees which side sent a frame, when, and its size, as for every room.

### 6.3 Frames

Each side sends from one queue, and `status` and `beat` jump to its front, so metadata never waits behind work. No frame is over 512 KiB once sealed, half a Durable Object WebSocket message's 1 MiB limit. A larger answer, such as a big board, goes as numbered parts (`part`, `of`) under its request's id or, for a read, under a frame id the app made for it, and the app joins them.

Metadata, both ways:
- `hello` (app → yoked): app version, the cursor it has read up to, whether everything is stopped. `welcome` (yoked → app): `yoked` version, kitchen version, Mac name, uptime, the oldest `seq` still in the log.
- `beat` every 15 s each way. A side that hears nothing for 45 s treats the link as down (§7).
- `status` (yoked → app): agent states per kitchen, the same shape as `AgentState`, sent when something changes and every 60 s in full.

Events (yoked → app), each with its `seq`: `reply` (a reply file's name and text), `outbox` (an agent's request), `session` (a connected session's inbox change), `answer` (the result of a request, by request id). The app sends `ack {through: seq}` after it has stored each event (written the thread, routed the request); `yoked` then does the move it does today (`replies/shown/`, `outbox/sent/`). There is no board event: the Board reads `bd` over the link every 4 s while it is shown, which is cheap once no SSH is involved.

Requests with an effect (app → yoked), each with a request `id` the app makes once and keeps until it has the answer:
- `ticket {kitchen, agent, body, notice?}`: today's `queue_message`, including the remote-recovery peek and Escape (`remote_recovery.rs`) run on the remote Mac.
- `cancel`, `press {key, expect}`, `suspend`, `resume`, `stop`, `unstop`.
- `bd {project, verb, args}` writes, from an allowlist of the verbs the app uses today.

Reads, with no request id: `peek {full?}`, `bd {project, verb, args}` reads from the same allowlist, and `presence {mode}`, which rewrites `presence.json` and is safe to repeat. `{project}` names one of the folders in `machine.json`; any other is refused. Attachments and screenshots stay on SSH (`put_temp_file`): they are rare and started by a person, like deploy.

`yoked` answers every request with an effect with `accepted` at once and `answer` when done. A request id it has seen before gets the stored state instead of a second run: `accepted` while queued or running, the stored `answer` when done or failed, `unknown` when it is that. That is Alex's "Already queued". A read is answered directly.

## 7. Reconnect and resume

- **The app keeps a queue per Mac** in `~/Library/Application Support/is.yoke.app/machines/<mac>.json`: each request not yet answered, with its id. On every (re)connect it sends `hello` with its cursor, then every queued request again with its same id. Nothing is ever given a new id on resend.
- **`yoked` replays the log** from the app's cursor after `hello`, then streams live. If the cursor is older than the oldest `seq` it still holds (more than 7 days offline), it says so and the app does one full read (status, board, open replies) before streaming.
- **A drop during a send.** The app's request stays queued. On reconnect, or over SSH (below), the same id is sent; `yoked` answers from `done.jsonl`. The ticket is queued once whether the drop came before, during or after `kitchen ticket`.
- **Running a request on the remote Mac.** `yoked` writes `running` to `done.jsonl` and fsyncs it before it starts `kitchen ticket` (or any other request with an effect), and writes `done` with the answer after. `kitchen ticket` runs with no timeout; only Stop ends it. A zero exit is `done`. A non-zero exit is `failed`, with kitchen's message, only when kitchen refused before queuing anything (no such agent, kitchen not running). Any other non-zero exit, a kill by Stop, or a hang Stop ends is `unknown`, because the ticket may have been queued.
- **`yoked` restarting during a send.** A request in state `running` when `yoked` starts is marked `unknown`.
- **`unknown` is the one case** where the app still shows "Not confirmed: check with the agent" (Alex's footnote). It has these two paths: a `yoked` crash mid-request, and a local `kitchen ticket` that ended with an exit that leaves its outcome unknown.
- **Agents' requests are routed once.** For each `outbox` event the app first routes the request, then fsyncs its cursor past it. It keeps the outbox file names it has routed for 7 days and skips one it has seen. So a crash between the two steps, or the same file read once from the log and once by today's scripts (§10), routes it once.
- **The app restarting.** Its queue and cursor are on disk; it resumes where it was.
- **Over SSH while the link is down.** When the link has been silent for 45 s, or the relay answers `absent`, the app sends each frame to `yoked call` over SSH instead: queued requests with their same ids, `hello` with its cursor for the events since (answered with `welcome` and at most 512 KiB of events), and `ack`. It goes back to the link as soon as the link has a `welcome`. Duplicate requests on both paths are harmless, because `done.jsonl` answers a seen id. These calls don't use the shared SSH connection that is cause 1 of §1.3: they run with `-o ControlPath=none`, so each is a fresh connection that `ConnectTimeout=8` bounds. The fallback is rare, and a fresh connection costs a second.
- **What the person sees.** A Mac's light follows `status` while either path reaches `yoked`; amber "Reconnecting to imac" when neither has for up to 60 s; then red "imac hasn't answered since 14:02". A send that neither path took shows "Queued for imac" in the chat, not an error.
- **Backoff.** Both sides reconnect at 1 s doubling to 30 s. The 15 s `beat` and the 45 s silence limit notice a network change; watching for one directly (`NWPathMonitor`) can be added later if reconnects lag.

## 8. Pairing and unpairing

- **Pair (over SSH, chunk .3).** Settings → Macs, on a Mac Yoke already reaches: **Keep agents connected**. The app creates the machine room and key, gets a machine token, and over the existing SSH connection: copies `yoked` and checks its hash, writes `machine.json`, writes the key and token to a handoff file `~/.yoke/yoked/handoff` (created mode 0600 under `umask 077`, the values on stdin, never argv), installs and loads the launchd agent, and waits for `welcome`. Each step that fails is undone in reverse; the row then says what failed. Logged in `machines.jsonl` on the host Mac with Unpair as its undo.
- **Why a handoff file and not `security` over SSH.** Over SSH the login Keychain is usually locked ("User interaction is not allowed"), and an item `security` makes is readable without a prompt only by `security` itself. So `yoked`, at its first start in the person's GUI session, adds the key and token to the login Keychain as the item's owner, then deletes the handoff file. It connects only once they are in the Keychain. If the Keychain refuses them, `yoked` keeps the file, writes the reason to `~/.yoke/yoked/handoff.err`, and retries at each start. Pairing reads that file over SSH when no `welcome` comes within 30 s, and the row names the reason ("Log in on imac to finish pairing"). The launchd agent runs in `gui/<uid>`, so the person must be logged in on that Mac, as Resume needs today.
- **Version.** When `welcome` names an older `yoked` than the app's, or a different protocol major, the app runs the install step again (§4).
- **Pair by code: deferred.** A Mac with no SSH would pair with a six-digit code shown on both screens, as Link a device does. Every remote Mac today already has SSH, so this waits until someone needs it, and with it any update over the link.
- **Unpair.** Revokes the token at the relay (that alone cuts `yoked` off; on the 4003 close `yoked` deletes its own Keychain items, which it owns, and exits), deletes the key on the host Mac, and over SSH, if it answers, unloads the launchd agent and removes `~/.yoke/yoked/` (keeping `log/` for a day). Logged. Re-pairing makes a new room.
- **Trust.** Only the room's creator can make a token or join as host. Every frame is sealed with a key the relay never holds. `yoked` accepts requests only from the `host` side; the relay stamps the side, and the seal names it (`Sender`), so a relay can't turn a `machine` frame into a request.

## 9. Stop

- The app's Stop sends `stop` (with an id) to every connected `yoked` along with today's suspend path; `yoked` writes `stopped.json`, suspends its kitchens and refuses every request but `unstop`, `peek` and `status` until the owner resumes. Alex's "remember Stop on every Mac".
- A Mac whose link is down at Stop gets the `stop` over `yoked call` if SSH reaches it, or from the app's queue the moment either path does, before any queued send (the queue is ordered and `stop` jumps ahead); and SSH suspend is still tried at once while SSH remains, as today.
- `yoked` never resumes by itself; only `unstop` from the owner's app does, mirroring `control.rs`'s "only the Mac resumes".
- `yoked` obeys Stop for itself too: while stopped it holds no keep-awake assertion and runs no reads except those Stop allows.

## 10. Migrating off SSH, with a fallback

- **Per Mac, opt in, then default.** Chunks land with SSH unchanged. A paired Mac uses `MachineLink` for everything `yoked` supports and SSH for the rest. New Macs are offered pairing in Settings → Macs; existing ones show "Keep agents connected" on their row.
- **Routing in one place.** The bridge already has a transport seam (`agent_transport.rs:87`, `Transport` with `Ssh` its only real implementation). A second implementation, `Machine`, takes sends for paired Macs; reads (`run` / `kitchen_call` sites) go through one `Remote` choice in `KitchenBridge`. For a paired Mac both try the link first, then `yoked call` over SSH (§7). Sends and other requests with an effect go nowhere else: if neither reaches `yoked`, they stay queued. Reads fall back to today's scripts only when `yoked call` exits 3 (`yoked` isn't running), which launchd's `KeepAlive` makes rare. No `yoked` is then claiming files at the same time, and the app's dedupe by file name (§7) covers a reply or outbox file seen both ways.
- **Order of moving call sites:** sends and cancels; replies and outbox (this removes the 4 s and 15 s polls for that Mac); status lights and activity; board and `bd`; presence; Stop and Resume. Deploy, starter CI, instructions, autoscale, worker setup, attachments and screenshots stay on SSH; they are rare, person-started and tolerate a retry.
- **Removal.** When every Mac a person's projects use is paired and a release has gone a week with no fallback read, a final chunk removes today's SSH scripts for the moved call sites. SSH stays for pairing, updates, the `yoked call` fallback, attachments, worker setup and the person's own terminal attach.

## 11. What leaves the Mac

AGENTS.md's list gains a **Remote Macs** entry (chunk .1 writes it, after question 2's yes): what crosses the relay between the owner's app and a paired Mac's `yoked` (sealed requests, answers, events and status, passed through and never stored), what the relay keeps (the machine room, the token's hash, the creator's Clerk id), the keep-awake assertion if approved, and that Unpair revokes the token. The Worker setup and Hard boundaries paragraphs gain one sentence each: Yoke now runs one process of its own on a paired Mac.

## 12. Testing

- **A test relay and two ends in one test.** Relay vitest covers the room kind, tokens and pass-through. Rust tests run `yoked`'s core against a stand-in kitchen (the `yoke-roundtrip --isolated` stand-ins) and the app's `MachineLink` against an in-process relay stand-in, so a test can cut the link at any point: before `accepted`, between `accepted` and `answer`, mid-replay.
- **The proof the founder can watch:** a recorded run on two real Macs where Wi-Fi on the remote Mac is turned off for 2 minutes while a message is sent and an agent replies, then back on: the message is "Queued", goes once, the reply appears, and no "Not confirmed" shows. A second run blocks the relay on the host Mac while SSH still reaches the remote one: the message goes at once over `yoked call`, once. Run both before the sends chunk is marked done. Neither run shows that `bd` got faster (§1.3 item 5).

## Chunks

### Global constraints

- **Operating point:** early access. A handful of people, each with 1 to 3 remote Macs and up to about 20 agents per Mac. No load beyond that is designed for; nothing here should get worse with it either.
- **The relay stays ciphertext-only** for machine rooms: it never sees the machine room key, never stores a machine-room frame, and keeps only the room, the creator's Clerk id and token hashes.
- **No arbitrary shell over the link.** `yoked` runs only the typed operations of §6.3. A new operation is its own reviewed change.
- **Ids are made once and never reused.** Every request with an effect carries an id made by the app before the first send and kept until its answer, on the link and over `yoked call` alike; `yoked` acts on each id at most once (`done.jsonl`, `running` fsync'd before it starts). "Not confirmed" is shown only for `unknown` (§7).
- **One `yoked`, two paths.** For a paired Mac every request goes to `yoked`, over the relay or over SSH (`yoked call`). Today's scripts run for it only as reads, and only while `yoked` isn't running (§10).
- **Frames are at most 512 KiB sealed**; larger answers go in parts (§6.3). `bd` runs only in the paired projects' folders.
- **Agents change nothing.** Files under `~/.yoke/` keep their names and moves; the kitchen CLI calls are the ones the bridge makes today.
- **Stop is honoured by both sides** (§9), and every new loop starts with `stop::spawn` (or `// one-shot:`), with the source-scanning tests (`every_`) passing.
- **Today's SSH scripts keep working until chunk .9.** Every chunk lands with the SSH path unchanged for any Mac that isn't paired, and with the fallback of question 5 for one that is.
- **No real names, hosts, keys or tokens in fixtures, logs or evidence.**
- **Evidence before merge:** relay changes against `wrangler dev`; Rust ends against stand-ins; the two-Mac run (§12) for .5 and .6. Each chunk is one PR off `origin/main` with AGENTS.md's Definition of done.
- **New Tauri commands** are listed in `stop.rs` and `lib.rs` (`HOST_ONLY`), with handlers in `dev/mockAgents.ts`.

### Chunk .1: Machine rooms on the relay

Implements: §5, §6.1, §11's AGENTS.md entry. Needs questions 1 to 3.
Interfaces: produces the `machine` room kind on `POST /api/rooms`; `device: "machine"` on `auth`; `POST` and `DELETE /api/rooms/<room>/machine-token` (creator only; stores SHA-256 only); pass-through of every frame in a machine room to the other side with `absent` when it isn't connected, storing none; 4001 for anyone but the creator's app and a valid token, 4003 on revoke. Consumed by .2, .3, .4.
Done when: relay vitest shows a creator's app and a token-holding machine joining; a project member, a guest, the creator's phone and a revoked or wrong token refused; a frame from either side reaching the other and never appearing in the backlog or after a restart of the Durable Object; `absent` when the other side is gone; Unpair closing a connected machine socket within 2 s. About 350 net LOC including tests.

### Chunk .2: `yoked` core

Implements: §4 (without the install, which is .3), §6.2, §6.3 metadata, events and frame parts, §7's log, replay and `running`-before-start rule, `yoked call`, §9's Stop on the server side.
Interfaces: produces `src-tauri/src/bin/yoked.rs` and `src-tauri/src/yoked/` (`Log` with `append`, `since(seq)`, rotation; `Done`; `Watch` over FSEvents with the 60 s scan; the relay client reusing `relay.rs`'s connect, backoff and `seal.rs`; the local socket and the `yoked call` subcommand, exit 3 when no `yoked` runs); `hello`, `welcome` (with version, protocol major and request kinds), `beat`, `status`, `reply`, `outbox`, `ack`; `stop` and `unstop` with `stopped.json`; the handoff-file move into the Keychain at first start. Consumed by .3 to .7.
Done when: Rust tests against a stand-in relay and a stand-in kitchen show a reply file appearing as a `reply` event within 1 s, moved to `shown/` only after `ack`; an outbox file claimed once and moved to `sent/` after `ack`; a restart of `yoked` losing no event and replaying from the app's cursor; a cursor older than the log answered with "full read needed"; the same frame through `yoked call` and through the stand-in relay giving the same answer, and a request id seen on both run once; `yoked call` exiting 3 with no `yoked`; a 1.5 MB answer arriving in parts of at most 512 KiB; `beat` every 15 s and link-down after 45 s of silence; reconnect backoff 1 s doubling to 30 s; `stop` refusing everything but `unstop`, `peek` and `status` and surviving a restart; with a stand-in `security`, the handoff file moved and deleted, and kept with `handoff.err` when it refuses; cargo test, fmt and clippy pass. About 940 net LOC including tests.

### Chunk .3: Pair and unpair over SSH

Implements: §8 pair over SSH (with the handoff file) and unpair, the launchd agent, §4's install and its re-run on an older `welcome`. Needs question 4.
Interfaces: produces `src-tauri/src/machines.rs` (`pair(host)`, `update(mac)`, `unpair(mac)`, `machines.json` and `machines.jsonl` on the host Mac), the commands `machine_pair`, `machine_update`, `machine_unpair`, `machine_state` (`HOST_ONLY`; `machine_pair` and `machine_update` in `stop::REFUSED`), the Settings → Macs row control "Keep agents connected" and its states, `yoked` bundled in Yoke.app beside `yoke-session`. Consumes .1, .2.
Done when: `yoke-roundtrip --isolated` (extended with a stand-in `launchctl`) pairs a stand-in Mac: binary copied and hash checked, the handoff file written 0600 with nothing in argv, plist loaded, `welcome` received; a `handoff.err` shown as the row's reason when no `welcome` comes; each failed step undone in reverse with the row naming it; a `welcome` with an older version re-running the install and a new `welcome` following, and one with another protocol major refused with the row's Update control; unpair revoking the token first, then removing the agent and folder, logged with its undo; a mock-page screenshot of the Macs row unpaired, pairing, paired, needs update and failed; `npm run build`, `npm run test:affected`, fmt and clippy pass. About 670 net LOC including tests.

### Chunk .4: `MachineLink` in the app, status and lights

Implements: §7's link state, backoff and SSH path on the app side, status lights and activity from `status`, the fallback of question 5.
Interfaces: produces `src-tauri/src/machine_link.rs` (one link per paired Mac under `stop::spawn`; `hello` with the cursor; the per-Mac queue file; joining frame parts; events into the existing thread and status paths) and `Remote` in `KitchenBridge`, which sends through the link, then `yoked call` over SSH with `ControlPath=none`, and uses today's read scripts only on exit 3. `kitchen_status` and activity for a paired Mac stop polling over SSH. Consumes .1, .2, .3.
Done when: Rust tests show a paired Mac's lights following `status` with no SSH call; 45 s of link silence, or `absent`, moving reads to `yoked call` with no call through the shared SSH connection; the link back stopping the SSH calls; `yoked call` exit 3 moving reads to today's scripts; neither path answering for 60 s turning the light red; an app restart resuming from its stored cursor with no event shown twice; a mock-page screenshot of the light states; `yoke-roundtrip --isolated`, `npm run test:affected`, fmt and clippy pass. About 660 net LOC including tests.

### Chunk .5: Sends by id

Implements: §6.3 `ticket`, `cancel`, `peek`, `press`, the done list, §7's resend, local-failure rule and `unknown`, sends over `yoked call`, the `Machine` transport.
Interfaces: produces `Machine` implementing `agent_transport::Transport`, the app's per-Mac request queue with ids, `yoked`'s handlers running today's `queue_message` and `remote_recovery::prepare` locally, "Queued for imac" in the chat. Consumes .2, .4.
Done when: Rust tests cut the link before `accepted`, between `accepted` and `answer`, and after `answer`, and each time the stand-in kitchen receives the ticket exactly once and the chat ends "sent"; the same with the request resent over `yoked call` instead of the link; a `yoked` killed while `running` gives `unknown` and the existing "not confirmed" message; a stand-in `kitchen ticket` that hangs is ended only by Stop, giving `unknown`; one that refuses before queuing gives `failed` with its message, and one that fails after gives `unknown`; a permission prompt on the stand-in screen is cleared on the remote side before the ticket; Stop while a send is queued drops the send and sends `stop` first; the two-Mac runs of §12 (Wi-Fi off; relay blocked with SSH up) recorded; `yoke-roundtrip --isolated`, `npm run test:affected`, fmt and clippy pass. About 800 net LOC including tests.

### Chunk .6: Replies, outbox and sessions without polling

Implements: §6.3 events for replies, outbox and sessions; removes the 4 s and 15 s polls for paired Macs.
Interfaces: the app takes `reply`, `outbox` and `session` events into the paths `poll_replies` and `poll_outbox` feed today; `src/chat.ts` stops `chat_poll` and `chat_outbox` for a paired Mac whose link is up. Consumes .2, .4.
Done when: Rust tests show an agent's reply in the thread within 2 s of its file appearing, with no SSH call; an agent's outbox request routed once across a link drop, a `yoked` restart, an app crash between routing and saving the cursor, and the same file read by today's scripts after `yoked call` exits 3; a session inbox change reaching the app; a test of `chat.ts`'s loop showing no poll for a linked Mac and polls resuming after the fallback starts; `npm run build`, `npm run test:affected`, fmt and clippy pass. About 500 net LOC including tests.

### Chunk .7: Board, presence, Stop and Resume over the link

Implements: §6.3 `bd`, `presence`, `suspend`, `resume`; §9's app side.
Interfaces: `bd` reads and writes from the allowlist, scoped to the paired projects' folders, with the Board's 4 s read going over the link; Here/Away by `presence`; Stop and Resume through the link or `yoked call`, with today's SSH suspend still tried while it remains. Attachments stay on SSH. Consumes .4, .5.
Done when: Rust tests show the board updating from a `bd` read over the link with no SSH call, and a board over 512 KiB arriving in parts; a `bd` verb not on the allowlist, and a folder not in `machine.json`, refused; `presence.json` written by `yoked`; Stop reaching a linked Mac with no SSH, a Mac with the link down but SSH up getting `stop` over `yoked call`, and a Mac offline at Stop getting `stop` first when either path is back; Resume only by `unstop`; `npm run test:affected`, fmt and clippy pass. About 350 net LOC including tests.

### Chunk .8: Pair by code (deferred)

Not built in this epic. Every remote Mac today already has SSH. If a Mac without it needs pairing, this becomes its own design: a six-digit code from both sides' keys as Link a device does, and with it updates over the link, since such a Mac has no SSH to update through. 0 LOC here.

### Chunk .9: Keep-awake, and removing today's SSH scripts

Implements: question 6's assertion if approved, §10's removal.
Interfaces: the keep-awake assertion with its Settings switch and Stop handling; removal of today's SSH scripts for call sites moved in .4 to .7, keeping pairing, updates, `yoked call`, attachments, worker setup and terminal attach. Lands only after a week of releases with no fallback to today's scripts.
Done when: Rust tests show the assertion held only on power while an agent is busy and released on Stop; the removed SSH scripts gone with every test still passing; AGENTS.md's Commands and What leaves the Mac updated; `npm run test:affected`, fmt and clippy pass. About 200 net LOC including tests.

Order: .1 and .2 start at once, each against a stand-in of the other; .3 after both; .4 after .3; .5 and .6 after .4, in either order; .7 after .5; .9 last. .8 is deferred. **Total: about 4,470 net LOC** (.1 350, .2 940, .3 670, .4 660, .5 800, .6 500, .7 350, .9 200).
