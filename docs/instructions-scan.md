# Weekly instructions scan runner

The runner keeps Exa retrieval separate from the scheduled agent's local comparison.
It sends one fixed public-practice query to Exa's [Search API](https://exa.ai/docs/reference/search),
with bounded result text. Private defaults and per-agent instructions stay local.
It never calls a model API or applies a recommendation.

Where the key lives is each Mac's own setup, never this repository:

- `EXA_API_KEY` in the environment of the scheduled run is used as is, with no vault read.
- Otherwise `~/.yoke/instruction-scan.json` names a 1Password-compatible CLI by absolute path,
  the vault and the item: `{"cli": "/absolute/path/to/cli", "vault": "VAULT", "item": "ITEM TITLE"}`.

`python3 scripts/instructions-scan.py status` reports `key-present` when `EXA_API_KEY` is set.
Otherwise it lists that vault's metadata through the CLI (`item list --vault VAULT --format json`),
looking for the item by title. A missing item returns `missing-key` and
“The weekly scan needs an Exa API key.” A vault error, or an unreadable setup file, is an
error, not evidence that the item is missing. No key values are returned. On a Mac with
neither the variable nor the setup file, Settings shows nothing about the scan: it has not
been set up there.

`research` uses `EXA_API_KEY` when it is set. Otherwise it checks metadata first, then reads
the item once and uses its credential, password or API key field for Exa. Missing keys cause no search or output files.
Failed credentials stop the run; there is no WebSearch fallback. Research JSON
contains only source titles, URLs, publication dates and bounded text.

`publish --research FILE --proposals FILE --outbox DIRECTORY` validates at most seven
proposals against the returned sources and instructions-file targets. It writes the
schema consumed by `src-tauri/src/instruction_updates.rs`, then a numbered Markdown
post to the existing Concierge outbox. Nothing is applied. Concurrent publications
are excluded by an OS lock, released automatically if the process exits. The lock
file stays in place so concurrent publishers always lock the same inode.
A failed announcement may retry the identical payload without replacing review data.

The weekly agent task text is [instructions-scan-ticket.md](../scripts/instructions-scan-ticket.md).
The scheduler must use a stable deployed checkout and the registered project's outbox;
a development worktree path must never become the permanent schedule target.

## Settings and weekly schedule

Settings → Agents reads setup metadata with the Owner-only `instruction_scan_status`
command. The setup line stays visible even when there are no recommendations.
Vault failures are shown as connection errors, not as a missing key. The global stop
prevents the metadata lookup; it never returns credential values.

The scheduler runs `scheduled --support SUPPORT --outbox OUTBOX` once a week with
a two-minute process deadline. This checks the key and performs Exa retrieval
before ticketing the existing Concierge for local comparison. A missing key creates
no research files or agent ticket. The Concierge receives only a research path and
review instructions; it must not search or read the key again. Publishing uses only
the canonical research file under `instruction-research/`, and file targets must
resolve within a registered local project's folder. The publisher keeps only the
review schema and bounds proposal lengths. No private instructions go to Exa.

The deployed runner and template must be copied from the reviewed commit into a
stable local folder before replacing the old weekly schedule. Preserve the previous
schedule record for rollback; do not point the schedule at a disposable worktree.

Run `python3 -B -m unittest discover -s scripts/tests -p test_instructions_scan.py`.
The same suite is included in frontend CI by `scripts/instructions-scan.test.ts`.
