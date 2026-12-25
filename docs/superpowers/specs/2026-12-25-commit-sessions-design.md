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
| A task shows its pull requests | **Built** (`pull_requests/ship_board.rs`, `prPill.ts`) |
| Search tasks and chat | **Built.** ⌘K (`commandPaletteLogic.ts`) |
| Read an agent's words without tool output | **Built for agents of a running swarm.** `kitchen transcript` (drodio/kitchen-plow#13) |
| From a commit or pull request to the conversation behind it | **Missing** |
| Search what past sessions said | **Missing** |

## 2. What was measured

On one agents' Mac and this repo, on 2026-12-25. Only counts were read out.

**Commits already carry links.** Of the last 400 commits on main, 374 have a `Claude-Session:` line, and 98 name two or more sessions. They name 229 sessions, 61 of them on this Mac. So 136 of the 400 commits have a session here, and the other 264 need another Mac or have no link.

**Three ways to find the session of a commit that has no link**, tried on the 1,668 unmerged branch commits from the last 7 days whose link names a session on this Mac, so the right answer was known:

| Way | Found | Wrong | Why |
|---|---|---|---|
| The commit id printed in the conversation | 943 (57%) | 0 | 942 of them only because agents here run `git log` after committing. Git's own output line gave 1 |
| The commit's author time falls inside a `git commit` call | Not usable alone | | 1,008 commits had two or more sessions committing at that moment |
| **Author time, and the subject is in that call's text** | **1,388 (83%)** | **0** | No commit matched two sessions |

The third is the one to use. As a check, 3,638 more commits name a session that isn't on this Mac, and it matched none of them. It also found 36 commits that have no link at all. Git keeps a commit's author time and subject through a rebase, so a rebased commit should still match.

**Few conversations made commits.** About 10,500 Claude Code conversations were touched in those 7 days, 5.6 GB in all. 134 ran `git commit`; the 88 of those that also printed a commit's id hold 1.5 GB. Reading all 5.6 GB for the table took 19 seconds on three cores, so a search over the few that made commits needs no index.

**Not tested:**
- **Codex.** 204 Codex sessions were on this Mac, and none had run `git commit`. Slice 1 has to try it on a Mac where Codex does.
- **The 280 commits that were missed.** Their link still finds them, but why the call didn't match wasn't looked into.
- **Other repos.** This one keeps each commit's message in a squash merge. One that doesn't loses the links.

## 3. How a commit finds its session

First match wins:

1. **Its link.** A `Claude-Session:` line whose id is recorded in a session on one of the project's Macs.
2. **Time and subject,** as measured above. Two sessions that match count as no match.
3. **Its pull request.** A squash merge makes a new commit with a new time, so for a commit on the main branch Yoke takes the pull request that GitHub says it came from, and applies 1 and 2 to that pull request's own commits. A merged commit can have several sessions, and all are shown.
4. Otherwise: **Not known.** Never the nearest session, nor the agent the task is assigned to.

**An agent can write to these files, and can commit under any time and subject.** So this is a record for people to read. Nothing may use it to allow or refuse anything.

Ways that were considered and left out:

| Way | Why not |
|---|---|
| Have agents add a line of Yoke's own to each commit | Works only when the agent remembers, and puts the names of a private team's agents and tasks into public repos |
| Git notes | They would have to be set up in every clone, and git doesn't carry them through a rebase unless it is told to |
| Agent Trace records per line | Nothing here needs lines yet, and the format is a draft. The record below has what a later export would need except the lines |

## 4. What is kept

One file per project on the host's Mac, `commits/<project>.jsonl`, one line per commit and session. This is a whole line, spread out here:

```json
{
  "v": 1,
  "commit": "3f6d9ace42681872f6b5da784adcef8507996cea",
  "at": 1798225200,
  "cli": "claude",
  "session": "32a75959-adc3-4268-a202-7f4c0134ad46",
  "place": 48211904,
  "mac": null,
  "agent": "finch",
  "ticket": "17c2e0aa",
  "how": "time"
}
```

