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

Leave out `--features voice` for a build without voice input (see below). Add `--bundles app` to
skip the DMG; building it arranges its window through Finder, which macOS asks you to allow once.

## Signed releases

A build for other Macs is signed with a Developer ID certificate, notarized by Apple and stapled,
so Gatekeeper opens it without a warning. On your Mac, with the certificate in your keychain and a
`notarytool` keychain profile named `yoke-notary` (the script prints how to create one):

```sh
APPLE_SIGNING_IDENTITY="Developer ID Application: NAME (TEAMID)" scripts/release-local.sh [--install]
```

It builds with voice, signs, checks the signature, notarizes the DMG, staples the app and the DMG,
and checks Gatekeeper accepts both. The [Release workflow](../.github/workflows/release.yml) does the
same on a GitHub-hosted Mac, for a manual run or a `v*` tag; its secrets, listed at the top of the
file, live in the `release` environment. It never runs on pull requests.

Tests: `cd src-tauri && cargo test` (Rust) and `npm test` (UI logic). `npm run test:affected` runs only
the ones that use what you changed and leaves the rest to CI.
For the web suite, use the Node major in `.nvmrc`, which web CI also reads. With nvm,
run `nvm install` once and `nvm use` from the checkout before running `npm test`.

Use `scripts/mutation-check.sh PATCH -- COMMAND` to apply a Git patch to a temporary
checkout of the current commit and run a noninteractive test from its root. The
checkout holds only tracked files, so include any setup the test needs, such as
`npm ci`. Check that the test passes on the unpatched commit before treating a
failure as a caught mutation.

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

## CI

CI (`.github/workflows/ci.yml`) is the source of truth for the checks; if this list and CI disagree, CI wins and this file gets fixed. The Linux `web`, `relay`, `rust-fmt` (`cargo fmt --check`) and `rust-clippy-linux` (clippy with `--features dev-tools,update-e2e`, which can't see `cfg(target_os = "macos")` code or the voice feature) jobs always run. The macOS jobs never run on a PR, only in the merge queue: GitHub runs 5 macOS jobs at once on this plan, so run clippy and `npm run test:affected` yourself before queueing a Rust change. The macOS `build-and-test` legs (both Rust feature sets, and the release scripts and script tests under Apple's `/bin/bash` 3.2, as agents' Macs run them) run only when the change touches `src-tauri/`, `scripts/`, `.github/`, `.cargo/`, Cargo files, a `rust-toolchain` file (there is none: CI and agents build on rustup's floating stable, so a new clippy lint can fail one before the other), `package*.json`, or a file the Rust code embeds or the app bundles (`AGENTS.md`, `test-fixtures/`, `src/voice/voiceLog.json`, `src/limitPauseCases.json`, `src/shortcuts.json`, `NOTICE-sparkle`, `LICENSES/`) (`scripts/ci/needs-macos.sh`): a merge group compares its PR with the queue entry ahead of it (`merge_group.base_sha` is that entry's head, or main's for the first), so it runs them only when its own PR touches those paths, and a UI- or docs-only PR skips them even behind a Rust change. The macOS `app-bar-fit` check runs in a merge group that touches frontend files. The Linux `capture` job runs the screenshot captures (`scripts/screenshots/capture.mjs` and every release scene) in a merge group that touches frontend or screenshot files, so a UI change that strands one can't land; on a PR they run, without blocking, in the `App screenshots` workflow. `ci-gate` passes when every leg that should run passed. Main's caches, which merge groups restore, are warmed by `.github/workflows/cache-warm.yml` after each merge group passes CI: it rebuilds only the legs (macOS, and Linux clippy) whose cache on main is missing or stale (`scripts/ci/cache-warm-plan.sh`), and runs no tests. `gh workflow run cache-warm.yml --ref main` starts one by hand. Queue runs restore caches but do not save temporary-ref copies.

## Changelog

