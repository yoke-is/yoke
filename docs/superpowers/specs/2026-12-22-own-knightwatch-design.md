# Yoke's own KnightWatch reviewer

## Goal
The host asked for Yoke to run its own KnightWatch on yoke-is/yoke instead of the pooled one
(msg-01MAG7Z5SHC9DH0CVBWVE6MKC3, msg-01MAG7ZRT2FJH4AGJQABESQZ22). It starts on one of our own
Macs, with no hosted service, no new spend and no GitHub App. It is done when that Mac has reviewed
one pull request and the verdict is on the pull request, naming the commit it was at.

## What exists (read at KnightWatch v0.1.0-8 and yoke e358789d2)
- KnightWatch (`plow-pbc/knightwatch-reviewer`, Apache 2.0) comes in two forms. The **fleet** is a
  Linux host with Docker, a container per model account and timers that poll for pull requests: that
  is the pooled reviewer. The **CLI** is one binary that reviews one pull request on request, with
  the fleet's prompts.
- Yoke installs and runs the CLI already, pinned to v0.1.0-4, and never lets it post
  (`src-tauri/src/knightwatch_setup.rs`, `knightwatch_runner.rs`).
- #1007, a draft, would post through a GitHub App.

## Decision: the CLI, by hand first
| | CLI on one Mac | Fleet on a Linux host |
|---|---|---|
| New machine or service | None | A host, Docker, timers |
| Model accounts | The Mac's own sign-ins | One per container |
| Starts a review | A person or an agent asks | Polls every pull request |
| Posts as | The Mac's `gh` sign-in | An account of its own |

The fleet's one gain is volume, which we don't want yet. Reviewing every pull request here would
need many more model accounts. We don't fork: we run the published binary at a pinned
version, and a new version is a reviewed change of the pin.

Model vendors sell pull request review themselves, and will likely keep improving it. So we build no
reviewer: this runs one that exists, on subscriptions we have, with this repository's `REVIEW.md` as
its rules. Step 1's findings are the test. If a vendor's own review does as well, we stop there.

## Where it runs
On a Mac that has all of these:
- Kitchen as a numbered release, 29 or newer. The CLI refuses a local build (`kitchen 0.1.0
  (local)`), though Yoke's own setup check accepts one.
- `gh`, Claude Code and Codex signed in.
- Claude Code trusting `~/.knightwatch`. A person answers that prompt once; an agent never does.
- Room for one more short-lived swarm: a review opens its own, with a Claude Code lead and about 18
  Codex steps, and closes it when done. KnightWatch gives 4 to 7 minutes as usual, and stops at an hour.

The binary goes in `~/.knightwatch/bin/v0.1.0-8/`, checked against the release's `SHA256SUMS`, and
never in Yoke's own tools folder. A project's review mode is Automatic unless someone changed it, so
once Yoke finds its own copy installed and setup complete, it queues **every** open pull request.

## Which model account pays
The Mac's own sign-ins: Codex for every review step, Claude Code for the lead. Both must be
subscriptions, never billed per use. The review's swarm can give its agents another environment or
account folder than the shell that starts it. So before each run, from that same shell with every
`KITCHEN_` variable but `KITCHEN_HOME` unset, make an empty folder under `~/.knightwatch/` and do there
what the CLI does (`cli/src/kitchen.rs`, `playbook.md`): `kitchen open --detach`, whose lead is Claude
Code, then `kitchen hire probe --role reviewer --backend codex`. Have both report the following from
where they run (names and yes or no, never a value), then close that swarm by its id:
- The account folder in use (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, or the default) is the one we mean.
- `codex login status` says ChatGPT. Neither `OPENAI_API_KEY` nor `CODEX_API_KEY` is set, and Codex's
  config names no `model_provider`.
- `claude auth status --json` says `authMethod: claude.ai`, `apiProvider: firstParty` and a
  `subscriptionType`. None of `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK` or
  `CLAUDE_CODE_USE_VERTEX` is set, there or in Claude Code's settings, and those name no `apiKeyHelper`.
