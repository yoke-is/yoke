# 1Password in Yoke: back up and restore a project's `.env` files

## Problem
Each project's secrets sit in `.env` files that exist on one Mac only. If that Mac is lost or a
folder gets wiped, the keys are lost with it, and a new machine or a fresh checkout has to be
filled in by hand. Sparkle solved this with a 1Password pane. DROdio asked for the same thing in
Yoke.

## What Sparkle built (checked against its source)
- It backs up and restores `.env*` files through **one vault the person chooses**. Agents never
  call 1Password themselves.
- It uses only the `op` CLI v2 with the 1Password desktop app's biometric integration (Touch
  ID). It uses no SDK, no Connect server and no service account.
- A setup chain names the missing step: CLI missing, then the desktop integration is off, then
  more than one account is signed in, then no vault is chosen. Once ready, it shows a table of
  every `.env*` file with its state (backed up, changed since, never backed up, only in the
  vault) and Back up N / Restore N buttons.
- **Contents never pass through the app.** `op document create/edit/get` reads and writes the
  file on disk, and the app handles paths only. The only exception is a streamed SHA-256, which
  is how "changed since" is known.
- **Restore is safe.** It downloads to a temp file beside the target and then renames it, with
  0600 permissions. Overwriting a file that differs needs an explicit choice. A vault item's
  title is untrusted, so it is checked to stay inside the project. A file is written only once
  git ignores it.
- Errors redact home paths and never quote `op`'s output for a command that can return a secret.

## What Yoke already has
- `grok.rs` reads an xAI key from the 1Password item `xAI API key (Yoke)` in a vault named Yoke,
  through `op item get`. It finds `op` at the Homebrew or installer path and uses a fixed
  timeout. The Keychain comes first.
- `HOST_ONLY` in `lib.rs` lists the commands an invited person's window may never run. A test checks every
  command is in exactly one of `HOST_ONLY` and `GUEST_SAFE`.
- Swarm cooks inherit the swarm's environment and read `.env` from their folder. Cooks that
  need a vault use a vault-scoped service-account wrapper such as `yoke-op`. Yoke doesn't manage
  that wrapper.

## Design (v1)
v1 covers the host's Mac and local projects only.

The code is written fresh from this design and the behaviour above, not copied from Sparkle, so
no Sparkle code needs porting approval or attribution.

### 1. `src-tauri/src/onepassword.rs`
- **Readiness** has five states: `cli_missing`, `integration_off`, `account_ambiguous`,
  `waiting` and `ready`. The probe is one `op account list --format json`, so each check costs
  at most one Touch ID prompt, and the account list comes with the same answer. `waiting` is a
  call that is still running, perhaps on a Touch ID prompt: "Approve the request in 1Password".
  A call that hit the limit is killed and shown as "1Password didn't answer in time" with Check
  again. Neither is ever shown as integration off. Integration off is recognised from `op`'s
  error text, and the strings are pinned by fixtures captured from the `op` versions in use.
  Anything not recognised shows as "1Password didn't answer" with Check again, never as a
  guessed state.
- **One chokepoint runs every call** (`run_op`). It adds `--account <user_uuid>`, sets a fixed
  `PATH` and builds each argv in a small `*_argv` function. Its limit is 60 s, to leave time for
  a Touch ID prompt. It honours the global stop: stopping kills the running `op` and refuses new
  calls until the stop clears. `op_path` moves here from `grok.rs`, and Grok calls it here. That
  move is the first PR.
- **Calls:**
  - `op vault list`
  - `op item list --vault V --tags yoke-env --format json`
  - `op document create <path> --title <title> --vault V --tags yoke-env,yoke-project:<key>`
  - `op document edit`
  - `op document get --out-file <tmp>`
  - `op item delete --archive` (only to undo a first backup, see below)
