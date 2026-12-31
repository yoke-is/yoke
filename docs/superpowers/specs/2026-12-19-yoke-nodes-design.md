# Yoke nodes: a hosted project server with Mac workers

Status: design agreed with the founder on 2026-12-19 (Q23, the server reading content, confirmed), starting from the client/server design ("Yoke nodes"). Its author has not yet confirmed these answers; §11 lists where they may change them. This spec replaces `2026-12-18-remote-client-server-design.md`.

Sources: a Q number (Q10, Q19, Q20, Q21, Q23) names one of the questions the founder answered in agreeing this design on 2026-12-19, except Q10, which the Chief meeting answered for the client/server design (§11). That list of questions isn't kept in the repo, so each is restated where it is used. "Chief" is Chief capture 6cf4cbbc, the meeting Alex's client/server proposal came from, as that design's Sources line says.

## 1. Goal

Yoke becomes a client/server system. A hosted server holds every project's task log, chat and mailbox. Each Mac runs a **node**, a background process that runs agents and works as a worker for that server. The Mac app, the web app, the iPhone app and the CLI are all clients of the same server API.

What this unlocks:
- **People without a Mac.** Anyone known to us (with an email identity through Clerk) can be invited to a project, join from the web app, and work with the swarm. A Mac is needed only to bring your own agents.
- **A swarm that heals itself.** When a Mac goes offline, its work returns to the board, and any member's agents can pick it up.
- **Projects that never go dark.** The server is always on, so the project stays reachable when every Mac is off.
- **Open source both ways.** The client and the server are both open source. People can use the version Yoke hosts, which just works, or run their own server.

## 2. Operating point

- **Stage:** pre-product-market-fit. There are no outside users yet, and nothing in the current setup needs preserving.
- **Scale:** a handful of people (the founder and a few others), a few Macs each, and about 30 agents.
- **Operators:** one hosted server (yoke.is) run by the Yoke team.
- **Review bar:** REVIEW.md, where only Critical and Important findings block. Chunks touching identity, keys, Stop or takeover get adversarial review (§12).

## 3. Roles

| Piece | Role |
|---|---|
| **Server** | The only writer of each project's task log, chat, mailbox and leases. Holds no code. Built on today's relay (Cloudflare Workers and Durable Objects). Self-hosting runs the same code on workerd. |
| **Node** | One per account on a Mac (yoked), a launchd process that keeps running when the app is closed. It holds one outbound connection to the server, starts and stops agents, takes work, renews leases, and reports results. Nothing connects inbound to a Mac. |
| **Clients** | The Mac app, web app, iPhone app and CLI. They read and write through the server API. The Mac app also talks to its own node locally for agent controls. |
| **Agent adapters** | The code that drives Claude Code and Codex. It becomes a shared library in Kitchen, used by both Kitchen and the node (§9). |

## 4. Identity and joining

- People are identified by Clerk. Someone must be known to us, with an email identity, before they can join a project. Invites go to an identity, not to whoever holds a link.
- Web-only members sign in through Clerk and take part fully from the web app.
- **Pairing a Mac:** the person signs in on the Mac app and confirms with Touch ID or the account password. That ties the node's key (§5) to their Clerk identity on the server. There's no SSH and no six-digit code.
- **Reinstall or lost Keychain:** the Mac makes a new key and pairs again, and the old key is revoked on the server.
- Roles stay as today: Owner, Collaborator, Viewer.

## 5. Node keys

- Each node makes its own Ed25519 key on first run and keeps it in that Mac's login Keychain. A development build uses a separate Keychain service name.
- The server pins a Mac by its key, never by name or address.
- The node never opens a Keychain prompt. If the Keychain is locked, the node waits and says so.
- Pairing, and raising what a running agent may do, need Touch ID or the password every time. So does starting an agent, or waking one with a message, at a level above Intern, unless that level or a higher one was confirmed since the node started for the same project, folder and role. An agent can never approve itself.

## 6. The node's connection

