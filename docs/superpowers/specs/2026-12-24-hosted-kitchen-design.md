# Hosted Kitchen: agents on a machine Yoke runs, paid in credits

Date: 2026-12-24 · Status: draft for DROdio. Nothing here is built, bought or agreed with another company.

**What DROdio decided (2026-12-24):** Yoke hosts this on yoke.is as a service that costs credits. So Yoke runs the machines, people's code lives on them, and use is charged in Yoke credits. This replaces the first recommendation of the hosted-machine research (draft PR #3093), which was that people rent their own machine. The rest of that research is the starting point here.

**Still DROdio's:** contacting Anthropic, OpenAI and the hosting company (C), trial spending (D), and talking to Plow (F). §10 lists each piece that waits for them.

## 1. What a person gets

1. On yoke.is, in a project on Yoke's server, they press **Run agents in the cloud**. They see the size, the price per hour and a monthly cap before anything starts, and that signing in needs Yoke for Mac.
2. A minute or so later they have their own Linux machine, listed beside their Macs.
3. They sign in to Claude or Codex on that machine themselves, in a terminal, and give it access to the repositories they choose.
4. They add agents to it as they would on a Mac.
5. It sleeps when no agent is working, and wakes when there is something to do. Asleep, it costs almost nothing.
6. **Stop** ends its agents and stops it. **Delete** removes it and its disk.

"Hosted Kitchen" is the name DROdio used. The machine runs **Yoke's node**, not the Kitchen program. Yoke is moving its agents from Kitchen to the node, and the node already has the outbound connection, pairing, leases and Stop that this needs (`2026-12-19-yoke-nodes-design.md`). No name may include "Claude Code" or suggest that Anthropic made it [A1].

**Not in this design:** Mac machines, a machine shared by two people, self-hosted machine services, and paying for anyone's Claude or Codex use.

## 2. The parts

| Part | Where it runs | What it does |
|---|---|---|
| **Yoke's server** | Cloudflare, as today (`relay/`) | Sign-in, projects, credits, the machine's node connection |
| **Machine service** (new) | Cloudflare, a separate Worker with no public address | Creates, starts, stops and deletes machines, and meters them. The only holder of the hosting company's key |
| **The machine** (new) | The hosting company | One Linux virtual machine for one person: Yoke's node, Claude Code, Codex, their code |
| **Sign-in terminal** (new) | The person's own Terminal, over SSH to the machine | Where they sign in to Claude, Codex and Git |

Yoke's server reaches the machine service through a private binding between Workers. A fault in a public route then can't reveal the hosting key, and can ask only for the operations in §4.

### Which host

**Recommended: Fly.io Sprites.** The research priced Fly.io's ordinary machines. Sprites are a different Fly.io product, made for agents, and fit better:

| Need | Sprites [S1–S5] |
|---|---|
| A wall between people | Each is its own virtual machine |
| A disk that lasts | Survives sleep and moves between hosts. Up to 1 TB, billed on what is stored |
| Pay only while working | CPU and memory are billed per second of use while awake. Asleep, only storage |
| Yoke can start it but not look inside | Tokens can allow create, start, stop and delete without allowing commands or file access |
| Sleep that the node controls | A program inside can hold the machine awake for up to an hour at a time |

Three limits matter:

- **Fly.io's standard terms** cover the customer's "internal use" and forbid use "for the benefit of a third party" [F1]. Yoke needs written permission before anyone outside the team uses this.
- **Virginia only.** Sprites 2 has one region, and isn't yet covered by Fly.io's SOC 2 report or its EU data processing terms [S1]. Don't offer it to people in the EU until that changes or a lawyer agrees.
- **Its network filter opens encrypted traffic** to inspect it [S5]. It would see sign-ins to Claude, so this design doesn't turn it on (§3).

### Fallback: Cloudflare Containers

DROdio asked whether this could run on Cloudflare. The control side does. The machines could too, but not as well today:

