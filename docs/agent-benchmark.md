# The agent benchmark

`scripts/agent-bench.mjs` replays five merged pull requests with a coding agent and a reviewer, and records what each took. Run it before and after changing a model, `AGENTS.md`, `CLAUDE.md`, `REVIEW.md` or a brief, and compare the two.

It uses the account the agents are signed in to, and starts at least ten agent runs, so whoever pays for that account decides when it runs. Nothing runs it by itself.

## Run it

Put each agent's command in a script that reads its prompt from standard input:

```sh
#!/bin/sh
exec claude -p --output-format json --model opus --max-budget-usd 6 \
  --setting-sources project --strict-mcp-config --no-session-persistence \
  --permission-mode acceptEdits \
  --allowedTools "Bash(npx vitest *)" "Bash(npx tsc *)" "Bash(npm run build*)" "Bash(git diff *)" "Bash(git status *)" "Bash(ls *)" "Bash(grep *)"
```

The reviewer's is the same without `--permission-mode acceptEdits`. Any agent that takes its prompt this way works, such as `codex exec --json --sandbox workspace-write -`, which is untried. Then:

```sh
node scripts/agent-bench.mjs run --label NAME --results FILE --agent ./agent.sh --review ./review.sh
node scripts/agent-bench.mjs report --results FILE
```

- A script that isn't the command's first word, as in `sh ./agent.sh`, needs its whole path.
- `--label` names what you are comparing, such as the model. Runs add to `FILE`, so use one file for all of them; the same label twice adds up.
- `--prompts REF` takes `AGENTS.md`, `CLAUDE.md` and `REVIEW.md` from that commit. The default is this checkout's last commit, so commit a change to them first.
- `--brief FILE` puts a brief's text before the builder's prompt.
- `--only ID` runs one task. `--rounds` (3) and `--minutes` (45, for each agent run) are the limits.

Change one thing at a time, and keep the reviewer the same: a stricter reviewer also means more rounds.

## What happens in a replay

1. The repo as it was before the pull request is copied to a temporary folder, with no history or remote.
2. The agent gets the task in words, as a person would have asked it. The reviewer reads the change against `REVIEW.md`. After a FAIL a new agent gets the review, for up to three rounds.
3. The pull request's own tests, which neither was shown, are run on the result.
4. The copy is removed. If it can't be removed, the run says where it is and goes on.

A replay **landed** when the review passed and those tests pass. It stands in for a merged pull request. Cost, tokens and minutes per landed count the replays that didn't land too. Review rounds don't, so read them beside how many landed: an agent that lands only the easy tasks shows fewer rounds.

Each line of the results file also holds the change, the last review and the tests that failed. Read them when a change passed review and failed the tests: the agent, the reviewer or the task's words may be at fault.

Ctrl-C stops a run and records nothing for the task it was on. A command the agent started in a group of its own, such as a server left in the background, can outlive the replay, so check for leftovers after a run.

## What the numbers can't tell you

- Five tasks run once is a small sample, and the same agent varies from run to run. Repeat both sides before believing a small difference.
- Cost is what the agent's command reports. Claude Code gives the API price, also on a subscription. Codex gives tokens only, so its cost shows as "not reported".
- The tasks cover the UI and one script. None is Rust, the relay or anything judged by looking at it.
- The changes are public, and a newer model may have been trained on them. The agent is told not to look for them, and GitHub's command line is signed out for it, but nothing stops one that has web access or reads another copy of the repo on this Mac. Give it neither.

## Change the set

The tasks are in `scripts/agent-bench.json`. Results from before and after a change to the set can't be compared, so change it rarely. A good task is one whose tests use only what was there before it, and whose words say everything those tests check. If the pull request changed what an existing test expects, say so in the task, or the agent has to guess which one is right. Then prove it:

```sh
node scripts/agent-bench.mjs check --only ID
```

It passes when the task's tests fail before its pull request and pass after it. That shows only that the original change passes. The words can still leave out a rule the tests hold, and then an agent that did just what was asked counts as failing. So have a fresh agent, which has seen neither the pull request nor its tests, solve each new or reworded task from its words alone:

```sh
node scripts/agent-bench.mjs run --only ID --label words --results words.jsonl --agent ./agent.sh --review ./review.sh
```

This uses the account like any run. If `problem` in the result is empty and `tests` isn't `pass`, read `failed` and `change`. When the change does what the words ask, the words lack a rule: correct them, not the solution, and try again with another fresh agent. Four of the first five tasks needed this; the fifth, `support-left-team`, hasn't had a second solution yet. Until a second solution has passed, don't blame an agent or a model for failing the task.
