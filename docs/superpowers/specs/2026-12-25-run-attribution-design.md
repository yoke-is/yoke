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

1. The ticket is one Yoke sent for a person's message (`ticket` on `Sent`, or on `AskedAgain`): that message's author.
2. Another agent sent it: whoever that agent's own run was for when it sent the ticket, followed back up to 10 steps.
3. It is a report coming back to the lead: whoever the reported run was for.
4. The agent claimed the task itself from the work order: no one asked just then. The run shows as **From the Board** and counts toward the task's Accountable person, labelled so.
5. Anything else, such as a schedule, a ticket typed in a terminal or a chain that breaks: **Not known**.

Not known is never turned into the host. It is shown with its amount, so the parts always add up to the whole.

**Who a steer counts for.** A steer that was entered moves the use after it to the person who steered, until the agent's next ticket. A line typed but not entered moves nothing, nor does an interrupt. Everyone who asked or steered is listed in credit, whatever they used.

> Priya asks finch for a report. Dana steers it halfway. The task shows "Asked by Priya, steered by Dana". What finch used before Dana's line counts for Priya, and after it for Dana.

The alternative is to leave all of it with whoever asked. That is simpler, but then a person can redirect an agent for hours on someone else's count. The cost of this rule is that a one-word steer moves what follows; credit still names both people.

**People are matched by room member id**, or as the host, the way `person_key` does it. Two people with one name stay two. A person who leaves keeps the runs that were theirs.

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

One file per project on the host's Mac, `runs/<project>.jsonl`, one line per finished run: the ticket, the agent and its owner, the tasks it names, and for each stretch who it was for, which rule said so, and tokens by model. Never a prompt, a reply or a path.

- Tokens are kept, not dollars. Dollars are worked out when shown, from one price table shared with task budgets.
- A message Claude Code writes twice as it streams counts once, as `read_file` does it today. A torn last line is left for the next read.
- For an agent on another Mac, the count runs there over the existing SSH connection, and only ids and numbers come back.
- Nothing is read while everything is stopped, or while reading agent sessions is off in Settings. Turning that off deletes these files, as it does what Yoke keeps of sessions today.
- Removing the project deletes its file.

Nothing leaves the Mac.

## 6. What the person sees

**On a task or epic**, one line under Accountable: "Asked by Priya · steered by Dana · about $4.20". Pressing it lists the runs, each with its agent, who it was for and its amount. An epic adds up its tasks. A run that names several tasks shows on each, marked "shared by 3 tasks", and an epic counts it once.

**In Project details**, *Use by person*: each person's amount for this week and this month, then From the Board and Not known. It adds up to the project's total.

- Amounts say "about", or "at least" when something couldn't be counted. The heading says "at API list prices. A subscription doesn't bill these."
- No limits, no ranking and no alerts. A limit on other people's requests already exists (`request_cap.rs`), and task budgets are in #3205.
- Only the host sees amounts. Invited people see who asked and steered only as far as the thread already shows them.

## 7. Slices

Each lands alone, in this order.

1. **Measure the join.** A read-only dev tool runs on the host's Mac over one real project and prints counts for each rule in §3. Done when its result is added here. **If more than a fifth of the use is Not known, stop** and come back to this design.
2. **Runs.** Split transcripts into runs, and write `runs/<project>.jsonl`. Done when tests on made-up transcripts cover a quoted ticket line, a torn line, a message streamed twice, a steer entered and not entered, and both CLIs.
3. **Who asked.** Rules 1 to 5. Done when a test follows person → lead → agent → agent back to the person, and a broken chain says Not known.
4. **The task line.** Done when a task that two people directed shows both, and its runs add up to its amount.
5. **Use by person.** Done when the people, From the Board and Not known add up to the project's total.
6. **Agents on other Macs.**

Slices 2 and 5 need the price table from #3205, or one of their own if it doesn't land.

## 8. To decide

1. **After a steer, whose use is it?** Recommended: the person who steered, from that point (§3). Or: whoever asked, throughout.
2. **May invited people see their own amount?** Recommended: not yet. It would send a new kind of data to the room, which needs a person's approval first.
3. **Should work an agent claimed itself count toward the Accountable person?** Recommended: yes, kept apart as From the Board, since they answer for it but didn't start that run.