| | Cloudflare Containers [C1–C3] | What would have to change |
|---|---|---|
| Disk | Wiped at each sleep by default. Snapshots can now save and restore it, in public beta. But a snapshot copies the whole disk, sign-ins included, which §3 rules out | A disk that lasts through sleep without a copy. Until then the person would sign in again after every sleep |
| Sudden restarts | A host restart can end a machine at any time, with its disk | The same lasting disk |
| Size | Named sizes stop at 20 GB of disk. A custom size goes up to 8 processors, 24 GiB and 40 GB | Enough for small projects. Large ones need more |

Cost isn't the reason: the typical hour in §5 comes to about $0.14 there, against $0.13 on Sprites. It becomes the choice if Fly.io refuses permission and Cloudflare offers a lasting disk. If only the first happens, look for another host with lasting disks. The calls to the host live in one file, so a switch rewrites that file, the image and the sleep step. Whether Cloudflare's own terms allow this use wasn't checked.

## 3. Keeping each person's things theirs

**One person, one machine.** Machines are never shared, reused or copied from one another. A person has one at first.

**Sign-ins to Claude and Codex.** The rule: Yoke never collects, stores or passes along a sign-in. So no Yoke page, app or program ever takes one as input. The person types it into the vendor's own unmodified program.

1. In Yoke for Mac, the person presses **Sign in** beside Claude or Codex. Yoke opens the Mac's own Terminal with an ordinary `ssh` command to their machine.
2. In that terminal, `claude auth login` or `codex login --device-auth` runs on the machine, unmodified and with every sign-in method it offers, API keys included. Anthropic requires that none is removed or restricted [A1].
3. The person approves on Anthropic's or OpenAI's own page. If Claude shows a code to paste back, they paste it into Claude Code itself. Codex needs nothing pasted, once device code login is on in their ChatGPT settings [O1].
4. The vendor's program saves the sign-in on that machine's disk.

How the terminal reaches the machine:

- `ssh` on the Mac and OpenSSH on the machine encrypt everything between them. The connection goes to the machine's own address at the host, not through Yoke's servers. A small Yoke helper starts it, and sees only encrypted bytes, as the host does.
- The Mac makes an SSH key for this machine alone. Only its public half leaves the Mac. The machine accepts a new key only with a fresh confirmation (§4).
- The machine's address is private at the host. The helper gets a pass from Yoke's server that the host checks. It works for that machine only, only for connecting, and for two minutes. The pass alone opens nothing: SSH still needs the person's key.

**Without a Mac** a person can't sign in at first, and the web app says so before anything is charged. A sign-in page of our own would be easier, but it would put Yoke's software between the person and Anthropic or OpenAI. Showing Codex's one-time code in the web app would do the same. Once signed in, everything else works from the web app.

**What we can and can't promise.** The honest wording is: "Your sign-in stays on your machine. Yoke's software never sends it to us." We can't say "Yoke couldn't reach it": Yoke builds the image, relays the public keys and owns the hosting account. So:

- The key Yoke's service uses day to day can't run commands or read files on a machine.
- The full key stays in DROdio's 1Password. Each use is written down with its reason.
- Yoke makes no copies of the disk, since a copy would hold the sign-ins. This includes the host's checkpoints.
- The node's logs hold no agent output, because a key that can see a machine can read its logs.

**Code.** In the same terminal the person signs in to Git with `gh` or a token limited to the repositories they pick. They type it into `gh` or `git`, never into Yoke. The node runs `git`, which reads its own saved sign-in. The node never reads it.

**Backup is the project's Git remote.** The nodes design says a node pushes agents' commits to a branch at least every 10 minutes (§8). Today `src-tauri/src/yoked/wip.rs` can push, but nothing calls it. Chunk 7 builds the rest: a push after each commit, every 10 minutes, and once before sleep, Stop or running out of paid time. As the nodes design says, the project's owner is asked once before the first push to a public remote. If they refuse, or a push fails, the machine shows **Not backed up** with the branch and the reason. Uncommitted files are never pushed, and the page says so.

**Inside the machine.** Agents run as their own user, without administrator rights. They can't read the node's key or the host's control socket. They can read the person's Claude or Codex sign-in, because the vendor's program runs as them. The same is true on a Mac.

**Outgoing traffic is open.** The host's filter would decrypt sign-ins, and its own documentation says it doesn't stop data leaving through an allowed site [S5]. A harmful web page could therefore talk an agent into sending code somewhere. The person is told this before setup, and approvals for risky actions stay on.