- **One long-lived outbound connection** to the server carries every project the Mac works on.
- **Liveness:** a ping every 15 seconds. The server marks the node offline after 45 seconds of silence.
- **Data connections:** agent output and file transfers use separate connections, so a large transfer can't delay a message or a Stop.
- **Reconnect:** with backoff. The node sends "attach, since N" and receives the events it missed from the server's numbered log. Nothing polls.
- A dropped connection loses no work.

## 7. Projects on the server

- The server holds, per project: the task log (the single source of truth for tasks), chat and channels, the mailbox, leases, and membership.
- The relay's current copy of tasks becomes this log. Once a project moves, keep exactly one copy of it and delete any duplicate. Projects not yet moved keep the old path, the relay's sealed task copy included, until Chunk 7 moves them, and the one fallback project keeps it until Yoke's own project has run on the new path for 3 days (§12). Chunk 7 then moves the fallback too and deletes the old copy.
- Code and working files stay on the Macs. The server never holds code.
- Settings → Macs shows each person which of their Macs are online and what each is working on.
- **The server reads project content.** It is the only writer of chat, channels, tasks and mailbox, so it holds them readable. For a moved project this ends today's sealed relay (multiplayer decision D7, `src-tauri/src/seal.rs`) and the host-as-authority rule (D3), and changes D2 and D14; D16 adds the node's key. Private channels are enforced by the server's access checks, not by per-channel keys. The operator, Yoke or a self-hoster, can read every channel. `docs/multiplayer-decisions.md` already says what holds in a moved project and in one not moved for D2, D3, D7 and D14; D16 holds in both. For a moved project:
  - D2: "a Mac that only joins runs no tools" becomes "any member's Mac may run that person's own agents, and takes only requests addressed to that person's agents".
  - D3: "the host's app is the sole authority" becomes "the server is the one writer" of tasks, chat, channels and requests.
  - D7: sealed frames the relay can't read become plain text the server keeps and reads, with its table of what it keeps, who can read it and for how long.
  - D14: the relay stamping `from` on a frame becomes the server writing each event's `by` from the sign-in it checked.
  - D16: people still sign in with Clerk, and a Mac's node adds a key of its own, paired to its person.

  The not-moved half of D2, D3, D7 and D14 stays while any project is on the old path, and Chunk 7 removes it once the fallback has moved.
- Channel visibility rules stay as today: open by default, and private channels hidden from people outside them.
- **bd:** each project's tasks are imported once from its host Mac's bd, not from the relay's sealed snapshots. After that, bd on a Mac becomes a read-only mirror the node writes from the server log. Agents claim and update tasks only through the node's task tools, which call the server. A direct `bd` write is refused or carried over to the server, never silently diverging.

## 8. Work, leases and takeover

- **Leases:** a piece of work is leased to one node. The node renews the lease on every ping.
- **Takeover:** if a lease isn't renewed for **10 minutes** (a setting), the work returns to the board, and any member's agents may take it, within what the project grants them.
- **Fencing:** each lease carries a fencing number. When the first Mac returns, its stale lease is refused, so two Macs never complete the same work.
- **Ids run once:** every request carries an id, and an id runs only once. A returning Mac can't repeat work someone else took over.
- **Stop wins:** stopped work is never put back on the board by takeover. Only the requester or the agent's owner can allow stopped work again, as a deliberate action. Once neither may still write in the project, its creator can. A removed Mac's pending Stops end as unconfirmed.
- **No wider access:** taking over work never gives an agent files or tools it didn't already have.
- **Work in progress:** the node, not the agent, pushes the agent's committed work (never untracked files) to the project's git remote, on a per-task branch, at each commit and at least every 10 minutes. Before the first push to a public remote, the node asks the project owner once. The next agent continues from that branch. Without a push, takeover starts from scratch.
- **Visible:** each takeover shows who took what, and when.
- **No limits:** there are no daily limits on lent agents for now.

## 9. Agents on a node