- `at` is the author time in Unix seconds. `place` is where the `git commit` call starts in the session's file, in bytes, or null when only the link matched. `mac` is null for the host's Mac, else the id Yoke has for the other one. `how` is `link` or `time`.
- `agent` and `ticket` are null for the person's own session. The ticket is the last one delivered before `place`.
- **No text is kept:** not the subject, a prompt, a reply or a path.
- A commit that isn't found isn't kept, so a later look can still find it.
- **Who asked** is not here. It belongs to the run, in the run attribution design (yoke-is/yoke#3220), and `ticket` is what joins the two. Neither design needs the other to land.

**When it looks.** Together with the read for the Shipped chart (`agent_sessions.rs`), from where that read stopped. Claude Code deletes conversations after 30 days unless told otherwise ([data usage](https://code.claude.com/docs/en/data-usage)), and closing a swarm deletes its agents'. The line outlives the conversation, so the agent and task are still known afterwards. Yoke doesn't change how long a CLI keeps its files, and makes no copy.

**Turning it off.** "Count agent sessions on this Mac" in Settings already covers this read, and turning it off deletes these files too. Its label has to say both. Nothing is read while everything is stopped. Removing the project deletes its file.

## 5. What the person sees

**On a pull request in the task panel,** one line: "Made by finch and otter · Dec 25". Commits that weren't found are counted in it: "2 of 9 commits not known". With none found there is no line.

**Read the conversation,** for the host only, opens the words around that commit: what the agent was told and what it said, without tool calls or their output. That is the same cut `kitchen transcript` makes. When the file is gone it says "This conversation is no longer on this Mac", and still names the agent and task.

**Search past sessions** is an entry in ⌘K, for the host only. It is a step of its own, not part of every keystroke, because it reads the files then and there. Results come in as they are found, newest first, each with its agent, task, date and the matching line. Closing it, or Stop, ends the read.

- It covers this project's sessions that made a commit. A session that only talked isn't searched, and the list says so.
- Nothing from a search is kept.
- Key-shaped words are hidden in what is shown, by the same `secrets::redact` as chat.

## 6. What the team can search

A conversation holds more than the work: other tasks, what the host typed in passing, and whatever a file contained. Hiding key-shaped words can't fix that. So **a conversation never goes to the room by itself,** and there is no switch that shares them all.

**Post to the channel.** While reading, the host selects some turns and presses it. They see exactly what will be posted, with keys hidden, and can edit it. It is then an ordinary chat message that says which agent, commit and task it came from. So:

- everyone in that channel finds it with the ⌘K they already have, and nothing new is needed to search it;
- it goes sealed, as any message does, and is deleted the same way;
- the project's activity log gets a line.

**The host's iMessages stay with the host.** Yoke already keeps them out of the room and out of Memory, and an agent's conversation can repeat them. So nothing can be posted from a session of a swarm that has taken one: the same check Memory makes before it reads such a swarm (`sparkle_transcripts_allowed` in `bridge.rs`), and it refuses when it can't tell. The preview also warns when the ticket came from a private channel and the chosen channel has other people in it.

This makes the team's searchable past the parts someone judged worth keeping, which is also what makes a search result worth reading.

Left out for now: putting a question to a finished session, as `gt seance` does. It would restart an old agent, on someone's login, to answer it. The host can already post the excerpt and ask a working agent.

## 7. Slices

In this order. 2 and 3 need 1; 4 needs 3; 5 needs 1.

1. **The record.** Nothing to see yet but its counts. Rules 1 to 4 for the host's Mac, written as in section 4, and a read-only dev command that prints counts. Done when tests on made-up sessions cover a link, a rebased commit, two sessions committing at once, a squash merge with two sessions, a torn last line and a deleted conversation, and the counts for one real project, including Codex, are added to section 2. **If it finds fewer than half of the commits known to be made on that Mac, or any wrong one, stop** and come back to this design.
2. **The line on a pull request,** in the host's window only until section 8's second choice is answered. Done when a pull request that two agents worked on names both, and one with an unknown commit counts it.
3. **Read the conversation, and post part of it.** Needs `kitchen transcript` to read a session by its id, since it now reads only an agent that is still in the swarm. Done when the host can go from a merged pull request to the words around a commit of it, no tool output is shown, what is posted is what the preview showed, and a session of a swarm that took an iMessage can't be posted from. **Then count how often it is opened, for two weeks. Under five times, stop here.**
4. **Search past sessions.** Done when a word said in a made-up session is found, one that appears only in tool output isn't, and Stop ends a search under way.
5. **Agents on other Macs.** The same read runs there over the existing SSH connection, and only the lines of section 4 come back. Done when the same made-up sessions give the same lines both ways, and a Mac that can't be reached makes its commits "not checked" rather than "not known".

## 8. Proposed defaults, awaiting DROdio

None of these is approved yet.

1. **Who may read a conversation?** Proposed: only the host, and others see what the host posts. Or: Owners too, which would send a new kind of data off the Mac.
2. **May invited people see "Made by finch"?** Proposed: yes, the agents' names and the date only. They already see the project's agents and its tasks, but this line is new data in the room, so it needs an answer.
3. **Do this repo's commits keep their claude.ai links?** Proposed: yes. The repo is public, so anyone can see them. According to Claude's documentation a session stays private until its owner shares it, but sharing one later opens it to readers of an old commit too. Without the links, rule 2 still found 83%.
