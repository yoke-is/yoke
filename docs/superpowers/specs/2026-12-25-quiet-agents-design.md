# When an agent goes quiet

Status: proposed, for review before any code.

An agent can stop getting anywhere without saying so. Its task stays In progress, nobody else takes it, and a person finds out hours later. This design says how Yoke notices, what it tries first, and when it tells someone. It covers silence. An agent that is busy and burning money is a matter for budgets.

## 1. What exists, and what is missing

| Case | Today |
|---|---|
| A person's message nobody picks up | **Built.** After 5 minutes the chat says so (`chat/pickup.rs`), and Yoke asks again by itself for about a day (`chat/ask_again.rs`) |
| An agent the swarm says stopped taking tickets | **Shown** as "not taking tickets". Nobody is told |
| An agent held at a permission prompt | **Built.** The lead gets it, then the person after 10 minutes (`prompt_route.rs`) |
| An agent paused on a usage limit | **Built** (`limit_move.rs`) |
| An idle agent with tasks waiting | **Built.** It is told to take the next one (`keep_busy.rs`) |
| A Board task that hasn't moved | A filter the person has to use (`boardAgeLogic.ts`) |
| An agent that says it is working and writes nothing | **Missing** |
| A started task whose agent is gone, or has moved on | **Missing** |

## 2. What silence means here

Measured on 2026-12-25, reading only times and kinds of line, never words.

**Working agents.** 3,991 turns, from the 250 most recent Claude Code transcripts on one agents' Mac:

| Silent for at least | While a command ran | With no command running |
|---|---|---|
| 5 minutes | 467 | 47 |
| 15 minutes | 70 | 28 |
| 30 minutes | 23 | 13 |
| 60 minutes | 4 | 6 |

- **Silence during a command is normal.** All 467 were in a command with a time limit of its own, and none ran more than 2 minutes past it.
- **Most of the rest got going again.** Of the 28 silences of 15 minutes or more with no command, 26 ended with the agent carrying on, and 2 when a new message came. Why they were silent wasn't checked; a Mac asleep looks the same.
- 27 of the 250 transcripts stop in the middle of a turn and never go on. The swarm's own status is what shows whether such an agent is still there.

**Tasks.** In this project's tracker 532 tasks were In progress, under more than 100 names. Half hadn't been updated for 28 hours, and 293 not for a day. Comments aren't counted there, so the real numbers are lower.

So a timer on silence alone would mostly be wrong, and **started tasks with nobody on them are the larger problem.** Not covered by the numbers: Codex, and agents on other Macs.

