# Plug-and-play project setup, with tasks synced through the relay: design

Date: 2026-12-16 · Bead: yoke-opw86 · Status: design for review. No code until it is reviewed. It adds a new kind of data sent to Yoke's relay (an encrypted copy of a project's tasks) and a new hosted piece (blob storage), so per AGENTS.md ("No telemetry. A new hosted piece, or a new kind of data sent to an existing one, needs a person's approval first") it needs the host's approval before any of it ships.

## 1. What happens today

**Adding a project** (`src/components/addForm.ts`, `add_project` in `src-tauri/src/lib.rs:1207`, `setup::open_named_on` in `src-tauri/src/setup.rs:247`):
- The dialog asks only for a name, a host and a folder. It offers no choice about tasks.
- Setup starts the folder's swarm, saves the project, then runs `ensure_beads` (`setup.rs:343`).
- `ensure_beads` runs `BD_INIT_SCRIPT` (`src-tauri/src/bridge.rs:2166`). The script calls `bd init --skip-hooks --non-interactive --quiet` only when there is no `.beads` folder (`bridge.rs:2175`), then installs bd's git hooks.
- It is best effort: a failure is logged and the Board later shows a "Run bd init" button (`src/board.ts:2200`).

**What it can't handle.** A folder whose `.beads` folder has no database never gets one:
- An exported `issues.jsonl` alone breaks the Board. That is bead yoke-in10n, being fixed separately with `bd init --from-jsonl`.
- `has_beads` (`bridge.rs:1958`) only checks that the folder exists.
- There is no way to start from a tracker kept elsewhere. Today that takes Terminal: a `.beads/redirect` file, `bd init --remote`, or `bd init --from-jsonl`. (Bead comment by nova, 2026-12-17.)

**Where the tasks live.** Only in the project folder's `.beads/` on the Mac that holds it:
- The Board reads them with `bd list --json --all --limit 0` (`src-tauri/src/beads.rs:216`), over SSH for a project on another Mac.
- Only the host writes (`bead_write` and `bead_set_priority` are `HOST_ONLY`, `lib.rs:132`). Agents write with `bd` in the folder.
- Invited people get a sealed snapshot of up to 190 KB every 20 s (`snapshot_with` in `src-tauri/src/room.rs:2610`, `SNAPSHOT_EVERY` in `src-tauri/src/relay.rs:24`). They never get the database.
- If that Mac is off, asleep or lost, nobody else has the tasks.
- The phone's control room reads the Board from the Mac live (`src-tauri/src/control.rs`), so it goes dark with it.

**What the relay can store** (`relay/src/room.ts`):
- Every store is a Durable Object with SQLite. There is no R2, KV or D1 (`relay/wrangler.toml`).
- Frames are capped at 256 KiB (`MAX_BODY`, `room.ts:61`) and kept for up to 24 hours (`BACKLOG_MS`, `room.ts:52`).
- The only long-lived encrypted store is item share snapshots: the `item_shares` table (`room.ts:150`), one sealed body of up to 256 KiB each.

**How Yoke's own tracker syncs.** The maintainers' tracker syncs between Macs as a Dolt remote kept in a private GitHub repo (`sync.remote: "git+https://github.com/…"` in `.beads/config.yaml`). That is the setup the host asked to replace. It needs a GitHub repo per project, and GitHub can read every task in it.

## 2. Measurements (bd 1.2.2, on this Mac)

| What | Result |
|---|---|
| Dolt `file://` remote layout | A push writes new files named by content hash (`*.darc` table files and chunk indexes) and rewrites only `manifest`. In a two-push test, the second push left both earlier files byte-identical, added two new files (4.6 KB and 319 B), and changed the 181-byte `manifest`. |
| Second Mac from that remote | `bd init --prefix t --remote file://…` cloned it and listed both tasks. |
| Same bead changed on two Macs | Mac A renamed a bead and pushed. Mac B, which had changed the same bead's priority, ran `bd dolt pull`: "merge conflicts in issues require operator resolution; merge aborted and working set restored", exit 1. B's `bd dolt push` was then refused ("Integrate the remote changes … before pushing again"), exit 1. Different beads merge cleanly. |
| The maintainers' tracker, two days old | 2,530 tasks and 17,911 Dolt commits (bd commits each write). 1.8 GB on disk, mostly an 846 MB journal. `bd export` is 20 MB of JSONL. |
| Its first push to an empty `file://` remote | 460 MB in one 483 MB `.darc` file, 18 s. |
| The same tasks after `bd flatten` (history squashed to one commit, on an APFS copy) | 17 MB on the remote. |
| `bd export` then `bd import` into a fresh tracker | All tasks, same ids. |

