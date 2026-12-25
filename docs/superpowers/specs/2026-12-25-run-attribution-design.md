# Whose run was it: credit and cost for each agent run

Status: proposed, for review before any code.

When several people steer the same agents, Yoke should answer two questions about any piece of work: whose call was it, and who used what. This design answers the second. The first is mostly built.

## 1. What exists, and what is missing

| Question | Today |
|---|---|
| Whose call is this task? | **Built.** Every task and epic has one Accountable person, never an agent (`src-tauri/src/accountable.rs`) |
| Whose agent did it, on whose login? | **Built.** `owners.json`, and `agent_owner` in the audit log |
| Who asked for this message's work? | **Built for one step.** The message's author. Lost once an agent hands the work to another |
| Who steered it midway? | **Recorded, not used.** `Steered` events carry their author |
| What did it use? | **Counted elsewhere.** Tokens per account and day for the Builder Index (`builder_index_usage.rs`). A dollar budget per task is proposed in #3205 |
| So who used what? | **Missing.** Nothing joins a person to a run and its use |

This adds that join. It adds no second Accountable, owner or audit model, and changes none of them.

## 2. Words

- **Run:** what one agent does for one ticket, from its delivery until the agent's next ticket or the end of its session.
- **Asked by:** the person whose message led to the run, through however many agents.
- **Steered by:** a person who typed into the agent during the run.
- **Use:** model tokens, shown as dollars at API list prices.

An agent is a delegate: it is named as who did the work, and never as who asked.

**Use is not a bill.** A run is always paid for by the login the agent runs on. That stays so: sharing or reselling a personal subscription is what the approval gate exists to prevent. Yoke never says that a person owes, was charged or should pay back anything.

## 3. The rules

**Who asked**, first match wins:

1. The ticket is one Yoke sent for a person's message (`ticket` on `Sent`, or on `AskedAgain`): that message's author. One ticket can carry several people's messages: a message sent while an earlier one is queued joins its ticket (`join_waiting` in `bridge.rs`), and one with a ticket of its own can be answered early, from the waiting folder. So the run was asked by everyone whose message has this ticket, or got its reply during the run. If that is more than one person, all of them are credited, and the use, which can't be split between them, goes under **Not known**.
2. Another agent sent it: whoever that agent's own run was for when it sent the ticket, followed back up to 10 steps. A run for several people, or From the Board, passes that on.
3. It is a report coming back to the lead: whoever the reported run was for.
4. The agent claimed the task itself from the work order: no one asked just then. The use goes under **From the Board**, and to no person. The task's Accountable person is shown beside it as context only.
5. Anything else, such as a schedule, a ticket typed in a terminal or a chain that breaks: **Not known**.

Each token goes in exactly one place: one person, From the Board or Not known. So the parts always add up to the whole. Not known is never turned into the host, and is shown with its amount.

**Who a steer counts for.** A steer that was entered moves the use after it to the person who steered, until the agent's next ticket. A line typed but not entered moves nothing, nor does an interrupt. Everyone who asked or steered is listed in credit, whatever they used.

> Priya asks finch for a report. Dana steers it halfway. The task shows "Asked by Priya, steered by Dana". What finch used before Dana's line counts for Priya, and after it for Dana.

The alternative is to leave all of it with whoever asked. That is simpler, but then a person can redirect an agent for hours on someone else's count. The cost of this rule is that a one-word steer moves what follows; credit still names both people.

**People are matched by room member id**, or as the host when the saved line itself says `host`. Anything else is Not known: never a match by name, as `person_key` falls back to, and never the host because a line has no author, as `Role` defaults to. Two people with one name stay two. A person who leaves keeps the runs that were theirs.

## 4. Where the numbers come from

Claude Code and Codex both write every model call to a transcript on the Mac the agent runs on, and Kitchen puts `Kitchen ticket ID` at the start of each ticket it delivers. So a run's calls are those between one such line and the next.

Counted on one agents' Mac on 2026-12-25, with no content read out:

| | |
|---|---|
| Ticket lines in 80 recent Claude Code transcripts | 1,157, each the very start of its message, each with its own ticket |
| Usage records in the latest 40 of those | 15,186, of which 15,151 come after a ticket line |
| Codex messages that start with a ticket line | 10, all known to that swarm |
| Codex messages that only quote one in other text | 175 |
| Tickets in that swarm | 2,654: 1,646 from the lead, 257 an agent claimed itself, 426 from agents to the lead, 290 with no sender named, 35 from outside |

What follows from it:

- **Only a ticket line at the very start of a message counts**, and only for a ticket the swarm knows, sent to that agent. Quoted ones are common, and text an agent wrote must not start a run.
- **The sender comes from the swarm's own ticket record**, not the transcript. Codex's ticket line names none.
- **A steer has no mark in the transcript.** It is placed by time, from Yoke's `Steered` event.
- **Rule 2 matters most.** Most tickets come from the lead, so without following the chain most use would be Not known.

**Not tested:** that the ticket id Yoke saves with a person's message finds that ticket in the swarm. That Mac doesn't run the app. Slice 1 measures it before anything is built on it.

Other limits:

