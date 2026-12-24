# Running agents on a hosted machine: research and design draft

Date: 2026-12-24 · Status: draft for DROdio's decisions (§8). Nothing here is built, bought or agreed. It builds on the nodes design (`2026-12-19-yoke-nodes-design.md`).

## 1. Recommendation

**Give each person their own Linux machine that runs Yoke's node, and let them sign in to Claude and Codex on that machine themselves.** Build it in two steps:

1. **Bring your own machine.** Make Yoke's node run on Linux. A person pastes one command on any Linux machine they rent, and it joins their Yoke account like another Mac. Yoke pays nothing and never holds the machine.
2. **One click.** A button on yoke.is makes that same machine for them. Yoke then runs the machine, so this step needs agreements, a budget and a price.

Three findings lead there:

- **It works today.** Kitchen ships Linux builds, and its repository has a ready image for a hosted machine on exe.dev, where the owner signs in to Claude with their own plan.
- **Anthropic allows it, with conditions.** A company may host the unmodified Claude Code if each person signs in with their own account. The company may not collect, store or pass along that sign-in.
- **The machine should run Yoke's node, not Kitchen alone.** Yoke is moving its agents from Kitchen to the node, and the node already has the server connection, pairing, Stop and leases that a hosted machine needs. Kitchen can run beside it for agents that haven't moved.

## 2. Where it runs

| | Linux machine | Cloud Mac |
|---|---|---|
| Kitchen | Release builds for x86-64 and ARM [K1] | Release builds for Apple silicon and Intel [K1] |
| Kitchen also needs | `tmux`, and Claude Code installed and signed in; Codex only for Codex agents [K2] | The same |
| Claude Code | Ubuntu 20.04+, Debian 10+ or Alpine 3.19+; 4 GB of memory or more [A1] | macOS 13+; 4 GB or more [A1] |
| Where Claude Code keeps the sign-in | A file only that user can read, `~/.claude/.credentials.json` [A2] | The Mac's Keychain, or the same file when the Keychain is locked [A2] |
| Where Codex keeps it | `~/.codex/auth.json` in plain text, or the system's credential store [O1] | The same |
| Yoke's node | Compiles on Linux (CI lints it there), but can't pair yet (§5) | Works |
| Shortest rental | Billed by the second | 24 hours, under Apple's licence [M1] |
| Can build Mac and iPhone apps | No | Yes |

**Use Linux.** It costs less, starts in seconds and can be paused. Apple's licence also limits renting out Macs: at least 24 hours at a time, for one customer's sole use, for "Permitted Developer Services" such as builds and tests, with advance notice to Apple [M1]. Whether an always-on agent machine fits that wording is a question for a lawyer. Offer a cloud Mac later, only for people who build Apple apps.

**One machine per person, never shared.** Kitchen's security notes say it is not a sandbox: every agent runs as the same user, with that user's files and accounts, and Codex agents share one Codex sign-in [K3]. The wall between two people has to be the virtual machine.

**Size.** On a busy Mac on 2026-12-24, 28 Claude processes used 435 MB each on average and 1,050 MB at most. Four agents plus a project's own builds and tests fit in 4 processors and 8 GB. A heavy build needs more. This is one reading on a Mac, not a test on Linux.

**Candidate hosts**

| Host | For | Against |
|---|---|---|
| exe.dev | Kitchen already has an image for it; pausing stops the processor and memory charge; disks persist [H1] | Its standard terms forbid reselling the service [H2] |
| Fly.io | Billed by the second; an API to start and stop; disks persist [H3] | Its standard terms limit use to the customer's own internal use and forbid use "for the benefit of a third party" [H4]; its quick resume is advised only up to 2 GB of memory [H5] |
| Cloudflare Containers | Yoke's server already runs on Cloudflare | Disk is wiped by default each time the machine sleeps, and the largest standard size has 20 GB [H6] |

Cloudflare doesn't fit, because agents need their files and sign-ins to last. For either of the others, get written permission before step 2.

## 3. Keeping each person's sign-ins theirs

**What the vendors say**

- **Anthropic** lets a company run Claude Code in "hosted sandboxes or other agent infrastructure" if the company agrees to its Commercial Terms, leaves the program unmodified with every sign-in method available, and doesn't pay for, resell or stand between the person and their Claude usage [A3]. Developers "may not collect, store, or intermediate Claude.ai credentials or session tokens", and sign-in "must complete through Anthropic's own flow" [A3].
- **Plan limits** assume "ordinary, individual usage" [A3]. The page doesn't say how a team of agents running all day counts. Ask.
- **OpenAI** documents signing in on a machine with no browser: the machine shows a link and a one-time code, and the person enters the code on OpenAI's own page [O1]. It says not to share one `auth.json` between machines or jobs running at once [O2], and its terms forbid sharing an account [O3]. I found no OpenAI page that clearly allows or forbids a company hosting Codex for people using their ChatGPT plans. Ask.

**How sign-in would work**