- **Changed since.** The plan is to store the file's SHA-256 on the item. Before any other code,
  check with a real `op` that a Document item takes a custom field through `op item edit`. If it
  doesn't, the hash goes in the item's notes (`yoke-sha256: <hex>`). Either way the state is
  "unknown" rather than guessed when no hash can be read.
- **Titles and the project key.** An item's title is `<project key>/<path in project>` for
  people to read. The project key is Yoke's project id, one segment that survives a rename, also
  kept in a `yoke-project:<key>` tag. The path is read from a `yoke_path` field, never parsed
  from the title, and a restore applies the scan's rules to it (`.env` or `.env.*`, at most one
  folder deep, not in the skip list, relative). So an item can't name `.git/config`, `.envrc` or
  an absolute path. The display name sits only in the item's notes. Rows are the union of files
  on disk and items with the project's tag, joined on the path in the project. An item with no
  file is a vault-only row, which is the main case on a new Mac. If two items share a project
  and path (a retried create, or two Macs at once), that row says "Two backups in 1Password:
  keep one there", and backup and restore are refused for it until one is gone.
- **Scan:** `.env` and `.env.*` in the project folder and one level of subfolders. It skips
  `node_modules`, `.git`, `target` and `dist`, `.env.example`, `.env.sample`, `.env.template`,
  and Yoke's own side files (below). It lists only files git ignores. A tracked `.env` is listed
  with "tracked by git: not backed up" and is never backed up or restored over. In a folder that
  isn't a git repository, backup works and each row says "not protected by an ignore rule".
  Restore is refused there ("Restoring needs the project to be a git repository"), because the
  ignore rule is what stops a restored secret from being committed.
