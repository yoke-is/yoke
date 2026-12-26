# One key stops everything

## Problem
AGENTS.md promises: "One key stops everything: every agent, schedule and connection.
Anything long-running must honor the global stop." Yoke has no such key. Each piece stops
only on its own flag: hosted rooms (`rooms.rs`), the connection to a joined room (`guest.rs`), the
phone control room (`control.rs`), voice, Grok calls, terminals. The agents themselves run
in swarms Yoke doesn't own the processes of.

## What swarm gives us (checked, swarm --help)
- `kitchen suspend --kitchen K`: stops the swarm and **saves** its agents' conversations,
  queued tickets and notes. `kitchen open --resume` brings them back. This is the only
  whole-swarm stop that can be undone.
- `kitchen close` deletes agents and conversations: never used here.
- `kitchen clock-out` marks a cook's work interrupted: per cook, not used here.
- Schedules belong to a swarm. There is no per-schedule pause command (`schedule resume`
  clears a pause swarm sets after failures). Whether a suspended swarm's schedules stay
  saved and silent is checked in Chunk 2 before anything relies on it.

## Decisions
- **D1 The key.** ⌃⌥⌘. (Control-Option-Command-period) works system-wide, through
  `tauri-plugin-global-shortcut`, so it works when Yoke is behind other windows. Inside the
  window ⌘. does the same. A Stop item in the app menu does it too. (The toolbar's Stop
  button this first named was removed on 2026-12-22; the keys and the menu items stay.) The key
  only ever stops: pressing it while stopped does nothing new (D4), so a
  double press or key repeat can't resume. No confirmation: stopping is the safe direction,
  and Resume undoes it. If macOS refuses the shortcut (another app holds it), Settings says
  so and the menu item and ⌘. in the window still work. Settings describes the key as stopping every
  agent, schedule and connection, and names the one exception: the person's own terminals.
- **D2 Stop means, per piece:**
  - Agents: `kitchen suspend` for every swarm behind this person's own projects in
    `projects.json`, on this Mac or on their own ssh hosts, including swarms Yoke didn't
    open. A room this Mac joins through an invite has no swarm here, so nothing of the host's is
    suspended. Never `close`, never `clock-out`.
  - Schedules: stay silent with their suspended supervisor and resume with it. The accepted
    verification is a stub-CLI/fake-clock regression through Yoke's suspend/resume path,
    backed by the pinned Kitchen scheduler source and tests in `docs/stop-schedules.md`.
    This source-backed verification replaces the earlier live-kitchen check; no live
    lifecycle operation is required. The provisional schedule disclaimer is retired.
    Failed or unreachable swarms still appear explicitly as not stopped.
  - Hosted rooms: each connection's stop flag. Rooms, keys and members are kept; invited people see
    "host away".
  - Joined-room connection: disconnected, not left. The outbox and room key are kept.
  - Phone control room: disconnected (yoke-vwd6). Its pairing is kept.
  - Voice: listening stops and a pending countdown send is dropped, not sent.
  - Grok: an in-flight call is cancelled and its partial reply discarded.
  - Terminals: left running. They are the person's own shells, and closing them would
    lose state Resume can't bring back. The bar says "Terminals keep running". This is the
    one accepted exception to AGENTS.md's "one key stops everything", and the spec PR asks
    for that wording to change with it.
  - Updater: a download in progress is cancelled. A ready update stays ready.
  - Reading keeps working: the window still shows projects, chat, board and agents.
- **D3 Order and speed.** In-process pieces stop first, at once (set flags, no waiting).
  Then every swarm is suspended in parallel, each with a 20 s timeout. The key returns
  immediately; results arrive as each swarm answers.
- **D4 Stopped is a state.** It is saved in `stopped.json` in the app's data folder: when,
  how (key, menu, phone), and per swarm `{before, result}`: `before` is `running` or
  `suspended`, written once at the first stop; `result` is `suspended`, `running` or
  `unreachable`.
  A relaunch stays stopped. An unreadable `stopped.json` counts as stopped (fail closed):
  it is kept as `stopped.json.unreadable`, and Resume lists the project swarms that are
  suspended now and reopens the ones the person ticks. Stopping while stopped is idempotent: it retries only the swarms
  not yet suspended and merges their results, never dropping or rewriting an entry, so a
  swarm this stop suspended is always resumed.
  While stopped, anything that starts work is refused with "Everything is stopped. Resume
  to …": sending to an agent, hiring, adding a project, creating or joining a room, pairing
  a phone, voice, Grok.
