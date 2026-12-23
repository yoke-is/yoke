# Hands list

The host's Hands button collects human-only actions across projects. An open list
contains exact steps and a reversible Mark handled / Undo acknowledgement. This
acknowledgement does not approve agent work, finish a task or claim the steps
succeeded. Source task pills open the task in its project. Live agent choices use
the existing prompt controls, including their fresh-screen and authority checks.

Reply review identifies human-only requests against the current owner's autonomy
policy. Its bound verdict may add `human_only: {title, steps}` and `urgent: true`.
Replies to people you invited stay in their conversations. The periodic task
sweep also reviews open `needs-you` tasks with current comments;
a label alone does not establish that a person must act. A task is reviewed
again when its title, description, labels or comments change. Audit-log notes
(comments that start with `Log:` and ask nothing) are left out of the review,
so a new one doesn't repeat it, and neither does a changed status or claim.
While a review waits, the sweep reads its task again only once the task's list entry
changes, and it reads the comments of more than two tasks at once in one tracker call.
Evidence the reviewer needs belongs in the Unblock itself. Closed or unlabelled
tasks leave the active list on the next successful sweep. Incomplete scans show
a status rather than treating the list as fully checked.

Nonurgent reviewed human requests become quiet pointers to the list. Only replies
explicitly classified with `routine: true` stay readable in Chat without attention badges,
OS banners or Away iMessage copies. Urgent warnings and required immediate asks
bypass quiet treatment; ordinary human messages retain their existing behavior.
If review or checklist storage fails, the human request remains visible in Chat.
This is a quality convenience, not an authorization boundary.

## Which agent posts notify the host

A message an agent posts unasked raises a Mac banner, counts on the dock badge and is copied
to iMessage while Away only when it needs the host:

- it asks them something (`<!-- yoke:needs-answer -->`): a decision, a login, or a failure they
  must act on;
- it asks a question outside code and quotes, in case its agent left that marker out (a
  failure stated with neither notifies no one);
- reply review, or Yoke itself, marked it as an urgent warning; or
- it holds two people's asks that need one reading (`<!-- yoke:one-reading … -->`).

One that @-mentions them also raises a banner and counts on the badge. Any other post is a
routine update: it shows in Chat and notifies no one. An ask gets its banner even right after
another. Answers to the host's own messages and other people's messages notify as before
(`itemsIn` in `src/attention.ts`, `feedback` in `src-tauri/src/presence.rs`).

## When the list opens

The list opens at most once per local calendar day, at the next suitable visible
host view, while connections run and the person is not typing or already in a
dialog. The Hands button remains available throughout the day. Presentation is
in Yoke; there is no scheduled external daily digest while the owner is Away.
The local day is persisted only after the list is attached to a visible document.
Cached items load independently of the bounded source sweep. Stop prevents new
review work while local reads and reversible acknowledgements remain available.

State and acknowledgement history live in `hands.json` in Yoke's local data
folder. A candidate's identity includes project, source, text and policy; repeated
polls do not duplicate it. Only the host's app can read these records over IPC.
Personal details are never placed in a public Board task by this code.
