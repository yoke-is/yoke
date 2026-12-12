# One kitchen per project

## Problem
One sous serves every local project. `projects.json` today: Yoke and DROdio both point at
kitchen `yoke`, so DROdio's messages, beads and follow-ups land in Yoke's kitchen. With ~20
projects that sous is the bottleneck, and threads mix.

How it happened: the manual Add form (`add_project`, `src/app.ts:192`) lets you pick any
running kitchen. The folder flow (`setup_open` → `setup::open`) already runs
`kitchen open --detach --no-wait` in the folder and adds the kitchen it finds there.

## What kitchen gives us (checked)
- `kitchen open [NAME]` has no `--cwd`: it opens the kitchen of the **current folder**
  (or of worktree NAME). Yoke already runs it with `cwd = folder` (`setup::open`), and
  plain folders need no git repo.
- `kitchen ls` → id, name, cwd, running. `kitchen status --kitchen-id X` → agents
  (role, state, unread) and the kitchen's `unread` report count.
- Sous-to-sous: `kitchen ticket sous --kitchen NAME "..."` with a ready-made reply line.
  No parent link between kitchens, so Yoke keeps the mapping itself.

## Design

### 1. Adding a project opens its own kitchen
- Local projects are added only through `setup::open(folder)`. The Add form's kitchen
  picker goes away for local hosts; it asks for a folder (and an optional name).
- `setup::open` reuses a running kitchen whose cwd is that folder, else opens one. It
  never attaches a project to a kitchen whose cwd is a different folder.
- If the folder has no `.beads`, run `bd init` automatically. bd never installs git hooks
  itself (`--skip-hooks`): a repo with a local `core.hooksPath` gets them there; any other
  repo gets them in `.beads/hooks`, seeded with the hooks git runs today, and a local
  `core.hooksPath` pointing there. The global hooks folder is never written.
- Remote hosts keep today's form (host, folder, kitchen name): Yoke does not open
  kitchens over ssh in this change.
- Routing needs no new code: `send_to_sous`, replies, outbox and beads already follow
  `project.kitchen` and `project.folder`. One kitchen per project makes them correct.

### 2. "Give this project its own team" (existing projects, one-time)
- Shown in the project's menu only when the project **shares** its kitchen: another
  project has the same host and kitchen name, or the kitchen's cwd isn't the project's
  folder. Never run automatically, never on the default (Yoke) project.
- On click: confirm sheet ("Starts a new Concierge for DROdio in ~/Projects/drodio-website,
  and sets up beads there if it has none. Your thread stays. Work already filed in
  Yoke's beads stays there."), then the same kitchen and beads steps as adding, and
  `modify_project` to point at the new kitchen.
- The thread, its history and the outbox are keyed by project id, so they carry over.
  Replies already pending from the old sous are still on the same Mac and still arrive.
- Logged and undoable (product invariant), in a small project-scoped log
  (`project-actions.jsonl`): the entry records the old kitchen; Undo
  points the project back at it. Undo does not close the new kitchen (closing deletes
  its agents' work); the card shows it as "not a project" with Add.
- Beads already filed in the wrong DB are not moved. That is a separate, manual job.

### 3. The Yoke project stays the concierge kitchen (the first project)
- Its sous (AD) keeps answering the Yoke thread and dispatches to project sous with
  `kitchen ticket sous --kitchen NAME`. Yoke passes it the project → kitchen map in the
  preamble so it knows the names.
- The preamble (`preamble/v1.md`, bumped to v2) names the project and its folder and
  says beads go in that folder; outbox paths already carry the project id.

### 4. Kitchens view
- A new top-level view: one card per kitchen, the concierge first, then by project name.
- Card: project name (or "Not a project" + Add), folder, sous state
  (idle / working / blocked / not running), cooks busy/total (agents minus sous), and
  unread reports (`status.unread`). Click opens that project's thread.
- A project on an unreachable host shows "Can't reach HOST", never a stale green.
- Data: new command `kitchens_overview` = `kitchen ls` on each host in use, plus
  `kitchen status --kitchen-id` per running kitchen, joined to `projects.json` in Rust.
  Refreshed on the same timer as the agents panel. Handler in `dev/mockAgents.ts`.

## Out of scope
Opening remote kitchens, moving misfiled beads, a kitchen parent field upstream,
account chips on cards (yoke-715.4).

## Tests
- Rust: `setup::open` never adopts a kitchen with another cwd; shares-kitchen
  detection; give-own-team updates only that project and undo restores it;
  `kitchens_overview` join (fake kitchen JSON), including a not-running and an
  unreachable kitchen; preamble names project and folder.
- UI: card logic in `kitchensLogic.ts` with tests; screenshots from the dev mock.
- `yoke-roundtrip` against a scratch folder's kitchen, closed afterwards.

## Build order
1. Preamble v2 + Add form through `setup::open` (fixes new projects).
2. Give-own-team action with log and undo.
3. Kitchens view.