## 4. A machine's life

The machine service has six operations: **create, start, stop, delete, read state** and **give a pass** (§3). One Durable Object per machine takes them in order. It keeps what the person wants (`on`, `stopped` or `deleted`) and asks the host for what is true. It never shows its own record as the machine's state.

| State shown | What it means | Billed |
|---|---|---|
| Setting up | Being made, or not paired yet | No |
| Awake | The host says it is running | By the hour |
| Asleep | No agent is working. It wakes by itself | Daily storage |
| Stopped | The person stopped it, or paid time ran out. Only the person wakes it | Daily storage |
| Not confirmed | The host didn't answer | Nothing new |

**Create.** The service saves the machine's random id first, then asks the host to make a machine by that name. A lost answer is safe: asking again finds the same name. The host starts the node with a pairing ticket, good for one use within 10 minutes. The node makes its own key on the machine and pairs with the ticket. A machine that hasn't paired in 15 minutes is deleted, and nothing is charged.

**Confirming.** On a Mac, pairing and raising what an agent may do need Touch ID. Here, the person signs in again in the browser at that moment, and the server gives the node a one-use approval for that one change. This is weaker than Touch ID, because the node has to trust the server. An agent still can't approve itself.

**Sleep.** The node holds the machine awake while any agent is mid-turn, renewing a 15-minute hold every 5 minutes. If the node dies, the hold runs out and the machine sleeps by itself. When every agent is waiting, the node tells the server it is going to sleep and lets go.

- **Programs end at sleep; the disk stays.** The host can also freeze running programs and carry on later. We don't use that: a frozen agent would start working again before the node heard of a Stop.
- **Leases.** Today a task returns to the board after 10 minutes without a ping. A machine that said it was going to sleep keeps its tasks for 24 hours (a setting), so an agent waiting for an answer doesn't lose its work. A project member can release one sooner.

**Wake.** The server wakes a sleeping machine for a message to one of its agents, an answer to an agent's question, or its owner opening it. A project's other changes don't wake it. The chat says "Waking the machine" until the node has the message, and only then "Sent". If the machine isn't connected in 3 minutes, the chat says so and offers Try again.

**What may run after a wake.** While the machine slept, a task may have been stopped, released, taken by another machine or timed out. So the node starts nothing from its own memory. For each saved task it asks the server whether it still holds that task under that lease number, and restarts the agent only on a yes. This is the check `mayStart` in `relay/src/leases.ts` makes. A no ends the saved work and keeps its branch. No answer starts nothing, and the node asks again. An agent with no task restarts once its project is live on the connection, which is after any Stop has arrived.

**Stop.** Stopping one agent works as on a Mac. **Stop everything** also stops the machine at the host, so it works when the node is stuck. If a start is under way, the service stops the machine once that returns. Only Resume lets it wake, and the host has to enforce that, since a connection to a machine's address can wake it [S2]. While a machine is stopped, the server gives out no passes, and the host refuses a connection without a valid one. Stop is confirmed only when the host says the machine is stopped and the last pass has expired, at most two minutes later. Until then the app says "not stopped yet". If the host ever shows a stopped machine awake, the service stops it again and records it.

**Delete** asks once, naming each branch marked **Not backed up**. If the machine is asleep, it shows what was known when it went to sleep. It revokes the node's key, then deletes the machine and disk. It can't be undone, and the dialog says so. Deleting the Yoke account does the same, before the sign-in is deleted. If the host fails, the account deletion fails and can be retried, as with previews.

**Strays.** Every hour the service lists all machines at the host. It stops any that has no record, and tells the team. It deletes none by itself.

## 5. Credits

One credit is one US cent. Claude and Codex use is never charged: it stays on each person's own plan.

**Proposed prices.** Prices are DROdio's to set. These follow the proposed rule for AI features, about twice what it costs us.

| Size | Limits | Awake, per hour | Kept, per day |
|---|---|---|---|
| Small | 2 processors, 4 GB, 50 GB disk | 13 credits | 4 credits |
| Standard | 4 processors, 8 GB, 50 GB disk | 25 credits | 4 credits |

