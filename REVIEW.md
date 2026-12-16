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
non-technical teammate know what to do next?". So is an agent reading or typing into the
person's terminal, or agent work that needs the person to open one; the person's own
terminal drawer is fine. One-time setup or sign-in may ask the person to run a command in
Terminal only when Yoke can't do the step in-app, and then with a copy button and one
command per block; flag such a step where an in-app button would do.

## Light by design

- Yoke is a viewer and a messenger. The swarm runtime runs the agents, beads holds the work
  graph, and the lead agent does the thinking. Code that starts running, nudging or reviving agents
  itself, or that calls a model API, is in the wrong place. The exceptions are the worker-setup
  flow, the automatic unblocking review, which tickets the existing Concierge (`docs/automatic-unblocking.md`),
  and automatic swarm separation, which opens a project's own swarm with an Undo (`docs/project-swarms.md`).
- Sized for a handful of people, not thousands. Flags, parallel modes and defensive
  handling for cases nobody has hit are a cost. A fix that removes lines beats one that
  adds them.
- Commands are `async`; nothing slow runs on the main thread.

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
- **Boy Scout rule.** In files the PR touches, point out dead code, near-duplicates that want
  one helper, stale comments and one-off conditionals that can go. Cleanups that are
  net-neutral or net-negative on lines and concepts belong in the same PR.
- **Net-neutral and net-negative PRs are the goal.** Credit a PR that deletes more than it
  adds and keeps behavior. For a net-positive PR, ask whether a smaller shape gives the same
  result, and name it.

Frame scope findings as questions that name the cost ("this adds a branch for a case
nobody has hit; drop it?"). A finding that says "add X" without naming what breaks today
gets declined.

## Rules a change must keep

1. **Nothing on screen that isn't true.** Every status, count and light states something
   measured. When the app can't tell, it says so; it never guesses "fine".
2. **A row that owes a person action is never hidden.** No cap, collapse or "+N more"
   applies to it; caps are only for rows that need nothing. If that makes a list tall,
   it scrolls.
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

## Checks

CI (`.github/workflows/ci.yml`) runs the UI build and tests, `cargo fmt --check`,
`cargo test` and `cargo clippy -D warnings` for both feature sets. A change is reviewed
with them green.

Before merging, rebase on the latest `origin/main` and rerun the affected checks.
For Rust changes, run `cd src-tauri && cargo fmt --check` after the rebase, even
if the branch passed its earlier checks: main may have added a formatting gate
since the branch was created. Confirm CI passes on the rebased head before merging.
