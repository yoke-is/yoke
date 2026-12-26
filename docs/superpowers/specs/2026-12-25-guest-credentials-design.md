# Whose keys: what an agent can reach when someone else asks

Status: proposed, for review before any code.

An agent on the Owner's Mac works on the Owner's logins, for whoever asked. When an invited person asks it for something, or steers it, Yoke decides whether the request may reach the agent, and tells the agent whose words they are and what they don't authorize. This design adds a limit that doesn't rely on the agent following those words.

**The rule:** a run for an invited person starts without the Owner's keys. A step that needs one is done by Yoke, for that one step, after Yoke's own check. (Section 7 asks about one exception, Admins at YOLO.)

## 1. What exists, and what is missing

| Question | Today |
|---|---|
| May this person's request reach the agent? | **Built.** The request gate and the Owner's Approve (`passes` in `src-tauri/src/room.rs`) |
| How far may the agent go for them? | **Built, being wired in.** `decide` in `src-tauri/src/autonomy_policy.rs`; #3010 makes the gate use it |
| Does the agent know whose words they are? | **Built, as text.** `GUEST` in `src-tauri/src/preamble.rs`, and `guest_mark` for a steer |
| Can a person use their own logins? | **Built for Admins.** An agent they add from their own Mac runs there, on their logins, and uses none of the Owner's |
| Do different people's requests run in different sessions? | **Planned** in the autonomy work, which also carries who asked from agent to agent |
| Is what the session can reach limited by who asked? | **Missing.** It goes by the agent's Autonomy level, whoever asked |

This design fills the last row. It uses the ones above and changes none of their rules, except where section 7 asks.

**A project on the server needs less of this.** There, by a decision no app follows yet, each person's agents run on their own Mac, on their own logins ([D2](../../multiplayer-decisions.md)). What remains is a request one person sends to another person's agent, and the same rule covers it.

## 2. What counts as a key

| Key | In a run for an invited person |
|---|---|
| The agent's own model sign-in | Used, as today. The Owner's approval and daily limits already cover it. Commands the agent runs can't read it |
| GitHub, SSH, cloud, package and 1Password sign-ins | Not reachable |
| `.env` and other files git ignores | Not there |
| Variables exported on the Owner's Mac | Not passed on |
| Connected tools (MCP servers, connectors) | None but Yoke's own three tools (section 3); others carry the Owner's sign-ins, and neither sandbox covers them |
| The global git configuration, which can hold a token | Not readable |
| Shared temporary folders, where Yoke and other apps leave files | Not readable |
| Other projects and the rest of the home folder | Not readable |
| The invited person's own keys | Never on the Owner's Mac |

**Why not store each person's keys and swap them in?** Whoever owns a Mac can read what is on it, so a Member's token there is a token handed to the Owner. A person's keys stay on that person's Mac: work that needs them goes to their own agent.