| One person's 30 days | Awake | Costs us | They pay |
|---|---|---|---|
| Light, Small | 40 hours | about $3 | $6.40 |
| Regular, Standard | 160 hours | about $20 | $41.20 |
| Always on, Standard, with the cap raised | 720 hours | about $90 | $181.20 |
| Worst case, Standard at full load, with the cap raised | 720 hours | about $263 | $181.20 |

How they were worked out, from the host's prices on 2026-12-24 [S1]: $0.0385 per processor-hour, $0.021875 per GB-hour of memory, $0.50 per GB-month of disk in use while awake, and $0.02 per GB-month kept. A typical Standard hour assumes 4 GB, 0.8 of a processor and 10 GB of disk in use, about $0.125. A typical Small hour assumes half that. The memory figure comes from one reading on a busy Mac, so the trial must replace these guesses. The default cap in this section stops a machine at 5,000 credits, about 195 Standard hours. Not included: card fees, support, tax, and the host's charge of $0.005 per 1,000 disk writes and listings, which nobody can guess before the trial.

**How charging works.** It follows `relay/src/deployMeter.ts`, which already charges for live previews:

- **Paid time is kept in minutes.** Each machine has a balance of minutes it has paid for. An hour is bought through the ledger's `debit`, as `machine:<id>:hour:<n>`, so the same hour can't be charged twice. The ledger only stops duplicates. The machine's own object keeps the minutes.
- **Minutes last through sleep.** Ten minutes today and fifty tomorrow is one hour.
- **The next hour is bought when 10 minutes are left.** If the ledger refuses because credits are short, the machine runs on through the minutes already paid for, then stops. So 25 credits buys a full Standard hour. With 24 and no minutes left, it can't start, and the page says how many more it needs.
- **Time counts from the host's own state**, read every 5 minutes while awake. When readings leave a gap, the person isn't charged for it.
- **If the ledger can't be reached**, paid minutes still work, and a machine with some left can start. When they run out, Yoke pays for up to 60 more minutes a day, and never bills them later. After that the machine stops, saying credits couldn't be checked. A machine with no minutes left can't start.
- **The daily charge** is `machine:<id>:day:<date>`. It starts once the machine is paired. If it is refused, the 30 days below begin, and paid minutes stay usable.

**Limits that protect the person and Yoke**

- **Bought credits only.** A machine needs an account that has bought credits. The 100 free sign-up credits alone would give every new account four hours of computing, which invites abuse. So this can't open to outside people until credits can be bought.
- **A monthly cap** that covers everything the machine charges in a calendar month (UTC), storage included. It is 5,000 credits unless the person changes it. Storage for the days left is set aside first: an hour is bought only if what is spent, that hour and 4 credits for each day left still fit. When one doesn't, the machine stops as its paid minutes end, and says why. So storage never goes past the cap, even for a machine that stays stopped. The lowest cap is 150 credits, which holds 31 days of storage and one hour. A cap can't be set below what is spent plus the storage left; the page says that number, and that Delete ends storage.
- **A loss check.** Once a day the service compares each machine's use at the host with what was paid, through a second key that can only read usage. It counts disk requests too. Past $5 of loss in a month it stops the machine and tells the person and the team. This catches mining.
- **A total cap** for the hosting account, set by DROdio. New machines stop being made at 80% of it.

**When credits run out.** The person is told when about 5 hours are left. With no credits for another hour, agents work on until 2 paid minutes are left. Then they end, and the node makes a last push of committed work. The machine stops when the minutes do. The disk is kept free for 30 days, with an email on days 1, 23 and 29, then deleted. Buying credits lets them start it again. If an email can't be sent, the deletion waits.

## 6. What the server stores

For each machine: its id, owner, size, wanted state, cap, paid hours and a log of each action with who asked and when. It also keeps the public half of the person's SSH key for it. It stores no sign-in, Git token, repository content or terminal output.

What agents print already goes from any node to the project's server, as on a Mac, and a hosted machine is no different. The sign-in terminal is not an agent. The node doesn't see it, so nothing in it goes there.

## 7. Promises that change

DROdio's decision changes a promise Yoke makes in several places. The PR that opens this to people must change them all, with DROdio's yes on the wording:

