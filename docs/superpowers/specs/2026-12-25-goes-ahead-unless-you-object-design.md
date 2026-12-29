# "Goes ahead at 3 pm unless you object"

Status: proposed, for review before any code.

Some of what agents ask a person for could simply be done, and undone if the person minds. This lets a person say: for these kinds of ask, if I haven't objected by the time shown, go ahead. It is off until a person turns it on, and it covers only what can be undone. The Owner can also allow high-risk changes, one project at a time, when they are explicitly reversible.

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
- **The added kind (section 4) helps at Senior**, where high-risk merges ask. At YOLO those go ahead too, unless the Owner fine-tuned it to ask.

So the first build is one measured trial, for merges only, and nothing follows until its numbers are in (section 8).

## 2. What can go ahead by default

Yoke decides from a fixed list, in code. An agent can't argue something onto it.

| Kind | Only when | Undo |
|---|---|---|
| **Merge** | One pull request, in the project's own repository, at one named commit. The task is `risk:low` or `risk:medium` | A pull request that reverts it, through the usual review |
| **Deploy** (after the trial) | One named target, one named commit, and the version to go back to. The task is `risk:low` or `risk:medium` | Put the earlier version back |

Anything else asks and waits, as now. In particular:

- **High risk**, unless the Owner added it (section 4), and **very high risk**, always.
- **A task with no risk label, or with two.**
- **Work an invited person asked for.** Their message never authorizes a merge, and silence doesn't change that. When the message a task cites can't be found, it waits too. A task an agent filed on its own, citing no message, can have a clock.
- **A task held because two people's asks conflict** (`one-reading`), or with an open design question (`discussion`). No timer picks a side.
- **A permission prompt on an agent's screen.**
- **A question about a choice.** Agents already settle the undoable ones themselves, and the question routing design (#3223) covers the rest.

It is offered at Teammate and above. At Intern and Apprentice, agents only propose, and silence shouldn't change that. An agent with its own lower level goes by that level.

### Never by silence

These are the Owner's alone, whatever is turned on and at every level, YOLO included. They come from the Very high definition and the "Always ask" line in `risk.rs`, which stay as they are:

- spending money;
- **privacy or legal commitments**, the license included;
- **production changes that could lock people out**, whatever risk label the task has;
- deleting what can't be recovered, and rewriting history;
- replacing or revealing secrets, keys or passwords;
- a sign-in, a code, or a device in someone's hands;
- acting as the Owner with people outside the project;
- a new kind of data leaving the Mac;
- letting someone into a project, or changing anyone's role;
- changing Autonomy, or this setting.

An agent whose work includes any of these adds no line (section 3), so there is no clock.

## 3. The clock

An agent asks as it does today, with an `Unblock:` comment and `needs-you`. When the ask is one the list allows, it adds a line after a blank one, in the form in section 6. The line only says what the ask is. Yoke decides whether it gets a clock and when that ends. **The agent never sets the time.** Without the line, or with one Yoke can't read, the ask waits as it does now.

**How long.** 4 hours of notice, counted from 9 am to 6 pm on weekdays, by the Mac's clock. The Owner can change the hours, the days and the notice; 1 hour is the least.

> Asked on Monday at 11 am: goes ahead at 3 pm. Monday at 4 pm: Tuesday at 11 am. Friday at 4 pm: Monday at 11 am.

**Time counts only when the person could have seen it.** The clock is paused, and says why, while any of these holds:

| Paused because | Until |
|---|---|
| Everything is stopped | Resume. The clock then **starts again from the beginning** |
| The person is **Away**, by hand or automatically | They are Here again. No text goes out, and time Away never counts, until slice 2 |
| The ask hasn't been shown | Its card is in the Inbox and macOS has taken its notification |
| Yoke just started, the Mac just woke, or the person just came back Here | 30 minutes have passed, whatever was counted before |
| It is outside the hours or days | They begin again |

Time asleep or quit isn't counted either. Whenever a clock is paused, the time shown moves later. Yoke can know that it showed the ask, not that anyone read it, so the card and the log say "No one objected", never "Approved".

### An objection

**Every supported way of objecting does the same thing, and it lasts.** The clock ends, the ask waits for the Owner like any other, and **that task never gets a clock again**: not for a reworded ask, a new commit or a new pull request, and not after a restart. Otherwise an agent could ask until nobody was looking. The ways are:

- **Object**, on the card, the Board or the task's details.
- **A comment on the task written in Yoke**, on the Mac or from the phone app, whatever it says. Yoke doesn't judge the words. The one exception is exactly "Approved. Go ahead." when Yoke itself recorded that the Owner pressed Approve or wrote it in Yoke. That is a yes.
- **Any other new comment in the tracker**, except one that starts with `Log:` or is a new `Unblock:`. Yoke can't tell who wrote it, so it counts as an objection by "Not known". That includes "Approved. Go ahead.": without Yoke's own record that it came from the Owner, those words never authorize anything, whatever author the tracker shows.
- **Object from a shared project** (slice 5).

An objection is written down before anything else happens to that task. If it comes after dispatch (`sending` or later), it is too late to stop the clock. It is still recorded for good, and that task never gets a clock again, but it doesn't start Undo: Yoke shows the Owner who objected and offers Undo (section 5). Only the Owner can start it.

### What else ends a clock

Turning the setting off, a change of Autonomy level, or a change of risk label ends it, and the ask waits. These aren't objections: a later ask can have a clock if it qualifies then. A new commit or a new `Unblock:` replaces the ask, and its clock starts from the beginning.

### When it runs out

Yoke reads everything again: the setting, the level, the labels, the comments, and the pull request's state and head. If anything can't be read, nothing goes ahead, and the card says "Couldn't check, so this is waiting for you".

If all of it holds, Yoke tickets the agent that asked, or the lead if that agent has gone. The ticket is one line, marked as from Yoke and not a person:

> No one objected by 3:00 pm. Go ahead with merging acme/app#12 at 6e4db115, and nothing else. The usual review, checks and merge queue still apply.

It is written down before it is sent, and never sent twice. If the swarm didn't confirm it, the card says so and waits for the person.

## 4. What the Owner can add

**One kind: high-risk merges, and later deploys, that are explicitly reversible.** It is off, set for each project, and turned on by neither the main setting nor YOLO. The Owner ticks "I'm responsible for what goes ahead."

High risk covers sign-in, billing, stored data and migrations, where a revert often isn't enough. So each ask must also:

- say how it is undone, and that nothing is left behind afterwards. One that leaves anything behind waits;
- name another agent that checked the undo at that exact commit, in a `Log:` comment of its own on the task;
- have none of what section 2 says is never by silence.

The card shows the undo and who checked it. All of section 3 applies.

**Deferred, and not offered in any slice here:**

- **Spending**, until two things exist: a maximum that whoever takes the money enforces, such as a card or account with its own cap, and a monthly reservation Yoke writes down before anything is spent and that survives a restart. What an agent says something will cost is not a limit.
- **Messages to outside people**, until something other than the agent limits what is sent and to whom. The safe outputs design (#3225) proposes that check.

Each comes back as its own design. Until then both ask and wait, at every level.

## 5. What people see

**Settings → Autonomy → Fine-tune this level**, one line and a switch, which only the Owner has:

> **If I don't answer:** Keep waiting | Go ahead after 4 working hours, for merges that can be undone

The hours and days are under it, shown once it is on. At a level where agents already do all of this, it says so: "At YOLO, agents already do these without asking."

**In the Inbox**, a section of its own above the rest, always open: **Goes ahead unless you object**. Each card has what will happen, why, how it is undone, and:

> Goes ahead at 3:00 pm · **1 Object** · **2 Go ahead now**

- It is **amber**: it waits, and nothing is stuck without the person. An ask whose clock has ended turns red and joins Needs you. The two counts are separate, and the same everywhere.
- A paused clock says why: "Paused until 9 am", "Paused while you're Away".
- **Object** says what it does: "Agents will wait for you on this task from now on."
- The Board's card and the task's details show the same words and buttons. An older Yoke shows a red ask, because the task keeps `needs-you`; it may also show the agent's added line as text among the comments.

**When it goes ahead**, a notification and a line in the project's chat, as Yoke: "No one objected, so I told birch to merge #12." It says **merged** only once GitHub does. The line has **Undo** and **Stop asking this way**.

**Undo**, which only the Owner can start:

- **Not merged yet:** the agent is told to stop. If it merges anyway, the line says so and offers Undo again.
- **Merged:** the agent is asked for a pull request that reverts it. The Owner's press approves that one revert and nothing else.
- It says "Undo asked for" until GitHub shows the revert merged, then "Undone". One the swarm didn't confirm says so.
- While everything is stopped it is written down, and sent on Resume.
- After any Undo, that task gets no clock again, as after an objection.

## 6. The contract

One set of names and values, used by every slice, on the Mac and in the room. Everything here is kept in Yoke's own folder, not in the tracker, which agents write directly. Examples are complete.

**The line an agent adds.** The three kinds:

```json
{"kind": "merge", "pr": "acme/app#12", "head": "6e4db11516d6cc6a78a3ec98100364e606a929d8"}
{"kind": "deploy", "target": "acme.com", "head": "6e4db11516d6cc6a78a3ec98100364e606a929d8", "back_to": "41c09aa2f0b7c3d95e1a8846c2d7f3b09a5e6c14"}
{"kind": "high_risk_merge", "pr": "acme/app#14", "head": "93b7e0c5a1d24f86b3e9c07512fa68d4e7b1a930", "undo": "Revert the pull request. The old sign-in page comes back.", "leaves_behind": [], "checked_by": "cedar"}
```

Each goes in the comment as `<!-- yoke:goes-ahead {...} -->`. A field Yoke doesn't know, or one missing, means no clock. `high_risk_deploy` has the fields of both.

**A person** is always `{"id", "name", "kind"}`. The Owner's id is `host`, a member's is their room id, and an agent has `null`. `kind` is `person` or `agent`. Not known is `null`, never a guess.

**The setting**, `consent.json`. Not in `risk-levels.json`, because an older Yoke refuses that whole file over a field it doesn't know:

```json
{"version": 1, "rev": 7,
 "main": {"on": true, "by": {"id": "host", "name": "Dana", "kind": "person"}, "at": 1798400000000},
 "notice_minutes": 240, "from": "09:00", "to": "18:00", "days": ["mon", "tue", "wed", "thu", "fri"],
 "added": [{"kind": "high_risk", "project": "p1", "changes": ["merge"], "on": true,
            "by": {"id": "host", "name": "Dana", "kind": "person"}, "at": 1798400600000}]}
```

`main.by` is who turned the main setting on or off last; each added kind has its own `by`. `rev` goes up with every change. Each change is a line in `consent.jsonl`, which is its undo. Undo can turn a kind off, but not on:

```json
{"at": 1798400000000, "rev": 7, "by": {"id": "host", "name": "Dana", "kind": "person"}, "change": "main_on", "before": {"on": false}, "after": {"on": true}}
```

**A clock**, in `consent-clocks.json`, one for each task that has had one. This one was asked on a Monday at 11 am and is paused because Dana went Away at 12:30:

```json
{"version": 1, "projects": {"p1": {"ab12": {
  "clock": "ck-01MB3C", "rev": 4,
  "ask": {"hash": "sha256:9b1c4f0e", "agent": "birch", "at": 1798484400000},
  "request": {"kind": "merge", "pr": "acme/app#12", "head": "6e4db11516d6cc6a78a3ec98100364e606a929d8"},
  "risk": "medium",
  "rule": {"kind": "main", "rev": 7, "set_by": {"id": "host", "name": "Dana", "kind": "person"}},
  "accountable": {"id": "m7", "name": "Priya", "kind": "person"},
  "requester": {"id": null, "name": "finch", "kind": "agent"},
  "notice_ms": 14400000, "counted_ms": 5400000,
  "shown": {"inbox_at": 1798484400000,
            "notification": {"state": "handed_over", "at": 1798484400000},
            "away_text": {"state": "not_sent", "at": null}},
  "state": "paused", "paused": {"why": "away", "since": 1798489800000}, "goes_ahead_at": null,
  "objected": null, "ended": null, "told": null, "undo": null}}}}
```

| Field | Values |
|---|---|
| `state` | `running`, `paused`, `objected`, `ended`, `sending`, `told`, `unconfirmed` |
| `paused.why` | `stopped`, `away`, `not_shown`, `grace`, `hours`. When several hold, the first in this order |
| `notification.state` | `not_sent`, `handed_over`, `failed`. Only `handed_over` lets time count |
| `away_text.state` | `not_sent`, `pending`, `attempted`, `sent`, `uncertain`, `failed`. Until slice 2 it is always `not_sent`, and Away pauses. After it, only `sent` lets time Away count |
| `rule.kind` | `main` or `high_risk`. `set_by` is whoever turned on that rule |
| `ended.why` | `answered`, `setting_off`, `level_changed`, `risk_changed`, `replaced`, `couldnt_check` |
| `goes_ahead_at` | Set only while `running` |

The last four fields, once each happens:

```json
{"objected": {"by": {"id": "host", "name": "Dana", "kind": "person"}, "via": "phone_comment", "at": 1798491600000}}
{"ended": {"why": "risk_changed", "at": 1798491600000}}
{"told": {"agent": "birch", "message": "01MB4D", "at": 1798498800000}}
{"undo": {"by": {"id": "host", "name": "Dana", "kind": "person"}, "asked_at": 1798502400000, "what": "revert", "state": "asked", "pr": null, "done_at": null}}
```

`objected.via` is `button`, `board_comment`, `phone_comment`, `tracker_comment`, `text_reply` or `room`. `undo.what` is `stop` or `revert`, and its `state` is `waiting_for_resume`, `asked`, `unconfirmed` or `done`. An objection after dispatch sets `objected` and leaves `state` and `undo` as they were. A record with `objected` or `undo` is kept as long as the task exists. That record, not the state of any one clock, is what refuses a new one.

If either file can't be read, or a newer Yoke wrote it, every ask waits.

**The audit log.** Starting, pausing for Stop, an objection, ending, going ahead and Undo are each an entry, in the form the log has today. Three people can be involved, each in a field of their own, and none stands in for another:

```json
{"id": "01MB4E", "at": 1798498800000, "project": "p1", "kind": "consent",
 "action": "No one objected by 3:00 pm: told birch to merge acme/app#12",
 "actor": {"name": "Yoke", "kind": "yoke"}, "agent": "birch",
 "accountable": "Priya", "requester": "finch",
 "approval": {"mode": "rule", "by": "Dana", "rule": "No objection by 3:00 pm: merge"},
 "credential": "unknown", "link": "task:ab12", "input": "sha256:9b1c4f0e", "retention": "keep", "prev": "sha256:77de02ab"}
{"id": "01MB4F", "at": 1798491600000, "project": "p1", "kind": "consent",
 "action": "Objected in the shared project: no clock on this task again",
 "actor": {"name": "Priya", "kind": "person", "id": "m7"}, "agent": "birch",
 "accountable": "Priya", "requester": "finch",
 "credential": "unknown", "link": "task:cd34", "retention": "keep", "prev": "sha256:c0411f9e"}
```

- `accountable` is the task's Accountable person. The log fills in the project's today, so this entry has to pass the task's.
- `requester` is who asked for the work. `approval.by` is who turned the rule on. Someone who said nothing is never named as approving.
- `mode: rule` is a value the log already has, so older versions can read it.

**In the room** (slice 5), sealed. The task list the Owner's Yoke already sends gains one key, `consent`, with an entry for each task that has a clock or has lost it:

```json
{"beads": [{"id": "ab12", "title": "Bigger export button", "status": "open", "labels": ["needs-you", "risk:medium"]}],
 "omitted": 0, "omitted_open": 0,
 "consent": {"ab12": {"clock": "ck-01MB3C", "rev": 2, "state": "running", "paused": null, "goes_ahead_at": 1798498800000,
                      "what": "Merge acme/app#12", "undo": "A pull request that reverts it", "objected": null}}}
```

An objection travels as members' other asks do, and gets one of three answers:

```json
{"ask": {"do": "object", "bead": "ab12", "clock": "ck-01MB3C"}, "reply": "<one-time key for the answer>"}
{"objected": {"bead": "ab12", "by": {"id": "m7", "name": "Priya", "kind": "person"}, "at": 1798491600000}}
{"objected": {"bead": "ab12", "by": {"id": "m7", "name": "Priya", "kind": "person"}, "at": 1798502400000}, "late": "Your objection is recorded, but it came after Yoke started telling birch to go ahead. Only Dana can undo it, and Yoke is asking Dana now."}
{"error": "Only people who can work on this project can object."}
```

- It applies to the task, even when `clock` has been replaced since. Sending it twice changes nothing.
- The answer with `late` is for an objection after dispatch. It is recorded like any other and prompts the Owner, but starts no Undo.
- The Owner's app takes the person from the room's own member list, never from the ask, and checks they are admitted and not a Viewer.
- An older Yoke that joined shows a plain red ask. An older Owner's Yoke sends no `consent`, so there is no Object to press.

**What leaves the Mac.** In the trial, nothing new. Reading the pull request uses the GitHub sign-in and reads Yoke already has. Slices 2 and 5 each send something new, and each needs its own approval first.

## 7. Known limits

- **It binds agents that follow their instructions.** One with the person's GitHub sign-in could merge without asking, today as well.
- **An agent running as the same macOS user can edit these files.** The log shows only changes made in Yoke.
- **The risk label is the agent's own**, and Yoke can't see that a merge holds a migration, a privacy commitment or a lockout. The review each pull request needs is the check on that. A corrected label ends the clock.
- **A revert puts the code back, not what happened while it was live.**
- **Words in the project's chat don't stop a clock.** The card says to press Object or comment on the task.
- **Automatic Away pauses clocks too**, so for someone who has it on, 4 hours can take days.

## 8. Order, and what done means

**Required first:** the task that shows "Safe to try" or "Asks first" on each task is on main before any of this is built. It gains a third state: "Goes ahead unless you object". That task, `task-4ofxh.19`, is now recorded in the tracker as a prerequisite of this one. The dependencies between the slices below are registered when the slices are filed.

**Slice 1, the trial: merges, for the Owner, off by default.** The setting, the line agents add, the clock, the card, Object, going ahead, Undo, Stop and the log land together, since a clock without all of them isn't safe. Tests show:

- **Off:** with the setting off, or a file unreadable, no ask ever goes ahead.
- **Not on the list:** each case in section 2 gets no clock, and neither does a high-risk task.
- **Objections:** by Object, and separately by a comment from the phone. After each: Yoke restarts, the agent posts a reworded ask at a new commit, and there is no clock. The same for a Board comment and a tracker comment. A `Log:` comment and a new `Unblock:` are not objections. "Approved. Go ahead." is a yes only with Yoke's own record that the Owner gave it; the same words written straight to the tracker, even under the Owner's name, are an objection by "Not known".
- **At the deadline:** an objection one second before it wins; one after dispatch is recorded, prompts the Owner and starts no Undo until the Owner presses it, and the task gets no clock again, across a restart; a moved head sends nothing.
- **Time:** the three times in section 3, a change to summer time, a weekend, a Mac asleep past the deadline, and the 30 minutes after a start, a wake and coming back Here.
- **Away:** switching to Away, by hand and automatically, pauses the clock and sends no text. Here continues it from what was counted. Hours spent Away are never counted.
- **Stop:** it pauses the clock, an objection made while stopped is kept, and Resume starts from the beginning.
- **Undo:** before the merge, after it, when the agent merges anyway, when the swarm doesn't confirm, and while stopped. "Undone" appears only once GitHub shows the revert merged. Pressing twice sends one ticket. No clock on that task afterwards, across a restart.
- **Once:** a crash between writing and sending sends at most one ticket.
- **Who:** one task where Priya is Accountable, finch asked for the work and Dana turned the rule on. A test for each name, changing only that person, shows only that field change. An objection by someone Yoke can't name says "Not known".

**Then stop, and decide.** 30 days after the trial is released, count from the log, on the Macs of those who turned it on and agree to share the numbers: how many went ahead, were objected to and were undone. The lead records the numbers and the decision here. **No later slice starts before that.** Under one a week, or more than 1 in 10 undone: take it out.

If it stays, in this order:

2. **Counting while Away.** Two conditions first: the new text is approved, and a reply to it reliably becomes an objection. The text goes to the person's own private chat, by the way Away copies go, with the task's title, what will happen and when. **Any** reply to it objects; going ahead now is only in Yoke. A reply Yoke can't match to one text pauses every clock it texted about, until the person answers in Yoke. Done when tests show:
   - time counts after `sent`, and stays paused after `pending`, `attempted`, `uncertain` and `failed`, none of which is sent again by itself;
   - a reply objects, and lasts across a restart, like the ways in slice 1;
   - coming back Here before the text goes means it isn't sent;
   - Stop prevents a text that hasn't gone, and Resume starts the clock from the beginning, with a new text.
3. **Deploys.** Done when one with no version to go back to gets no clock, Undo names the right version, and "Undone" waits for that version to be live.
4. **Reversible high-risk merges.** Done when each condition in section 4 is refused when it alone is missing, also at a YOLO fine-tuned to ask, and when turning it on in one project does nothing in another.
5. **Shared projects.** Its new data needs approval first. Admins, Team leads and Collaborators see the clock and can object; Viewers only see it. Only the Owner can change the setting, press Go ahead now or start Undo. Until then the card in a shared project says that only the Owner can object. Done when tests show:
   - one test each: an Admin, a Team lead and a Collaborator objects, and the log names that person;
   - a Viewer, someone not yet let in and someone removed are refused, and the clock goes on;
   - an objection lasts across a restart of either Mac, and a reworded ask gets no clock;
   - two members with one name are told apart by id;
   - an objection to a clock since replaced still counts, and a repeat changes nothing;
   - a member's objection after dispatch is recorded under that member's name, lasts across a restart, gets the answer with `late` and prompts the Owner. No Undo starts until the Owner presses it;
   - an ask to change the setting, to go ahead now or to start Undo, from anyone but the Owner, is refused;
   - an older Yoke on either side leaves the ask waiting.

**What else changes with the trial:** the preamble says when to add the line, that nothing in "Never by silence" gets one, and what "No one objected" allows. AGENTS.md gains this in two places: the rule that merges at or above the threshold ask, and the list of cases where Yoke tickets an agent itself. The five reasons for `needs-you`, and the "Always ask" line, stay as they are.

## 9. Proposed defaults, awaiting the lead

None of these is decided yet. The Codex design review's view is under each, and the design above follows it.

1. **Build it, given that it would settle none of the 39 asks waiting now?** Proposed: the merge trial only, then decide on its numbers.
   *Review: one measured merge-only trial, after the task that shows Safe to try or Asks first, off by default.*
2. **What can the Owner add?** Proposed: high-risk changes that are explicitly reversible.
   *Review: only those. Defer spending and outside messages.*
3. **How long?** Proposed: 4 hours, from 9 am to 6 pm on weekdays.
   *Review: four working hours, weekdays by default, keeping the 30 minutes after a wake.*
4. **Who can object in a shared project?** Proposed: everyone let in except Viewers.
   *Review: agrees. Only the Owner controls the setting and going ahead at once.*
5. **May Yoke text the person about a clock while they are Away?** Proposed: not in the trial. Clocks pause.
   *Review: only after the text is approved and replies are shown to work as objections. Otherwise pause.*
