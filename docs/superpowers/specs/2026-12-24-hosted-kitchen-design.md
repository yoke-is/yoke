# Hosted Kitchen: agents on a machine Yoke runs, paid in credits

Date: 2026-12-24 · Status: draft for DROdio. Nothing here is built, bought or agreed with another company.

**What DROdio decided (2026-12-24):** Yoke hosts this on yoke.is as a service that costs credits. So Yoke runs the machines, people's code lives on them, and use is charged in Yoke credits. This replaces the first recommendation of the hosted-machine research (draft PR #3093), which was that people rent their own machine. The rest of that research is the starting point here.

**Still DROdio's:** contacting Anthropic, OpenAI and the hosting company (C), trial spending (D), and talking to Plow (F). §10 lists each piece that waits for them.

## 1. What a person gets

1. On yoke.is, in a project on Yoke's server, they press **Run agents in the cloud**. They see the size, the price per hour and a monthly cap before anything starts.
2. A minute or so later they have their own Linux machine, listed beside their Macs.
3. They sign in to Claude or Codex on that machine themselves, and give it access to the repositories they choose.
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
| **Setup page** (new) | On the machine itself | Where the person signs in to Claude, Codex and Git |

Yoke's server reaches the machine service through a private binding between Workers. A fault in a public route then can't reveal the hosting key, and can ask only for the five operations in §4.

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
| Disk | Wiped at each sleep by default. Snapshots can now save and restore it, in public beta | Snapshots leave beta with a price, and we save one before each sleep |
| Sudden restarts | A host restart can end a machine at any time, losing work since the last snapshot | A disk that survives restarts, or snapshots every few minutes |
| Updates | A snapshot works only with the image version it came from | A way to move a person's disk to a new image |
| Size | Named sizes stop at 20 GB of disk. A custom size goes up to 8 processors, 24 GiB and 40 GB | Enough for small projects. Large ones need more |

Cost isn't the reason: the typical hour in §5 comes to about $0.14 there, against $0.13 on Sprites. Choose Cloudflare if Fly.io refuses permission. The calls to the host live in one file, so a switch rewrites that file, the image and the sleep step. Whether Cloudflare's own terms allow this use wasn't checked.

## 3. Keeping each person's things theirs

**One person, one machine.** Machines are never shared, reused or copied from one another. A person has one at first.

**Sign-ins to Claude and Codex.** The rule: Yoke never collects, stores or passes along a sign-in.

1. The person presses **Sign in** beside Claude or Codex. The machine starts its setup page, and a new tab opens at the machine's own address. That address belongs to the hosting company, not yoke.is.
2. The page runs the vendor's own unmodified program and shows what it prints: `claude auth login` or `codex login --device-auth`.
3. The person approves on Anthropic's or OpenAI's own page. If Claude shows a code to paste back, they paste it into the machine's page. Codex shows its code on the machine and needs nothing pasted, once the person has turned on device code login in ChatGPT [O1].
4. The vendor's program saves the sign-in on that machine's disk. The page closes after 10 minutes or when they finish, and nothing listens between sign-ins.

Nothing in those steps passes through Yoke's servers, not even encrypted. The person can also use their own API key, typed into the same page. Every sign-in method the vendor's program offers stays available, as Anthropic requires [A1].

The page opens only with a ticket. Yoke's server signs one for that person and that machine, good for one use within two minutes. It travels in the link's fragment. The machine checks it against a public key in its image.

**What we can and can't promise.** The honest wording is: "Your sign-in stays on your machine. Yoke's software never sends it to us." We can't say "Yoke couldn't reach it": Yoke builds the image, signs the tickets and owns the hosting account. The hosting company also carries the page's traffic. So:

- The key Yoke's service uses day to day can't run commands or read files on a machine.
- The full key stays in DROdio's 1Password. Each use is written down with its reason.
- Yoke makes no copies of the disk, since a copy would hold the sign-ins. This includes the host's checkpoints.
- The node's logs hold no agent output, because a key that can see a machine can read its logs.

**Code.** The person gives the machine a Git token limited to the repositories they pick, typed into the setup page. Yoke never holds it. The node already pushes agents' commits to a branch at least every 10 minutes (nodes design §8). That is the backup, and the page says so.