| Where | Says now | Must say |
|---|---|---|
| `AGENTS.md`, Product invariants | "A person's data stays on their Mac" | Except a cloud machine they start: its code and files are on a computer Yoke rents |
| `AGENTS.md`, What leaves the Mac | No entry | A **Cloud machines** entry: what is there, who can reach it, what is stored, how it ends |
| Nodes design §7 | "Code and working files stay on the Macs" | On the person's Macs and cloud machine. Yoke's server itself still holds no code |
| yoke.is/docs/privacy | "Today Yoke keeps your projects, chats and voice on your own Macs" | The section below |
| `docs/self-hosting.md` | Says nothing of machines | Cloud machines are only on yoke.is |

Proposed text for the privacy page:

> **If you run agents in the cloud.** You can start a Linux machine that Yoke runs for you. Nothing goes there unless you do. Your code, your agents' files, and your Claude, Codex and Git sign-ins are then on that machine's disk, in the United States, at our hosting company. Only you have a machine; nobody shares yours. You sign in to Claude and Codex in a terminal on the machine itself, and Yoke's software never takes or sends those sign-ins. We own the hosting account, so a few people at Yoke could reach the disk. We do that only to fix a problem you ask about or to stop abuse, and we write it down each time. Delete removes the machine and its disk. If your credits run out, we keep the disk for 30 days, then delete it.

The hosting company's name joins the page once it is chosen. Whether Yoke needs a data agreement with it, and what the terms of service must say, is for a lawyer.

## 8. Risks

| Risk | What we do |
|---|---|
| A vendor says no, or blocks accounts. Anthropic may enforce without notice [A1] | Written answers before outside people use it. API keys always work as a second way in |
| "Ordinary, individual usage" [A1] may not cover agents running all day | Ask Anthropic. Tell people their plan's limits still apply |
| Anthropic's commercial terms bar using its services to build a competing product [A2] | A lawyer reads them before DROdio accepts |
| The hosting key leaks | It can't run commands or read disks. It can delete machines, so it lives in one Worker, and the team can replace it in minutes |
| A bug runs up the bill | Prepaid hours, per-person caps, the loss check and the total cap |
| Mining, spam or attacks from a machine | Bought credits only, a small invited group first, and a way to suspend one account |
| Work is lost | Pushed branches (§3), and **Not backed up** shown when a push hasn't gone. The page says uncommitted files have no backup |
| The host has one region and can fail | Agents pause. Leases return the work to the board, and the person's Macs can take it |

## 9. Rollout

1. **Offline build** (Chunks 1–8), against a stand-in host and stand-in vendor programs. No account, no spending, no contact with another company. Nothing shows in the app.
2. **Team trial** (Chunk 9), two weeks, only after D, G and K are a yes. One Standard machine, at most $200, for people DROdio names. They can't have bought credits yet, so they are on a trial list that the server's operator sets. For them the meter records every hour and charge but takes no credits, and DROdio's $200 pays. The total cap stops the trial at that amount. Measure memory, processor, disk and disk requests per agent, wake time and the true cost. The checks in §11 come first.
3. **Invited people** (Chunk 10), at most 10, only after C, H, I and J are done, every must-pass check in §11 has passed, and the trial list is empty.
4. **Everyone**, on DROdio's word.

## 10. What needs DROdio

| | Needed for | Recommended |
|---|---|---|
| **C. Contact Anthropic, OpenAI and Fly.io** | Invited people | Yes. Ask Anthropic about hosting, sign-in over SSH and all-day agents; OpenAI about ChatGPT plans on hosted machines; Fly.io for permission to run machines for Yoke's users, and how soon deleted disks are gone |
| **D. Trial spending and the hosting account** | The trial | Yes, up to $200. DROdio opens the account and saves its full key in 1Password |
| **F. Talk to Plow** | Nothing here waits on it | Yes, before invited people. Plow already launches a hosted Kitchen |
| **G. Accept Anthropic's Commercial Terms** | The trial, since its image has Claude Code installed | After a lawyer reads them |
| **H. Prices** | Invited people | §5, corrected by the trial |
| **I. The new promise** in §7 | Invited people | Yes, in the words above |
| **J. Buying credits** | Invited people | Already being decided on its own |
| **K. Who may hold the full hosting key** | The trial | DROdio only |

