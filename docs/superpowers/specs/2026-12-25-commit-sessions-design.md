# Which agents made this pull request

Status: agreed on 2026-12-28. Slices 1 and 3 are built (`src-tauri/src/commit_sessions.rs`).

A pull request on the Ship board should say which agents made it, for which task and for which person. Yoke already knows the task and the person. This design adds the agents, by finding the session each commit was made in.

Yoke reads what the agents' own CLIs already save. It adds nothing to commits, asks nothing of agents, and what it finds goes only to the host's Mac.

**Out of scope:** reading the conversation behind a commit, searching past sessions, and posting parts of one to the room.

## 1. What exists, and what is missing

| Need | Today |
|---|---|
| A project's pull requests on a screen | **Being built:** the Ship board (yoke-is/yoke#3183), each pull request a heading with its tasks' cards under it |
| Which task a pull request is for | **Built.** `ship_board.rs` reads the ids it names, and `prTasks` in `src/shipBoardLogic.ts` keeps the project's own |
| Who that task is for | **Built.** Its Accountable person, always a person and never an agent (`accountableFor` in `src/accountableLogic.ts`) |
| Which agents made it | **Missing.** Claude Code leaves a link in some commits, which names no agent and opens only for its owner |

GitHub's Copilot agent and Claude Code each link their own sessions from a commit ([Copilot](https://docs.github.com/en/copilot/how-tos/copilot-on-github/use-copilot-agents/manage-and-track-agents), [Claude Code](https://code.claude.com/docs/en/settings-reference)), and will keep doing that better than Yoke can. Neither can name the agents of a team that mixes vendors. That is the part this covers.

## 2. What was measured

On one agents' Mac and this repo, on 2026-12-25. Only counts were read out.

**Commits already carry links.** Of the last 400 commits on main, 374 have a `Claude-Session:` line, and 98 name two or more sessions. They name 229 sessions, 61 of them on this Mac. So 136 of the 400 commits have a session here, and the other 264 need another Mac or have no link.

**Ways to find the session of a commit without using its link**, tried on about 1,669 unmerged branch commits from the last 7 days whose link names a session on this Mac, so the right answer was known from Claude Code's own record:

| Way | Found | Wrong | Why |
|---|---|---|---|
| The commit id printed in the conversation | 943 (57%) | 0 | 942 of them only because agents here run `git log` after committing. Git's own output line gave 1 |
| The commit's author time falls inside a `git commit` call | Not usable alone | | At 1,008 of the commits' times, two or more sessions were committing |
| The same, and the subject is in that call | 1,389 (83%) | 0 | Of the 280 missed, 167 used `git commit -F file` |
| **The same, and the subject is in that call or, failing that, a whole line of an earlier tool input in that session** | **1,504 (90%)** | **0** | Also finds the message file being written |

The last is the one to use. **"0 wrong" is weaker than it looks:**
- Subjects here hardly ever repeat: 9 of the commits had one that another session also used. A project whose commits are all called "wip" would get "not known" more often, since two matches count as none.
- 3,635 more commits name a session that isn't on this Mac, and none was matched. Only 1,534 of them could have been, because a session here was committing at that moment.
- These agents all commit in much the same way.

It also matched 36 commits that have no link, which nothing else can confirm. A rebase keeps a commit's author time and subject: of 88 commits whose commit time had changed, the last way found 78.

**Codex, tried on 2026-12-28.** In a throwaway repository, five Codex sessions (0.177.4) made 20 commits, four each, and a git hook noted which session made each one. By time and subject, 16 were found and none wrongly: all of the 16 made with `git commit -m`, `git commit -am`, a heredoc, or as Codex does when only told what to build. The four missed came from one session, told to write its messages to files, which it did with `printf 'Subject\n…'`: the subject was never a line of its own. Taking any quoted text as a subject would find those four too, but on this repo it made 6 wrong matches in place of 1.

**The finished search on this repo, on 2026-12-28.** It read 14,392 commits, every pull request open or merged in 30 days, and 1,295 conversations in 59 to 146 seconds on a busy Mac. Of the 7,889 commits whose link names one session on this Mac, time and subject alone gave the same session for 7,443 (94%) and another for 12. Of the 12:

- One was wrong: "Merge main", which two sessions committed close together.
- In nine the link was the stale one. The session found ran that `git commit` at that second, and the session the link names had ended about nine hours before.
- In two the session found made the commit, and the one the link names amended it later, which keeps the author time and changes the link.