- A Claude Code subagent's calls are in files of their own and are placed in the run by time. A Codex agent's subagents aren't counted.
- A model with no known price adds its tokens but no dollars, and the amount says "at least".
- An agent that runs on an invited Owner's own Mac isn't counted. Its use is that person's.
- Agents can write to these files. So this is a record for people to read, and **nothing may use it to allow or refuse anything**. Checking who asked before an action is separate work, and needs an authenticated source.

## 5. What is kept

One file per project on the host's Mac, `runs/<project>.jsonl`, one line per finished run. Never a prompt, a reply or a path. This run was asked by two people, then steered by one of them (spread over lines here; times are Unix milliseconds, as in the thread):

```json
{
  "v": 1, "ticket": "17c2e0aa", "agent": "finch", "agent_owner": "Dana", "cli": "claude",
  "start": 1798225200000, "end": 1798226100000, "tasks": ["yoke-ab12.1"],
  "asked_by": [{"member": "m1", "name": "Priya"}, {"host": true, "name": "Dana"}],
  "steered_by": [{"host": true, "name": "Dana"}],
  "stretches": [
    {"start": 1798225200000, "end": 1798225800000, "for": "not_known", "why": "several_people",
     "tokens": {"claude-opus-5-6": {"input": 900, "output": 4100, "cache_read": 210000, "cache_write": 12000}}},
    {"start": 1798225800000, "end": 1798226100000, "for": {"host": true}, "why": "steered", "steer": "01MB2Q",
     "tokens": {"claude-opus-5-6": {"input": 300, "output": 1700, "cache_read": 95000, "cache_write": 3000}}}
  ]
}
```

- `for` is a person (`member` or `host`), `"board"` or `"not_known"`. `why` is `message`, `agent`, `report`, `steered`, `board`, `several_people` or `no_match`, or `null` when nobody has worked it out yet, which shows as Not known. Names are only for showing.
- Tokens are kept, not dollars. Dollars are worked out when shown, from one price table shared with task budgets.
- A message Claude Code writes twice as it streams counts once, as `read_file` does it today. A torn last line is left for the next read.
- For an agent on another Mac, the count runs there over the existing SSH connection, and only ids and numbers come back.
- Nothing is read while everything is stopped, or while reading agent sessions is off in Settings. Turning that off deletes these files, as it does what Yoke keeps of sessions today.
- Removing the project deletes its file.

Nothing leaves the Mac.

## 6. What the person sees

**On a task or epic**, one line under Accountable: "Asked by Priya · steered by Dana · about $4.20". Pressing it lists the runs, each with its agent, who it was for and its amount. An epic adds up its tasks. A run that names several tasks shows on each, marked "shared by 3 tasks", and an epic counts it once.

**In Project details**, *Use by person*: each person's amount for this week and this month, then From the Board and Not known. It adds up to the project's total. From the Board opens to its tasks, each naming its Accountable person, whose own amount doesn't include it.

- Amounts say "about", or "at least" when something couldn't be counted. The heading says "at API list prices. A subscription doesn't bill these."
- No limits, no ranking and no alerts. A limit on other people's requests already exists (`request_cap.rs`), and task budgets are in #3205.
- Only the host sees amounts. Invited people see who asked and steered only as far as the thread already shows them.

## 7. Slices

Each lands alone, in this order. 2 needs 1's result, 3 needs 2, and 4, 5 and 6 each need 3 but not one another.

1. **Measure the join.** A read-only dev tool runs on the host's Mac over one real project and prints counts for each rule in §3, and how many runs, with how much of the use, carry several people's messages. Done when its result is added here. **If more than a fifth of the use is Not known, stop** and come back to this design.
2. **Runs.** Split transcripts into runs, and write `runs/<project>.jsonl` as in §5, with every `for` as `not_known` and every `why` as `null`. Done when tests on made-up transcripts cover a quoted ticket line, a torn line, a message streamed twice, a steer entered and not entered, and both CLIs.
3. **Who asked.** Rules 1 to 5. Done when a test follows person → lead → agent → agent back to the person, a broken chain says Not known, and so do a ticket with two people's messages (crediting both) and an author with only a name. Lines slice 2 wrote are worked out once, by the same rules, from the thread and the swarm's tickets, and the file is replaced whole. What those records no longer show becomes `no_match`; tokens never change.
4. **The task line.** Done when a task that two people directed shows both, and its runs add up to its amount.
5. **Use by person.** Done when the people, From the Board and Not known add up to the project's total, with a self-claimed run counted once, under From the Board.
6. **Agents on other Macs.** Done when the same made-up transcripts, counted over SSH and on the host's Mac, give the same records and the totals written out in the test; a second read adds nothing; and a Mac that can't be reached makes the total say "at least" until it is read.
   Known limit: a steer's time comes from the host's clock and a call's from the other Mac's, so when the two differ, use within that difference of a steer can count on the wrong side of it.

Slices 4 and 5 show dollars, so they need the price table from #3205, or one of their own if it doesn't land.

## 8. Proposed defaults, awaiting DROdio

None of these is approved yet.

1. **After a steer, whose use is it?** Proposed: later use goes to the person who steered, and earlier use stays where it was (§3). Or: whoever asked, throughout.
2. **May invited people see their own amount?** Proposed: no, amounts stay with the host until DROdio approves otherwise. Showing them would send a new kind of data to the room.
3. **Where does work an agent claimed itself go?** Proposed: under From the Board, with the Accountable person as context and nothing added to their amount.