So a project's tasks are small, while bd's commit history is not and grows with every agent write. And two Macs that change the same bead conflict rather than merge.

## 3. Goals and non-goals

Goals, in order:
1. **Add project needs no Terminal, whatever the folder holds.** A new project's Board works the moment it is added, and a folder that already has tasks, in any of the forms above, is brought in without data loss.
2. **The tasks aren't on one Mac only.** An encrypted copy is kept through Yoke's relay, readable only by the owner's own devices. If the Mac is lost, the owner restores the tasks on another Mac.
3. **The owner's second Mac can work on the same project's tasks.** Its agents write to a local clone that syncs with the first, as Yoke's own tracker does through GitHub today, without GitHub.

Non-goals:
- Giving invited people the database. They keep today's sealed snapshots and asks.
- Syncing a project's code: git still does that.
- The phone or web app reading tasks while the Mac is off. The store is designed so a later phase can add that (§9, phase 4), but it is not part of this design's finish line.
- Projects that live on another Mac over SSH (§9 says why they come later).
- Hiding from the relay how big a project's tasks are or when they change.

## 4. Threat model

The relay operator, or whoever alters the relay or reads its storage, must not be able to read or change any task. They can see:
- how big the copy is
- when it changes
- which Clerk account owns it

They can withhold it or roll it back to an older copy. §6 says what each device does about a rollback. A device of the owner that is trusted (§5, T3) can read everything, as it can today with SSH access to the Mac.

## 5. Decisions

| # | Decision | Why |
|---|---|---|
| T1 | **bd stays local and authoritative on every Mac that works on the project.** Agents and the Board keep running `bd` against the folder's own database. Sync moves Dolt data between Macs; nothing reads tasks from the relay at use time. | Agents need a live database: `pull_next` (`src-tauri/src/preamble.rs:394`) and `bd update --claim` must be atomic and local. Reading through the relay would make every Board load and every claim depend on the network. |
| T2 | **The relay holds an encrypted mirror of a Dolt `file://` remote.** Each Mac keeps a staging folder, `~/Library/Application Support/is.yoke.app/task-sync/<store id>/remote/`, and points the project's bd at it as remote `yoke` (`bd dolt remote add yoke file://…`). Yoke copies between that folder and the relay. Content-named files are uploaded once each, encrypted; `manifest` is the one mutable object, replaced by compare-and-swap. | §2 shows a `file://` remote is exactly that: immutable content-named files plus one manifest. Mirroring it keeps Dolt's own clone, pull, push and merge, which already work across Macs today through GitHub. No new task format, no new merge logic, and nothing in the relay understands Dolt. |
| T3 | **One key per project store, held only by the owner's devices.** At setup the Mac makes a random 32-byte store key and keeps it in the Keychain (service `is.yoke.app.tasks`, account = store id). It never goes to the relay in the clear. It reaches the owner's other Macs only by the paths in T7. | Unlike a room key, invited people never need it (they get snapshots), so it can stay with one person's devices. |
| T4 | **What the relay sees:** a store id, the Clerk user who owns it, blob names, sizes and the manifest's version number. Each file is sealed with XChaCha20-Poly1305 under `HKDF(store key, "yoke-tasks-file")`, with `store id ‖ original name` as associated data. Its name on the relay is `HMAC(HKDF(store key, "yoke-tasks-name"), original name)`, so Dolt's content hashes aren't visible. The manifest is sealed the same way, with `store id ‖ "manifest" ‖ version` as associated data. | The AD binds each blob to its name and store, so the relay can't swap, rename or move blobs between stores without the open failing. Binding the version stops it replaying an old manifest under a new number. |
| T5 | **Writes go through compare-and-swap on the manifest.** A push uploads its new blobs first, then sets the manifest with `If-Match: <version it pulled>`. If the relay already has a newer version, it refuses with 409. Yoke then downloads the newer manifest and its blobs, runs `bd dolt pull --remote yoke`, and pushes again. | It is the same atomic step a Dolt remote's manifest gives, made safe for several Macs over an object store. |
| T6 | **A conflict is shown, never forced.** When `bd dolt pull` fails as in §2 (exit 1, "merge conflicts in issues"), Yoke stops syncing that project and keeps the Mac's own tasks working. The Board says "This Mac and <other Mac> both changed task-x. Sync is paused until one is kept", with Keep this Mac's and Keep <other Mac>'s for each conflicting task. Yoke never uses `bd dolt push --force`. | §2 shows two agents touching the same bead conflict even when they changed different fields. A forced push would silently throw away one Mac's work. Showing it follows "Never hide something a person must act on". How Keep resolves the rows (bd or `dolt conflicts resolve`) is an implementation question (§10). |
| T7 | **How another Mac of the owner gets the store key:** (a) "Link a device" from the room-key design (`2026-12-16-device-sealed-room-key-design.md`, K3), with the store key in the same signed hand-over as the room keys; (b) until that ships, over the existing SSH bridge to a Mac already set up in Worker setup, which carries it in the SSH session's stdin and never puts it in a file there; (c) a recovery code: 24 words shown once at setup, which Settings › Tasks can show again on a trusted Mac, and which the host can also save to their 1Password vault with the existing backup flow (`src-tauri/src/envbackup.rs`). | Goal 2 needs a path that works when every Mac is gone, so the code is required. (a) and (b) save typing it on a second Mac the owner already uses. (b) uses only access the person already granted. |
| T8 | **A new Mac starts from a shallow clone.** "Add project → From another Mac's tasks" lists the account's stores by project name. The name is sealed in the store's metadata blob, so the relay never sees it. After the key arrives (T7), Yoke mirrors the manifest and the files a shallow clone needs, then clones with history limited to the last 100 commits. `dolt clone --depth` exists; whether bd's `--remote` passes a depth through is checked in phase 2, and it falls back to a full clone. | A full history is 460 MB for a busy two-day tracker (§2); its tasks are 17 MB. |
| T9 | **History is bounded on the relay.** A store over its quota makes Yoke run `bd compact --days 30` on the host's Mac and push the result as a new generation. That squashes old commits and keeps the last 30 days. Other Macs see the generation change and re-clone (T8). Their unpushed commits go first through `bd export` on that Mac and `bd import` after the clone, which upserts by id (§2). Quotas: 1 GB per store, 5 GB per account; Settings › Tasks shows use. | Commits grow with every agent write (17,911 in two days, §2). A rewrite means re-cloning, so it happens rarely, never silently, and with every Mac's local work carried across. |
| T10 | **Sync is on by default for a local project when the person is signed in**, once the host approves this design. Add project says so on the Tasks line (§6), with a link that turns it off for that project. Off, everything is exactly as today. | The host asked for it to work out of the box. A setting that ships off would leave most projects on one Mac. The disclosure goes on the Add project screen and in AGENTS.md (§8). |
| T11 | **Rooms are unchanged.** Invited people keep the sealed snapshots and host-answered asks. The store and its key never join a room. | Keeps one rule: a person's devices hold the database; everyone else sees what the host sends. |

