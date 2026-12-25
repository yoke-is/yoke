# "Goes ahead at 3 pm unless you object"

Status: proposed, for review before any code.

Some of what agents ask a person for could simply be done, and undone if the person minds. This lets a person say: for these kinds of ask, if I haven't objected by the time shown, go ahead. It is off until a person turns it on, and it covers only what can be undone. A person can add named kinds that agents never do by default, such as spending, each with its own limits.

It is consent, not consensus: nobody has to agree, but anyone who may object can stop it.

## 1. What exists, and who this helps

Autonomy has two answers today. Below a risk level, agents act. At or above it, they ask and wait, however long that takes. This adds a third between them: ask, wait a set time, then go.

What waits on the person in Yoke's own project, read from its tracker on 2026-12-25:

| | Count |
|---|---|
| Tasks waiting on the Owner now | 39 |
| Of those, a merge or deploy that section 2 would cover | **0** |
| Tasks that ever asked for an approval, 13 to 25 December | 94 |
| Of those, a merge, deploy or install that could be undone | about 1 in 4 |
| The same, for asks since 21 December | 3 of 21 |
| Asks later answered with the words the Approve button posts | 17 |
| Of those, waited more than 4 hours | 9 |

"Could be undone" is one reading of each ask's first lines, so take it as rough. The 39 are sign-ins, things to try on a real Mac, spending, and choices of policy.

Two things follow:

- **By default this does nothing at YOLO, and little at Senior.** Undoable work at low and medium risk already goes ahead there. It helps at **Teammate**, the level a new install starts at, where every medium-risk merge asks, and at Senior for deploys.
- **At YOLO only the kinds a person adds (section 4) change anything.**

So it is built small, and counted (section 8).

## 2. What can go ahead by default

Yoke decides from a fixed list, in code. An agent can't argue something onto it.

| Kind | Only when | Undo |
|---|---|---|
| **Merge** | One pull request, in the project's own repository, at one named commit. The task is `risk:low` or `risk:medium` | A pull request that reverts it, through the usual review |
| **Deploy** | One named target, one named commit, and the version to go back to. The task is `risk:low` or `risk:medium` | Put the earlier version back |

Anything else asks and waits, as now. In particular:

