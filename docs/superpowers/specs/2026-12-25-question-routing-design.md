# Who an agent's question goes to, and how many one person gets

Status: proposed, for review before any code.

In a shared project, an agent's question should reach the one person who can settle it, and no one should have more waiting on them than they can read. This design covers both. The second part departs from the request, which was a cap of 2 to 4 live agents per person: section 5 says why, and section 8 asks.

## 1. What exists, and what is missing

| Question | Today |
|---|---|
| Whose call is a task? | **Built.** One Accountable person per task, picked, or taken from its epic, whoever filed or asked for it, or the project (`accountable.rs`) |
| Who hears that a task is blocked? | **Built.** Its Accountable person and its Informed list (`task_changes.rs`) |
| Who gets a permission prompt? | **Built.** The project's lead first, then the Owner (`prompt_route.rs`) |
| Who does a `needs-you` task wait on? | **The Owner**, in the Inbox and the Board |
| Who does a question in the chat wait on? | **Everyone who reads it.** `waitingAsks` in `src/thread.ts` marks it waiting for each person until that person writes something |
| Who owns an area, such as the relay? | **Missing.** The nearest is picking an Accountable person on an epic |
| How much is waiting on one person? | **Missing** for anyone but the Owner |

So in a project of four people, one question shows red in four windows, and three of those people can't tell that it isn't theirs.

## 2. Two kinds of question

**Permission** stays with the Owner, always. Agents may put `needs-you` on a task for five things only: spending money, a sign-in, a device in the Owner's hands, acting as them with outsiders, or something Autonomy says to ask about (`preamble/v2.md`). No one else can answer any of those, so **nothing here moves a `needs-you` task, a permission prompt or a merge approval.**

**A choice** can move: which of two designs, what a screen should say, whether an edge case matters. Agents ask these in the chat with `<!-- yoke:needs-answer -->`, and a task held for one carries the `discussion` label.

Everything below is about choices asked in the chat.

## 3. Who it goes to

The agent never names the person. It names the task, in a second line that older versions of Yoke already hide:

```
<!-- yoke:needs-answer -->
<!-- yoke:about task-ab12 -->
Should a removed person's link stop at once, or at the end of the day? I'd stop it at once.
```

The Owner's app works out the person when the question arrives. First match wins:

1. The task has `needs-you`: the Owner.
2. Someone picked as Accountable on the task, or on an epic above it.
3. The person who owns the task's area (section 4).
4. The task's default Accountable person, as the Board shows it.
5. No task is named, and it is a reply: whoever wrote the message it answers.
6. Anything else: the Owner.

It goes to the Owner instead when the person found:

- is a Viewer, hasn't been let in, or has left;
- can't read the channel the question is in;
- or can't be told apart from someone else. People are matched by room member id, never by a name alone.

A question goes to one person. The others see it in the chat as they do now, with "Waiting on Priya" in place of the red mark.

> finch asks about a task under the Relay epic. Priya is Accountable for the epic. The question is red in her window and says "Waiting on Priya" in Dana's.

**Answering.** The person presses an option or replies to the question. Only a reply to it settles it, or the agent's own `yoke:resolved` line: today anything they write in the chat does, which would drop a question that has just one person to answer it. The reply goes to the agent through the same checks as any message of theirs, so where the Owner approves messages first, this one waits too, and the question then says "Priya answered. Waiting on Dana to approve".

**What an answer allows.** It settles that choice and nothing else. The agent is told: "Priya answered this as the person who owns Relay. It approves no merge, spending or access." A mislabelled permission question therefore gains nothing by reaching Priya: the merge and access rules still ask the Owner.

**It comes back.** A question moves to the Owner, who then sees it as theirs, when:

- the person presses **Not mine**;
- they leave, or become a Viewer;
- or 4 hours pass with no answer. The person can still answer: the first reply settles it for both.

The Owner can press **Take it** at any time. So no question is ever waiting on nobody, and the Owner can always see every one.

## 4. Areas

An area is a name, one person, an optional backup, and the epics and task labels it covers: "Relay, Priya, backup Dana, label `relay`".

- Kept in `areas.json` in Yoke's own folder, beside `accountable.json` and for the same reason: agents write the tracker directly, so an area kept there could be changed by one. An agent running as the same macOS user can still edit the file; the log shows only changes made in Yoke.
- The Owner sets them in Project details. Each change is a line in `areas.jsonl` with its undo.
- A task in two areas goes to the one that names its nearest epic, then to the area listed first.
- An area decides who is **asked**. It doesn't change who is **Accountable**, so no task changes hands when an area is added.

No file paths. A question comes before the code is written, often with no file to match, and a list of paths goes stale unseen. Labels and epics are already on the Board where people can see them.

Areas come after the rest (section 7), and only if they turn out to be needed: picking an Accountable person on an epic already covers a good part of this.

## 5. The limit

**Proposed: limit the questions waiting on a person, not the agents running.**