## 6. Add project: the routes

The dialog gains one line under Folder, **Tasks**. It is filled in after the folder is chosen, with what Yoke found and what it will do. Most people see one sentence and press Add. Each route below is detected on the folder's Mac by Yoke itself, not by `has_beads`:

| The folder has | Yoke says | Yoke does on Add |
|---|---|---|
| no `.beads` | "A new task list, kept here and synced encrypted through Yoke." | `bd init` (today's script), then creates a store (T2, T3) and pushes. |
| `.beads` with a working database (`bd list` answers) | "Tasks found: 124. Synced encrypted through Yoke." | Creates a store and pushes. If the database already has a remote (`bd dolt remote list`), see the next row. |
| a database with a Dolt remote already (for example `git+https://github.com/…`) | "Tasks sync through <host of the remote>. Keep that" (default) or "Move sync to Yoke". | Keep: no store; the Board works as today. Move: adds the `yoke` remote, pushes, and leaves the old remote in place until the person removes it. Yoke never deletes a GitHub repo. |
| `.beads/redirect` | "Tasks are kept in <target folder>." | Nothing to sync here. If the target folder is itself a Yoke project, its store covers it; otherwise Yoke offers to add that folder. |
| `.beads/issues.jsonl` with no database | "An exported task list: 87 tasks. Yoke will import it." | `bd init --from-jsonl` (the yoke-in10n fix), then creates a store. |
| `.beads` that bd can't open | "Couldn't read the task list here: <bd's message, no paths>." | Adds the project without touching `.beads`. The Board keeps today's retry. |
| nothing, and the person chose "From another Mac's tasks" | The list of the account's stores. | Clone into this folder (T8). If the folder has `.beads` already, Yoke refuses and says why rather than merge two lists. |

The text above is a draft and gets its own copy review.

## 7. Sync loop (per project, on each Mac that has the project)

- **Push:** when the database's Dolt manifest changes (the same `store_key` signal the Board cache uses, `beads.rs:244`), at most every 20 s, Yoke runs `bd dolt push --remote yoke`. It then uploads the staging folder's new files and sets the manifest (T5).
- **Pull:** every 60 s, and right after a push loses its compare-and-swap, Yoke asks the relay for the manifest version (a `GET` with `If-None-Match`, a few hundred bytes). If it moved, Yoke downloads the missing blobs and runs `bd dolt pull --remote yoke`.
- **Rollback:** each Mac remembers the highest manifest version it has opened per store and refuses a lower one ("Yoke's copy of the tasks went back in time; sync is paused"). Anything else would let a relay roll a store back to before a task was closed.
- **Stop:** global Stop pauses both directions; nothing is sent or fetched until Resume. A sync in flight finishes its current blob and stops.
- **Errors:** every failure shows in Settings › Tasks with the time and plain words, and a red dot on the Board's header when sync has been failing for over 10 minutes. bd's own exit code decides failure (§2: a refused push and a conflicting pull both exit 1).

## 8. Relay and app changes, and what AGENTS.md will say

**Relay:**
- A `TaskStore` Durable Object per store. In SQLite it keeps the owner's Clerk id, the manifest (sealed, with its version), blob names and sizes, use against quota, and a generation number.
- Blobs go in a new R2 bucket, `yoke-task-stores`, under `<store id>/<generation>/<name>`. A blob can exceed the DO's per-row limits (§2's first push was 483 MB), and R2 is built for it.
- Endpoints, all authorized by the owner's Clerk session:
  - `POST /tasks/stores`, `GET /tasks/stores`
  - `GET`/`PUT /tasks/stores/:id/blobs/:name`, uploaded in parts over 100 MB
  - `GET`/`PUT /tasks/stores/:id/manifest`, with `If-Match`
  - `DELETE /tasks/stores/:id`