[yoke.is/changelog](https://yoke.is/changelog) has one plain-language entry per user-facing change on `main`. The `Changelog sync` workflow (`.github/workflows/changelog-sync.yml`) runs on every push to `main`: `scripts/changelog/build-changelog.mjs` leaves out commits yoke.is already has, records chores, CI, docs, version bumps and commits that change no product file as skips, and sends the rest to Claude Haiku (`claude-haiku-5-5`) in batches of 8, through headless Claude Code (`claude -p`) on a Claude subscription rather than an API key. The model writes a title, a summary, up to four bullets, a type (feature, enhancement, bug fix) and one to three areas, or judges the commit not user-facing. The script posts both to yoke.is, which emails subscribers about new entries: at most 10 from one run, and none for a commit more than 3 days old. An entry that contains an email address, key, file path, PR number or bead id is held back and written again on the next run. `Changelog health` runs daily and fails if a commit older than 2 hours is in neither list.

- **Secrets:** `CLAUDE_CODE_OAUTH_TOKEN` (run `claude setup-token` while signed in to the Claude subscription, then `gh secret set CLAUDE_CODE_OAUTH_TOKEN -R yoke-is/yoke` and paste it) and `CHANGELOG_TOKEN` (the same value as yoke.is's Worker secret). Without either, both workflows print a notice and stop, green. The token expires; when it does, sync runs fail and Changelog health goes red, and a fresh `claude setup-token` fixes it.
- **Backfill:** run `Changelog sync` by hand with `backfill` checked and a higher `limit`; backfilled entries are never emailed. Locally, `CHANGELOG_TOKEN=… node scripts/changelog/build-changelog.mjs --backfill --limit 400` uses the logged-in `claude` CLI.
- **Tests:** `npx vitest run scripts/changelog`.

## Voice (on-device, optional)

Voice input sits behind the cargo feature `voice` (off unless you pass `--features voice`, as the build line above does): mic capture, Silero VAD and
Parakeet transcription via [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx), all on this Mac.
The first time you use it, Yoke downloads the published model files (about 480 MB) into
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

## Worktree hygiene

`python3 scripts/worktree-cleanup.py --root /path/to/agents` prints a JSON dry run. Add
`--apply` to remove only generated artifacts that still satisfy the guards immediately before
removal. Run it from the managed workspace’s Beads and swarm context; `git`, `bd`, `kitchen`,
`gh`, `ps` and `lsof` must all work. Unknown metadata or incomplete process visibility refuses
cleanup. No process is stopped by this tool.

A linked worktree must map to a closed task and an exactly matching merged PR, be clean,
and have no active/queued ticket match or process cwd/open file beneath it. The main checkout,
locked worktrees and `.build-cache` are excluded. Legacy names without an issue match are skipped;
after verifying the task from its history, supply `--retired-worktree <name-or-path>=<issue-id>`
for that exact legacy checkout. The bound task must exist and remain closed at every recheck.
A bare path is refused, and the binding never overrides an active path-derived claim or any
other guard.

Only `src-tauri/target` and `node_modules` can be removed. Rust output becomes disposable with
its retired task; dependencies additionally require two days without changes to the checkout
or dependency tree. This does **not** assume `target` is unused merely because Cargo has an
external build directory: final binaries and bundles can still land there. Source files and
worktrees are retained, and symlink destinations are never traversed. Removal claims a directory
by renaming it, checks live ownership again, then removes that exact artifact; a failed check
restores it. JSON reports logical bytes removed, not physical disk savings (APFS clones may share
blocks).

For a headless UI check, run `python3 scripts/check-ui.py --timeout 120 -- <command> <args>`.
It starts its own Vite server on a free localhost port and passes the dev-mock URL to the
command in `YOKE_MOCK_URL`. On a Mac it first takes one of the heavy-work slots that agents share
(`scripts/slot.sh`); waiting for one doesn't count toward `--timeout`.
Its server and timed-out checker are stopped on success, failure,
timeout or interruption. A port collision fails startup; it never adopts or stops an existing
listener. Use a headless browser command, with no Yoke app windows.
The check command must close its own browser and any detached children. The wrapper does not
signal a process group after reaping its leader, because a reused group could belong to someone
else. Forced termination of the wrapper (SIGKILL) cannot run cleanup.

### Exploring project memory

Memory opens on the project: Rules, Decisions, Preferences, People and Work in flight surround its name, with factual memories in Memories. Compact titles keep the map readable; selecting one brings it to the center and shows its full text and attribution beside the map. Back retraces your path, and the project button returns to the overview. Group colors identify categories; wording-based grouping helps browsing and does not change the original record.

Use **+N more** to explore a group's remaining titles. Larger neighborhoods have Previous/Next title pages. Source-chat, attribution and task-context labels describe the recorded connections. Motion respects the system's reduced-motion setting. The timeline below remains available for the complete saved and found history.
