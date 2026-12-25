# A shared plan: agreed before a swarm starts, changeable midway

Status: proposed, for review before any code.

When a big ask becomes an epic, agents start on its tasks within minutes. If two people, or two agents, assume different things, that shows up as clashing pull requests. This design lets people settle it earlier, in one plan they can all read and change, and lets them pause and change that plan while the work runs.

## 1. What exists, and what is missing

| Need | Today |
|---|---|
| The steps of a plan | **Built.** An epic with child tasks, their order and who has each |
| Talk about it first | **Built.** A card's Discussion, with Grill and Brainstorm (`CARD_DISCUSSION` in `preamble.rs`) |
| Two people's asks that conflict | **Built.** The `one-reading` hold, with one card to settle it (`readings.rs`) |
| One agent's own plan prompt | **Built by the vendors.** Yoke shows it as a question (`asks.rs`) |
| What the tasks assume, in one place | **Missing.** It is spread over descriptions and comments |
| Nothing starts until the plan is approved | **Missing.** A task can be claimed as soon as it is filed |
| Pause one epic | **Missing.** Stop halts everything, an interrupt halts one agent |

**Will the vendors ship this?** They already ship a plan for one agent and one person, so Yoke doesn't build that. A plan that several people and agents from different vendors share, and that outlives any one session, is what this adds.

### How epics run now

Counted on 2026-12-25 in one swarm's tracker, over its 125 epics with more than three child tasks:

| | |
|---|---|
| Epics where a task has a recorded start | 123 |
| From filing the epic to its first start, median | 6 minutes; under 10 minutes for 76 |
| Child tasks | 1,707 |
| Of those, filed after work on the epic had started | 1,093 (64%); 473 of them a day or more after |
| Most tasks in progress at once in one epic, median | 5 |

Two things follow. A person has almost no time to object today. And most of an epic's tasks don't exist when it starts, so **an approval can't mean that nothing changes afterwards**. It has to cover what the tasks assume, not the list of tasks.

## 2. The plan is the epic

There is no second document to keep in step. The steps are the epic's tasks. The rest goes in the epic's `design` field, which `bd` prints with `bd show` and the project server already takes (`TASK_FIELDS` in `projectLog.ts`):

```markdown
## Goal
Invited people can export what they wrote.

## Decided
- D1. One JSON file, not one per channel. (task-ab12.1, task-ab12.3)
- D2. The Owner's Mac makes the file. (task-ab12.1)

## Open
- Q1. Include deleted messages? Recommended: no. (task-ab12.2)
```

- **Decided** lines are what the tasks may rely on. **Open** lines are questions, each with a recommendation.
- Each line names the tasks that rely on it. A line that names none is about all of them.
- A number is never used again, so "D2" in a comment keeps its meaning.
- Text that doesn't fit this shape is shown as it is, and counts as one line about every task.

Before a plan is offered for approval, the Concierge has an agent that didn't write it, from another vendor when there is one, read the tasks against the lines. It lists where two tasks assume different things. Each clash becomes an Open line. Yoke itself calls no model.

## 3. States

| State | Shown as | Can its tasks be claimed? |
|---|---|---|
| **Draft** | "Plan: draft", gray | No |
| **Waiting for approval** | "Plan: approve to start", red, in Needs you | No |
| **Approved** | "Plan approved by Dana", with what changed since | Yes |
| **Pausing** | "Pausing: 2 agents still working", amber | No new ones |
| **Paused** | "Paused by Dana", amber | No |

An epic without a plan works as it does today, and can be paused too.

### The hold

Every state but Approved puts one label, `yoke:plan-hold`, on the epic. Everything under it waits, as with `one-reading`. These ways were tried on `bd` 1.2.2 in an empty tracker:

| Way to hold an epic | Its tasks left out of `bd ready`? |
|---|---|
| A task that blocks the epic | Refused: "epics can only block other epics, not tasks" |
| The epic's status set to blocked | No |
| The epic deferred | Direct children only. A child's own children are still offered |
| Another epic that blocks it | Yes, at both levels tried. But it puts a made-up epic on the Board, and Yoke's own ready check doesn't follow it |
| A label the work order looks for on parents | No, but Yoke's work order leaves them out, tried two levels down with `one-reading` |

The label is the one to use: the work order already follows it up through as many as 64 parents, and the tracker here has 189 tasks two or more levels down.

**The hold is a rule for agents, not a lock.** `bd update ID --claim` succeeded under each hold it was tried with, and any agent that can write to the tracker can take the label off. So Yoke never says that nothing can start. It compares the label with its own record of the plan:

- A held task in progress that wasn't when the hold began shows as "Started before approval: task-ab12.3, by finch".
- A label that is gone with no approval on record is put back, and the plan says so.

**One label, several reasons.** A task can wait for the epic's pause and for two changed lines at once. Yoke keeps each reason in its record, and takes the label off only when the last one is settled.

## 4. Approving

