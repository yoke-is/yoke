# One reading for overlapping asks

Status: agreed (the three questions below are decided). Piece 1 (the Concierge rule and the
hold label), piece 2 (the read-only card, red on the Board and Inbox), piece 3 (the host's answers,
on the host's Mac), piece 4 (the Accountable fact line) and piece 5 (the answer frame for invited
people) are built; the rest is not yet.

## The problem

In a shared project, the host and the people they invited (Owners and Collaborators) all write to
the same Concierge. Two people can ask for overlapping things days apart: "make the export a CSV"
on Monday, "the export should be a PDF summary" on Thursday. Today each message becomes its own
ticket, so two agents can build two readings of the same thing, or a second agent can quietly
rework the first one's result. Someone finds out at review time, after the work is spent and
after one person's ask was dropped without their knowing.

The fix is a layer above multiplayer that notices related asks from different people, shows them
side by side, and gets one agreed reading recorded before agents build.

## What exists today

- **How an invited person's message reaches agents.** Their app sends a sealed `send` frame; the
  host's app checks who sent it (`HostRoom::on_send` in `src-tauri/src/room.rs`, Viewers refused,
  unadmitted people and everyone under Hold go to `room.held`) and tickets it as
  `Author::guest(id, name)` (`HostRoom::deliver`). Only the host's app talks to the swarm
  (multiplayer D3, for a project not moved to the project server).
- **What the Concierge is told.** Every ticket opens with the preamble (`src-tauri/preamble/v2.md`,
  rendered by `render_with_risks` in `src-tauri/src/preamble.rs`). It already names who sent the
  message, adds the `GUEST` lines for an invited person, and tells it to search for a matching
  open bead (by title and by description) and comment there instead of filing a duplicate. It also has each new bead cite
  the message it came from (`msg-<id>` in the description). That is the seed of this design: the
  Concierge already looks for a matching bead, but nothing tells it to care *who* asked for that
  bead, or to stop when the two asks disagree.
- **Who a task belongs to.** `accountable::default_for` and `person_for`
  (`src-tauri/src/accountable.rs`) work out the Accountable person: the host's pick, else the
  epic's, else the bead's creator, else the author of the `msg-` the bead cites, else the host.
  Informed and Consulted lists live in `arci_lists.rs`. Both are kept in Yoke's folder with a
  `.jsonl` log for Undo, because agents can write bd directly.
- **Asking a person.** `needs-you` tasks become Asks (`asks::task_ask`), shown as Inbox cards
  (`src/components/inboxCard.ts`) whose Approve writes "Approved. Go ahead." as a comment on the
  task and tells the Concierge (`APPROVED`, `tellConcierge`). Agents mark a question with
  `<!-- yoke:needs-answer -->` and settle it with `<!-- yoke:resolved msg-… -->` (`src/thread.ts`).
- **Keeping agents off a task.** The claim command agents use (`pull_next`) skips the labels in
  `PULL_SKIPS` (in `src-tauri/src/preamble.rs`), so a label is already a working
  hold. `beads::has_ready_work`, which tells whether any agent could pick up work now, checks only
  `retro` and `needs-you`.

## The design

### Detection: the Concierge judges, Yoke supplies facts

Yoke does not call models, so it cannot tell that "CSV export" and "PDF summary" are about the
same thing. Only an agent can judge meaning. So:

1. **The Concierge decides whether two asks overlap.** A new preamble rule extends "search first":
   before filing or ticketing work from a person's message, look for open beads (and their epic)
   that this message would change, and read who asked for each (the `msg-` its description cites,
   its Accountable person). If a matching bead was asked for by a *different* person:
   - If the two asks fit together (one adds to the other, nothing contradicts), proceed as today,
     record the combined reading as a `Reading:` comment, and tell the earlier asker with `[I]`.
     This is the ladder's step 3: a reversible choice with a clear default needs no one's time.
   - If they conflict (either reading would undo, drop or contradict part of the other), do not
     ticket. Add the `one-reading` label to the bead (and to the epic when the conflict is about the
     epic's scope), and post a reply that starts with a `one-reading` marker naming the bead, the
     two message ids, a proposed reading and a recommendation.
   - Same person asking twice is not this case: their later message wins, as today.
2. **Yoke adds cheap, true facts to the ticket.** When a person's message names a task or epic
   (a `task-`/`epic-` reference in its text or context) whose Accountable person, or whose cited
   asker, is someone else, the preamble gets one line: "task-x was asked for by Ana in msg-…;
   Ana is Accountable." This is deterministic (`accountable::person_for` plus the bead's cited
   message) and costs nothing. Yoke never says on its own that two asks conflict; it only states
   who asked for what.

