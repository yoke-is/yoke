# Take over an agent's branch, and hand it back

Status: design reviewed, choices decided (section 10). No code yet.

An agent is most of the way through a task, and a person would rather finish a part by hand than describe it. Today they find the folder themselves, hope the agent has stopped, and tell it afterwards what changed. This design makes that two presses: **Take over**, which stops the agent and opens a private copy of its work in the person's editor, and **Hand back**, which gives the agent exactly what they changed. The two never work in one folder.

## 1. What others do, and what is missing here

- **Sculptor's Pairing Mode** brings an agent's work into the person's own checkout, and offers to stash what they had there ([changelog](https://docs.imbue.com/additional-resources/changelog)). Its agents work in isolated copies, so something has to be synced.
- **Cursor from Linear** lets a person take the work over in the Cursor app ([Linear's changelog](https://linear.app/changelog/2025-08-21-cursor-agent)). A user reports that such an agent couldn't be moved to their machine: they checked out its branch and started a new agent, without the old one's conversation ([forum](https://forum.cursor.com/t/cloud-origin-agents-have-no-move-to-machine-option-in-agents-window-glass-cant-hand-off-to-local/162470)).
- **Claude Code** brings a cloud session to the terminal, and not back ([docs](https://code.claude.com/docs/en/claude-code-on-the-web)).

Each serves its own agents. Yoke adds what works across vendors: the agent is really stopped, nobody else picks the task up meanwhile, and the same agent goes on from the person's edits with its conversation kept.

| Need | Today |
|---|---|
| Stop an agent in the middle of a turn | **Built.** A typed line or an interrupt (`steer` and `interrupt_cook` in `chat.rs`) |
| Keep the agent's conversation | **Built.** Its session stays open while the person works |
| Know which folder and branch a task is in | **Missing** |
| Keep an agent out of a folder | **Missing,** and macOS can't do it for every agent (section 3) |
| Open a folder in an editor | **Missing.** `desktop.rs` only shows a file in Finder |
| Tell the agent what a person changed | **Missing** |

## 2. What was tried

On git, in throwaway repos:

| Question | Result |
|---|---|
| Can the person check the agent's branch out in their own folder? | No: "'task' is already used by worktree at …" |
| Is plain `git status` or `git add` safe in an agent's folder? | **No.** Both ran a program the folder's own git settings named |
| Can Yoke take the work without running those? | Yes, from a repo of its own (section 7): in 31 traced rounds with a planted file monitor, filter and hooks, none ran. In one earlier run without the trace the monitor ran once, not explained, so slice 1 repeats the trace. A repo nested in the folder did run its own monitor, so such a folder is refused |
| Does an agent that keeps writing reach the person's copy? | No. Its late edit and late file stayed in its own folder |
| Can the agent take the person's work in? | Yes. Their commit and uncommitted edits arrived, the edits still uncommitted, and the agent's late write was kept. Where both had changed a line, git refused and changed nothing |
| What does a copy cost? | Files are cloned, not duplicated: 0.1 s for a 19 MB worktree with 94 files. Larger ones weren't timed |
| Can Yoke see what still runs in the folder? | Yes, by each process's working folder (`lsof -d cwd`). One that only writes there isn't seen |

On one swarm of 23 agents, on 2026-12-25: all 23 are registered at the project's main folder. Of the 20 with a transcript to read, 14 were last working in a worktree, and 18 had used at least one recently, up to 11 each. The repo had 812 worktrees. So **Yoke can't work out the folder; the agent has to say it.**

## 3. The person gets a private copy

A turn that has ended doesn't prove that nothing writes to the folder any more: a process the agent left behind may, and so may the agent's next task. So the person never works there. Yoke copies the folder to `takeovers/ID/work` in its own folder on that Mac, and opens the copy. No agent is given that path: not the one that had the task, not any other. The agent's folder stays the agent's.

The copy has everything in it: uncommitted edits, built output, installed packages. Three things differ. It has a git repo of its own, on a branch of the same name, with the project's address as its remote. What was staged shows as changed, not staged. And a link that leads out of the folder is left out and named on the card, since writing through it would reach a shared place. Built output that remembers the old path may need building again.

| Other way | Why not |
|---|---|
| Work in the agent's own folder | Nothing can prove that every writer has stopped |
| Block agents from writing there | macOS refuses a sandbox inside a different sandbox, so a block around every agent breaks the ones Codex and Claude Code make themselves (section 9 of the nodes design, `2026-12-19-yoke-nodes-design.md`) |
| Check the branch out in the person's folder | Git refuses, the person's own work is in the way, and uncommitted edits stay behind |
| Keep two folders in sync | Two writers and conflicts. Here work crosses twice, once each way, when a person presses a button |
| Push the branch and pull it elsewhere | Right for a person on another Mac with no way in. Left for later (section 9) |

**What this doesn't do.** An agent at full autonomy runs as the same Mac user, so it could find the copy and write to it, as it could to any file of the person's. An agent held to its own folder by its sandbox can't. Full separation needs a Mac user per agent, which is the nodes design's subject. The first time, the card says this in one line.

## 4. Take over

The button is on a task that an agent has in progress, on the Board and on the agent's row. One press starts these steps, and the card shows each:

1. **Hold.** Yoke writes the record in section 6, with who had the task and the tickets the agent has. From here on Yoke sends no work on this task.
2. **Ask.** The agent gets one typed line: "Dana is taking over task-ab12. Stop at the next safe point. Don't commit, push or open a PR for it. Stop anything you left running in its folder. Then run `yoke-handover CODE` in that folder and end your turn." It is typed, not queued: a ticket would arrive only after the turn it should stop.
3. **Say where.** `yoke-handover` writes the answer below.
4. **Check.** The folder must be a worktree of this project's repo, not the project's main folder, on a branch that isn't the default one, at the commit named, with no repo nested in it. Otherwise nothing is copied, and the card says what is wrong.
5. **Wait** until the agent's turn is seen to have ended and nothing is seen running in the folder. What still runs is named on the card. There is no way past this step but Cancel.
6. **Assign** the task to Dana, so it isn't offered to anyone else.
7. **Copy,** and save the starting point (section 6). If any file's size or time in the folder changed while it was copied, Yoke copies again; after three tries it says so and stays Taking over.
8. **Open** the copy in the editor (section 7).

It says **Taking over** until step 7 is done and only then **With Dana**. The agent is free for other tasks meanwhile: only this task is held.

**The answer.** `yoke-handover`, run by the agent, writes `~/.yoke/outbox/PROJECT/handover-ID.json`: a temporary file first, then a rename. Chat reads only `.md` files there, so it is never posted. The one reader is Take over, step 4, on the Owner's Mac, which moves it to `sent/`.

```json
{"v": 1, "id": "K7", "code": "b1f0c2d49a7e4c5f8d3e6a90517c2b84", "task": "task-ab12", "folder": "/Users/dana/yoke-ab12", "branch": "export-file", "commit": "5f0c1d2e3b4a59687786950a1b2c3d4e5f607182", "at": 1798225260000}
```

Every field is required, and one that is unknown, missing or doesn't match the open record refuses the whole answer. `code` is 128 random bits, typed only into the asked agent. It shows who could read the line, not who wrote the file. So the answer decides one thing: which worktree of this project is copied. It never stands for the agent having stopped, for the person's yes to open an editor, or for a hand back.

| If | Then |
|---|---|
| The agent is at a question | Nothing is typed, since a line could answer it. The card shows the question first |
| Enter failed, or the call did | "Typed, not entered" or "Not known", with a link to its screen. Never typed again by itself |
| It doesn't stop within 5 minutes | The card offers the interrupt Yoke already has. If the turn ends with no answer to the code, it asks the person for the folder, and step 4 checks it the same way |
| Its Mac doesn't answer | It stays Taking over: "Can't tell whether finch has stopped" |
| The task has an open PR that is queued or set to merge | Said before the first step: "#12 will merge without your edits." Two buttons: Take it out of the queue and take over, or Cancel |
| The agent has gone | Steps 2 and 3 are skipped, and the person picks the folder. Step 5 still looks for what runs there |
| The folder uses a git filter (Git LFS is the usual case) | Take over isn't offered, since the saves would be wrong. Slice 1's Open a copy still is |
| The agent's sandbox can't read Yoke's folder | Take over isn't offered, since it couldn't take the work back |

**Nothing else may restart the task.** Yoke repeats an interrupted ticket after a usage limit (`limit_move.rs`) and sends an unanswered message again (`waiting.rs`). Both ask the same question first: "may Yoke send this ticket?" The answer is no while its full ticket id is in the `tickets` of an open record. Those are all the tickets the agent had when the hold began: a ticket has no field for its task, so Yoke holds each rather than guess. Newer tickets go as usual, so the agent can do other work. When an agent is replaced, the move log says who follows it, and the record follows too. The shared-plan design (yoke-is/yoke#3224) needs the same check, so there is one, built in slice 2.

**Cancel** is offered at every step up to With Dana, after the task is assigned too. The task goes back to who had it first, in every case. How it ends depends on what the agent may have read:

- **The line was never typed** (`told` is `no`): nothing is sent, and no receipt is waited for. Yoke records `cancelling`, puts the task back if it was assigned to Dana, records `cancelled`, and the hold ends.
- **The line was entered, or may have been** (typed but not entered counts): the agent is told to go on, by steps 2 to 5 of section 5. The save in step 1 is skipped. The hold ends as it does there.

A copy already made is deleted, as nobody has worked in it. A quit in `cancelling` goes on from there: Yoke reads who has the task, puts it back if it is still Dana's, and closes. If the tracker can't be read or written, it stays `cancelling`, the hold stands, and the card says so. A Stop doesn't hold this up, since nothing goes to an agent, and the tickets let go wait for the Stop like any other.

## 5. Hand back

The button takes the place of Take over. It first shows what will be sent: the commits since the starting point, the files changed and not committed, and a box for a note. Then:

1. **Save** the copy (section 6). If it changed after the preview, the preview is shown again.
2. **Record** the state `returning`, with the whole ticket.
3. **Assign** the task to who had it before. If that fails, nothing is sent and the card says so. If somebody changed the assignment meanwhile, theirs stands, and the card asks who gets the work.
4. **Send** the agent a ticket: "Dana hands task-ab12 back. Your folder is as you left it. Their work is in REPO: `start`, `back-head` for their 2 commits (…), and `back`, which adds 3 files they left uncommitted (…). Bring it into your folder and keep those uncommitted. Where you both changed something, keep theirs and ask. Their note: …"
5. **Release** the hold once kitchen has given the ticket an id. The tickets in the record are then let go, all of them, after this one. None is dropped for what its text says: one that names this task may ask for other work too. One that Yoke does send again starts with a line of Yoke's: "K7 replaces what this says about task-ab12. Do the rest." After Cancel there is no such line, as the work goes on as it was.

So the agent never goes on while the task is still Dana's, and no older work gets in before the hand back: the hold is Yoke's record, not the assignment, and it lasts through step 5.

| If this happens before step 5 | Then |
|---|---|
| Yoke quits | It goes on from the recorded step. If a send was under way, it looks for a ticket with exactly the recorded text among those the swarm lists (`status --full`). Found: done. Not found, or unreadable: "Not known whether finch has it", with **Send again** and **It has it**. It never sends again by itself |
| Everything is stopped | It waits. On resuming it compares the copy with the save first, and if Dana has edited since, shows the preview again |
| The agent is replaced, or moved to another login | The task and the ticket go to its replacement, if the first ticket isn't known to have gone |
| There is no agent left | The task goes back to open, with a comment that Dana worked on it and that Yoke has their work. Whoever claims it is sent the ticket, and the hold lasts until then |

- **Uncommitted edits stay uncommitted.** Yoke doesn't commit in the person's name on any branch. The agent commits them with its own work, and says in the message which part was Dana's.
- **Nothing changed** is fine: the ticket says so, and the agent goes on.
- **The branch or folder is not what it was** (the copy is on another branch, or its commit doesn't descend from the starting one): the card says so, and the ticket names both commits. Yoke doesn't repair it.
- **I'll finish it** is the other choice: the task stays Dana's, who goes on in the copy, and the agent is told it is done with it, by a ticket that ends the hold as in step 5.
- **Where it goes.** The commits, file names, note and path go to that agent, and so to the company whose model it runs on, like any ticket. The comment on the task may be synced to everyone in the project, so it has no path, file name or note in it. With slice 4, the copy and its saves stay on the Mac the agent is on, and only the ticket and the record cross.

A task that has been with a person for a day shows how long, and asks once in their Inbox. It is never handed back by itself: they may be in the middle of an edit.

## 6. Undo and the log

Each save is a commit in `takeovers/ID/saves.git`, a repo Yoke makes for this one takeover: `start` and `back`. It holds what is tracked, uncommitted or new, and not what `.gitignore` leaves out. Nothing is written to the project's repo or the agent's folder. It all stays on that Mac.

**Deleting.** Saves and copy go 30 days after the hand back. A copy that has changed since its last save is kept, and Yoke asks once. Work that was never handed back is never deleted by itself, and that includes work kept with I'll finish it: its copy and saves stay until the person presses **Delete copy** on the task.

| Action | Undo |
|---|---|
| Take over | Hand back with no changes |
| Hand back | Take over again: the agent is asked to stop, as in section 4 |
| Edits, by either side | **See what changed** compares any two of: start, back, and the copy now. Putting files back is the person's own step, in their editor. Yoke never overwrites a folder someone may be working in |

`takeovers.jsonl`, in Yoke's folder on the Owner's Mac, gets a line at each step, written before the step is taken, so a quit goes on from the last one. The last line for an id is its state: `asking`, `taking`, `with_person`, `returning`, `cancelling`, and at the end `closed` or `cancelled`. `told` is `no`, `typed`, `entered` or `unknown`; `unknown` is written before typing starts, so `no` is certain. After a quit in the middle of typing it reads "Not known", and the line isn't typed twice. With the person:

```json
{"v": 1, "id": "K7", "project": "p1", "task": "task-ab12", "agent": "finch", "tickets": ["3f9a61c0d2e84b7795a1c6e0f4b82d13"], "had_it": "finch", "by": {"host": true, "name": "Dana"}, "at": 1798225200000, "state": "with_person", "told": "entered", "from": "/Users/dana/yoke-ab12", "branch": "export-file", "start": {"head": "5f0c…", "save": "91ab…"}, "back": null, "return": null}
```

Handing back, after a quit in the middle of the send. The hold still stands:

```json
{"v": 1, "id": "K7", "project": "p1", "task": "task-ab12", "agent": "finch", "tickets": ["3f9a61c0d2e84b7795a1c6e0f4b82d13"], "had_it": "finch", "by": {"host": true, "name": "Dana"}, "at": 1798228800000, "state": "returning", "told": "entered", "from": "/Users/dana/yoke-ab12", "branch": "export-file", "start": {"head": "5f0c…", "save": "91ab…"}, "back": {"head": "77d0…", "save": "c3e4…"}, "return": {"to": "finch", "assigned": true, "body": "K7: Dana hands task-ab12 back. …", "sent": "unknown", "ticket": null}}
```

`sent` is `no`, `unknown` or `yes`. Only `yes` has a `ticket`, and only `yes`, or the person's **It has it**, turns `returning` into `closed`. `cancelled` needs neither, since nothing was sent.

**Stop.** Nothing is typed or sent while everything is stopped. Take over and Hand back wait at the step they are at, and say so. A folder already open stays the person's.

## 7. Safety

An agent chose everything in that folder. Two things follow.

**Yoke's git runs nothing that folder names.**

- It checks the folder by reading text: the `.git` file, the folder that names, and the link back from there. No git command is run in it.
- Every git command runs in `saves.git`, with the person's and the Mac's git settings switched off, so the only settings are Yoke's own. It fetches the branch from the project's repo by path, and reads files from the copy, never from the agent's folder.
- That fetch has a reading end, `git upload-pack`, which does open the project's repo and its settings. The one program it can be told to run (`uploadpack.packObjectsHook`) git takes only from the person's or the Mac's settings ([docs](https://git-scm.com/docs/git-config#Documentation/git-config.txt-uploadpackpackObjectsHook)), which are off. A project repo that borrows another's objects is refused, as `wip.rs` does.
- What Yoke reads this way is data: a hook, filter or monitor named in the folder has no meaning in `saves.git`. A nested repo would bring its own settings in, so it is looked for by name, as text, and refused.
- The same goes for the hand back: the person's own repo in the copy is fetched from, not run in. The agent does the bringing in, in its own folder, with its own permissions.

`Wip::git` in `yoked/wip.rs` isn't this boundary: it runs ordinary git in the folder it is given, and only its settings about prompts are special. What carries over from there is the pattern of a repo Yoke owns.

**The editor may run what the folder names.** A `.vscode/tasks.json` can start a program when the folder opens, with everything the person may do. VS Code asks whether to trust a new folder, but not one inside a folder already trusted ([docs](https://code.visualstudio.com/docs/editing/workspaces/workspace-trust)); Cursor is reported to ship with that off ([CSO](https://www.csoonline.com/article/4054796/cursors-autorun-lets-hackers-execute-arbitrary-code.html)). An agent already running as this Mac user at full autonomy gains nothing by that. For one held to less, for a branch with an invited person's work in it, and whenever Yoke can't tell, opening the copy would be a way out. For those the card asks **every time**, before the editor starts: "This opens finch's files with your permissions. Your editor may run programs they name." The buttons are **Open** and **Show in Finder**. Only a press in the Owner's window counts.

Changed editor files (`.vscode/`, `.cursor/`, `.zed/`, `.idea/`, `.envrc`, `.devcontainer/`, `*.code-workspace`) are listed there as information. The list can't be complete, so an empty one never skips the question.

**Whose answer is it?** Any agent that can write to the outbox could answer another's code. At worst the person gets a copy of another worktree of the same project, with its name and branch on the card before it opens. Nothing else rests on the answer (section 4).

**Who may.** Only the Owner, in their own window, at first: it copies a folder on their Mac and steers their agent.

## 8. The editor

- Yoke lists the editors it knows that are installed: VS Code, Cursor, Zed, Xcode, Windsurf, Sublime Text and the JetBrains ones. The first time, the person picks one. It is kept in Settings, with "Terminal" and "Finder" always offered.
- It opens with `/usr/bin/open -a APP FOLDER`, as `desktop.rs` opens apps. The folder is an argument, never part of a shell line.
- **An agent on the Owner's other Mac:** the folder is there. VS Code and Cursor can open it over SSH with their Remote SSH extension. Only VS Code's documentation was read, and nothing was run, so slice 4 starts by trying it. Until then, Take over isn't offered for an agent there.

## 9. Slices

They land in this order. Each needs the ones it names, and can be used without the ones after it.

1. **Open a copy.** Needs nothing. `yoke-handover` and its check, the copy, Yoke's git boundary, the editor's question, and deleting a copy 30 days after its last change, asking first if it was edited. The line typed asks only for the folder, so the agent isn't stopped, and the card says "A copy from 3:04 PM. finch is still working, and your edits here won't reach it." Done when:
   - an answer is refused for each of: a wrong code, a missing field, an unknown field, another repo's folder, the main folder, the default branch, a commit that isn't the branch's, a nested repo;
   - with a monitor, filter and hooks planted, the check, the copy and the save run none of them in 25 traced rounds;
   - a write to the agent's folder after the copy doesn't show in it, and links that lead out are left out and named;
   - for an agent held to less, and for one Yoke can't tell about, no editor starts without the press, with an empty list too.
2. **Take over and Hand back**, on this Mac, for the Owner. Needs 1. The one check on tickets Yoke sends again lands here, in both places that send; #3224 uses it. Deleting the saves lands here, with the saves. Done when:
   - each row of the tables in sections 4 and 5 is shown;
   - the card never says With Dana while the agent is working, can't be read, or something is seen running in its folder;
   - with a process left behind that keeps writing to the agent's folder unseen, nothing of it reaches the copy;
   - Cancel at each step, after Assign too, puts the task back with who had it before the agent is told anything; right after Hold, with no copy and nothing typed, it ends `cancelled` with nothing sent, also after a quit or a Stop in the middle, and an interrupted ticket is then sent again as usual;
   - with a quit, a Stop and a replaced agent at each step of the hand back, the agent gets one ticket or the card says "Not known", and no ticket in the record goes first;
   - an interrupted "Finish task-ab12, then do task-cd34" goes again after the hand back, whole, with Yoke's line on top;
   - the agent's next turn has the person's commits and uncommitted files, and its own late write;
   - saves and copy go 30 days after the hand back and not before, an edited copy isn't deleted without asking, and one kept with I'll finish it is still there after 31 days.
3. **See what changed, and the one-day question.** Needs 2. Done when any two of start, back and the copy now can be compared, and a task with a person for 24 hours asks once in their Inbox: not at 23 hours, not twice, not again after a restart, and not once it is handed back.
4. **The Owner's other Macs**, over the SSH connection there is. Needs 2. Done when, from one Mac, a task on another is taken over, edited in VS Code over Remote SSH and handed back; the files stay on the Mac the agent is on; and with the connection cut at each step, the card says what isn't known and nothing is sent twice. If VS Code can't open the copy that way, this slice stops there.

Left for later, each with its own design: an invited person taking over on their own Mac, which needs their own access to the repo and the branch pushed; and an agent that Yoke's node runs, whose folder the node already knows.

**When to stop.** After slice 1, count for two weeks how often a copy is opened from Yoke. Under five times: don't build 3 and 4.

## 10. Decided

Decided by the lead on 2026-12-26, under the standing rule that product choices like these are the lead's. DROdio wasn't asked.

1. **Who may take over?** The Owner alone, at first. Not chosen: invited Admins too, once section 9's later design exists.
2. **What happens to uncommitted edits at Hand back?** They stay uncommitted, and the agent is told which files they are. Not chosen: Yoke commits them on the branch in the person's name first, which keeps whose work it was clearer, but makes a commit they didn't write a message for.
3. **When the task's PR is already in the merge queue?** Yoke asks before taking it out, as in section 4. Not chosen: always take it out, which loses its place even when the person only wanted to look.

Two limits stand with these: the person works in a copy, so some built output may need building again, and an agent at full autonomy could still find that copy and write to it (both in section 3).