- Extra usage is off for both accounts, or the host has said yes to it.

The first run records each account's usage before and after, and which other agents were using the
account meanwhile, since their use is in the number too. Any wider use is decided from that. A review
that runs out of usage ends without a verdict and posts nothing.

## How the verdict ties to the commit
1. Read the pull request's head, SHA `H`, its base branch's name
   (`baseRefName`) and `isCrossRepository`, which must be false.
2. Run `knightwatch review pr URL --no-post`. The CLI checks out the head it finds, and gives no
   verdict if the head or that name changed before it finished.
3. Check that its JSON says `head_sha: H`. Read the review's `comment.md`, which names the commit:
   this repository is public, so nothing private to the Mac may be in it.
4. Check that the head and the base branch's name are still the same, then post that file by its full
   path: `gh pr comment URL --body-file REVIEW_FOLDER/comment.md`.

The CLI is never left to post. Without `--no-post` it would start a new review, and post it unread, if
the head had just moved. A push right after step 4's check does no harm: the comment names `H`. If the
head or the base branch's name changed earlier, nothing is posted and the review is run again.

A verdict counts for `H` and no other commit. A push, a merge of main included, needs a new one.
Main moving on by itself doesn't: the merge queue tests the pull request on top of the newest main.

## What it may review
Pull requests from branches of yoke-is/yoke, never from a fork: step 1 above refuses those. The CLI
has no sandbox. Its agents read the pull request's text and code on our Mac, and are only told not to
write. `--guidance`, which runs the pull request's code, isn't used. Neither is `knightwatch merge`:
pull requests land through the merge queue.

It never posts `/srosro-review` or any other trigger for the pooled reviewer.

## Why it is not a required check
The merge queue tests a new commit, made from main, the pull requests ahead and this one, and waits
for each required check to report **on that commit**. KnightWatch reviews a pull request's head and
leaves a comment. It reports nothing on the queue's commit, so a required KnightWatch check would
never arrive and every pull request would wait until the queue dropped it.

It could be required only after all of these:
- A job in the merge queue's own run finds the verdict for the pull request's head and reports on the
  queue's commit.
- The verdict comes from an identity that nobody else can post as. A comment from a shared sign-in
  proves nothing.
- Someone decides what happens when the Mac is asleep or out of usage. A required check that waits
  for one Mac stops all merging.

Until then the verdict is advice. `ci-gate` stays the only required check, and the review by hand in
AGENTS.md still decides.

## Steps
1. **One review by hand** (yoke-f8m9o.1). If Yoke's own copy of the CLI is installed on that Mac, set
   the project's reviews to Off first and note on the task what they were. They stay Off until step 2
   has made Yoke refuse forks: this step's setup could otherwise start Automatic reviews. Pick a small, open, low-risk pull request that waits for
   nothing. Follow the steps above, then record on the task: the pull request, `H`, the verdict, how
   long it took, usage before and after, and which findings were right. Undo: delete the comment, that
   review's folder under `~/.knightwatch/repos/` and `~/.knightwatch/bin/v0.1.0-8/`. Other saved
   reviews stay.
2. **On request from Yoke.** First make Yoke refuse pull requests from forks, both the ones it queues
   and the ones a person asks for: today its list doesn't read where a pull request comes from
   (`src-tauri/src/knightwatch_runner.rs`). Then set the project to On request, move Yoke's pin to the
   version we ran, make its setup check refuse what the CLI refuses, and let a person choose to post a
   finished review. Each post gets a log line and an Undo.
3. **An identity of its own.** #1007's GitHub App, so that a verdict can be told from any other
   comment. Installing an App needs the host's yes.

Steps 2 and 3 get tasks once step 1 shows that the reviews are worth their usage.

## Needs the host's yes
Any spend, a new model account, a hosted machine, the GitHub App, or making the check required.