One card, in Needs you and on the epic: the goal, the Decided lines, the Open lines with their recommendations, and the tasks. The button says what it does: **Approve, taking 2 recommendations**. Changing an answer first is one press on that line.

**An approval is for what was on the screen.** The window sends a fingerprint of the plan it drew: the `design` text, and each open task's id, title, description, acceptance criteria, parent and blockers. If the plan changed meanwhile, nothing is approved, and the card shows what changed. This is why the plan doesn't use `needs-you`: its Approve button records "Approved. Go ahead." whatever the task says by then.

Approving takes these steps. Each is saved as it is done, as in `readings.rs`, so a quit or Stop partway goes on from there:

1. The Open lines move to Decided, with the answers taken.
2. The plan and its tasks are read again. If they aren't what was approved plus step 1, it ends here: the hold stays on and the card shows what changed.
3. The hold comes off.
4. A comment on the epic: "Plan approved by Dana, version 2." It is looked for before it is added, so it is there once.
5. The Concierge is told. After a quit at the wrong moment it can be told twice, which does no harm.

A `bd` write that lands between 2 and 3 isn't caught there, and shows as changed since approval. The project server does both in one step (slice 7).

**Undo** pauses the epic as in section 5, hold first. It doesn't undo work already done, and says which tasks were started.

## 5. Pausing and changing it midway

**Pause** on the epic does two things, in this order:

1. The hold goes on, so no other task is offered.
2. Each agent with a task in progress under the epic gets one typed line, sent as the person who pressed Pause: "Plan paused by Dana. Stop at the next safe point, commit and push what you have, comment `Paused: <where you left off>` on task-ab12.1, open no PR and merge nothing for it, then end your turn."

It is typed, not queued: a ticket reaches a busy agent only after the turn it should have stopped (`waiting.rs`). The plan shows how that went for each agent:

| Shown | When | Then |
|---|---|---|
| Told | The line was entered | |
| Typed, not entered | Enter failed (`type_line` in `agents.rs`) | A link to its screen. Never typed again |
| Not known | The call failed, so the line may be there | The same |
| Not told | It is at a question, which a typed line could answer (`steer` in `chat.rs`) | Typed once the question is answered |

The epic says **Pausing** until the turn of each agent on it is seen to have ended. The agent's comment says where it left off, but doesn't count as having stopped. If an agent's Mac doesn't answer, the plan says "Can't tell whether finch has stopped", and it stays Pausing. For an agent that doesn't stop, the plan offers the interrupt Yoke already has. A task keeps its agent, and shows as paused, not green.

**Nothing else may restart a held task.** Yoke sends some work again by itself: after a usage limit it repeats the interrupted ticket or hands it to a replacement (`limit_move.rs`), and a message that got no answer goes again (`waiting.rs`). When that is for a held task, it waits for Resume.

**Changing the plan** is editing its lines and tasks while paused. Approving again shows only what changed since the last approval. Then:

- A task still in progress goes on with the same agent, which gets one message with the lines that changed for it. If that agent is gone, the task goes back to open.
- A task finished under a line that changed is listed as "Done under the old D2". Nothing is reopened. The Concierge proposes any follow-up as a new task.
- **Resume** with no changes is one press. Each agent that was paused gets its task back in one message.

**When an agent finds that a line is wrong**, it doesn't work around it. It stops that task and comments on the epic: `Plan change: D2 | <the new line> | <why>`. Yoke puts the hold on the tasks D2 names, or on the epic when it names none, and shows one card: the old line, the new line, why, the tasks that wait, and Approve or Keep D2. Either way, an agent that stopped for it gets its task back with the line that now holds. The rest goes on. Until Yoke has read the comment, only the agent's own stop holds; Yoke reads it only while it is running.

**A task added after approval** can be claimed at once. The plan shows it under "Added since approval", with who added it. It is bound by the Decided lines like any other. One added while the epic is held waits with it. Asking each time would have meant about nine more questions for each of these epics.

## 6. Who may do what

| | Read | Edit lines, answer Open lines | Pause | Approve, Resume |
|---|---|---|---|---|
| Owner | Yes | Yes | Yes | Yes |
| Admin | Yes | Yes | Yes | Resume only a pause of their own, if nothing changed |
| Team lead, Collaborator | Yes | Yes | No | No |
| Viewer | Yes | No | No | No |
| Agent | Yes | In a draft. After approval, only by `Plan change:` | No | No |

Editing is open because it starts nothing. Approving is what lets agents run on the Owner's logins, so it stays the Owner's.

**Two people editing at once.** Each edit is of one line and carries that line as the person saw it. The Owner's app applies them one at a time and refuses one whose line has changed, showing both. On the project server, `if_seq` does the same. Undo of an edit puts the old line back, unless someone has changed it since. An agent that writes the field with `bd` directly bypasses this. Yoke sees that the text differs from what it last saved, and says "Changed outside Yoke" with the difference.

In a project that hasn't moved to the server, an invited person's edit goes sealed to the Owner's app, which checks their role and logs it, as a change of Accountable does (`OwnerAsk` in `room.rs`).

