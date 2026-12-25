# Which session made this commit, and finding past work

Status: proposed, for review before any code.

A commit says what changed. Why it changed is in the conversation the agent had while making it, and today nobody finds that conversation again. This design gives a commit a way back to its session, and lets a person search what past sessions said.

Yoke reads what the agents' own CLIs already save. It adds nothing to commits, asks nothing of agents, and sends no conversation to anyone unless the host posts part of it.

## 1. What others do, and what is left for Yoke

- **GitHub's Copilot agent** puts a link to the session's log in each commit message. Sessions that run on GitHub Actions can be read by everyone with access to the repository ([managing agents](https://docs.github.com/en/copilot/how-tos/copilot-on-github/use-copilot-agents/manage-and-track-agents), [session data](https://docs.github.com/en/copilot/concepts/security-governance-and-network-settings/session-data)).
- **Claude Code** adds a claude.ai link to commits from cloud and Remote Control sessions ([settings](https://code.claude.com/docs/en/settings-reference)). A session is private until its owner shares it ([sharing](https://code.claude.com/docs/en/share-sessions)).
- **Agent Trace** is a draft format (0.1.0) that ties line ranges to conversations. It leaves open where traces are stored, and doesn't say who may open a conversation ([spec](https://agent-trace.dev/)).
- **Gas Town's `gt seance`** lists earlier sessions and puts a question to one ([README](https://github.com/gastownhall/gastown)).

**Each vendor links its own sessions, and will keep doing it better than Yoke can.** What none of them does is answer for a team that mixes vendors, from the task: which agent made this, for which task, and what was said. That is all this design covers. It doesn't rebuild a vendor's session viewer.

| Need | Today |
|---|---|
| A commit names its session | **Partly.** Only Claude Code, only for some sessions, and as a link that opens for its owner |
| A task shows its pull requests | **Built** (`src-tauri/src/pull_requests/ship_board.rs`, `src/components/prPill.ts`) |
| Search tasks and chat | **Built.** ⌘K (`commandPaletteLogic.ts`) |
| Read an agent's words without tool output | **Built for agents of a running swarm.** `kitchen transcript` (drodio/kitchen-plow#13, merged, not yet in the Kitchen on this Mac) |
| From a commit or pull request to the conversation behind it | **Missing** |
| Search what past sessions said | **Missing** |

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

**Few conversations made commits.** Of about 10,500 Claude Code conversations touched in those 7 days (5.6 GB), 146 finished a `git commit`, 2.1 GB in all. Reading all of them for the table took 10 to 19 seconds on three cores, so neither the match nor a search needs an index.

**Not tested:**
- **Codex.** 204 Codex sessions were on this Mac, and none had run `git commit`. Slice 1 has to try it on a Mac where Codex does.
- **A Mac whose sessions leave no links.** That is where matching by time and subject matters most: on this repo it adds only those 36 commits.
- **Subagents.** Claude Code keeps their conversations in files of their own, which Yoke doesn't read. Of the 951 touched in those 7 days, one held a commit that time and subject could match. A subagent's commit that carries its session's link still counts as that session's.
- **Other repos.** This one keeps each commit's message in a squash merge. One that doesn't loses the links.

## 3. How a commit finds its session

Yoke looks for the sessions of each pull request's own commits, which GitHub lists with their ids, author times and messages:

1. **By its links.** Each `Claude-Session:` id is looked up in the ids Claude Code itself recorded (its `bridge_status` lines), never in what was said, since any conversation can quote another's link. An id recorded in two sessions counts as no match. Files with the same session id are one session, since moving an agent to another account copies its conversation; the newest is read. A commit with several links gets every session found, and the ones that aren't found count as not known.
2. **By time and subject,** when it has no link: the last way in the table above. Two sessions that match count as no match.
3. Otherwise **not known.** Never the nearest session, nor the agent the task is assigned to.

**A merged commit has no line of its own.** A squash merge makes a new commit that no session ever saw, so Yoke goes from it to its pull request, which GitHub names, and shows the sessions of that pull request's commits. A commit pushed without a pull request isn't looked for.

**An agent can write to these files, and can commit under any time and subject.** So this is a record for people to read. Nothing may use it to allow or refuse anything.

Ways that were considered and left out:

| Way | Why not |
|---|---|
| Have agents add a line of Yoke's own to each commit | Works only when the agent remembers, and puts the names of a private team's agents and tasks into public repos |
| Git notes | They would have to be set up in every clone, and git doesn't carry them through a rebase unless it is told to |
| Agent Trace records per line | Nothing here needs lines yet, and the format is a draft. The record below has what a later export would need except the lines |

## 4. What is kept

One file per project on the host's Mac, `commits/<project>.jsonl`, one line per commit and Mac that was searched for it. A line is written once and never changed. Three whole lines: an agent's commit with two links of which one was found, one matched by time to a session Yoke can't name, and one not found:

```json
{"v":1,"commit":"3f6d9ace42681872f6b5da784adcef8507996cea","pr":3209,"at":1798225200,"mac":null,"missing":["session_01MadeUpExampleB"],"sessions":[{"cli":"claude","session":"32a75959-adc3-4268-a202-7f4c0134ad46","place":48211904,"swarm":"41174d01d2e62f85","agent":"finch","ticket":"17c2e0aa","how":"link"}]}
{"v":1,"commit":"b0aa5fb874baf70cc56a7edb175cd4a68e771589","pr":3209,"at":1798228800,"mac":null,"missing":[],"sessions":[{"cli":"codex","session":"0198a2c4-5b1e-7d02-9c3f-6a7be1d2f340","place":90112,"swarm":null,"agent":null,"ticket":null,"how":"time"}]}
{"v":1,"commit":"83f9620cf40e4a05c366e49ce0cd95937a70ad02","pr":3208,"at":1798232400,"mac":null,"missing":[],"sessions":[]}
```

- `at` is the author time in Unix seconds. `mac` is null for the host's Mac, else the id Yoke has for the other one. `missing` holds the ids of the commit's links that led to no session on that Mac.
- `place` is the byte in the session's file where the first line after `at` starts, or its end. `how` is `link` or `time`.
- `agent` is the name of the agent that had this session when Yoke searched, from the swarm runtime or from Yoke's own node (`yoked/agents.rs`, which keeps each agent's session). `swarm` is the runtime's id of its swarm, and null for a node's agent. Both are null when neither knows the session: it can be the host's own, or an agent that has gone. Yoke can't tell which, so it says "a session on this Mac" and never "you".
- `ticket` is the last one delivered to that session before `at`, or null.
- **No text is kept:** not the subject, a prompt, a reply or a path.
- **Who asked** is not here. It belongs to the run, in the run attribution design (yoke-is/yoke#3220), and `ticket` joins the two. Neither needs the other to land. Both read tickets out of conversations, so the second to land uses the first one's reader.

What is shown comes from all the lines of a commit. A link is missing when every line has it in `missing`. Sessions matched by time in two lines count as no match, as they do on one Mac.

| The commit | Is shown as |
|---|---|
| Has a session and no link is missing, and, if matched by time, the host's Mac and every other with agents of this project has a line | Its agents, or "a session on this Mac" (or that Mac's name) for one with no `agent` |
| Otherwise, when a Mac has no line for it (the host's, or another with agents of this project): too new, too old, asleep, or Yoke was stopped, closed or switched off | The agents it has, and not checked |
| Otherwise | The agents it has, and not known |

**When it looks.** Once an hour while Yoke runs, for the commits of pull requests that are open or were merged in the last 30 days and that have no line for a Mac Yoke can read. Each Mac is searched once for each commit. That is enough, because an agent's conversation has the `git commit` call before GitHub has the commit; a call with no result yet counts as still running. A line is written only when that Mac's conversations and its lists of agents were all read. If anything failed or was stopped, no line is written and the next hour tries again. When nothing is due, nothing is read. When something is, Yoke reads the conversations changed since the oldest such commit was made: on a Mac as busy as the one measured, several GB and 10 to 19 seconds, at most once an hour.

A rebase gives a commit a new id, so it is searched for again. The new line also takes what that Mac's line for the replaced commit had: sessions the search didn't find, names and tickets that are null now, and links it had found, which leave `missing`. The replaced commit is the only one with the same `at` in that pull request's lines that the pull request no longer has. With two, nothing is taken.

**What it can miss.** Claude Code deletes conversations after 30 days unless told otherwise ([data usage](https://code.claude.com/docs/en/data-usage)), and closing a swarm deletes its agents'. An agent that goes within the hour, or while Yoke isn't running, takes the names of its last commits with it, and the conversations too when its swarm was closed. A line already written outlives its conversation. Yoke doesn't change how long a CLI keeps its files, and makes no copy.

**Its own switch, off until the host turns it on.** Settings promises today that Yoke reads each session's start time, folder and message count, "never what was said" (`src/settings.ts`). This read looks at commands and what the agent wrote, so it can't go under that switch. The new one, below it: "Match commits to agent sessions on this Mac. Yoke looks through your agents' conversations for the commits in your pull requests. It keeps which session and agent made each one, never the words, and only on this Mac. Turning this off deletes what it kept." Nothing is read while everything is stopped, and Stop ends a read under way without writing lines for it. Removing the project deletes its file.

## 5. What the person sees

**On a pull request in the task panel,** in the host's window only, one line: "Made by finch and otter · Dec 25". The rest are counted in it: "2 of 9 commits not known, 1 not checked". A session with no agent's name reads "Made by finch and a session on this Mac", or "Made by 2 sessions on this Mac". With no session at all the line has only the counts. While the switch is off there is no line.

**Read the conversation,** for the host only, opens the words around that commit: what the agent was told and what it said, without tool calls or their output. That is the same cut `kitchen transcript` makes. When the file is gone it says "This conversation is no longer on this Mac", and still names the agent and task it has.

**Search past sessions** is an entry in ⌘K, for the host only. It is a step of its own, not part of every keystroke, because it reads the files then and there. Results come in as they are found, newest first, each with its agent, task, date and the matching line. Closing it, or Stop, ends the read.

- It covers this project's sessions that made a commit in a pull request. A session that only talked isn't searched, and the list says so.
- Nothing from a search is kept.
- Key-shaped words are hidden in what is shown, by the same `secrets::redact` as chat.

## 6. What the team can search

A conversation holds more than the work: other tasks, what the host typed in passing, and whatever a file contained. Hiding key-shaped words can't fix that. So **a conversation never goes to the room by itself,** and there is no switch that shares them all.

**Post to the channel.** While reading, the host selects some turns and presses it. They see exactly what will be posted, with keys hidden, and can edit it. It is then a chat message that says which agent, commit and task it came from, and everyone in that channel finds it with the ⌘K they already have. Nothing new is needed to search it.

- **No agent is asked.** It goes to people only, so an old agent's words never become a new agent's instructions.
- **Undo is Delete,** as for any message no agent has replied to. It can't take back what someone has read, or what Memory was sent: in a project whose chat goes to Memory, the preview says that this will go to Sparkle too, which keeps it.
- The project's activity log gets a line: who posted, from which session, to which channel, never the words.

**The host's iMessages stay with the host.** Yoke keeps them out of the room and out of Memory, and an agent's conversation can repeat them. So nothing can be posted from a session whose line has a `swarm` on the list of swarms that took one (`imessage_swarms` in `store.rs`, which is never cleared), nor from one whose `swarm` is null. It checks the swarm the session ran in, not the one the project has now, and doesn't depend on Memory being on. This also means the host can only read, not post from, their own sessions and those of agents that Yoke's node runs, until those have a check of their own.

**Private channels.** Most tickets reach an agent through the lead, so Yoke can't tell whether a turn repeats something said in a private channel. The preview always says so, beside the name of the channel it is about to go to and who can read it. When a ticket that session got before the last selected turn came straight from a private channel, it names that channel too.

This makes the team's searchable past the parts someone judged worth keeping, which is also what makes a search result worth reading.

Left out for now: putting a question to a finished session, as `gt seance` does. It would restart an old agent, on someone's login, to answer it. The host can already post the excerpt and ask a working agent.

## 7. Slices

In this order. 2 and 3 need 1; 4 needs 3; 5 needs 1.

1. **The record and its switch.** Rules 1 to 3 for the host's Mac, the lines of section 4, the switch with its words, and a read-only dev command that prints counts. First needs a change in drodio/kitchen-plow, as a task of its own: `kitchen status` has to print each agent's session, which the runtime stores but shows nowhere. With an older Kitchen nothing is recorded, and the switch says that Kitchen needs an update. `ship_board.rs` reads only each commit's message today, so it also has to ask GitHub for the id and author time. Done when tests on made-up sessions cover: every row of the table in section 4, two links with one found, two links to one session, an agent of a swarm and one of the node, one session in two files, a quoted link, a message file, a rebased commit whose agent has gone and one with one of two conversations gone, a list of agents that can't be read, a command that commits and is still running, two commits of one pull request in the same second, two sessions committing the same subject at once, a commit that reaches GitHub after its conversation was read, turning the switch on with an older pull request open, one pull request with a linked Claude commit and an unlinked Codex one, a torn last line, a deleted conversation, and turning the switch off. `AGENTS.md`, under "What leaves the Mac", gets a line on this read of pull requests. **Then try it on Codex, whose commits have no link:** in a throwaway repo, five Codex sessions make 20 commits in ways agents here commit, with the session of each written down as it is made. The result goes into section 2. **If fewer than 10 are found, or any wrongly, stop** and come back to this design.
2. **The line on a pull request.** Done when a pull request that two agents worked on names both, each row of the table in section 4 reads as it says, and a merged one shows the same as before its merge.
3. **Read the conversation, and post part of it.** First needs a change in drodio/kitchen-plow, as a task of its own: `kitchen transcript` reads only an agent that is still in the swarm, and has to read a session by its id. `AGENTS.md`, under "What leaves the Mac", gets a line on posted turns, which a project on the project server keeps there in plain text like the rest of its chat. Done when the host can go from a merged pull request to the words around one of its commits, no tool output is shown, what is posted is what the preview showed, the preview names a private channel a ticket came from, no agent gets the post, and posting is refused for a session of a closed swarm that took an iMessage after the project moved to another swarm. **Then count for two weeks how often it is opened** (dates only, in `commits/opened.json` on the host's Mac). **Under five times, stop here.**
4. **Search past sessions.** Done when a word said in a made-up session is found, one that appears only in tool output isn't, and Stop ends a search under way.
5. **Agents on other Macs.** The same read runs there over the existing SSH connection, and only the lines of section 4 come back. Done when the same made-up sessions give the same lines both ways, a commit made before this slice gets that Mac's lines too, a connection lost partway writes no line, a Mac that was asleep for two days is searched once it is back, and the same subject committed at the same moment on two Macs is not known.

## 8. Proposed defaults, awaiting DROdio

None of these is approved yet.

1. **Who may read a conversation?** Proposed: only the host, and others see what the host posts. Or: Owners too, which would send a new kind of data off the Mac.
2. **Is it a switch of its own, off until turned on?** Proposed: yes, because it reads more than Settings promises today. Or: change the words of "Count agent sessions" and let it cover both, which would widen what people already agreed to.
3. **Do invited people see "Made by finch"?** Proposed: not yet. It would be new data in the room. Ask again once slice 3 shows whether the host uses it.
4. **Do this repo's commits keep their claude.ai links?** Proposed: yes. The repo is public, so anyone can see them. According to Claude's documentation a session stays private until its owner shares it, but sharing one later opens it to readers of an old commit too. Without the links, matching by time and subject still found 90%.
