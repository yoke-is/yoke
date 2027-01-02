# Safe outputs: agents ask, and Yoke checks before anything leaves

Status: proposed, for review before any code.

An agent reads things nobody vetted: web pages, issues, other people's messages. Any of them can carry instructions. So the agent that did the reading shouldn't also be the one that publishes. It should ask, and something it can't talk round should check the request and send it. GitHub's agentic workflows [work this way](https://github.github.com/gh-aw/reference/safe-outputs/): the agent has no write access, and a separate job does the writing.

This design does the same for pushes, pull requests, comments and messages to outside agents. It also moves the hold on conflicting asks out of agents' instructions and into code (section 6).

## 1. What exists, and what is missing

| Way out | Today |
|---|---|
| Push, pull request, comment, by an agent at **YOLO** or one Kitchen runs | The agent runs `git` and `gh` itself, on the person's sign-in. Nothing checks |
| The same, at **Teammate or Senior** in Yoke's node | **Blocked.** Their sandbox has no network and writes only in the agent's folder. The step is handed to an agent that can do it |
| Saving work in progress | The node pushes committed work to a branch per task (`yoked/wip.rs`, put to use in #3159, which is still open). It takes only the commit from the agent, and checks what would go for keys (slice 2, `yoked/outgoing.rs`) |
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

Four tools on the connection each agent already has to the node, which speaks for that agent alone. The first three are for an agent with a task, the last for the Concierge:

| Tool | What the agent gives | What the node decides |
|---|---|---|
| `request_push` | Nothing but "now" | The commit, the project's own remote, the task's own branch |
| `request_pull_request` | Title and description | The repository, the branch, the base. One per task; asking again edits it |
| `request_comment` | The words | Only on the task's own pull request |
| `request_message` | A configured alias, the words, and the task it is about or none | The chat, through the existing Plow handoff |

- The agent never names a repository, a branch, an address or a command. That does more than any scan: text that turns an agent still can't choose where things go.
- Merging, releasing, deploying, deleting and force-pushing aren't offered. The rules for those stay as they are.
- The first three are tied to the task the agent holds. No task, no request.
- **`request_message` belongs to the project, not to a task**, because a Concierge takes none. The node checks that it comes from the project's Concierge and that the alias is configured for that project. If it names a task on hold (section 6), it is refused. **Known limit:** a message that names no task can't be matched to a hold.
- An answer is **Sent** (with its link), **Waiting for a person**, **Refused** (with why, so the agent can fix it), or for a message **Unknown**, when Plow didn't confirm it. An unknown one is never sent again by itself. The agent can go on working meanwhile.

The requests, in the form the node's messages already have:

```json
{"request": "r1", "method": "request_push"}
{"request": "r2", "method": "request_pull_request", "title": "Stop a removed link at once", "description": "What changed and why."}
{"request": "r3", "method": "request_comment", "text": "Fixed in the last commit."}
{"request": "r4", "method": "request_message", "alias": "cedar", "text": "Please check the relay copy.", "task": null}
```

And the answers:

```json
{"response": "r2", "ok": true, "state": "sent", "link": "https://github.com/acme/app/pull/12"}
{"response": "r1", "ok": true, "state": "waiting", "approval": "ap-1", "why": "runs_by_itself", "files": ["package.json"]}
{"response": "r1", "ok": false, "error": "A recognised key is in src/a.ts, line 12, in commit 3f2a9c1.", "rule": "known_key", "retry_at": null}
{"response": "r3", "ok": false, "error": "10 comments this hour. Try again at 15:20.", "rule": "limit", "retry_at": 1798212000000}
{"response": "r4", "ok": true, "state": "unknown", "link": null}
```

`rule` is `known_key`, `env_value`, `hidden_characters`, `limit`, `held`, `stopped`, `no_task`, `not_allowed`, `denied` or `check_failed`. When a waiting request is settled, the agent gets the same answer as an event with its `approval` id.

## 4. The check

It runs in the node, in code, on exactly what would be sent. If the content changes, it is checked again.

**Refused.** The agent is told the file and line, or "in the description", and never shown the value:

1. **A recognised key**: the prefixes `secrets.rs` knows, its stricter list, and private key blocks. At least 16 characters with a digit or a capital follow the prefix, as in every key of these kinds, so a style sheet's `sk-folding-cube` isn't one. `eyJ` counts only in a web token, with its dots, and `pk_`, `sk_` and the like only before a long unbroken run.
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

### What it does about injected instructions

**Only one thing: it refuses hidden characters.** It doesn't read what the words say, so an instruction written in plain sight goes out. What protects against a turned agent is that it can't choose where anything goes, and that a person approves changes to files that run by themselves.

### No model in the check, for now

GitHub adds [a model that reads each output](https://github.github.com/gh-aw/reference/threat-detection/) for injected instructions. This leaves that out of the first version, for three reasons:

- It can be talked round by the text it reads, so it can only add a hold, never lift one.
- Yoke doesn't call models itself, so it would be a ticket to a reviewer agent. Yoke did that for every reply until lately. The checks rarely came back, the labels said nothing useful, and it was removed.
- Pull requests here already get a review before they merge.

Slice 5 comes back to it with numbers.

## 5. Approving, logging and undoing

- **A card** goes to the person who owns the agent, in the Inbox, one per request. An approval is for that exact content: a new commit asks again. No answer means it doesn't go. The node keeps what is waiting in `approvals.json`, without the words or the matched lines:

```json
{"id": "ap-1", "project": "p1", "agent": "finch", "task": "ab12", "kind": "push",
 "content": "sha256:9b1c...", "why": "runs_by_itself", "files": ["package.json"],
 "asked_at": 1798200000000, "state": "waiting", "by": null, "decided_at": null}
```

  `content` covers everything that would be sent and where. `state` is `waiting`, `approved`, `denied`, or `replaced` when the content changed.
- **The log** gets one line for each request: agent, task, kind, destination, outcome, which rule, who approved. Never the matched text. It is a line in the project's audit log, in the form that log has today:

```json
{"id": "01MB3A", "at": 1798200100000, "project": "p1", "kind": "output",
 "action": "Pushed 2 commits to yoke/ab12 in acme/app",
 "actor": {"name": "finch", "kind": "agent"}, "agent": "finch",
 "approval": {"mode": "approved_by", "name": "Dana"}, "credential": "unknown",
 "link": "https://github.com/acme/app/tree/yoke/ab12", "input": "sha256:9b1c...", "retention": "keep", "prev": "sha256:77de..."}
{"id": "01MB3B", "at": 1798200200000, "project": "p1", "kind": "output",
 "action": "Refused a push: known_key in src/a.ts, line 12",
 "actor": {"name": "finch", "kind": "agent"}, "agent": "finch",
 "credential": "unknown", "link": "task:ab12", "retention": "keep", "prev": "sha256:c041..."}
```

  A refusal has no `input`: the hash of a short secret can be guessed.
- **Undo:** closing the pull request, and deleting the comment or the branch if no one else has added to it. A message over Plow can't be recalled, and its line in the chat says so. **Undo doesn't unpublish a key:** if one gets out, the card says to replace it.
- **Stop** refuses new requests and holds waiting ones. An approval given before a Stop is asked for again after Resume.
- **If the check can't run**, nothing goes, and the task says why.

### What leaves the Mac, and who approves it

Each kind is off until a person has approved its entry in AGENTS.md. Those approvals belong to the slice that sends it:

| Kind | What goes | Where | Who can read it | Entry |
|---|---|---|---|---|
| Push (slice 3) | The task's commits and the branch's name | The project's own `origin` | Everyone who can read that repository. For a public one, anyone | New for a push an agent asks for. Saving work in progress has its own, in #3159 |
| Pull request (slice 3) | Title, description, branch name | The same | The same, and GitHub notifies its watchers | New |
| Comment (slice 3) | Its words | The task's own pull request | The same | New |
| Message (slice 4) | Its words | The alias's Plow chat | Everyone in that chat | Exists; changes to say the node can send it |

The first three go out under the person's own GitHub sign-in, so they show that person as the author. For a public repository the Owner is also asked once per project, as for saved work.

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

```json
{"p1": {"ab12": {"a": "01MAZX", "b": "01MB0K", "since": 1798190000000, "released": null},
        "cd34": {"a": "01MAYQ", "b": "01MAZ2", "since": 1798100000000,
                 "released": {"by": "Dana", "choice": "pick_a", "answer": "rd-9", "at": 1798150000000}}}}
```

  `answer` is the line in `readings.jsonl`, and its Undo sets `released` back to null. A hold covers everything under the task or epic.
- **The node is told.** The app sends each Mac's node the held tasks of its projects, with everything under them, at each change. A node that hasn't been told since it started refuses every request for a task, with `check_failed`.
- **Only the Owner's answer lifts it:** Agree, Pick A, Pick B or Keep both on the card, which exist today (`readings.rs`). When people settle it in the chat, the lead proposes the reading and the Owner presses Agree. That is one press more than now.
- **An agent at YOLO could still edit the file**, as the same macOS user. This stops an agent that misjudges, which is what the study measured, not one that sets out to get round it.
- **A label that goes without an answer comes back**, with a line saying who took it off.
- **Refused in code:** starting it on the Board, taking it from the project server, and any request in section 3 for it or anything under it. The Board's refusal says who needs to agree, with a button to the card.
- **A direct `bd` claim can't be refused**, because `bd` has no such rule. Yoke sees it at the next read, shows "Started while held" on the task, and tickets the agent once to stop. That ticket is a new case of Yoke contacting an agent itself, so it joins the list in AGENTS.md. Yoke never says that nothing could have started.

On the project server the server keeps the hold, since no Mac need be on. The hold for a shared plan proposed in #3224 is the same kind of thing, and should use this record if both are approved.

## 7. Slices

1 and 2 are independent. 3 needs both: 2 for the check, and 1 to know whether a task is held. 4 needs 3. 5 starts when 3 is released.

1. **The hold.** `holds.json`, the Board's refusal, putting the label back, and "Started while held". Done when a test shows an agent removing the label doesn't release the task, each of the four answers does, a restart keeps it, and a task two levels under a held epic is refused. The server's part is its own pull request, with the same tests on `take`.
2. **The check, on the node's pushes of work in progress.** Rules 1 and 2, on every commit. Done when a key added and then removed is refused, the refusal and the log don't contain it, a key in a commit already on the remote doesn't block later ones, and a check that fails to run sends nothing. **No release may turn on pushes of work in progress until this slice is done.**
3. **Pull requests and comments.** `request_push`, `request_pull_request` and `request_comment`, for both Claude Code and Codex, with waiting, limits, log, undo and Stop. Done when an agent at Teammate, with its sandbox shut, gets a pull request open on a test repository, and a request naming another repository, branch or pull request has no way to be written. Tests also show:
   - **Approval:** a push that changes `package.json` waits, goes after Approve, and never goes after Refuse or with no answer.
   - **Changed content:** a commit made after Approve isn't sent under it, and asks again.
   - **Stop and Resume:** a Stop refuses a new request and holds a waiting one; one approved before the Stop asks again after Resume; a restart in between changes none of that.
   - **Limits:** a second pull request for a task edits the first, and the 11th comment in an hour is refused with a time that then works.
   - **Undo:** it closes the pull request and deletes the comment and the branch, and leaves a branch someone else added to.
   - **Hidden characters** in a title, description or comment are refused.
   - **A held task** is refused all three, and so is one under a held epic.
   - **Disclosure:** each kind stays off without its approved entry.
4. **Messages to outside agents.** The same check on the Plow handoff, from the node and from the outbox. Done when a Concierge that holds no task sends a clean message and it arrives once in the alias's chat, from the node and from the outbox, with its line in the thread and the audit log. Also when a key or a hidden character is refused from both, an agent that isn't the Concierge is refused, a message naming a held task is refused, and one Plow didn't confirm isn't sent again.
5. **Look again at a model check.** Count what each rule refused and how many of those were mistakes, what people refused on cards, and what got out: a person reads the last 100 things sent. It ends 30 days after slice 3 is released, or at 60 days if fewer than 100 things were sent by then. Add a reviewer only if something got out that one would have caught. Done when the counts and the decision are added here, **also when the decision is to add nothing.**

**Not covered:** who asked for the work, and whether they may; that is the per-project autonomy work. Chat posts inside the project. What an agent reads. Agents at YOLO, beyond catching mistakes.

## 8. Proposed defaults, awaiting DROdio

None of these is approved yet. A design review by Codex gave the view shown under each; the decision is still DROdio's.

1. **How should agents at Teammate and Senior publish?** Proposed: they ask the node, and their sandbox stays shut. Or: open the sandbox to GitHub, which is quicker to build and leaves nothing to check with.
   *Review: agrees, through the node.*
2. **May the node push, open pull requests and comment under the person's GitHub sign-in?** Proposed: yes, on the project's own repository and the task's own branch only. This sends new things off the Mac (the table in section 5).
   *Review: yes in principle, once the AGENTS.md entry for each kind is explicit and approved.*
3. **Who can lift a hold on conflicting asks?** Proposed: only the Owner, by pressing an answer. Or, as now: the lead, when it judges that people agreed in the chat.
   *Review: only the Owner.*
4. **Which pushes wait for a person?** Proposed: only those that change files that run by themselves, at most 1 in 20 here. Or: none, and the log names them.
   *Review: start with files that run by themselves, then measure before changing it.*