The request cites Microsoft Research's ParallelPilot for 2 to 4 agents. [The paper](https://arxiv.org/abs/2609.33113) reports that as what people did, not as a ceiling. Of the 14 developers it first studied, most ran two to four sessions, and the most any had run at once ranged from three to eight. With the paper's dashboard, 16 others ran about one more agent, in 20-minute blocks. It tested no limit, and its sessions were ones a person watched and prompted by hand.

Yoke's agents mostly aren't watched. In this project on 2026-12-25, 532 tasks were in progress under 111 different names, not all of them running, with 41 tasks waiting on the Owner. A limit of 4 agents would stop nearly all of that work, and the 41 would still be there. What a person runs out of is attention, and a question is what spends it.

So:

- **What counts:** choices waiting on a person that are theirs under section 3. Questions, not agents, because the lead often asks on behalf of several. For the Owner, across all their own projects; for anyone else, in this project, which is all the Owner's app can see.
- **The number:** 3, which the Owner can set from 1 to 10, or turn off, per project.
- **At the limit:** the next question goes to the area's backup if they are under theirs, and otherwise to the Owner.
- **The Owner has no one to pass to**, so theirs is only shown: "5 questions waiting on you". Permission questions never count and are never passed on.

A question already with someone never moves because of the limit. **No question is hidden or held back, and no agent is stopped or refused work.** Holding questions would break the rule that nothing a person must act on is hidden, and stopping work would let three unanswered questions idle a swarm overnight.

## 6. What is kept, sent and shown

**Kept:** `question-routes.json` on the Owner's Mac: for each open question its message id, task, person, the rule that chose them, when, and its state. The question's words stay in the thread. Every move and answer is a line in the project's audit log: "Asked Priya: Accountable for epic-ab12", "Back to Dana: no answer in 4 hours".

**Sent:** the question is already in the shared chat. The room gets one new field with it, sealed like the rest: the member id it waits on, and since when. **Not mine** is a new sealed ask to the Owner's app, checked as Accountable changes are. An older Yoke ignores the field and shows the question as waiting on its reader, as today.

**Shown:**

- On the question: "Waiting on Priya · 2 h", and why on hover: "Owns Relay".
- For the person it is with: the red mark, **Not mine**, and a notification.
- For the Owner: a closed **With others** line in the Inbox, with its count and each question under it. It isn't red until a question comes back. Its Away copy goes to the phone only then.

A Mac that has only joined projects has no Inbox yet. There the red mark on the project and the notification carry it.

**Stop** pauses the 4 hours, and nothing moves until Resume. A question in a private channel never leaves it: someone who can't read the channel is never named there.

**Not covered:** projects moved to the project server, which no released app does yet. There the server has to decide who a question is for, since no Mac need be on. Agents another person runs on their own Mac aren't covered either: their questions go to that person.

## 7. Slices

Each lands alone. 2 needs 1's result; 3 and 4 need 2; 5 needs 4.

1. **Measure.** A read-only dev tool on the Owner's Mac prints, for one real shared project over 30 days: how many chat questions there were, how many name a task in their text, whom rules 2, 4 and 5 would have chosen, and how long each waited. It prints counts only. **If fewer than 1 in 10 would go to someone other than the Owner, stop** and come back to this design. Done when its result is added here.
2. **One person per question.** The `yoke:about` line, rules 1, 2, 4, 5 and 6, "Waiting on Priya", settling only by a reply, the With others line, Take it, and going back to the Owner when the person leaves or becomes a Viewer. These land together, so no question can be stuck with someone. Done when tests cover each rule and each case that falls to the Owner, two members with one name, a private channel the person can't read, an older Yoke on either side, and a message in the chat that isn't a reply leaving the question open.
3. **Coming back by itself.** Not mine, and the 4 hours. Done when a test drives each one and the question is with exactly one person, or with that person and the Owner after 4 hours, at every step, a restart and a Stop included.
4. **Areas.** `areas.json`, its place in Project details and rule 3. Build it only if slice 1 or a month of slice 2 shows questions going to the Owner for lack of an area. Done when a test shows a picked Accountable person beats an area, an area beats the default, and adding one changes nobody's Accountable.
5. **The limit.** Done when a test shows the fourth question going to the backup, then to the Owner when the backup is full, and a `needs-you` task neither counted nor moved.

## 8. Proposed defaults, awaiting DROdio

None of these is approved yet.

1. **What is limited?** Proposed: questions waiting on a person, 3 at once, with no agent stopped (section 5). Or: agents running for a person, 4 at once, with new ones refused past that. That is the request as written. It would need an exception for the Owner, and in a project like this one nearly all agents are the Owner's.
2. **May an invited person's answer settle a choice without the Owner?** Proposed: yes, for that choice only, under the message approval the Owner already set. Or: the Owner confirms each one, which leaves them as many interruptions as now.
3. **How long before a question comes back?** Proposed: 4 hours, day or night. Shorter wakes the Owner for questions a colleague would have answered after lunch.
4. **May the room carry who each question waits on?** Proposed: yes, sealed, to everyone who can already read the question. It is a new field sent off the Mac, so it needs approval before slice 2.
