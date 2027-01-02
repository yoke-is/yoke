# Reviewing Yoke

Read this before the diff. It holds what is true of this repo and nothing that would be
true of any repo. Where a fact already lives elsewhere (`README.md`, `CONTRIBUTING.md`, the
CI workflow), this file points at it instead of repeating it: one copy of each fact, and a
citation everywhere else.

## Who it is for

Yoke is a Mac app where a team of people, some of them not technical, works with a swarm
of coding agents. It shows what is being built, what needs a person and what just
landed. A leaked implementation detail (a branch name, a raw error) on a user-facing
surface is a defect against that premise, not a style nit: judge copy by "would a
non-technical teammate know what to do next?". So is a break of `AGENTS.md`'s two terminal
rules ("Honesty in the UI"): no agent reads or types into the person's terminal or needs
them to open one, and a one-time setup or sign-in step sends them to Terminal only when
Yoke can't do it in-app.

## Light by design

- Yoke runs agents through its node (`src-tauri/src/yoked/`); agents not yet moved there run in
  the swarm runtime. Beads holds the work graph, and the lead agent does the thinking. Code outside
  the node that starts running, nudging or reviving agents itself, or that calls a model API, is in
  the wrong place. The exceptions are the worker-setup
  flow, the automatic unblocking review, which tickets the existing Concierge (`docs/automatic-unblocking.md`),
  Informed-agent notices, which ticket only the agents the host put on a task's Informed list, one line when it becomes blocked or done (`src-tauri/src/task_informed.rs`),
  refused-request notices, which ticket the agent whose request or thread post Yoke didn't send one line with the reason, once per request and at most 3 an hour, never while stopped (`refuse` in `src-tauri/src/chat/agent.rs`),
  permission prompts, which ticket a project's lead what another agent's prompt asks, so the lead answers it or passes it to the person, but may trust hooks (every one waiting in that Codex login, not only the project's) only at a YOLO the host picked (`src-tauri/src/prompt_route.rs`),
  Restart in the ⋯ menu of an agent the swarm holds for a turn it never saw end, which the host presses and which restarts that agent alone (`src-tauri/src/agent_restart.rs`),
  answers from another project, which ticket the agent that asked with the final answer, once (`send_answers` in `src-tauri/src/chat/agent.rs`),
  Unblock corrections, which ticket the author of a task's latest Unblock (else the Concierge) one line asking it to post the correction the task's review offered, once per review (`src-tauri/src/unblock_replacement.rs`),
  retirement notices, which tell a project's Concierge in one line which finished agent auto-retire just retired and what it left open (`src-tauri/src/retire_finished.rs`),
  retries of the host's unanswered messages, which ask the message's agent again after gaps that double, at most 13 times within a day, and send the words again only when their delivery failed or a pause cut them off (`src-tauri/src/chat/ask_again.rs`),
  the opt-in lead audit, which once an hour tickets one of each hosted project's agents to score the Concierge's answers to the host (`src-tauri/src/lead_audit.rs`),
  Concierge briefs, which ticket each project's Concierge its project id and how to answer in Yoke, once per swarm engine (`src-tauri/src/concierge_brief.rs`),
  safe recovery of saved swarms on Resume, after a confirmed Mac restart, when a supervisor answers with every saved agent exited and Yoke never saw them run, and once more each time Yoke opens for one that failed or was cut off (a try that times out is repeated at most ten times after growing waits, until Stop), through the serving swarm engine's advertised `resume-only` and `start-delivery`, or the selected build’s advertised `recover-change` after that build answers `binding_unknown` or when restoring a failed model/account change, through `open --resume` only for saved-swarm Resume/restart recovery where the serving engine lacks `resume-only` or `start-delivery` (that older path records the request and shows starting until the lead checks in), using the desktop launcher for mutating recovery on another Mac (not for the read-only support probe), respecting Stop and verifying a live, ready lead before reporting success (`src-tauri/src/agents_start.rs`, `src-tauri/src/kitchen_revive.rs`; DROdio's 2026-12-24 Plow DM, Owner fast-lane ticket 73f95a62),
  the Concierge's model, which the host picks in Settings: that restarts the project's running Concierge on it, using the recoverable request when the serving engine and supervisor support it and the legacy request otherwise; restoring its old model after a failed change still needs recovery support (`src-tauri/src/concierge_model.rs`),
  a message waiting for the lead, whose command Yoke types into the lead's running session once it has waited 60 seconds, never the person's words (`src-tauri/src/chat/saved_handoff.rs`),
  Instant replies, in every hosted project with agents: front-line Claude sessions with no tools, on the host's own accounts through Yoke's node, which answer the host's messages or name who gets each one, and the follow-up of a message handed on (`src-tauri/src/chat/instant_replies.rs`, `src-tauri/src/instant/`),
  crash restarts, which bring a project's agents back with their own conversations when nobody suspended or closed them, at most twice in 15 minutes and never while stopped (`src-tauri/src/kitchen_revive.rs`),
  automatic swarm separation, which opens a project's own swarm with an Undo (`docs/project-swarms.md`),
  opt-in automatic staffing, and the warm researcher pool, which keeps one idle researcher per running lead even with staffing off (`docs/automatic-staffing.md`). Automatic staffing uses the existing
  swarm runtime to add signed-in Codex and Claude agents within each Mac's measured budget and
  retire only agents it created. It requires the host's opt-in, respects Stop and Autonomy, and
  records changes with Undo. Yoke still does not call model APIs.