## 11. Not checked yet

Everything about the host comes from its public documentation. Nothing was run.

**Must pass before anyone is invited.** These protect sign-ins, isolation and Stop. A no, or no clear answer, keeps invitations off, and only a new passing check changes that:

1. a pass opens one machine's private address, and nothing else on it or on any other machine;
2. a connection with no pass, an expired one or another machine's is refused without waking the machine, and a stopped machine stays stopped;
3. SSH runs privately through that address, end to end;
4. the service's key can mint those passes, and is refused commands, files, consoles and checkpoints;
5. agents can't reach the host's control socket or the node's key;
6. `claude auth login` and `codex login --device-auth` work over SSH, both sign-ins survive sleep, and no Yoke process sees them;
7. Stop and Delete do what §4 says on the real host.

The trial checks 1–5 and 7 with the stand-in programs and a marker secret first. Nobody enters a real sign-in until they pass. Check 6 with a real sign-in comes last.

**To measure.** These shape prices and comfort, and don't block by themselves:

- the memory, processor, disk and disk requests an agent really uses;
- how long a wake takes with four agents, and whether each resumes its conversation;
- how a person's disk moves to a newer image, since security updates depend on it.

I'm not a lawyer. The terms are quoted so that one can check them.

## Chunks

### Global constraints

- **Operating point:** before product-market fit. One host, one region, one machine per person; the team first, then at most 10 invited people. Up to 10 agents on a machine.
- **Sign-ins:** no Yoke page, app, process or server takes a Claude, Codex or Git credential, code or token as input, or stores or logs one. The person types it into the vendor's, `gh`'s or `git`'s own program.
- **Vendor programs are unmodified**, with every sign-in method available. Nothing copies a machine's disk.
- **The hosting key** exists only in the machine service, and can't run commands or read files.
- **The host is asked, not remembered.** No screen shows a machine's state from a stored mark.
- **Every charge is prepaid and has a fixed id.** A retry never charges twice.
- **Stop wins** over any start, wake, lease or incoming connection. Nothing an agent does can undo it.
- **After a wake, a task restarts only on the server's yes** for that task and lease number.
- **One way in:** SSH with the person's key, behind the host's two-minute pass.
- **Chunks 1–8 are offline.** No account, purchase or message to another company, and no real vendor program in an image. They use a stand-in host and stand-in programs. Only Chunks 9 and 10 touch a real host, each after the answers it names.
- **Nothing shows in the app** until Chunk 9 for the trial list, and Chunk 10 for invited people.
- **Limits and times** in this spec are settings with the stated defaults.
- **Lines are net and include tests.** About 6,000 in all. A chunk that passes its number by a third stops and says why.

Chunks 1 and 3 can start at once. 2 and 7 need 1. 4 needs 3. 5 needs 2 and 3. 6 needs 2 and 3. 8 needs 2–7. 9 needs 8 and D, G and K. 10 needs 9 with every must-pass check passed, and C, H, I and J.

### Chunk 1: The node on Linux

Implements: §2 (the machine), §3 (inside the machine)
Interfaces: consumes `src-tauri/src/yoked` · produces a Linux `yoked` that keeps its key in a file only it can read, uses a random machine id made at install, starts as a service, and runs agents as a separate user
Operating point: one person's machine, up to 10 agents.
Done when: `keychain.rs`, `pairing.rs` and `node_local.rs` have Linux paths; the `yoked` tests run on Linux in CI, where today it is only linted; a test shows an agent's user can't read the node's key; Stop ends a process that detached itself; a restarted node resumes an agent from its saved conversation.
Net LOC: about 700.
Review: adversarial (keys, Stop).

### Chunk 2: Pairing and confirming without a Mac

Implements: §4 (create, confirming)
Interfaces: consumes Chunk 1 and `relay/src/nodes.ts` · produces a one-use pairing ticket, and one-use approvals the node accepts for one named change, a new SSH key among them
Operating point: user-facing sign-in; one machine per person.
Done when: relay tests refuse a ticket that is used, expired, for another machine or for another person; a node refuses an approval that is replayed or changed; an approval needs a sign-in made in the last few minutes, not just an open session; an agent's tools can't ask for one; Macs still need Touch ID (test).
Net LOC: about 500.
Review: adversarial (identity).

