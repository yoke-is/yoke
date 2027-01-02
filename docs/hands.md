# Hands list

The host's Hands button collects human-only actions across projects. An open list
contains exact steps and a reversible Mark handled / Undo acknowledgement. This
acknowledgement does not approve agent work, finish a task or claim the steps
succeeded. Source task pills open the task in its project. Live agent choices use
the existing prompt controls, including their fresh-screen and authority checks.

In the Inbox, an item that stands for a task also shows the task's blocker, the proposed fix
and what the person can do, from its latest Unblock note, and opens the card a Needs you row
opens. When the note asks for an approval, Approve on the item reads the task again, then posts
"Approved. Go ahead." there and tells the Concierge. It approves nothing if the note changed, was
answered or the task closed meanwhile. A request that mentions a merge gets Review instead, which
opens the card. Undo posts "Approval withdrawn. Don't go ahead." and tells the Concierge; what
agents already did stays (`src/components/handsAsk.ts`, `src/components/taskApproval.ts`).

An agent's replies and posts are shown as written: nothing reviews them, and none adds
to this list. What does is a sweep of open `needs-you` tasks with their current comments.
It asks the project's Concierge about all the tasks that wait for a review in one ticket,
judged against the current owner's autonomy policy, which can answer for each with
`human_only: {title, steps}` and `urgent: true`: a label alone does not establish that a
person must act. A task is
reviewed again when its title, description, labels or comments change. Audit-log notes
(comments that start with `Log:` and ask nothing) are left out of the review identity,
so a new one doesn't repeat it, and neither does a changed status or claim.
While a review waits, the sweep reads its task again only once the task's list entry
changes, and it reads the comments of more than two tasks at once in one tracker call.
Evidence the reviewer needs belongs in the Unblock itself. Closed or unlabelled
tasks leave the active list on the next successful sweep. Incomplete scans show
a status rather than treating the list as fully checked.

A task marked urgent also shows a warning. The reviewer can offer a corrected Unblock,
which Yoke asks its author to post; Yoke never writes the comment itself. If a
checklist item can't be saved, the task stays unchecked and is tried again.
This is a quality convenience, not an authorization boundary.

A Concierge has one review ticket at a time. While it hasn't read or answered it, no other
goes, and tasks that need a review meanwhile share the next one. What doesn't fit in a
ticket (about 100 KB of task text) goes in a later one, longest-waiting first.
A ticket shows each task's latest Unblock whole and up to 8 KB of the newest comments after it,
2 KB of each (6 KB of the newest when there is no Unblock). It marks a comment it cuts, counts those it leaves out and says how to read them.
If it read the ticket but hasn't answered an hour after Yoke sees that, or the swarm no longer
has the ticket, the next one asks about those tasks once more. A task waits 17 minutes at
most: then it goes on without its review, and a verdict that comes later still counts.

Reviews are recorded in `reply-reviews/`, and the ticket in `review-tickets.json`, before it
goes, so a restart doesn't send one twice. Stop and AI Enabled off pause them.
`no_reply_review: true` in config.json turns them off.

Before a verdict says nothing waits on the person, the reviewer looks for a step only
they can do in the task's comments (its Log notes too), the tasks it names or depends on,
and its earlier reviews (`review_policy` in `risk.rs`). This is an instruction to the
reviewer; Yoke doesn't check that it was followed.

Earlier versions could hold a reply until a reviewer answered, and asked the person
here to restore the reviewer. Yoke publishes each such reply and clears its item.