- Code that restarts, starts or messages an agent, before its first commit: list every way it can end
  (answered, taken but slow, answer lost, down, at a prompt, stopped meanwhile) and what Yoke knows in each;
  check Stop in the same step as the action (`Stop::unless_stopped_in_turn` in `src-tauri/src/stop.rs` does,
  for a restart); write the Audit log entry; and add it to the exceptions above, and to `AGENTS.md` where that
  says the same. Each message that says something worked or is under way names the observed field that proves
  it (a running process, not a setting or an accepted command), and is tested with that field saying down and
  with it unreadable.
- Sized for a handful of people, not thousands. Flags, parallel modes and defensive
  handling for cases nobody has hit are a cost. A fix that removes lines beats one that
  adds them.
- Commands are `async`; nothing slow runs on the main thread.

- An Unblock correction is a proposal for its author to verify and post only if supported. Its proposed checklist does not replace the source task while that verification is outstanding.

## Spec and design PRs

A spec's chunks must be buildable in the order `bd ready` hands out their tasks.
When one chunk produces a file, frame or response that another consumes, the spec gives each as a literal JSON example with every field, or makes a small shared types module the first PR both build to.
Otherwise a consumer built beside its producer waits on fields still being invented.
A spec or amendment with an order line ("A's first PR, then B, then C") lands with a `bd dep add` for each edge.
The review checks that `bd dep list` on each chunk's task matches that line: `bd ready` follows dependencies, not prose.
A design that changes how a "sent once" record is keyed, or adds a rule to one, says what happens to the records already there, and a Done-when line tests it with something sent before the change.
Keying sent posts by a new id could have sent again a post already recorded by its address.

## What the bar is

Yoke is pre-PMF. The bottleneck is iteration speed, and every maintained code path taxes
the next change.

- **Simple, concise code.** Prefer fewer lines, branches and concepts. Complexity is the
  cost a PR must justify, not the default.
- **Generalize; no whack-a-mole.** A special case for one input, caller or edge is a smell:
  name the general rule that makes the whole class disappear. When the same class of
  finding recurs, name the one seam change that retires it, not the next leaf fix.
- **Fix at the cause.** No stopgap that leaves the cause in place. When a bug comes from two
  copies of one fact, delete one copy rather than bridging them.
- **Cheap enough to run every time beats a mark that says when to run.** A cache, version
  mark or once-only gate that each round finds a new way to go stale ("what if someone
  forgets to raise it") is the wrong shape: make the gated work cheap enough to run
  unconditionally, as an upgrade that reads zero rows when there is nothing to do.
- **A probe proves its precondition before its claim.** A test that shows something is
  refused or can't happen first asserts that its setup ran (the process was alive, the
  request was sent), then the claim. Re-check it red against the old code after each
  related fix: a probe that runs after a step the fix changed can pass because the setup
  no longer happens.