- **High and very high risk.** High covers sign-in, billing, stored data and migrations, which a revert doesn't undo.
- **A task with no risk label, or with two.**
- **Work an invited person asked for.** Their message never authorizes a merge, and silence doesn't change that. When the message a task cites can't be found, it waits too.
- **A task held because two people's asks conflict** (`one-reading`), or with an open design question (`discussion`). No timer picks a side.
- **A permission prompt on an agent's screen.**
- **A question about a choice.** Agents already settle the undoable ones themselves, and the question routing design (#3223) covers the rest.

It is offered at Teammate and above. At Intern and Apprentice, agents only propose, and silence shouldn't change that. An agent with its own lower level goes by that level.

## 3. The clock

An agent asks as it does today, with an `Unblock:` comment and `needs-you`. For the two kinds above it adds a line after a blank one:

```
<!-- yoke:goes-ahead {"kind":"merge","pr":"acme/app#12","head":"6e4db115..."} -->
<!-- yoke:goes-ahead {"kind":"deploy","target":"acme.com","head":"6e4db115...","back_to":"41c09aa2..."} -->
```

The line only says what the ask is. Yoke decides whether it gets a clock and when that ends. **The agent never sets the time.** Without the line, or with one Yoke can't read, the ask waits as it does now.

**How long.** 4 hours of notice, counted only between 9 am and 6 pm on the Mac's clock. Both can be changed; 1 hour is the least.

> Asked at 11 am: goes ahead at 3 pm. Asked at 4 pm: goes ahead at 11 am tomorrow. Asked at midnight: goes ahead at 1 pm.

**Time counts only when the person could have seen it:**

- Yoke is running and the Mac is awake. Time asleep or quit isn't counted, and the time shown moves later.
- The card is in the Inbox and its notification has been handed to macOS. While the person is Away, a text to their phone with the ask and its time must also have been recorded as sent. One marked uncertain or failed doesn't count. That text is new: today Yoke texts agents' chat replies, not waiting tasks.
- After Yoke starts or the Mac wakes, at least 30 minutes must pass, whatever was counted before.

Yoke can know that it showed the ask, not that anyone read it. The card and the log say "No one objected", never "Approved".

**What ends the clock.** The ask then waits for an answer like any other:

- Someone presses **Object**.
- Any new comment appears on the task, unless it starts with `Log:`. Yoke doesn't judge whether the words are an objection. A comment sent from the phone counts, so the phone needs nothing new to stop one.
- The setting is turned off, the Autonomy level changes, or the risk label does.
- **Stop.** After Resume, each clock starts again from the beginning.

A new commit or a new `Unblock:` is a new ask, with a new clock. **Not after an objection:** once someone has pressed Object, that task gets no clock again, however it is asked. Otherwise an agent could ask until nobody was looking.

**When it runs out**, Yoke reads everything again: the setting, the level, the labels, the comments, and the pull request's state and head. If anything can't be read, nothing goes ahead, and the card says "Couldn't check, so this is waiting for you".

If all of it holds, Yoke tickets the agent that asked, or the lead if that agent has gone. The ticket is one line, marked as from Yoke and not a person:

> No one objected by 3:00 pm. Go ahead with merging acme/app#12 at 6e4db115, and nothing else. The usual review, checks and merge queue still apply.

It is written down before it is sent, and never sent twice. If the swarm didn't confirm it, the card says so and waits for the person.

## 4. Kinds a person can add

Even at YOLO, agents never do some things on their own. A person can let one of these go ahead on silence, one kind at a time:

| Kind | The person must set | Least notice |
|---|---|---|
| **High-risk merges and deploys** that can still be put back | Which project | 4 hours |
| **Spending** | The most for one ask, and the most in a month | 24 hours |
| **Messages to outside people** | Which configured contact. The card shows the exact words | 4 hours |

- Each has its own switch, all off. Turning on the main setting turns on none of them, and neither does YOLO.
- Turning one on takes a tick: "This can't always be undone. I'm responsible for what goes ahead."
- The card for one of these says **"Can't be undone"** where that is so, and has no Undo.
- An ask over a limit, or that states no amount, waits.
- **Yoke can't see a bill.** The limits are on what agents say something will cost. The card and Settings say this.
- An added kind lifts only its own rule from section 2. All of section 3 still applies.

**Never offered**, because silence can't do it or a mistake can't be repaired:

- a sign-in, a password, a code, or a device in someone's hands;
- deleting what can't be recovered, rewriting history, or replacing keys;
- a new kind of data leaving the Mac;
- legal terms, or the license;
- letting someone into a project, or changing anyone's role;
- changing Autonomy, or this setting.

## 5. What people see

**Settings → Autonomy → Fine-tune this level**, one line and a switch:

> **If I don't answer:** Keep waiting | Go ahead after 4 hours, for merges and deploys that can be undone

The hours and the added kinds are under it, shown once it is on. At a level where agents already do all of this, it says so: "At YOLO, agents already do these without asking. Only the kinds you add below change anything."

**In the Inbox**, a section of its own above the rest, always open: **Goes ahead unless you object**. Each card has what will happen, why, how it is undone, and:

> Goes ahead at 3:00 pm · **1 Object** · **2 Go ahead now**

- It is **amber**: it waits, and nothing is stuck without the person. An ask whose clock has ended turns red and joins Needs you. The two counts are separate, and the same everywhere.
- A clock that isn't running says why, such as "Paused until 9 am".
- The Board's card and the task's details show the same words and buttons. An older Yoke shows a red ask, because the task keeps `needs-you`; it may also show the agent's added line as text among the comments.

**When it goes ahead**, a notification and a line in the project's chat, as Yoke: "No one objected, so I told birch to merge #12." It says **merged** only once GitHub does. The line has **Undo** and **Stop asking this way**.

**Undo** before it has happened tells the agent to stop. After, it asks the agent for the undo in section 2, and says "Undo asked for" until that is done. An agent that has already merged can't be called back, so the line never promises that.

## 6. What is kept

In Yoke's own folder, not in the tracker, which agents write directly:

`consent.json` holds the setting. It isn't in `risk-levels.json`, because an older Yoke refuses that whole file over a field it doesn't know.

```json
{"version": 1, "on": true, "notice_minutes": 240, "from": "09:00", "to": "18:00",
 "added": [{"kind": "spending", "per_ask": 50, "per_month": 200, "currency": "USD",
            "notice_minutes": 1440, "by": "Dana", "at": 1798200000000}]}
```

`consent-clocks.json` holds one record for each task that has had a clock:

```json
{"p1": {"ab12": {"ask": "sha256:9b1c...", "kind": "merge", "pr": "acme/app#12", "head": "6e4db115...",
                 "agent": "birch", "counted_ms": 5400000, "shown_at": 1798200000000, "state": "running"}}}
```

`ask` covers the whole comment. `state` is `running`, `ended`, `objected`, `sending`, `told` or `unconfirmed`. An `objected` record stays until the task closes.

If either file can't be read, or a newer Yoke wrote it, every ask waits.

**The log.** Each change to the setting is a line in `consent.jsonl` with who made it and the setting before and after, which is its undo. Undo can turn an added kind off, but not on. In the project's audit log:

- each clock started, each objection with who objected, each one that went ahead, and each undo;
- one that went ahead uses the approval the log already has for this, so older versions can read it:

```json
{"approval": {"mode": "rule", "by": "Dana", "rule": "No objection by 3:00 pm: merge"}}
```

`by` is who turned the rule on, never someone who said nothing. A change to the setting goes in the audit log of every project it covers.

**What leaves the Mac.** One new kind of text, and only while the person is Away: the task's title, what will happen and when, to their own private chat, by the way Away copies already go. It needs its own approval (section 9). Reading the pull request uses the GitHub sign-in and reads Yoke already has.

## 7. Limits to be honest about

- **It binds agents that follow their instructions.** One with the person's GitHub sign-in could merge without asking, today as well. This changes when an agent is told yes, not what it is able to do.
- **An agent running as the same macOS user can edit these files.** The log shows only changes made in Yoke.
- **The risk label is the agent's own.** A migration labelled medium would get a clock. The review each pull request needs is the check on that. The preamble tells reviewers to correct the label, and a changed label ends the clock.
- **A revert puts the code back, not what happened while it was live.**

## 8. Slices

The task that shows "Safe to try" or "Asks first" on each task lands before this. It gains a third state: "Goes ahead unless you object".

1. **Merges, for the Owner.** The setting, the line agents add, the clock, the card, Object, going ahead, Undo, Stop and the log. They land together, since a clock without all of them isn't safe. Tests show:
   - with the setting off, or its file unreadable, no ask ever goes ahead;
   - each case listed in section 2 gets no clock;
   - the three times in section 3's example, a change to summer time, a Mac asleep past the deadline, and a restart;
   - each thing that ends a clock ends it, a comment one second before the deadline included;
   - after Object, a new commit or a reworded ask on that task gets no clock, across a restart too;
   - otherwise a new commit restarts it, and a head that moved at the deadline sends nothing;
   - a crash between writing and sending sends at most one ticket;
   - a lapse is never recorded as a person's approval.
2. **Deploys**, once merges have run for two weeks. Done when one with no version to go back to gets no clock, and Undo asks for the right version.
3. **Added kinds**, one pull request each, high-risk merges first. Done when each is refused with its switch off at YOLO, over its limit, and with no amount stated, and when the monthly total survives a restart.
4. **Shared projects.** Admins, Team leads and Collaborators see the clock and can object. Viewers see it. It sends the time and the objection, sealed, through the room, which is new data and needs its own approval. Only the Owner can turn the setting on or press Go ahead now. Until this slice, the card in a shared project says that only the Owner can object.

**Count it.** 30 days after slice 1 is released, count from the log, on the Macs of those who turned it on and agree to share the numbers: how many went ahead, were objected to and were undone. **If it is under one a week, or more than 1 in 10 were undone, take it out** instead of building the rest.

**What else changes with slice 1:** the preamble says when to add the line and what "No one objected" allows. AGENTS.md gains this in three places: the rule that merges at or above the threshold ask, the list of cases where Yoke tickets an agent itself, and what Away copies. The five reasons for `needs-you` stay as they are. Slice 3 also changes the line every agent gets today, "Always ask before unrecoverable loss or irreversible commitments, regardless of overrides": agents still ask, and the kinds a person added are named as the only ones silence can settle.

## 9. Proposed defaults, awaiting DROdio

None of these is approved yet.

1. **Build it, given that it would settle none of the 39 asks waiting now?** Proposed: yes, slice 1 only, for people at Teammate, then count. Or: start with the added kinds, which are the part that would change anything at YOLO.
2. **Which kinds can a person add?** Proposed: the three in section 4. Deleting what can't be recovered stays out even as a choice. Or: let a person write their own kind in words, which leaves an agent to judge what fits it.
3. **How long?** Proposed: 4 hours, counted from 9 am to 6 pm, every day. Or: weekdays only.
4. **Who can object in a shared project?** Proposed: everyone let in except Viewers, because objecting only ever slows things down. Or: the Owner and the task's Accountable person.
5. **May Yoke text the person about a running clock while they are Away?** Proposed: yes, one text per ask, to their own private chat. Without it, clocks stop while they are Away.
