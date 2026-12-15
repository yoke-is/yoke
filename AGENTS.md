# Yoke

Yoke is the open-source multiplayer harness: a team of people and a swarm of agents working together from a Mac. Swarm scale, human focus. The scarce resource is human attention, not compute. Every change should spend less of it.

<!-- Maintainers: keep this file under 150 lines. Add a line only when an agent makes the same mistake twice; prune every 6 months. Claude Code reads it through CLAUDE.md's @AGENTS.md import; Codex and Gemini read it directly. Review rules live in REVIEW.md, build details in docs/development.md. -->

## Commands
- Install: `npm ci` (needs Rust stable, Node 20+)
- UI without the backend: `npm run dev`, then open `http://localhost:1420/dev/mock.html`. Agents use `python3 scripts/check-ui.py -- <headless check>` instead: it starts Vite on a free port and passes the mock page's full address (`http://127.0.0.1:PORT/dev/mock.html`) in `YOKE_MOCK_URL`, because port 1420 may be another agent's server. Append only a `?query` to it: adding `/dev/mock.html` again loads the app without the mock, and every command fails. The check gets 120 s; give a longer one `--timeout SECONDS` before the `--`. After `page.goto`, wait for `html[data-mock-ready]` before calling into the app (`setView`, `setMode`): goto returns before the mock answers commands, and views opened earlier show their error state
- Browsers for headless checks: launch the Chromium (and WebKit) builds the pinned `playwright-core` expects. Install them with `npx playwright-core install chromium webkit` (`npx playwright install` fetches the latest Playwright's builds instead); check-ui warns when Chromium is missing. Don't point `CHROME` or `CHROME_PATH` at another revision in the shared cache: any install can prune it mid-run. Keep the check script inside the repo (`dev/` or `scripts/`): Node resolves `playwright-core` from the script's own folder, and ESM ignores `NODE_PATH`
- UI build (typecheck + bundle): `npm run build`
- UI tests: `npm test`
- Rust tests: `cd src-tauri && ../scripts/cargo-slot.sh test --features dev-tools,update-e2e`
- Format: `cd src-tauri && cargo fmt --check`
- Lint: `cd src-tauri && ../scripts/cargo-slot.sh clippy --all-targets --features dev-tools,update-e2e -- -D warnings`
- Voice code: the same test and clippy lines with `--features voice,dev-tools`
- Cargo builds on a Mac many agents share: run cargo build, check, test and clippy through `scripts/cargo-slot.sh` in place of `cargo`. It allows 2 cargo builds at once machine-wide (`YOKE_CARGO_SLOTS`), gives each 4 jobs and 4 test threads, notes when load passed the core count, and never blocks for good. On CI it runs cargo unchanged. While iterating, run the narrow test you're working on; run the full suite once before the PR.
- Other heavy work on a shared Mac: run it through `scripts/slot.sh -- <command>` (`npm run build`, headless browsers), which allows about cores ÷ 3 at once machine-wide and never blocks for good. `npm test` takes a slot by itself.
- Release-script tests: `bash scripts/tests/<name>.test.sh` (`ci.yml` runs each `*.test.sh` there by name, and `ci-triggers.test.sh` fails when one is missing; the `test_*.py` suites run through Vitest wrappers in `scripts/*.test.ts`)
- Changelog script tests: `npx vitest run scripts/changelog`
- Against real agents: `cd src-tauri && cargo build --features dev-tools`, then `target/debug/yoke-roundtrip [--project NAME]`, `target/debug/yoke-chat --thread NAME [--to NAME] TEXT`, `target/debug/yoke-live`
- Run the app (people only): `npx tauri dev --features voice`. Agents never launch the app on someone's Mac (`tauri dev`, `target/debug/yoke`, `open Yoke.app`): it puts a window over theirs. In Claude Code `scripts/no-app-window.sh` refuses it.

CI (`.github/workflows/ci.yml`) is the source of truth for the checks; if this list and CI disagree, CI wins and this file gets fixed. The Linux `web` and `relay` jobs always run. The macOS `build-and-test` legs (both Rust feature sets and release scripts) run only when the change touches `src-tauri/`, `scripts/`, `.github/`, `.cargo/`, Cargo files, a `rust-toolchain` file (there is none: CI and agents build on rustup's floating stable, so a new clippy lint can fail one before the other), `package*.json`, or a file the Rust code embeds or the app bundles (`AGENTS.md`, `test-fixtures/`, `src/voice/voiceLog.json`, `src/shortcuts.json`, `NOTICE-sparkle`, `LICENSES/`) (`scripts/ci/needs-macos.sh`): on such a PR before it queues, so Rust errors show on the PR, and again in its merge group. A merge group runs them when any PR in it touches those paths; a UI- or docs-only group skips them. `ci-gate` passes when every leg that should run passed. Main's caches, which merge groups restore, are warmed by `.github/workflows/cache-warm.yml` after each merge group passes CI: it rebuilds only the macOS legs whose cache on main is missing or stale (`scripts/ci/cache-warm-plan.sh`), and runs no tests. `gh workflow run cache-warm.yml --ref main` starts one by hand. Queue runs restore caches but do not save temporary-ref copies.

## Definition of done
A task is not done until you have run the checks for what you touched and pasted the command and its result into your report. "Tests pass" without output is not evidence. If you could not run a check, say so and why.
- Rust change: cargo test, fmt and clippy, as above
- UI logic change: `npm run build` and `npm test`
- UI visual change: open it in the mock page in a headless browser, take a screenshot, and describe what you saw
- Anything calling `kitchen`, `bd` or `ssh`: run `yoke-roundtrip` against a local swarm, if you have one
- A bug fix comes with a test that fails without the fix

## How we work
- Brainstorm, plan, test first, implement, review.
- Maintainers track work in beads (`bd`); start with `bd ready`. Turn an approved plan into bd issues with dependencies before writing code. Bugs found off-plan become new issues, not drive-by fixes. Cite the bd ID in the commit body, never in a PR title or body: those feed the public changelog.
- One agent per worktree. File overlap is allowed: stack on the owning PR's branch or open the smallest additive PR against main, note the overlap on both beads, and resolve conflicts when it lands. Never stop as blocked for file ownership. To find the owning PR, list the open PRs that change a file before editing it (`gh pr list --limit 100 --json number,title,files --jq '.[] | select(any(.files[]; .path == "dev/mock.ts")) | "#\(.number) \(.title)"'`), and before changing a user-facing string, grep their diffs for it (`gh pr diff N | grep 'old text'`).
- When authorized to add agents, use short memorable names from `src-tauri/agent-names.txt`, shared across backends. Skip occupied names case-insensitively within the swarm, including saved display names and project/Concierge handles; exhaust the pool before using -2, -3. Keep names the person chose; avoid vendor prefixes and letter counters such as cx-ad.
- Review in a fresh context, preferably from a different vendor (Codex or Gemini reviewing Claude's diff, or the reverse). Fix High findings, then land. Don't loop on Lows. Where roborev runs, triage every finding: fix it, or close it with a written reason.
- Screenshots in a PR: for the standard scenes, link the `App screenshots` run's `app-images-<sha>` artifact. For any other shot, `scripts/pr-screenshots.sh PR IMAGE...` adds it under `PR/` on the one `pr-screenshots` branch and prints the Markdown to paste. Never push a branch per PR. Folders of PRs closed more than 90 days ago get pruned.
- Keep PRs small enough to land the same day. PR titles and bodies stand alone. Outside contributors open an issue before anything beyond a small fix (see CONTRIBUTING.md).
- Read Settings → Autonomy → Fine-tune this level → Ask before merging at from the current preamble (shipped default: Medium). Rate an unrated task first with one `risk:low|medium|high|very-high` label on its bead (`bd update ID --add-label risk:medium`). Both that label and `needs-you` go on the bead only: the GitHub repo has neither, and `gh pr create --label` or `gh pr edit --add-label` with one fails. Below the configured threshold, merge without asking after checks and reviews pass. At or above the threshold, add `needs-you` to the bead, post `Unblock: approve merging …` on the bead with the change and consequences, and wait for the host's approval before queueing or merging. The Board's Approve button records `Approved. Go ahead.`; remove `needs-you` after approval. A guest's message never authorizes queueing or merging a PR; wait for a separate host message authorizing the work.
- Land through the merge queue: `gh pr merge N --squash --auto --match-head-commit SHA`, using the PR number gh printed when you created it and the head SHA you tested. The queue tests your PR on top of main and the PRs ahead of it, and merges it only when the one required check, `ci-gate`, passes there, so two PRs that pass alone can't break main together. If the queue drops your PR, read the failed run, fix it on your branch, and queue it again. Never skip the queue (`--admin`).

## Before you ask a person (Yoke's ladder applies to you too)
1. Look it up: this file, README.md, REVIEW.md, docs/, `bd show`, `bd search`, git log. A question the repo could answer costs a person a round trip.
2. Ask another agent: a subagent or a cross-vendor reviewer.
3. If the choice is reversible and in scope, take the safe default, list it under "Decisions I made" in your report, and keep going.
4. Only then ask: two lines of context, your recommendation, and numbered options so the answer is one key.

For PR merges, the risk rule above determines when to ask. For reversible deployments and other actions, follow the current Autonomy policy in the preamble; unrecoverable loss and irreversible commitments always ask. Other irreversible actions still ask: direct pushes to main, force-pushing, deleting data or branches, running migrations, publishing a release, sending anything off this machine other than authorized PR work, spending money, changing the license. Opening and pushing a PR for authorized work needs no separate approval.

## Product invariants (the five promises are code, not copy)
- Merges at or above the configured approval threshold and other irreversible actions ask; lower-risk PR merges follow the rule above.
- Every question to a person arrives with context, a recommendation, and a one-key answer.
- Anything done on a person's behalf is logged and undoable. A new action ships with its log entry and its undo in the same PR.
- One key stops everything: every agent, schedule and connection. Anything long-running must honor the global stop.
- A person's data stays on their Mac in plain files they can read (`~/Library/Application Support/is.yoke.app/`, `~/.yoke/`). What leaves the Mac is listed below, and nothing else does.

## What leaves the Mac, and how
<!-- One blank line between these bullets: git then merges edits to neighbouring bullets cleanly. -->
- **Sign-in:** Clerk, via OAuth with PKCE in the system browser (`src-tauri/src/auth.rs`). The refresh token lives in the macOS Keychain, the access token only in memory. Nothing prints a token, and no error carries one. Delete account (in the person menu) asks the relay, with that access token, to purge the person's Memory at Sparkle, take down their preview sites and forget the relay's deploy records for them (keeping only a flag that refuses further deploys on their id), and then delete their Clerk user.

- **Rooms:** the relay is a Cloudflare Worker with one Durable Object per room (`relay-staging.yoke.is` until it is reviewed for yoke.is; `YOKE_RELAY` overrides). It carries sealed frames only (`src-tauri/src/seal.rs`): the room key travels in the invite link's fragment and never reaches the relay. So does the project's display name (`&n=`), which the join page shows to whoever opens the link. A reusable secret link (one per role, until the host revokes it) keeps its secret in the room's file on the Mac so it can be shown again; each one made or revoked is a line in `room-links.jsonl`, never with the link itself (`src-tauri/src/rooms.rs`). An admitted Owner guest can see, make and revoke those links too: their Yoke asks the host's app over the room, sealed, and the host's app does it with the host's own sign-in, answers sealed with a key only that guest holds, and names the guest in that line (`src-tauri/src/room.rs`). The same way, an admitted Owner can steer one of the project's agents: their one line travels sealed to the host's app, which checks their role, refuses while it holds guests' messages for approval or the agent is at a question, types it into that agent on the host's Mac, records the guest as its author in the thread and in `room-owner-actions.jsonl`, and answers sealed. The relay never talks to the swarm runtime.

- **Email invites:** when the host types an address and presses Email invite, Yoke opens a new message in the host's own mail app, addressed to that person, with the project's name, the role and a single-use invite link; the host reads it and sends it from their own account. The address never reaches the relay or any Yoke server. The room key in the link's fragment goes with the message, so the host's and the recipient's mail providers can read it, as they could a copied link pasted into an email (`room_invite_email` in `src-tauri/src/lib.rs`, `src-tauri/src/links.rs`).

- **iPhone push registration:** after notification permission, the phone sends its APNs device token, system device name and sandbox/production environment to its paired control room's authenticated relay device registry (`src-tauri-ios/src/push.rs`). These routing fields are outside sealed chat frames; no chat text or room key goes with them. Only the returned registry id, its destination and the registering account's Clerk id are kept in the phone's Keychain. Unpair, sign-out and the first launch after reinstalling the app revoke the registration (a reinstall also forgets the pairing and sign-in); one that fails offline stays queued in the Keychain and is retried with the same account's sign-in.

- **Report a problem:** a ticket to yoke.is/support, with diagnostics the person sees before sending.

- **Memory:** a project's chat lines (from its latest 300, with who said each, including the agents' requests, final replies, and the tickets and reports Yoke records from the swarm, at most 100 of those; never progress notes or roster notes) go to Sparkle's API (`api.sparkle.ai`) only for projects the host ticks in Settings, and only while AI is enabled. A project ticked before the agents' conversations with each other were sent (their requests, replies, tickets and reports) sends its chat without them until the host allows them, once, in Memory. Before each request the Mac asks the relay for a funded credit allowance and gets back a two-minute, narrowly scoped Sparkle key that is held only in memory; the relay receives the requested seconds and usage counts, never chat (`src-tauri/src/memory_credits.rs`, `src-tauri/src/sparkle.rs`, `src-tauri/src/sparkle_live.rs`). When the relay issues no funded key, a Sparkle key the host saved in an earlier version is used instead, from the Keychain, and Memory says so; it stays until the host removes it in Settings. Each line goes once, as a turn of the project's live Sparkle conversation, when someone opens Memory; Yoke reads that conversation's stream for what Sparkle finds. What comes back is kept in `memory/<project>.json`, under `memory-accounts/<user id>/` for whoever is signed in, whichever key read it; unticking deletes that file for everyone on the Mac. Sparkle keeps what it was sent.

- **Read-aloud charges:** speech is made on the Mac by its own voices, and no reply text leaves it. Before a reply starts playing, the Mac sends the relay that reply's spoken length (a character count) and a fresh operation id with the signed-in person's access token, and the relay debits their credits; it refuses at zero, and the reply is not spoken (`src-tauri/src/speech_meter.rs`, `relay/src/speech.ts`).

- **Preview deploys:** only when the person presses Deploy preview in a local project's Deploy tab, the files of its built static site (`dist/`, `build/`, `out/`, `public/` or, unless it is a code project, the project folder, whichever first holds `index.html`; never hidden files other than `.well-known`, `node_modules`, links, source maps, files named as keys or secrets, or folders named `secrets`, `credentials`, `.ssh` or `.aws`; at most 2,000 files and 10 MB) go with the signed-in person's access token to the relay, which publishes them on Cloudflare at a public `workers.dev` preview address marked `noindex`. The project's Yoke id names the preview; nothing else about the project goes with it. For its quotas (20 deploys a day, 10 live previews) the relay keeps, per person, the day's deploy count and the ids of their live projects. Each live preview costs 5 credits for each 30 days it is up: for that the relay keeps, per preview, the person's id, the project id, how many periods were paid and until when, and debits their credits; when they can't pay it replaces the site with a paused page. Opening a local project's Deploy tab, or pressing Refresh there, asks the relay with the person's access token and the project's Yoke id for that preview's state, paid-until day and price (not while everything is stopped). When the relay's operator has turned on scanning, the relay also asks Cloudflare's URL Scanner to scan each new preview address, unlisted. Roll back asks the relay to point the preview back at the upload before; no files are sent. Take down asks the relay to delete it. Each deploy, rollback, takedown and refusal is logged in `deploys.jsonl`, with the signed-in person's name and the project's commit, which stay on the Mac (`src-tauri/src/site_deploy.rs`, `relay/src/deploy.ts`). After each deploy or rollback that goes through, when the Mac has Google Chrome, Chromium, Microsoft Edge or Brave, Yoke opens the preview's public address (only an https address that doesn't name this Mac or its network) once in that browser, headless, with a fresh empty profile (none of the person's cookies or sign-ins), to screenshot it; the page loads as it would for any visitor, including whatever services it calls, and the browser itself may contact its maker's services. The screenshot stays on the Mac in `thumbnails/` beside the log and is deleted on Take down; no screenshot starts while everything is stopped, and Stop ends one in flight. Listing the products asks the relay for each preview's state with the same read the Deploy tab makes (not while everything is stopped) (`src-tauri/src/products.rs`).

- **Starter CI:** only when the person presses Add CI in a project's Deploy tab, sees the whole workflow file, and then presses Open pull request, Yoke uses that Mac's own `gh` sign-in to create the branch `yoke/starter-ci` in the project's GitHub.com repo (its `origin`), add `.github/workflows/yoke-ci.yml` there, and open a pull request; nothing reaches the default branch until the person merges it. The file is generated from which build files the project has (`package.json` scripts, `Cargo.toml`, `Package.swift`, `go.mod`, `pyproject.toml`) and holds no project data. It runs on GitHub's runners on the person's own Actions minutes. Close pull request is the undo (it closes the pull request and deletes the branch, unless someone pushed their own commit to it, which stays). Each attempt is logged in `starter-ci.jsonl` (`src-tauri/src/starter_ci.rs`). Opening the Deploy tab also reads the repo with that `gh` sign-in, read-only: whether the default branch already has the workflow file, and whether Yoke's pull request was merged or closed on GitHub.

- **1Password backup:** a local project's `.env` files go to the host's own 1Password account, to the one vault the host chose in Settings, and only when the host presses Back up on a file (`src-tauri/src/envbackup.rs`). Each file becomes a Document item with its path in the project, its SHA-256, the project's name and Yoke's id for the project (in the title and a tag); nothing else about the project goes with it. Every call is the `op` CLI on this Mac, run on the host's own 1Password sign-in. Agents never read a vault through Yoke.

- **Worker setup:** opening it browses the local network for SSH services with macOS's `dns-sd` for a few seconds (multicast DNS queries only), to list the person's other Macs by name (`nearby.rs`). An explicit host action runs bootstrap commands over the existing SSH bridge on the selected worker. That worker downloads Node.js, rustup and the official Codex npm package; Codex device sign-in contacts OpenAI from the worker. Credentials remain there. Only a device code, readiness facts and, while the person browses for the project folder, folder names return to the main Mac (`worker.rs`).

- **Plow:** a task or message addressed to a configured Plow alias goes through this Mac's Plow agent line to that chat's participants, who may include other people or agents (`src-tauri/src/bots.rs`). The Concierge may hand off project work on its own through Yoke's outbox. Yoke records its text, destination and attempt before sending and records the outcome in the project thread. Attempts are never automatically retried; delivered messages cannot be recalled. Yoke does not read Plow's credential. When the host enables Away (manually or by the configured unanswered-feedback timer), Yoke also copies human-facing agent feedback and embedded raster screenshots to the selected private owner chat. Routing changes and copy attempts are recorded in presence-actions.jsonl and presence.json; Here and global Stop prevent new copies. Uncertain sends are not automatically retried.

- **Library:** nothing leaves the Mac. A project's Library is kept on the host Mac in plain files: `library/<project id>/items.json` lists the items (title, kind, media type, size, the start of pasted text or a link's address, who added it and when) and `library/<project id>/files/<item id>.<ext>` holds each file, pasted text or voice recording, written only when the host adds one in the Library page (upload, paste, URL or Record audio, which uses the Mac's microphone only while recording). A link is stored as its address; nothing is fetched. Remove keeps the item's file for a day so Undo can bring it back; the next change after that deletes it. The Library page reads these files back to list and preview the items (`src-tauri/src/library.rs`). Guests don't see a project's Library.

- **Page previews:** only when the person presses Load live page, the named website is loaded in an isolated frame. The page can contact its normal services. A snapshot stays local; Yoke never proxies a host's localhost for a guest. Stop closes live frames and Resume does not reopen them (`src-tauri/src/page_preview.rs`).

- **Weekly instruction review:** the scheduled helper searches `api.exa.ai` with one fixed public best-practice query and the host's Exa key, read once per scan from their Yoke vault through `yoke-op`. Private instructions stay local; the key is never persisted or shown. Without the key, research does not run. Recommendations appear for individual acceptance in Settings; none apply automatically.

- **Claude monthly spend:** for each signed-in Claude account, Yoke asks `api.anthropic.com/api/oauth/usage`, the address Claude Code's `/usage` screen reads, with that account's own sign-in, for its monthly spend cap (`extra_usage`), so the limit banner can warn before the cap pauses its agents and the limit watcher doesn't move agents onto an account whose cap is full (`src-tauri/src/spend.rs`). It asks at most once every 5 minutes per account and never while global Stop is on. The token is read from the login Keychain for that one request: Claude Code's live access token for the account's folder (never refreshed, so Claude Code's login is left as it was), or the token Yoke filed for an account signed in from Add agent. It is held only in memory, never logged, stored or shown. The reply's use of the cap is kept in memory; a failed or unrecognized reply shows as unknown. Nothing else is sent, and it is not a model call.

- **GitHub PR state:** rendered PR references send only their repository and number to github.com through this Mac's existing `gh` login (`src-tauri/src/pull_requests.rs`). Shorthand uses the project's GitHub origin; the host alone performs these read-only queries. Chat bodies and credentials are never sent as query fields. New reads pause while everything is stopped.

- **Deploy discovery:** opening a project's Deploy tab, or pressing Refresh there, reads its GitHub.com repository through the `gh` login on the Mac that holds the project: recent releases, deployments, environments, workflows, the default branch's check runs and statuses, open pull requests, and the check runs and statuses of the commit the project folder has checked out. Only the repository's name and that commit's SHA go with the requests; they change nothing on GitHub (`src-tauri/src/deploy.rs`).

- **Updates:** the app checks this repo's GitHub releases (`latest.json`). The changelog is built in CI, not in the app.

- **Knightwatch CLI:** when the host installs it, Yoke downloads one pinned release file of `plow-pbc/knightwatch-reviewer` from GitHub into `tools/knightwatch/` in its data folder and keeps it only if its size and SHA-256 match the pin (`src-tauri/src/knightwatch_setup.rs`). Nothing is sent with the request. Its setup check runs `gh`, `kitchen`, `claude` and `codex` status commands on this Mac and reads Claude Code's folder trust from `~/.claude.json`. Once the CLI is installed, for each local project set to Automatic (the default) whose `origin` is on GitHub.com, Yoke reads the open PRs with `gh` about once a minute. Once that check passes, it reviews each new head once, oldest PR first and one review at a time, by running the CLI with `--no-post` in the person's login shell. In an Automatic or On request project, the host can also press Review now on an open PR in the Deploy tab; that review runs the same way, ahead of the automatic ones, and opening the tab reads the open PRs with `gh`. Off refuses it. The CLI reviews on the person's own Claude Code and Codex sign-ins and keeps its verdicts in `~/.knightwatch/`. The queue is kept in `knightwatch-queue.json`; global Stop and quitting Yoke end the review in flight, and Stop starts nothing until Resume (`src-tauri/src/knightwatch_runner.rs`).

- No telemetry. A new hosted piece, or a new kind of data sent to an existing one, needs a person's approval first.

## Human feedback
- Put replies, progress, questions and screenshots in Yoke's reply/outbox files. The human owns Here/Away; agents never edit its settings or send a separate iMessage copy. Away copies go through the configured private owner chat via Plow, with raster screenshots attached. Here and global Stop prevent new copies; sent iMessages cannot be recalled.

## Hard boundaries
- Agents coordinate through Yoke agent chat, never over Plow or iMessage. Plow carries only the configured external agents the Concierge's preamble names, and only through Yoke's outbox. Submit the marked JSON outbox request described in the Yoke preamble to reach a configured Concierge over the existing local/SSH bridge. Use the supplied reply file to answer, and preserve human standing instructions. Replace `PROJECT_ID` with the sending project id from your preamble, `YOUR_ROSTER_NAME` with your roster name, and the JSON text with your request (keep valid JSON). Run:
```sh
(
  set -eu
  outbox="$HOME/.yoke/outbox/PROJECT_ID"
  mkdir -p "$outbox"
  request=$(mktemp "$outbox/agent.tmp.XXXXXXXX")
  cat > "$request" <<'YOKE_AGENT_JSON'
<!-- yoke:agent-chat -->
{"from":"YOUR_ROSTER_NAME","text":"@AP your request"}
YOKE_AGENT_JSON
  mv -f "$request" "$request.md"
)
```

- Yoke is a viewer and a messenger. Agents run through the `kitchen`, `bd` and `ssh` CLIs already on the Mac, on the user's own agent logins. Outside the explicit worker-setup flow, the automatic unblocking review and automatic swarm separation, Yoke doesn't start, nudge or revive agents itself. Worker setup starts only its named Codex worker through the existing engine. The unblocking review only tickets the existing Concierge under the Autonomy policy ([docs/automatic-unblocking.md](docs/automatic-unblocking.md)). Swarm separation opens one swarm in the folder of a project that shared another's, logged with an Undo that moves it back ([docs/project-swarms.md](docs/project-swarms.md)). One narrow exception, which the host asked for so agents never get stuck on a usage limit (msg-01M9SK7RAMXYTNN0VZ47N2FD5W, msg-01M9SKNAF01PZZV2227R0FQA2Y): Yoke may move an agent paused on a usage limit, or one still running once its account reaches the switch threshold the host set in Settings (default 90%, or off), to another signed-in account the same person owns that is under 80% used (or under the threshold, when that is lower and Yoke makes the move on its own), starting a replacement there when the swarm runtime can't move it in place; the old agent is retired only after its replacement has started, so a failed start leaves it where it was. A running agent is never cut off mid-work: when only a replacement is possible, it moves only while it is idle with nothing queued, and a busy one waits for a later check. It moves one agent at a time, never an agent another person owns and never onto a login that isn't the owner's, logs each move with the old and new account labels in `limit-moves.jsonl`, offers Move back for the latest one (a moved-back agent stays put until the person moves it again), and stops when global Stop is on (`src-tauri/src/limit_move.rs`). Yoke doesn't call model APIs.
- API-key agents (xAI's Grok, models through OpenRouter) are planned as swarm agents too, not as API calls from the app. A key is a secret: it goes in the Keychain or the agent runtime's own config, never in Yoke's plain files, logs, the UI, a room frame or a report.
- Model-agnostic. No feature may work with only one vendor. Vendor-specific behavior stays behind the swarm runtime's boundary.
- Before building a feature, ask whether frontier models or the vendors' own apps will ship it natively within a year. If yes, flag it in the plan instead of building it.

## Honesty in the UI
- Everything the user sees must be true. A blocked agent never shows green. "Queued" and "done" are different states with different words. Counts match everywhere.
- Never hide something a person must act on (no "+N more" over actionable rows).
- A setting the user picks stays picked. The app never quietly reverts it.
- User-facing copy is code. Never claim something the code doesn't do. No branch names or raw errors on a user-facing surface.
- No agent ever reads or types into the person's terminal, and agent work never needs a terminal from the person. The person's own terminal drawer is fine.
- One-time setup or sign-in may ask the person to run a command in Terminal only when Yoke can't do the step in-app, and then with a copy button and one command per block. Prefer an in-app button wherever possible.

## Design
Read [DESIGN.md](DESIGN.md) before any UI, site, copy or agent-interaction work. It is the shared product design contract for every Yoke user: attention and autonomy, status colours, reference pills, swarm language, concise copy, corner radii, no left-edge accent bars and app/site consistency.

## Conventions the code won't tell you
- The Rust core (`src-tauri/`) owns state, process calls and anything that must be correct. The TypeScript UI (`src/`) renders and sends intents. Keep business logic out of the UI; pure UI logic goes in a `*Logic.ts` file with tests.
- A new `agent_*` command needs a handler in `dev/mockAgents.ts`, or the mock page throws.
- A new Tauri command is listed in `src-tauri/src/stop.rs` (`REFUSED` or `SAFE_WHILE_STOPPED`) and in `src-tauri/src/lib.rs` (`HOST_ONLY` or `GUEST_SAFE`). A new thread is started with `stop::spawn`, or marked `// one-shot:` when it ends on its own. Tests that scan the source (`every_command_is_…`, `every_spawn_is_…`) enforce these, so when you run a narrow filter, add `every_` to it (`cargo-slot.sh test -- library every_`).
- In every message a person reads (replies, progress, outbox and comments), write ids by kind: `epic-xxxx`, `task-xxxx`, `task-760w.1` for children, `msg-<full message id>`, `mem-<key>`; never raw `yoke-xxxx`. Look up the actual bead type before choosing task or epic. Keep canonical bd ids for tool calls/storage and resolve display aliases before invoking bd.
- Name files, threads and logs after the work (project or bd ID), never after an agent UUID.
- Sparkle is a source of ideas, not code. Anything ported from Sparkle keeps its Apache-2.0 attribution in its header and in `NOTICE-sparkle`. Ask before porting more than a single function.
- Add a guard script only when it's cheaper than the incident it prevents. One check in `scripts/` beats many.
- License: MIT (`LICENSE`), with third-party licenses in `LICENSES/`. Contributions are MIT.

## Releasing
A release is cut on a person's Mac with `scripts/release-local.sh --notes FILE` from a fresh clone of main, after a version-bump PR. Publishing it is irreversible, so it asks first. Every release also updates the docs, the yoke.is Features page and the changelog:
- Before publishing, list which features changed, which docs pages and Features sections changed with them, and which changelog entries cover them. `release-local.sh` runs the release gate (`scripts/ci/release-gate.mjs`) before building; it prints that list and stops the release when user-visible changes have no docs change, no Features page change, or no changelog entry.
- Fix a gap in yoke-is/yoke-site, or let it through with `--waive KEY=REASON` (`docs`, `docs-release`, `features`, `changelog:SHA7`) and a reason a reader would accept. The reason is kept in the gate's report (`release-gate.log` next to the bundle).
- The docs page must say it covers the release being cut ("These docs cover the current release, vX.Y.Z"); a stale version there is a `docs-release` gap.
- Post-publish: the docs stamp and the Features page describe only shipped releases, so they're updated right after publishing, not before. When the release's only site gaps are these, waive `docs-release` and `features` with that reason, then open the yoke-site PR as soon as the release is published: the stamp moves to vX.Y.Z, and Features gains the release's new features.
- Changelog gaps only warn while changelog-sync's latest run on main failed, and block again once it succeeds. A commit changelog-sync judged not user-facing has no entry, but yoke.is/changelog/handled.json lists it as handled, so it needs no waiver; the gate lists those commits in its report.
- The release notes (`--notes`) are plain language, with a "What's new" section; they also feed the in-app What's new and latest.json.
- In What's new, each `###` section gets a banner, and a bullet ending in `<!-- demo:ID -->` gets that demo's thumbnail (ids in `src/components/whatsNewDemos.ts`; GitHub doesn't show the comment). A bullet for a feature with no demo yet gets none.
- Before the version-bump PR, give every feature bullet its own `<!-- demo:ID -->` and a scene in `scripts/screenshots/release-scenes.mjs`, then run `python3 scripts/check-ui.py -- node scripts/screenshots/release-features.mjs --version X.Y.Z` from a clean checkout. It replaces `src/assets/whats-new/release/` with real captures of that release only, which What's new shows in that release instead of an animated demo. Look at each image, then commit them. `npm test` fails while a bundled release has a feature bullet without its capture.

## Ending a task: the report
Every task ends with a report in this shape:

STATUS: DONE | DONE_WITH_CONCERNS | BLOCKED | NEEDS_CONTEXT
Summary: 1-3 sentences on what changed and why
Evidence: commands run and their results
Beads: IDs opened, closed or updated
Decisions I made: reversible defaults taken without asking
Concerns: what a reviewer should look at first

## Beads Issue Tracker

Maintainers track work in Beads (`bd`), in a private tracker that is not in this repository. Run `bd` from your agent folder, the one that holds the private `.beads` tracker, outside this checkout; the tracker syncs to its own private remote, never to this repo. If `bd` says "no beads database found", `cd` to that folder and run it again. Never run `bd init` or `bd setup` in a checkout of this repo: it makes an empty tracker that answers "no issues", and its sync could publish tasks to this public repo. `.beads/` is ignored here for that reason. Outside contributors use GitHub issues (see CONTRIBUTING.md).

### Quick Reference

```bash
bd ready                # Find available work
bd show <id>            # View issue details
bd update <id> --claim  # Claim work
bd close <id>           # Complete work
bd prime                # Refresh Beads context
```

### Rules

- Use `bd` for all task tracking; do not create markdown TODO lists. The `beads` skill at `.agents/skills/beads/SKILL.md` has the workflow.
- Run `bd prime` when Beads context is missing or stale.
- Keep durable project facts in Beads via `bd remember` rather than in per-tool memory files, which fragment across accounts; per-operator preferences belong in your harness's own memory.
- Where `bd` or `bd prime` differs from the rest of this file, this file wins: commits, pushes, pull requests and merges follow How we work above.
