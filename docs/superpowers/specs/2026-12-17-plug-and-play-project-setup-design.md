# Plug-and-play project setup, with tasks synced through the relay: design

Date: 2026-12-17 · Bead: yoke-opw86 · Status: design for review. No code until it is reviewed.

Approval: the host approved keeping customers' end-to-end encrypted task copies in Yoke's Cloudflare account (msg-01MA0QETT5GPKJHVTZFX6ENCT9). GitHub sync stays available, off by default (sous, on the bead).

Code is cited by file and function; line numbers drift. "origin/main" below is yoke-is/yoke main at 804e33bd.

## 1. What happens today

**Adding a project** (`src/components/addForm.ts`; `add_project` in `src-tauri/src/lib.rs`; `open_named_on` in `src-tauri/src/setup.rs`):
- The dialog asks only for a name, a host and a folder. It offers no choice about tasks.
- Setup starts the folder's swarm, saves the project, then runs `ensure_beads` (`setup.rs`).
- That runs `BD_INIT_SCRIPT` (`src-tauri/src/bridge.rs`). The script runs `bd init --skip-hooks --non-interactive --quiet` only when there is no `.beads` folder, then installs bd's git hooks.
- It is best effort: a failure is logged, and the Board later offers "Run bd init" (`src/board.ts`).

**What doesn't work without Terminal** (nova's check, on the bead):
- A tracker kept in another folder needs a `.beads/redirect` file.
- A Dolt remote needs `bd init --remote`.
- A lone `issues.jsonl` needs `bd init --from-jsonl`. Without it the Board breaks: that is task-in10n. `has_beads` (`bridge.rs`) only checks that `.beads` exists.

**Where tasks live:**
- Only in the project folder's `.beads/` on the Mac that holds it.
- The Board reads them with `bd list --json --all --limit 0` (`beads::list` in `src-tauri/src/beads.rs`), over SSH for a project on another Mac.
- Only the host writes: `bead_write` and `bead_set_priority` are `HOST_ONLY` (`lib.rs`). Agents write with `bd` in the folder.

**What invited people see:**
- A sealed `beads` snapshot that the host's app sends while it is online (`HostRoom::snapshot_with` in `src-tauri/src/room.rs`).
- It is the `bd list` rows minus `close_reason`, which "is the host's own record" (`fit_beads_within`).
- It has open tasks first and is cut to one frame: `MAX_PLAIN`, 190,000 bytes. Tasks that don't fit are counted as `omitted`.
- When the host's Mac is off, they see nothing new.

**Rooms** (`relay/src/room.ts`, `relay/src/index.ts`, `src-tauri/src/relay.rs`):
- A room is a Durable Object made only when the host shares a project (`share_project`, `create_project`).
- Each account may own 50 project rooms (`ROOM_QUOTA` in `relay/src/quota.ts`).
- Frames are capped at 256 KiB and kept for 24 hours. The relay has no R2.

**Room keys:**
- Today each room has one key, made once and never changed.
- The device room-key design (task-cz1.25, `docs/superpowers/specs/2026-12-16-device-sealed-room-key-design.md`, reviewed at 6f5e661a) gives each install a device key (K1). It seals each key epoch to every trusted device as signed rows on the room's Durable Object (K5), and changes the key when someone is removed (K7).
- Its non-goals include the host's own second Mac.

**How the maintainers' own tracker syncs:**
- Through a Dolt remote in a private GitHub repo (`sync.remote` in `.beads/config.yaml`).
- Each project needs a repo, and GitHub can read every task.

## 2. Measurements (bd 1.2.2, on this Mac, on copies in scratch folders)

| What | Result |
|---|---|
| A Dolt `file://` remote | Content-named files (`*.darc` table files and indexes) plus one mutable `manifest`. A second push left the earlier files byte-identical, added a 4.6 KB and a 319 B file, and rewrote the 181-byte manifest. |
| A remote path with a space | `bd dolt remote add` and `bd dolt push` work with it, unencoded or percent-encoded. |
| A second Mac from that remote | `bd init --prefix t --remote file://…` cloned it and listed the tasks. |
| The same task changed on two Macs | Mac A renamed a task and pushed. Mac B, which had changed that task's priority, got "merge conflicts in issues require operator resolution; merge aborted and working set restored" from `bd dolt pull`, exit 1. Its push was then refused, exit 1. Different tasks merge cleanly. |
| The maintainers' tracker, two days old | 2,530 tasks (259 open) and 17,911 Dolt commits, since every bd write is one. 1.8 GB on disk. |
| Its first push to an empty remote | 460 MB, in one 483 MB `.darc`, taking 18 s. After `bd flatten` (history squashed to one commit): 17 MB. |
| `bd compact --days 1` | Its dry run said 17,918 → 4,055 commits; the forced run left the count unchanged. Unproven. |
| The Board's data for that tracker | `bd list --json --all --limit 0` is 3.3 MB, 825 KB gzipped. `bd export` (with comments) is 20 MB, 11 MB gzipped. |
| `bd export` then `bd import` into a fresh tracker | Same task count and ids. Comments, dependencies and timestamps were not checked. |

