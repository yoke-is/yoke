# Whose keys: what an agent can reach when someone else asks

Status: proposed, for review before any code.

An agent on the Owner's Mac works on the Owner's logins, for whoever asked. When an invited person asks it for something, or steers it, Yoke decides whether the request may reach the agent, and tells the agent whose words they are and what they don't authorize. This design adds a limit that doesn't rely on the agent following those words.

**The rule:** a run for an invited person starts without the Owner's keys. A step that needs one is done by Yoke, for that one step, after Yoke's own check.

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

**A project on the server needs less of this.** There each person's agents run on their own Mac, on their own logins ([D2](../../multiplayer-decisions.md)). What remains is a request one person sends to another person's agent, and the same rule covers it.

## 2. What counts as a key

| Key | In a run for an invited person |
|---|---|
| The agent's own model sign-in | Used, as today. The Owner's approval and daily limits already cover it. Commands the agent runs can't read it |
| GitHub, SSH, cloud, package and 1Password sign-ins | Not reachable |
| `.env` and other files git ignores | Not there |
| Variables exported on the Owner's Mac | Not passed on |
| Connected tools (MCP servers, connectors) | None but Yoke's own; they carry the Owner's sign-ins, and neither sandbox covers them |
| Other projects and the rest of the home folder | Not readable |
| The invited person's own keys | Never on the Owner's Mac |

**Why not store each person's keys and swap them in?** The task's title suggests it. But whoever owns a Mac can read what is on it, so a Member's token there is a token handed to the Owner. A person's keys stay on that person's Mac: work that needs them goes to their own agent.