1. The hosted machine starts the vendor's own program: `claude auth login`, or `codex login --device-auth`.
2. **Codex:** Yoke shows the link and code. The person finishes on OpenAI's page. No secret comes back through Yoke. They must first turn on device code login in their ChatGPT security settings [O1].
3. **Claude:** the person opens Anthropic's link and approves. Anthropic may then show a code to paste back into the machine. That code must not pass through Yoke in a form Yoke can read. In step 1 the person pastes it into their own terminal on the machine. For step 2, the page would encrypt it so only that machine can open it.
4. The vendor's program saves the sign-in on that machine's disk. Yoke never asks for it, copies it, logs it or backs it up.

**What this can't promise.** Whoever runs a machine can, in principle, read its disk. In step 1 that is the person and their host, so the sign-in never touches Yoke. In step 2 Yoke's own hosting account could reach the disk, and Yoke serves the page that does the encrypting. We could honestly say "Yoke's software never sends us your sign-in", with staff access locked down and logged. We could not say "Yoke couldn't reach it".

Kitchen's exe.dev image sends the pasted Claude code through a one-time link on Plow's server and types it into the machine [K4]. That may or may not count as standing in the middle under Anthropic's rule. Don't copy it without asking Anthropic.

**Other sign-ins.** Agents also need Git access. Use a sign-in limited to the chosen repositories. Don't copy the person's `gh` sign-in from their Mac.

## 4. What it costs

Machine cost only. Claude and Codex usage stays on each person's own plan, billed by the vendor. Prices were read on 2026-12-24, in US dollars before tax.

| One person's use | Machine | Hours a month | Fly.io | exe.dev |
|---|---|---|---|---|
| Light: 1–2 agents, a few evenings | 2 processors, 4 GB, 20 GB disk | 40 | $8 | $6 |
| Regular: about 4 agents in working hours | 4 processors, 8 GB, 50 GB disk | 160 | $38 | $38 |
| Always on: about 4 agents | 4 processors, 8 GB, 50 GB disk | 720 | $140 | $151 |
| Heavy: about 10 agents, always on | 8 processors, 16 GB, 100 GB disk | 720 | $279 | $302 |
| Cloud Mac, always on | M4 Mac mini, 16 GB | 720 | — | about $149 at MacStadium |

How these were worked out:

- **Fly.io:** listed prices are $66 a month for 2 dedicated processors with 4 GB, and $0.15 per GB of disk [H3]. The larger sizes are scaled from that price and need checking in Fly.io's calculator. Each row includes a 10 GB system disk charged while stopped.
- **exe.dev:** $0.105 an hour per 2 processors and 4 GB [H1]. Light and Regular add extra disk at $0.08 per GB, a figure from search results; its pricing page didn't show me the rate. Always-on machines come with enough disk. A shared $75-a-month team plan comes on top and includes the first 2 processors and 4 GB.
- **MacStadium:** from a search result. Its live pricing page didn't show me a price.
- **Not included:** network traffic, backups, support, payment fees, and staff time.

**Sleeping when idle matters most.** The same machine costs about $38 a month in working hours and about $140 always on. But a sleeping machine can't hear a new message: Yoke's server must ask the host to wake it, and agents that work overnight keep it awake. Test that before setting a price.

For example, 100 regular users would cost about $3,800 a month, and 100 always-on users about $14,000.

## 5. Connecting with one click

**What exists.** On yoke.is a person can already have a project on Yoke's server. The server pairs machines, sees whether each is online, leases tasks to it and sends Stop (`relay/src/nodes.ts`, `relay/src/leases.ts`). The node only connects outward, so a hosted machine needs no open port. No released app pairs a node yet.

**What is missing for Linux**

| Piece | Today, on `b74f5c58` | Needed |
|---|---|---|
| The node's private key | Mac Keychain; every call fails on other systems (`src-tauri/src/keychain.rs:80`) | A file only the node's user can read, on an encrypted disk |
| Confirming a pairing | Touch ID or password; always refused on other systems (`src-tauri/src/yoked/confirm.rs:71`) | A fresh confirmation in the person's browser |
| Machine id | The Mac's hardware id (`src-tauri/src/yoked/pairing.rs:208`) | A random id made at install |
| Starting at boot | `launchctl` (`src-tauri/src/node_local.rs:275`) | A `systemd` service |
| Stopping an agent's processes | Has a Linux path through `/proc` (`src-tauri/src/yoked/tree.rs:328`) | Tests on Linux |
| Agents as a separate user | They run as the node's user | Their own user, so an agent can't read the node's key |

**Step 1, paste one command.** In Settings, Add a cloud machine shows a command with a one-time code that expires in minutes. It installs the node, which makes its own key and shows a short number. The person checks that the number matches in their browser and confirms. Then they sign in to Claude and Codex in the machine's terminal.

**Step 2, one button**

1. The person presses **Run agents in the cloud** on yoke.is, and sees the size, price and sleep setting first.
2. Yoke's server asks the host for a new machine from a fixed, checked image, and gives it the one-time pairing code.
3. The machine makes its own key and pairs. Yoke never sees the private key.
4. The person signs in to Claude or Codex (§3), picks a repository, and the first agent starts.
5. **Stop** ends every agent, then pauses the machine. **Delete** signs out, revokes the key and deletes the disk.