So the data the Board needs is small. Dolt's history is not: it grows with every agent write. Two Macs that change the same task conflict rather than merge.

## 3. Goals and non-goals

Goals:
1. **Add project needs no Terminal, whatever the folder holds.** A new project's Board works at once. A folder with an existing tracker, in any of the four forms, is brought in without data loss.
2. **The Board doesn't depend on one Mac.** An invited person, or the owner on another Mac, sees the whole Board after signing in and enrolling that Mac once, even while the project's Mac is off.
3. **The owner's agents can work on another Mac,** on the same tasks, without a GitHub repo.
4. **Agents keep bd local,** for speed and offline work.

Non-goals:
- Invited people writing tasks while the host's Mac is off. Their changes still go through the host's app as asks.
- Syncing a project's code; git does that.
- Projects that live on another Mac over SSH. The sync loop would have to run there, and Yoke has no process of its own on that Mac (§11).
- Hiding from the relay how big a project's tasks are and when they change.

## 4. The model in one paragraph

Every project gets a room when it is added, unshared at first. bd stays local and authoritative on each Mac that works on the project. Two sealed copies go through the relay:
- **The Board copy** is what the Board shows: the rows invited people already get, but all of them, not one frame's worth. It is sealed with the room's current epoch key, so every member can read it and Cloudflare can't.
- **The work copy** is the project's Dolt database, as a mirror of a Dolt `file://` remote. It is sealed with a work key that only the owner's own devices hold. The owner's other Macs clone and sync it with Dolt's own push and pull.

Both are stored in R2, behind a Durable Object per project.

## 5. Decisions

