# Best of N: try a task two ways, and keep one

Status: proposed, for review before any code.

Some tasks have a clear goal and no clear way there. Today one agent picks a way, and if it was the wrong one, that shows in review or after. This design lets two to four agents each try a different way from the same starting point, has their work compared by the same checks, and lands one. The person answers at most one question.

**Recommendation:** run six tasks this way by hand first (slice 1, no code), and build the rest only if choosing made a difference.

## 1. What exists, and what is missing

**The vendors already ship the parallel run.** Cursor's `/best-of-n` runs one prompt on several models, each in its own worktree, and leaves the comparing and merging to the person ([docs](https://cursor.com/docs/configuration/worktrees)). Codex cloud is reported to take 1 to 4 attempts at a task ([a third-party write-up](https://codex.danielvaughan.com/2026/04/01/codex-cloud-exec-best-of-n-attempts/)); the Codex manual read on 2026-12-25 doesn't mention it, and `codex` 0.179.0 has no `cloud` command. AGENTS.md says to flag such a feature instead of building it, so Yoke builds no runner of its own. What it can add is what a vendor's own app doesn't do: attempts by agents of different vendors on the logins the person has, compared by the project's own checks, with one choice that the team can see and undo.

| Need | Today |
|---|---|
| Several agents, each in its own worktree | **Built.** Each agent makes one for its task |
| One agent per attempt | **Built.** A claim on a child task |
| The task itself isn't taken meanwhile | **Built.** The work order leaves out a task with an open child |
| A limit on what each attempt spends | **Proposed** in #3205: 3 tries and $25 for each task. Until it lands, nothing enforces a limit |
| Attempts that are really different, and don't copy each other | **Missing** |
| A fair comparison, and one choice | **Missing** |
| Clearing up after the attempts that weren't used | **Missing** (section 6) |

### When a second attempt helps

This repo has run "best of 2" by accident. Of its 143 pull requests closed without merging, up to 2026-12-25, the closing notes of 32 say another agent had already built the same thing. Read by hand, most say it was the same change. Seven name something the closed one had and the other lacked: a test, a missed case, a keyboard shortcut.

