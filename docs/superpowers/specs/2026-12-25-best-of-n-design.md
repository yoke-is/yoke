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
| A limit on what each attempt spends | **Proposed** in #3205: 3 tries and $25 for each task |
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

**How many:** two, and never more than four. Each attempt can spend a whole task budget, so two are up to $50 at list prices and four up to $100. Each also needs room on a Mac: one Rust test build of this repo took 4.1 GiB on the day this was written, on a Mac with 8 GiB of memory and 26 GiB of free disk, where builds stop below 20 GiB. There, two Rust attempts take turns to build and don't run side by side.

**Who starts it:** the Owner, with "Try 2 ways" on the task, since it spends on their logins. The Concierge may suggest it, with the ways written out, as a question with a one-key answer.

## 3. The shape: attempts are child tasks

A task that is tried two ways gets three child tasks: one for each attempt, and **Compare**, which is blocked by the attempts. Claims, leases, budgets, holds and Stop then work on each attempt as on any task. Tried on `bd` 1.2.2 in an empty tracker, with main's own work order:

| What was tried | Result |
|---|---|
| Is the task offered while its attempts are open? | No. The attempts are |
| Is Compare offered before the attempts are closed? | No, and then it is |
| Can one agent claim two attempts at the same task? | **Yes.** Nothing refuses it |
| All the children are closed, and the task is open with nobody on it | **It is offered again**, as if nobody had worked on it |
| The task is assigned first | It isn't offered |
| `bd create --parent` | Copies the task's labels to the attempt |

The third and fourth rows need the rules below. One more thing to know: the work order takes an epic's place only from a task's direct parent, so an attempt at a task in an epic is offered after the epics' own tasks of the same priority.

Each attempt has the label `yoke:attempt` and says what it is in its metadata, which `bd` keeps and the project server accepts (`TASK_FIELDS` in `projectLog.ts`):

```json
{"attempt": {"v": 1, "of": "yoke-ab12", "n": 1, "base": "5f0c1b…", "way": "Keep an index beside the log", "held_by": ["finch"]}}
```

### Rules for an attempt

1. **Start at `base`**, the same commit for all, on a branch of its own: `attempt/ab12-1`.
2. **One agent, one attempt.** The claim command adds the agent to `held_by`, which stays when the agent lets go, and passes over an attempt when the agent is in another's `held_by` for the same task. Different vendors where there are two.
3. **Follow the way named.** If it turns out not to work, say so and stop. That is a useful result, and going over to another attempt's way isn't.
4. **Don't read the other attempts.** Worktrees of one repo share their branches, so git can't prevent it: this is an instruction and not a lock.
5. **Open no pull request and merge nothing.** Commit, push the branch, and end with one comment, then close the attempt:

```text
Attempt: ready
Head: 91ab3c…
Checks: npm run test:affected, exit 0, 812 passed
Not done: exports over 2 GB
```

The first line is `Attempt: ready` or `Attempt: gave up`.

## 4. Choosing

Whoever claims Compare has written none of the attempts. It does this in order, and stops at the first step that settles it:

1. **Run the same checks on every attempt**: the task's Done-when, and the tests its change affects. What an attempt said about itself doesn't count. One that fails is out.
2. **None is left:** nothing lands. The task goes to Blocked with what each way showed, and no new round starts by itself.
3. **One is left:** it is chosen.
4. **Several are left:** compare them against criteria written down before reading any of them: Done-when first, then what each would break, then how much code it adds. The attempts are read as A and B, without their agents' names. The commits still name their authors, so this lowers favouritism and doesn't rule it out.
5. **Too close, or a matter of taste:** ask the person (section 5). Anything people will see is always asked, with a screenshot of each.

It also lists what the others did better: a test, a missed case. The chosen attempt's agent adds those in a commit of its own, or says why not.

**Then it lands as any task does.** In this order, so the task is never offered as new work: the choice is saved, the task is assigned to the chosen attempt's agent, and Compare is closed. That agent brings its branch up to date with main and opens the pull request. Choosing isn't a review: a different agent reviews it, and the merge asks as the Owner's Autonomy setting says.

The choice is kept in Compare's metadata:

```json
{"choice": {"v": 1, "of": "yoke-ab12", "by": {"agent": "wren"}, "chosen": 2, "why": "Both pass. B adds no file to keep in step.", "results": [{"n": 1, "head": "91ab3c…", "checks": "passed"}, {"n": 2, "head": "c27e40…", "checks": "passed"}], "take_from_others": ["A's test for an empty log"]}}
```

`checks` is `passed`, `failed` or `gave_up`. `chosen` is `null` when nothing passed. `by` is `{"host": true, "name": "Dana"}` when the person chose.