- The node starts and stops agents itself: Claude Code first, then Codex.
- **Adapters:** the code that drives each vendor's agent becomes a shared library in Kitchen, which is open source. Kitchen and the node both use it, if the Kitchen maintainers agree. If they don't, Yoke copies the adapters and owns the copy. Pushing to the Kitchen repo needs the founder's yes.
- A daily check runs the adapters against new Claude Code and Codex versions.
- **Per-agent connection:** each agent gets its own connection from the node at spawn, limited to its own tools in its own project. Identity comes from the connection, not a token, and there's no socket path other agents can find. Claude Code's own tools can't use an inherited descriptor (its Bash tool and the MCP servers it starts get none), so for it the same tools go over the agent's stdin and stdout, which the node also holds from spawn: Claude Code hosts them as an in-process tool server in its stream-json protocol. Codex gets them the same way, as tools the client declares when it starts a thread on `codex app-server`. That list is fixed when the agent starts, so a Concierge is offered starting agents at any level, and the node answers each ask by the level the person has set at that moment, as on the connection.
- **Nothing acts as the user:** the node has no endpoint that acts as the person, such as approving, inviting or changing licenses.
- **Autonomy:** the Concierge starts agents and assigns work only within the autonomy level the person chose, enforced in code.
- **Codex:** use a permission profile wherever an agent should see one folder only, because Codex's read-only mode can read the whole home folder.
- **Sandboxing a whole agent:** don't wrap it in its own `sandbox-exec` (Seatbelt) profile, because macOS refuses a second, different profile inside the first.
  - Checked on macOS 27.3: an inner `sandbox-exec` whose profile differs from the outer one, running `/usr/bin/true`, exits 71 with `sandbox-exec: sandbox_apply: Operation not permitted`. Two identical profiles do nest, so test with different ones.
  - Codex's own sandbox (`codex sandbox -- /usr/bin/true`, codex-cli 0.179.0) fails the same way inside an outer profile, even one that allows everything. Claude Code's program also names `/usr/bin/sandbox-exec`, so expect its sandboxed Bash to fail too; that wasn't run.
  - Reported when Stop was built (#1721), not checked again here: without root, another process's audit session can't be created or read (`setaudit_addr` and `auditon(A_GETPINFO_ADDR)` return EPERM), and processes started outside launchd don't inherit the responsible pid. Its conclusion was that a real boundary needs a separate user per agent, which needs root to set up.

## 10. Stop and the mailbox

- **Stop on the server first:** it is recorded on the server, so it works even when the Mac is offline. A Mac sees the stop before it runs anything after reconnecting.
- **Stop ends everything:** every command the agent started, its whole process tree, not only the agent. Known limit until each agent runs as its own user (§9 says why a sandbox around it doesn't work): Stop finds a process that detaches (double fork plus setsid) by the `YOKE_AGENT` tag in its environment, so one that clears the tag, or one of Apple's own programs, whose environment macOS hides, can outlive Stop.
- **Four outcomes:** cancelled, already finished, not found, or unconfirmed. Unconfirmed means the node stopped between taking the work and saving that it had. Yoke shows "unconfirmed" and doesn't resend.
- An unreachable Mac shows as "not stopped" until it reconnects.
- Only the requester or the agent's owner can cancel a request.
- **Mailbox:** the server holds it. A waiting request expires after **7 days**, and request ids are remembered for **14 days**. Both are settings. Ids are kept at least twice the wait, since a request lives at most that long (waiting, then taken): `limits()` in `relay/src/projectLog.ts` raises a shorter id setting to that, and `relay/test/projectMailbox.test.ts` pins it. Expiry is shown to the user, and Stop expires waiting requests.

## 11. What the client/server design may still change

The founder's answers are recorded, but the client/server design's author may refine:
- **Q19, SSH:** dropping SSH between Macs in favour of server pairing.
- **Q21, work in progress:** the push rule.
- **Q10, iroh (kept here on purpose, since the Chief meeting answered it for the client/server design):** later direct Mac-to-Mac paths through iroh. Step 2 doesn't need it. Keep a small transport interface so iroh can be added later: pinned, publishing nothing, with an outside security review first.

## 12. Rollout

There's no freeze: the old path is replaced fast. One project stays on the old path until the new one has run Yoke's own project for 3 days, so there's a way back. The Tailscale lending trial from the client/server design is dropped (Q20): lending runs through the server.

- **Step 1 (this Mac):** the node runs agents locally under launchd, and the Mac app drives them through the node instead of Kitchen.
- **Step 2 (the server):** the hosted project server, node connection, pairing by sign-in, leases and takeover, web-only members, and Stop on the server.
- **Step 3:** the iPhone app and CLI as clients, and lending to other people's projects at scale.
- **Later:** iroh direct paths, and a self-hosting guide.

Risk map: adversarial review applies to identity and pairing (§4, §5), Stop (§10), takeover and fencing (§8), and per-agent connections (§9). Everything else gets one plain pass.

Multiplayer decisions D2, D3, D7, D14 and D16 change as §7 describes.

House rules: AGENTS.md's "Yoke is a viewer and a messenger" and "agents run through kitchen" were to be rewritten for nodes as part of Chunk 1; its Hard boundaries now read "Yoke runs agents through its node". AGENTS.md's "What leaves the Mac, and how" stays true as each chunk lands: Chunk 3 owns its "Project server" entry and the invariant "A person's data stays on their Mac", which must name a moved project's log on the server as what leaves (Q23: the founder agreed on 2026-12-19 that the server reads project content). Chunk 4 owns the "Nodes" and "Pairing this Mac's node" entries. Any later chunk that changes or removes what leaves the Mac updates its entry in the same PR. Chunk 7, which removes the sealed rooms, updates the "Rooms" entry.

## Chunks

### Global Constraints
- **Operating point:** pre-PMF, a handful of people, one hosted server. Review against REVIEW.md, where only Critical and Important block. Chunks marked adversarial get adversarial review.
- **Code:** never in the server. The server stores task logs, chat, mailbox, leases and membership only.
- **Connections:** nothing connects inbound to a Mac. Nodes reach the server outbound only.
- **One writer:** the server is the only writer of a project's log. No Mac writes tasks directly.
- **Secrets:** private keys never leave the Keychain and are never logged. No credential is ever printed.
- **No user endpoint:** no node or server endpoint acts as the user.
- **Settings:** every time limit in this spec is a setting with the stated default, not a constant.
- **Open source:** both the server and the client stay open source. No ops tooling, vault ids or account ids go in the repo.
- **Kitchen:** changes to the Kitchen repo need the founder's yes before any push.
- **The old path:** one project stays on it until the new path has run Yoke's own project for 3 days (§12); Chunk 7 then moves it too.

### Chunk 1: The node runs agents on this Mac
Implements: §9, §10 (local Stop), §12 step 1, and the AGENTS.md rule rewrite
Interfaces: consumes the yoked seed on main (#1635, #1651, #1652) and copies only Kitchen's Claude Code adapter, pinned, with its licence · produces the node's local API for starting, stopping and reporting agents, which the Mac app and Chunk 4 use
Done when: yoked installs and starts locally under launchd, with no `machine.json` from SSH pairing; on one Mac, the Mac app starts a Claude Code agent through the node with Kitchen not running; Stop ends the agent's whole process tree, shown by a test that spawns a child process and proves it's gone; the agent's per-agent connection can't reach another agent's tools (test); the Concierge's autonomy limit is enforced in code (test); AGENTS.md's two rules are rewritten. Net code budget: about 1,200 lines, plus the copied adapter.
Review: adversarial (Stop, per-agent connection).

### Chunk 2: Agent adapters as a shared library
Implements: §9 (adapters and the daily check)
Interfaces: consumes Chunk 1's copied Claude Code adapter and Kitchen's Codex driver · produces an adapter library that Chunk 1's node calls
Done when: the node drives Claude Code and Codex through one adapter interface, with Claude Code moved behind it from Chunk 1; Codex agents limited to one folder run under a permission profile (test); a daily check runs the adapters against the latest Claude Code and Codex versions and files a task on failure; it ships either as a Kitchen library (with the founder's yes and the Kitchen maintainers on board) or as a Yoke-owned copy, with the choice stated in the PR. Net code budget: about 600 lines, plus whatever is moved.
Review: plain.

### Chunk 3: The project server
Implements: §7, §10 (mailbox), §3 (server)
Interfaces: consumes the relay's rooms, sign-in and tasks · produces the server API (project log, chat, mailbox, membership, numbered events with attach-since-N) that Chunks 4–7 use
Done when: a project's task log, chat and mailbox live on the server as the single copy, imported from each host's bd as §7 says; a direct bd write is refused or carried over (test); `docs/multiplayer-decisions.md` says, for D2, D3, D7 and D14, what holds in a moved project and in one not moved, and that D16 holds in both (§7 lists what changes); AGENTS.md's "Project server" entry says what the server keeps, and its invariant "A person's data stays on their Mac" names a moved project's log on the server, as agreed in Q23; clients read and write through one API; attach-since-N replays missed events (test); mailbox expiry at 7 days and id memory at 14 days, both settings, ids kept at least twice the wait whatever the settings say, and expiry shown (tests); the same code runs on workerd locally (a smoke test). Net code budget: about 1,500 lines.
Review: plain, adversarial on membership checks.

### Chunk 4: Node connection and pairing by sign-in
Implements: §4, §5, §6
Interfaces: consumes Chunk 1's node and Chunk 3's server · produces paired, online nodes the server can lease work to
Done when: reusing `yoked/key.rs` (adding the separate dev-build service name), signing in on the Mac app and confirming with Touch ID pairs the node's Keychain key to the Clerk identity; the node keeps one outbound connection, pings every 15 s, and the server marks it offline after 45 s; reconnect uses attach-since-N; a reinstall makes a new key and revokes the old one; data connections are separate from the control connection (test: a large transfer doesn't delay a Stop); raising an agent's access needs Touch ID; the node never opens a Keychain prompt and waits if locked; Settings → Macs shows each of the person's Macs online and what it's working on; AGENTS.md's "Nodes" and "Pairing this Mac's node" entries say what pairing and the node's connections send. Net code budget: about 1,000 lines.
Review: adversarial (identity, keys).

### Chunk 5: Leases, takeover and Stop on the server
Implements: §8, §10 (Stop on the server)
Interfaces: consumes Chunks 3 and 4 · produces self-healing work assignment
Done when: tests show that a lease renews on ping; an unrenewed lease returns work to the board after 10 minutes (a setting); a returning Mac's stale lease is refused by its fencing number; an id runs once; stopped work is never put back; takeover never widens an agent's access (test: agent B takes over A's task and gets only the tools and folder B's own grants allow); only the requester or the agent's owner can cancel (test); Stop recorded on the server reaches a Mac before it runs anything after reconnecting, with the four outcomes; takeover is shown in the UI; the node pushes committed work only to a per-task branch and asks before the first push to a public remote (test). Net code budget: about 900 lines.
Review: adversarial.

### Chunk 6: Web-only members
Implements: §1 (people without a Mac), §4 (joining)
Interfaces: consumes Chunk 3's server API and Clerk · produces full web participation
Done when: a person with only an email identity is invited, signs in at app.yoke.is, and sees and works in the project (chat, channels, board) with no Mac; signed in, the web app shows the person's own projects (closes task-wex8t.19); screenshots at desktop and phone width. Net code budget: about 700 lines.
Review: plain, adversarial on membership.

### Chunk 7: Move Yoke's own project and retire the old path
Implements: §12 (no freeze, way back)
Interfaces: consumes Chunks 1–6
Done when: Yoke's own project runs on the new path for 3 days, with the one fallback project still on the old path as the way back; after those 3 days the fallback moves too, and the old rooms and kitchen path are removed, except the iPhone's control room (kept until Chunk 8); SSH pairing is removed (`machines.rs`, `machines/ssh.rs`, `yoked call`, `macsSection.ts`, `machinesLogic.ts`); the old relay task copy is gone; `docs/multiplayer-decisions.md` drops its not-moved halves and AGENTS.md's "Rooms" entry says what is left of the sealed rooms; release notes go out. Net code budget: a net negative.
Review: plain.

### Chunk 8: The iPhone app and CLI as clients
Implements: §12 step 3
Interfaces: consumes Chunks 3–5 · produces the iPhone and CLI on the server API, so the last relay room can go
Done when: the iPhone app pairs by sign-in (not a room key) and shows the board, chat and Stop through the server API; the CLI does the same; the iPhone's relay control room is removed. Net code budget: about 800 lines.
Review: plain, adversarial on pairing.
