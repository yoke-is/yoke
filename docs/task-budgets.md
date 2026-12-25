# Task budgets

Each task an agent claims has a budget: **3 tries and $25** of model use. When either runs out, the agent stops, says why it gave up and hands the task back, instead of trying the same thing again.

- **A try** is one approach. The agent counts one before it starts, and another when it changes approach after one failed. Each is noted in the task's audit log.
- **The dollars** are the agent's own model use at API list prices, its Claude Code subagents included, read from its transcript on the Mac it runs on. They measure the work: a subscription doesn't bill them. A model with no known price is left out of the amount, and the agent is told. For an agent whose use can't be read, only the tries count. A Codex agent's subagents aren't counted.

The tries stay with the task, so another agent or Mac that takes it over goes on from there. The dollars never go to the tracker: they are in `~/.yoke/budgets/` on the Mac the agent runs on. When some of a task's use can't be measured, such as on another Mac or before the transcript could be read, the agent is told "at least" that much or "an unknown amount".

Only the agent that has claimed the task can use its budget. An old ticket for a task that is in Blocked, or that someone else has, changes nothing.

## When an agent gives up

It posts an `Unblock:` on the task that starts "Gave up after 3 tries", and says when it ran out of its spending budget, with no amount. Then come what it tried, where it stopped and what would get it moving. The task moves to Blocked with nobody assigned, so no agent claims it, and the agent's report to the lead says the same. Change the plan or split the task, then take its `blocked` label off: that starts a fresh budget.

## Changing a task's budget

```bash
bd update ID --set-metadata budget_tries=5
```

The money limit is a file on the Mac the agent runs on:

```bash
mkdir -p ~/.yoke/budgets && echo 60 > ~/.yoke/budgets/ID.usd
```

The defaults come from 40 recent agent sessions, where half cost under about $5.50 and the dearest $23.

## Limits

The agent runs the budget itself, as its ticket says, so a budget holds only for an agent that follows its ticket: Yoke doesn't end one that ignores it. The money is read when the agent runs the script, so one long try can go past it before the next check, and each Mac counts only what was spent there. An agent that lets a task go without giving up and claims it again goes on with the same budget. The prices are written in the script (`src-tauri/src/task_budget.sh`) and need a change there when a model or its price does.
