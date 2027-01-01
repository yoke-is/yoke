# Unblock reviews

A reviewer agent already in the project reviews tasks explicitly marked blocked or needing a person. Plain dependency waits do not wake an ordinary review. If nothing needs review, no agent ticket is sent.

The review never goes to the Concierge, so a person's message to the Concierge never waits behind one. Yoke picks an idle reviewer first, else a busy one that can still work through its queue, and never one that is paused, blocked, gone or reserved for one person. A project with no such reviewer gets no review until it has one; Yoke does not start a reviewer for it.

The reviews run in every project while Yoke is open, from launch, and pause under Stop.

## The host's Inbox

The same review rechecks what else waits in the host's Inbox: checklist items that came from a reply or a post, and the agents' questions the host hasn't answered. It goes at the intervals below even when no task waits. An item that leaves isn't a change; a new one is.

The reviewer is never sent an item or question from a private channel, the host's iMessages or a deleted message, or one whose message Yoke can't find. Those stay in the Inbox until the host or the agent that asked settles them.

For each checklist item the reviewer answers with a verdict and one line, which Yoke applies:

| Verdict | Meaning | What Yoke does |
|---|---|---|
| `settled` | Done, answered, replaced or withdrawn | Marks it handled, with the reason and Undo |
| `decided` | Autonomy lets the agents decide it, and they did | The same, naming the decision. While Autonomy leaves agents nothing to decide, it stays |
| `person` | Only the host can do it | Keeps it, with the line saying what to do |

An item with no readable answer stays as it was. One the host put back with Undo is never rechecked. Answers to a review that was cancelled, or asked under another policy, don't count. One review carries at most 60 Inbox asks within its byte budget; the least recently rechecked items go first, including questions that still need a person. Overflow goes in later reviews at the usual interval. Only a completed review advances that order; an unreadable Inbox keeps it. A question leaves when the Concierge posts its `yoke:resolved` marker, as it does outside a review: only the agent that asked can mark it, so the reviewer sends the Concierge one short ticket naming the questions it found settled or decided, and none when there are none. A review decides one only when it can record the decision in a comment on its task. The Concierge's post says only that no answer is needed any more, since everyone in the project may read it and the question may have been private. When another agent's question looks settled, the reviewer asks that agent to recheck it and mark it itself; if no agent has that name any more, it counts as the Concierge's.

## Backlog sweeps

Turn on the backlog sweep in **Settings → Idle agents** and enable **Keep improving this project** for each project you want swept. Every 15 minutes, Yoke checks the tracker locally. A sweep tickets that project's reviewer with only new or changed blocked tasks since the last completed review, plus task asks marked `needs-you` or `human-only` and waiting Inbox asks. Task summaries omit dependency lists; the reviewer reads full task details before acting. The generated review body is capped at 19,000 bytes and includes `bd blocked` to read the remaining blocked work and `bd search TEXT` to find duplicates. Tasks that do not fit stay eligible for the next batch. A cancelled or unfinished review does not acknowledge its batch, and the completed baseline survives a restart. Dependency and label ordering and incidental timestamps are not changes; a prerequisite changing status is. A new task comment counts when the task list provides comment counts (Beads does; the current Linear list does not). This includes the reviewer’s own comments, so a verified change recorded during a review can prompt a follow-up review. The reviewer is instructed to skip duplicate comments on unchanged work; comment counts do not distinguish authors.

Unchanged blocked work with no person ask sends no ticket. Waiting task or Inbox asks and assignable backlog work still get scheduled rechecks: 30 minutes, then doubling up to four hours. Another blocked task clearing does not reset a waiting ask’s backoff. A task, prerequisite or Autonomy change makes blocked work eligible at the next 15-minute check. An external change such as a PR merging is read when a review runs; it does not itself wake this local tracker check.

The reviewer records verified changes and their evidence as comments on the task in the Board. It clarifies outstanding requests for a person and leaves live prerequisites in place. When ready work is available, it can claim a task atomically for an existing project cook who is idle with nothing queued, then ticket that cook. The sweep uses the current Autonomy settings, pauses under Stop or when AI Enabled is off, and does not hire agents.

Before each claim from a tracker with an `origin` remote, the sweep pulls it, and claims nothing while that pull fails.

## Decisions and review timing

The current Settings → Autonomy policy controls what the reviewer may decide, including fine-tuned merge and deployment permissions. Reviews do not count as a person's approval. Credentials, sign-ins, physical actions and irreversible commitments still need the person.

After verifying a permitted choice, the reviewer records it on the task and posts:

> Unblocked task-abcd.2: I decided to keep the reversible default.

The post explains the choice and what changed. **Change decision** drafts a correction with a link to that message. It preserves existing draft text; the person edits and sends it. Changing Autonomy controls future reviews.

A dependency that is still open stays a dependency. The reviewer removes an obsolete `needs-you` label only after verifying that no human decision remains. It judges each `needs-you` task afresh by whether it still needs something only the person can do (spending money, a sign-in, a device in their hands, acting as them with outside people, or work the Autonomy policy says to ask about), rather than restating its last request. It does not describe a suggestion or unfinished attempt as an unblock.

Ordinary reviews check for changed work each minute, with a five-minute minimum between changed-work reviews. Unchanged blocked tasks with no person ask stay quiet. Waiting task or Inbox asks back off from one hour to eight hours, and ordinary reviews use the same changed-task summaries and size cap as sweeps. A policy change takes effect on the next check and replaces stale pending review requests.

AI Enabled off prevents new reviews. Stop halts the review loop; Resume starts it again. Pending reply IDs survive a restart, so a missing CLI response does not immediately submit a duplicate review. Queue/completion records go to Yoke's diagnostic log; completed choices remain in task comments and chat. Unconfirmed cancellations get four attempts with increasing delays, plus a final attempt at the two-hour recovery timeout. New reviews wait during that window. After recovery, late replies remain tracked for seven days; hourly checks retry the withdrawal notice until delivery succeeds and collect late completions. A delivered notice is advisory: it does not prove the reviewer stopped. The recovery timeout can therefore overlap an unresponsive older review. An unconfirmed cancellation is logged as unconfirmed, not as success.

These reviews are an exception to the viewer-only boundary in `AGENTS.md`. Yoke uses Kitchen tickets and the project's existing agents under the configured policy. It does not create, start or revive agents or kitchens, and it does not call model APIs itself.
