# Take over an agent's branch, and hand it back

Status: proposed, for review before any code.

An agent is most of the way through a task, and a person would rather finish a part by hand than describe it. Today they find the folder themselves, hope the agent has stopped, and tell it afterwards what changed. This design makes that two presses: **Take over**, which stops the agent and opens its work in the person's editor, and **Hand back**, which tells the agent exactly what they changed.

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
| Open a folder in an editor | **Missing.** `desktop.rs` only shows a file in Finder |
| Tell the agent what a person changed | **Missing** |

## 2. What was tried

On git, in a throwaway repo:

| Question | Result |
|---|---|
| Can the person check the agent's branch out in their own folder? | No: "'task' is already used by worktree at …" |
| Can uncommitted and new files be saved without touching the folder? | Yes. A second index and `git commit-tree`, kept under a private ref: status, `HEAD` and index unchanged, ignored files left out, and a normal push of the branch doesn't send it |
| Is plain `git status` or `git add` safe in an agent's folder? | **No.** Both ran a program the folder's own git settings named |
| Can Yoke see what still runs in the folder? | Yes, by each process's working folder (`lsof -d cwd`). One that only writes there isn't seen |

On one swarm of 23 agents, on 2026-12-25: all 23 are registered at the project's main folder. Of the 20 with a transcript to read, 14 were last working in a worktree, and 18 had used at least one recently, up to 11 each. The repo had 812 worktrees. So **Yoke can't work out the folder; the agent has to say it.**

## 3. The person works in the agent's own folder

No copy and no sync. The agent has stopped, so its worktree is free, and everything is there: uncommitted edits, built output, installed packages.

| Other way | Why not |
|---|---|
| Check the branch out in the person's folder | Git refuses, the person's own work is in the way, and uncommitted edits stay behind |
| Sync two folders both ways | Two writers and conflicts, to solve a problem that a stopped agent doesn't have |
| Push the branch and pull it elsewhere | Right for a person on another Mac with no way in. Left for later (section 9) |

## 4. Take over

The button is on a task that an agent has in progress, on the Board and on the agent's row. One press starts these steps, and the card shows each:

1. **Ask.** The agent gets one typed line: "Dana is taking over task-ab12. Stop at the next safe point. Don't commit, push or open a PR for it. Stop anything you left running in its folder. Then run `yoke-handover K7` in that folder and end your turn." It is typed, not queued: a ticket would arrive only after the turn it should stop.
2. **Say where.** `yoke-handover` writes the folder, branch and commit to the project's outbox, under the code from the line. Yoke takes only an answer with the open code, from that agent.
3. **Check.** The folder must be a worktree of this project's repo (the same git folder), not the project's main folder, on a branch that isn't the default one, at the commit named. Otherwise nothing is opened, and the card says what is wrong.
4. **Wait** until the agent's turn is seen to have ended. If something still runs in the folder, the card names it and offers **Open anyway**.
5. **Hold.** The task is assigned to Dana, so it isn't offered to anyone else.
6. **Save a starting point** (section 6), and open the folder in the editor.

It says **Taking over** until step 6 and only then **With Dana**. The agent is free for other tasks meanwhile: only this task is held.

| If | Then |
|---|---|
| The agent is at a question | Nothing is typed, since a line could answer it. The card shows the question first |
| Enter failed, or the call did | "Typed, not entered" or "Not known", with a link to its screen. Never typed again by itself |
| It doesn't stop within 5 minutes | The card offers the interrupt Yoke already has. If the turn ends with no answer to the code, it asks the person for the folder, and step 3 checks it the same way |
| Its Mac doesn't answer | It stays Taking over: "Can't tell whether finch has stopped" |
| The task has an open PR that is queued or set to merge | Said before the first step: "#12 will merge without your edits." Two buttons: Take it out of the queue and take over, or Cancel |
| The agent has gone | Steps 1 and 4 are skipped, and the person picks the folder |