### Chunk 3: The machine service

Implements: §2 (machine service), §4 (create, stop, delete, strays), §6
Interfaces: consumes nothing new · produces a Worker with no public route and `create`, `start`, `stop`, `remove`, `state` and the two-minute pass; a stand-in host for tests; person-facing routes on Yoke's server that check the owner
Operating point: up to 100 machines.
Done when: tests cover a lost answer at each step, a Stop during a start, a stale pass used after a Stop (the stand-in host refuses it and stays asleep), a delete during a create, a host that is down, and a stray machine; another person's machine answers 404; deleting the account deletes the machine first; the action log names who asked; a config test shows the hosting key's name only in this Worker.
Net LOC: about 950.
Review: adversarial (access, deletion, Stop).

### Chunk 4: Metering and credits

Implements: §5
Interfaces: consumes Chunk 3's `state` and `stop`, and the ledger's `debit` · produces the hourly and daily charges, the cap, the loss check, the total cap, and the 30-day keep
Operating point: real money, up to 100 machines.
Done when: tests with a moved clock show: 25 credits runs a Standard machine for a full hour and then stops it; 24 with no minutes left refuses the start; minutes survive sleep; a retry charges once; a gap in readings isn't charged; a ledger outage that starts before the paid time ends allows the paid minutes plus 60, bills none of the 60, and then stops; the cap stops buying, not paid minutes; over a full 30-day and 31-day month, with the hours used at once in the first days and the machine stopped for the rest, hours and storage together never pass the cap, and a cap too low for the storage left is refused; an account with only sign-up credits is refused; an account on the trial list is metered and not charged, and stops at the total cap; a disk isn't deleted unless all three emails went. The "has bought credits" rule reads the entry that buying credits writes. If that isn't on main yet, everyone outside the trial list is refused.
Net LOC: about 700.
Review: adversarial (money, deletion).

### Chunk 5: Sleep and wake

Implements: §4 (sleep, wake, what may run after a wake)
Interfaces: consumes Chunks 1–3, `relay/src/leases.ts` and `NodeHub` · produces the node's hold on the machine, "going to sleep", the wake rules, the 24-hour lease, and a question from node to server: do I still hold this task under this lease number
Operating point: up to 10 agents, several wakes an hour.
Done when: a message to a sleeping agent wakes the machine once however many arrive; other project changes don't; tests make each of these happen while the machine sleeps, and show the saved agent doesn't restart: a Stop, a member's release, another machine taking the task, and the lease running out; the same tests pass with the server's answer delayed or missing; a task still held restarts once; a dead node lets the machine sleep; a wake that fails says so.
Net LOC: about 700.
Review: adversarial (Stop, leases).

### Chunk 6: The image and the sign-in terminal

Implements: §3 (sign-ins, code)
Interfaces: consumes Chunk 3's pass and Chunk 2's approval for an SSH key · produces a public image recipe with the node and OpenSSH, which installs Claude Code and Codex from their makers when built for the trial; the Mac app's **Sign in** button and the helper `ssh` connects through; the web app's line that signing in needs Yoke for Mac
Operating point: user-facing; one person's terminal at a time.
Done when: a test types a marker secret into stand-ins for Claude Code, Codex and `gh` over a real `ssh` session, and finds it in no Yoke process's input, output, memory file or log, and in no request to the server or the stand-in host; the helper carries only SSH's encrypted bytes; the machine refuses a password, another person's key and a key added without an approval; the `ssh` command has the same safety options as `ssh_args`; the web app has no field for, and never shows, a vendor's code or key; the image builds in CI with the stand-ins, and the recipe refuses a vendor program whose checksum differs from its maker's.
Net LOC: about 650.
Review: adversarial (sign-ins, SSH).

### Chunk 7: Pushing work as it goes

