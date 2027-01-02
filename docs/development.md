# Developing Yoke

Building, releasing, testing and maintaining the app. Start with the [README](../README.md) if you only want to use it.

## Build and run (macOS)

Needs Rust (stable) and Node 20+. `npm install` brings the Tauri CLI, pinned to the version the
release build uses; run it as `npx tauri`.

```sh
npm install
npx tauri dev --features voice       # run with hot reload
npx tauri build --features voice     # ad-hoc signed Yoke.app and DMG under src-tauri/target/release/bundle/
```

A released Yoke's node starts agents only for the released app. A build of your own that finds one
already running on your Mac can't start agents through it: build and run with the released Yoke's
node removed (`/Applications/Yoke.app/Contents/MacOS/yoked uninstall`, after its agents end).

Leave out `--features voice` for a build without voice input (see below). Add `--bundles app` to
skip the DMG; building it arranges its window through Finder, which macOS asks you to allow once.
A release's DMG gets its window, with the picture, from `scripts/dmg_window.py`, which needs no Finder.

## Signed releases

A build for other Macs is signed with a Developer ID certificate, notarized by Apple and stapled,
so Gatekeeper opens it without a warning. On your Mac, with the certificate in your keychain and a
`notarytool` keychain profile named `yoke-notary` (the top of the script says how to create one).
macOS can't read that profile while the screen is locked, so a run with no terminal needs an App Store
Connect key instead, which the top of the script also describes:

```sh
APPLE_SIGNING_IDENTITY="Developer ID Application: NAME (TEAMID)" scripts/release-local.sh [--install]
```

