# Remote agents over a client and server, not SSH: design

Date: 2026-12-18 · Epic: yoke-mfus9 · Status: design for review. No code until it is reviewed. Risk high: it changes how the app reaches every agent on another Mac, adds a long-running Yoke process on that Mac, and sends a new kind of data through the relay.

Goal, in DROdio's words (msg-01MA51SR0ZBW6M1WMGE6HFW5KP): agents on another Mac keep "jamming 100% of the time". Change the infrastructure to Alex's client/server model, "keep the public endpoint model; we're not making tailscale private".

Sources: that message; the technical proposal in Chief capture 6cf4cbbc (16:41 to 17:01, read in full, though the fetched copy of 16:37 to 16:52 was a summary, not the transcript); the code on main as of 2026-12-18; and this Mac's `~/Library/Logs/is.yoke.app/yoke.log` (12 to 18 December).

## Open questions for DROdio

Each has a recommendation. Nothing below is built until these are answered; chunks that depend on an answer say so.

1. **What does "the public endpoint" carry?** Two readings. (a) Both Macs reach each other through Yoke's relay at `yoke.is`, which is already public, and neither Mac opens a port. (b) The remote Mac's server listens on its own public address (a forwarded port or a public IP), and the app connects to it directly. **Recommendation: (a).** No Mac exposes a port to the internet, it works behind home routers and on networks that change, it needs no Tailscale at all, and it reuses the relay connection, sealing and reconnect code the phone's control room already runs (§5). (b) would put a remote-control service for agents on the open internet of each person's Mac, with its own TLS certificate, and would still break behind NAT.
2. **May the relay carry this traffic?** It is a new kind of data through an existing hosted piece, which AGENTS.md says needs a person's yes: the app's requests to the remote Mac's agents (ticket text, key presses, board reads) and their answers (replies, agent status, board rows). Everything is sealed with a key the relay never sees (§6). **Recommendation: yes, pass-through only.** The relay forwards these frames between the two Macs and stores none of them, as it already does for `presence` frames; durability comes from a log on each Mac (§7), not from the relay.
3. **How does the remote Mac's server sign in to the relay?** It runs with no browser and no person at it. **Recommendation: a machine token.** When you pair the Mac, your app (signed in as you) asks the relay for a token that opens only that Mac's machine room; the relay keeps only its hash, and Settings → Macs has Unpair, which revokes it. The alternative, copying your own Clerk sign-in to the other Mac, gives that Mac your whole account; not recommended.
4. **How is a Mac paired?** **Recommendation: over the SSH connection you already have, once.** Every remote Mac Yoke talks to today is already reached over SSH, so pairing copies the server, its key and its token there and starts it: one press in Settings → Macs, no codes. A Mac with no SSH (a friend's, a new one) pairs later with a six-digit code shown on both screens (chunk .8), the same check Link a device uses; that chunk can wait until someone needs it.
5. **What happens while the server is unreachable?** **Recommendation: reads fall back to SSH; sends never do.** If a paired Mac's server hasn't answered for 60 s, status, board and reply reads use SSH as today, so the lights stay true. A send stays queued in the app with its id and goes when the server is back, so nothing is ever delivered twice; the chat says "Queued for imac: it goes when the Mac is back", not "Unconfirmed". SSH stays only as a fallback until every Mac you use runs the server, then it is removed in one release (chunk .9).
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
5. **Every call pays for a login shell, and slow calls pile up.** Each call starts `$SHELL -l`; on a loaded Mac that plus `bd` is slow (`beads.rs:1326` raises the read timeout to 120 s for that reason, and this Mac's log has 295 local `bd` reads timing out under load, which shows how slow `bd` gets even without SSH). Each waiting call holds an app thread; one SSH master carries every loop's sessions, and sshd's default `MaxSessions` is 10, so bursts can be refused and show as "can't reach" (an inference: no such line is in this log).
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
| Requests with ids, resent after a drop, done once | **Kept**, with the done list on disk (§7) | It turns "Unconfirmed" into "Queued" for every drop except a crash mid-ticket, which Alex also calls unknown. |
| Metadata on its own channel from work | **Kept** as separate frame kinds on one connection, with heartbeats and versions (§6) | One connection per Mac is enough at this size; the split that matters is that status never waits behind a send. |
| Stream over SSH or a local socket; metadata maybe over HTTP | **Changed:** one outbound WebSocket from each Mac to the relay | DROdio keeps the public endpoint and no private Tailscale. The relay is already public, both Macs already reach it, it needs no open port, and its client already reconnects and seals (§5). An SSH stream keeps item 1 and 2 of §1.3. |
| Tailscale so endpoints need no auth | **Not taken** (DROdio's call) | Instead: a sealed room only the owner's devices can join, and a revocable machine token (§6, §8). |
| Each service its own process | **Changed:** one `yoked` process, restarted by launchd, with its state on disk | At a handful of Macs, one process is simpler to install, update and reason about. It gets the property Alex wanted (restart without losing work) from the on-disk log, not from process boundaries. Split later if one part needs it. |
| Build step 1, a read-only stream over SSH | **Skipped** | It would be built and then replaced. The fallback during migration is today's SSH path, which already exists. |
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
        └──────────────── ssh (fallback reads, pairing, until removed) ───────────────┘
```

Both ends dial out. Neither Mac listens on a port. The relay forwards and stores nothing of this traffic.

## 4. The server: `yoked` on the remote Mac

- **What it is.** A Rust binary built from this repo (`src-tauri/src/bin/yoked.rs`, with its logic in `src-tauri/src/yoked/`), shipped inside Yoke.app beside `yoke-session` and signed with the same Developer ID. Pairing copies it to `~/.yoke/yoked/bin/yoked` on the remote Mac and checks its SHA-256 there.
- **How it runs.** A per-user launchd agent, `~/Library/LaunchAgents/is.yoke.yoked.plist`, in the `gui/<uid>` domain (the same domain Resume uses today, so kitchens it starts run in the desktop session), with `KeepAlive` and `RunAtLoad`. It restarts within seconds of a crash and starts at login.
- **What it holds, all under `~/.yoke/yoked/`, plain files the person can read:**
  - `machine.json`: the machine room's id and relay address, and the paired owner's Clerk id. The room key and machine token are in the remote Mac's login Keychain (`is.yoke.yoked`), never in a file.
  - `log/`: an append-only event log, one JSON line per event with a sequence number that only rises (`seq`), rotated by day, kept 7 days. Events are replies seen, outbox requests claimed, agent status changes, board changes and answers to requests.
  - `done.jsonl`: each request id it has accepted, with its state (`queued`, `running`, `done` with the answer, or `unknown`) and when; the latest 2,000 or 7 days.
  - `stopped.json`: whether everything is stopped, as the owner's Stop last said (§9).
- **What it does.**
  - Watches `~/.yoke/replies/`, `~/.yoke/outbox/` and `~/.yoke/sessions/` with FSEvents, with a full scan every 60 s as a backstop, and appends what it finds to the log. It takes over the claim and acknowledge moves the app's scripts do today, with the same files and folders, so agents change nothing.
  - Reads `kitchen status --full` every 10 s and `bd` on change of `.beads/`, and logs only what changed.
  - Carries out requests (§6.3) by running the same `kitchen` and `bd` commands the bridge runs today, locally, with PATH resolved once at start and again when a tool goes missing. No login shell per call.
  - Writes `presence.json` itself from what the app tells it, so Here/Away no longer depends on an SSH write every 30 s.
  - Holds the keep-awake assertion if question 6 says yes.
- **What it never does.** Run arbitrary shell. Requests are a fixed list of typed operations (§6.3); there is no "run this script" operation. Anything not yet on the list stays on SSH until a chunk adds it.
- **Updates.** `hello` carries `yoked`'s version. When it is older than the app's, the app sends the new binary over the link in parts; `yoked` checks it with `codesign --verify` against Yoke's team identifier and its SHA-256 from the app, swaps it in, and lets launchd restart it. A binary that fails the check is deleted and reported. Over SSH while SSH remains.

## 5. Transport: the relay's machine room

- **A new room kind, `machine`,** beside `project` and `control` (`relay/src/index.ts:56`, `relay/src/room.ts:57`). One per remote Mac, created by the owner's app. Like a control room it has no invites. Two kinds of socket may join: the owner's app (Clerk session whose `sub` is the room's creator, `device: "host"`) and the paired `yoked` (a machine token for this room, `device: "machine"`).
- **Pass-through.** Machine-room frames are forwarded to the other side and never stored, like `presence` today (`relay/src/room.ts:1277`). If the other side isn't connected, the relay answers `absent` at once, so the sender knows to keep the frame in its own queue. Durability is the two logs (§7), not the relay.
- **Why the relay and not SSH or a direct socket.** Both Macs already keep a WebSocket to the relay; it works behind any router, on hotel Wi-Fi and through a network change, and its client already reconnects with backoff (`relay.rs:885-930`) and seals frames (`seal.rs`). The phone's control room already proves the pattern: one room per Mac, only the owner's devices, typed commands done once by id (`control.rs`).
- **Cost.** One more socket per remote Mac on each side, and a few frames a second at most. Durable Object usage stays within what the control rooms use.

## 6. Auth, keys and the protocol

### 6.1 Who may connect

- The owner's app: a Clerk session for the room's creator, as for control rooms.
- `yoked`: a **machine token**. At pairing the owner's app asks `POST /api/rooms/<room>/machine-token` with the owner's Clerk session; the relay makes 32 random bytes, stores only their SHA-256 with the room, and returns the token once. The app hands it to `yoked` (over SSH at pairing, chunk .3; or by code, chunk .8). The relay accepts a machine socket only with a token whose hash it holds for that room, and Unpair (`DELETE …/machine-token`) drops it and closes the socket with 4003.
- Nobody else: a project's members, guests and phones are refused (4001).

### 6.2 Sealing

Frames are sealed with the machine room's own 32-byte key, made by the owner's app at pairing and never sent to the relay, using the room seal that already exists (`seal.rs`, `v2` bodies with sender and kind in the associated data). Unpair deletes the key on both Macs; pairing again makes a new room and key. The relay sees which side sent a frame, when, and its size, as for every room.

### 6.3 Frames

All carry a frame `id`. Metadata never waits behind work: the two sides handle them on separate queues.

Metadata, both ways:
- `hello` (app → yoked): app version, the cursor it has read up to, whether everything is stopped. `welcome` (yoked → app): `yoked` version, kitchen version, Mac name, uptime, the oldest `seq` still in the log.
- `beat` every 15 s each way. A side that hears nothing for 45 s treats the link as down (§7).
- `status` (yoked → app): agent states per kitchen, the same shape as `AgentState`, sent when something changes and every 60 s in full.

Events (yoked → app), each with its `seq`: `reply` (a reply file's name and text), `outbox` (an agent's request), `session` (a connected session's inbox change), `board` (a project's bead list changed, with the new list), `answer` (the result of a request, by request id). The app sends `ack {through: seq}` after it has stored each event (written the thread, moved the board); `yoked` then does the move it does today (`replies/shown/`, `outbox/sent/`).

Requests (app → yoked), each with a request `id` the app makes once and keeps until it has the answer:
- `ticket {kitchen, agent, body, notice?}`: today's `queue_message`, including the remote-recovery peek and Escape (`remote_recovery.rs`) run on the remote Mac.
- `cancel`, `peek {full?}`, `press {key, expect}`, `suspend`, `resume`.
- `bd {project, verb, args}` from an allowlist of the verbs the app uses today.
- `put {name, part, of, bytes}` for attachments and screenshots, up to the existing 25 MB cap.
- `presence {mode}`, `stop`, `unstop`.

`yoked` answers every request with `accepted` at once and `answer` when done. A request id it has seen before gets the stored state instead of a second run: `accepted` while queued or running, the stored `answer` when done. That is Alex's "Already queued".

## 7. Reconnect and resume

- **The app keeps a queue per Mac** in `~/Library/Application Support/is.yoke.app/machines/<mac>.json`: each request not yet answered, with its id. On every (re)connect it sends `hello` with its cursor, then every queued request again with its same id. Nothing is ever given a new id on resend.
- **`yoked` replays the log** from the app's cursor after `hello`, then streams live. If the cursor is older than the oldest `seq` it still holds (more than 7 days offline), it says so and the app does one full read (status, board, open replies) before streaming.
- **A drop during a send.** The app's request stays queued. On reconnect the same id is sent; `yoked` answers from `done.jsonl`. The ticket is queued once whether the drop came before, during or after `kitchen ticket`.
- **`yoked` restarting during a send.** A request in state `running` when `yoked` starts is marked `unknown`, the one case where the app still shows "Not confirmed: check with the agent" (Alex's footnote). It is the only path to that message.
- **The app restarting.** Its queue and cursor are on disk; it resumes where it was.
- **What the person sees.** A Mac's light follows the link and `status`: green or the agents' own states while connected; amber "Reconnecting to imac" for the first 60 s of a drop; then the SSH fallback reads (question 5) or, without SSH, red "imac hasn't answered since 14:02". A queued send shows "Queued for imac" in the chat, not an error.
- **Backoff.** Both sides reconnect at 1 s doubling to 30 s, and at once on a network change: both watch for one with macOS's `NWPathMonitor` (new; nothing in the app watches for it today).

## 8. Pairing and unpairing

- **Pair (over SSH, chunk .3).** Settings → Macs, on a Mac Yoke already reaches: **Keep agents connected**. The app creates the machine room and key, gets a machine token, and over the existing SSH connection: copies `yoked` and checks its hash, writes `machine.json`, stores the key and token in the remote login Keychain through `security add-generic-password` (with the values on stdin, never argv), installs and loads the launchd agent, and waits for `welcome`. Each step that fails is undone in reverse; the row then says what failed. Logged in `machines.jsonl` on the host Mac with Unpair as its undo.
- **Pair by code (chunk .8).** For a Mac with no SSH: the person installs Yoke there and chooses "Run agents for my other Mac". Both screens show a six-digit code from both sides' keys, as Link a device does; the host Mac's person confirms, and the host app sends the room key and token sealed to that Mac's one-time key.
- **Unpair.** Revokes the token at the relay (that alone cuts `yoked` off), deletes the key on the host Mac, and over SSH, if it answers, unloads the launchd agent and removes `~/.yoke/yoked/` (keeping `log/` for a day). Logged. Re-pairing makes a new room.
- **Trust.** Only the room's creator can make a token or join as host. Every frame is sealed with a key the relay never holds. `yoked` accepts requests only from the `host` side; the relay stamps the side, and the seal names it (`Sender`), so a relay can't turn a `machine` frame into a request.

## 9. Stop

- The app's Stop sends `stop` (with an id) to every connected `yoked` along with today's suspend path; `yoked` writes `stopped.json`, suspends its kitchens and refuses every request but `unstop`, `peek` and `status` until the owner resumes. Alex's "remember Stop on every Mac".
- A Mac whose link is down at Stop gets the `stop` from the app's queue the moment it reconnects, before any queued send (the queue is ordered and `stop` jumps ahead); and SSH suspend is still tried at once while SSH remains, as today.
- `yoked` never resumes by itself; only `unstop` from the owner's app does, mirroring `control.rs`'s "only the Mac resumes".
- `yoked` obeys Stop for itself too: while stopped it holds no keep-awake assertion and runs no reads except those Stop allows.

## 10. Migrating off SSH, with a fallback

- **Per Mac, opt in, then default.** Chunks land with SSH unchanged. A paired Mac uses `MachineLink` for everything `yoked` supports and SSH for the rest. New Macs are offered pairing in Settings → Macs; existing ones show "Keep agents connected" on their row.
- **Routing in one place.** The bridge already has a transport seam (`agent_transport.rs:87`, `Transport` with `Ssh` its only real implementation). A second implementation, `Machine`, takes sends for paired Macs; reads (`run` / `kitchen_call` sites) go through one `Remote` choice in `KitchenBridge` that asks the link first and falls back to SSH only for reads and only after 60 s without the link (question 5).
- **Order of moving call sites:** sends and cancels; replies and outbox (this removes the 4 s and 15 s polls for that Mac); status lights and activity; board and `bd`; presence; attachments; Stop and Resume. Deploy, starter CI, instructions, autoscale and worker setup stay on SSH; they are rare, person-started and tolerate a retry.
- **Removal.** When every Mac a person's projects use is paired and a release has gone a week with no fallback read, a final chunk removes the SSH paths for the moved call sites. SSH stays for pairing, worker setup and the person's own terminal attach.

## 11. What leaves the Mac

AGENTS.md's list gains a **Remote Macs** entry (chunk .1 writes it, after question 2's yes): what crosses the relay between the owner's app and a paired Mac's `yoked` (sealed requests, answers, events and status, passed through and never stored), what the relay keeps (the machine room, the token's hash, the creator's Clerk id), the keep-awake assertion if approved, and that Unpair revokes the token. The Worker setup and Hard boundaries paragraphs gain one sentence each: Yoke now runs one process of its own on a paired Mac.

## 12. Testing

- **A test relay and two ends in one test.** Relay vitest covers the room kind, tokens and pass-through. Rust tests run `yoked`'s core against a stand-in kitchen (the `yoke-roundtrip --isolated` stand-ins) and the app's `MachineLink` against an in-process relay stand-in, so a test can cut the link at any point: before `accepted`, between `accepted` and `answer`, mid-replay.
- **The proof DROdio can watch:** a recorded run on two real Macs where Wi-Fi on the remote Mac is turned off for 2 minutes while a message is sent and an agent replies, then back on: the message is "Queued", goes once, the reply appears, and no "Not confirmed" shows. Run before the sends chunk is marked done.

## Chunks

### Global constraints

- **Operating point:** early access. A handful of people, each with 1 to 3 remote Macs and up to about 20 agents per Mac. No load beyond that is designed for; nothing here should get worse with it either.
- **The relay stays ciphertext-only** for machine rooms: it never sees the machine room key, never stores a machine-room frame, and keeps only the room, the creator's Clerk id and token hashes.
- **No arbitrary shell over the link.** `yoked` runs only the typed operations of §6.3. A new operation is its own reviewed change.
- **Ids are made once and never reused.** Every request carries an id made by the app before the first send and kept until its answer; `yoked` acts on each id at most once (`done.jsonl`). "Not confirmed" is shown only for `unknown` (§7).
- **Agents change nothing.** Files under `~/.yoke/` keep their names and moves; the kitchen CLI calls are the ones the bridge makes today.
- **Stop is honoured by both sides** (§9), and every new loop starts with `stop::spawn` (or `// one-shot:`), with the source-scanning tests (`every_`) passing.
- **SSH keeps working until chunk .9.** Every chunk lands with the SSH path unchanged for any Mac that isn't paired, and with the fallback of question 5 for one that is.
- **No real names, hosts, keys or tokens in fixtures, logs or evidence.**
- **Evidence before merge:** relay changes against `wrangler dev`; Rust ends against stand-ins; the two-Mac run (§12) for .5 and .6. Each chunk is one PR off `origin/main` with AGENTS.md's Definition of done.
- **New Tauri commands** are listed in `stop.rs` and `lib.rs` (`HOST_ONLY`), with handlers in `dev/mockAgents.ts`.

### Chunk .1: Machine rooms on the relay

Implements: §5, §6.1, §11's AGENTS.md entry. Needs questions 1 to 3.
Interfaces: produces the `machine` room kind on `POST /api/rooms`; `device: "machine"` on `auth`; `POST` and `DELETE /api/rooms/<room>/machine-token` (creator only; stores SHA-256 only); pass-through of every frame in a machine room to the other side with `absent` when it isn't connected, storing none; 4001 for anyone but the creator's app and a valid token, 4003 on revoke. Consumed by .2, .3, .4.
Done when: relay vitest shows a creator's app and a token-holding machine joining; a project member, a guest, the creator's phone and a revoked or wrong token refused; a frame from either side reaching the other and never appearing in the backlog or after a restart of the Durable Object; `absent` when the other side is gone; Unpair closing a connected machine socket within 2 s. About 350 net LOC including tests.

### Chunk .2: `yoked` core

Implements: §4 (without updates), §6.2, §6.3 metadata and events, §7's log and replay, §9's Stop on the server side.
Interfaces: produces `src-tauri/src/bin/yoked.rs` and `src-tauri/src/yoked/` (`Log` with `append`, `since(seq)`, rotation; `Done`; `Watch` over FSEvents with the 60 s scan; the relay client reusing `relay.rs`'s connect, backoff and `seal.rs`); `hello`, `welcome`, `beat`, `status`, `reply`, `outbox`, `ack`; `stop` and `unstop` with `stopped.json`. Consumed by .4 to .7.
Done when: Rust tests against a stand-in relay and a stand-in kitchen show a reply file appearing as a `reply` event within 1 s, moved to `shown/` only after `ack`; an outbox file claimed once and moved to `sent/` after `ack`; a restart of `yoked` losing no event and replaying from the app's cursor; a cursor older than the log answered with "full read needed"; `beat` every 15 s and link-down after 45 s of silence; reconnect backoff 1 s doubling to 30 s; `stop` refusing everything but `unstop`, `peek` and `status` and surviving a restart; cargo test, fmt and clippy pass. About 900 net LOC including tests.

### Chunk .3: Pair and unpair over SSH

Implements: §8 pair over SSH and unpair, the launchd agent, §4's install. Needs question 4.
Interfaces: produces `src-tauri/src/machines.rs` (`pair(host)`, `unpair(mac)`, `machines.json` and `machines.jsonl` on the host Mac), the commands `machine_pair`, `machine_unpair`, `machine_state` (`HOST_ONLY`; `machine_pair` in `stop::REFUSED`), the Settings → Macs row control "Keep agents connected" and its states, `yoked` bundled in Yoke.app beside `yoke-session`. Consumes .1, .2.
Done when: `yoke-roundtrip --isolated` (extended with a stand-in `security` and `launchctl`) pairs a stand-in Mac: binary copied and hash checked, key and token stored with nothing in argv, plist loaded, `welcome` received; each failed step undone in reverse with the row naming it; unpair revoking the token first, then removing the agent and folder, logged with its undo; a mock-page screenshot of the Macs row unpaired, pairing, paired and failed; `npm run build`, `npm run test:affected`, fmt and clippy pass. About 600 net LOC including tests.

### Chunk .4: `MachineLink` in the app, status and lights

Implements: §7's link state, backoff and network-change watch on the app side, status lights and activity from `status`, the read fallback of question 5.
Interfaces: produces `src-tauri/src/machine_link.rs` (one link per paired Mac under `stop::spawn`; `hello` with the cursor; the per-Mac queue file; events into the existing thread and status paths) and `Remote` in `KitchenBridge`, which reads through the link and falls back to SSH after 60 s without it. `kitchen_status` and activity for a paired Mac stop polling over SSH. Consumes .1, .2.
Done when: Rust tests show a paired Mac's lights following `status` with no SSH call; a 30 s drop showing "Reconnecting to imac" and no SSH call; a 90 s drop falling back to SSH reads; the link back stopping the SSH reads; an app restart resuming from its stored cursor with no event shown twice; a mock-page screenshot of the three light states; `npm run test:affected`, fmt and clippy pass. About 700 net LOC including tests.

### Chunk .5: Sends by id

Implements: §6.3 `ticket`, `cancel`, `peek`, `press`, the done list, §7's resend and `unknown`, the `Machine` transport.
Interfaces: produces `Machine` implementing `agent_transport::Transport`, the app's per-Mac request queue with ids, `yoked`'s handlers running today's `queue_message` and `remote_recovery::prepare` locally, "Queued for imac" in the chat. Consumes .2, .4.
Done when: Rust tests cut the link before `accepted`, between `accepted` and `answer`, and after `answer`, and each time the stand-in kitchen receives the ticket exactly once and the chat ends "sent"; a `yoked` killed while `running` gives `unknown` and the existing "not confirmed" message; a permission prompt on the stand-in screen is cleared on the remote side before the ticket; Stop while a send is queued drops the send and sends `stop` first; the two-Mac Wi-Fi-off run of §12 recorded; `yoke-roundtrip --isolated`, `npm run test:affected`, fmt and clippy pass. About 800 net LOC including tests.

### Chunk .6: Replies, outbox and sessions without polling

Implements: §6.3 events for replies, outbox and sessions; removes the 4 s and 15 s polls for paired Macs.
Interfaces: the app takes `reply`, `outbox` and `session` events into the paths `poll_replies` and `poll_outbox` feed today; `src/chat.ts` stops `chat_poll` and `chat_outbox` for a paired Mac whose link is up. Consumes .2, .4.
Done when: Rust tests show an agent's reply in the thread within 2 s of its file appearing, with no SSH call; an agent's outbox request routed once across a link drop and a `yoked` restart; a session inbox change reaching the app; a test of `chat.ts`'s loop showing no poll for a linked Mac and polls resuming after the fallback starts; `npm run build`, `npm run test:affected`, fmt and clippy pass. About 500 net LOC including tests.

### Chunk .7: Board, presence, attachments, Stop and Resume over the link

Implements: §6.3 `bd`, `put`, `presence`, `suspend`, `resume`; §9's app side.
Interfaces: `bd` reads and writes from the allowlist, `board` events replacing the 4 s board poll, attachments and screenshots by `put`, Here/Away by `presence`, Stop and Resume through the link with SSH still tried while it remains. Consumes .4, .5.
Done when: Rust tests show the board updating from a `board` event; a `bd` verb not on the allowlist refused; a 3 MB attachment arriving whole after a drop mid-transfer; `presence.json` written by `yoked`; Stop reaching a linked Mac with no SSH, and a Mac offline at Stop getting `stop` first on reconnect; Resume only by `unstop`; `npm run test:affected`, fmt and clippy pass. About 650 net LOC including tests.

### Chunk .8: Pair by code (optional, question 4)

Implements: §8 pair by code, for a Mac with no SSH.
Interfaces: "Run agents for my other Mac" on the remote Mac's Yoke; a pairing mailbox on the relay like Link a device's; the six-digit code from both sides' keys; the key and token sealed to the remote Mac's one-time key. Consumes .1, .2, .3.
Done when: relay vitest and Rust tests show pairing complete only after the host confirms a matching code, and a relay that swaps keys producing different codes; screenshots of both screens; checks as above. About 450 net LOC including tests.

### Chunk .9: Updates over the link, keep-awake, and removing SSH paths

Implements: §4 updates, question 6's assertion if approved, §10's removal.
Interfaces: binary transfer and `codesign` check on `yoked`; the keep-awake assertion with its Settings switch and Stop handling; removal of the SSH code for call sites moved in .4 to .7, keeping pairing, worker setup and terminal attach. Lands only after a week of releases with no fallback read.
Done when: Rust tests show an older `yoked` updated and restarted, and a binary with the wrong signature refused and deleted; the assertion held only on power while an agent is busy and released on Stop; the removed SSH paths gone with every test still passing; AGENTS.md's Commands and What leaves the Mac updated; `npm run test:affected`, fmt and clippy pass. About 400 net LOC including tests.

Order: .1 and .2 start at once; .3 after both; .4 after .3; .5 and .6 after .4, in either order; .7 after .5; .8 any time after .3, only if wanted; .9 last. **Total: about 5,350 net LOC, or 4,900 without .8.**