Implements: §3 (backup), nodes design §8 (work in progress)
Interfaces: consumes `Wip::push` in `src-tauri/src/yoked/wip.rs`, which nothing calls yet · produces the schedule, the last push, the question before a public remote, and a **Not backed up** state that Chunks 4, 5 and 8 read
Operating point: up to 10 agents. It serves Macs too.
Done when: tests with a fixture remote show a commit arrives after it is made, after 10 minutes, and before sleep, Stop and the end of paid time; a refused question and a failed push each stay **Not backed up** with the reason, through a restart, until a push succeeds; a last push that hangs is given up after 60 seconds and shown; uncommitted files never go; the node pushes without reading the Git sign-in.
Net LOC: about 500.
Review: adversarial (what leaves the machine).

### Chunk 8: The screens

Implements: §1, §4 (states), §5 (what the person sees)
Interfaces: consumes Chunks 2–7 · produces **Run agents in the cloud** in the web app, the machine's row with its state, backup and spending, Stop, Resume, Delete, the cap, and the same row in the Mac app
Operating point: user-facing; desktop and phone widths.
Done when: browser checks against the stand-in host cover every state in §4's table, not enough credits, the cap reached, a failed wake, **Not backed up**, and Delete with a branch that isn't backed up; price and cap show before anything starts; Stop everything reaches the machine from both apps; screenshots at both widths; the button is hidden unless the server says the account may use it.
Net LOC: about 900.
Review: plain.

### Chunk 9: Team trial

Implements: §9 (step 2), §11
Interfaces: consumes Chunks 1–8, D, G and K · produces the real host connection, the trial's numbers, and a recorded `pass`, `fail` or `unknown` for each must-pass check in §11, with the date and image version
Operating point: one machine, two weeks, at most $200, people DROdio names.
Done when: DROdio's yes to D, G and K is recorded before the account is opened; Stop, a stale pass after Stop, Delete, and running out of paid time are each run once on the real machine; checks 1–5 and 7 are recorded as passed with stand-in programs before the first real sign-in; the measured numbers replace the guesses in §5. A failed check ends the trial with invitations off. Changing the design to fix it starts that check again.
Net LOC: about 250.
Review: adversarial.

### Chunk 10: The new promises, and invited people

Implements: §7, §9 (step 3)
Interfaces: consumes Chunk 9, C, H, I and J · produces the changed promises and the invited list
Operating point: at most 10 invited people.
Done when: C, H, I and J are recorded as done; the trial list is empty; the privacy page is live before the first invited person; the changes in §7 land in the same PR that opens the list; the server reads the recorded checks itself, and tests show that one `fail`, one `unknown`, one missing or one from an older image version each refuse every invited account; an account not on the list is refused.
Net LOC: about 120, plus the privacy page in the website's repository.
Review: adversarial.

## Sources

Read on 2026-12-24. Code was read at `f997addca`.

- **A1** [Claude Code: legal and compliance](https://code.claude.com/docs/en/legal-and-compliance), "Can customers offer Claude Code in their products?" and "Authentication and credential use"
- **A2** [Anthropic Commercial Terms](https://www.anthropic.com/legal/commercial-terms), D.4
- **O1** [Codex authentication](https://developers.openai.com/codex/auth), "Login on headless devices"
- **F1** [Fly.io terms](https://fly.io/legal/terms-of-service/), "Subscription" and "Restrictions"
- **S1** [Sprites 2 overview](https://docs.fly.io/sprites/sprites-2/overview.md): limits, prices, region, SOC 2 and EU terms
- **S2** [How Sprites sleep and wake](https://docs.fly.io/sprites/concepts/lifecycle.md), "What wakes a Sprite"
- **S3** [Durable and ephemeral disks](https://docs.fly.io/sprites/sprites-2/disks.md)
- **S4** [Scoped tokens](https://docs.fly.io/sprites/sprites-2/scoped-tokens.md), "Actions"
- **S5** [Egress policies](https://docs.fly.io/sprites/sprites-2/egress-policies.md), "HTTPS inspection and certificates" and "Know the limits"
- **C1** [Cloudflare Containers limits](https://developers.cloudflare.com/containers/platform-details/limits/)
- **C2** [Cloudflare Containers FAQ](https://developers.cloudflare.com/containers/faq/) and [snapshots](https://developers.cloudflare.com/containers/guides/snapshots/)
- **C3** [Cloudflare Containers pricing](https://developers.cloudflare.com/containers/pricing/)
- The hosted-machine research, draft PR #3093, for the Linux gaps in the node and the memory reading