- **Restore.** The rename can't leave the project, and a restored file is never left
  committable:
  1. The path in the project must be relative, with no `..` and no component that is a symlink
     once resolved against the project's canonical root. A symlinked target is refused, and so
     is a target that git tracks. So is a git dir on another volume than the target's folder
     (`EXDEV` later), checked here before anything is written.
  2. The ignore rule goes in first. If `git check-ignore` says the target isn't ignored, Yoke
     adds a rule for the target and for its side files to the file that `git rev-parse
     --git-path info/exclude` names, which is correct in worktrees. That edit is logged.
  3. Download into a fresh 0700 directory inside the project's git dir (`git rev-parse
     --git-path yoke-restore/<random>`), never beside the target. Nothing in there matches the
     scan, and nothing there can be committed. The directory is removed on success or failure.
  4. A target with different content needs `overwrite: true`. The old file is moved to
     `<target>.yoke-replaced` and set to 0600; the rule from step 2 already covers it. If a
     `.yoke-replaced` copy already exists, the restore is refused ("Undo the earlier restore, or
     delete its replaced copy, first"), so an earlier Undo is never lost.
  5. Set the download to 0600, then rename it into place. The directory from step 3 is 0700, so
     the file is never readable by others on the way. The download is set to 0600 inside that
     directory before it is renamed, so it is 0600 from its first moment in the project. If the
     rename still fails, the old file is moved back from `.yoke-replaced` and the download is
     deleted. If moving it back fails too, the error names the old file's real path
     (`<target>.yoke-replaced`) and says that renaming it back restores it.
- **Errors** name the step and the file's path in the project. They carry no home path and never
  contain `op`'s stdout for `document get` or `item get`.
- **Settings:** `account_id` and `vault_id` are machine-wide in Yoke's store and never per
  project, so a repository can't redirect where secrets go. Nothing is chosen automatically:
  with no vault set, nothing is written.

### 2. Commands, all in `HOST_ONLY`
- `op_status` returns the readiness state, the accounts when there is more than one, and the
  chosen account and vault.
- `op_vaults` lists the vaults.
- `op_choose` sets the account and vault.
- `env_list` takes a project and returns rows of path, state (backed up, changed, never backed
  up, only in the vault, tracked by git, unknown) and the time of the last backup.
- `env_backup` takes a project and paths, and returns the count done and failures by path.
- `env_restore` takes a project, paths and `overwrite`, and returns the same.

**Log and undo.** Every action writes one line to the app log with the project, the path in the
project, the action and the outcome. Contents and absolute paths are never logged. Each action
also has an Undo in the section's history:
- Choosing an account or vault: undo restores the previous choice.
- A first backup: Yoke keeps the item id and the hash it stored. If the hash write fails, the
  row says "Backed up, but Yoke couldn't finish: remove it in 1Password if you don't want it",
  and no Undo is offered. Undo is offered only while the item's own version number (`op item
  get`) is still the one Yoke recorded after its last write (the hash), so an item changed
  since, by anyone, is never removed. Undo archives it (`op item delete --archive`) after a
  confirm naming it.
- A backup over an existing item: undo restores the previous version from the item's history
  (`op document get --version` if the installed `op` supports it). Otherwise the undo is shown
  as "Open in 1Password to restore the earlier version", and the spec's first PR checks which
  one applies.
- A restore: undo puts back `<target>.yoke-replaced`, or deletes a file that didn't exist
  before, only while the restored file still has the hash it was restored with. If the person
  edited it since, Undo says so and leaves both files alone, and the row offers "Delete the
  replaced copy" so later restores aren't blocked. That delete can't be undone, so it asks
  first, naming the file, and is logged.
- An `info/exclude` rule Yoke added: undo removes exactly the lines it added.

**What leaves the Mac.** A backup sends a `.env` file's contents to the person's 1Password
account. That is a new kind of data leaving the Mac. The implementation PR adds a "1Password
backup" entry to AGENTS.md's "What leaves the Mac" list and to the yoke.is privacy page, and it
is built only once DROdio approves it (the question below). Nothing is sent before the person
picks a vault and presses Back up.

**Native check (flagged, not settled).** 1Password's own developer tools (`op run`, `op inject`,
and its newer Environments feature) provide secrets to processes and may already cover part of
this, such as giving a project its `.env` on a new Mac. This spec didn't verify what
Environments does today. Before PR 2, someone checks it against this design. If it covers
restore on a new Mac, v1 shrinks to backing up into it, or to pointing the person at it.

### 3. UI: a 1Password section in Settings
- It is hidden in an invited person's window.
- It walks the chain one step at a time: "Install the 1Password CLI" (a link, since Yoke doesn't
  install it), "Turn on Integrate with 1Password CLI in the 1Password app" with a Check again
  button, then an account picker (only when more than one account is signed in), then a vault
  picker.
- Once ready, each local project gets a row with its `.env` files and their states, plus Back up
  and Restore buttons. Restoring over a different file asks first, naming the file.
- A remote (SSH) project's row says "Back up from the Mac that runs this project." v1 doesn't
  run `op` over SSH.

### 4. Not in v1
- Seeding swarm worktrees. Cooks read the project folder's `.env`, or copy it as they already
  do.
- Agents reading a vault. They keep using a vault-scoped service-account wrapper the person sets
  up. Yoke never holds a 1Password admin credential.
- Installing the CLI from Yoke.

## Plan: five PRs, each landable the same day
1. Move `op_path` and the `op` runner into `onepassword.rs` with the global stop. Grok uses it.
   Check the two `op` assumptions (hash on a Document item, earlier versions) and write down the
   answers.
2. Readiness, account and vault choice, the Settings section's setup chain, and mock handlers
   for the commands.
3. Scan, `env_list` and backup, with its log and undo.
4. Restore, with its log and undo, and the `info/exclude` edit.
5. Docs: "What leaves the Mac", yoke.is privacy and docs pages, and a mock-page screenshot of
   each state.

The four checks (a hash field on a Document item, a version from `op item get` that changes on
an edit made in the 1Password app, earlier document versions through `op`, and what 1Password
Environments covers) are their own beads that block PRs 2 and 3. Their answers are written as an
addendum at the end of this spec.

The estimate is about 800 Rust production lines and 550 test lines (with a fake `op` on `PATH`),
and about 300 lines of TypeScript and 150 of tests.

## Tests that pin the promises
- A fake `op` records its argv, and no argv carries file contents.
- `document get` failing with stdout that looks like a secret gives an error without that
  stdout.
- Restore refuses a title of `../../x`, a symlinked folder or target, and a tracked target, and
  nothing is written outside the project.
- Restore over a differing file without `overwrite` changes nothing. With it, the file keeps a
  `.yoke-replaced` copy, and Undo puts it back.
- A backup whose hash call times out after the document was written shows "changed", not "backed
  up".
- A second overwrite while a `.yoke-replaced` copy exists is refused, and a cross-volume rename
  is refused with the download removed.
- Restore refuses an item whose `yoke_path` is `.git/hooks/x`, `.envrc` or an absolute path.
- Undo of a first backup is not offered once the item's hash has changed.
- The temp download lands under the git dir in a 0700 folder and is gone after success and after
  a failure.
- A restored `.env` that git doesn't ignore gets its rule in `info/exclude` (in a worktree, the
  common dir's) before the file exists, and Undo removes just those lines.
- The readiness states: no CLI, integration off (fixtures from real `op` versions), two
  accounts, a stored account no longer signed in, a call still waiting on Touch ID, and a stop
  pressed mid-call.
- The scan's skip list, a tracked `.env`, a folder that isn't a git repository, the state of
  each row, and a vault-only row after the project is renamed.
- Every `op_*` and `env_*` command is in `HOST_ONLY`.
- The UI gets mock-page screenshots of each setup step and of the ready table.

## Open question for DROdio
"Get it working in Yoke" can mean two things:
1. Back up and restore `.env` files to a vault you choose (what Sparkle built, and this design).
   This sends their contents to your 1Password account, so it needs your OK as a new kind of
   data leaving the Mac. Recommended.
2. Agents read secrets straight from a vault. That needs a service account per vault, which only
   you can create in 1Password, and it would be its own design.

## Addendum: what 1Password Environments covers (checked 2026-12-13)
Sources: 1Password's developer docs. developer.1password.com/docs/environments/ now redirects
(301) to www.1password.dev/environments/. The pages read were that page, its `local-env-file`
and `programmatic-access` pages, and www.1password.dev/cli/manage-environments. The `op` on this Mac is 2.35.0, which has no
`environment` command (`op environment --help`: unknown command), so nothing below was run
against an account. Homebrew offers 2.43.0.

What Environments does:
- An Environment holds one project's or stage's variables, separate from vault items. In the
  desktop app, Developer > View Environments > Import .env file loads an existing file.
- On a Mac or Linux device, the app can mount an Environment as a local `.env` file. Up to 25 can
  be mounted per device. The contents go to the reading process through a named pipe and are
  never stored on disk. The first read asks the person to Authorize, and access lasts until
  1Password locks. Readers aren't told apart, concurrent reads aren't supported, and file
  watchers such as Vite can loop on the pipe.
- `op run --environment <id> -- <command>` (op 2.41+) gives a process the variables without a
  file. `op environment …` and `op environment secret …` (op 2.43+) create, list, edit and delete
  Environments and their variables. The docs describe no CLI import of a `.env` file.
- An Owner or Administrator must turn on the Environments policy in the admin console.
- Version history isn't mentioned. The docs say only that a deleted Environment can't be
  restored.

Against this design:
- **Restore on a new Mac: covered, where Environments is turned on** (see Reach). A person who
  keeps a project's variables in an Environment and mounts it at the project's `.env` path has
  them on any Mac without the file ever being written to disk. This design's restore writes the
  file.
- **Backup of files already on the Mac: partly covered.** Import is a manual step in the app,
  one file at a time. Yoke could import through the CLI only by setting each variable with
  `op environment secret create`, which needs op 2.43 and the admin policy.
- **Undo: not covered.** Without a documented version history, an import over an existing
  Environment can't be undone. A Document item keeps its earlier versions in 1Password.
  yoke-b5rx checks whether `op` can fetch them. If it can't, the design's own fallback holds:
  Undo says "Open in 1Password to restore the earlier version".
- **Reach: narrower.** Environments needs the policy turned on and a recent `op`. The Document
  item design works with the `op` installed here and in any vault the person can write.

Recommendation: keep v1 as specced, with Document items, a hash and undo. Add one line to the
Settings section that points people who want their variables never stored on disk at
1Password Environments, without building on it. Revisit if `op` gains a `.env` import and
version history.

## Addendum: the `op` checks (run 2026-12-13)
Run with `op` 2.35.0 against a throwaway Document item holding dummy content, made in a vault the
check could write, then archived and permanently deleted. No real secret was read.

- **A hash on a Document item: yes, as a custom field.** `op item edit <id> 'yoke_sha256[text]=…'
  'yoke_path[text]=…'` adds both fields. `op item get --format json` returns them in `.fields`
  (type `STRING`, by label), and they survive a later `op document edit` that replaces the file.
  So the hash and the path go in `yoke_sha256` and `yoke_path` fields, not the notes.
- **The item's version changes on every write.** `op item get`'s `.version` went 1 (create), 2
  (field edit), 3 (document edit), 4 (notes edit), 5 (archive). A backup is a document write and
  then a hash write, so the version to record for Undo is the one read after the hash write.
  An edit made in the 1Password app wasn't tried, since nothing was signed in there; it bumps the
  same item version.
- **Earlier document versions through `op`: no.** `op document get` and `op item get` have no
  version option (`--version` is an unknown flag). Undo of a backup over an existing item is
  therefore "Open in 1Password to restore the earlier version", as planned.
- **An archived item is still found by id.** `op item get <id>` answers after `op item delete
  --archive`, with `.state` `ARCHIVED`, so code that checks an item still exists reads `.state`.

PR 1 notes: there is no global stop in the app yet (its design is a separate spec), so
`onepassword.rs` has its own stop gate that the global stop will call. `grok.rs` keeps its own
`op` lookup for now because a separate change removes that file.

### PR 3 notes (checked with a scratch item, then deleted)
- `op document create --format json` answers `uuid`, `createdAt`, `updatedAt` and `vaultUuid`; the
  item id is `uuid`. `op document edit` prints nothing.
- `op item edit --format json` answers the whole item, `version` included, so the version Yoke
  records for Undo comes from the same call that stores the hash.
- `op item list --tags a,b` matches items with either tag, so Yoke checks the project's tag
  itself. The list carries `tags` and `version` but no fields, so each item is read once with
  `op item get` for its `yoke_path` and `yoke_sha256`.
- git is looked for in Homebrew's folders, and `/usr/bin/git` is used only when the developer
  tools behind it are installed, because the stub opens an install dialog. With no git, a row
  says Yoke can't tell whether git would commit the file.
- The "What leaves the Mac" entry in AGENTS.md ships with the backup in this PR rather than in
  the docs PR, since that list must name everything that leaves.

### PR 4 notes (checked with a scratch item, then deleted)
- `op document get --out-file F` writes `F` with mode 0600 and refuses to replace an existing
  file unless `--force` is passed, so each restore downloads into a fresh folder and never
  passes `--force`.
- An ignore rule in a `.gitignore` beats one in `info/exclude`, so a negation such as `!.env`
  keeps a file committable even after Yoke adds its line. The restore checks with
  `git check-ignore` after adding, and stops (taking its lines out again) when the file is
  still not ignored.
- The rule names the path from the repository's top (`git rev-parse --show-prefix`), so a
  project inside a larger repository gets the right line, with glob characters escaped.