[Gas Town](https://github.com/gastownhall/gastown), which the request names, came to a similar rule. Its [check for stuck agents](https://github.com/gastownhall/gastown/blob/main/plugins/stuck-agent-dog/plugin.md) restarts an agent only when its session or program is dead. One that is alive and silent is only watched, because quiet research "can be legitimate live work".

## 3. Three findings, from certain to unsure

| Finding | When | How sure |
|---|---|---|
| **Nobody on it** | A task is In progress and its agent is gone, has exited, or isn't taking tickets, for 10 minutes | Certain |
| **Moved on** | A task is In progress, its agent is there, and for 4 hours the agent has been idle or on other work, with no comment or change on the task | Likely |
| **Quiet** | An agent is on a ticket, no command is running, and it has written nothing for 30 minutes. Or a command is 5 minutes past its own limit, or has none and has run for 2 hours | Unsure |

Only an agent's own Mac can say these. **It is never a finding when Yoke can't tell:** the Mac was asleep or out of reach, the swarm didn't answer, the runtime's record can't be read, or the holder is a name Yoke doesn't know. Then the row says "Can't tell", with why. Time a Mac was asleep doesn't count.

Also never a finding: an agent paused, held at a prompt, or waiting for an answer it asked for; a task that is blocked, held or waiting on a person; a person's own connected session; anything while everything is stopped.

Yoke reads the time and kind of the last line in the runtime's own record, for Claude Code and Codex alike, and never its words. An agent run by Yoke's node is read from the node.

## 4. What Yoke does about it

One step at a time. Any sign of life ends it.

1. **Show it.** On the agent's row and the task's card: "Quiet for 32 min", "Nobody on it since 14:05". Never "stuck" or "failed", which Yoke doesn't know.
2. **Nudge once**, only for Quiet and Moved on. A quiet agent gets one typed line, since a ticket would wait behind the turn that is stuck. An idle one gets a ticket. "Yoke, not a person: nothing from you on task-ab12 for 32 minutes. Go on, or say on the task what you are waiting for."
3. **Tell the lead** after 15 more minutes, or at once for Nobody on it. One ticket lists every finding in the project, with the last commit and whether there is uncommitted work. The lead decides: leave it, ask the agent, or put the task back on the Board with a comment on where the work is.
4. **Tell the person** only when the lead can't settle it (section 5).

**Yoke itself never ends an agent, takes a task away or throws work away.** Uncommitted work is only in that agent's folder, and the measurements say a silent agent is probably fine.

**Refresh** is a button on the row, for the person. It ends the agent's current turn and starts it again with its conversation. It says what is lost first: "Ends the command it is running. Its files stay." Yoke's node can do this today (`agent.stop`, then `agent.message`). The swarm runtime most agents use has no command that restarts one agent and keeps its conversation, so there the button isn't shown until it does.

## 5. Who hears, by what is waiting

What is held up decides, not how long the silence is:

| What waits on it | Lead | Person |
|---|---|---|
| A person's message | At once | As today, by the notes that exist (section 1) |
| A P0 task, or one that blocks a P0 | At once | If the lead hasn't answered in 15 minutes |
| A P1 task | After the nudge | If the lead hasn't answered in 2 hours |
| Anything else | After the nudge | Never by itself. It shows on the Board |
| The lead itself is quiet, or gone | - | After 15 minutes: nobody else can act |

The person gets one Inbox item per project, never one per agent: "3 tasks have nobody on them", each listed, with a recommendation and **Put back on the Board**. It goes away by itself when the work moves. More than 10 new findings within 10 minutes is one finding about the Mac or the swarm, not ten about agents.

## 6. What is kept, and undone

`quiet.json` in Yoke's own folder, so a restart nudges nobody twice:

```json
{"project": "p1", "agent": "finch", "task": "ab12", "finding": "quiet",
 "since": 1798200000000, "seen_at": 1798201920000, "step": "nudged",
 "nudged_at": 1798201920000, "lead_ticket": null, "person_at": null, "ended": null}
```

`finding` is `nobody`, `moved_on` or `quiet`. `step` is `shown`, `nudged`, `lead` or `person`. `ended` says when and how: `alive`, `put_back`, `dismissed`, `done` or `stopped`.

Each nudge, ticket and button is a line in the project's audit log, and the nudge shows in the chat as Yoke's:

```json
{"id": "01MB4C", "at": 1798201920000, "project": "p1", "kind": "nudge",
 "action": "Nudged finch: quiet for 32 minutes on ab12", "actor": {"name": "Yoke", "kind": "yoke"},
 "agent": "finch", "credential": "unknown", "link": "task:ab12", "retention": "keep", "prev": "sha256:77de..."}
```

- **Undo:** Put back on the Board has an Undo that gives the task back to the same agent, unless someone has taken it since. A nudge can't be recalled.
- **Leave it alone** on the row stops findings for that agent and task until the task next changes.
- **Stop** ends every step. Resume starts the clocks again from zero.
- **Limits:** one nudge per finding, and at most 3 for one agent in a day. One ticket to the lead per project in 30 minutes.
- **Nothing new leaves the Mac,** except that a nudge or ticket reaches the agent's model provider like any other. Invited people see the states with the agents and tasks they already see.

## 7. Slices

1 comes first. 2 and 3 need 1; 4 needs 3; 5 needs 1.

1. **Show it.** The three findings and Can't tell, on rows and cards, with nothing sent. Run it for a week on real projects and write here how many findings of each kind there were and how many were wrong. **If more than 1 in 5 Quiet findings were wrong, raise the 30 minutes before slice 2.** Done when tests drive each finding and each case in section 3 that is never one, for both runtimes, with sleep and a restart included.
2. **The nudge.** Done when tests show one nudge per finding across a restart, none after a Stop, none to an agent that has just written, and the daily limit.
3. **The lead.** Done when tests show one ticket for several findings, the task's last commit and uncommitted work in it, and a finding that ended before the ticket went left out.
4. **The person.** Done when tests drive each row of the table in section 5, a quiet lead included, and 11 findings at once give one item. Every Inbox and Board scene still passes.
5. **Refresh**, for agents Yoke's node runs. Done when a test shows the conversation goes on after it, its files are untouched, and a refused start leaves the agent shown as stopped, not working.

**Would a vendor ship this?** Their apps may well show one agent's own silence. The Board side, across vendors and Macs, is Yoke's, and it is the larger part.

**Not covered:** an agent that writes a lot and gets nowhere, such as one repeating a failing command. That needs a view of what it does, not of when, and belongs with budgets.

## 8. Proposed defaults, awaiting DROdio

None of these is approved yet.

1. **May Yoke nudge a quiet agent and ticket the lead by itself?** Proposed: yes, off until the Owner turns it on in Settings → Idle agents, and paused by Stop. AGENTS.md lists the few cases where Yoke may contact agents itself, so this adds one. Or: only show it, and leave every step to people.
2. **May Yoke put a task back on the Board by itself when its agent is gone?** Proposed: no, the lead or a person does. Or: yes, after an hour, when the agent has no uncommitted work.
3. **When is the person told?** Proposed: only for P0 and P1 work the lead didn't settle, or when the lead itself is quiet. Or: every finding after a day.
4. **May Yoke restart a quiet agent by itself?** Proposed: no, only the Refresh button. Or: yes, once, after the nudge gets no answer.
