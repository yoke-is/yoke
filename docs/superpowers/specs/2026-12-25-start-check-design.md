# A check before an agent starts: what it needs, and what it is guessing

Status: proposed, for review before any code.

The request was a green, yellow or red confidence rating before an agent starts, with questions first when it isn't green. This design keeps the purpose, which is finding out early what would stop a task, and changes the form: **the agent lists what it needs and what it is guessing, and Yoke works out the rating from that list.** Section 2 says why, and section 9 asks.

## 1. What exists, and what is missing

| Need | Today |
|---|---|
| Keep a task from being claimed | **Built.** The labels in `PULL_SKIPS` (`preamble.rs`): `needs-you`, `needs-access`, `discussion` and others |
| Two people's asks that conflict | **Built.** The `one-reading` hold (`readings.rs`) |
| Think an idea through before building | **Built.** Grill and Brainstorm in a card's Discussion (`CARD_DISCUSSION` in `preamble.rs`), when a person asks |
| Say what stopped a task | **Built.** An `Unblock:` comment, once the agent is stuck |
| Look for what will stop a task before starting it | **Missing.** A claimed task goes to its agent as one line: its id, its title and "claimed from the work order" |
| See what an agent assumed | **Missing.** It is in the agent's final report, if anywhere |

**Will the vendors ship this?** For one agent and one person, they already have: [Devin 2.1](https://cognition.ai/blog/devin-2-1) shows 🟢 🟡 🔴 and asks questions when it isn't green. Yoke shouldn't build another rating of that kind. What it can add is a list kept on the shared task, in one form whatever vendor's agent wrote it, that the lead and the next agent can use.

### What stops tasks now

Counted on 2026-12-25 in one swarm's tracker, which began on 2026-12-11. "Stalled" means an `Unblock:` comment was posted after the task was started, leaving out tasks that ever asked for a merge approval.

| | Started | Stalled |
|---|---|---|
| Size M or larger, or risk high or above | 998 | 97 (9.7%) |
| All other tasks | 3,294 | 70 (2.1%) |
| All | 4,292 | 167 (3.9%) |

We read the first such comment on 40 of the 167, picked at random, and sorted them by hand:

| What the task lacked | Of 40 |
|---|---|
| A sign-in, a key, or a step on a person's own device or account | 14 |
| An approval: a deployment, a setting, a cost, a new kind of data sent | 12 |
| **A choice between designs or readings** | **8** |
| Someone else's work: a pull request not merged, a document not in the repo | 6 |

One reader sorted them, so treat the split as rough. Two things follow:

- **Most stalls aren't doubt about how to do the work.** They are something missing, and an agent asked "how sure are you?" may never mention it. An agent asked "what do you need that you don't have?" has to look.
- **Large and high-risk tasks stall between four and five times as often.** They are 23% of tasks and 58% of stalls, so that is where a check belongs.

## 2. Why not ask for a colour

- **Agents rate themselves too high.** [One study](https://arxiv.org/abs/2602.06948) of 2026 found every agent it tested overconfident; some that succeeded 22% of the time predicted 77%. [Another](https://arxiv.org/abs/2512.24661) found the same for every model it tested, though most did better than chance at telling likely successes from likely failures. So a self-rating can help put tasks in order, but "green" can't be taken at its word.
- **Agents often can't tell a vague task from a clear one**, but do much better once they ask: up to 74% better on vague tasks in [Ambig-SWE](https://arxiv.org/abs/2502.13069). The value is in the questions, not in the rating.
- **Cognition does report that its scores work:** a green one was twice as likely as a red one to end in a merged pull request. That is the vendor's own figure for its own agent, with no method given. Slice 1 finds out what is true here.
- **Yoke's colours are taken.** Green means measured, active progress, and red means a person must act ([DESIGN.md](../../../DESIGN.md)). A green mark on work that hasn't started, based on the agent's own opinion, would break the first rule.

## 3. The check

Before its first change, the agent reads the task and the code it touches, and posts one comment:

```
Log: Start check
Done when: an invited person can save what they wrote as one JSON file
Looked at: src-tauri/src/room.rs, open pull requests, task-ab12 and its epic
Guess: deleted messages are left out. Cheap to change: one filter
Guess: the file goes to Downloads. Cheap to change: one path
Needs choice: whether the Owner is told about each export. I recommend yes
```

- **Done when** is one sentence someone else could check.
- **Looked at** says where the agent looked, so a reader can see what it missed.
- **Guess** is something the task doesn't say, that the agent will go ahead on, and what changing it later would cost.
- **Needs** is something it can't go on without. The next word says which kind (section 4).

It starts with `Log:` so that every version of Yoke files it in the task's audit log, as it does an agent's other notes. Lines are statements: a `Log:` comment with a question mark in it is shown as an open question (`is_log_note` in `hands.rs`).

**The rating** is worked out by Yoke, never written by the agent. The first row that fits wins:

| The check has | Shown as | The agent |
|---|---|---|
| Any **Needs** line not yet settled | "Needs 1 thing" | Hands the task back (section 4) |
| No **Done when** or no **Looked at**, or a line Yoke can't read | "Start check incomplete" | Fills it in, then starts |
| Any **Guess** | "2 guesses" | Starts |
| None of these | "Nothing missing found" | Starts |

"Nothing missing found" says what happened. "Confident" or "Clear" would promise more than anyone knows.

**A guess or a need?** It is a guess when the agent can recommend an answer and changing it later is cheap. Then it goes ahead, as the rule on reversible choices already tells it to. It is a need when a wrong answer would throw most of the work away, can't be undone, or isn't the agent's to give. The agent first tries the repo, the tracker and another agent.

**The newest check on a task counts**, and each agent that starts the task posts its own. So one handed back and answered gets a fresh check, which reads the earlier one and the answer. Until then, a check whose needs are all settled (section 4) shows as "Answered since". An agent that finds a need partway through posts a new check too. The older ones stay in the audit log.

**Which tasks.** Size M or larger, or risk high or above. Any other task gets one when its ticket asks for it. An agent that finds a small task unclear still says so, as now.

## 4. When something is needed

Each kind already has a label or a dependency, and a way to clear it. Nothing new is added:

| Line | What the agent does | Who clears it |
|---|---|---|
| `Needs access:` a key, dashboard, deploy or release an agent may hold | Label `needs-access` | The lead, or an agent with that access |
| `Needs person:` one of the five things only the Owner can do | Label `needs-you`, with an `Unblock:` comment | The Owner |
| `Needs choice:` a decision the agent shouldn't guess, and anything that fits no other line | Label `discussion` | A person's decision (below) |
| `Needs work:` another task or pull request first | A dependency on that task, filing one if there is none | Closing that task |
| Two people's asks conflict | Label `one-reading`, and tell the lead, who runs the existing procedure (below) | Whoever that procedure allows |

Then it hands the task back and takes another. The label and the release go in **one** command, so that no other agent can claim the task in between. The check is posted first, so the reason is there before the task changes:

```sh
bd comment ID --file CHECK_FILE
bd update ID --status open --assignee "" --add-label discussion
```

For `Needs work:` the dependency is added before the release.

**A label stays until every need it stands for is settled.** Two needs of different kinds get both labels; two choices share one `discussion`. Needs are numbered from the top of the newest check, and whoever settles one says so in a `Reading:` or `Log:` comment ending `Settles need 2.` They then read the task's comments again, and take a label off only if no need it stands for is left. A `Needs work:` line is settled when the task it names closes. A task that is partly blocked is split: the part that can go ahead becomes its own task.

**Conflicting asks follow the one-reading procedure in full**, not the steps below: "Two people, one bead" in [the preamble](../../../src-tauri/preamble/v2.md). The lead's reply opens with its marker naming both messages, then proposes a reading. Only the people it names can agree one: the host, the task's Accountable person when they aren't one of the two askers, or both askers.

**The lead looks first.** The agent's report names what is needed. The lead looks in the thread, the tracker and the repo before asking anyone. `discussion` still comes off only on a person's decision, as AGENTS.md requires: one already on record, which the lead cites, or a new one. If the lead finds that it was a fact and not a choice, the lead writes where the fact is, which settles that need.

A choice that does reach a person goes as one message with at most three questions, each with a recommendation, so that "yes" accepts them all. That is for choices only. Approvals go as lettered items, each answered by its letter, as the standing instructions already say. With the [question routing design](https://github.com/yoke-is/yoke/pull/3223), it goes to whoever that names for the task.

**The answer goes on the task**, not only to the agent that asked: `Reading: tell the Owner about each export. Agreed by Dana, from msg-…. Settles need 1.` Agents already take the newest `Reading:` over the description. Each answer is a comment of its own, so an agent reads all of them, not only the last. If nothing else holds the task, it goes back to its place in the work order for any agent to take. A `risk:very-high` task is never in the claim command's list, so the lead tickets that one.

**Nothing waits unseen.** Today a task labelled `discussion` sits in Backlog with nothing to say why. From slice 3 its card says "Waiting for an answer", in amber, from the label alone. Red stays on the question itself, once a person has been asked.

**With a [shared plan](https://github.com/yoke-is/yoke/pull/3224):** something the plan has decided is not a guess. An agent that thinks a Decided line is wrong uses that design's `Plan change:`. A need that affects several tasks becomes an Open line on the epic, asked once.

## 5. What it never does

- **It gives no permission.** "Nothing missing found" skips no review, merge approval, risk rating or Autonomy setting.
- **It isn't a lock.** Yoke can't stop an agent that starts without a check, and doesn't say it can. A task that should have one and doesn't shows "No start check" in its details, not on its card.
- **It doesn't settle whose instruction wins.** Agents are unreliable at that: [a study of agents with several users](https://arxiv.org/abs/2604.08567) found they often fail to keep priorities stable when people's goals conflict. So a conflict between two people is never a **Guess**.
- **It doesn't rank agents.** Results are counted by kind of line, not by agent. Autonomy earned from a track record is a separate idea, and this data alone wouldn't support it.
- **Yoke calls no model.** It reads the lines. An agent writes them.

## 6. What people see

- **On the card**, only what the task's label says: "Waiting for an answer" for `discussion`, and what the others already show. Guesses don't go on the card, because nobody has to act on them.
- **In the task's details:** the rating and the check, who wrote it and when, with each guess on its own line.
- **Change** beside a guess puts "Change this guess on task-ab12: deleted messages are left out" in the message box, for the person to finish and send. Nothing is sent until they do, and it goes as any message of theirs does.
- **On a merge approval**, the guesses are listed under "Guessed, not asked". That is when a wrong one is still cheap to fix.

A line that Yoke can't read is shown as written. It is never dropped, and never counted as "Nothing missing found".

**One result for every surface.** The parser returns this for the newest check, and the details, **Change** and the approval card all read it. For the check in section 3:

```json
{
  "rating": "needs",
  "author": "mini-12",
  "at": "2026-12-25T18:04:00Z",
  "done_when": "an invited person can save what they wrote as one JSON file",
  "looked_at": "src-tauri/src/room.rs, open pull requests, task-ab12 and its epic",
  "guesses": ["deleted messages are left out. Cheap to change: one filter", "the file goes to Downloads. Cheap to change: one path"],
  "needs": [{ "number": 1, "kind": "choice", "text": "whether the Owner is told about each export. I recommend yes" }],
  "unreadable": []
}
```

`rating` is `needs`, `incomplete`, `guesses`, `nothing_missing` or `answered_since`. `needs` holds only the unsettled ones, each keeping its number; `kind` is `access`, `person`, `choice`, `work` or `other`. `author` and `at` are the comment's own. With no check the result is `null`.

## 7. What is kept, and what leaves the Mac

The check is a comment, so it is kept where the project's comments are kept: `bd`, the storage provider the Owner chose, or the project server. It goes to the agents that read the task, and so to their model providers. None of that is new.

**Invited people** in a project shared through a room don't get comments, only the time of the newest one. So they see the label's effect but not the check. Sending it would be a new kind of data to the room, and isn't proposed here.

**Stop** needs nothing new: Yoke sends nothing by itself here, and **Change** only fills in a message.

**Reading the checks** adds no reads of the tracker for the Board. The card uses the label, which the Board already has. The check itself shows only where that task's comments are read anyway: its details and its approval card.

**Beads only, at first.** The labels, the release and the claim command here are `bd`'s. A project on Postgres or Linear, or one moved to the project server, isn't given the instruction until each has its own way to hold and release a task in one step.

## 8. Slices

Each lands alone. 2 needs 1's result, 3 needs 2, and 4 needs 3.

1. **Try it, with no change to the app.** A swarm whose claim script is its own copy adds the sentence to the ticket of each task of size M or larger, or risk high or above, and writes the task's id to a list. The lead does the same for the tickets it writes. Stop at 200 tasks on the list: only those count. At the rate above, about 19 of them would stall. For 50 of them, an agent from another vendor also writes a check without seeing the first. That one goes in a file, not on the task, so it can't replace the check in use.

   Seven days after the last one starts, give each task one result, from **the working agent's own checks only**, since those are what it had:
   - **Missed:** it stalled on something those checks hadn't named beforehand, whatever else was caught.
   - **Caught:** otherwise, it was handed back for something that did turn out to be needed.
   - **Neither:** everything else.

   Also count the **false** Needs lines in those checks: the ones the lead could answer by looking.

   Report the 50 second checks **separately**: how many named something needed that the first had missed. They change no task's result and count toward neither limit below.

   **Stop if fewer than half are caught** (caught out of caught plus missed), **or if more than 1 in 3 Needs lines are false.** About 19 stalls is few, so a result **near** a limit, on either side, means trying 200 more and then deciding on all 400. Near is 40% to 60% caught, or 25% to 40% false. If one result is clearly past its limit, stop, however near the other is. Done when the counts are added to this document.
2. **The instruction.** The claim command adds one sentence to the ticket of a task that should have a check, naming where the format is written down. The format goes in a file Yoke writes, as the claim script itself does, because the preamble has a size budget (`the_preamble_stays_within_its_size_budget`). The preamble gets one line for tickets a lead writes. Done when tests show that a size M task's ticket has the sentence and a size S, low-risk one's doesn't; that a high-risk size S one does; that a task handed back with each label, or with a dependency, isn't offered by the claim command; that it is offered again once that is cleared and nothing else holds it; that a task with two choices, answered separately, is offered only after the second; and that one with two different labels is offered only once both are off.
3. **Reading and showing it.** One parser in the Rust core works out the rating. The task's details show the check, the card shows "Waiting for an answer", and **Change** fills in a message. Done when tests cover each row of the rating table, one with a **Needs** line and no **Done when** (a need), a newer check replacing an older one, one of two choices settled (the other still a need), "Answered since", a **Needs** line of an unknown kind (shown, and counted as a need), and text in another shape shown whole; and when a task labelled `discussion` with no check still says that it is waiting.
4. **On a merge approval.** "Guessed, not asked" on the approval card. Done when each guess in the current check appears there in the agent's words, a task with no guesses shows no such heading, and a guess replaced by a newer check isn't listed.

If slice 1 shows that the second agent catches much more than the first, slice 2 has another agent write the check for tasks at risk high or above. Otherwise the agent that will do the work writes it, since it has to read the same code anyway.

**Not proposed: rating the whole backlog in advance**, as Devin does for Linear and Jira issues. Half of the tasks here start within 35 minutes of being filed, and a check goes stale as the code changes.

## 9. Proposed defaults, awaiting DROdio

None of these is approved yet. A Codex agent reviewed this design, and its view is given with each.

1. **A list, or a colour?** Proposed, and the reviewer agrees: the agent lists needs and guesses, and Yoke words the rating from them, with no green, yellow or red (sections 2 and 3). Or: the three colours as requested, which needs an exception in DESIGN.md, since green there means measured progress.
2. **Does a missing answer stop the task?** Proposed, and the reviewer agrees: yes for a **Needs** line, which hands the task back while the agent takes another. No for a **Guess**, which can be reversed, so the work goes ahead. Or: the agent always starts and asks alongside, which keeps the task moving but builds on answers it doesn't have.
3. **Which tasks?** Proposed, and the reviewer agrees: size M or larger, or risk high or above, starting with the 200-task trial (section 8). That was 403 of the 2,163 tasks started in the last 7 days. Or: every task, for the remaining 42% of stalls at about five times as many checks.
