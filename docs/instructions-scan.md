# Weekly instructions scan runner

The runner keeps Exa retrieval separate from the scheduled agent's local comparison.
It sends one fixed public-practice query to Exa's [Search API](https://exa.ai/docs/reference/search),
with bounded result text. Private defaults and per-agent instructions stay local.
It never calls a model API or applies a recommendation.

`python3 scripts/instructions-scan.py status` lists vault metadata through
`~/.local/bin/yoke-op`, looking for `Exa API key (Yoke)` in the `Yoke` vault.
A missing item returns `missing-key` and
“Add an Exa API key to turn on the weekly scan”. A vault error is an error,
not evidence that the item is missing. No key values are returned.

`research` checks metadata first, then reads the item once and uses its credential,
password or API key field for Exa. Missing keys cause no search or output files.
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

## Integration still required

The runner is independently testable preparation, not the completed feature.
The legacy schedule still needs to use the new gate/template, and Settings needs
an asynchronous host-only status command and the missing-key message. The current
implementation does not yet wire those integration points. Do not advertise the
weekly feature as enabled from key presence alone: report schedule readiness too.

Run `python3 -B -m unittest discover -s scripts/tests -p test_instructions_scan.py`.
The same suite is included in frontend CI by `scripts/instructions-scan.test.ts`.