| # | Decision | Why |
|---|---|---|
| S1 | **bd stays local and authoritative.** Agents and the Board run `bd` against the folder's own database. Sync moves data between Macs in the background; nothing reads tasks from the relay at use time on a Mac that holds the database. | `bd update --claim` must be atomic and local, and the cook's next-task step (`pull_next` in `src-tauri/src/preamble.rs`) can't wait on the network. Offline work keeps working. |
| S2 | **Every project gets a room at Add project.** It is unshared (no members but the host) until the host shares it, and Share then admits people to that same room. A project room that is only syncing doesn't count toward the 50-room quota; the relay records its kind as `tasks` until it is shared. Stop sharing changes the key (K7) and deletes everything sharing made, as today: members and their device rows, invite and role-link secrets, shared item snapshots, and the frame backlog. It keeps only the room itself, the host's own device rows and the two copies. A project whose sync is unticked at Add gets no room until it is shared or synced. An account may hold at most 200 sync-only rooms. Sharing one when the account already has 50 shared projects is refused with today's quota message, and the project keeps syncing. | The room is where the project's key, the device chain and the relay storage already live. A room per project means one key model, and sharing later costs nothing new. |
| S3 | **The Board copy is sealed with the room key.** The host's app publishes it after each change it would send as a snapshot today:<br>- every row, with the same fields and the same `close_reason` removal as `fit_beads_within`<br>- `changes` and `accountable` as in the live snapshot<br>- gzipped, then sealed under the room's current epoch (device room-key design, K6) with `kind = "board"`<br>- cut into 4 MiB parts, each sealed with its index and a last-part flag in the associated data<br><br>The relay keeps the latest copy and the one before. A member's Yoke, when the host is offline or the live snapshot left tasks out, reads the latest copy it can open and shows "As of <time>, from <host>'s Mac". Known limit: two of the owner's Macs can each publish a Board copy from their own database in the same few seconds, before either has pulled the other's changes; the later one wins until either Mac publishes again, and a Mac republishes after any pull that changed its database, so a member sees one Mac's view for at most a pull round. | It is the same data, at the same audience, that the room already carries; only its size and lifetime change. 825 KB gzipped for 2,530 tasks (§2) is a handful of parts. |
| S4 | **The work copy is sealed with a work key, not the room key.** This deviates from the ticket's "sealed with the project's room key". The work key is 32 random bytes per project. Its one home on the relay is the owner's task account record (S12), wrapped there to each of the owner's own devices (in the same form as the device room-key design's K5 rows) and to the recovery key. | The Dolt database holds more than the Board shows: every past version of every task, deleted tasks, `close_reason`, and each agent's commit history. Sealing it with the room key would give all of that to every invited person, Viewers included. Anyone removed would also keep every epoch they held, and with it the history up to that point. The work key keeps today's line: members see what the Board shows, and the owner's Macs hold the database. |
| S5 | **The owner's other Mac is a device of the host member.** It gets both keys through Link a device (K3 in the device room-key design), extended to rooms the person hosts. The second Mac then has the room key's current epoch and the work key, but the room's authority stays with the first Mac (D3 in the multiplayer spec): it alone admits people, starts epochs and answers invited people's asks. | Link a device already has the code check that stops a relay from inserting its own key. This lifts one of that design's non-goals, which needs its reviewer's agreement (§11). |
| S6 | **Sync of the work copy uses Dolt's own remote.** Each Mac with the work copy keeps a staging folder under `~/Library/Application Support/is.yoke.app/task-sync/<room>/` and adds it to bd as remote `yoke`.<br>- **Push:** when the head commit changes, at most every 20 s. Yoke resets staging to the relay's copy, runs `bd dolt push --remote yoke`, uploads the new files and sets the manifest.<br>- **Pull:** every 60 s, if the relay's manifest version moved, Yoke downloads the missing files and runs `bd dolt pull --remote yoke`.<br><br>File names on the relay are HMACs of Dolt's names under the work key. Each file is cut into 4 MiB parts, sealed as in S3. | §2 shows a `file://` remote is content-named files plus one manifest, so a mirror of it gives Dolt's clone, pull and merge without any new task format or merge code. Nothing in the relay understands Dolt. |
| S7 | **Writes are ordered by the relay, checked by the Macs.** A manifest write carries `If-Match: <version it pulled>`, and the relay answers 409 if it is stale. It also carries the list of opaque file names the manifest references, so the relay can refuse a manifest that names a missing file and can delete unreferenced files an hour after their upload ends. The sealed manifest holds a version, the hash of the one before it, and the bd version that wrote it. A Mac refuses a lower version or a broken chain from a relay that rolls it back. | It is the one atomic step a Dolt remote needs, over an object store. |
| S8 | **Conflicts merge by field and are shown when they can't.** When `bd dolt pull` fails on a conflict, bd 1.2.2 has aborted the merge and left `dolt_conflicts` empty, so Yoke reads the three versions itself from the commits the pull fetched:<br>- the base commit is `dolt_merge_base('main', 'yoke/main')`<br>- each changed row is read at the base, at `main` and at `yoke/main` with `AS OF`, in the issues, comments, labels and dependencies tables alike<br><br>Yoke holds the project's agents (as in S11) before it reads anything, and releases them after the merge commit; if the hold can't be taken within 60 s, it tries again at the next round, and after three failures the Tasks line says "Sync waiting for this project's agents to pause". It first compares the two sides' schemas (`dolt_schema_diff` between `main` and `yoke/main`): if they differ, sync pauses with "This Mac and <Mac> have different task layouts; update bd on the older one", naming the Mac whose manifest records the older bd version (each sealed manifest carries the bd version that wrote it, S7). Otherwise it compares the rows field by field:<br>- A field only one side changed takes that side's value.<br>- If no field changed on both sides, Yoke writes the merged rows on this Mac as one commit, and completes the merge with `dolt_merge` and then `dolt_conflicts_resolve('--ours', …)` for each table. That resolution touches only rows Dolt lists in the table's `dolt_conflicts_<table>`, and Yoke first checks that every row this list holds is one it rewrote (a conflicting row is one both sides changed, so each is either rewritten or a clash that stopped the merge earlier); if it holds any other row, Yoke aborts the merge and pauses sync with the clash shown. The reads, the merge, the check, the resolution and the merge commit run in one `dolt sql` session on the tracker's database folder (`.beads/embeddeddolt/<db>`), since `bd dolt pull` aborts the merge and bd 1.2.2 refuses `bd sql` on the embedded database `bd init` makes ("not yet supported in embedded mode"). The project's agents are held, and Yoke's own `bd` calls for the project (the Board's reads, the Concierge's `bd ready`) wait behind the same per-project lock, so no bd process Yoke starts has the database open; a `bd` command a person runs by hand during those seconds gets bd's own "database is locked" error and can be run again. Before the session, Yoke checks that the installed bd's version is one the bundled dolt supports; if not, sync pauses with "Update Yoke to sync with this bd" and nothing is merged. Dolt's merge state lives in that session. Yoke ships a pinned `dolt` binary for this, whose storage format matches the bd it supports, under its Apache-2.0 license in `LICENSES/`. If the check fails, that session aborts the merge and resets `main` to the commit before Yoke's merged rows; the agents are still held, so no other write sits on top. Nothing half-done is left. Sync then continues.<br>- A row deleted on one side and changed on the other, or the same id added on both, is a clash like the next case.<br>- A field changed on both sides is shown on the Board as needing the person: "This Mac and <other Mac> both changed task-x's title", with Keep for either. That project's work-copy sync pauses until it is settled, and agents keep working locally.<br><br>Yoke never runs `bd dolt push --force`. | §2's rename on one Mac and priority change on the other would otherwise stop sync. A forced push throws away one Mac's work. |
| S9 | **Only the owner's devices write the work copy and the Board copy, and the relay enforces it.** Each project has an Ed25519 write key derived from its work key. The relay keeps the public half in the account record (S12); the room's Durable Object asks the account object for the project's current write key on each write, so a swap takes effect on the next write, and accepts a write to the project's copies (a file, a manifest, a Board copy, a generation or a delete) only with the host's Clerk session and a signature from it. A member's Yoke also shows a Board copy only if it is signed by a device in the host member's chain. | Members hold the room key, so the seal alone doesn't stop a member from writing a Board copy. A Clerk session alone doesn't stop a lost Mac of the owner's: it can sign in again. The write key is what the owner can take away (§7). |
| S10 | **GitHub sync stays an option, off by default.** Settings › Tasks › "Also sync through GitHub" adds a `git+https` Dolt remote with `bd dolt remote add` and pushes to it after each Yoke push. A project added with an existing Dolt remote keeps it (§6). | The maintainers' setup keeps working, and a person who wants their tasks in a repo can have them. Off by default because GitHub can read everything in it. |
| S12 | **Each owner has one task account record** on the relay, in the per-user account Durable Object (`relay/src/account.ts`), replaced only by compare-and-swap. It holds:<br>- each project's write public key (S9)<br>- each project's work key wrapped to each of the owner's devices<br>- each project's holders (Macs by device id)<br>- the recovery blob (§7), if any<br><br>Removing a device, changing holders and deleting the account all go through it. The relay reads the holder list, which is device ids and not sealed, so it can mark copies for deletion when the last holder leaves. | One record makes a key swap across all projects a single atomic write, and gives account deletion one place to find every copy. |
| S11 | **History is kept small on the relay by starting it fresh, never automatically.** Near the store's quota, Settings › Tasks offers "Start the synced history fresh":<br>1. Every Mac with the work copy holds the project's agents and pushes everything.<br>2. One Mac writes a single-commit history (`bd flatten`, 17 MB for 2,530 tasks in §2) into a copy of its database and uploads it as a new generation.<br>3. Each Mac swaps in a clone of it and releases its agents.<br><br>A Mac that was offline saves its unsynced rows, with their base, before swapping, and offers them back with Apply, through S8's merge. | A busy tracker's history is hundreds of MB. A whole-database import onto a fresh clone would overwrite newer rows and bring back deleted ones. |

