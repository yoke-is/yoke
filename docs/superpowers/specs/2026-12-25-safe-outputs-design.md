# Safe outputs: agents ask, and Yoke checks before anything leaves

Status: proposed, for review before any code.

An agent reads things nobody vetted: web pages, issues, other people's messages. Any of them can carry instructions. So the agent that did the reading shouldn't also be the one that publishes. It should ask, and something it can't talk round should check the request and send it. GitHub's agentic workflows [work this way](https://github.github.com/gh-aw/reference/safe-outputs/): the agent has no write access, and a separate job does the writing.

This design does the same for pushes, pull requests, comments and messages to outside agents. It also moves the hold on conflicting asks out of agents' instructions and into code (section 6).

## 1. What exists, and what is missing

| Way out | Today |
|---|---|
| Push, pull request, comment, by an agent at **YOLO** or one Kitchen runs | The agent runs `git` and `gh` itself, on the person's sign-in. Nothing checks |
| The same, at **Teammate or Senior** in Yoke's node | **Blocked.** Their sandbox has no network and writes only in the agent's folder. The step is handed to an agent that can do it |
| Saving work in progress | The node pushes committed work to a branch per task (`yoked/wip.rs`, put to use in #3159, which is still open). It takes only the commit from the agent. It doesn't look for keys |
| Message to an outside agent over Plow | Goes through Yoke's outbox, recorded first. Its words aren't checked |
| Post in the project's chat | Shown as written |
| Preview deploy | Only a person starts one. Files named as keys are left out |
| Merge | The agent merges, under Autonomy's threshold |

The node already has the right shape: it holds the access, the agent doesn't, and nothing the agent wrote chooses where a push goes. What is missing is a way for an agent to ask for more than a saved branch, and a check on what goes.

## 2. Where a check is real

**A check only holds an agent that has no other way out.**

- **Teammate and Senior, in the node:** real. The sandbox closes every other way.
- **YOLO, and every agent Kitchen runs:** not real. The agent has the person's `gh` sign-in and an open network, so it can skip the check. For these the check catches mistakes, not an agent that has been turned.

So Yoke may say "Checked by Yoke" on something **it** sent, and never that an agent's output is safe, or that a YOLO agent is held to this. YOLO is an explicit choice to allow everything, and this doesn't change what it means.

It also answers a question still open for the node: how agents at Teammate and Senior should push and open pull requests. The other answer is to open their sandbox to GitHub. That hands them everything the person's sign-in can reach, and GitHub is itself a way to carry data out. Asking the node gets the work done with the sandbox still shut.

## 3. What an agent can ask for

Four tools on the connection each agent already has to the node, which speaks for that agent alone:

| Tool | What the agent gives | What the node decides |
|---|---|---|
| `request_push` | Nothing but "now" | The commit, the project's own remote, the task's own branch |
| `request_pull_request` | Title and description | The repository, the branch, the base. One per task; asking again edits it |
| `request_comment` | The words | Only on the task's own pull request |
| `request_message` | A configured alias and the words | The chat, through the existing Plow handoff, Concierge only |

- The agent never names a repository, a branch, an address or a command. That does more than any scan: text that turns an agent still can't choose where things go.
- Merging, releasing, deploying, deleting and force-pushing aren't offered. The rules for those stay as they are.
- Each request is tied to the task the agent holds. No task, no request.
- An answer is **Sent** (with its link), **Refused** (with why, so the agent can fix it) or **Waiting for a person**. The agent can go on working meanwhile.

## 4. The check

It runs in the node, in code, on exactly what would be sent. If the content changes, it is checked again.

**Refused.** The agent is told the file and line, or "in the description", and never shown the value:

1. **A recognised key**: the prefixes `secrets.rs` knows, its stricter list, and private key blocks.
2. **A value from the project's own `.env` files**, matched exactly, when it is at least 12 characters and isn't already in a committed file, as an example address would be. The node reads the files for the comparison and keeps nothing.
3. **Hidden characters** in a title, description, comment or message: zero-width, direction-changing and tag characters, which can hide instructions from a person and not from the next agent.

**Every commit in the push is checked, not only the final files.** A key added in one commit and removed in the next is still published.

**Waits for a person.** A push that changes a file which runs by itself, outside the agent's sandbox: GitHub workflows, `package.json` scripts, `build.rs`, git hooks, agent hooks and settings. The card shows those lines, what they do, a recommendation, and Approve or Refuse.

**Limits:** 1 pull request per task, and 10 comments and 5 messages an hour per agent. Past that the request is refused with when to try again.

**What it can't do.** It doesn't recognise every key, and it can't tell that ordinary words were written by an agent someone turned. Rewording a secret or splitting it in two gets past it. The fixed destinations in section 3 are what limit the harm then.

### Tried on this repository

The rules, run over the last 300 commits on main (2026-12-22 to 25), lock files left out:

| Rule | Commits stopped |
|---|---|
| Known key prefixes | 2, both made-up keys in tests |
| The stricter list, and key blocks | 0 |
| Hidden characters | 0 |
| Any long random-looking word, as chat screening has | **37** |
| Workflows, `package.json`, `build.rs`, agent settings | 15 |
| The same, plus everything in `scripts/` and the instruction files | **97** |

So the random-word rule is left out: 1 commit in 8 would be refused for a hash. Instruction files such as `AGENTS.md` changed in 61 commits, so those don't wait either; the log names them. `package.json` is counted for any change, so its real number is lower. The `.env` rule wasn't tried. A made-up key in a test is written with an escaped character, as this repository already asks.

### No model in the check, for now

GitHub adds [a model that reads each output](https://github.github.com/gh-aw/reference/threat-detection/) for injected instructions. This leaves that out of the first version, for three reasons:

- It can be talked round by the text it reads, so it can only add a hold, never lift one.
- Yoke doesn't call models itself, so it would be a ticket to a reviewer agent. Yoke did that for every reply until lately. The checks rarely came back, the labels said nothing useful, and it was removed.
- Pull requests here already get a review before they merge.

Slice 5 comes back to it with numbers.

## 5. Approving, logging and undoing

- **A card** goes to the person who owns the agent, in the Inbox, one per request. An approval is for that exact content: a new commit asks again. No answer means it doesn't go.
- **The log** gets one line for each request: agent, task, kind, destination, outcome, which rule, who approved. Never the matched text.
- **Undo:** closing the pull request, and deleting the comment or the branch if no one else has added to it. A message over Plow can't be recalled, and its card says so before it goes. **Undo doesn't unpublish a key:** if one gets out, the card says to replace it.
- **Stop** refuses new requests and holds waiting ones. An approval given before a Stop is asked for again after Resume.
- **If the check can't run**, nothing goes, and the task says why.

What leaves the Mac grows: pull requests and comments would go out under the person's own GitHub sign-in, sent by the node. That entry in AGENTS.md needs a person's approval before slice 2 is released.

## 6. The hold on conflicting asks, in code

When two people ask for things that conflict, the task is labelled `one-reading` and waits until they agree. [A study of agents serving several people](https://arxiv.org/abs/2604.08567) shows why a model shouldn't enforce that: following instructions correctly fell from 0.86 to 0.62 for Claude Haiku 4.5 once people's requests conflicted, and fell for nearly every model tested. Newer models fell less.

| Where a held task could start | Today |
|---|---|
| The work order and the claim command | Left out, in code |
| Automatic staffing | Left out, in code |
| A person setting it In progress on the Board | Allowed: only a missing assignee is refused (`start_refusal`) |
| An agent taking it from the project server | Allowed: only its status is checked (`nodeWork`) |
| An agent claiming it by name with `bd` | Allowed. The agent is told not to |
| Taking the label off | **Any agent can**, and is told to once people agree in the chat |

The last row matters most: the hold is a label the held agent can remove.

**Proposed:**

- **Yoke keeps the hold.** When a held task is first seen, Yoke records it in `holds.json` in its own folder, with the two messages. The label becomes how it shows, not what it is.
- **Only the Owner's answer lifts it:** Agree, Pick A, Pick B or Keep both on the card, which exist today (`readings.rs`). When people settle it in the chat, the lead proposes the reading and the Owner presses Agree. That is one press more than now.
- **An agent at YOLO could still edit the file**, as the same macOS user. This stops an agent that misjudges, which is what the study measured, not one that sets out to get round it.
- **A label that goes without an answer comes back**, with a line saying who took it off.
- **Refused in code:** starting it on the Board, taking it from the project server, and any request in section 3 for it or anything under it. The Board's refusal says who needs to agree, with a button to the card.
- **A direct `bd` claim can't be refused**, because `bd` has no such rule. Yoke sees it at the next read, shows "Started while held" on the task, and tickets the agent once to stop. That ticket is a new case of Yoke contacting an agent itself, so it joins the list in AGENTS.md. Yoke never says that nothing could have started.

On the project server the server keeps the hold, since no Mac need be on. The hold for a shared plan proposed in #3224 is the same kind of thing, and should use this record if both are approved.

## 7. Slices

1 and 2 are independent. 3 needs 2; 4 needs 3; 5 needs a month of 3.

1. **The hold.** `holds.json`, the Board's refusal, putting the label back, and "Started while held". Done when a test shows an agent removing the label doesn't release the task, each of the four answers does, a restart keeps it, and a task two levels under a held epic is refused. The server's part is its own pull request, with the same tests on `take`.
2. **The check, on the node's pushes of work in progress.** Rules 1 and 2, on every commit. Done when a key added and then removed is refused, the refusal and the log don't contain it, a key in a commit already on the remote doesn't block later ones, and a check that fails to run sends nothing. It should land before a release turns those pushes on.
3. **Pull requests and comments.** `request_push`, `request_pull_request` and `request_comment`, for both Claude Code and Codex, with waiting, limits, log, undo and Stop. Done when an agent at Teammate, with its sandbox shut, gets a pull request open on a test repository, and a request naming another repository, branch or pull request has no way to be written.
4. **Messages to outside agents.** The same check on the Plow handoff, from the node and from the outbox. Done when a key in a handoff is refused from both.
5. **Look again at a model check.** Count what the rules refused, what people refused on cards, and anything that got out. Add a reviewer only if something got out that one would have caught.

**Not covered:** who asked for the work, and whether they may; that is the per-project autonomy work. Chat posts inside the project. What an agent reads. Agents at YOLO, beyond catching mistakes.

## 8. Proposed defaults, awaiting DROdio

None of these is approved yet.

1. **How should agents at Teammate and Senior publish?** Proposed: they ask the node, and their sandbox stays shut. Or: open the sandbox to GitHub, which is quicker to build and leaves nothing to check with.
2. **May the node open pull requests and comment under the person's GitHub sign-in?** Proposed: yes, on the project's own repository and the task's own branch only. This sends new things off the Mac.
3. **Who can lift a hold on conflicting asks?** Proposed: only the Owner, by pressing an answer. Or, as now: the lead, when it judges that people agreed in the chat.
4. **Which pushes wait for a person?** Proposed: only those that change files that run by themselves, at most 1 in 20 here. Or: none, and the log names them.
