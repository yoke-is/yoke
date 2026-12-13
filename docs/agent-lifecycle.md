# Agent roster history

Local activity capture reads `status --full` through the existing runtime CLI. A supported
source includes `lifecycle`: records with immutable `id`, source Unix-seconds `at`, `kind`
(`hired` or `clocked_out`), `agent`, `execution`, and `reason`. A source can return an empty
array; that is authoritative, so a changed execution during resume is not inferred to be a hire.

Capture retains original timestamps and derives stable chat IDs from project, source swarm,
event kind, and source ID. It appends the chat before saving the cursor. Retried reads and a
supervisor or app restart therefore replay without duplicate chat records. An agent added and
removed between polls remains visible in history even though the current roster no longer lists it.

The runtime commits the lifecycle ledger with roster changes in its state file. It does not
backfill events before this format existed. Explicit deletion of the source swarm deletes its
source state; already imported project chat is unaffected. No requester is inferred: these
lifecycle rows say the agent joined or left the roster, and the expanded text explains that the
requester was not recorded. The `observed` flag is true for roster inference, false for source
history, and absent for explicitly attributed activity.

Older runtimes omit `lifecycle`. They keep the previous persisted roster-baseline fallback;
those rows explicitly describe observation time instead of claiming the exact action time. Once
a source feed has been seen for a swarm, a missing feed never re-enables roster guessing.
Source events whose executions already have an observed row are not appended a second time.
Tickets and reports retain their existing capture and external-routing rules. Capture only
reads the source and never starts, stops, or restarts an agent.

The `?lifecycle` dev mock demonstrates a short-lived agent absent from today's roster.
Source tests use temporary state, a fake host and fake backend server. App tests cover replay,
restart deduplication, authoritative empty feeds and legacy fallback without a real swarm.