**Inside the machine.** Agents run as their own user, without administrator rights. They can't read the node's key, the setup page's files or the host's control socket. They can read the person's Claude or Codex sign-in, because the vendor's program runs as them. The same is true on a Mac.

**Outgoing traffic is open.** The host's filter would decrypt sign-ins, and its own documentation says it doesn't stop data leaving through an allowed site [S5]. A harmful web page could therefore talk an agent into sending code somewhere. The person is told this before setup, and approvals for risky actions stay on.

## 4. A machine's life

The machine service has five operations: **create, start, stop, delete, read state**. One Durable Object per machine takes them in order. It keeps what the person wants (`on`, `stopped` or `deleted`) and asks the host for what is true. It never shows its own record as the machine's state.

| State shown | What it means | Billed |
|---|---|---|
| Setting up | Being made, or not paired yet | No |
| Awake | The host says it is running | By the hour |
| Asleep | No agent is working. It wakes by itself | Daily storage |
| Stopped | The person stopped it, or credits ran out. Only the person wakes it | Daily storage |
| Not confirmed | The host didn't answer | Nothing new |

**Create.** The service saves the machine's random id first, then asks the host to make a machine by that name. A lost answer is safe: asking again finds the same name. The host starts the node with a pairing ticket, good for one use within 10 minutes. The node makes its own key on the machine and pairs with the ticket. A machine that hasn't paired in 15 minutes is deleted, and nothing is charged.

**Confirming.** On a Mac, pairing and raising what an agent may do need Touch ID. Here, the person signs in again in the browser at that moment, and the server gives the node a one-use approval for that one change. This is weaker than Touch ID, because the node has to trust the server. An agent still can't approve itself.

**Sleep.** The node holds the machine awake while any agent is mid-turn, renewing a 15-minute hold every 5 minutes. If the node dies, the hold runs out and the machine sleeps by itself. When every agent is waiting, the node tells the server it is going to sleep and lets go.

- **Programs end at sleep; the disk stays.** The host can also freeze running programs and carry on later. We don't use that: a frozen agent would start working again before the node heard of a Stop.
- **Leases.** Today a task returns to the board after 10 minutes without a ping. A machine that said it was going to sleep keeps its tasks for 24 hours (a setting), so an agent waiting for an answer doesn't lose its work. A project member can release one sooner.

**Wake.** The server wakes a sleeping machine for a message to one of its agents, an answer to an agent's question, or its owner opening it. A project's other changes don't wake it. The chat says "Waking the machine" until the node has the message, and only then "Sent". On waking, the node connects, learns of any Stop, and only then resumes agents from their saved conversations. If it isn't connected in 3 minutes, the chat says so and offers Try again.

**Stop.** Stopping one agent works as on a Mac. **Stop everything** also stops the machine at the host, so it works when the node is stuck. If a start is under way, the service stops the machine once that returns. Until the host confirms, the app says "not stopped yet". Only Resume lets it wake.

**Delete** asks once, naming any branch the node knows isn't pushed. It revokes the node's key, then deletes the machine and disk. It can't be undone, and the dialog says so. Deleting the Yoke account does the same, before the sign-in is deleted. If the host fails, the account deletion fails and can be retried, as with previews.

**Strays.** Every hour the service lists all machines at the host. It stops any that has no record, and tells the team. It deletes none by itself.

## 5. Credits

One credit is one US cent. Claude and Codex use is never charged: it stays on each person's own plan.

**Proposed prices.** Prices are DROdio's to set. These follow the proposed rule for AI features, about twice what it costs us.

| Size | Limits | Awake, per hour | Kept, per day |
|---|---|---|---|
| Small | 2 processors, 4 GB, 50 GB disk | 13 credits | 4 credits |
| Standard | 4 processors, 8 GB, 50 GB disk | 25 credits | 4 credits |

| One person's month | Awake | Costs us | They pay |
|---|---|---|---|
| Light, Small | 40 hours | about $3 | $6.40 |
| Regular, Standard | 160 hours | about $20 | $41.20 |
| Always on, Standard | 720 hours | about $90 | $181.20 |
| Worst case, Standard at full load all month | 720 hours | about $263 | $181.20 |

How they were worked out, from the host's prices on 2026-12-24 [S1]: $0.0385 per processor-hour, $0.021875 per GB-hour of memory, $0.50 per GB-month of disk in use while awake, and $0.02 per GB-month kept. A typical Standard hour assumes 4 GB, 0.8 of a processor and 10 GB of disk in use, about $0.125. A typical Small hour assumes half that. The memory figure comes from one reading on a busy Mac, so the trial must replace these guesses. Card fees, support and tax aren't included.

