# 1Password in Yoke: back up and restore a project's `.env` files

## Problem
Each project's secrets sit in `.env` files that exist on one Mac only. If that Mac is lost or a
folder gets wiped, the keys are lost with it, and a new machine or a fresh checkout has to be
filled in by hand. Sparkle solved this with a 1Password pane. DROdio asked for the same thing
in Yoke.

## What Sparkle built (checked against its source)
- It backs up and restores `.env*` files through **one vault the person chooses**. Agents never
  call 1Password themselves.
- It uses only the `op` CLI v2 with the 1Password desktop app's biometric integration
  (Touch ID). It uses no SDK, no Connect server and no service account.
- A setup chain names the missing step: CLI missing, then the desktop integration is off, then
  more than one account is signed in, then no vault is chosen. Once ready, it shows a table of
  every `.env*` file with its state (backed up, changed since, never backed up, only in the
  vault) and Back up N / Restore N buttons.
- **Contents never pass through the app.** `op document create/edit/get` reads and writes the
  file on disk, and the app handles paths only. The only exception is a streamed SHA-256,
  which is how "changed since" is known.
- **Restore is safe.** It downloads to a temp file beside the target and then renames it, with
  0600 permissions. Overwriting a file that differs needs an explicit choice. A vault item's
  title is untrusted, so it is checked to stay inside the project. A file is written only once
  git ignores it.
- Errors redact home paths and never quote `op`'s output for a command that can return a
  secret.

## What Yoke already has
- `grok.rs` reads an xAI key from the 1Password item `xAI API key (Yoke)` in a vault named
  Yoke, through `op item get`. It finds `op` at the Homebrew or installer path and uses a fixed
  timeout. The Keychain comes first.
- `HOST_ONLY` in `lib.rs` lists the commands a room guest may never run. A test checks every
  command is in exactly one of `HOST_ONLY` and `GUEST_SAFE`.
- Kitchen cooks inherit the kitchen's environment and read `.env` from their folder. Cooks
  that need a vault use a vault-scoped service-account wrapper such as `yoke-op`. Yoke doesn't
  manage that wrapper.

## Design (v1)
v1 covers the host's Mac and local projects only.

The code is written fresh from this design and the behaviour above, not copied from Sparkle, so
no Sparkle code needs porting approval or attribution.

### 1. `src-tauri/src/onepassword.rs`
- **Readiness** has four states: `cli_missing`, `integration_off`, `account_ambiguous` and
  `ready`. The probe is one `op account list --format json` with a 10 s limit. "Integration
  off" is recognised from its error text, and the account list rides on the same answer, so
  each check costs one possible Touch ID prompt.
- **One chokepoint runs every call** (`run_op`). It adds `--account <user_uuid>`, applies a
  20 s limit and a fixed `PATH`, and builds each argv in a small `*_argv` function. `op_path`
  moves here from `grok.rs`, and Grok calls it here.
- **Calls:**
  - `op vault list`
  - `op item list --vault V --tags yoke-env`
  - `op document create <path> --title <project>/<rel path> --vault V --tags yoke-env`
  - `op document edit` (to replace an existing backup)
  - `op item edit` for a `yoke_sha256` field
  - `op document get --out-file <tmp>`
- **Scan:** `.env` and `.env.*` in the project folder and one level of subfolders. It skips
  `node_modules`, `.git`, `target` and `dist`, and skips `.env.example` and other files a
  tracked template names. Only files git ignores are listed. A tracked `.env` is reported
  with a warning, never backed up.
- **Restore:** a temp file beside the target, then a rename, with 0600 permissions. A
  differing file needs `overwrite: true`. The title path must stay inside the project. The
  restored path must be ignored by git, and if it isn't, a rule is added to
  `.git/info/exclude` first.
- **Errors** name the step and the file's path relative to the project. They carry no home
  path and never contain `op`'s stdout for `document get` or `item get`.
- **Settings:** `account_id` and `vault_id` are machine-wide in Yoke's store and never per
  project, so a repository can't redirect where secrets go. Nothing is chosen automatically:
  with no vault set, nothing is written.

### 2. Commands, all in `HOST_ONLY`
- `op_status` returns the readiness state, the accounts when there is more than one, and the
  chosen account and vault.
- `op_vaults` lists the vaults.
- `op_choose` sets the account and vault. It is logged and can be undone, by choosing again
  or choosing none.
- `env_list` takes a project and returns rows of relative path and state.
- `env_backup` takes a project and paths, and returns the count done and failures by path.
- `env_restore` takes a project, paths and `overwrite`, and returns the same.

Each backup and restore writes a line to the app log with the project, the count and the
outcome. Contents and absolute paths are never logged. Undo for a restore is the
`.yoke-replaced` copy it keeps of a file it overwrote. Undo for a backup is the vault's own
item history.

### 3. UI: a 1Password section in Settings
- It is hidden in a guest's window.
- It walks the chain one step at a time: "Install the 1Password CLI" (a link, since Yoke
  doesn't install it), "Turn on Integrate with 1Password CLI in the 1Password app" with a
  Check again button, then an account picker (only when more than one account is signed in),
  then a vault picker.
- Once ready, each local project gets a row with its `.env` files and their states, plus Back
  up and Restore buttons. Restoring over a different file asks first, naming the file.
- A remote (SSH) project's row says "Back up from the Mac that runs this project." v1 doesn't
  run `op` over SSH.

### 4. Not in v1
- Seeding kitchen worktrees. Cooks read the project folder's `.env`, or copy it as they
  already do.
- Agents reading a vault. They keep using a vault-scoped service-account wrapper the person
  sets up. Yoke never holds a 1Password admin credential.
- Installing the CLI from Yoke.

## Size
Estimated at about 800 Rust production lines and 550 test lines (using a fake `op` script on
`PATH`), about 300 lines of TypeScript and 150 of tests, and about 20 lines of wiring.

## Tests that pin the promises
- A fake `op` records its argv, and no argv carries file contents.
- `document get` failing with stdout that looks like a secret gives an error without that
  stdout.
- Restore with a title of `../../x` is refused, and nothing is written outside the project.
- Restore over a differing file without `overwrite` changes nothing, and with it keeps a
  `.yoke-replaced` copy.
- A restored `.env` that git doesn't ignore is added to `info/exclude` before the file exists.
- Every `op_*` and `env_*` command is in `HOST_ONLY`.

## Open question for DROdio
Does "get it working in Yoke" mean backing up and restoring `.env` files (what Sparkle built,
and this design), or agents reading secrets from a vault? This design builds the first. The
second needs a service account per vault set up in 1Password, which only the person can
create.
