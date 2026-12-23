# KnightWatch as a Yoke service

## Goal
The host asked for our own KnightWatch instead of the pooled one (msg-01MAG7Z5SHC9DH0CVBWVE6MKC3,
msg-01MAG7ZRT2FJH4AGJQABESQZ22), then for it to run on Yoke's server, as a service that people who
download Yoke can use and pay for with Yoke credits (msg-01MAGCKR4EJ77V4MV8V8X1YAT2). This replaces
the earlier plan, which ran it on one of our Macs.

A person turns on reviews for a GitHub repository, sees the most a review can cost, and asks for one.
Yoke's server reviews that commit, posts one comment and charges their credits.

This is a plan. Nothing here is built, hosted, bought or switched on until the host says yes to the
list at the end.

## Three facts that shape it
1. **A review costs dollars, not cents, and nobody has measured it.** A full review is up to 19 Codex
   runs, most of them on OpenAI's dearest model. My estimate is $2 to $36 (below).
2. **Credits can't be bought yet.** A credit is $0.01 and a new account gets 100, once
   (`relay/README.md`, Credit accounts). That is $1, less than one review. Selling credits is a
   separate decision already with the host, and other people can't use this service before it.
3. **It must run on API keys.** OpenAI says to use an API key for programmatic Codex runs
   ([Codex authentication](https://developers.openai.com/codex/auth)), and one person's subscription
   can't serve other people. So every review is new spend.

## What we run
KnightWatch (`plow-pbc/knightwatch-reviewer`, Apache 2.0, read at v0.1.0-8) comes in two forms. The
**CLI** needs `kitchen` and a Claude Code lead. The **fleet** runs the same prompts from one Python
program, `lib/pipeline.py REPO_DIR RUN_DIR`, which starts `codex exec` for each step, at most four at
a time, and needs neither. We run that program, at a pinned version, in our own image, and write the
part that prepares `RUN_DIR` (the diff, the comments). We leave out the fleet's timers, lock files,
account folders and posting: our service does those jobs.

Model vendors sell pull request review themselves. We build no reviewer, only the place to run one, and
step 1 compares it with a vendor's own review on the same pull requests. If that is as good, we stop.

## Shape
```
GitHub App ──▶ review Worker ──▶ one instance per person or team ──▶ one sandbox per review
                                   settings, queue, payer              checkout, pipeline.py, codex
                                        │                                   │ no keys, no open internet
                                   credit account                     outbound handler ──▶ model API, GitHub
```
- **A Worker of its own**, in the Cloudflare account the relay is in, not code added to the relay: a
  fault here must not reach rooms. It binds to the relay's credit accounts.
- **One instance per person or team**: a Durable Object for each GitHub account that installs the
  App. It holds that account's repositories, who pays, the queue and past results. None can read
  another's. It costs nothing while idle, unlike a machine per team.
- **One sandbox per review**: a Cloudflare Container with a new random name, no snapshot, and one hour
  at most. The clone, prompts and working files exist only there, and it is destroyed when the review
  ends, whatever the result. The instance keeps the sandbox's name and an alarm from before it starts,
  so after a crash it refuses the review's further model calls, marks it "didn't finish", settles it once
  the calls in flight are counted or, after a minute, stand at their reservations, and keeps trying
  until the sandbox is confirmed gone.

### Keeping a review's code harmless
A pull request's code and text are untrusted, a teammate's included. KnightWatch runs Codex with its own
sandbox off, so ours is the only wall. Cloudflare's advice is that code can use
[everything placed in its sandbox](https://developers.cloudflare.com/sandbox/concepts/security/), so:
- **No key goes in.** Internet access stays off. An outbound handler in the Worker adds each credential
  after a request has left the sandbox.
- **Two ways out only:** the model API, and GitHub, to read the one repository under review with a token
  for it alone. All else is refused.
- **The handler reads each model request**, because the model API can itself reach the internet. It passes
  only the models and fields the pipeline uses, and refuses the provider's own tools (web search, remote
  tool servers) and links to fetch. The image turns web search off too.
- **Posting happens outside.** The sandbox returns text. The Worker checks its format and size and makes
  it inert before posting: no images, links only to the repository itself, no mentions, no commands
  another bot would obey, nothing shaped like a key. The service ignores comments written by bots.
- **The pull request's code isn't run** in the first version. The fleet's `just test` step stays off.

A pull request can still try to talk the reviewer into approving it. So a verdict is advice.

### Pull requests from forks
The sandbox makes it safe to review one. It doesn't make it free: on a public repository, a stranger
could spend the payer's credits by opening pull requests. So a fork's pull request is reviewed only
when someone the payer allows asks, each time.

This covers reviews on the server only. The reviewer that Yoke runs on a person's Mac has no sandbox,
so its own refusal of forks (yoke-f8m9o.2, #2705) is still needed.

## Asking for a review and posting it
1. Someone the payer allows asks, from Yoke or by a comment on the pull request. Automatic review of
   every push comes later, and stays off until the payer turns it on.
2. The instance reads the pull request's head, `H`, and its base branch, and holds the credits.
3. The sandbox checks out `H` and runs the pipeline.
4. The Worker checks that the review is complete (below).
5. It reads the pull request again. If the head and base branch are unchanged, it posts one comment naming
   `H`. If not, it posts nothing, and the result shows in Yoke as out of date.

**An unfinished review is never posted.** KnightWatch can give a verdict, for the right commit, with part
of the review missing. The pipeline exits 0 with a `VERDICT` line after a reviewer timed out or was
refused by the model; it names that one in `_wave_b_timeouts.txt`, but a failed dead-code search or
re-review step only in its log. The CLI prints NOT APPROVED with `review_infra_failed` or
`review_incomplete`. So our image records how every planned step ended, and the Worker posts only if:
- the pipeline exited 0 with one `VERDICT` line, and
- every planned step finished with accepted output. A step KnightWatch leaves out because the change is
  small, or a critic with nothing to check, wasn't planned.

Anything else, a missing record included, is "didn't finish": Yoke names the step, shows no verdict and
posts nothing. If we ever run the CLI instead, either of those two reasons means the same.

This catches failures, not attacks: the record is made in the sandbox, where a hostile pull request could
forge it, as it could the verdict. That is one more reason a verdict is only advice.

A verdict counts for `H` and no other commit. A push needs a new review; main moving on doesn't.

Each review and post is a line in the payer's history, with its cost. Undo deletes the comment.

Stop is kept in the instance, on the server, so it holds when every Mac is off. The payer's Stop cancels
every queued and running review, releases what they held and didn't use, and starts none until the payer
resumes. Anyone else's Stop cancels the reviews they asked for, and starts none for them until they
resume. Yoke retries until the server confirms, and says so while it hasn't. A person can also cancel
one review they asked for.

### Posting as Yoke
The GitHub App exists: `yoke-knightwatch`, owned by yoke-is, made on 2026-12-16 for #1007. It can
already read code and write to pull requests. It has no webhook events, and signed-out visitors can't
read it through GitHub's API, so it looks private: only yoke-is can install it. The service needs events
for pull requests and comments, and later a
[public App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private),
so that others can install it. Its key lives in the Worker only, so #1007, which puts one on each Mac,
should close.

Installing the App doesn't prove who is asking in Yoke, so people sign in with GitHub there. To set up an
instance or pay for it, the Worker checks that they can administer the installation. To ask for a review
or see one, it checks that they are on the payer's list and have write access to that repository.

### Not a required check
The merge queue tests a new commit and waits for each required check on that commit. This service
reviews the pull request's head, so a required check would never arrive. It would also stop all merging
whenever the service, or the payer's credits, ran out. `ci-gate` stays the only required check.

## What it costs
**Hosting is small.** At [Cloudflare's prices](https://developers.cloudflare.com/containers/platform/pricing/),
a `standard-2` sandbox (1 CPU, 6 GiB, 12 GB) fully busy for 10 minutes costs about $0.02, and for the
one-hour limit $0.13. A thousand 10-minute reviews a month is about $22, on top of the $5 a month plan.

**The model is nearly all of it.** These use
[OpenAI's prices](https://developers.openai.com/api/docs/pricing) on 2026-12-22 and **assumed** token
counts, since no record of a real review's tokens was found:

| | Under 20 changed lines, 8 steps | 200 lines or more, 19 steps |
|---|---|---|
| Assumed for each step | 300,000 tokens in, 85% cached; 8,000 out | 1,000,000 in, 90% cached; 15,000 out |
| KnightWatch's models (`gpt-6.3-astra`, security on `gpt-6.2-sol`) | about $6 | about $36 |
| `gpt-6.2-sol` for every step | about $2 | about $9 |

New input is priced as a cache write ($10 and $2.50 a million). A retry adds to this.

### The credit price
Proposed: **twice what the review's model use cost us**, in credits, so $1 of model use is 200 credits.
That is the "price is twice the cost" rule drafted for paid voices. On the estimates above it is 350
to 1,900 credits a review on `gpt-6.2-sol`, and 1,300 to 7,200 on KnightWatch's models. Step 1 replaces
these with measured numbers before anyone is charged.

### Metering, as Memory does it
Memory holds credits before any use, takes the count from the provider, then charges that and returns
the rest (`relay/src/credits.ts`). A review does the same:
1. **Hold** the review's maximum. Too few credits: nothing starts.
2. **Reserve, then count**, in the outbound handler. Before each model call it sets aside that call's
   worst cost, with a capped reply length, in one step, so four calls at once can't overspend together.
   A call that doesn't fit is refused and the review ends. The usage in the reply then replaces the
   reservation. The handler reads the reply to its end even if the sandbox hangs up; if no usage
   arrives, the reservation stands. The sandbox never reports its own usage.
3. **Settle once**, under the review's own id, so a retry can't charge twice. Then release the rest.

**When there is no verdict**, the payer is charged for what was used, whatever the cause, because a hostile
pull request could cause it again and again. Where the fault was ours, a person at Yoke gives the credits
back, which also frees them in the month's limit. Step 1 shows how often that happens, and so whether it
needs a rule. The ledger can't give credits back today, so step 3 adds an entry only an operator can
make: once per review, never more than its charge, logged and reversible, counted in the charge's month.
Each unfinished review keeps its failed step and a cause from a fixed list, and has a way to report it.

**The payer's own limits.** When turning it on, the payer approves a maximum for one review, a limit for
the month, and who may ask. A request in Yoke shows the maximum again first. One made by a comment, or
an automatic one, runs under that approval. The month's limit is checked against what was charged plus
every hold still open, in the same step that places the new hold.

Memory's code allows one hold at a time for each person. Reviews need several, so this adds a hold of
its own beside it. Credits belong to a person, and there is no team balance: a team's instance names
one person who agreed to pay, and pauses if they leave.

**Our own limit:** a daily ceiling on model spend across all instances, in the Worker and at the
provider. At the ceiling new reviews wait, and say why.

## What leaves the Mac
Today a project's code stays on the Mac. This service reads code from GitHub, on our server, and sends
parts of it to OpenAI. That is a new hosted piece and a new kind of data, and AGENTS.md says both need a
person's approval first. The screen that turns it on says so in those words, for each repository.

We keep the pull request, commit, verdict, cost, who asked and, for an unfinished review, the step and
cause code, never raw output. The checkout, prompts and working files go
with the sandbox. OpenAI keeps what it is sent for as long as our account's settings there say, which
the screen states too. Removing the App or deleting the account deletes the instance.

The pull request that builds this also edits three AGENTS.md rules it would otherwise break: the "What
leaves the Mac" list, "Yoke doesn't call model APIs", and "No feature may work with only one vendor",
because every KnightWatch step runs on OpenAI's models. The Mac's own reviewer stays for people who
want to use their own sign-ins and pay no credits.

## Steps
Each one stops if the one before doesn't earn it.
1. **Measure.** After yes 1 and 2: the image, sandbox and a bare instance on staging, run by hand on five
   of our own pull requests, posting nothing: three small, one of middle size and one large, smallest
   first. All five run on `gpt-6.2-sol`, and all but the large one on KnightWatch's models too. By the estimates that is
   under $90; it stops at $100 whatever is left. Record tokens, cost, time and which findings were
   right, beside a vendor's own review of the same five. Test that the refusals above
   hold, that a review with one step made to fail is marked "didn't finish" with that step named, and that
   the instance's alarm cleans up after a crash.
2. **Our repository.** After yes 3: on request on yoke-is/yoke, posted by the App. Yoke pays.
3. **Credits.** After yes 4: the hold, count, settle and give-back above, charged to our own accounts first.
4. **Other people.** After yes 5: the public App, turning it on from the Deploy tab, automatic review.

## Needs the host's yes
| | What | Cost | Before step |
|---|---|---|---|
| 1 | A new hosted service that reads code from GitHub on Yoke's server and sends it to OpenAI | About $0.02 a review; about $22 for a thousand a month | 1 |
| 2 | An OpenAI API account for it, paid by Yoke | Up to $100 for step 1, then stop | 1 |
| 3 | Turning on the existing GitHub App's events, using it on yoke-is/yoke, and a monthly limit for our own reviews | Set from step 1's numbers | 2 |
| 4 | The price: twice our model cost, in credits, within limits the payer approves | 200 credits for each $1 of model use | 3 |
| 5 | Opening it to other people: a public App, a daily ceiling on our spend, and credits people can buy | The ceiling, set from step 1's numbers | 4 |

No new App needs creating. Calling a paid service KnightWatch needs its authors' agreement: their
licence covers the code, not the name.