Items that came from a reply or a post are rechecked on a schedule by the review in
[automatic-unblocking.md](automatic-unblocking.md#the-hosts-inbox). One it finds settled, or that
the agents decided, is marked handled with the reason and an Undo; one that still needs the host
says what to do in one line.

## Asks at YOLO

At a YOLO the host picked and didn't narrow, an ask has to say why only a person can answer it, on a
line of its own such as "Why only you: spending money." It names one of five: Very high risk, which
covers anything that can't be undone, spending money, acting as the host with people outside the
project, a sign-in or password, or a device in their hands. An outbox post marked
`<!-- yoke:needs-answer -->` without one isn't shown. Its sender is ticketed, or told in its inbox if it
is a connected session, to decide instead (`src-tauri/src/ask_gate.rs`). When it can't be
told, as past the three such tickets an agent gets in an hour, the ask is shown. A question to another
agent needs no reason, and nor does an agent the host gave a lower level of its own, if it posts under
its name: a plain post counts as the Concierge's.

## Which agent posts notify the host

A message an agent posts unasked raises a Mac banner, counts on the dock badge and is copied
to iMessage while Away only when it needs the host:

- it asks them something (`<!-- yoke:needs-answer -->`): a decision, a login, or a failure they
  must act on;
- it asks a question outside code and quotes, in case its agent left that marker out (a
  failure stated with neither notifies no one);
- Yoke itself marked it as an urgent warning; or
- it holds two people's asks that need one reading (`<!-- yoke:one-reading … -->`).

A question an agent asks another agent is none of the host's, marked or not, and neither raises a
banner nor is copied: one that opens with "For NAME:", where NAME is a project's Concierge, or
with `@agent,`, `@agent:` or `@agent can you`. It counts as the host's all the same when it
@-mentions them (`src-tauri/src/addressed.rs`, `src/addressedLogic.ts`).

One that @-mentions them also raises a banner and counts on the badge. Any other post is a
routine update: it shows in Chat and notifies no one. An ask gets its banner even right after
another. Answers to the host's own messages and other people's messages notify as before
(`itemsIn` in `src/attention.ts`, `feedback` in `src-tauri/src/presence.rs`).

While Away, iMessage leaves out one thing the Mac still announces: that an agent's request to
another agent wasn't delivered, or may not have been. The agents settle that themselves. A copy
holds the message's own words, never a review status such as "Shown before review."; one a reviewer objected to
ends by saying so. Two or more
go as one text with a line each: what the message is about, then what it asks of the host
(`in_brief` in `src-tauri/src/presence.rs`). When nothing is left, no text goes.

## When the list opens

The list opens at most once per local calendar day, at the next suitable visible
host view, while connections run and the person is not typing or already in a
dialog. The Hands button remains available throughout the day. Presentation is
in Yoke; there is no scheduled external daily digest while the owner is Away.
The local day is persisted only after the list is attached to a visible document.
Cached items load independently of the bounded source sweep. Stop prevents new
review work while local reads and reversible acknowledgements remain available.

State and acknowledgement history live in `hands.json` in Yoke's local data
folder. A review's identity includes project, task, text and policy; repeated
sweeps do not duplicate it. Only the host's app can read these records over IPC.
Personal details are never placed in a public Board task by this code.

## Task corrections and attention

Priority changes also request a fresh review. Whole notes of at most 4,000 characters
among the three latest audit-log notes accompany the ask as evidence, without changing
its review identity. A longer note is omitted rather than clipped, and so is every note
older than it, which it may have reversed; read the full task when needed. A reviewed P0
human action also shows a warning if its verdict omitted urgency.

The reviewer can propose a corrected Unblock with `replacement_basis`, quoting the exact
latest Unblock comment or an attached evidence note. The reviewer must explain how that
source supports changed factual claims. An open related task alone does not prove its
main work is unfinished. Matching a quotation establishes provenance, not factual truth.
Yoke asks the author to verify the changed facts before posting; it never writes the
comment itself. An unsupported proposal leaves the earlier Unblock in place.

An absent, stale or unmatched basis prevents forwarding. Citations are checked against
the current ask and bounded notes when read; a note that has rolled out of that context
no longer supports a handoff. A new Unblock with current facts requests a fresh review;
an audit Log alone does not repeat one.

Rejected tasks keep their original Unblock, including while a quoted proposal waits for
its author. Proposed steps do not replace the original action until the author posts a
verified correction and it passes review. Old checklist items retire so the current task
appears directly in Inbox, rather than being hidden by obsolete or handled steps.
Internal attention markers are removed from proposed tracker comments. A rejected P0
request keeps urgent attention. Closed or unlabelled tasks still leave the list. A
checklist item that cannot be saved is retried.