**How charging works.** It follows `relay/src/deployMeter.ts`, which already charges for live previews:

- An awake hour is paid before it is used, through the ledger's `debit`, as `machine:<id>:hour:<n>`. The same hour can't be charged twice.
- Unused minutes carry over. Ten minutes today and fifty tomorrow is one hour.
- Time counts from the host's own state, read every 5 minutes while awake. When readings leave a gap, the person isn't charged for it.
- The daily charge is `machine:<id>:day:<date>`. It starts once the machine is paired.
- If the ledger can't be reached, a running machine goes on for up to an hour and the charge is retried. A new start waits.

**Limits that protect the person and Yoke**

- **Bought credits only.** A machine needs an account that has bought credits. The 100 free sign-up credits alone would give every new account four hours of computing, which invites abuse. So this can't open to outside people until credits can be bought.
- **A monthly cap** that the person sets, 5,000 credits unless changed. The machine sleeps at the cap and says why.
- **A loss check.** Once a day the service compares each machine's use at the host with what was paid, through a second key that can only read usage. Past $5 of loss in a month it stops the machine and tells the person and the team. This catches mining.
- **A total cap** for the hosting account, set by DROdio. New machines stop being made at 80% of it.

**When credits run out.** The person is told when about 5 hours are left. At zero, the node pushes committed work, agents end and the machine stops. The disk is kept free for 30 days, with an email on days 1, 23 and 29, then deleted. Buying credits lets them start it again. If an email can't be sent, the deletion waits.

## 6. What the server stores

For each machine: its id, owner, size, wanted state, cap, paid hours and a log of each action with who asked and when. It stores no sign-in, Git token, repository content or terminal output.

What agents print already goes from any node to the project's server, as on a Mac, and a hosted machine is no different. The setup page is not an agent, so none of its content goes there.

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

> **If you run agents in the cloud.** You can start a Linux machine that Yoke runs for you. Nothing goes there unless you do. Your code, your agents' files, and your Claude, Codex and Git sign-ins are then on that machine's disk, in the United States, at our hosting company. Only you have a machine; nobody shares yours. You sign in to Claude and Codex on the machine itself, and Yoke's software never sends those sign-ins to us. We own the hosting account, so a few people at Yoke could reach the disk. We do that only to fix a problem you ask about or to stop abuse, and we write it down each time. Delete removes the machine and its disk. If your credits run out, we keep the disk for 30 days, then delete it.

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
| Work is lost | Pushed branches. The page says uncommitted files have no backup |
| The host has one region and can fail | Agents pause. Leases return the work to the board, and the person's Macs can take it |

## 9. Rollout

1. **Build against a stand-in host** (Chunks 1–7). This needs no account and no money. Nothing shows in the app.
2. **Team trial**, two weeks, once D is a yes: one Standard machine, at most $200. Measure memory, processor and disk use per agent, wake time, sign-ins that survive sleep, the true cost, and each item in §11. Set prices from it.
3. **Invited people**, at most 10, once C is answered, credits can be bought and the privacy page is live.
4. **Everyone**, on DROdio's word.

## 10. What needs DROdio

| | Needed for | Recommended |
|---|---|---|
| **C. Contact Anthropic, OpenAI and Fly.io** | Invited people | Yes. Ask Anthropic about hosting, the pasted code and all-day agents; OpenAI about ChatGPT plans on hosted machines; Fly.io for permission to run machines for Yoke's users, and how soon deleted disks are gone |
| **D. Trial spending and the hosting account** | The trial | Yes, up to $200. DROdio opens the account and saves its full key in 1Password |
| **F. Talk to Plow** | Nothing here waits on it | Yes, before invited people. Plow already launches a hosted Kitchen |
| **G. Accept Anthropic's Commercial Terms** | The trial, since the image has Claude Code installed | After a lawyer reads them |
| **H. Prices** | Invited people | §5, corrected by the trial |
| **I. The new promise** in §7 | Invited people | Yes, in the words above |
| **J. Buying credits** | Invited people | Already being decided on its own |
| **K. Who may hold the full hosting key** | The trial | DROdio only |

## 11. Not checked yet