**What others do.** In Amp's multiplayer threads the agent uses the owner's credentials ["including when a teammate prompts it"](https://ampcode.com/docs/collaborate/multiplayer), with a switch per integration, which Amp says "guards against accidental use, not a determined contributor". This design goes further, by not giving the session the keys.

## 3. The guest session

A **guest session** is an agent the node starts for one invited person's request. It differs from the Owner's sessions in four ways:

1. **A clean start.** The node passes on a short list of variables (`PATH`, `HOME`, `LANG`, Yoke's own, a temporary folder of its own, and a git name and email with `GIT_CONFIG_GLOBAL=/dev/null`). The adapter adds only what picks the agent's account: its model key, `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. If that account can't be used the session doesn't start; it never falls back to another. Nothing else is passed on. Neither runtime's documentation promises to hide other variables.
2. **Its own copy.** It works in a shallow clone of one commit, made over git's own transport (`git clone --no-local --depth 1 --single-branch --no-tags`). An ordinary local clone won't do: it copies or links every object in the Owner's repository, stashes and other branches included. Ignored files such as `.env` are never in a clone. Yoke takes only the files (section 4), so an agent whose sandbox can't run git can still hand in work.
3. **Reads and writes only in that copy, with no network.**
   - Claude Code: the sandbox Yoke already turns on for Teammate and Senior, plus `permissions.blockReadsOutsideWorkingDirectories`, `sandbox.credentials.envVars` for the model key, `sandbox.network.strictAllowlist` and `sandbox.failIfUnavailable`. `blockReadsOutsideWorkingDirectories` leaves the shared temporary folders and the global git configuration readable to commands, so `sandbox.filesystem.denyRead` names both.
   - Codex: the profile Yoke already uses below YOLO (`PROFILE` in `src-tauri/src/adapters/codex.rs`), which reads only its folder. It denies every temporary folder, the session's own included, so guest sessions need a variant that allows that one. The variant also needs `shell_environment_policy` with `inherit = "none"` and the listed variables set: by [Codex's own default](https://learn.chatgpt.com/docs/config-file/config-reference.md), commands are given variables named KEY, SECRET or TOKEN. It must replace any policy in the Owner's own Codex configuration, whose `set` can hold a key; where it can't, the session doesn't start.
   - The runtimes' own tools can run outside these sandboxes, as their web tools do. So a guest session gets a short list of them, for files, search and commands, and every other one is off.
   - Of Yoke's own tools it gets `whoami`, `report` and `step` only. An agent it started, or a task it took, would run without these limits.
   - The session's temporary folder is outside the copy, so nothing in it is taken as work.
4. **Never at YOLO.** YOLO means no sandbox. A guest session has one at every level.

A runtime that can't do all four doesn't get guest sessions. The request waits for the Owner, and says why.

**It stays a guest session.** It is never raised to the Owner's access. The Owner's sessions take no invited person's message or steer, with one exception to be decided: an Admin, when the level `decide` returns for them and that agent is YOLO (section 7, question 1). The Owner's Approve lets a request run; it doesn't hand over keys. If the Owner wants it done with their own access, they ask for it themselves, in their own words.

**The Concierge** is asked most often and has the Owner's access. So an invited person's message to it, outside that same exception, is answered by a guest session with the Concierge's name and brief. It can read the project and file a task, as a step.

### Tried

Claude Code 2.1.358 and codex-cli 0.179.0 on macOS 27.3, with a throwaway home, planted fake secrets and a stand-in for the model:

| | Claude Code, as above | Codex, Yoke's profile |
|---|---|---|
| Read `gh`'s sign-in file | refused | refused |
| Read an SSH key, another project's `.env`, the project's real `.env` | refused | not tried |
| Reach a stand-in for the SSH agent's socket | refused | refused |
| Open a network connection | refused | refused |
| Read a key from the environment | refused | not passed on, with the variant's `inherit = "none"` |
| Read a file in `/private/tmp`, and `~/.gitconfig` | refused, once `denyRead` names them | not tried |
| Commit in the clone | works | didn't: Apple's `/usr/bin/git` couldn't find its developer tools |

The Codex column is one command at a time through `codex sandbox`, not a whole session. In a small test repository, the shallow clone left out a stash, another branch and a deleted file.

**Not tried:** the macOS Keychain. Claude Code's documentation says its sandbox [doesn't cover it](https://code.claude.com/docs/en/sandbox-reference), and Codex's doesn't mention it. `gh` can keep its token there. Slice 1 tests it on a throwaway keychain before anything ships.

### How strong this is

Anthropic says its sandbox ["isn't a security boundary"](https://code.claude.com/docs/en/sandboxing) against someone who chooses the commands. An invited person's words influence them. So this stops mistakes, casual misuse and most injected instructions, but not a determined attacker who was let in.

A real boundary is a **separate macOS user** for guest sessions: its own home, Keychain and processes. The [nodes design](2026-12-19-yoke-nodes-design.md) (section 9) reached the same conclusion. It needs an administrator's password once on each Mac, so it is a later step (section 7, question 2). Wrapping the whole agent in another sandbox doesn't work: macOS refuses one inside the other.

## 4. Steps that need a key

A guest session has a tool, `step`, on its own connection to the node. It asks; the node does the work with the Owner's sign-in, or doesn't. The agent never sees the key.

What the agent sends, one example of each step:

```json
{"step": "file_task", "title": "Invoice list ignores the date filter", "body": "…"}
{"step": "open_pr", "title": "Sort the invoice list by date", "body": "…"}
```

What the node answers, at once and again when the state changes:

```json
{"step": "open_pr", "id": "st-01MB3K", "state": "waiting", "why": "Waiting for Dana's approval", "commit": "9f1c2ab04d5e6f708192a3b4c5d6e7f801234567", "pr": null}
```

`state` is `done`, `waiting`, `replaced`, `declined` or `refused`. `commit` and `pr` are null where a step has none. Any other step is refused: there is no "run this command as the Owner".

- **`file_task`** goes by `decide`, as `Area::Act` at `low` risk.
- **`open_pr` always waits for the Owner,** at every level. It pushes to a branch the node names for this session, and opens its pull request or updates the one it opened. Once pushed, any changed file, a test included, can run in the repository's CI with its secrets. No rating the agent, the requester or a task's label gives can be trusted to say that is safe.
- **There is no `merge`.** Approving a pull request's opening doesn't approve merging it. The Owner's own agents can merge below the Owner's threshold without asking, so the node records which pull requests came from a guest session, and Yoke tells the Owner's agents, by number, that merging one needs the Owner's explicit OK for its current commit, whoever else asks. It says so wherever it states the merge policy, to swarm agents and other Macs too, and in the pull request's own text.

**Who asked isn't in the message.** The node knows it from the session it started. It calls `decide` for that person, with their role as it is now, when a step is asked for and just before doing it. `AnswerOnly` refuses the step, even one the Owner has approved. Any other answer lets an approved step go ahead, so a change between roles that may both ask doesn't void it. `open_pr` asks with `Area::Merge` and `high`, and waits even on `Allowed`.

**One commit, one approval.** When `open_pr` is asked for, the node saves the files as they are then and makes one commit of them. The Owner's approval and the push both use that commit and those words. A later edit needs a new step, which replaces one still waiting and closes its card. An Approve names the step's id, and is refused if that step was replaced. While a push is under way, a new `open_pr` saves its files at once, and is committed once the node knows how that push ended.

**The node takes files, not git data.** The guest can write anything in its copy's `.git`, so the node never runs git there or fetches from it. It pauses the session's processes, reads the working files into a repository only the node writes, commits there, and lets the session go on.

- It opens each folder and file from the one above it, never through a link, because a process the pause missed could swap one while it reads. If it can't confirm the pause, it refuses the step.
- It runs no filters or hooks, skips ignored files, and refuses a nested repository.
- The first commit goes on the one the clone started from, and each later one on the last the node knows it pushed for this session. If the branch holds anything else, the step is refused and says so; nothing is overwritten. It is refused too while the pull request is queued or set to merge by itself, or when the node can't tell, since the new commit could then land on the OK given to the old one. The node checks both when the step is asked for and again just before the push.

What the node gives the Owner's window for the card:

```json
{"id": "st-01MB3K", "step": "open_pr", "project": "proj-7", "agent": "Wren", "asked_by": {"id": "user_2abc", "name": "Priya"}, "title": "Sort the invoice list by date", "body": "…", "base": "4c1e…", "commit": "9f1c2ab04d5e6f708192a3b4c5d6e7f801234567", "pr": null, "files": [{"path": "src/invoices.ts", "change": "edited", "added": 12, "removed": 3}, {"path": "src/AGENTS.md", "change": "added", "added": 4, "removed": 0}], "warn": ["src/AGENTS.md"], "at": "2026-12-25T21:04:00Z"}
```

The window reads the changes themselves from the node by `id`. `pr` is the number when the step updates one. `change` is `added`, `edited`, `deleted` or `mode`; `added` and `removed` are null for a binary file. `warn` lists paths from `files`. A `file_task` card has the same fields, with `base` and `commit` null and `files` and `warn` empty.

Each step is a line in the project's audit log with who asked, who approved and its undo: close the task, or close the pull request and delete its branch. Stop ends the session and refuses waiting steps.

Screening a step's text for secrets and injected instructions belongs to the safe outputs work. Its check runs here, before the node acts.

## 5. What people see

- **The invited person**, when a step waits: "Waiting for Dana to approve opening a pull request." When it can't be done: "This needs Dana's own access. Ask Dana, or use your own agent", with the last part only for someone who can add one.
- **The Owner**, in the Inbox: "Priya's request wants to open a pull request: *Sort the invoice list by date*. 3 files. Approve or Deny." The card opens the changes, and says so when they touch CI, hooks or files that instruct agents, such as `AGENTS.md`.
- **On the agent's row:** "Working for Priya, without your logins".

Yoke never says an invited person "can't" get at the Owner's keys while section 3 is the only protection. It says these runs *start without* them, which is true.

Agents that still run in the swarm runtime have no guest sessions: `kitchen hire` takes no limits for one agent. For those, nothing changes, and Yoke never says they run without the Owner's logins.

## 6. Slices

Each needs the ones before it, except that 1 and 2 can go side by side. Routing is last, so no request meets a session that can't hand in its work.

1. **The guest launch.** A `guest` access in both adapters, with the clean start. Nothing uses it yet. Done when `yoke-adapter-check`, which runs daily against new versions, tries every row of section 2 with fakes on both runtimes, a key in the Owner's Codex configuration included, proves each is reachable without the limits first, and fails if one gets through or a runtime offers a tool that isn't on the list. On both, the agent must also edit a file, run a script, and write and read a temporary file from inside its limits. It also tries a commit and reports the result, which may be a no. The Keychain is one of the rows. **If the Keychain can be read, stop:** guest sessions then need the separate user first.
2. **The guest folder.** Make the clone, take its files as section 4 says, and remove it when the Owner discards it, or when its pull request has closed and no turn is running. A turn ending doesn't remove it. Done when tests show that the clone has no ignored file, stash, other branch or earlier version of a file, and shares no file with the Owner's repository; and that a planted hook, filter, `fsmonitor`, `alternates` file, link out of the folder and nested repository neither run nor bring anything in; nor does a folder that a process outside the pause swaps for a link while the files are being read.
3. **Steps.** `file_task` first, then `open_pr` with its Inbox card. Done when tests that start a guest session directly cover `open_pr` waiting at every level and for every role, a role lowered while an approved step waits, an edit after the step left out of what is pushed, a second `open_pr` while the first waits, while it is pushed and after, an Approve for a replaced step, a new step after a push that failed, an update to a pull request that is queued or set to merge by itself before the step or while it waits, the merge rule in what an Owner's agent at YOLO is told, an Admin's request to merge a guest's pull request included, someone else's commit on the branch, Stop, and an agent claiming to act for someone else.
4. **Routing.** An invited person's message or steer starts, or goes on with, their own guest session, and never enters another. `decide` is asked again just before a waiting message is delivered. Needs the request gate (#3010) and the planned separate sessions. Done when a test sends one from each role and finds no Owner session that received it, except as question 1 is answered; a guest session follows for an Admin held below YOLO, for an agent held below it, and for a level lowered while a message waits; a guest Concierge can't start an agent; and a steer that doesn't meet the exception gets its answer from a guest session. The words in section 5 land with it, and one line beside YOLO in Settings: "At YOLO, an agent does what an Admin asks on your own logins. A swarm agent uses them for every request that reaches it, at any level." (It changes with the answer to question 1.) The agent's row says "without your logins" only for a guest session.

**Measure before slice 1:** go through the last 50 requests invited people made in a real project, and count those a guest session couldn't finish with these steps, such as ones that need packages. If it is more than half, come back to this design first.

### Known limits

- **No packages.** Installed ones, such as `node_modules`, are files git ignores, so they aren't in the clone, and the network is off. An agent that can't run a project's tests says so. The pull request's CI runs them, but the agent isn't told the result, so a person has to pass it on. Allowing chosen package hosts is a possible later step, and is left out until the count above shows it is needed.
- **Text still travels.** An Owner's agent that later reads a guest's branch, task or report reads an invited person's influence with the Owner's access. Safe outputs is the answer to that, not this.
- **What git tracks is readable.** A key in a file that is committed now is in the clone.
- **Someone else's push ends the updates.** After it, this session can't change its pull request. The person asks again, and a new session starts from the branch as it is now and opens a second pull request, whose text names the one it replaces. The Owner closes the first.
- **The merge rule is words.** The Owner's agents are told not to merge a guest's pull request, but nothing stops one, and an agent in the middle of a turn hears it only from the pull request's text. A check at the merge itself belongs with the approvals tied to one exact action that the autonomy work plans.
- **The card's warning can miss a file.** Approving is a review of the change, as for any outside contributor's.
- **No history.** The agent can't read earlier commits. If the count above shows that matters, the node can answer questions about history as another step.

## 7. Proposed defaults, awaiting DROdio

None of these is approved yet.

1. **Does an Admin at YOLO work in the Owner's own sessions?** Today, at YOLO, their request goes through without an Approve and their pull requests follow the Owner's merge threshold, which DROdio asked for. The agent is still told that anything destructive, or that uses credentials or reaches outside the project, needs the Owner's OK. Proposed: keep that as it is, and say in Settings that it runs on the Owner's logins. Everyone else gets a guest session, and so does an Admin whenever `decide` gives a lower level for them and that agent. Or: a guest session for Admins too, so their pull requests wait for the Owner again.
2. **Is the vendors' sandbox enough to start with?** Proposed: yes, worded as in section 5, with a separate macOS user as the next step. Or: build nothing until the separate user exists, which asks for an administrator's password on each Mac.
3. **Does Approve ever lend the Owner's access?** Proposed: no, it lets the request run without it. Or: a second button, *Run with my access*, for one request.
4. **Does a guest session's pull request always wait for the Owner?** Proposed: yes, with one key to approve it. Or: at YOLO it goes ahead, which gives anyone let in a way to run code in the project's CI unseen.
