# Plug-and-play project setup, with tasks synced through the relay: design

Date: 2026-12-17 · Bead: yoke-opw86 · Status: design for review. No code until it is reviewed. It adds a new kind of data sent to Yoke's relay (an encrypted copy of a project's tasks) and a new hosted piece (blob storage), so per AGENTS.md ("No telemetry. A new hosted piece, or a new kind of data sent to an existing one, needs a person's approval first") it needs the host's approval before any of it ships.

Code is cited by file and function; line numbers drift.

## 1. What happens today

**Adding a project** (`src/components/addForm.ts`; `add_project` in `src-tauri/src/lib.rs`; `open_named_on` in `src-tauri/src/setup.rs`):
- The dialog asks only for a name, a host and a folder. It offers no choice about tasks.
- Setup starts the folder's swarm, saves the project, then runs `ensure_beads` (`setup.rs`).
- That runs `BD_INIT_SCRIPT` (`src-tauri/src/bridge.rs`). The script calls `bd init --skip-hooks --non-interactive --quiet` only when there is no `.beads` folder, then installs bd's git hooks.
- It is best effort: a failure is logged and the Board later shows a "Run bd init" button (`src/board.ts`).

**What it can't handle.** A folder whose `.beads` folder has no database never gets one:
- An exported `issues.jsonl` alone breaks the Board. That is bead yoke-in10n, being fixed separately with `bd init --from-jsonl`.
- `has_beads` (`bridge.rs`) only checks that the folder exists.
- There is no way to start from a tracker kept elsewhere. Today that takes Terminal: a `.beads/redirect` file, `bd init --remote`, or `bd init --from-jsonl`. (Bead comment, 2026-12-17.)

**Where the tasks live.** Only in the project folder's `.beads/` on the Mac that holds it:
- The Board reads them with `bd list --json --all --limit 0` (`beads::list` in `src-tauri/src/beads.rs`), over SSH for a project on another Mac.
- Only the host writes (`bead_write` and `bead_set_priority` are in `HOST_ONLY` in `lib.rs`). Agents write with `bd` in the folder.
- Invited people get a sealed snapshot of up to 190 KB every 20 s (`snapshot_with` in `src-tauri/src/room.rs`, `SNAPSHOT_EVERY` in `src-tauri/src/relay.rs`). They never get the database.
- If that Mac is off, asleep or lost, nobody else has the tasks.
- The phone's control room reads the Board from the Mac live (`src-tauri/src/control.rs`), so it goes dark with it.

**What the relay can store** (`relay/src/room.ts`):
- Every store is a Durable Object with SQLite. There is no R2, KV or D1 (`relay/wrangler.toml`).
- Frames are capped at 256 KiB (`MAX_BODY`) and kept for up to 24 hours (`BACKLOG_MS`).
- The only long-lived encrypted store is item share snapshots: the `item_shares` table, one sealed body of up to 256 KiB each.

**How the maintainers' tracker syncs.** It syncs between Macs as a Dolt remote in a private GitHub repo (`sync.remote: "git+https://github.com/…"` in `.beads/config.yaml`). That is the setup the host asked to replace. It needs a GitHub repo per project, and GitHub can read every task in it.

## 2. Measurements (bd 1.2.2, on this Mac, in scratch folders)

| What | Result |
|---|---|
| Dolt `file://` remote layout | A push writes new files named by content hash (`*.darc` table files and chunk indexes) and rewrites only `manifest`. In a two-push test, the second push left both earlier files byte-identical, added two new files (4.6 KB and 319 B), and changed the 181-byte `manifest`. |
| A remote path with a space | `bd dolt remote add` and `bd dolt push` work with `file:///…/remote dir`, both unencoded and percent-encoded. |
| Second Mac from that remote | `bd init --prefix t --remote file://…` cloned it and listed both tasks. |
| Same bead changed on two Macs | Mac A renamed a bead and pushed. Mac B, which had changed the same bead's priority, ran `bd dolt pull`: "merge conflicts in issues require operator resolution; merge aborted and working set restored", exit 1. B's `bd dolt push` was then refused ("Integrate the remote changes … before pushing again"), exit 1. Different beads merge cleanly. |
| The maintainers' tracker, two days old | 2,530 tasks and 17,911 Dolt commits (bd commits each write). 1.8 GB on disk, mostly an 846 MB journal. `bd export` is 20 MB of JSONL. |
| Its first push to an empty `file://` remote | 460 MB in one 483 MB `.darc` file, 18 s. |
| The same tasks after `bd flatten` (all history squashed into one commit, on an APFS copy) | 17 MB on the remote. |
| `bd compact --days 1` (squash commits older than a day; `bd compact --help` says it keeps recent commits by cherry-pick and is not the model-based `bd admin compact`) | Not measured. Its dry run says 17,918 → 4,055 commits, but the real run left the commit count unchanged, and a second attempt wasn't possible here. Phase 3 measures it before relying on it. |
| `bd export` then `bd import` into a fresh tracker | Same task count and ids. Comments, dependencies and timestamps were not checked. |