- **D5 Showing it.** A red bar across the window: "Everything is stopped" with the time and
  a Resume button, or "Not everything stopped" while any swarm is still running or
  unreachable. Each swarm shows a line: suspended, still running (with Retry), or
  couldn't be reached (with Retry). Agents in a suspended swarm read "Stopped", their own
  word, with the gray dot; agents in a swarm that is still running keep their live state.
- **D6 Resume.** Only from the Mac, with the bar's Resume button, enabled once every
  swarm has answered or hit its 20 s timeout (a timeout counts as an answer). It reopens
  only swarms with `before = running` and `result = suspended`; a swarm that failed to
  stop is left alone.
  `kitchen open --resume` runs for exactly the swarms this stop suspended, and the
  connections reconnect. Voice stays off until the person turns it on. A swarm that was
  already suspended before the stop stays suspended.
- **D7 Logged.** Stop and resume each write one line to the actions log (who or what
  pressed it, each swarm's result). Resume is the undo.
- **D8 From the phone.** The control room accepts a `stop` op from the paired phone (same
  once-only handling as other ops). It records the op and sends the `done` ack before it
  disconnects. It reconnects on Resume, so a phone retrying the same id then gets
  `already_handled`. Retrying an unacked stop is always safe, so the phone shows "Sent,
  waiting for the Mac" until an ack arrives. The phone can't resume.

## Out of scope
- Stopping processes Yoke didn't start, and the person's terminals.
- A per-project stop. The bar could grow one later; the key always means everything.

## Chunks

### Global constraints
- Stopping never deletes anything: no `kitchen close`, no room close, no unpairing.
- Every long-running loop starts through one helper, `stop::spawn`, which hands it the
  shared `Stop`. A test fails on `thread::spawn`, `thread::Builder`, `tokio::spawn` or
  `async_runtime::spawn` in `src-tauri/src` outside that helper, unless the line carries a
  `// one-shot: <reason>` comment, so a new loop can't skip it.
- Never run `kitchen suspend` against a real swarm in tests: a fake bridge records calls.

### Chunk 1: the stopped state and everything in-process
- **Implements:** D1, D2 (all but agents and schedules), D3, D4, D5, D7.
- **Interfaces:** `stop::Stop` (shared; `is_stopped()`, `subscribe()`); commands
  `stop_all`, `resume_all`, `stop_state`; `stopped.json`.
- **Done when:** tests show each loop (hosted rooms, joined rooms, control room, voice, Grok,
  updater) halting within one tick of `stop_all`, a second `stop_all` changing nothing,
  starting actions refused while stopped, the state surviving a reload of `stopped.json`
  and an unreadable one reading as stopped, and the bar on the dev mock in a headless
  Chrome screenshot.

### Chunk 2: swarms
- **Implements:** D2 (agents, schedules), D3's parallel suspend, D6.
- **Interfaces:** `bridge.suspend(kitchen)`, `bridge.resume(kitchen)` over local and ssh.
- **Done when:** with a fake bridge, stop suspends every project's swarm once, in parallel,
  records which ones; a second stop after one swarm failed retries only that one; resume
  opens exactly the swarms with `before = running, result = suspended`, never one that
  was suspended before the stop. The authorized stub-CLI/fake-clock check keeps several
  due deadlines silent while suspended, then fires a schedule after resume. Cite the
  pinned Kitchen scheduler implementation/tests as the source of this contract;
  do not open a live swarm.

### Chunk 3: the phone
- **Implements:** D8, and closes yoke-vwd6.
- **Interfaces:** control op `{"op":"stop"}`, ack `done`.
- **Done when:** a control test sends `stop`, the `done` ack goes out before the control room
  disconnects, the host enters the stopped state, and after resume the same id is acked
  `already_handled`.