Everything about the host comes from its public documentation. Nothing was run. The trial must confirm:

- a token with only create, start, stop, delete and read can also set the setup page's address and size at creation;
- agents can be kept from the host's control socket inside the machine;
- `claude auth login` works in the setup page, and both sign-ins survive sleep and image updates;
- how long a wake takes with four agents, and whether each resumes its conversation;
- how a person's disk moves to a newer image, since security updates depend on it.

I'm not a lawyer. The terms are quoted so that one can check them.

## Chunks

### Global constraints

- **Operating point:** before product-market fit. One host, one region, one machine per person; the team first, then at most 10 invited people. Up to 10 agents on a machine.
- **Sign-ins:** no Claude, Codex or Git credential, code or token reaches Yoke's servers, logs, fixtures or evidence, encrypted or not.
- **Vendor programs are unmodified**, with every sign-in method available.
- **The hosting key** exists only in the machine service, and can't run commands or read files.
- **The host is asked, not remembered.** No screen shows a machine's state from a stored mark.
- **Every charge is prepaid and has a fixed id.** A retry never charges twice.
- **Stop wins** over any start, wake or lease. Nothing an agent does can undo it.
- **No inbound port** except the setup page, which is open only during a sign-in.
- **No account, purchase or message to another company** in any chunk. Tests use a stand-in host.
- **Nothing shows in the app** until Chunk 8.
- **Limits and times** in this spec are settings with the stated defaults.
- **Lines are net and include tests.** About 5,200 in all. A chunk that passes its number by a third stops and says why.

Chunks 1, 3 and 6 can start at once. 2 needs 1. 4 needs 3. 5 needs 2 and 3. 7 needs 2–6. 8 needs 7 and §10.

### Chunk 1: The node on Linux

Implements: §2 (the machine), §3 (inside the machine)
Interfaces: consumes `src-tauri/src/yoked` · produces a Linux `yoked` that keeps its key in a file only it can read, uses a random machine id made at install, starts as a service, and runs agents as a separate user
Operating point: one person's machine, up to 10 agents.
Done when: `keychain.rs`, `pairing.rs` and `node_local.rs` have Linux paths; the `yoked` tests run on Linux in CI, where today it is only linted; a test shows an agent's user can't read the node's key; Stop ends a process that detached itself; a restarted node resumes an agent from its saved conversation.
Net LOC: about 700.
Review: adversarial (keys, Stop).

### Chunk 2: Pairing and confirming without a Mac

Implements: §4 (create, confirming)
Interfaces: consumes Chunk 1 and `relay/src/nodes.ts` · produces a one-use pairing ticket, and one-use approvals the node accepts for one named change
Operating point: user-facing sign-in; one machine per person.
Done when: relay tests refuse a ticket that is used, expired, for another machine or for another person; a node refuses an approval that is replayed or changed; an approval needs a sign-in made in the last few minutes, not just an open session; an agent's tools can't ask for one; Macs still need Touch ID (test).
Net LOC: about 500.
Review: adversarial (identity).

### Chunk 3: The machine service

Implements: §2 (machine service), §4 (create, stop, delete, strays), §6
Interfaces: consumes nothing new · produces a Worker with no public route and `create`, `start`, `stop`, `remove` and `state`; a stand-in host for tests; person-facing routes on Yoke's server that check the owner
Operating point: up to 100 machines.
Done when: tests cover a lost answer at each step, a Stop during a start, a delete during a create, a host that is down, and a stray machine; another person's machine answers 404; deleting the account deletes the machine first; the action log names who asked; a config test shows the hosting key's name only in this Worker.
Net LOC: about 900.
Review: adversarial (access, deletion).

### Chunk 4: Metering and credits

Implements: §5
Interfaces: consumes Chunk 3's `state` and `stop`, and the ledger's `debit` · produces the hourly and daily charges, the cap, the loss check, the total cap, and the 30-day keep
Operating point: real money, up to 100 machines.
Done when: tests with a moved clock show unused minutes carry over, a retry charges once, a gap in readings isn't charged, an account with only sign-up credits is refused, the cap and zero credits each stop the machine, a ledger outage allows one hour and no more, and a disk isn't deleted unless all three emails went. The "has bought credits" rule reads the entry that buying credits writes. If that isn't on main yet, every account is refused.
Net LOC: about 600.
Review: adversarial (money, deletion).