Why this split: the semantic call must be an agent's, and the Concierge already holds the context
(it reads the bead and both messages). The Rust core adds only facts it can prove, so nothing it
contributes can be wrong in the way a guess can. Same-files overlap was considered and left out
(see Alternatives).

### Holding agents until agreed

- `one-reading` joins `PULL_SKIPS` (and `has_ready_work`'s own two-label check), so no agent claims
  the bead from the work order, and the Concierge's "never idle" loop skips it.
- The Board's own list of labels that keep a task unclaimable (`NOT_CLAIMABLE` in
  `src/boardLogic.ts`, kept equal to `PULL_SKIPS` by a test) gains it too, so the Board never shows
  a held task as claimable.
- Any claim script outside the app that lists its own skipped labels (a kitchen's work-order claim
  excludes `retro,needs-you,needs-access,risk:very-high`) adds `one-reading` too; otherwise a cook
  can claim a held bead. That script isn't in this repo, so it is its own piece of work with its
  owner, done when a held bead is skipped by it.
- The preamble tells every agent: do not start or continue work on a bead labelled `one-reading`;
  if you are mid-way, stop at the next safe point, open no PR and merge nothing for it, and say so
  in your report.
- Honest limit: Yoke is a viewer and messenger. It cannot stop an agent already typing; it can only
  keep the bead out of the work order and ask. The card says which agent holds the bead and whether
  it has confirmed the pause, never that the work "is paused" on Yoke's own word.

### The side-by-side card

The marker makes a red card in the chat and in the Inbox (`one-reading` counts as needing a person
everywhere `needsYou` does in `src/boardLogic.ts`). The card shows:

- **Ask A** and **Ask B**: each person's name, when they asked, a `msg-` pill, and their own words,
  read by Yoke from the thread by message id, not copied from the agent's reply. If Yoke can't find
  a message (trimmed, or from before the room), that side says "Can't show this ask" with the pill,
  rather than the agent's paraphrase.
- **The bead**: its pill, status, and who is working on it, if anyone.
- **Proposed reading**: the Concierge's, labelled as its proposal, with its recommendation.
- **One-key answers**: `1` Agree (use the proposed reading), `2` Pick A, `3` Pick B,
  `4` Ask both, `5` Keep both (not the same thing). Keep both exists so a wrong flag never holds
  work for good.

