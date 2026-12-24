# Weekly instructions scan runner

Once a week the scheduled helper tickets the project's Concierge to look up current best
practice for AGENTS.md and CLAUDE.md files. The agent searches with the web search tool its
own runtime already has, starting from one fixed public query. No search key is needed, and
the helper itself contacts no web service and calls no model API. An agent without a web
search tool stops and says so. Nothing is ever applied automatically.

`scheduled --support SUPPORT --outbox OUTBOX` queues that ticket: the task text in
[instructions-scan-ticket.md](../scripts/instructions-scan-ticket.md), the query, the
research file to write and the exact publish command. The agent records the pages it
read (title, address, date and a short excerpt) in `instruction-research/DATE.json` in
Yoke's support folder. It is told never to put text from an instructions file, a project
or a message in a search.

`publish --research FILE --proposals FILE --outbox DIRECTORY` validates at most seven
proposals: each must name a page in the research file as its source and an
instructions-file target. The research file is the agent's own record, so this
catches a source it didn't list, not one it listed without reading. It writes the
schema consumed by `src-tauri/src/instruction_updates.rs`, then a numbered Markdown
post to the existing Concierge outbox. The post ends by asking the person to accept or
skip, so it notifies them. Concurrent publications
are excluded by an OS lock, released automatically if the process exits. The lock
file stays in place so concurrent publishers always lock the same inode.
A failed announcement may retry the identical payload without replacing review data.

Publishing uses only the canonical research file under `instruction-research/`, and file
targets must resolve within a registered local project's folder. The publisher keeps
only the review schema and bounds proposal lengths.

## Settings and weekly schedule

Settings → Agents lists the recommendations, each with Accept, Skip and Undo. The section
is hidden while there are none.

The runner and template must be copied from the reviewed commit into a stable local folder
before the weekly schedule points at them; a development worktree path must never become
the permanent schedule target. The schedule must name the registered project's outbox.
Preserve the previous schedule record for rollback.

Run `python3 -B -m unittest discover -s scripts/tests -p test_instructions_scan.py`.
The same suite is included in frontend CI by `scripts/instructions-scan.test.ts`.