## 7. What is kept, and what leaves the Mac

`plans.jsonl`, in Yoke's folder on the Owner's Mac: one line per step of each approval, edit, pause, resume and undo, the last line for an id winning (spread over lines here):

```json
{
  "v": 1, "id": "01MB4T", "project": "p1", "epic": "yoke-ab12", "kind": "approve",
  "by": {"host": true, "name": "Dana"}, "at": 1798225200000, "version": 2,
  "fingerprint": "sha256:5f0c…", "plan": "## Goal\n…",
  "tasks": [{"id": "yoke-ab12.1", "title": "Write the file", "sha": "sha256:91ab…"}],
  "answers": {"Q1": "no"},
  "steps": {"lines": true, "checked": true, "released": true, "commented": true, "told": false}
}
```

Removing the project deletes its lines.

The plan's text goes where the task's description already goes: to agents, and so to their model providers; to the project's tracker; and to the people let in to the project. In a project shared through a room it is sealed. In one that moved to the project server, the server keeps it in plain text it can read, as it does every other field of a task. That adds a field to a kind of data already sent, not a new kind. It isn't added to shared item links. AGENTS.md ("What leaves the Mac") gets its sentence in the first slice that sends it: 6 for rooms, 7 for the server.

**Stop.** Nothing is typed or sent while everything is stopped. Pause still puts the hold on, except in a project that moved to the server, where each step waits for the stop to end, as in `readings.rs`. The plan says which steps are waiting.

Plans need Beads or the project server. A project on Postgres or Linear doesn't offer one yet, and says so.

## 8. Slices

Each lands alone, in this order. 2 and 3 need 1. 4 needs 2 and 3. 5 and 6 need 4. 7 needs 4 too, but its check on `take` needs only 1 and can land early.

1. **The hold.** `yoke:plan-hold` works wherever `one-reading` does: `WORK_ORDER` and `PULL_SKIPS` (on parents and on the task itself), `held_for_one_reading`, `has_ready_work`, `sweep_ready`, the Board's own count (`NOT_CLAIMABLE` and `heldForOneReading` in `boardLogic.ts`), the words for other trackers in `storage/mod.rs`, and the standing instructions. The Board also refuses to start a held task, which it doesn't do today even for `one-reading` (`start_refusal`). The work Yoke sends again by itself waits too (section 5). Done when a task two levels under a held epic is offered by none of them and isn't in the Board's count, and is offered again once the label is off.
   Known limit: a Mac keeps offering held tasks until its scripts are written again by the new version, and a copied claim script until someone updates it.
2. **The plan on the epic.** Read, show and edit the lines, for the Owner. Done when text in another shape is shown whole and saved unchanged, and an edit to a line that changed is refused.
3. **Pause and Resume**, on any epic. AGENTS.md ("Hard boundaries") gets its sentence here, since Yoke may type the line later than the press. Done when a busy agent gets the line during its turn, each row of the table in section 5 is shown and none is typed twice, and "Paused" never shows while an agent is working or can't be read.
4. **Approve and Undo.** Done when a plan that changed after the card was drawn, or between two steps, isn't released; a quit after each step goes on at the next start and leaves one comment; and a held task in progress is named.
5. **Plan change.** Done when a comment about D2 holds only the tasks D2 names, a task that also waits for D3 stays held when D2 is settled, and each agent that stopped gets its task back.
6. **Invited people.** Done when each role can do what section 6 says and nothing else, checked by the Owner's app and not only the window.
7. **The project server.** Here the hold can be a real check. Needed before any released app moves a project:
   - A node's `take` checks only that the task is open (`nodeWork` in `projectLog.ts`). It must refuse a held one, by the labels on the task and the ones above it, for `one-reading` too. A `take` sent again is checked again (`mayStart` in `leases.ts`), since the hold may have come in between.
   - Anyone but a Viewer can change a task's labels, parent and `design` (`changeTask`). Taking the hold off, or moving a task out from under it, must be the Owner's alone, and Approve one call that checks the plan and releases it together.
   - Known limit: the server knows which person is signed in, not whether it is they or their agent. So this keeps other people from approving, not the Owner's own agents.

**When to stop.** After slice 4, look at the first 20 plans. If more than half were approved with no line changed, no Open line answered differently and no task edited, the approval is a delay and not a decision: ask for fewer plans, and don't build slice 5.

## 9. Proposed defaults, awaiting DROdio

None of these is approved yet.

1. **Which epics wait for a plan?** Proposed: those where someone asks for one ("plan this first"), and those rated high risk or above. In the tracker above, 43 of all 142 epics are. Or: only when asked. Or: every epic with more than three tasks, 125 of 142.
2. **Who approves?** Proposed: the Owner alone. Or: Admins too, though the agents run on the Owner's logins.
3. **Do tasks added after approval wait?** Proposed: no, they are shown as added. Or: they wait, which would have been about nine more questions per epic.