Links still come first (section 3), so those 11 are recorded as the link has them. As first built, by the last way in the table, an earlier count of about 2,800 commits gave 3 wrong, all a stock subject that another session had written hours earlier while it committed something else at that second. So a message now counts only when it was written within the hour before the commit, and `git merge` counts as a committing command as `git commit` does. Both rules were chosen on this repo's commits, so expect a little worse elsewhere.

**Few conversations made commits.** Of about 10,500 Claude Code conversations touched in those 7 days (5.6 GB), 146 finished a `git commit`, 2.1 GB in all. Reading all of them for the table took 10 to 19 seconds on three cores, so the match needs no index.

**Not tested:**
- **A Mac whose sessions leave no links.** That is where matching by time and subject matters most: on this repo it adds only those 36 commits.
- **Subagents.** Claude Code keeps their conversations in files of their own, which Yoke doesn't read. Codex keeps them beside the others, and Yoke passes those over, since one can repeat its parent's history. Of the 951 touched in those 7 days, one held a commit that time and subject could match. A subagent's commit that carries its session's link still counts as that session's.
- **Other repos.** This one keeps each commit's message in a squash merge. One that doesn't loses the links.

## 3. How a commit finds its session

Yoke looks for the sessions of each pull request's own commits, which GitHub lists with their ids, author times and messages:

1. **By its links.** Each `Claude-Session:` id is looked up in the ids Claude Code itself recorded (its `bridge_status` lines), never in what was said, since any conversation can quote another's link. An id recorded in two sessions counts as no match. Files with the same session id are one session, since moving an agent to another account copies its conversation; the newest is read. A commit with several links gets every session found.
2. **By time and subject,** when it has no link: the last way in the table above, with a message written within the hour before, and `git merge` counted with `git commit`. Two sessions that match count as no match.
3. Otherwise no session. Never the nearest one, nor the agent the task is assigned to.

**A merged commit has no line of its own.** A squash merge makes a new commit that no session ever saw, so a merged pull request shows the sessions of its own commits. A commit pushed without a pull request isn't looked for.

**An agent can write to these files, and can commit under any time and subject.** So this is a record for people to read. Nothing may use it to allow or refuse anything.

Ways that were considered and left out:

| Way | Why not |
|---|---|
| Have agents add a line of Yoke's own to each commit | Works only when the agent remembers, and puts the names of a private team's agents and tasks into public repos |
| Git notes | They would have to be set up in every clone, and git doesn't carry them through a rebase unless it is told to |
| Agent Trace records per line | Nothing here needs lines yet, and the format is a draft. The record below could be exported to it later, without the lines |

## 4. What is kept

One file per project on the host's Mac, `commits/<project>.jsonl`, one line per commit and Mac that was searched for it. A line is written once and never changed. Three whole lines: a commit with two links of which one was found, one matched by time to a session Yoke can't name, and one not found:

```json
{"v":1,"commit":"3f6d9ace42681872f6b5da784adcef8507996cea","pr":3209,"at":1798225200,"mac":null,"missing":["session_01MadeUpExampleB"],"found":["session_01MadeUpExampleA"],"sessions":[{"cli":"claude","session":"32a75959-adc3-4268-a202-7f4c0134ad46","agent":"finch","how":"link"}]}
{"v":1,"commit":"b0aa5fb874baf70cc56a7edb175cd4a68e771589","pr":3209,"at":1798228800,"mac":null,"missing":[],"sessions":[{"cli":"codex","session":"0198a2c4-5b1e-7d02-9c3f-6a7be1d2f340","agent":null,"how":"time"}]}
{"v":1,"commit":"83f9620cf40e4a05c366e49ce0cd95937a70ad02","pr":3208,"at":1798232400,"mac":null,"missing":[],"sessions":[]}
```

- `at` is the author time in Unix seconds. `mac` is null for the host's Mac, else the id Yoke has for the other one. `missing` holds the ids of the commit's links that led to no session on that Mac, and `found` the others, left out when there are none. `how` is `link` or `time`. `from`, on a line that took from the line of a commit it replaced (below), is that commit's id.
- `agent` is the name of the agent that had this session when Yoke searched, from the swarm runtime or from Yoke's own node (`yoked/agents.rs`, which keeps each agent's session). It is null when neither knows the session: it can be the host's own, or an agent that has gone. Yoke can't tell which, so it says "a session on this Mac" and never "you".
- **No text is kept:** not the subject, a prompt, a reply or a path. Nor is the task or the person: both are read from where they are kept now, so a changed Accountable person shows at once.