The server needs one new part: a small service that creates, wakes, pauses and deletes machines and records each action. It holds the hosting account's key, so keep it apart from the public server.

## 6. Risks

| Risk | What to do |
|---|---|
| **A vendor changes its rules or blocks accounts.** Anthropic says it may enforce without notice [A3] | Get answers in writing before step 2. Always offer API keys as a second way in |
| **A stolen machine exposes sign-ins and code** | One machine per person, encrypted disk, no open ports, narrow Git access, one-press delete |
| **A harmful instruction in a web page or repository takes over an agent** | Run agents as their own user, limit where the machine can connect, keep approvals for risky actions |
| **It breaks a promise.** The nodes design says the server never holds code, and AGENTS.md says a person's files stay on their Mac | Ask first (§8), then change both documents in the same PR that ships it |
| **Costs run away** | Sleep by default, a spending cap for each person, and an alert to us |
| **Misuse**, such as mining or spam | Require a payment card, limit new accounts, and be able to suspend a machine |
| **Unsaved work is lost** | Push work to its branch often, as the nodes design says, and keep disk snapshots |
| **We become the support desk** for people's servers | Start with a small invited group |

## 7. Build order

Each piece is its own task, and none starts until §8 is answered.

1. **The node on Linux:** key file, machine id, `systemd`, a separate user for agents, and the existing node tests run on Linux in CI.
2. **Pairing without a Mac:** the one-time code and browser confirmation. Needs a security review.
3. **Add a cloud machine:** the page and install command. Step 1 ships here.
4. **A two-week trial** on one rented machine: memory, sleep and wake times, sign-ins that last, and the true cost.
5. **The machine service and one button:** only after the trial, the written answers and a price.

Piece 1 also helps anyone who wants to use a Linux computer they already own.

## 8. Decisions for DROdio

1. **Where to start?** Recommended: bring your own machine first, then one click. The other way is quicker to show off, but needs agreements and spending before we have learned anything.
2. **May code live on a machine Yoke runs?** Step 2 needs a yes, and it changes a promise we make today. Step 1 doesn't.
3. **May we contact Anthropic, OpenAI and a host?** Ask Anthropic about the pasted code and all-day agent teams, OpenAI about hosting Codex on ChatGPT plans, and exe.dev or Fly.io for permission to run machines for our users. A lawyer should read Anthropic's Commercial Terms first, because they limit building competing products.
4. **A trial budget?** Recommended: at most $200 for one always-on machine for a month. Nothing is spent without a yes.
5. **Who pays later?** Recommended: the person pays for machine time, with a cap, and keeps their own Claude and Codex plans.
6. **Work with Plow?** Kitchen is Plow's open-source project, and Plow already launches a hosted version. We could build on it or run our own. Recommended: talk to them before step 2.

## 9. What I didn't check

- Nothing was run on a hosted machine. The Linux findings come from reading code and documentation.
- I didn't time waking a sleeping machine with agents on it.
- I am not a lawyer. The terms are quoted so that one can check them.
- Scaleway's page refused the request, so its Mac prices aren't here.

## Sources

Read on 2026-12-24. Kitchen was read at `plow-pbc/kitchen` commit `6d9a85a`.

- **K1** Kitchen `.github/workflows/release.yml`, lines 77–80
- **K2** Kitchen `README.md`, "You need macOS or Linux…"
- **K3** Kitchen `SECURITY.md`, "Trust boundary"
- **K4** Kitchen `exe-dev/README.md` and `exe-dev/login-watch.py`
- **A1** [Claude Code system requirements](https://code.claude.com/docs/en/setup)
- **A2** [Claude Code authentication](https://code.claude.com/docs/en/authentication)
- **A3** [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) and [Anthropic Commercial Terms](https://www.anthropic.com/legal/commercial-terms), section D.4
- **O1** [Codex authentication](https://developers.openai.com/codex/auth)
- **O2** [Codex sign-in for automation](https://developers.openai.com/codex/auth/ci-cd-auth)
- **O3** [OpenAI terms of use](https://openai.com/policies/terms-of-use/)
- **M1** [macOS Tahoe licence](https://www.apple.com/legal/sla/docs/macOSTahoe.pdf), section 3
- **H1** [exe.dev pricing](https://exe.dev/pricing) and [documentation](https://exe.dev/docs/all), "Standalone VMs"
- **H2** [exe.dev terms](https://exe.dev/docs/terms-of-service), "Restrictions and Acceptable Use"
- **H3** [Fly.io pricing](https://fly.io/docs/about/pricing/)
- **H4** [Fly.io terms](https://fly.io/legal/terms-of-service/), "Subscription" and "Restrictions"
- **H5** [Fly.io suspend and resume](https://fly.io/docs/reference/suspend-resume/)
- **H6** [Cloudflare Containers pricing](https://developers.cloudflare.com/containers/pricing/) and [FAQ](https://developers.cloudflare.com/containers/faq/)
- MacStadium: [pricing](https://macstadium.com/pricing), as shown in search results
