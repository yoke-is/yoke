# Unblock reviews

A reviewer agent already in the project reviews tasks explicitly marked blocked or needing a person. Plain dependency waits do not wake an ordinary review. If nothing needs review, no agent ticket is sent.

The review never goes to the Concierge, so a person's message to the Concierge never waits behind one. Yoke picks an idle reviewer first, else a busy one that can still work through its queue, and never one that is paused, blocked or gone. A project with no such reviewer gets no review until it has one; Yoke does not start a reviewer for it.

## Backlog sweeps

Turn on the backlog sweep in **Settings → Idle agents** and enable **Keep improving this project** for each project you want swept. Every 15 minutes, Yoke can ask that project's reviewer to check blocked work, tasks marked `needs-you`, and dependencies against current evidence such as merged pull requests and closed tasks. When nothing has changed since the last sweep it sent (the blocked tasks, the ready work it could hand out, and Autonomy), Yoke waits longer before asking again: 30 minutes, then doubling up to four hours, so evidence outside the tracker, such as a merged pull request, is still rechecked. A change makes the project eligible at the next 15-minute check, and the wait carries over a restart.

The reviewer records verified changes and their evidence as comments on the task in the Board. It clarifies outstanding requests for a person and leaves live prerequisites in place. When ready work is available, it can claim a task atomically for an existing project cook who is idle with nothing queued, then ticket that cook. The sweep uses the current Autonomy settings, pauses under Stop or when AI Enabled is off, and does not hire agents.

Before each claim from a tracker with an `origin` remote, the sweep pulls it, and claims nothing while that pull fails.

## Decisions and review timing

The current Settings → Autonomy policy controls what the reviewer may decide, including fine-tuned merge and deployment permissions. Reviews do not count as a person's approval. Credentials, sign-ins, physical actions and irreversible commitments still need the person.

After verifying a permitted choice, the reviewer records it on the task and posts:

> Unblocked task-abcd.2: I decided to keep the reversible default.

The post explains the choice and what changed. **Change decision** drafts a correction with a link to that message. It preserves existing draft text; the person edits and sends it. Changing Autonomy controls future reviews.

A dependency that is still open stays a dependency. The reviewer removes an obsolete `needs-you` label only after verifying that no human decision remains. It judges each `needs-you` task afresh by whether it still needs something only the person can do (spending money, a sign-in, a device in their hands, acting as them with outside people, or work the Autonomy policy says to ask about), rather than restating its last request. It does not describe a suggestion or unfinished attempt as an unblock.

Ordinary reviews check for changed work each minute, with a five-minute minimum between changed-work reviews. Unchanged requests back off from one hour to eight hours. A policy change takes effect on the next check and replaces stale pending review requests.

AI Enabled off prevents new reviews. Stop halts the review loop; Resume starts it again. Pending reply IDs survive a restart, so a missing CLI response does not immediately submit a duplicate review. Queue/completion records go to Yoke's diagnostic log; completed choices remain in task comments and chat. Unconfirmed cancellations get four attempts with increasing delays, plus a final attempt at the two-hour recovery timeout. New reviews wait during that window. After recovery, late replies remain tracked for seven days; hourly checks retry the withdrawal notice until delivery succeeds and collect late completions. A delivered notice is advisory: it does not prove the reviewer stopped. The recovery timeout can therefore overlap an unresponsive older review. An unconfirmed cancellation is logged as unconfirmed, not as success.

These reviews are an exception to the viewer-only boundary in `AGENTS.md`. Yoke uses Kitchen tickets and the project's existing agents under the configured policy. It does not create, start or revive agents or kitchens, and it does not call model APIs itself.