So for a **clear** task, a second attempt mostly buys the same change twice. And choosing is the hard part. In one study of 16 attempts at each problem, some attempt was right 51% of the time. Picking at random gave 23%, letting the attempts vote 33%, and a judge with a written list of criteria 41% ([Agentic Rubrics](https://arxiv.org/html/2601.04171v1), Qwen3-32B). A judge helps, and still misses a good attempt that was there.

Two rules follow: **no attempts without two different ways to name**, and **checks decide before opinions do.**

## 2. When to use it

| The task | Then |
|---|---|
| The goal is unclear | Ask. Attempts at different goals can't be compared, and a question costs less |
| The goal is clear, and so is the way | One agent, as today |
| The goal is clear, and there are two or more ways, each of which fits in a line | **Attempts** |
| It can't be undone: a migration, a release, anything sent | Never. An attempt must be only a branch |

The test for the third row: write the task's Done-when so that one list checks every attempt, and write each way in one line. If either can't be written, don't split the task.

**How many:** two, and never more than four. At #3205's proposed $25 for each task, two would cost up to $50 at list prices and four up to $100. Those are estimates, not limits, until #3205 lands.

**Room comes first.** Two attempts and a comparison need three agents. Nothing starts until all of this is true, and a task without room is run by one agent, as today:

- **Agents:** one free agent for each attempt and one for Compare. No agent is added past the Mac's budget in [automatic staffing](../../automatic-staffing.md), which is one on a Mac with 8 GiB of memory and three from 20 GiB.
- **Disk:** the 20 GiB floor below which `scripts/cargo-slot.sh` refuses to build, plus the build output of every attempt. One Rust test build of this repo left 4.1 GiB on disk, so two attempts need about 29 GiB free; 26 isn't enough. That is disk, not memory: peak memory wasn't measured.
- **Builds:** `cargo-slot.sh` lets two run at once. On a Mac whose budget is under three agents, the second attempt starts only when the first has ended, so their heavy builds never overlap.

**Who starts it:** the Owner, with "Try 2 ways" on the task, since it spends on their logins. The Concierge may suggest it, with the ways written out, as a question with a one-key answer.

## 3. The shape: attempts are child tasks

A task that is tried two ways gets three child tasks: one for each attempt, and **Compare**, which is blocked by the attempts. Claims, leases, holds and Stop, and budgets once #3205 lands, then work on each attempt as on any task. Tried on `bd` 1.2.2 in an empty tracker, with main's own work order:

| What was tried | Result |
|---|---|
| Is the task offered while its attempts are open? | No. The attempts are |
| Is Compare offered before the attempts are closed? | No, and then it is |
| Can one agent claim two attempts at the same task? | **Yes.** Nothing refuses it |
| All the children are closed, and the task is open with nobody on it | **It is offered again**, as if nobody had worked on it |
| The task is assigned first | It isn't offered |
| Compare is closed while the attempts are open | Refused as blocked, unless forced. Forced, it is never offered |
| The attempts are closed first, to stop trying | **Compare is offered**, with nothing to compare |
| `bd create --parent` | Copies the task's labels to the attempt |

The rows in bold need the rules below. One more thing to know: the work order takes an epic's place only from a task's direct parent, so an attempt at a task in an epic is offered after the epics' own tasks of the same priority.

Each attempt has the label `yoke:attempt` and says what it is in its metadata, which `bd` keeps and the project server accepts (`TASK_FIELDS` in `projectLog.ts`):

```json
{"attempt": {"v": 1, "of": "yoke-ab12", "n": 1, "base": "5f0c1b…", "way": "Keep an index beside the log", "held_by": ["finch"], "state": "open"}}
```

`state` is `open`, `ready`, `gave_up` or `stopped`. `stopped` is an attempt closed before it ended, by **Stop trying** or **Compare now**, and shows as "Not used".

Compare has its own from the start, before there is a choice:

```json
{"choice": {"v": 1, "of": "yoke-ab12", "state": "waiting", "chosen": null, "results": []}}
```

Its `state` is `waiting` (for the attempts), `comparing`, `asking` (a person), `decided` or `stopped`. Only `decided` carries a result (section 4).

### Rules for an attempt

1. **Start at `base`**, the same commit for all, on a branch of its own: `attempt/ab12-1`.
2. **One agent, one attempt.** The claim command adds the agent to `held_by`, which stays when the agent lets go, and passes over an attempt when the agent is in another's `held_by` for the same task. Different vendors where there are two.
3. **Follow the way named.** If it turns out not to work, say so and stop. That is a useful result, and going over to another attempt's way isn't.
4. **Don't read the other attempts.** Worktrees of one repo share their branches, so git can't prevent it: this is an instruction and not a lock.
5. **Open no pull request and merge nothing.** Commit, keep the branch on this Mac unless publishing was approved (section 6), end with one comment, set `state`, then close the attempt:

```text
Attempt: ready
Head: 91ab3c…
Checks: npm run test:affected, exit 0, 812 passed
Not done: exports over 2 GB
```

The first line is `Attempt: ready` or `Attempt: gave up`.

### Who answers for it

Every attempt, and Compare, has the parent task's Accountable person, found as the Board finds it today (`accountable.rs`): always a person, never an agent, and with no pick of its own. Each audit entry for an attempt or a comparison must name that person as well as the agent: start, claim, end, publish, choice and undo. Today's entries name only the project's host (`accountable` in `audit.rs`), so these need the task's own.

## 4. Choosing

Whoever claims Compare has written none of the attempts. It does this in order, and stops at the first step that settles it:

1. **Run the same checks on every attempt**: the task's Done-when, and the tests its change affects. What an attempt said about itself doesn't count. One that fails is out.
2. **None is left:** nothing lands. The task goes to Blocked with what each way showed, and no new round starts by itself.
3. **One is left:** it is chosen.
4. **Several are left:** compare them against criteria written down before reading any of them: Done-when first, then what each would break, then how much code it adds. The attempts are read as A and B, without their agents' names. The commits still name their authors, so this lowers favouritism and doesn't rule it out.
5. **Too close, or a matter of taste:** ask the task's Accountable person (section 5). Anything people will see is always asked, with a screenshot of each.

It also lists what the others did better: a test, a missed case. The chosen attempt's agent adds those in a commit of its own, or says why not.

**Then it lands as any task does.** In this order, so the task is never offered as new work: the choice is saved, the task is assigned to the chosen attempt's agent, and Compare is closed. That agent brings its branch up to date with main and opens the pull request. Choosing isn't a review: a different agent reviews it, and the merge asks as the Owner's Autonomy setting says.

The choice is kept in Compare's metadata:

```json
{"choice": {"v": 1, "of": "yoke-ab12", "state": "decided", "by": {"agent": "wren"}, "chosen": 2, "why": "Both pass. B adds no file to keep in step.", "results": [{"n": 1, "head": "91ab3c…", "checks": "passed"}, {"n": 2, "head": "c27e40…", "checks": "passed"}], "take_from_others": ["A's test for an empty log"]}}
```

`checks` is `passed`, `failed`, `gave_up` or `stopped`. In a `decided` choice, `chosen` is `null` when nothing passed. `by` is `{"host": true, "name": "Dana"}` when the host chose, and `{"member": "<room id>", "name": "Dana"}` when another Accountable person did.

## 5. What the person sees

On the Board the task stays **one card**. Its attempts and Compare are lines inside it and count nowhere else: not in the column counts, not in "ready to take". An attempt never says Done, since nothing landed.

| Line | Shown as |
|---|---|
| The task | "Trying 2 ways", then "Comparing", then as any task in progress |
| An attempt | "Working", "Ready to compare", "Gave up", then "Chosen" or "Not used" |

When a person must choose, it is the task's Accountable person, on one card in Needs you. Known limit: the card is on the host's Mac at first, so when someone else is Accountable the lead asks them in the project's chat and records their answer.

> **Two ways to make export faster. Both work.**
> **A.** Keeps an index beside the log. Faster on big projects, and one more file to keep in step.
> **B.** Reads the log in parts. Slower on big projects, and nothing new to keep.
> Recommended: **B**, because no project is that big yet.
> 1. Use B  2. Use A  3. Neither, and say why

| Action | Undo |
|---|---|
| Try 2 ways | **Stop trying**, until a choice is saved: the agents are told to stop, Compare is closed first as `stopped`, so it is never offered, then the attempts as `stopped`, and the task goes back to Backlog. Branches stay |
| A choice, by an agent or a person | **Use A instead**, while no pull request exists. Once one does, it is withdrawn first: auto-merge off, out of the merge queue, then closed, each confirmed before A is used. If any step fails nothing switches, and once it has merged A is a new task |

Each start, choice and undo is a line in the task's audit log, naming the Accountable person (section 3).

| If | Then |
|---|---|
| One attempt is ready and another is slow | The card says so. The person can press **Compare now**, which closes the slow one as Not used. Otherwise it waits until the slow one ends, which nothing forces until #3205 lands |
| An attempt's agent goes away | The lead puts the attempt back to open, as for any task, and an agent on the same Mac that has held no other one takes it |
| No agent is left that has written none | Compare waits, and the card says "Waiting for an agent that didn't write one of these" |
| The task or its epic is held for one reading, or everything is stopped | The attempts wait, as any task under it does. The pause proposed in #3224 would work the same way |

## 6. What is left behind, and what leaves the Mac

- **Branches** of attempts that weren't used stay, as those of closed pull requests do. Yoke deletes none.
- **Build output is a gap.** `scripts/worktree-cleanup.py` clears a worktree only when its task is closed and a merged pull request matches it exactly. An unused attempt never has one, so its build output, 4.1 GiB in the case above, would stay for good. Slice 3 closes this.
- **What leaves the Mac: attempts stay on it.** All attempts at a task run on one Mac, and Compare runs there too, so it reads their branches without a push. Only the chosen one is pushed, when its pull request opens, as any task's is. If the comparison can't be made on one Mac, such as attempts on two, or a check that only the project's CI can run, nothing is pushed until the Owner approves publishing for that task. The question names the repo and says whether anyone can read it, since work that isn't used would be readable too, and a pushed branch can't be fully taken back. Attempts and choices go where the project's tasks go. No new service. Yoke calls no model: the comparing is an agent's work.

## 7. Slices

Each lands alone, in the order 1 → 2 → 3 → 4, each needing the one before, and 2 to 4 only if slice 1 says so. Nothing here is filed as a task or a tracker dependency yet: the hold on new builds stays until DROdio approves.

1. **Six tasks by hand. No code.** The lead picks six tasks that pass the test in section 2, files the children as in section 3, and gives each to a different agent by name. The trial adds no agents. A task without the room in section 2 is skipped, with the reason noted, and another is picked. Between tasks, once a choice is saved, the lead clears the unused attempt's build output (`src-tauri/target` in its worktree, never its commits). Before any attempt starts, it notes that attempt 1 is the one that would have run alone. Done when a table here gives, for each task: whether attempt 1 passed, which was chosen, whether the comparer called it close, what was taken from the others, what each attempt spent as far as it can be read, and who was Accountable.
   - **Stop here** unless six ran and in at least two of them, attempt 1 failed or was clearly worse than the one chosen. "Close, either would do" counts as no difference. Which one was chosen isn't the measure by itself: with two attempts, chance alone picks the other one half the time.
   - Six tasks can't give a rate. They can show that the gain is too small to notice.
2. **The rules in the claim command and on the Board.** The claim command passes over a second attempt at the same task for the same agent, and Compare for an agent in any attempt's `held_by`. The Board draws one card and leaves the children out of its counts. Done when an agent that let go of attempt 1 isn't offered attempt 2 or Compare, one that held neither is, the counts are the same before and after a task is split, and every audit entry for an attempt or a comparison names the parent's Accountable person, including one who isn't the host.
3. **Build output of unused attempts.** The cleanup also accepts a worktree whose attempt is closed and not the chosen one, whose Compare is `decided` or `stopped`, and whose branch holds everything in it. Its other guards stay, and it removes only build output, so commits that were never pushed stay. Done when, after a choice, the unused attempt's build output is removed and the winner's is kept; and an attempt with uncommitted work is kept whole, as is one whose Compare is still open.
4. **"Try 2 ways", the choice card and the undo**, for the Owner. Done when a quit after each step of a choice goes on without offering the task as new work; Stop trying closes Compare and every attempt, and at no step is Compare offered; Use A instead switches at once with no pull request, switches with a queued or armed one only after it is disarmed, out of the queue and closed, and is refused if that fails or it has merged; no attempt is pushed without the Owner's approval; and the card's words come from the saved choice.

Not planned: attempts that start by themselves, a second round, merging parts of two attempts by machine, and invited people starting attempts.

## 8. Proposed defaults, awaiting DROdio

None of these is approved yet. A Codex agent reviewed this design, and its view is given with each.

1. **Try it by hand first?** Proposed: yes, slice 1 and its stopping rule. The reviewer agrees, for tasks that have the room (section 2) and stay within choice 4, since vendors ship the parallel run and most accidental doubles here ended in the same change. Or: build slices 2 to 4 now.
2. **Who chooses when several pass?** Proposed, and the reviewer agrees: a comparing agent that wrote none of them, except that the task's Accountable person decides close calls and anything people will see. Or: always the person, which is one more question for every such task.
3. **Who may start it?** Proposed, and the reviewer agrees: only the Owner, with the Concierge suggesting. Or: the Concierge by itself up to a number a day, which spends two to four times as much with nobody asked.
4. **May attempts be published?** Proposed, as the reviewer asked: they stay on the Mac, and pushing any but the chosen one needs the Owner's approval for that task (section 6). Or: push every attempt, which lets several Macs take part but makes work that isn't used readable, by anyone if the repo is public.