**Nothing else may restart the task.** Yoke repeats an interrupted ticket after a usage limit (`limit_move.rs`) and sends an unanswered message again (`waiting.rs`). While a task is with a person, both wait for the hand back. The shared-plan design (yoke-is/yoke#3224) needs the same check, so there is one: "may Yoke send work on this task?"

**Cancel**, at any step before With Dana, tells the agent to go on, if it was told to stop.

## 5. Hand back

The button takes the place of Take over. It first shows what will be sent: the commits since the starting point, the files changed and not committed, and a box for a note. Then:

1. A second save, as in step 6 above.
2. The task is assigned to the agent again.
3. The agent gets a ticket: "Dana hands task-ab12 back. Folder and branch: … They made 2 commits (…) and left 3 files uncommitted (…). Read `git diff A B` first. Keep their changes: ask before you undo any. Their note: …"

- **Uncommitted edits stay uncommitted.** Yoke doesn't commit in the person's name. The agent commits them with its own work, and says in the message which part was Dana's.
- **Nothing changed** is fine: the ticket says so, and the agent goes on.
- **The branch or folder is not what it was** (another branch, a commit that isn't a descendant of the starting one): the card says so, and the ticket names both commits. Yoke doesn't repair it.
- **The agent is gone, or moved to another login:** its replacement gets the same ticket. With none, the task goes back to open with the ticket's text as a comment, so whoever claims it next has it.
- **I'll finish it** is the other choice: the task stays Dana's, and the agent is told it is done with it.

A task that has been with a person for a day shows how long, and asks once in their Inbox. It is never handed back by itself: they may be in the middle of an edit.

## 6. Undo and the log

Each save is a commit under `refs/yoke/takeover/ID/start` and `/back`, in the project's own repo. It holds what is tracked, uncommitted or new, and not what `.gitignore` leaves out. It stays on that Mac, and is deleted 30 days after the hand back.

| Action | Undo |
|---|---|
| Take over | Hand back with no changes |
| Hand back | Take over again: the agent is asked to stop, as in section 4 |
| Edits, by either side | **See what changed** compares any two of: start, back, now. Putting files back is the person's own step, in their editor. Yoke never overwrites a folder someone may be working in |

`takeovers.jsonl`, in Yoke's folder on the Owner's Mac, gets a line at each step, so a quit goes on from the last one. The step before typing is saved first: after a quit it reads "Not known", and the line isn't typed twice.

```json
{"v": 1, "id": "K7", "project": "p1", "task": "task-ab12", "agent": "finch", "by": {"host": true, "name": "Dana"}, "at": 1798225200000, "state": "with_person", "told": "entered", "folder": "/Users/dana/yoke-ab12", "branch": "export-file", "start": {"head": "5f0c…", "save": "91ab…"}, "back": null}
```

**Stop.** Nothing is typed or sent while everything is stopped. Take over and Hand back wait at the step they are at, and say so. A folder already open stays the person's.

## 7. Safety

An agent chose everything in that folder. Two things follow.

**Yoke's own git there runs nothing the folder names:** no hook, filter, file watcher, or fetch. The node already runs git this way to push agents' work (`git` in `yoked/wip.rs`), so this starts from it. Saving also reads files in, which the node's push doesn't, so filters are new here: a folder whose `.gitattributes` or settings name one (Git LFS is the usual case) isn't saved. The card says there is no starting point to compare with, the ticket at Hand back lists commits and file names only, and the person can go on.

**The editor may run what the folder names.** A `.vscode/tasks.json` can start a program when the folder opens. VS Code asks whether to trust a new folder first ([docs](https://code.visualstudio.com/docs/editing/workspaces/workspace-trust)); Cursor is reported to ship with that off ([CSO](https://www.csoonline.com/article/4054796/cursors-autorun-lets-hackers-execute-arbitrary-code.html)). For an agent already running as this Mac user at full autonomy, that gains it nothing. For one held to less (a read-only or sandboxed agent, or a branch with an invited person's work in it), opening the folder would be a way out. So before opening, Yoke compares these with the branch's starting point on the default branch: `.vscode/`, `.cursor/`, `.zed/`, `.idea/`, `.envrc`, `.devcontainer/`, `*.code-workspace`. If any changed, the card lists them, with a link to each diff and **Open anyway**. This list can't be complete, and the card doesn't say the folder is safe.

**Whose answer is it?** An agent that can write to the outbox could answer another's code. The code is typed only into the asked agent, and step 3 holds whoever answers. At worst the person is shown another worktree of the same project, with its name and branch on the card before it opens.

**Who may.** Only the Owner, in their own window, at first: it opens a folder on their Mac and steers their agent.

## 8. The editor

- Yoke lists the editors it knows that are installed: VS Code, Cursor, Zed, Xcode, Windsurf, Sublime Text and the JetBrains ones. The first time, the person picks one. It is kept in Settings, with "Terminal" and "Finder" always offered.
- It opens with `/usr/bin/open -a APP FOLDER`, as `desktop.rs` opens apps. The folder is an argument, never part of a shell line.
- **An agent on the Owner's other Mac:** the folder is there. VS Code and Cursor can open it over SSH with their Remote SSH extension. Only VS Code's documentation was read, and nothing was run, so slice 4 starts by trying it. Until then, the card gives the Mac's name and the folder to copy.

## 9. Slices

Each lands alone.

1. **Say where a task is.** `yoke-handover`, its check, and "Open in editor" on an agent's task for looking only, with the list in section 7. The line typed asks only for the folder, so the agent isn't stopped, and the card says "finch is still working here". Done when an answer with a wrong code, another repo's folder, the main folder and the default branch are each refused, and no program named in the folder's git settings runs.
2. **Take over and Hand back**, on this Mac, for the Owner. The check on work Yoke sends again lands here, or in #3224 if that comes first. Done when each row of the table in section 4 is shown; the card never says With Dana while the agent is working or can't be read; a quit at each step goes on without typing twice; the agent's next turn names the person's commits and uncommitted files; an interrupted ticket isn't repeated while the task is with a person; and both saves leave status, `HEAD` and index as they were, with staged, unstaged, new and ignored files.
3. **See what changed, the one-day ask, and deleting old saves.** Done when any two of start, back and now can be compared, and a save goes 30 days after its hand back and not before.
4. **The Owner's other Macs**, over the SSH connection there is.

Left for later, each with its own design: an invited person taking over on their own Mac, which needs their own access to the repo and the branch pushed; and an agent that Yoke's node runs, whose folder the node already knows.

**When to stop.** After slice 1, count for two weeks how often a folder is opened from Yoke. Under five times: don't build 3 and 4.

## 10. Proposed defaults, awaiting DROdio

None of these is approved yet.

1. **Who may take over?** Proposed: the Owner alone at first. Or: invited Admins too, once section 9's later design exists.
2. **What happens to uncommitted edits at Hand back?** Proposed: they stay uncommitted, and the agent is told which files. Or: Yoke commits them in the person's name first, which keeps whose work it was clearer, but makes a commit they didn't write a message for.
3. **When the task's PR is already in the merge queue?** Proposed: ask, as in section 4. Or: always take it out, which loses its place even when the person only wanted to look.