## 6. Add project: the routes

The dialog gains a **Tasks** line under Folder. It is filled in after the folder is chosen, saying what Yoke found and what it will do; most people read one sentence and press Add. Yoke detects the route on the folder's own Mac.

| The folder has | Yoke says | Yoke does on Add |
|---|---|---|
| no `.beads` | "A new task list, synced encrypted through Yoke." | Today's `bd init` script, then the room (S2), then the first Board and work copies. |
| **1. a working tracker** (`bd list` answers) | "Tasks found: 124. Synced encrypted through Yoke." with the first upload's size. | Uses it as it is. If its history is over 50 MB, offers "Start fresh history first", which holds the project's agents, waits for bd to be idle, keeps the tracker as it was in `.beads.before-yoke/` (an APFS clone, or a full copy on a volume that can't clone; refused with the space needed when the disk is short) for 7 days with an Undo that says "tasks changed since will be lost", then runs `bd flatten` on this Mac only and releases the agents, before anything is uploaded. |
| **2. `.beads/redirect`** | "Tasks are kept in <target folder>." | Reads through the redirect, as bd does. The work copy is the target's database. If the target is another Yoke project, the two share that project's copies, and Add says so. |
| **3. a Dolt remote** (the tracker has one, or the person pastes a remote's address in "Bring tasks from a Dolt remote") | "Tasks sync through <host of the remote>." with **Keep that** (default) or **Move sync to Yoke**. | For a pasted address, `bd init --remote <address>` first. Keep adds Yoke's copies beside the existing remote, which carries on as before (S10). Move also sets bd's `sync.remote` to `yoke`, so a plain `bd dolt push` from an agent or hook goes there. The old remote stays listed until the person removes it, and Undo sets `sync.remote` back. Yoke never deletes a remote or a repo. |
| **4. `issues.jsonl` and no database** | "An exported task list: 87 tasks. Yoke will import it." | `bd init --from-jsonl` (this fixes task-in10n), then as for a new tracker. |
| `.beads` that bd can't open | "Couldn't read the task list here." with bd's message, paths removed. | Adds the project without touching `.beads`. The Board keeps its retry. |
| an empty folder, and "From my other Mac" chosen | The account's projects with a work copy, by name. | Clones the work copy into the folder (S5, S6) and adds its staging folder to bd as remote `yoke`, so later pulls and pushes use it. Refuses a folder that already has `.beads`, rather than merging two lists. |

**What the Tasks line says once a project exists** (also on the Board's header and in Settings › Tasks):
- "Synced 2 min ago"
- "Not synced: you're signed out"
- "Paused while everything is stopped"
- "Can't reach Yoke's relay; will retry"
- "Sync paused: two Macs changed the same task" (S8)
- "Sync is off for this project"

None of them says synced when the last round failed.

## 7. Key model

- **Room key:** as the device room-key design has it. Epochs change on Remove and Stop sharing (K7), and each trusted device gets each epoch as a signed row (K5).
  - The Board copy is sealed under the current epoch.
  - On a key change, the host's app re-seals and publishes the Board copy under the new epoch before it deletes the previous one. A removed person can still open copies sealed under an epoch they held, but those are only what they could already see.
- **Work key:** one per project. Changed in two cases:
  - When the owner removes one of their own devices (K9). Yoke makes a new work key for every project the owner holds and, when a recovery code exists, a new recovery key (the removed Mac may hold the old seed). It saves them in this Mac's Keychain as pending, and sends one write per account that swaps every project's write public key (S9) for the new ones and wraps the new work keys to the remaining devices and under the new recovery key. From that write on, the removed Mac can't write any copy with the keys it held, however it signs in; the one way left is winning the race below, before this write lands. A Mac that stops before it learns the write's result reads the account record at its next start: if it holds the pending public keys, it promotes them, then shows the new recovery code and replaces the 1Password copy, as an uninterrupted removal does once the write succeeds (both logged); if it still holds the old ones, it sends the same write again; if it holds others, it discards the pending keys and shows "Someone changed your task keys". Each work copy is then re-sealed as a new generation under its new key, one project at a time, resuming if interrupted. Old ciphertext tells the removed device nothing it didn't hold, since it had the database.
  - The race this leaves: a stolen Mac that is still signed in to the identity provider behind Clerk (its browser session with Google, say) can sign in again and, with the old keys, swap the write keys first. Whoever's swap lands first holds the copies, and an owner who loses sees "Someone changed your task keys". So Remove this Mac sends its write first, since that is what closes the window, and then tells the owner to sign out of that provider everywhere, or change its password. An owner who loses the race holds no key the relay accepts, so Yoke can't undo it alone: the owner's local `.beads` on each Mac is intact and keeps working, sync shows "Someone changed your task keys", and the way back is "Reset task sync" in Settings › Tasks. The thief may hold the old recovery seed, so the code alone can't tell them apart. The reset needs a fresh Clerk sign-in with a second factor (a passkey or a phone code; the stolen Mac's identity-provider session doesn't carry one). The relay allows 5 resets an hour per account and then replaces the account record's write keys with ones this Mac makes. If the owner also types the recovery code, the relay checks it by a signature over a challenge it sends, against the recovery public key in the current account record. A write that changes the recovery key needs the same fresh second-factor sign-in, so a thief's swap can change the write keys but never the recovery key. A wrong code is refused, never treated as a reset without one; and the work keys come back with it. Without the code, the owner starts sync again from local tasks under new work keys. Nothing of the owner's is lost either way, because the owner's local `.beads` is the source the new copies come from; the copies the thief wrote are deleted with the old record after 7 days. The reset can't be undone, so it asks first and says what it replaces, and it is a line in `task-sync.jsonl`. Someone who controls the owner's Clerk account and its second factor is, to Yoke, the owner; that is outside this design's threat model. An owner whose Clerk account has no second factor can't win this against a thief with a live identity-provider session, and Settings says so when sync is turned on.
  - Never when an invited person is removed: they never had it.
- **Recovery:**
  - The owner with no Mac left can't get the work key back from the relay, by design. The device room-key design has no recovery for the room key either.
  - This design adds an optional recovery code: a random 32-byte seed shown as 24 words once in Settings › Tasks, from which an X25519 recovery key pair is derived. The account record (S12) keeps the public half, so any of the owner's Macs can wrap a new work key to it without the code, and the seed wrapped to each of the owner's devices. Adding a Mac (S5) wraps the seed to it; the removal write drops the removed Mac's wrap. It is shown once and saved to the host's 1Password vault if they choose. Every project's work key is wrapped to that public half as one more "device", and wrapped again whenever a work key changes for fresh history (S11) or a project is added, so the code stays the same through those. Removing a device is the one change that replaces the recovery key pair and so the code (above); Remove this Mac says the current code will stop working once the removal goes through, and shows the new code only after its write succeeds; if the race is lost, it says the new code was never put in place, and that Reset task sync (below) is the way back. With the code, a new Mac unwraps every work key, restores the work copies, and becomes each room's authority again through the device room-key design's K4 re-pin. Any of the owner's Macs can show the code again, from its own wrap of the seed, after the Mac owner's password or Touch ID. A new seed stays pending in the Keychain of the Mac that made it until the person has seen the code or the 1Password copy is saved.
- **"Gets the Board by signing in":** signing in alone can't give a Mac an end-to-end key. What a new Mac does once:
  - An invited person's new Mac links to their other Mac (K3), or asks the host (K4).
  - The owner's new Mac links to another of theirs (S5), or uses the recovery code.
  - After that one step, signing in is all it takes on that Mac.

## 8. Storage limits and cost

**Limits:**
- Board copy: at most 25 MB sealed per project. Over that, the oldest closed tasks are left out and counted as `omitted`, as the live snapshot does.
- Work copy: a soft quota of 1 GB per project. At that point Settings offers S11. There is a hard cap of 2 GB, which allows a Dolt rewrite to finish.
- Account: 5 GB in all.
- Deletes are allowed over any cap.

**Cost** (Cloudflare's R2 prices: Standard storage $0.015 per GB-month; writes, which are Class A, $4.50 per million; reads, which are Class B, $0.36 per million; egress free; the free tier is 10 GB-month, 1 million writes and 10 million reads a month):
- **Storage:** a project at the 1 GB quota costs $0.015 a month. A typical new project, a few MB after a month, is a rounding error.
- **Writes:** a busy project pushes at most every 20 s. Each push is about 3 to 5 writes (a few new files, then the manifest, plus a Board copy). Eight busy hours a day is about 7,000 writes a day, about 220,000 a month: within the free tier's million for one project, and about $1 a month for each further million across all projects.
- **Pull checks:** these go to the Durable Object, not R2. Each Mac makes one a minute while Yoke runs, about 43,000 a month per Mac per project. They are billed as Durable Object requests on the Workers plan.

A deployment's real numbers come from the relay's own usage metrics once phase 2 runs; these are estimates from the published prices and §2's measurements.

## 9. Failure modes

| Failure | What happens |
|---|---|
| The relay is down or unreachable | Agents and the Board keep working on local bd. The Tasks line says "Can't reach Yoke's relay; will retry". Pushes queue (they are just "head moved since the last push"). |
| A push loses the compare-and-swap | Yoke resets staging to the relay's copy, pulls, merges (S8) and pushes again. |
| Yoke quits mid-upload | Uploaded parts are resumed by index on the next round; the manifest wasn't set, so no Mac sees a half-push. The relay deletes orphaned files an hour after their upload ends (S7). |
| Two Macs change the same field | Sync of that project pauses with the Board banner (S8); both Macs keep working locally. |
| A Mac was offline through a fresh-history restart | It saves its unsynced rows with their base before swapping, then offers them with Apply (S11). |
| The relay serves an old copy | A Mac that has synced refuses a lower version or a broken chain (S7). A fresh Mac shows "Last changed <time> on <Mac>" before cloning. |
| A member's Yoke gets a Board copy not signed by the owner's device | It shows nothing from it, and logs it (S9). |
| Over quota | Pushes stop and the Tasks line names it with "Start fresh history" (S11). Local work continues. |
| Global Stop | Both directions pause; a transfer in flight finishes its current part and stops. Nothing is fetched or sent until Resume. |
| The owner loses every Mac | With the recovery code, a new Mac restores the work copy. Without it, the Board copy still shows invited people the last state. The tasks themselves are gone, as they are today. |
| The account is deleted | The relay deletes every project's copies with it, beside the existing Memory purge. |
| A project is forgotten, or its sync turned off, on one Mac | Only that Mac is removed from the project's holders (plain device ids in the account record, S12, changed by compare-and-swap so two Macs leaving at once can't both miss being last), logged with Undo. The other Macs keep syncing, and the local `.beads` is untouched. |
| The last holder leaves, or the owner chooses "Delete the synced copy" in Settings › Tasks (which names every Mac that holds it) | The copies are marked for deletion in 7 days, logged with Undo. A Mac that is gone (sold, wiped, never coming back) can't leave by itself, so Settings › Tasks lists every holder with when it last synced, and the owner removes one there. That is the same holder change, logged with Undo; when it leaves the project with no holder, the copies are marked as above. Removing a Mac from the holders doesn't take its keys away: for a Mac that may be in someone else's hands, the owner uses Remove this Mac (§7), which the holder list offers beside each Mac with that difference spelled out. |

## 10. What changes for existing projects

- **Nothing changes on upgrade.** Existing projects aren't enrolled.
- **Settings › Tasks lists them** with their tracker's size and a **Sync** button. For one with a long history, it offers "Start fresh history first" before the first upload, because nothing is synced yet.
- **A project already shared** has a room. Sync reuses it, and its members start getting the Board copy.
- **A project with a Dolt remote** (the maintainers' tracker) shows route 3: Keep that, or Move sync to Yoke.
- **A project on another Mac over SSH** shows "Sync for projects on another Mac comes later" (§3).
- **Rooms made before the device room-key design ships** follow that design's migration. Sync of a shared project waits until the room has migrated, since S4 and S5 need the device chain.
- **A new project** is synced by default when the person is signed in. The Add dialog's Tasks line says so, and they can untick it.

**What AGENTS.md will say, under "What leaves the Mac"** (draft):

> **Task copies:** for a project with sync on, Yoke keeps two encrypted copies of its tasks through the relay, in Cloudflare R2. The Board copy (what the Board shows, without why a task was closed) is sealed with the project's room key, so every member of the project can read it. The work copy (the project's task database, with its history) is sealed with a key only the owner's own Macs hold. The relay sees how big they are, when they change and which account owns them, never a task. Sync is on by default for a new project when signed in, and off for existing ones until chosen. Stop pauses it. Turning it off, or forgetting the project, on one Mac stops that Mac syncing. The copies are deleted 7 days after the last Mac holding them does so, or after the owner chooses Delete the synced copy, and Undo before then keeps them. Deleting the account deletes every copy.

The 1Password bullet gains: "and, when the host chooses, a project's task recovery code."

## 11. Decisions on the open points (sous, 2026-12-17)

1. **An owner-only key for the database, and the room key for the Board copy (S3, S4).** The database carries history and `close_reason` that invited people don't get today.
2. **The host's own second Mac is a device of the host member (S5).** This depends on the device room-key design's Link a device covering rooms the person hosts, which that design lists as a non-goal; chunk 6 waits for that change.
3. **The recovery code is optional (§7).** Without it, losing every Mac loses the work copy, as today.
4. **Rooms that only sync don't count toward the 50 shared projects (S2).**
5. **Sync is on by default for new projects when signed in (§10).**
6. **Fresh history uses `bd flatten`'s method only (S11).** `bd compact` is not relied on.
7. **Projects on another Mac over SSH stay out of scope.**

## Chunks

### Global Constraints
- **Operating point:** a user-facing Mac app, a handful of people per project, one or two operators. Size the review bar to that, not to a large service.
- **The relay never reads a task.** Everything stored is sealed on a Mac, under the room's epoch key (Board copy) or the work key (work copy). Keys never appear in a log, a frame body other than a wrap, a ticket, a commit or a report.
- **bd stays local and authoritative.** Nothing on a Mac that holds the database reads tasks from the relay at use time.
- **Every new command is listed** in `stop.rs` and `HOST_ONLY`/`GUEST_SAFE`. Every loop is started with `stop::spawn` and pauses on global Stop.
- **Every action on the person's behalf** (sync on or off, Move sync, fresh history, a conflict kept, a forget) is a line in `task-sync.jsonl`, with its Undo where one exists.
- **The copies need the device chain.** Chunks 4–7 depend on the device room-key design's chunks 1 and 2 (device key, epochs and signed rows); chunk 6 also depends on its chunk 3 (Link a device).
- **One branch and PR per chunk**, from `origin/main`, each hand-reviewed against this spec.

### Chunk 1: Add project routes, without sync
Implements: §6 (all routes except "From my other Mac"), and task-in10n.
Interfaces:
- Produces a tracker check run on the folder's Mac that names the route, the task count and any remote. It replaces `has_beads` for setup.
- Produces the Tasks line in `addForm.ts`.
- Produces setup steps for `--from-jsonl`, `--remote`, and redirect reading.
- Chunk 5 consumes the check.

Done when:
- Tests cover each route on a scratch folder: none, working, redirect, a Dolt remote (`file://`), a lone JSONL, and unreadable. Each gives the right line and ends with a Board that lists the tasks, with no Terminal.
- A folder with only `issues.jsonl` shows its tasks on the Board (the task-in10n case, red before the fix).
- The mock page shows the Tasks line for each route, screenshotted.

Expected net LOC: about 450.

### Chunk 2: A room for every project
Implements: S2.
Interfaces:
- Produces a room at Add project, in `setup.rs` with `relay::create_project`, and the relay's `tasks` kind, which doesn't count toward `ROOM_QUOTA` until shared.
- Share reuses the room. Stop sharing removes members and keeps the room.
- Chunks 3–7 consume the room.

Done when:
- Relay vitest: a `tasks` room doesn't count toward the quota, and sharing turns it into a project room that does.
- App tests: Add project makes a room only when signed in. Share admits people to that room. Stop sharing keeps it and its storage.
- Signed out, Add project still works and syncs nothing.
- Sharing a sync-only room when the account already has 50 shared projects is refused with the quota message, and the project keeps syncing.

Expected net LOC: about 220.

### Which relay write checks ship when
- **Chunk 3:** every write needs the owner's Clerk session and a signature from the project's current write key (S9). Manifests use compare-and-swap and list their files (S7). Writes go only to the current generation. Holders and the account record change only by compare-and-swap (S12).
- **Chunk 6:** removing a device swaps every project's write key and the recovery key in one account-record write (§7), and the relay then refuses the old keys.
- **Until chunk 6 lands**, a lost Mac of the owner's that still holds the keys and can sign in can read and write the copies. The only remedy then is signing out of the identity provider behind Clerk everywhere, so it can't sign in again. This is a known limit of chunks 3–5, so sync ships behind a development setting until chunk 6 lands and is on by default for new projects only from then.

### Chunk 3: Relay task storage
Implements: §8 limits; S7 on the relay; account deletion and forget for the copies.
Interfaces:
- Produces the R2 bucket `yoke-task-stores` and its binding.
- Produces the task account record (S12) on the account Durable Object, with its compare-and-swap.
- Produces endpoints on the room's Durable Object, authorized by the owner's Clerk session: Board-copy parts, work-copy file parts, manifest with `If-Match` and the referenced-files list, generations, and delete.
- Members of the room read the Board copy.
- Produces usage against the quotas and the hour-after-upload cleanup alarm.

Done when:
- Relay vitest: a stale `If-Match` gets 409. A manifest naming a missing file is refused. An unreferenced file is deleted an hour after its upload ends, and a referenced one never. A member can read the Board copy but not write it or read the work copy.
- Writes over the hard cap are refused, and deletes there are accepted.
- Deleting the account deletes the copies.
- A write without a signature from the project's current write key is refused, even with the owner's Clerk session.
- Right after a key swap in the account record, a write signed with the old key is refused by the room.
- Removing one holder keeps the copies; removing the last holder, or Delete the synced copy, marks them for deletion in 7 days.

Expected net LOC: about 480.

### Chunk 4: The Board copy
Implements: S3, S9, §7 (re-seal on key change).
Interfaces:
- Consumes chunks 2 and 3 and the device room-key design's epochs.
- Produces the host's publish after each snapshot change, signed by its device key.
- Produces the member's read when the host is offline or the live snapshot left tasks out, with "As of <time>".

Done when:
- Tests show the copy has every row, without `close_reason`, for a tracker larger than one frame.
- A member reads it with the host offline.
- A copy signed by a non-owner device is not shown.
- After a key change the copy is re-sealed under the new epoch, and a removed member's device can't open the new copy.
- Parts reordered or truncated by a stub relay fail to open.
- The mock page shows the "As of" line, screenshotted.

Expected net LOC: about 380.

### Chunk 5: The work copy, one Mac
Implements: S4, S6, S7 on the Mac, §6's "synced" lines, §10's enrolment and Settings › Tasks.
Interfaces:
- Consumes chunks 1–3.
- Produces `task_sync.rs`: work key in rows for the owner's devices, staging folder, push loop, sealed manifest chain, and the Tasks line's states.
- Produces Settings › Tasks with Sync, Stop, size, and "Start fresh history first" for an existing project.

Done when:
- Tests on a scratch tracker show the following.
- A write is uploaded within 20 s, and a second push uploads only new files.
- A stub relay's 409 leads to reset and retry.
- An interrupted upload resumes by part.
- A rolled-back manifest is refused.
- Global Stop pauses both ways.
- Every state of the Tasks line is reachable, and none says synced after a failed round.
- `task-sync.jsonl` records sync on and off with Undo.
- Forgetting the project on one Mac leaves the copies syncing for another.
- "Start fresh history first" holds the project's agents until the flatten is done.
- On a volume that can't clone, it makes a full copy; an APFS clone counts as no space.
- When the disk is short of the copy plus the flattened tracker, it refuses and names the space needed.
- Its Undo warns that tasks changed since will be lost.
- Fresh history and a new project leave the recovery code working.
- The owner removes a gone Mac from the holders in Settings › Tasks, with Undo, and removing the last one marks the copies for deletion.

Expected net LOC: about 650.

### Chunk 6: The owner's second Mac, and fresh history
Implements: S5, S11, §6's "From my other Mac", §7's recovery code.
Interfaces:
- Consumes chunk 5 and the device room-key design's Link a device, extended to rooms the person hosts.
- Produces the pull loop.
- Produces clone into an empty folder.
- Produces the agent hold for a database swap.
- Produces fresh history across Macs, and the recovery code.

Done when:
- Two scratch trackers standing in for two Macs exchange writes through a stub relay both ways.
- A clone from the work copy lists the same tasks.
- A swap happens only with the project's agents held.
- Fresh history leaves both Macs on one generation with every row. An offline Mac's unsynced rows are saved with their base and offered with Apply.
- The recovery code restores the work copy on a Mac with no other device.
- Removing a device swaps every project's write key in one write, after which a stub relay refuses that device's writes. A restart between saving the pending keys and the write's answer promotes them only if they were installed, and then shows and re-saves the new recovery code. The old recovery code no longer opens the new work keys, and the new one restores every project. The removed Mac's seed wrap is gone, and a Mac added later gets one. With the old keys still installed it resends the write; with other keys it shows "Someone changed your task keys".
- With a stub relay that accepts another swap first, sync pauses with "Someone changed your task keys" and local tasks are untouched. Reset task sync with a second-factor sign-in restores writing.
- A reset without a second factor is refused, and the sixth reset in an hour is refused.
- A swap that tries to change the recovery key without a second-factor sign-in is refused. A wrong code is refused. A reset with the right code brings the work keys back; one without the code starts new work keys from local tasks.
- A reset asks first and writes a line in `task-sync.jsonl`.
- Turning sync on for an account without a second factor shows the warning.

Expected net LOC: about 600.

### Chunk 7: Conflicts, and GitHub as an option
Implements: S8, S10, route 3's Keep and Move.
Interfaces:
- Consumes chunks 5 and 6.
- Produces the field merge over Dolt's conflicts, the Board banner with Keep for either side, and Settings › Tasks › "Also sync through GitHub".
- Produces Move sync to Yoke with its Undo.
- Produces the bundled, notarized `dolt` binary (about 100 MB), pinned to bd's storage format, with its license in `LICENSES/` and updated with each release that moves the bd it supports.

Done when (each on a tracker made by today's `bd init`, with its embedded database, driven by the bundled `dolt sql`):
- §2's rename-plus-priority case merges with both changes kept, reading the base from `dolt_merge_base` and each side with `AS OF` (bd leaves `dolt_conflicts` empty).
- A delete on one side and an edit on the other shows as a clash.
- When Dolt lists a conflicting row Yoke didn't rewrite, the merge is aborted, nothing is resolved with `--ours`, and `main` is back where it was before Yoke's merged rows.
- Different task layouts on the two sides pause sync and name the Mac with the older bd version.
- An installed bd that the bundled dolt doesn't support pauses sync with its message, and nothing is merged.
- A Board read during the merge waits for it; after an aborted merge, `bd list` works.
- Three failed agent holds show "Sync waiting for this project's agents to pause".
- The same field changed on both sides shows the banner and pauses only that project's sync, and Keep resolves it.
- The GitHub option is off by default and, when on, pushes to the added remote.
- Move sets `sync.remote` and Undo restores it.
- The banner is screenshotted on the mock page.

Expected net LOC: about 480, plus the bundled binary.

Order:
1. Chunks 1, 2 and 3 in parallel. Chunk 1 needs no other.
2. Then 4 and 5.
3. Then 6, then 7.

Chunks 4–7 wait for the device room-key design's chunks 1–3.