It builds with voice, signs, checks the signature, notarizes the DMG, staples the app and the DMG,
and checks Gatekeeper accepts both. The [Release workflow](../.github/workflows/release.yml) does the
same on a GitHub-hosted Mac when started by hand (from a `v*` tag, it attaches the DMG to that
release's draft); a tag alone starts no run. Its secrets, listed at the top of the
file, live in the `release` environment. It never runs on pull requests.

`scripts/release-local.sh` takes the function names out of the app and keeps them in symbol files on
the Mac that built it, one `~/.yoke-release/symbols/BUILD_ID.zip` per program. They hold that Mac's
folder paths, so never attach them to a release or a pull request, and back the folder up: another
build of the same commit may not match. With PostHog's `hog` installed and `HOG_PERSONAL_API_KEY` and
`HOG_PROJECT_ID` set, the script uploads them to PostHog too, once the release is finished: each gets up
to ten minutes, and one that is slow or fails only warns. To read an address in a crash log, take
the program's build id and load address from the log's list of binary images, then:

```sh
unzip ~/.yoke-release/symbols/BUILD_ID.zip
atos -arch arm64 -o yoke.dSYM/Contents/Resources/DWARF/yoke -l LOAD_ADDRESS ADDRESS
```

For `yoked`, put `yoked` in both places. For `yoke-session`, put `yoke_session`: Cargo names its symbol
file with an underscore.

The Release workflow and your own `npx tauri build` leave the names in the app.

Tests: `cd src-tauri && cargo test` (Rust) and `npm test` (UI logic). `npm run test:affected` runs only
the ones that use what you changed and leaves the rest to CI. After a fix, `npm run test:affected -- --rust`
(or `--ui`, or `--scripts`) reruns one part of them alone.
For the web suite, use the Node major in `.nvmrc`, which web CI also reads. With nvm,
run `nvm install` once and `nvm use` from the checkout before running `npm test`.

Use `scripts/mutation-check.sh PATCH -- COMMAND` to apply a Git patch to a temporary
checkout of the current commit and run a noninteractive test from its root. The
checkout holds only tracked files, so include any setup the test needs, such as
`npm ci`. Check that the test passes on the unpatched commit before treating a
failure as a caught mutation.

To mutate the working tree itself (uncommitted work, with its warm build), use
`scripts/mutate.py FILE OLD NEW -- COMMAND`, for example
`scripts/mutate.py src/agoLogic.ts 'm < 1)' 'm < 0)' -- npx vitest run src/heldLogic.test.ts`
from the checkout's root, which ends with
`mutate: CAUGHT by: src/heldLogic.test.ts > heldSince > says how long ago it was held (src/heldLogic.test.ts:8:64)`.
It refuses unless OLD occurs exactly once in FILE (overlapping matches count), restores the
file when the command ends or the helper is interrupted (a command that ignores the
interrupt is ended after 2 seconds), keeps a copy of the original
in a temp folder until the restore is confirmed, and ends by naming the tests that went
red with their failing file:line (cargo, Vitest and Python unittest output), or by saying
the mutation survived, or that the command failed without naming a test, as a build error
does. Before it says CAUGHT it runs the command once more on the restored file: a test that
is red there too is listed as NOT PROVEN instead. It exits with the command's status, or with
4 when nothing was proven. Apply one mutation per run.

For several mutations, `scripts/mutate-list.py LIST.json -- COMMAND` still builds one at a time, but
waits for a build slot once and runs the unmutated tests once. It works in a throwaway worktree that
starts from your files as they are, uncommitted ones included, so you can go on working. From `src-tauri`:

```bash
list=$(mktemp)
cat > "$list" <<'EOF'
[{"file": "src-tauri/src/keywrap.rs", "old": "body.starts_with(ASK) || body.starts_with(WRAP)", "new": "body.starts_with(ASK)"},
 {"file": "src-tauri/src/keywrap.rs", "old": "const ASK: &str = \"keyask.k1.\";", "new": "const ASK: &str = \"keyask.k2.\";"}]
EOF
../scripts/mutate-list.py "$list" -- ../scripts/cargo-slot.sh test --lib --features dev-tools,update-e2e keywrap::
```

It ends with a line per mutation: `CAUGHT by` the tests it turned red, `SURVIVED`, `HUNG` (still going
after `--timeout` seconds, 1200 by default) or `NOT PROVEN`. Add `--cargo` when the command runs
`cargo-slot.sh` without naming it, as `time-rust-tests.sh` does. Its first Rust build starts from the
third-party crates `cargo-slot.sh` keeps and compiles the app itself, so for one or two mutations in a
warm checkout `mutate.py` can be quicker.

UI without the backend: `npm run dev`, then open http://localhost:1420/dev/mock.html.

Yoke keeps its state as plain JSON in `~/Library/Application Support/is.yoke.app/`:
`projects.json` (the sidebar), `config.json` (tool paths, your name). On first run it
creates projects from an optional `seed.json` there, or else from the swarms running
on this Mac. It reaches agents only through the `kitchen`, `bd` and `ssh` commands
already on your Mac; it holds no API keys.
A dev build (`cargo tauri dev`, `target/debug/yoke`) uses `is.yoke.app.dev/` and its own
Keychain sign-in instead, so it never touches the installed app's; `YOKE_DATA_DIR` overrides
either. The command-line checks below still act on the installed app's folder.
A dev build has no Clerk settings built in by default, so it can't sign in or join a room and says
"Sign-in isn't available yet" until it finds them. Set `YOKE_CLERK_ISSUER` and `YOKE_CLERK_CLIENT_ID`
(both public; the repo's Actions variables, `gh variable list`) when you start it, or write them
as `{"issuer": …, "client_id": …}` to `clerk.json` in the installed app's folder (or in `YOKE_DATA_DIR`).
A release build ignores `clerk.json` and signs in with the Clerk settings it was built with; the
two variables still override them.

Command-line checks (not in the app bundle) build with the `dev-tools` feature:
`cd src-tauri && cargo build --features dev-tools`. Then, to check the swarm bridge end to end,
`target/debug/yoke-roundtrip [--project NAME]` tickets each project's lead agent and prints the reply
it writes to `~/.yoke/replies/<message-id>.md`; `target/debug/yoke-chat --thread NAME [--to NAME] TEXT`
sends through a project's chat thread and waits for the answer; and `target/debug/yoke-live`
drives the agent live view (peek, brief, type).

`target/debug/yoke-roundtrip --isolated` needs no swarm and messages no one. It makes a throwaway home
with a stand-in `ssh` and `kitchen`, refuses to go on unless the app's scripts see that folder as their
home, and runs them for a ticket and its reply, an agent request and its answer, and a request to a
connected session and its answer. It exits non-zero naming the step that failed; `--keep` leaves the
folder for a look.

`target/debug/yoke-questions --project NAME [--days N]` counts, for a shared project you own, the questions
agents asked in its chat (the last 30 days by default), whom each would go to if it went to one person, and
how long each waited. It changes nothing, sends nothing to anyone and prints counts only. It refuses a project
that runs on another Mac, or whose tasks aren't in bd's embedded store in the project's own folder.

## Changelog

[yoke.is/changelog](https://yoke.is/changelog) has one plain-language entry per user-facing change on `main`. The `Changelog sync` workflow (`.github/workflows/changelog-sync.yml`) runs on every push to `main`: `scripts/changelog/build-changelog.mjs` leaves out commits yoke.is already has, records chores, CI, docs, version bumps and commits that change no product file as skips, and sends the rest to Claude Haiku (`claude-haiku-5-5`) in batches of 8, through headless Claude Code (`claude -p`) on a Claude subscription rather than an API key. The model writes a title, a summary, up to four bullets, a type (feature, enhancement, bug fix) and one to three areas, or judges the commit not user-facing. It reads the pull request's description as well as the commit, and code that nothing in the app uses yet gets no entry. The script posts both to yoke.is, which emails subscribers about new entries: at most 10 from one run, and none for a commit more than 3 days old. An entry that contains an email address, key, file path, PR number or bead id is held back and written again on the next run. `Changelog health` runs daily and fails if a commit older than 2 hours is in neither list.

- **Secrets:** `CLAUDE_CODE_OAUTH_TOKEN` (run `claude setup-token` while signed in to the Claude subscription, then `gh secret set CLAUDE_CODE_OAUTH_TOKEN -R yoke-is/yoke` and paste it) and `CHANGELOG_TOKEN` (the same value as yoke.is's Worker secret). Without either, both workflows print a notice and stop, green. The token expires; when it does, sync runs fail and Changelog health goes red, and a fresh `claude setup-token` fixes it.
- **Backfill:** run `Changelog sync` by hand with `backfill` checked and a higher `limit`; backfilled entries are never emailed. Locally, `GH_TOKEN="$(gh auth token)" CHANGELOG_TOKEN=… node scripts/changelog/build-changelog.mjs --backfill --limit 400` uses the logged-in `claude` CLI; without `GH_TOKEN`, GitHub stops answering after 60 descriptions an hour.
- **Contributors:** after the entries, `scripts/changelog/credits.mjs` tells yoke.is who shipped each one, and [yoke.is/changelog/contributors.json](https://yoke.is/changelog/contributors.json) lists it. A person is credited with a change they wrote or asked for, when their account is in the script's `PEOPLE` list. They wrote it when GitHub ties one of the PR's own commits (or a commit pushed without a PR) to their own account, as author or co-author. They asked for it when one of those commits has the line `Asked-by: ` and their account's name, or the script's `ASKED` list has its PR (for work from before commits said so); they count beside whoever wrote it, agents included. Their public id is `gh-` and their GitHub account number, never an email address. The `drodio` account's changes are credited to DROdio, including work other people's agents did from it, plus anyone else the commits name. A person and the agents they bring count as one: an agent that commits from its person's account is that person already, and a commit by an agent's own account (`AGENTS` in the script) counts for the people it names as co-authors, or else for whoever opened the PR (a co-author GitHub ties to no account doesn't count as named). A change says `unknown` when every commit is from an account on no list or tied to none, or from an agent that names no person's account, pushed without a PR or in one no person's account opened; one that such an account wrote part of names only the people who are known. Only a PR's first 100 commits are read. Commits a PR only carries from a PR that landed on `main` before it don't count for it, unless one person wrote every commit and nobody else is named: then the PR isn't read that closely. Whoever merged a PR, opened one that others wrote, or updated its branch is never credited for that. To credit someone new, add their account to `PEOPLE`: the next run goes back over every past entry.
- **Tests:** `npx vitest run scripts/changelog`.

## Comparing models and prompts

`scripts/agent-bench.mjs` replays five merged pull requests with an agent and a reviewer, and reports cost and review rounds for each one that lands: [agent-benchmark.md](agent-benchmark.md).

## Voice (on-device, optional)

Voice input sits behind the cargo feature `voice` (off unless you pass `--features voice`, as the build line above does): mic capture, Silero VAD and
Parakeet transcription via [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx), all on this Mac.
The first time you use it, Yoke downloads the published model files (about 660 MB) from Hugging Face into
`~/Library/Application Support/is.yoke.app/voice-models/` and checks their SHA-256.
Settings > Your voice records a short sample so Speak holds speech in other voices: it downloads a
30 MB speaker model (CAM++ from [3D-Speaker](https://github.com/modelscope/3D-Speaker), Apache-2.0)
and keeps the voiceprint in `voiceprint.json` next to Yoke's other data.

```sh
npx tauri build --features voice                         # Yoke.app with voice
cd src-tauri && cargo test --features voice                # unit tests
cargo test --features voice -- --ignored                   # + model tests (needs the models)
cargo run --features voice,dev-tools --bin yoke-voice-probe -- wav FILE.wav   # pipeline events as JSON
```

UI without the backend: `npm run dev`, then open http://localhost:1420/dev/voice.html (it replays
recorded pipeline events; see `dev/voice.ts` for the query parameters).

Parts of the voice code are adapted from Sparkle under the Apache License 2.0; see
[NOTICE-sparkle](../NOTICE-sparkle) and [LICENSES/Apache-2.0.txt](../LICENSES/Apache-2.0.txt). Each such
file says so in its header. The agent adapters (`src-tauri/src/adapters/`) are adapted from the open-source
swarm runtime under the same license, and their notice is beside Sparkle's.

## Testing that a secret in the environment stays out

To check that code never writes out what is in its environment, plant a made-up secret in a child process, not in the test run's own environment: that is shared with every test running beside it. The parent test starts the same test binary again, with the secret set only there, and asks for one ignored test by its full name. Then it checks that exactly one test ran, since a name that matches nothing also exits 0.

```rust
#[cfg(test)]
mod tests {
    use std::process::Command;

    /// Stands in for the code under test.
    fn report() -> String {
        format!("{} settings read", std::env::vars_os().count())
    }

    #[test]
    fn a_secret_in_the_environment_stays_out_of_the_report() {
        let child = Command::new(std::env::current_exe().unwrap())
            .args(["tests::report_probe", "--exact", "--ignored"])
            .env("EXAMPLE_CANARY", "zqxv_made_up_secret")
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&child.stdout);
        assert!(child.status.success(), "{said}");
        assert!(said.contains("test result: ok. 1 passed;"), "the probe didn't run: {said}");
        assert!(std::env::var_os("EXAMPLE_CANARY").is_none());
    }

    #[test]
    #[ignore = "run in a child by the test above, with a planted secret"]
    fn report_probe() {
        assert_eq!(std::env::var("EXAMPLE_CANARY").unwrap(), "zqxv_made_up_secret");
        assert!(!report().contains("zqxv_made_up_secret"));
    }
}
```

To try it, save it as `canary.rs` and run `rustc --edition 2021 --test canary.rs && ./canary`. In the app, the test's full name includes its module, such as `repair_context::tests::…`. `src-tauri/src/repair_context.rs` does this for the documents a repair agent reads: `private_environment_logs_tickets_project_and_settings_reach_neither_file` starts `repair_context_environment_probe`, which also plants made-up secrets in logs, tickets and settings.

## Worktree hygiene

`python3 scripts/worktree-cleanup.py --root /path/to/agents` prints a JSON dry run. Add
`--apply --manifest FILE` to remove only generated artifacts that still satisfy the guards immediately
before removal. FILE gets a line before and after each removal, and nothing is removed when it can't
be written. One run removes at most 20 artifacts (`--most N`). Run it from the managed workspace’s Beads and swarm context; `git`, `bd`, `kitchen`,
`gh`, `ps` and `lsof` must all work. Unknown metadata or incomplete process visibility refuses
cleanup. No process is stopped by this tool.

A linked worktree must map to a closed task and an exactly matching merged PR, be clean,
and have no active/queued ticket match or process cwd/open file beneath it. The main checkout,
locked worktrees and `.build-cache` are excluded. Legacy names without an issue match are skipped;
after verifying the task from its history, supply `--retired-worktree <name-or-path>=<issue-id>`
for that exact legacy checkout. The bound task must exist and remain closed at every recheck.
A bare path is refused, and the binding never overrides an active path-derived claim or any
other guard.

Only `src-tauri/target` and `node_modules` can be removed, and each only when it holds the file its
tool leaves there (`CACHEDIR.TAG`, `.package-lock.json`): being ignored by git doesn't show that a
directory can be rebuilt. Rust output becomes disposable with
its retired task; dependencies additionally require two days without changes to the checkout
or dependency tree. This does **not** assume `target` is unused merely because Cargo has an
external build directory: final binaries and bundles can still land there. Source files and
worktrees are retained, and symlink destinations are never traversed. Removal claims a directory
by renaming it, checks live ownership again, then removes that exact artifact; a failed check
restores it. JSON reports logical bytes removed, which can be more than the disk gains (APFS clones may
share blocks), and, after `--apply`, the free disk before and after.

The app runs the same script by itself once a day ([docs/build-cleanup.md](build-cleanup.md)), with
`--project FOLDER` in place of `--root`: it looks in every checkout the project's agents work in, and
a worktree belongs to every task the commits it adds to its base branch cite, whatever its name. All
of them must be closed, and each must be in the project's tracker or one in a folder beside it. With
`--apply`, `--project` also needs `--only WORKTREE`.

For a headless UI check, run `python3 scripts/check-ui.py --timeout 120 -- <command> <args>`.
It starts its own Vite server on a free localhost port and passes the dev-mock URL to the
command in `YOKE_MOCK_URL`. On a Mac it first takes one of the heavy-work slots that agents share
(`scripts/slot.sh`); waiting for one doesn't count toward `--timeout`.
Its server and timed-out checker are stopped on success, failure,
timeout or interruption. If source files change while a check runs, Vite reloads its page: a check that
doesn't pass then ends in `INVALID RUN`, exit status 75, which names the files. Run it again. A port collision fails startup; it never adopts or stops an existing
listener. Use a headless browser command, with no Yoke app windows.
The check command must close its own browser and any detached children. The wrapper does not
signal a process group after reaping its leader, because a reused group could belong to someone
else. Forced termination of the wrapper (SIGKILL) cannot run cleanup.

### Exploring project memory

**Timeline | Graph**, beside the page's name, shows one view at a time. Timeline is first: every saved and found memory, newest first. Graph puts Rules, Decisions, Preferences, People and Memories around the project's name; wording-based grouping helps browsing and does not change the original record. Either way, selecting a memory shows its full text and attribution in a panel beside the view, and closing the panel returns to where you were. **Everyone** narrows both views to who created a memory, and **All kinds** to one kind. Tasks, and finds that ask for work, are the Board's and don't show here.

Coming back to Memory shows what it had and refreshes behind it. In Graph, use **+N more** to explore a group's remaining titles; larger neighborhoods have Previous/Next title pages. Motion respects the system's reduced-motion setting.