So a project's tasks are small, while bd's commit history is not and grows with every agent write. And two Macs that change the same bead conflict rather than merge.

## 3. Goals and non-goals

Goals, in order:
1. **Add project needs no Terminal, whatever the folder holds.** A new project's Board works the moment it is added, and a folder that already has tasks, in any of the forms above, is brought in without data loss.
2. **The tasks aren't on one Mac only.** An encrypted copy is kept through Yoke's relay, readable only with a key that stays with the owner. If the Mac is lost, the owner restores the tasks on another Mac.
3. **The owner's second Mac can work on the same project's tasks.** Its agents write to a local clone that syncs with the first, as the maintainers' tracker does through GitHub today, without GitHub.

Non-goals:
- Giving invited people the database. They keep today's sealed snapshots and asks.
- Syncing a project's code: git still does that.
- The phone or web app reading tasks while the Mac is off. The store is designed so a later phase can add that (§10, phase 4), but it is not part of this design's finish line.
- Projects that live on another Mac over SSH (§10 says why they come later).
- Hiding from the relay how big a project's tasks are or when they change.

## 4. Threat model

The relay operator, or whoever alters the relay or reads its storage, must not be able to read any task, or change one without a device noticing. They can see:
- how big the copy is
- when it changes
- which Clerk account owns it

They can withhold the copy. The relay also orders writes (T5), so it can do two more things:
- **Roll a Mac back** to an older copy. A Mac that has synced before refuses this (§7). A freshly restored Mac can't tell. It shows when the copy was last written and by which Mac, so the owner can see a stale one.
- **Show two Macs different histories.** Each Mac sees a consistent history, but not necessarily the same one. They notice the next time either reads a manifest the other sealed, since every manifest chains to the one before (T5).

This design accepts both limits rather than add a third party. A Mac holding the account key (§5, T3) can read and write everything, as it can today with SSH access to the Mac. A Mac removed from the owner's set keeps what it already had, and loses both reading and writing what comes after (T12). The relay can't write at all: every write is signed with a key it doesn't hold (T12).

## 5. Decisions