- **Each piece of a split design works on its own.** When a design note splits work into
  pieces, each piece's Done-when says what a person can do between it and the next. A
  piece that adds a hold, a lock or a hidden state ships with the way to clear it, or it
  holds things for good until a later piece lands.
- **Boy Scout rule.** In files the PR touches, point out dead code, near-duplicates that want
  one helper, stale comments and one-off conditionals that can go. Cleanups that are
  net-neutral or net-negative on lines and concepts belong in the same PR.
- **Net-neutral and net-negative PRs are the goal.** Credit a PR that deletes more than it
  adds and keeps behavior. For a net-positive PR, ask whether a smaller shape gives the same
  result, and name it.

Frame scope findings as questions that name the cost ("this adds a branch for a case
nobody has hit; drop it?"). A finding that says "add X" without naming what breaks today
gets declined.

A bug finding names the failing state exactly ("a finish with nothing sent", not "a
zero-count finish") and what must still pass (an empty project still moves), so the fix
doesn't refuse a case that has to work. A race finding names both sides and shows they run
on different threads, or a test drives them in that order through the real caller: a read
and the frame that would undo it, handled later on the same socket loop, can't race.

## Rules a change must keep

1. **Nothing on screen that isn't true.** Every status, count and light states something
   measured. When the app can't tell, it says so; it never guesses "fine". A status line
   built from several inputs (an agent's state, what a message shows, where it sits in the
   queue) comes with a grid in the PR: every combination that can occur (say which can't,
   and why), its one true line, and a test per row. Ask for the grid when it's missing.
   A count that adds two sources first checks whether one is made from the other (a Hands
   item from a needs-you task, say), with a test feeding the same item to both: mocking
   each source apart hides that one thing is counted twice.
   It never guesses "no" either: a failed read of a yes/no state (signed in, connected,
   paired, owner) is a third answer, "couldn't check", and logs why with no secret in it.
   Look for `.ok().flatten()`, `unwrap_or_default()` and `.catch(() => null)` on such a
   read: each turns an offline start, a server outage or a Keychain refusal into
   "signed out".
2. **A row that owes a person action is never hidden.** No cap, collapse or "+N more"
   applies to it; caps are only for rows that need nothing. If that makes a list tall,
   it scrolls. The exceptions, which the host asked for, are in `AGENTS.md` ("Honesty in
   the UI"): how Needs you and Only you can do collapse, and what stays shown; and folding
   the agents panel away, and what its Open button keeps showing; and a message Yoke couldn't
   confirm reached its agent, which says so only on hover; after 10 minutes with no answer
   the chat says that.
   The host also asked (msg-01MADQTHXVTZV6469905F58PJ6) that folding a Mac in the Agents
   panel hides every agent on it, its Concierge too; the Mac's row, or its folded person's,
   keeps the red count.
   And that Threads' **Unread** drops a thread once it is read, though it still needs the
   person: a red line above the list says how many do, and opens **All**, which marks them.
   A rule that clears or hides such a row on its own is replayed over the host's saved
   history first, and the PR gives both counts: the rows it rightly clears and the rows it
   would close while they are still owed. Evidence tied to the item, such as a marker
   naming its id, beats inference from other activity in the chat.
3. **An acknowledgement that only queues says so.** "Sent" means the other side has it.
   If a call only queued the work, its result and its UI say "queued", and there is a
   way to see whether it landed.
4. **Text is readable.** Text colours meet WCAG 4.5:1 on their surfaces
   (`src/contrast.test.ts`). Amber is for marks and fills, never for text.
5. **A precheck that can't tell doesn't block.** An optional check before an action (is the
   person signed in, is a tool installed) stops the action only on clear evidence of the
   problem. When the status is unknown, unreadable, or the check itself fails, the real
   action runs and its own error is what the person sees. Test the signed-in, signed-out,
   unreadable and failing-check cases with stub commands, never the person's machine.
   A check that guards access or safety still fails closed.
6. **Trace the calls behind a removed control.** List the functions its setup and handlers
   called and find their remaining callers. When the last caller goes away, name what does
   the work now or explain why it can be retired. The old Read aloud menu, for example,
   loaded saved voice and speed and refreshed the Mac voice list.
7. **A click's action runs for that click only.** When a press starts something that
   publishes, sends or spends and a sign-in can interrupt it, the sign-in's continuation
   may finish minutes later. Gate the side effect itself, not only its last step (a
   clipboard copy), on that press's own attempt still being current, so finishing a
   sign-in never acts without a fresh press. Test it with the continuation run later:
   capture the callback the sign-in stub receives and call it after the test has moved
   on. A stub that calls it at once hides the bug.
8. **A route is tested with its real caller's credential.** A relay route accepts only
   the credentials it verifies: the desktop app's OAuth token (`verifyToken`), a web page's
   Clerk session for the sign-in origin (`verifyPreviewSession`), a link's own secret. Its
   tests call it the way the client that will use it signs in, not with whatever token
   the test helpers make by default. When a route is built ahead of its client (a later
   change adds the web page that calls it), the change names that client's credential and
   tests it, or a green suite can hide a route every real call is refused by.
9. **A guest of an older host sees nothing it can't back up.** A host on an older Yoke
   sends a room frame without a field a newer change adds. For any change to what a room
   frame carries, ask what a guest shows when that field is missing: nothing it can't
   back up, never a fallback that looks real (an age worked out from a missing time).
   The new host sends an explicit `null` for "none", so missing and empty differ, and
   each case has a test. The usual way that `null` gets lost is
   `#[serde(skip_serializing_if = "Option::is_none")]` on the new field. The guest can lose
   it too: a plain `Option<T>` reads a missing key and `null` both as `None`, and so does
   `Option<Option<T>>` with only `#[serde(default)]`. Read it as `Option<Option<T>>` and
   keep `default` beside a `deserialize_with` that wraps what it reads in `Some`
   (`#[serde(default, deserialize_with = "…")]`, with `Option::deserialize(d).map(Some)`),
   so missing is `None` and `null` is `Some(None)`. Without `default`, an older host's frame
   fails to parse.
10. **A new node request says what an older node does with it.** The app and the Yoke node
   update at different times, so the app can send a method the running node has never heard
   of. The node answers with an error ("doesn't take"), which is not "busy": a caller that
   retries it as busy waits for good. A change that adds a method says what the caller does
   with that answer and tests it. It also decides whether the method belongs in
   `WHILE_STOPPED` (`src-tauri/src/yoked/server.rs`): a stopped node refuses any method not
   listed there, before it looks at whether it knows it.
11. **A role that gains an ask gets only its role's share of the answer.** Guarding what
   the ask does is half of it: also list what its answer carries (secret links, room keys,
   member ids, addresses) and filter that by the asker's role, with a test from that role.
   Letting a Team lead ask for the project's links without filtering them, for example, would
   hand it the Owner link's secret (`link_views` in `src-tauri/src/room.rs`), and with it
   the Owner role.
12. **A new ssh line copies `ssh_args`' safety options.** Every ssh command Yoke runs or hands
   out sets `StrictHostKeyChecking=yes`, as `ssh_args` in `src-tauri/src/bridge.rs` does, whatever
   other helper it was modelled on: without it, a Mac reached by its own address falls back to the
   person's `~/.ssh/config`, which may accept a new or changed host key. A line that runs with
   nobody at a prompt (Yoke's own calls, and the helper a connected session's client starts) also
   sets `BatchMode=yes`, `ConnectTimeout` and `ServerAliveInterval`. A line a person runs in their
   own terminal needs only `StrictHostKeyChecking=yes`, and never `BatchMode`, which would refuse
   their key's passphrase. Its test asserts that line's own set for a route with no `HostKeyAlias`.
   The one exception is the line `host_key_unconfirmed` hands the person to accept a Mac's new key:
   it leaves `StrictHostKeyChecking` out, since that option refuses the very key they are asked to
   accept.
13. **A read for many ids answers every id.** When one backend call answers for a list (each task's comments, each Mac's state), tell its three outcomes apart from the first version: a value, a failed read, and not applicable (an id the backend skips by design).
   A failed read left out reads as nothing to show, so the window never asks again, and a skipped id answered as failed is asked for forever.
   `blocked_comments` in `src-tauri/src/beads.rs` answers `None` for a failed read and leaves out only the ids no read would help; it took three review rounds to get there.
14. **A tracker or ssh read on a path someone waits on has a time budget.** A `bd` read can take 1 s or 42 s on the shared tracker, and a remote one rides ssh with a 120 s timeout.
   A new call on a thread that also keeps a connection alive (the room's `gather`, `on_frame`) or before a ticket goes names its wall-clock budget, like `ASKS_FOR` in `src-tauri/src/room.rs` or `beads::list_within`, and its test gives the fake a delay (`read_takes`), since a fake that answers at once can't show the stall.
15. **An unconfirmed peer shows as unconfirmed from the request.** When the other side answers only after doing the work (a node ends its agents, then acks a Stop), mark the state unconfirmed when the request goes out and clear it on the answer, not after the first failed try: until then the screen says done while the work still runs (`follow` in `src-tauri/src/node_local.rs`).
   A peer that isn't running while its children can outlive it is "try again", not "done".
16. **A terminal screen is redacted as a screen, not line by line.**
   A terminal wraps a long key onto the next line, so redacting each line alone leaves both halves in plain text.
   Redacting the lines glued end to end loses a short prefixed key (`AKIA…`, `ghp_…`) that starts a line after one ending in a word, because `secrets::prefixed` needs a character that isn't a letter or digit before the prefix.
   Code that keeps or sends screen lines (peek lines, prompt excerpts, logs) hides the union of the spans found per line and in the glued text, as `redact_screen` in `src-tauri/src/agents.rs` does.
   Its tests cover both: a key wrapped across two lines, and a prefixed key at the start of a line after a word.
17. **What a warning says a delete takes, it reads from what the delete removes.** A
   notice listing what a delete or erase will take checks the same storage the delete
   clears, not a neighbour that is usually there with it, with a test holding data in its
   oldest shape. A check for one table, before an erase that drops every log table, misses
   a log that holds the others, and that log goes without being listed.
18. **A redaction is tested against everything it hides.** Where a cleanup drops
   characters (control, format or private-use ones), the pattern match reads the text both
   as written and cleaned, and what either finds is hidden. Read only as written, a key split
   by one can pass and the cleanup joins it back; read only cleaned, a key just after one is
   joined to the word before it and passes too (`plain` in
   `src-tauri/src/item_share_preview.rs`). Test with such characters inside the value and
   beside it at once, some that the cleanup drops and some it keeps. The
   test starts from the data's own fields, not the ones the fix traced: put the hidden value
   in every field that can hold it (every task field the board writes, every event kind) and
   assert the whole output is free of it. Before proposing or taking a redaction, name what
   the redacted value still reveals: stripping an address's domain
   (`n.replace(/@\S+$/, '')`) still writes its local part, often the person's full name or
   handle, where a neutral label hides it.
19. **Moving when shared state shows checks both ends.** A fix that defers publishing state
   (an Undo, a status) to the end of an operation closes the early-visibility race and can
   open its mirror: the previous state lingers and stays pressable while the operation runs.
   Check what appears too early and what stays too long; hiding the control while the
   operation is in flight closes both.
20. **What an agent may press, approve or skip is a list of what is allowed.** The code names
   those cases and refuses everything else, so a wording nobody has seen yet is refused. A list
   of what to refuse is never complete. #2754 lets a project's lead answer another agent's
   permission prompt, but only that one prompt. It first refused known lasting options ("don't
   ask again"), and each of three review rounds found one more: "Yes, and use auto mode", "Yes
   (for this session)", "No, and block this host in the future". Naming the few answers that
   settle one prompt (`one_off`) ended it. Its test also tries wordings the list doesn't name.
21. **Yoke doesn't ask what it can work out.** Fail a new question in the app (a banner, a
   dialog, a card, a setup step) unless the PR says why Yoke can't know the answer, and a test
   shows no question when only one answer is possible.

## Checks

CI (`.github/workflows/ci.yml`) runs the UI build and tests, `cargo fmt --check`,
`cargo test` and `cargo clippy -D warnings` for both feature sets. On a pull request only
the Linux jobs run, Rust formatting and Linux clippy among them: the macOS build, test and
clippy jobs first run in the merge queue (see the comment at the top of `jobs:`). So a green
PR says the Rust builds and lints outside macOS-only code and the voice feature, and nothing
about its tests. When the diff touches `src-tauri/`, and above all when it adds
`#[cfg(target_os = "macos")]` tests, run the Rust test and lint commands in `AGENTS.md`
(CI's own, through `scripts/cargo-slot.sh`) on the PR head locally and cite the result,
adding the `--features voice,dev-tools` pair when the diff touches voice code. A Rust
change doesn't pass review while they fail.

A diff that adds or changes a command in docs, a comment or a help text passes only when
the PR body shows that command run as written and the output line proving it did what the
text says, or, for a command that changes state (merge, push, deploy, release, send), a dry
run, a throwaway target or the reason it wasn't run (see `AGENTS.md`). A missing line is
reported as a finding. A reviewer may run such a command only when it just reads or tests;
never run one that changes state to check it.

A diff that changes which keys Yoke presses in another tool's screen, or how it tells that they worked, passes only when the PR body shows each option tried on the real tool: its version, the keys, and the screen after them.
The screens in the tests are copied from that run, and an answer counts only once the screen has changed: on a made-up menu every number acted at once, while the real Codex waited for Return after one of its three.
`sh dev/codex-hooks-menu.sh 2 Enter` opens a throwaway Codex at its hooks menu and prints the screen after each key.

A task's Done-when can name parts that are not code, such as an answer posted to the person or a follow-up filed.
Before reporting one missing, read the task's comments (`bd comments ID`), where the author logs them.
An author names those parts, and where each one is, in the review request.

A PR lands through the merge queue, which tests it on top of the latest main ("Land through
the merge queue" in `AGENTS.md`), so it needs no rebase first. When it conflicts with main,
merge main in and rerun the affected checks on the merged head, `cargo fmt --check` included
for Rust changes: main may have added a formatting gate since the branch was created.
Confirm CI passes on that head, and have it reviewed, before it is queued.

A hand review posts its verdict on the PR as a comment whose first line is exactly `Review by NAME of OWNER/REPO#N at FULL-SHA: PASS`, or the same ending `: FAIL`: every agent posts as the same GitHub account, so the comment can't say who wrote it otherwise.
FULL-SHA is the 40-character head it reviewed. The line is plain text (the backticks here aren't part of it) with nothing else on it, except that an early PASS, given while the PR is still based on another PR's branch, ends with ` (stacked, don't queue)`.
Scripts read that line before a PR is queued. A FAIL blocks its head until the same NAME posts a PASS in that form at that head; a new head needs its own PASS. A stacked PASS clears nothing, and a PASS worded any other way never clears a FAIL.
Each finding goes in that comment with its `file:line` and the case that fails, so whoever takes the fix over reads the finding itself, not a relay of it.
When a finding from an earlier review still stands, say `Not addressed` and give its `file:line` as it is now; when it is fixed, say `Addressed` on the line that names it. `scripts/review_loop.py` reads both to tell when a PR is going round in circles and has to go to the lead.

Post the same kind of comment, ending `: FAIL`, when you find outside a review that an open PR's head fails a test, by itself or once merged with main, and the PR has to change: name the failing test and the change. A note on its task alone stops nothing, and an older PASS still queues that head, as happened to #3719. A security or privacy problem goes to the PR's author in private instead.