What is shown comes from all the lines of a commit. A link is missing when every line has it in `missing`. Sessions matched by time in two lines count as no match, as they do on one Mac.

| The commit | Is shown as |
|---|---|
| Has a session and no link is missing, and, if matched by time, the host's Mac and every other with agents of this project has a line | Its agents, or "a session on this Mac" (or that Mac's name) for one with no `agent` |
| Otherwise, when a Mac has no line for it (the host's, or another with agents of this project): too new, too old, asleep, or Yoke was stopped, closed or switched off | The agents it has, and not checked |
| Otherwise | The agents it has, and not known |

**When it looks.** Once an hour while Yoke runs and the switch is on, whether or not the Ship board is open. Yoke reads the project's pull requests with the Ship board's own reader (`ship_board::read`), and searches for the commits of those open or merged in the last 30 days that have no line for a Mac Yoke can read. Each Mac is searched once for each commit. That is enough, because an agent's conversation has the `git commit` call before GitHub has the commit; a call with no result yet counts as still running. A line is written only when that Mac's conversations and its lists of agents were all read. If anything failed or was stopped, no line is written and the next hour tries again, except that a conversation that can't be read two hours running is passed over. A swarm that isn't running has no agents to list, and a conversation deleted during the read is gone: neither is a failure. When nothing is due, no conversation is read. When something is, Yoke reads the conversations changed since the oldest such commit was made: on a Mac as busy as the one measured, several GB and 10 to 19 seconds, at most once an hour.

A rebase gives a commit a new id, so it is searched for again. The new line also takes what that Mac's line for the replaced commit had: sessions the search didn't find, names that are null now, and links it had found, which leave `missing`. The replaced commit is the only one with the same `at` in that pull request's lines that the pull request no longer has. One that a later line already took from doesn't count, so a commit rebased twice takes from the last. With two, nothing is taken. A link the replaced commit didn't have stays in `missing`.

**On the other Macs.** The project's other Macs are the ones its agents panel lists: its own when it is on one, and each kept as an agent. Once they are ticked, each is looked on after the host's, one at a time, with its own hour-to-hour record of what was read, so one that is asleep holds up none of the others and is asked for everything it missed once it is back. Yoke sends the `yoked` it ships with there over SSH, with the commits to find, and that program does the same search, so the two can't come to differ. It answers once, with the lines; an answer that is cut off, or isn't about exactly the commits asked for, writes none. It says every second that it still runs, and ends when nobody hears it, so Stop or unticking ends it there too. The program and the commits are in a folder of their own that goes when it ends. A Mac with another kind of processor than the app was built for can't run it, and its commits stay not checked.

A Mac added later is looked on for every commit still looked for. Those already too old keep what they are shown as: a commit that had a line before that Mac's first one, and got none from it, doesn't wait for it (`expected`). Until its first answer, they read not checked.

**What it can miss.** Claude Code deletes conversations after 30 days unless told otherwise ([data usage](https://code.claude.com/docs/en/data-usage)), and closing a swarm deletes its agents'. An agent that goes within the hour, or while Yoke isn't running, takes the names of its last commits with it, and the conversations too when its swarm was closed. So do the agents of a swarm that is down when Yoke searches, even if it is opened again later: their commits stay "a session on this Mac". A line already written outlives both.

**Its own switch, off until the host turns it on.** Settings promises today that Yoke reads each session's start time, folder and message count, "never what was said" (`src/settings.ts`). This read looks at commands and what the agent wrote, so it can't go under that switch. The new one, below it: "Match commits to agent sessions on this Mac. Once an hour, Yoke reads your pull requests from GitHub and looks through the Claude Code and Codex conversations on this Mac, yours and your agents', for their commits. It keeps which session and agent made each one, never the words, and only on this Mac. Turning this off deletes what it kept." Nothing is read while everything is stopped, and Stop ends a read under way without writing lines for it. Removing the project deletes its file.

## 5. What the person sees

On the Ship board, in the host's window only, one line under a pull request's heading. Its tasks are already the cards below it:

> Made by finch and otter · for Priya

- **For** names the Accountable person of each task the pull request carries, each person once, told apart by member id and not by name: "for Priya and Dana". It is left out when the pull request names no task, which the Ship board already says below it, and until all of the pull request's commits and everything `accountableFor` goes by have been read: the tasks, the picks, the room's members and the project's chat. A failed read, or a cited message that can't be found, never turns into the host or another default.
- **Made by** names each agent once. A session with no agent's name reads "Made by finch and a session on this Mac", or "Made by 2 sessions on this Mac".
- Commits without a full answer are counted: "Made by finch · 2 of 9 commits not known, 1 not checked · for Priya". When no commit has a session, the counts replace "Made by": "9 commits not checked · for Priya". The total is given only when all of the pull request's commits were read (`commits_all_read`); until then it says "2 commits not known".
- While the switch is off, the line has only who it is for.
- The line is part of the heading, so it stays when the cards under it are folded away.

## 6. Slices

In this order.

1. **The record and its switch.** Section 3 for the host's Mac, the lines of section 4, the switch with its words, and a read-only dev command that prints counts. `kitchen status --full` prints each agent's session, in every Kitchen release so far. With one that doesn't, nothing is recorded, and the switch says that the software that runs the swarm needs an update (the app never says Kitchen). `ship_board.rs` reads only each commit's message today, so it also has to ask GitHub for the id and author time. Done when tests on made-up sessions cover: every row of the table in section 4, two links with one found, two links to one session, an agent of a swarm and one of the node, a swarm that isn't running, an agent that retires before the Ship board was ever opened, one session in two files, a quoted link, a message file, a rebased commit whose agent has gone and one with one of two conversations gone, a list of agents that can't be read, a command that commits and is still running, two commits of one pull request in the same second, two sessions committing the same subject at once, a commit that reaches GitHub after its conversation was read, turning the switch on with an older pull request open, one pull request with a linked Claude commit and an unlinked Codex one, a torn last line, a deleted conversation, and turning the switch off. `AGENTS.md`, under "What leaves the Mac", gets a line on this hourly GitHub read and its added fields, and the Ship board design's section on reading says it too. **Then try it on Codex, whose commits have no link:** in a throwaway repo, five Codex sessions make 20 commits in ways agents here commit, with the session of each written down as it is made. The result goes into section 2. **If fewer than 10 are found, or any wrongly, stop** and come back to this design.
2. **The line on the Ship board.** Needs 1 and yoke-is/yoke#3183. Done when a pull request that two agents worked on names both, one for two people's tasks names both people, one with no task and one where any of those reads failed or a cited message is missing name no person, the switch being off leaves only the person, each row of the table in section 4 reads as it says, and a merged one shows the same as before its merge.
3. **Agents on other Macs.** Until this lands, a project with agents on another Mac shows many commits as not checked. The same read runs there over the existing SSH connection, and only the lines of section 4 come back. It reads them only once the host ticks "Also on my other Macs" under the switch, off to begin with; until then their commits read as they did before this slice. Turning the switch above it off unticks it. `AGENTS.md` gets a line on it. Done when the same made-up sessions give the same lines both ways, a commit made before this slice gets that Mac's lines too, a connection lost partway writes no line, a Mac that was asleep for two days is searched once it is back, and the same subject committed at the same moment on two Macs is not known.

## 7. Choices for Dragon

Decided on 2026-12-28: each as proposed.

1. **Is the switch off until the host turns it on?** Proposed: yes, because it reads more than Settings promises today, and asks GitHub once an hour with the Ship board closed. Or: on from the start, except where "Count agent sessions" was turned off. That fits "defaults that just work" better, but starts a wider read that nobody was asked about.
2. **Do invited people see the line?** Proposed: not yet. "Made by" would be new data in the room.
3. **Is slice 3 part of this?** Proposed: yes. Of the last 400 commits on main, only 136 have a session on the Mac that was measured, so on a team with several Macs the line would mostly say not checked without it. Or: leave it out until slice 2 has been used for a while.
4. **Do this repo's commits keep their claude.ai links?** Proposed: yes. The repo is public, so anyone can see them. According to Claude's documentation a session stays private until its owner shares it, but sharing one later opens it to readers of an old commit too. Without the links, matching by time and subject still found 90%. Or: turn them off in this repo's Claude Code settings, which leaves the old ones.