| # | Decision | Why |
|---|---|---|
| T1 | **bd stays local and authoritative on every Mac that works on the project.** Agents and the Board keep running `bd` against the folder's own database. Sync moves Dolt data between Macs; nothing reads tasks from the relay at use time. | Agents need a live database: the cook's next-task step (`pull_next` in `src-tauri/src/preamble.rs`) and `bd update --claim` must be atomic and local. Reading through the relay would make every Board load and every claim depend on the network. |
| T2 | **The relay holds an encrypted mirror of a Dolt `file://` remote.** Each Mac keeps a staging folder, `~/Library/Application Support/is.yoke.app/task-sync/<store id>/remote/` (a path with a space works, §2), and points the project's bd at it as remote `yoke`. Yoke copies between that folder and the relay. Content-named files are uploaded once each; `manifest` is the one mutable object. | §2 shows a `file://` remote is exactly that: immutable content-named files plus one manifest. Mirroring it keeps Dolt's own clone, pull, push and merge, which already work across Macs through GitHub. No new task format, no new merge logic, and nothing in the relay understands Dolt. |
| T3 | **Two levels of key, held only by the owner.** Each person has one account task key (32 random bytes, made on first use, in the Keychain under service `is.yoke.app.tasks`). Each store has its own random store key. The relay keeps one keyring per account: every store's current key (and, while an older generation still exists, that one's too) wrapped under the account key, with each store's sealed metadata (project name, which Macs hold it). The keyring is a single object replaced by compare-and-swap, so it changes all at once or not at all. Like a store (T12), it is written only with a signature from an Ed25519 key derived from the account key; the relay keeps the public half and refuses an unsigned keyring write. Neither key goes to the relay in the clear. Only the account key moves between the owner's Macs (T7). | One recovery code then covers every project, and a new Mac can list the stores by name once it has the account key. Unlike a room key, invited people never need either key (they get snapshots), so both stay with one person. |
| T4 | **Sealing.** Each file is cut into 4 MiB chunks, sealed as a STREAM-style AEAD: XChaCha20-Poly1305 under `HKDF(store key, "yoke-tasks-file")`. The associated data is `store id ‖ generation ‖ original name ‖ chunk index ‖ last-chunk flag`, so the relay can't reorder, drop, truncate or move chunks without an open failing. Chunks upload as parts and resume by index. Each file's name on the relay is `HMAC(HKDF(store key, "yoke-tasks-name"), original name)`, so Dolt's content hashes aren't visible. | A 483 MB file (§2) can't be sealed in one piece in memory or uploaded in one request. Binding the index and the last-chunk flag is what makes chunking safe. |
| T5 | **The manifest, and writes through compare-and-swap.** The sealed manifest holds:<br>- Dolt's manifest<br>- the generation and a version number<br>- the SHA-256 of the previous sealed manifest<br>- the time and the writing Mac's name<br><br>Its associated data is `store id ‖ generation ‖ "manifest" ‖ version`. The first manifest of a generation chains to the last one of the generation before.<br><br>A push uploads its new files first, then sets the manifest with `If-Match: <version it pulled>`. If the relay already has a newer version, it refuses with 409.<br><br>The relay keeps the last 10,000 sealed manifests of the current generation, so a Mac that was behind by up to that many pushes can walk the chain. At the busiest rate measured (§2) that is about two days; a Mac that slept longer through such a busy stretch gets the notice below, so the chain check mainly protects Macs that sync often. A sealed manifest grows with the number of table files Dolt lists in it; this design takes about 1 KB, so up to about 10 MB per store, and phase 2 measures it. A Mac further behind accepts the newest after saying "Couldn't check this copy's full history". Kept manifests are only for this check: a pull always fetches the files of the current manifest, and cleanup (T11) keeps only those. Versions are ordered by (generation, version). | It is the same atomic step a Dolt remote's manifest gives, made safe for several Macs over an object store. Chaining each manifest to the one before lets a Mac check that what it pulls continues what it last saw. |
| T6 | **The relay's copy is the truth for the staging folder.** Before every push or pull, and when Yoke starts, Yoke makes the staging folder match the relay exactly: it downloads missing files and writes the relay's manifest over the local one. So `bd dolt push --remote yoke` always pushes onto what the relay has. If the compare-and-swap then fails, or Yoke stops mid-upload, the next round resets staging the same way, pulls and pushes again. Files uploaded by a push that lost are left for the cleanup in T11. | `bd dolt push` writes the staging manifest before the relay accepts anything, so without this the staging folder could run ahead of the relay without anyone seeing it. |
| T7 | **How another Mac of the owner gets the account key.**<br><br>**(a) A recovery code** is the account key as 24 words. It is shown once when the first store is made, and Settings › Tasks can show it again on a Mac that has the key. The host can save it to their 1Password vault, which the 1Password bullet in AGENTS.md will then say. Typing it on a new Mac is how phase 2 restores, and it is the only way once every Mac is gone. Showing it again asks for the Mac's own password or Touch ID first (macOS device-owner authentication), since it opens every project.<br><br>**(b) "Link a Mac for tasks"** comes in phase 3. Both Macs are signed in as the same Clerk user, and the new Mac's own Yoke writes the key to its Keychain. It reuses the room-key design's pairing mailbox and its commit-then-reveal six-digit code (`2026-12-16-device-sealed-room-key-design.md`, K3 and §4): the person compares the code on both screens, then the old Mac wraps the account key to the new Mac's key. It is separate from K3 because K3 hands over only rooms where the person is an invited member, and the host's own second Mac is a non-goal there. | The second Mac runs Yoke anyway, since the sync loop is Yoke's, so two Yoke apps hand the key over between them. That needs no SSH-side Keychain write, which would put the key in another program's arguments or meet a locked Keychain. The code comparison is the same two-screen check that stops a relay from putting its own key in the middle. |
| T8 | **Restoring on a new Mac.** "Add project → From another Mac's tasks" needs the account key (T7). It then lists the account's stores by their sealed names. Yoke downloads the whole store into staging and clones it. Before cloning, it shows "Last changed <time> on <Mac>" from the sealed manifest, and the download size. | A history can live in one large file (§2's 483 MB `.darc`), so a depth-limited clone saves nothing when the staging folder needs whole files. The size of what must come down is kept small another way: fresh history (T10, T14). The time and Mac line is how the owner spots a stale copy on a fresh Mac (§4). |
| T9 | **A conflict is merged by field, and shown when it can't be.** When `bd dolt pull` fails as in §2 (exit 1, "merge conflicts in issues"), bd 1.2.2 has aborted the merge and left `dolt_conflicts` empty, so Yoke reads the three versions itself, from the commits the pull fetched:<br>- the base commit is `dolt_merge_base('main', 'yoke/main')`<br>- each changed row is read at the base, at `main` and at `yoke/main` with `AS OF`<br><br>It then compares them field by field:<br>- A field only one side changed takes that side's value. `updated_at` takes the later of the two.<br>- If no field was changed on both sides, Yoke writes the merged rows on this Mac as one commit, merges `yoke/main` keeping this Mac's side for those rows (which now hold both changes), with `dolt_merge` and `dolt_conflicts_resolve('--ours', …)` run on the database directly, since bd aborts the merge, while the project's agents are held (T13) so no `bd` write lands mid-merge, and sync goes on.<br>- A row deleted on one side and changed on the other, or the same id added on both, is shown as a clash like a field changed on both sides.<br>- If the two sides' schemas differ (`dolt_schema_diff` between `main` and `yoke/main`), sync pauses rather than merge, with "This Mac and <Mac> use different bd versions" and both versions named. §2's rename on one Mac and priority change on the other ends here, with both changes kept.<br>- A field changed on both sides is shown on the Board, marked as needing the person: "This Mac and <other Mac> both changed task-x's title", with each value and Keep for either. Sync of the project pauses until it is settled, and the project's agents keep working on this Mac.<br><br>Yoke never uses `bd dolt push --force`. | Keeping one whole row would silently drop the other Mac's change to a different field. A forced push would drop one Mac's work. Dolt's merge is all-or-nothing, so a real clash pauses sync, and that is shown because a person must act on it. |
| T10 | **History is never rewritten on the relay without every Mac caught up and quiet, and never automatically.** Settings › Tasks shows the store's use against its quota (T11). Near the quota, it offers "Start the synced history fresh":<br>1. Every Mac that holds the store holds the project's agents (T13). From then until step 5 no `bd` write happens on any of them.<br>2. Each Mac then pushes everything it has. Yoke shows "Waiting for <Mac> to sync" for each one that hasn't.<br>3. The host may choose "Don't wait for <Mac>". That Mac's agents can't be held while it is unreachable, and they keep writing. When it next connects, it sees the new generation and, in this order:<br>- holds its agents<br>- saves the rows changed by its commits since its last push (Dolt's diff from that push to its head), each with its version at that push as the base for the field merge, to a file beside the database<br>- swaps in the new generation (T13) and releases the agents<br>- lists the saved rows as "Changes made on this Mac before the history was restarted: 3 tasks", each with Apply<br><br>Nothing is imported wholesale, and nothing is lost even if it reconnects weeks later.<br>4. The Mac that started it writes a fresh, single-commit history (`bd flatten`'s method, measured at 17 MB for 2,530 tasks) into a copy of its database, not the live one. It pushes that as a new generation.<br>5. Every Mac, the starting one included, swaps in a clone of the new generation (T13) and releases its agents. | A whole-database export and import onto a re-clone would overwrite rows another Mac changed since and bring back rows it deleted. Holding the agents first means "caught up" stays true until the swap. Keeping one late Mac's changes aside is the only way that loses nothing. Rewrites are rare and person-started, because each one costs every Mac a re-clone. A store keeps at most one older generation. That one counts against the account's 5 GB but not the store's own quota during its 7 days, so a full store can always start fresh; the new one is small (17 MB in §2). Apply on a saved row goes through the field merge (T9) with the saved row's base. A task that the other Macs deleted since is offered as "Add it back". |
| T11 | **Quota and cleanup.** Each store has a soft quota of 1 GB and a hard cap of 2 GB; each account has 5 GB. The headroom lets a Dolt rewrite of a large file finish before the old one is deleted.<br><br>Each manifest write also sends, in the clear, the list of opaque file names (T4) the new manifest references. The relay refuses the compare-and-swap if any of them is missing, and from then on refuses to delete a file the current manifest references. Cleanup is then the relay's own: a file no current manifest references, whose upload finished over an hour ago, is deleted. The relay records when each upload started and when its last chunk came, so a slow upload is never taken for an abandoned one, and a Mac that uploaded and slept past the hour has its compare-and-swap refused, so it uploads again.<br><br>Deletes are allowed over the hard cap, so a full store can always be cleaned. A store keeps at most one older generation (T10, T12). | Dolt rewrites table files (conjoin, gc), and a push that loses its compare-and-swap leaves files behind. The names are HMACs, so listing them tells the relay only how many files there are, which it already sees, and lets it guarantee a manifest never points at a deleted file. |
| T12 | **Writes need two things, and a lost Mac loses both.** The relay accepts a write to a store or to the keyring only with the owner's Clerk session and a signature from the matching Ed25519 write key: for a store, derived from the current generation's store key; for the keyring, from the account key. The relay keeps only the public halves and refuses every write to a generation that isn't current.<br><br>"Remove this Mac from sync" in Settings › Tasks does this from any Mac that has the account key, and resumes if interrupted:<br>1. Signs the lost Mac out first. Yoke asks the relay to end every Clerk session of the account except this one; it needs a sign-in from the last 10 minutes, so it may ask the person to sign in again. The relay records the ended session ids in the account's TaskStore and refuses them at once, whatever access token they still carry, and checks every write's session with Clerk (cached at most 30 s). From then on the lost Mac can't write anything, even with the keys it holds. Before this step, Settings shows what follows: the re-seal's size, and that the old recovery code stops working with no Undo.<br>2. Makes a new account key and a new store key for every store, and replaces the keyring in one compare-and-swap, signed with the old key's write key. The same write installs the new account key's public half and every store's new write public key, so from this write on, the old keys can't write the keyring or any store, before any re-seal has run. The new keys are saved in this Mac's Keychain as pending before the write is sent, and become current once it succeeds; a Mac that stops between the two finds the pending keys at its next start and reads the keyring: if its installed public keys are the pending keys' public halves, this Mac's write won, so it promotes them and shows the new recovery code then; otherwise it discards them and shows "Someone changed your task keys". Only once that write has succeeded does Yoke show the new recovery code and replace the 1Password copy, both logged in `task-sync.jsonl`. The old code opens nothing after this.<br>3. For each store in turn, writes a new generation sealed under the store key made in step 2. This is a re-seal: the same Dolt files under the new key, history unchanged, so it waits for no other Mac. Every file is downloaded, opened and uploaded again under its new name, a full transfer of the store, which Settings shows with its size before step 1. A Mac that doesn't hold a store downloads it first. Before a store is re-sealed, a leftover older generation from a fresh-history restart (T10), if any, is deleted; the current one stays until its re-seal is written, and a re-seal may go over the store and account caps until its old generation is deleted, so a full store can still be rotated. Settings shows "Re-sealing 2 of 5 projects" until done.<br>4. Deletes each store's old generation as soon as its new one is written.<br><br>The owner's other Macs are signed out by step 1 too. After signing in again, they can't open the new keyring until they get the new account key. They pause sync and say "This Mac needs the new recovery code" until it is typed there, or until Link a Mac for tasks (phase 3) hands it over.<br><br>The removed Mac keeps what it already had: it held the whole task database locally anyway. | Keys alone can't stop a lost Mac, since it holds the same keys as the owner. Ending its sessions and replacing every write key in one write leaves it nothing that writes. One race stays open: a stolen Mac that is still signed in to the identity provider behind Clerk (its browser session with Google, say) can sign in again after step 1 and, with the old keys, race step 2. Settings therefore tells the owner to also sign out of that provider everywhere, or change its password, before Remove; whoever wins step 2's compare-and-swap holds the store, and an owner who loses sees "Someone changed your task keys". Old ciphertext tells a lost Mac nothing it didn't hold already. |
| T13 | **A Mac's database is replaced only with the project's agents held.** A re-clone (T10) or a restore over an existing project clones into `.beads.new`. Yoke then holds the project's agents' next tickets, the same way Stop holds them but for one project. It waits up to 60 s for running `bd` commands to finish, swaps the folders, and releases. If a `bd` command is still running at 60 s, it doesn't swap and tries again later. | An agent's `bd update --claim` during a swap would write into a database that is about to disappear. Whether the swarm runtime can hold one project's tickets, or Yoke must pause those agents, is settled in phase 3 (§11). |
| T14 | **Sync is on by default for a new project when the person is signed in**, once the host approves this design. Existing projects are not enrolled on upgrade. Settings › Tasks lists them with their size and a Sync button. For one with a long history, it offers "Start fresh history first", which is safe because nothing is synced yet: it squashes history on this Mac only before the first push. | The host asked for it to work out of the box. A new project starts with a tiny history, so on by default costs little. An existing busy one would upload hundreds of MB without anyone choosing that. |
| T15 | **Rooms are unchanged.** Invited people keep the sealed snapshots and host-answered asks. The store and its key never join a room. | Keeps one rule: the owner's Macs hold the database; everyone else sees what the host sends. |