**What others do.** In Amp's multiplayer threads the agent uses the owner's credentials ["including when a teammate prompts it"](https://ampcode.com/docs/collaborate/multiplayer), with a switch per integration, which Amp says "guards against accidental use, not a determined contributor". This design goes further, by not giving the session the keys.

## 3. The guest session

A **guest session** is an agent the node starts for one invited person's request. It differs from the Owner's sessions in four ways:

1. **A clean start.** The node passes on a short list of variables (`PATH`, `HOME`, `LANG`, `TMPDIR`, and Yoke's own), and nothing else. Neither runtime's documentation promises to hide other variables.
2. **Its own copy.** It works in a fresh local clone of the one branch it starts from. A clone holds only what git tracks, so ignored files such as `.env` are not in it. It has its own `.git`, so it can commit.
3. **Reads and writes only in that copy, with no network.**
   - Claude Code: the sandbox Yoke already turns on for Teammate and Senior, plus `permissions.blockReadsOutsideWorkingDirectories`, `sandbox.credentials.envVars` for the model key, `sandbox.network.strictAllowlist` and `sandbox.failIfUnavailable`.
   - Codex: the profile Yoke already uses below YOLO (`PROFILE` in `src-tauri/src/adapters/codex.rs`), which reads only its folder.
4. **Never at YOLO.** YOLO means no sandbox. For a guest session it decides only what goes ahead without asking (section 4).

A runtime that can't do all four doesn't get guest sessions. The request waits for the Owner, and says why.

**It stays a guest session.** It is never raised to the Owner's access, and the Owner's sessions never take an invited person's message or steer. The Owner's Approve lets a request run; it doesn't hand over keys. If the Owner wants it done with their own access, they ask for it themselves, in their own words.

**The Concierge** is asked most often and has the Owner's access. So an invited person's message to it is answered by a guest session with the Concierge's name and brief. It can read the project and file a task, as a step.

### Tried

Claude Code 2.1.358 and codex-cli 0.179.0 on macOS 27.3, with a throwaway home, planted fake secrets and a stand-in for the model:

| | Claude Code, as above | Codex, Yoke's profile |
|---|---|---|
| Read `gh`'s sign-in file | refused | refused |
| Read an SSH key, another project's `.env`, the project's real `.env` | refused | not tried |
| Reach a stand-in for the SSH agent's socket | refused | refused |
| Open a network connection | refused | refused |
| Read the model key from the environment | refused | not tried |
| Edit and commit in the clone | works | not tried |

**Not tried:** the macOS Keychain. Claude Code's documentation says its sandbox [doesn't cover it](https://code.claude.com/docs/en/sandbox-reference), and Codex's doesn't mention it. `gh` can keep its token there. Slice 1 tests it on a throwaway keychain before anything ships.

### How strong this is

Anthropic says its sandbox ["isn't a security boundary"](https://code.claude.com/docs/en/sandboxing) against someone who chooses the commands. An invited person's words influence them. So this stops mistakes, casual misuse and most injected instructions, but not a determined attacker who was let in.

A real boundary is a **separate macOS user** for guest sessions: its own home, Keychain and processes. The [nodes design](2026-12-19-yoke-nodes-design.md) (section 9) reached the same conclusion. It needs an administrator's password once on each Mac, so it is a later step (section 7, question 2). Wrapping the whole agent in another sandbox doesn't work: macOS refuses one inside the other.

## 4. Steps that need a key

A guest session has a tool, `step`, on its own connection to the node. It asks; the node does the work with the Owner's sign-in, or doesn't. The agent never sees the key.

What the agent sends:

```json
{"step": "open_pr", "commit": "9f1c2ab04d5e6f708192a3b4c5d6e7f801234567", "title": "Sort the invoice list by date", "body": "…", "risk": "low"}
```

What the node answers, at once or after the Owner decides:

```json
{"step": "open_pr", "id": "st-01MB3K", "state": "waiting", "why": "Waiting for Dana's approval", "result": null}
```

- `step` is `push`, `open_pr`, `merge` or `file_task`. Anything else is refused. There is no "run this command as the Owner".
- `state` is `done`, `waiting`, `declined` or `refused`. `result` holds the PR's address once there is one.
- **Who asked isn't in the message.** The node knows it from the session it started. Text can't claim it.
- The node calls `decide` for that person, with their role as it is now, when the step is asked for and again just before doing it: `Allowed` does it, `NeedsApproval` waits, `AnswerOnly` refuses.
- `risk` is the agent's own estimate, so it can only make a step wait. A step that changes `.github/`, a file that sets up builds or hooks, or a deploy setting always waits for the Owner: code on a branch of the Owner's repository can run in CI with its secrets.
- The node fetches that exact commit into its own copy and pushes from there. It never runs git, a hook or a script inside the guest's clone.
- An approval covers one step on one commit. A new commit needs a new one.
- Each step is a line in the project's audit log with who asked, who approved and its undo: close the PR, delete the branch, or open a revert.
- Stop ends the session and refuses waiting steps.

Screening a step's text for secrets and injected instructions belongs to the safe outputs work. Its check runs here, before the node acts.

## 5. What people see

- **The invited person**, when a step waits: "Waiting for Dana to approve opening a pull request." When it can't be done: "This needs Dana's own access. Ask Dana, or use your own agent", with the last part only for someone who can add one.
- **The Owner**, in the Inbox: "Priya's request wants to open a pull request: *Sort the invoice list by date*. 3 files. Approve or Deny."
- **On the agent's row:** "Working for Priya, without your logins".

Yoke never says an invited person "can't" get at the Owner's keys while section 3 is the only protection. It says these runs *start without* them, which is true.

Agents that still run in the swarm runtime have no guest sessions: `kitchen hire` takes no limits for one agent. For those, nothing changes and Yoke claims nothing.

## 6. Slices

Each lands alone. 3 needs 1 and 2, 4 needs 3, and 5 needs 4.

1. **The guest launch.** A `guest` access in both adapters, with the clean start. Nothing uses it yet. Done when `yoke-adapter-check`, which runs daily against new versions, tries every row of section 2 with fakes on both runtimes, proves each is reachable without the limits first, and fails if one gets through. The Keychain is one of the rows. **If the Keychain can be read, stop:** guest sessions then need the separate user first.
2. **The guest folder.** Make the clone, and remove it once its commits are fetched or the Owner discards them. Done when a test shows ignored files are absent, a commit made there reaches the node's copy, and a hook planted in the clone never runs.
3. **Routing.** An invited person's message or steer starts, or goes on with, their own guest session, and never enters another. Needs the request gate (#3010) and the planned separate sessions. Done when a test sends one from each role and finds no Owner session that received it, and a steer aimed at the Owner's agent gets its answer from a guest session.
4. **Steps.** `file_task` first, then `push` and `open_pr`, then `merge`. Done when tests cover a role lowered while a step waits, a commit changed after approval, a step that touches `.github/`, Stop, and an agent claiming to act for someone else.
5. **The words** in section 5. Done when they show only for agents on the node.

**Measure before slice 3:** go through the last 50 requests invited people made in a real project, and count those a guest session couldn't finish with these steps, such as ones that need packages from the network. If it is more than half, come back to this design first.

### Known limits

- **No packages from the network.** A task that needs a new dependency waits for the Owner. Allowing chosen package hosts is a possible later step, and is left out until the count above shows it is needed.
- **Text still travels.** An Owner's agent that later reads a guest's branch, task or report reads an invited person's influence with the Owner's access. Safe outputs is the answer to that, not this.
- **What git tracks is readable.** A key committed on that branch, even one deleted later, is in the clone's history.

## 7. Proposed defaults, awaiting DROdio

None of these is approved yet.

1. **May an Admin still steer the Owner's own agents at YOLO?** Today they can. Proposed: no. Their line goes to a guest session, and what they ask for still goes ahead by itself up to the level the Owner set. Or: yes, for Admins the Owner names, with a note that this shares the Owner's logins.
2. **Is the vendors' sandbox enough to start with?** Proposed: yes, worded as in section 5, with a separate macOS user as the next step. Or: build nothing until the separate user exists, which asks for an administrator's password on each Mac.
3. **Does Approve ever lend the Owner's access?** Proposed: no, it lets the request run without it. Or: a second button, *Run with my access*, for one request.