### Chunk 5: Sleep and wake

Implements: §4 (sleep, wake), the lease change
Interfaces: consumes Chunks 1–3, `relay/src/leases.ts` and `NodeHub` · produces the node's hold on the machine, "going to sleep", the wake rules, and the 24-hour lease
Operating point: up to 10 agents, several wakes an hour.
Done when: a message to a sleeping agent wakes the machine once however many arrive; other project changes don't; a Stop made while asleep is seen before any agent starts (test); a sleeping machine's task stays its own for 24 hours, and a member can release it sooner; a dead node lets the machine sleep; a wake that fails says so.
Net LOC: about 600.
Review: adversarial (Stop, leases).

### Chunk 6: The image and the setup page

Implements: §3 (sign-ins, code)
Interfaces: consumes the ticket format this chunk fixes for the server · produces a public image recipe with the node, Claude Code and Codex, and a page on the machine for signing in to Claude, Codex and Git
Operating point: user-facing, on the open internet for 10 minutes at a time.
Done when: the page refuses a missing, used, expired or foreign ticket; it closes after 10 minutes or on finishing; a browser check signs in to stand-ins for both programs; a test puts a marker secret through the page and finds it in no log, no node message and no server request; the vendor programs' checksums match what their makers published; the image builds in CI.
Net LOC: about 800.
Review: adversarial (sign-ins, public page).

### Chunk 7: The screens

Implements: §1, §4 (states), §5 (what the person sees)
Interfaces: consumes Chunks 2–6 · produces **Run agents in the cloud** in the web app, the machine's row with its state and spending, Stop, Resume, Delete, the cap, and the same row in the Mac app
Operating point: user-facing; desktop and phone widths.
Done when: browser checks cover every state in §4's table, not enough credits, the cap reached, a failed wake and Delete with an unpushed branch; price and cap show before anything starts; Stop everything reaches the machine from both apps; screenshots at both widths; the button is hidden unless the server says the account may use it.
Net LOC: about 900.
Review: plain.

### Chunk 8: Trial, promises and invited people

Implements: §7, §9
Interfaces: consumes everything above and DROdio's answers · produces a real host connection, the changed promises, and the invited list
Operating point: the team, then at most 10 people.
Done when: D and G are a yes before the first real machine; the trial's numbers are written into §5 and every item in §11 is answered; the changes in §7 land in the same PR that lets the first invited person in, with the privacy page live first; C, H, I and J are done before that; Stop, Delete and running out of credits are each run once on a real machine.
Net LOC: about 200, plus the privacy page in the website's repository.
Review: adversarial.

## Sources

Read on 2026-12-24. Code was read at `f997addca`.

- **A1** [Claude Code: legal and compliance](https://code.claude.com/docs/en/legal-and-compliance), "Can customers offer Claude Code in their products?" and "Authentication and credential use"
- **A2** [Anthropic Commercial Terms](https://www.anthropic.com/legal/commercial-terms), D.4
- **O1** [Codex authentication](https://developers.openai.com/codex/auth), "Login on headless devices"
- **F1** [Fly.io terms](https://fly.io/legal/terms-of-service/), "Subscription" and "Restrictions"
- **S1** [Sprites 2 overview](https://docs.fly.io/sprites/sprites-2/overview.md): limits, prices, region, SOC 2 and EU terms
- **S2** [How Sprites sleep and wake](https://docs.fly.io/sprites/concepts/lifecycle.md)
- **S3** [Durable and ephemeral disks](https://docs.fly.io/sprites/sprites-2/disks.md)
- **S4** [Scoped tokens](https://docs.fly.io/sprites/sprites-2/scoped-tokens.md), "Actions"
- **S5** [Egress policies](https://docs.fly.io/sprites/sprites-2/egress-policies.md), "HTTPS inspection and certificates" and "Know the limits"
- **C1** [Cloudflare Containers limits](https://developers.cloudflare.com/containers/platform-details/limits/)
- **C2** [Cloudflare Containers FAQ](https://developers.cloudflare.com/containers/faq/) and [snapshots](https://developers.cloudflare.com/containers/guides/snapshots/)
- **C3** [Cloudflare Containers pricing](https://developers.cloudflare.com/containers/pricing/)
- The hosted-machine research, draft PR #3093, for the Linux gaps in the node and the memory reading