## 6. Add project: the routes

The dialog gains one line under Folder, **Tasks**. It is filled in after the folder is chosen, with what Yoke found and what it will do. Most people see one sentence and press Add. Yoke detects each route itself, on the folder's Mac; it doesn't rely on `has_beads`:

| The folder has | Yoke says | Yoke does on Add |
|---|---|---|
| no `.beads` | "A new task list, kept here and synced encrypted through Yoke." | `bd init` (today's script), then creates a store (T2, T3) and pushes. |
| `.beads` with a working database (`bd list` answers) | "Tasks found: 124. Sync them encrypted through Yoke?" with the size of the first upload. | Off unless the person ticks it (T14). If the database already has a remote, see the next row. |
| a database with a Dolt remote already (for example `git+https://github.com/…`) | "Tasks sync through <host of the remote>. Keep that" (default) or "Move sync to Yoke". | Keep: no store; the Board works as today. Move: adds the `yoke` remote, pushes, and sets bd's `sync.remote` to it so plain `bd dolt push` and `pull` from agents or hooks go there too. The old remote stays listed, unused, until the person removes it, and Undo sets `sync.remote` back. Yoke never deletes a GitHub repo. |
| `.beads/redirect` | "Tasks are kept in <target folder>." | Nothing to sync here. If the target folder is itself a Yoke project, its store covers it; otherwise Yoke offers to add that folder. |
| `.beads/issues.jsonl` with no database | "An exported task list: 87 tasks. Yoke will import it." | `bd init --from-jsonl` (the yoke-in10n fix), then offers sync as for a new project. |
| `.beads` that bd can't open | "Couldn't read the task list here." with bd's message, paths removed. | Adds the project without touching `.beads`. The Board keeps today's retry. |
| nothing, and the person chose "From another Mac's tasks" | The list of the account's stores. | Clone into this folder (T8). If the folder has `.beads` already, Yoke refuses and says why rather than merge two lists. |

**What the Tasks line says once a project exists** (also on the Board's header and in Settings › Tasks):
- "Synced 2 min ago"
- "Not synced: you're signed out" (Sign in)
- "Paused while everything is stopped"
- "Can't reach Yoke's relay; will retry"
- "Sync paused: two Macs changed the same task" (T9)
- "Sync is off for this project"

Every state is true at the time it is shown; none says "synced" when the last round failed.

**Lifecycle:**
- **Forgetting a project, or turning its sync off, on one Mac** removes only that Mac from the store's holders (the sealed list in T3, changed only by the keyring's compare-and-swap, so two Macs leaving at once can't both miss being last), logged with Undo; the local `.beads` is untouched, as today. The other Macs keep syncing.
- **The store is deleted** only when its last holder leaves, or when the person chooses "Delete the synced copy" in Settings › Tasks, which names every Mac that holds it. Either marks it for deletion in 7 days, logged with Undo.
- **Signing in as a different Clerk account** on the Mac pauses sync for stores the new account doesn't own ("Synced under another account"), and deletes nothing.

The copy in this section is a draft and gets its own review.

## 7. Sync loop (per project, on each Mac that has the project)

- **Push:** only when the database's head commit hash differs from the one last pushed (so the manifest chain grows with real changes, not with gc), checked when its Dolt manifest changes (the signal the Board cache already uses, `store_key` in `beads.rs`), at most every 20 s:
  1. Reset the staging folder to the relay's copy (T6).
  2. Run `bd dolt push --remote yoke`.
  3. Upload the new files (T4) and set the manifest (T5).
  4. If the compare-and-swap loses, pull, then push again.
- **Pull:** every 60 s, Yoke asks the relay for the manifest version (a `GET` with `If-None-Match`, a few hundred bytes). If it moved:
  1. Download the missing files.
  2. Check the sealed manifest's previous-manifest hash continues the chain this Mac last saw.
  3. Run `bd dolt pull --remote yoke`.
- **A file gone mid-pull:** cleanup (T11) can delete a file a slower Mac still wants from an older manifest. A pull that finds a file missing starts over from the relay's current manifest, up to three times; then it pauses with "Yoke's copy is missing a file" in Settings › Tasks. The relay refuses a manifest that references a missing file (T11), so this needs a fault.
- **Rollback:** each Mac keeps the highest (generation, version) and hash it has opened, per store. It refuses a lower one or a broken chain: "Yoke's copy of the tasks went back in time; sync is paused". A fresh Mac has none to compare, so T8's "Last changed" line covers it.
- **Stop:** global Stop pauses both directions; nothing is sent or fetched until Resume. A transfer in flight finishes its current chunk and stops.
- **Errors:** every failure shows in Settings › Tasks with the time and plain words, and on the Tasks line (§6). bd's exit code decides failure (§2: a refused push and a conflicting pull both exit 1).

## 8. Relay and app changes

**Relay:**
- A `TaskStore` Durable Object per store. In SQLite it keeps:
  - the owner's Clerk id
  - the store key wrapped under the account key, and the sealed metadata
  - the generation and its public write key (T12)
  - every sealed manifest of the current generation (T5)
  - file names and sizes, with when each upload started and when its last chunk came, and which ones the current manifest references; an alarm deletes the rest after an hour (T11)
  - use against quota
- Files go in a new R2 bucket, `yoke-task-stores`, under `<store id>/<generation>/<name>/<chunk>`. A file can be far bigger than a Durable Object row (§2), and R2 is built for it.
- Endpoints, all authorized by the owner's Clerk session; every write must also be signed with the current generation's write key (T12):
  - `POST /tasks/stores`, `GET /tasks/stores`
  - `GET`/`PUT /tasks/stores/:id/files/:name/:chunk`
  - `GET`/`PUT /tasks/stores/:id/manifest`, with `If-Match`
  - `POST /account/sessions/end-others`, with a recent sign-in (T12)
  - `POST /tasks/stores/:id/generations` (T10, T12)
  - `DELETE /tasks/stores/:id`
- Deleting the Clerk account deletes the person's stores, beside the existing Memory purge.
- New Cloudflare costs: R2 storage and operations. The quotas (T10) cap them.

**App:**
- `task_sync.rs` (new): the staging folder, sealing (T4), the loop (§7), generations (T10, T12), and the commands for Settings › Tasks. Each command is listed in `stop.rs` and in `HOST_ONLY`, and each thread is started with `stop::spawn`.
- `setup.rs`: the routes in §6. A check for a working database replaces `has_beads` for setup.
- `bridge.rs`: the `bd dolt remote add`, `push`, `pull`, `--from-jsonl` and `sync.remote` calls.
- UI: the Tasks line in `addForm.ts` and on the Board, Settings › Tasks, the conflict banner (T9).

## 9. What AGENTS.md will say, and log and undo

**A new bullet under "What leaves the Mac"** (draft; the Link a Mac for tasks clause ships with phase 3, and phase 2's text names only the recovery code): "**Task sync:** for a project with sync on, Yoke keeps an encrypted copy of the project's task database through the relay: Dolt's data files and manifest, sealed on the Mac with a key that stays with the owner, in Cloudflare R2 and the relay's storage. Sync is on by default for a new project when signed in, and off for existing ones until chosen. The relay sees the store's size, when it changes and the owning account, never a task. The keys are in the Mac's Keychain and go to the owner's other Macs only through Link a Mac for tasks (a code compared on both screens) or the recovery code. Stop pauses sync. Turning sync off, or forgetting the project, on one Mac stops that Mac syncing; the copy is deleted 7 days after the last Mac holding it does so, or after the person chooses Delete the synced copy, and Undo before then keeps it. Deleting the account deletes every copy." The 1Password bullet gains: "and, when the host chooses, a project's task-sync recovery code."

**Log and undo:**
- Each store made, each sync turned on or off, each Move sync to Yoke, each generation, each key rotation and each conflict kept are a line in `task-sync.jsonl`.
- Turning sync off, or forgetting the project, on a Mac removes that Mac from the holders; Undo adds it back. When it was the last holder, or on Delete the synced copy, the store is marked for deletion in 7 days, and Undo before then keeps it.
- Keep this Mac's or Keep the other's is undone by restoring the discarded row from the commit before the resolution.
- Move sync to Yoke is undone by setting `sync.remote` back.

## 10. Phases (each a bead once this is approved)

1. **Setup routes without sync.** The §6 detection and dialog line, minus the store. This alone fixes the Terminal-only routes and folds in yoke-in10n. Risk medium.
2. **Store, push and restore.** The relay store, R2, keys and signed writes, the recovery code, the push loop with the staging reset, cleanup, Settings › Tasks with its states, the AGENTS.md text, and restore onto a new Mac with the recovery code (T8). Risk high: new hosted data. Known limit: phase 2 has no Remove this Mac (T12 comes in phase 3), so until then a lost Mac that still holds the keys and a session can read and write the store, and the only remedy is signing out of the identity provider behind Clerk everywhere, so it can't sign in again.
3. **Two Macs.** Link a Mac for tasks (T7b), the pull loop, the chain check, the field merge and conflict banner (T9), fresh history (T10), rotation (T12), the agent hold (T13). Risk high. It measures `bd compact` first; if that shrinks history safely, T10 may use it instead of a full flatten.
4. **Readers without Dolt (later, separate design).** A sealed JSONL snapshot beside the store, so the phone and the web app can show the Board while every Mac is off.

Projects on another Mac over SSH are left out of phases 2 and 3. The sync loop and the staging folder would have to run on that Mac, and Yoke has no process of its own there.

## 11. Open questions, with the answer this design takes until review changes it

- **Comments and dependencies in the field merge (T9).** They live in their own tables; a changed row there is merged the same way, read at the base and both sides with `AS OF`.
- **Conflicts on claims.** Agents on two Macs can claim the same bead before either syncs. §2 shows that surfaces as a conflict, which is correct, but it pauses sync. Phase 3 adds a pull right before the cook's next-task step claims, so most of these never happen.
- **Holding one project's agents (T13).** Does kitchen have a per-project hold, or does Yoke pause the project's agents? Phase 3 picks whichever kitchen supports, and adds neither a new agent-control path nor one outside Stop's.
- **Default on for new projects (T14).** It is the host's call. This design recommends on, with the disclosure on the Add project screen.
- **Recovery code format.** 24 BIP-39 words. They are easier to read aloud and type than base32, and the format is familiar from password managers.