Who may answer: the host, and the bead's Accountable person, unless that person is one of the two
askers (the default Accountable person is often the bead's creator or the author of the `msg-` it
cites). Then only the host settles, or both askers agree through Ask both: no one picks their own
ask over someone else's alone. "Ask both" sends a `[C]` question to the two askers (each gets the
same card); the reading is agreed when both pick the same answer, or when the host (or an
Accountable person who isn't an asker) settles it after seeing their answers. Viewers see the card
but can't answer. An invited person's answer is about scope, not permission: it authorizes nothing
the `GUEST` lines already forbid.

### The marker

The Concierge's reply carries one machine-readable line that the card is parsed from:

```
<!-- yoke:one-reading bead=task-x a=msg-<id> b=msg-<id> -->
```

followed by its proposed reading and recommendation as ordinary text. `bead`, `a` and `b` are all
required. A marker missing one, or naming a bead that doesn't exist, draws no card; the reply shows
as plain text and the label (if any) still holds the work, so a person sees the bead red on the
Board with "the agent's question couldn't be read". A label with no marker shows the same. A
marker whose bead has no label shows the card with "Agents aren't held from this task" in place of
the hold line. The card is closed by a `<!-- yoke:resolved msg-… -->` line, as questions are today.

### What each answer does

| Answer | Bead comment | Label | Concierge | Log (`readings.jsonl`) | Undo |
|---|---|---|---|---|---|
| Agree | `Reading:` the proposed reading | removed | tickets the work, tells both askers `[I]` | choice, who, bead, both msg ids | label back, `Reading withdrawn` comment, Concierge told to hold |
| Pick A / Pick B | `Reading:` that ask, as written | removed | as Agree; the other asker is told their ask wasn't taken | as Agree | as Agree |
| Keep both | `Readings kept apart: msg-a and msg-b are different work.` | removed | tickets both asks as separate work | as Agree | label back, `Kept apart withdrawn` comment |
| Ask both | none yet | stays | not told | `asked` line with both askers | withdraws the question |

The answer to Ask both is then one of the other four, logged with both askers' names. Undo is open
to the host for any answer, and to the person who gave the answer for their own; an invited
person's answer that the host undoes says so on the card.

### How agreement is recorded

- The host's app writes one comment on the bead (on the epic when the epic was labelled):
  `Reading: <the agreed reading>. Agreed by <name> (<Agree | Pick A | Pick B | both askers>),
  from msg-a and msg-b.` The bead's body is never edited: the original asks stay as written, and
  the reading is added on top.
- It removes `one-reading`, and tells the Concierge through the ordinary ticket path, which then
  tickets the work and tells both askers `[I]` what was agreed.
- The preamble makes the latest `Reading:` comment on a bead or its epic win over the description
  where they differ.
- Each answer is a line in `readings.jsonl` in Yoke's folder: who answered, when, the choice, the
  bead, both message ids and the label state before. **Undo** puts the label back, adds a
  `Reading withdrawn` comment (comments are append-only, so the history stays readable), and tells
  the Concierge to hold the work again. Work already done under the reading is not undone by Yoke;
  the Concierge is told and the card says so.

### Stop

Under global Stop, nothing is ticketed and no notice goes to the Concierge. An answer given while
stopped is recorded (the comment and a log line marked `notice: pending` are local writes), the
label stays on, and the card says "Agents are told after Resume". At Resume, and at the next start
if Yoke quit meanwhile, the pending notice goes first and the label comes off after it, so no
agent can claim the bead before the Concierge knows the reading. The Concierge's own detection runs only inside tickets,
so it stops with everything else.

## What leaves the Mac

Nothing new. The card is drawn from the thread and task list that room members already receive,
sealed, over the existing relay (D7, for a project not moved to the project server); both asks were already in that thread. An invited person's
answer goes as a sealed frame to the host's app, as an Owner's ask does today. If the answer frame
needs a new field, the "What leaves the Mac" section of AGENTS.md gets a line in the same change.
Memory (Sparkle) sees the `Reading:` comment only as it sees other chat lines today, for projects
the host ticked.

## Failure and honesty cases

- **The Concierge misses an overlap.** No worse than today; the Accountable fact line makes it
  less likely. Yoke never claims it checked for overlaps.
- **It flags two unrelated asks.** Keep both, one key, and the work goes on.
- **It flags its own paraphrase wrongly.** The card shows each person's own words from the thread,
  so a bad summary is visible next to the original.
- **An asker left the room or became a Viewer.** Their ask still shows, marked as no longer in the
  project; Ask both is unavailable and says why.
- **The bead closes or is re-filed before anyone answers.** The card closes with a line saying
  what happened, rather than lingering red.
- **No one answers.** The card stays red. No timer picks a reading; the backlog sweep
  (`unblocker.rs`) leaves `one-reading` alone, because the decision is between people.
- **Hold is on.** Unchanged: held messages are not ticketed at all, so there is nothing to compare
  until the host releases them.

## Alternatives considered

- **Similarity in the Rust core (embeddings, keyword matching).** Embeddings mean running a model,
  which Yoke doesn't do; keyword matching would flag "export" against every export task and
  spend attention on false alarms. Rejected.
- **Overlap from changed files or worktrees.** Exact and cheap, but it fires only after two agents
  have started building, which is what we want to prevent. Worth adding later as a backstop.
- **Hold every invited person's message for the host (the existing Hold).** Too blunt: it puts all
  of their work behind the host, not just the conflicting part.
- **Let the Concierge choose under Autonomy.** It may combine asks that fit together, but choosing
  between two people's conflicting wishes isn't a reversible technical default; it belongs to the
  people.
- **Edit the bead's description to the agreed reading.** Loses what each person asked and races
  with agents writing bd. A comment keeps both.
- **Will vendors ship this?** Their apps don't know about Yoke's rooms, roles or Accountable
  people, so this is unlikely to arrive natively.

## Build pieces, in order

1. **Concierge rule and hold label.** Preamble text for detection, the combine-or-flag choice,
   the marker above and the label, and "latest Reading: comment wins"; `one-reading` added to
   `PULL_SKIPS`, `has_ready_work` and the Board's `NOT_CLAIMABLE`; the backlog sweep leaves it
   alone. Files: `src-tauri/preamble/v2.md`, `src-tauri/src/preamble.rs`, `src-tauri/src/beads.rs`,
   `src/boardLogic.ts`, `src-tauri/src/unblocker.rs`. Done when preamble tests assert the rule, the
   claim command, ready-work check and Board skip the label, and a sweep test leaves a labelled
   task alone. The kitchen claim script's list is a separate change outside this repo.
2. **The side-by-side card, read only.** Parse the marker, read both asks from the thread by id,
   show the bead and proposed reading, and count `one-reading` as needing a person on the Board and
   Inbox. Parser tests cover a malformed marker, a marker without the label and the label without
   a marker. Files: `src/thread.ts`, `src/components/readingCard.ts` (new), `src/components/chatView.ts`,
   `src/boardLogic.ts`, `src/inboxLogic.ts`, `dev/mock.ts`. Done when the mock shows the card with
   both asks, a missing-message side, and a red Board mark.
3. **Answering on the host's Mac.** Agree, Pick A, Pick B and Keep both write the `Reading:`
   comment, drop the label, log to `readings.jsonl`, tell the Concierge (waiting under Stop) and
   offer Undo, with the pending notice under Stop surviving a quit. Files: `src-tauri/src/readings.rs` (new), `src-tauri/src/lib.rs`,
   `src-tauri/src/control.rs`, `src/components/readingCard.ts`. Done when tests cover each choice,
   Undo, and Stop then Resume (the label comes off only after the notice).
4. **Accountable fact line.** Add "asked for by X in msg-…; X is Accountable" to a ticket that
   names a bead another person asked for. Files: `src-tauri/src/preamble.rs`,
   `src-tauri/src/chat.rs`, `src-tauri/src/accountable.rs`. Done when a unit test renders the line
   for a guest's and the host's message, and not for the same person.
5. **The answer frame for invited people.** A sealed answer frame that the host's app checks
   (only an asker, or an Accountable person who isn't one, may answer; never a Viewer), logs under
   that person's name and applies through piece 3. The frame carries the card's ids and the choice
   only: Agree takes the proposal from the Concierge's word in the host's own thread, and a card
   that word doesn't hold is refused. So is one whose channel, or either ask's, the person can't
   read now; an earlier pick by someone since taken out of it doesn't count. Files: `src-tauri/src/room.rs`,
   `src-tauri/src/guest.rs`, `src-tauri/src/readings.rs`, AGENTS.md if the frame changes. Done when
   a room test shows two askers agreeing, an asker refused when settling alone, and a Viewer
   refused.
6. **Ask both, in the window.** The Ask both button and the invited person's card answering
   through piece 5. Files: `src/components/readingCard.ts`, `src/guest.ts`, `dev/mock.ts`. Done
   when the mock shows the question to both askers and the card settling when both answer.

## Decisions

1. **Who settles a conflicting reading:** the task's Accountable person, or the host. When the
   Accountable person is one of the two askers, the host settles, or both askers agree through Ask
   both, so no one picks their own ask over someone else's alone.
2. **Asks that fit together** are combined without asking anyone, and the earlier asker is told.
3. **An agent already building** when a conflict is flagged pauses at the next safe point, and
   opens no PR and merges nothing for that task until a reading is agreed.