## 5. What the person sees

On the Board the task stays **one card**. Its attempts and Compare are lines inside it and count nowhere else: not in the column counts, not in "ready to take". An attempt never says Done, since nothing landed.

| Line | Shown as |
|---|---|
| The task | "Trying 2 ways", then "Comparing", then as any task in progress |
| An attempt | "Working", "Ready to compare", "Gave up", then "Chosen" or "Not used" |

When the person must choose, one card in Needs you:

> **Two ways to make export faster. Both work.**
> **A.** Keeps an index beside the log. Faster on big projects, and one more file to keep in step.
> **B.** Reads the log in parts. Slower on big projects, and nothing new to keep.
> Recommended: **B**, because no project is that big yet.
> 1. Use B  2. Use A  3. Neither, and say why

| Action | Undo |
|---|---|
| Try 2 ways | **Stop trying**: the agents are told to stop, the attempts are closed as Not used, and the task goes back to Backlog. Branches stay |
| A choice, by an agent or a person | **Use A instead**, until the pull request merges. After that it is a new task |

Each start, choice and undo is a line in the task's audit log.

| If | Then |
|---|---|
| One attempt is ready and another is slow | The card says so. The person can press **Compare now**, which closes the slow one as Not used. Otherwise it waits: the slow one ends when its budget does |
| An attempt's agent goes away | The lead puts the attempt back to open, as for any task, and an agent that has held no other one takes it |
| No agent is left that has written none | Compare waits, and the card says "Waiting for an agent that didn't write one of these" |
| The task or its epic is held for one reading, or everything is stopped | The attempts wait, as any task under it does. The pause proposed in #3224 would work the same way |

## 6. What is left behind, and what leaves the Mac

- **Branches** of attempts that weren't used stay, as those of closed pull requests do. Yoke deletes none.
- **Build output is a gap.** `scripts/worktree-cleanup.py` clears a worktree only when its task is closed and a merged pull request matches it exactly. An unused attempt never has one, so its build output, 4.1 GiB in the case above, would stay for good. Slice 3 closes this.
- **What leaves the Mac:** the branches go to the project's own git remote, where its pull requests go, so work that wasn't used becomes readable there too, by everyone if the repo is public. Attempts and choices go where the project's tasks go. No new service and no new kind of data. Yoke calls no model: the comparing is an agent's work.

## 7. Slices

Each lands alone, in this order, and 2 to 4 only if slice 1 says so.

1. **Six tasks by hand. No code.** The lead picks six tasks that pass the test in section 2, files the children as in section 3, and gives each to a different agent by name. Before any starts, it notes that attempt 1 is the one that would have run alone. Done when a table here gives, for each task: whether attempt 1 passed, which was chosen, whether the comparer called it close, what was taken from the others, and what each attempt spent as far as it can be read.
   - **Stop here** unless in at least two of the six, attempt 1 failed or was clearly worse than the one chosen. "Close, either would do" counts as no difference. Which one was chosen isn't the measure by itself: with two attempts, chance alone picks the other one half the time.
   - Six tasks can't give a rate. They can show that the gain is too small to notice.
2. **The rules in the claim command and on the Board.** The claim command passes over a second attempt at the same task for the same agent, and Compare for an agent in any attempt's `held_by`. The Board draws one card and leaves the children out of its counts. Done when an agent that let go of attempt 1 isn't offered attempt 2 or Compare, one that held neither is, and the counts are the same before and after a task is split.
3. **Build output of unused attempts.** The cleanup also accepts a worktree whose attempt is closed, whose choice is saved, and whose head is on the remote. Its other guards stay. Done when an attempt with one unpushed commit is kept, and so is one whose Compare is still open.
4. **"Try 2 ways", the choice card and the undo**, for the Owner. Done when a quit after each step of a choice goes on without offering the task as new work; Use A instead is refused once the pull request has merged; and the card's words come from the saved choice.

Not planned: attempts that start by themselves, a second round, merging parts of two attempts by machine, and invited people starting attempts.

## 8. Proposed defaults, awaiting DROdio

None of these is approved yet.

1. **Try it by hand first?** Proposed: yes, slice 1 and its stopping rule, since vendors ship the parallel run and most accidental doubles here ended in the same change. Or: build slices 2 to 4 now.
2. **Who chooses when several pass?** Proposed: the comparing agent, except for anything people will see and anything too close, which are asked. Or: always the person, which is one more question for every such task.
3. **Who may start it?** Proposed: the Owner, with the Concierge suggesting. Or: the Concierge by itself up to a number a day, which spends two to four times as much with nobody asked.