- Deleting the Clerk account deletes the person's stores, beside the existing Memory purge.
- New Cloudflare costs: R2 storage and operations. Each store's quota (T9) caps them.

**App:**
- `task_sync.rs` (new): the staging folder, sealing, the loop in §7, the commands for Settings › Tasks. Each command is listed in `stop.rs` and in `HOST_ONLY`.
- `setup.rs`: the routes in §6. The folder check replaces `has_beads` for setup.
- `bridge.rs`: the `bd dolt remote add`, `push`, `pull` and `--from-jsonl` calls.
- UI: the Tasks line in `addForm.ts`, Settings › Tasks, the conflict banner (T6) on the Board.

**AGENTS.md, a new bullet under "What leaves the Mac"** (draft): "**Task sync:** for a local project with sync on (the default when signed in), Yoke keeps an encrypted copy of the project's task database through the relay: Dolt's data files and manifest, sealed on the Mac with a key that never leaves the owner's devices, in Cloudflare R2 and the relay's storage. The relay sees the store's size, when it changes and the owning account, never a task. The key is in the Mac's Keychain, and goes to the owner's other Macs only through Link a device, the existing SSH bridge, or the recovery code. Stop pauses sync; turning sync off deletes the copy after 7 days, and Undo before then keeps it. Deleting the account deletes every copy."

**Log and undo:**
- Each store made, each sync turned on or off, each Move sync to Yoke, each generation change and each conflict kept are a line in `task-sync.jsonl`.
- Turning sync off marks the store for deletion in 7 days. Undo before then turns it back on.
- Keep this Mac's or Keep the other's is undone by restoring the discarded row from the commit before the resolution.

## 9. Phases (each a bead once this is approved)

1. **Setup routes without sync.** The §6 detection and dialog line, minus the store. This alone fixes the Terminal-only routes and folds in yoke-in10n. Risk medium.
2. **Store and push from one Mac (backup).** The relay store, R2, keys, recovery code, push loop, Settings › Tasks, AGENTS.md text, and restore onto a new Mac (T8). Risk high: new hosted data.
3. **Two Macs.** The pull loop, compare-and-swap retries, the conflict banner (T6), the SSH key hand-over (T7b), compaction generations (T9). Risk high.
4. **Readers without Dolt (later, separate design).** A sealed JSONL snapshot beside the store so the phone and the web app can show the Board while every Mac is off.

Projects on another Mac over SSH are left out of phases 2 and 3. The sync loop and the staging folder would have to run on that Mac, and Yoke has no process of its own there. That needs Yoke on the worker Mac first, which docs/worker-setup.md covers only partly.

## 10. Open questions, with the answer this design takes until review changes it

- **Conflict resolution mechanics.** How does Keep apply a side to a conflicting row: bd's own conflict handling, or `dolt conflicts resolve --ours/--theirs` on the table in `.beads/embeddeddolt`? Phase 3 tries bd first and uses dolt only if bd has no way to do it.
- **Conflicts on claims.** Agents on two Macs can claim the same bead before either syncs; §2 shows that surfaces as a conflict, which is correct, but it pauses sync. Phase 3 adds a pull right before `pull_next` claims, so most of these never happen.
- **Default on (T10).** It is the host's call. This design recommends on, with the disclosure on the Add project screen.
- **Recovery code format.** 24 BIP-39 words. They are easier to read aloud and type than base32, and the format is familiar from password managers.
