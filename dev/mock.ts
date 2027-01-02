// Browser preview of the UI with the Tauri backend mocked: `npm run dev`, then
// open /dev/mock.html. Projects persist in localStorage so add/remove/reload
// can be exercised.
//
// Unread Inbox items: the mock opens on the first seed project's chat (Yoke, 01SEEDLOCAL), and
// showing a chat marks it read, so a message seeded there is never unread. Seed another project
// (Site, 01SEEDREMOTEREPO) through its `yoke-mock-thread-<id>` and `yoke.inbox.read` keys in an init
// script, as dev/inboxBadge.check.mjs does.
//
// URL flags (`?a&b=2`). Several hide what a check may be looking for: read a flag's line before
// adding it to a URL, and look here before adding a flag, so one name keeps one meaning.
// mockFlags.test.ts fails when a flag is read but not listed, or listed but no longer read.
// With no flag, the open project's thread holds no message (`.thread .msg[data-msg]` finds
// none). For a check that needs one to select, quote or scroll, add a flag that puts some there:
// `code` one Concierge post, `arci` and `reactions` two, `media` and `filed` four, `hooli` 17.
// The thread is kept in localStorage, so a later load without the flag still shows them; use a
// fresh browser context for each run.
//   access=ROLE         a guest's role (mode=guest; default collaborator)
//   accounts            Settings lists saved Claude and Codex accounts, with limit meters
//   agentactivity       routine agent activity in chat, collapsible, plus a permission question
//   agentchats          an agent-to-agent exchange among the human-facing messages
//   agentcontrols       two @AP requests, one whose delivery is uncertain
//   agentnames          hired agents with pool names across runtimes, in chat and terminals
//   agentpaused         agents posted 6 times in their thread with no word from you, so Yoke holds the next
//   agents-pending      Memory: the local project hasn't allowed agents' conversations yet
//   apps=missing        Add agents: neither the Codex nor the Grok desktop app is installed
//   arci                a reply addressing people with all four ARCI letters
//   asked               task-7k2.6 was filed from a chat message: Accountable defaults to the host
//   askedin=here|away   a guest not let in yet, whose host is online or not (mode=guest);
//                       window.__hostHere(bool) and window.__letIn() change it as the relay would
//   asks                a Concierge question needing an answer (the Orchard project's with shared)
//   attach              the next message has a file and a screenshot attached
//   attach=fail-once    the first drawing's attach fails, to show the retry
//   audit=broken        the Audit log says its chain breaks at entry 4
//   audit=long          the Audit log holds 250 older entries too, and its first message is in a channel, Launch
//   autonomy-unreadable Settings can't read the saved autonomy instructions
//   codex-hooks         Yoke has just removed bd's Codex hooks from the first project, with Undo
//   old-kitchen         Kitchen is too old to match commits to agent sessions, once that is on
//   calm                HIDES every blocked agent from status, so a blocked agent looks gone
//                       and can't be routed to or listed in @-menus
//   busylead            the Concierge is mid-turn: busy, with each message sent to it waiting as a ticket
//                       behind that turn (with silent, so no reply takes them)
//   capacity-unavailable  no Mac's agent capacity could be read
//   bdcopy              the first project moved to its server, and its bd copy put a task back
//   blogs               one blog is connected for Share's Draft on
//   chats=empty|noplow|signedout|error  Add agents → Plow chat list
//   checks=failing|pending  the Deploy tab's checks for the checked-out commit
//   ci=none             Starter CI has no plan: the origin isn't on GitHub.com
//   claude=out          Claude Code is signed out on this Mac, so Settings greys out its Concierge picks
//   claude-md           every local project already points CLAUDE.md at AGENTS.md
//   code                a Concierge post with inline code and a code block
//   codexused=N         with accounts, Codex's weekly limit is N% used (without it, no reading)
//   credits=N           the person's credit balance (default 100)
//   credits-unavailable the relay can't say the credit balance
//   verify-email        credits wait for a verified email address, so Settings, under Credits, offers to verify it
//   cutoff              the guest (mode=guest), or the host's first room, is out of the organization
//   doclinks            a Concierge post linking to files in the project's folder: documents, one of them missing, and code by its line
//   domains             a project on the project server: Share's Domain row lists ibm.com (4 joined), and
//                       with members=N the People list shows Kim as having left ibm.com
//   channelagents       with demochannels, a fourth channel, build, that holds only the agent mock
//   demochannels        three channels with messages: one for everyone, one private with the guest Sam,
//                       and one private without Sam
//   deploy=1            mounts the deploy-tab mock instead of the app
//   dms                 with people: Priya wrote in the chat and sent you two direct messages you
//                       haven't read; a message you send with OFFLINE in it stays not delivered,
//                       and one with a picture and OLDER in it has it unconfirmed until it is sent again.
//                       With mode=guest, the host wrote Sam one instead
//   donestages          three more done tasks whose pull requests are open, merged and in production
//   dup                 a second sign-in to the work account's login, flagged as a duplicate
//   epics               more epics to rank, short and long titles
//   devices             with members: the first two people each have a new device waiting for the host
//                       to type its code, 123456 and 654321. With mode=guest, the host needs to
//                       confirm Sam's Mac: the code comes a moment after Ask the owner, and
//                       __deviceAdmitted() is the host's Admit
//   filed               a task filed from a chat message names that message
//   firstsignin         the person is Marlow in a 'Yoke project' organization
//   frontline           the front line takes each message to the Concierge: it writes a reply, hands the
//                       message to researcher 1 (add researchers), and the line under it follows. No answer
//                       comes. With silent nothing moves by itself: window.__frontLine does each step
//   folder              a Claude login in its own folder, not yet asked about your projects
//   hostonly            with demochannels, an answer in launch that the host alone sees
//   grok                a Plow alias for Grok is configured: the only flag that adds a Plow chat
//                       (Settings, the agents panel). It is saved in localStorage (yoke-mock-bots), as is
//                       a chat added on the page, so a browser that ran once with it keeps one
//                       without the flag: start a check from cleared storage
//   hands               the Inbox lists two things only you can do (hands=tasks: two tasks, one asking for an approval)
//   held                with members: an admitted member's message to @AD waits for the host's Approve.
//                       With mode=guest, the messages Sam sends wait for it instead, and with
//                       access=owner so do the agents Sam adds
//   startedhire         with members: an admitted Owner's new agent Wren started without the host's Approve;
//                       the Inbox lists it with Dismiss
//   heldhire            with members: an admitted Owner's new Codex agent Finch waits for the host's Approve.
//                       heldhire=busy: another agent is starting, so Approve queues it, and
//                       __hire("starting" | "added" | "a failure's words") moves it on
//   heldoffer           with members: an admitted Owner's own Gemini agent Scout, on their Mac, waits for the host's Approve
//   heldrestart         the reviewer is held for a turn that was never seen to end, until its Restart
//   kitchen=old         this Mac's kitchen is too old to change a Concierge's model
//   loglinks=off        yoke.is makes no log links: Copy logs' Make a secret link is refused
//   logUploadLost       Copy logs lists an unconfirmed upload with Delete, without a share link
//   owneragent          with members: the host approved an admitted Owner's own Codex agent finch, listed under them
//   myagents            mode=guest&access=owner: this Mac's own agents offered to the project, scout (once removed) waiting, probe in it and ranger removed by the host; the host's Yoke takes a Withdraw out after 1.5 s
//   agentasks           mode=guest&access=owner: two messages to this Mac's own agent probe wait for Approve or Deny; the second, which says MOCK-REFUSE, fails to answer
//   shipped             a task you asked for is in a release: the Inbox asks whether it worked
//   unclaimed           with myagents: the host's list has kestrel, which this Mac hasn't added; Add claims it
//   guestagentless      mode=guest: the host's project has no agents, so messages are to its people (hides every agent)
//   offersfail=WORDS    with myagents: Add, Withdraw and Offer again are refused with WORDS
//   guestowneragent     mode=guest: another Owner's own agent finch is in the project, for a message with @finch
//   myagents=away       as myagents, but the host's Yoke is away, so a Withdraw keeps waiting for it
//   manyowners          with members: four Admins' own agents: two named Sam Ortiz, one with a long name, one with none
//   hire=signedout|missing|error  Add agents → Claude and Codex tiles; default: the agent is hired
//   hooli               Hooli's tasks and moments replace the sample tasks
//   hostaway            with mode=guest: the host is offline, so what the guest sends waits
//   instructions=old    app, mock and reviewer can't take changed instructions
//   invite[=2]          the Join form starts with an invite link (2: to Lantern's room)
//   itemsapart          secret links go to a room apart from the members (first shared on the test server)
//   demogroup           with demochannels and members, a group, Engineering, of three people and Wren, who waits
//   joinchannel         with demochannels, a public channel, engineering, that the guest Sam hasn't joined
//   joined[=2]          this Mac has already joined Sam's room (2: and Lantern's)
//   joinerror=CODE      Join fails with the relay's redeem code (dev/mockJoinErrors.ts)
//   knightwatch=unreadable  Knightwatch's settings can't be read
//   erases              with signedin: Delete account lists three projects on the server that go with the account
//   kwmode=MODE         a project's Knightwatch mode (default automatic)
//   kwsetup             Knightwatch isn't installed yet
//   kwfork=N            pull request N comes from a fork, so Knightwatch refuses it
//   leads               Marketing and Engineering jobs are on, one with a refusal and one with an exception
//   library=demo        the Library starts with demo items
//   library=draft       the demo items, and a sketch kept as a draft
//   lifecycle           history from a short-lived agent that is gone
//   codex=old|new       two saved Codex accounts, on a swarm that can't run agents on them yet, or can (with accounts)
//   limit=N             the first account's 5-hour use in percent (with accounts; default 62)
//   limitpause          every agent but the Concierge is paused on a spend limit
//   links=two|fail      a room's reusable links: two used ones, or the read fails. In Use, a private page's links
//                       too; there also shared (one for several people) and old (the relay has none of those yet)
//   live=real           agent screens come from dev/peek.local.json (a real yoke-live peek)
//   livemove            the Yoke project is shared on the test server, and a needs-you task asks the host to
//                       move it to the live server
//   machines=STATE      Settings → Macs: imac's pairing with Yoke's node is pairing, paired,
//                       needs_update, key_changed or failed; =unavailable offers no pairing
//   maclogin            this Mac's Claude login is signed in to a saved account, listed once (with accounts)
//   madebefore          a message link and a task link for anyone were made before Hide sensitive data
//   idsshown            a host message in the chat has a link for anyone, hidden before Hide hid task,
//                       epic and PR numbers
//   media               a reply carries pictures
//   models              the Concierge's replies name the model that wrote them
//   nodemacs=paired|revoked|fail  Settings → Macs, paired ones (with signedin): this Mac is already paired, its
//                       key was revoked but it still holds the pairing, or the list can't be read; default: two other Macs, this one not paired
//   noderevoke=fail     Settings → Macs, paired ones: Remove on another Mac fails and the Mac stays listed
//   othermacs           Settings > Accounts: two other Macs, one whose Kitchen is too old for a second
//                       Claude login; signin=fail refuses the sign-in on the other as a login it has;
//                       othermacs=picture names both as a release picture may show them, and both can
//   reactions           an agent reacted to a message and a reply, and you to the reply
//   slowimages=MS       a chat picture's data arrives MS after it's asked for (default 1500)
//   repair=start|permissions|sign_in|install_claude|update_yoke  Fix with Claude asks for that press,
//                       about the local project's agents
//   replymentions       with members=N: an agent's reply @-mentions two people (one by name with a space) and an agent
//   nodepaired=yes|unknown|stuck  this Mac's node keeps a pairing, Yoke can't tell, or keeps one
//                       whose Unpair fails because the node isn't running: Sign out and Remove this Mac ask first
//   members=N           the first room is open with N admitted people and one waiting; the app
//                       bar's member circles, room reads and the Share dialog also need relay=up
//   memory=own|error|undefined  Memory reads with the person's own key, fails, or finds nothing
//   memory=sessions     agents' terminal sessions can't be kept on this Mac
//   slowmemories        saved memories take 20 s to read, with a copy from the last launch (all but one)
//   memory=off          as an Owner guest: the host hasn't turned on Memory for the project
//   merge=N             one more needs-you task asking to merge PR #N (default 49)
//   setup-unchecked     with mode=fresh: whether Claude is signed in can't be checked
//   setup-fail          with mode=fresh: installing Claude Code fails the first time
//   mode=fresh          a first run, on a Mac with none of the agents' tools: no projects until Host
//                       setup opens one or Add project makes one, which has no agents until setup installs them
//   mode=guest          this Mac is a guest in every project
//   movedproject        every project is on its project server: a private channel can't be opened again
//   movefail            moving a limit-paused agent to another account fails
//   moved[=handoff]     Yoke moved an agent to another account a minute ago; =handoff: and the
//                       handover of its tickets to the replacement failed
//   moveretry           with limitpause: the watcher's move couldn't start; it tries again in 40 minutes
//   namesakes           with members=N: the second admitted person has the first's name
//   nameless            with members=N: one more admitted person has no name, and the room says
//                       they came in by email invite three days ago
//   needs=N             N more needs-you tasks, for a wide count in the app bar
//   noauto              automatic updates are off
//   nobatch             background reads redraw at the next frame (benchmarks)
//   nocred              Plow has no agent credential on this Mac
//   nodeagents=failed   Agents: this Mac's node died, so its agents can't be read
//   nodeagents=running  this Mac's node runs two agents, Atlas and Birch
//   nodeagents=unconfirmed  Agents: this Mac's node lists two agents that may not have started, one
//                       saved before spawns had tags of their own (so it has no Stop)
//   nokey               Memory has no saved global Sparkle key
//   noname              the person never set a name
//   noscreen            Screen Recording isn't granted until the person grants it
//   nosignin            Yoke isn't signed in
//   noteam              the person has no organization
//   notpickedup         a message and an agent's request that nobody has picked up
//   oldhost             with mode=guest: the host's Yoke is too old to share its channels
//   oldyoke             with members=N: the second admitted person's Yoke can't read private channels
//   one-mac             agent capacity comes from this Mac alone
//   meet                the Concierge suggests a time two people settled on for their calendars, and one it wrote wrong
//   onereading          two people's asks for task-7k2.6 wait for one reading (red), and a card whose
//                       second ask isn't in the chat
//   nologin             nobody is signed in to Claude or Codex on this Mac, and no account is saved
//   op=missing|off|one|two|slow|odd  Settings > 1Password (default two accounts)
//   norelay             with mode=guest: the project can't be reached, so what the guest sends waits
//   orchard=needs|working  the Orchard project's tasks: one working, plus one needs-you with needs
//   notletin            the relay isn't letting the guest (mode=guest or joined) in, and doesn't say
//                       the host removed them
//   orphans             Settings: a removed project left a preview up
//   othermemory         Memory files from two other accounts are on this Mac
//   ownerask            the first project has agents of another account with the signed-in person's name, or with `=mac` ones added while nobody was signed in:
//                       Yoke asks whether they are theirs
//   assumedowners       with ownerask=mac: nobody else has signed in on this Mac, so Yoke took those agents as
//                       the person's without asking; Settings lists them with Undo
//   ownphoto            the signed-in person has a photo
//   projectlinks[=admin]  projects can be linked: + in the message box and Settings > Sharing. The Yoke project
//                       starts with two paused links; =admin answers as to an Admin, who can't change who shares.
//                       With joined&access=owner, Sam's room answers so too, with two more paused links
//   pause-app-mode      app_mode waits until the page dispatches release-mock-app-mode
//   pdf=fail            a dropped PDF isn't on this Mac
//   taskrefs            a reply that names tasks in backticks, alone and inside commands
//   people              the People page as a host sees it, with two guests in the first room; the first
//                       project's agents become ranker, tests and crawler (no sous, app or mock)
//   personpanel         with people and dms: AP asks Priya a question that waits on her answer, and
//                       the first project's Library holds two things she added and a picture the host added
//   mentioned           with people, relay=up and signedin: Priya @-mentions the host, Ana, twice in the first chat
//   photos              every other room member has a photo
//   checkins=none       the host's app can't say who checked in, as an older Yoke can't
//   pictures            two agents of the first project have a latest picture; app saves another before
//                       each later read. With mode=guest, only access=owner is sent them
//   posted              the local Concierge posts unasked, as from its outbox
//   removed             the host removed the guest (mode=guest) from the room; it is still on screen
//   presence=away|auto|failed|setup|demo  Here/Away: Away (auto: by the timer, with one copy
//                       pending; failed: a copy failed), no chat chosen yet, or one copy pending
//   pressfail=timeout|unreachable|failed  the page's first Press Enter fails that way
//   project=NAME        the name of the room a guest sees
//   prompt[=cut|multi|offer|two]  the Concierge waits at a prompt (cut: its options are missing;
//                       offer: an optional tip, dismissed by its Not now; two: ops waits at one too,
//                       which stays); __promptLeaves() clears the Concierge's, __promptChanges() puts
//                       another in its place
//   prompt=lead|escalated  a blocked agent's prompt the lead has (never shown), or passed to the person
//   prompts=N           the local thread starts with N answered prompts
//   prs[=unavailable]   PR references in chat and tasks, in all three states (or unreadable)
//   bareprs             an agent's reply names pull requests by bare number, in bold and in list items
//   quota=full          sharing a project fails: 50 are shared already
//   realthread          the local thread is read from dev/thread.local.jsonl
//   bigthread=N         the local thread is N made-up events (asks, progress notes and long
//                       answers, about 3.5 KB each on average), held in memory
//   oldmention          with bigthread: a message from 5 days back that @-mentions the viewer, not
//                       opened yet, with well over a thousand messages after it
//   relay=up            the relay answers, so Share and Invite people show
//   release=VERSION     What's new shows the bundled release notes for VERSION
//   revoked[=deleted]   the relay said the host removed the guest (mode=guest or joined), or the
//                       host stopped sharing: the guest's Yoke leaves on its own
//   remote[=KIND]       remote projects fail over ssh: identity, identity-unconfirmed, local-access,
//                       local-key, login, refused, dns or swarm-down; otherwise no route to host
//   remote-recovery     a remote permission recovery, with no network calls
//   remotecooks         the remote project shows AP and four agents
//   macs                with signedin: the first project's agents are Marlow's, recorded under their sign-in and
//                       under this Mac's account, plus two of Noor's; the remote project shows AP and four agents
//   namesake            with macs: one more agent, of another account with Marlow's shown name
//   researchers         the lead's two researchers: researcher 1 working on a question, researcher 2 idle
//   requests            with members=N: two people asked to join from shared items, one already invited
//   reopenfails         yesterday's run couldn't reopen an agent on another Mac
//   restart=starting|failed  the local project's kitchen went down on its own (a Mac restart) and
//                       Yoke is starting its agents again, or couldn't;
//                       mac-starting|mac-failed: the same for the other Mac's agents
//   restart=off|exited  the local project's kitchen isn't running, or only its Concierge has exited;
//                       mac-off|mac-exited: the other Mac's
//   restart=held        the local project's agents run, but the work that waited for them hasn't been
//                       handed out; mac-held: the other Mac's
//   restart=closed|refused  the local project's kitchen was closed, or Kitchen refuses to say how it is
//   restart=newer|older the local project's agents were saved by a newer Kitchen than this Mac's, or run
//                       on an older one; mac-newer|mac-older: the other Mac's
//   start=up|held|slow|CODE  with restart=off or mac-off: Start agents is offered, and a press brings them
//                       back, brings them back without their waiting work, takes 3 s, or is refused with
//                       CODE (src/startAgentsLogic.ts)
//   sessions-pending    Memory: the local project hasn't allowed agents' terminal sessions yet
//   settled             a Concierge question its later post marks settled
//   shared              a second local project, Orchard
//   invitemail=down     Email invite and Admit can't email the invite: Share offers Copy invite link
//   sharedlist=down|once  Settings' Shared projects can't be read at all, or only the first time
//   shipped=none|slow   the Deploy tab's shipped list is empty, or takes 3 s
//   shipping=error|unknown  how the project ships can't be read, or isn't known
//   signedin            starts signed in, as Ana Lee. host_name and the host's own posts, comments and
//                       picks stay "Me": the app's host_name is the Mac account's name, not the sign-in's
//   signincheck=fail    the saved sign-in can't be checked: the account row says Couldn't reach sign-in
//   signincheck=late    with signedin: who is signed in can't be checked until window.mockSignInReached is set
//   signedout           (with accounts) one folder login signed out, with a stale reading, and one unchecked
//   signin=fail|noemail Add agents → account sign-in fails, or asks for a name
//   yokesignin=fail     signing in to Yoke fails once the browser has been open a second
//   nopush              no word when a line is saved: only the 4-second poll brings it
//   usage=ask|on|stuck  a copy that shares anonymous usage: with its note still to answer, with it
//                       answered, or with a note whose "Turn off" can't be saved
//   silent              STOPS every canned chat reply and progress note: no agent ever answers
//   site=live|paused|several|unlisted|worker|without-worker|unreadable  the local project's preview site
//   epicpicks=unreadable  where the local project's epics deploy can't be read until one is chosen
//   slowswarm           each Mac takes 4 s to get its projects' swarms ready
//   slow                kitchen_status takes 1.5 s and add_project 4 s
//   solo                the first account is the only Claude account (with accounts)
//   support=fail        Help's Create ticket fails: yoke.is support can't be reached
//   support=replaced    a ticket's link stops working once it is made, as after Replace link on yoke.is
//   spend=N             this Mac's Claude login has used N% of its monthly spend cap
//   stopsharing=lost    Stop sharing gets no answer, and doesn't go through
//   stopped[=unreadable|node|jump]  everything is stopped (by the key, or by an unreadable record;
//                       node: this Mac's node hasn't confirmed Stop; jump: it waits for a queue jump)
//   streamstops=hang    the relay never confirms a live stream's stop: it stays Stopping…
//   supportdm           one unread message from the Yoke team (DROdio) in the Inbox: Yoke team messages
//                       (=blocked: you're on the team and blocked two people, one with no messages kept)
//   supporttickets      the Inbox has a new support ticket, a ticket the person wrote on again, and an answer to yours
//   streamwho=lost      the answer to a live stream's first change of who can watch never arrives
//   streamheld          each new live stream is paused by something else, so its dialog offers Set live
//   streamelsewhere     a live stream is on a server this Yoke doesn't use: Stop only forgets it
//   syncfail            GitHub sync on the Board stops with bd's reason (a missing token)
//   tasknews            the Inbox has news that task-7k2.7, a needs-you task you're Accountable for, is blocked
//   tokens              (with accounts) a folder login on a one-year token that ends in 9 days
//   testserver          a project shared from here is on Yoke's test server, with Move sharing to the live server
//   unreachable         remote hosts are unreachable
//   unsent              with joined: that room hasn't sent its tasks or agents yet; `__sendAgents()` and
//                       `__sendTasks()` send them
//   urgent[=N]          N more Urgent tasks (12), more than Yoke leaves alone; 4 of them quiet, so the
//                       Inbox lists those
//   update=ready|error  an update is ready (its prompt opens a second after load), or the
//                       check fails; default: none is offered, so no prompt covers a shot
//   updated             the page reloaded after an update (the mock sets it); `updated=slow` takes 2.5 s to find What's new
//   visual-work         the production media renderer fixture
//   voice[=denied|notyou|unchecked]  the mock's voice replay: mic denied, or a voice judged not
//                       the person's or not checked
//   waiting=NAME:N,...  N people waiting to join each project, beside anyone members admitted;
//                       with members, waiting=viewer makes the waiting person a Viewer, and
//                       waiting=again one let in before who is asking to join again
//   worker-cleanup-pending  Worker setup: a cleanup needs attention
//   worker-code-fail    Worker setup: the Claude code exchange fails once
//   worker-codex-waits  Worker setup: the Codex sign-in is never finished, so Yoke keeps checking
//   worker-history-unreadable  Worker setup: its cleanup history can't be read
//   worker-low-disk     Worker setup: the worker is low on disk
//   worker-app-failed   Worker setup: every tool installs but the Yoke app
//   worker-newer-kitchen  Worker setup: Yoke's own swarm engine there is newer than this Yoke's
//   worker-no-macs      Worker setup finds no other Macs
//   worker-new-mac      Worker setup: the Mac is new, so its key waits to be trusted and then its password (any)
//   worker-known-key    With worker-new-mac: the key it offers is already trusted here as 100.101.7.12
//   worker-revoked-key[=login]  With worker-new-mac: a key it offers is marked revoked here, so there is no Trust (or, with =login, no password)
//   worker-no-password=proxied|not_own_key|lists_apart|known_hosts_command|keys_unread|cant_check|folder  With worker-new-mac: once trusted, the Mac is one Yoke won't send a password to
//   worker-one-mac      Worker setup finds one other Mac
//   worker-slow         Worker setup: sign-in answers take 3 s
//   worker-tailnet-mac  Worker setup also finds a Mac over Tailscale
import momentCatalog from "../src/memory/momentCatalog.json";
import { availabilityMock } from "./mockAvailability";
import { projectLinksMock } from "./mockProjectLinks";
import { AUTONOMY_LEVELS } from "../src/autonomyLogic";
import { changedOneFile } from "../src/teamLogic";
import { rememberRemote } from "../src/remoteStatus";
import { emit } from "@tauri-apps/api/event";
import type { CanvasRoom, El, Part } from "../src/canvas/canvasSync";
import { mockIPC } from "@tauri-apps/api/mocks";
import voiceEvents from "./voice-events.json";
import gateEntries from "../test-fixtures/audit-gate.json";
import roomTaskChanges from "../test-fixtures/room-task-changes.json";
import roomTaskAdded from "../test-fixtures/room-task-added.json";
import { version } from "../package.json";
import { WHATS_NEW_NOTES } from "./whatsNewFixture";
import releasedNotes from "./whatsNewReleaseFixture.json";
import { slugAlias } from "../src/addAgent";
import { AGENT_SESSIONS_KEY, MOCK_TICKETS, mockAgentAliases, registerMockAgent, rowAutonomy, agentMock, conciergeAtPrompt, defaultInstructions, instructionUpdates, setDefaultInstructions } from "./mockAgents";
import { terminalMock } from "./mockTerminal";
import { SOON_BATCH } from "../src/renderSoon";
import { libraryMock } from "./mockLibrary";
import { IDS_SHOWN_MESSAGE, itemShareMock, madeBeforeMock } from "./mockItemShare";
import { streamMock } from "./mockStreams";
import { isMemoryPdfFile, isMemorySource, isMemoryText, type LibraryItem } from "../src/libraryLogic";
import { HOOLI_BEADS, SAVED_MEMORIES, hooliMoments, hooliThread } from "./memoryFixture";
import type { Moment, SavedMemory } from "../src/memoryLogic";
import { putStreamsElsewhere } from "./mockStreams";
import type { KitchenStatus, Project } from "../src/logic";
import { NEEDS_ANSWER_MARKER, type ChatEvent } from "../src/thread";
import type { HandoffLine } from "../src/handoffLogic";
import { REACTIONS } from "../src/reactionLogic";
import { decodeReply } from "../src/replyLogic";
import type { AgentRequestState } from "../src/agentRequestLogic";
import type { LinkPerson, ProductLink } from "../src/components/shippedLogic";
import { JOIN_ERRORS } from "./mockJoinErrors";
import { mockMergeQueue } from "./mockMergeQueue";
import { pictureFiles } from "../src/web/pictureFiles";

const KEY = "yoke-mock-projects";
/** The project's deployment note once one is saved in the Deploy tab. */
let mockDeployNote: string | null = null;
const params = new URLSearchParams(location.search);
const noScreen = () => params.has("noscreen") && !localStorage.getItem("yoke.mock.screenGranted");
const NO_SCREEN = { kind: "screen-denied", message: "Yoke doesn't have Screen Recording." };
if (params.has("streamelsewhere")) putStreamsElsewhere();
/** Settings → Macs' pairings, by host, once the page has read or changed one. */
let mockMachines: Map<string, Record<string, unknown>> | null = null;
/** Whether this Mac's node is paired (`?nodepaired=`, `?nodemacs=`), or null when it can't be read. Pair and Unpair change it. */
let mockNodePaired: boolean | null = params.get("nodepaired") === "unknown" ? null
  : ["yes", "stuck"].includes(params.get("nodepaired") ?? "") || ["paired", "revoked"].includes(params.get("nodemacs") ?? "");
/** Settings → Macs, paired with your account: the server revoked this Mac's key, and it still holds the pairing. */
let mockNodeRevoked = params.get("nodemacs") === "revoked";
/** The other Macs taken off the account with Remove. */
const mockMacsRemoved = new Set<string>();
// `?nobatch`: background reads redraw at the next frame, without the batch window (benchmarks).
if (params.has("nobatch")) SOON_BATCH.ms = 0;
// Declared before anything can draw: the project header reads its room at first paint.
const rooms = new Map<string, unknown>();
const workerKeyNames = new Map<string, Set<string>>();
function workerKeysOf(id: string): Set<string> {
  let names = workerKeyNames.get(id);
  if (!names) workerKeyNames.set(id, names = new Set(id.includes(".") ? [] : ["WEATHER_API_KEY"]));
  return names;
}
const previewAccess = new Map<string, string>();
const previewOnline = new Map<string, boolean>();
/** `project/epic` → the named product that epic deploys to. */
const epicTargets = new Map<string, { preview: string; name: string }>();
let epicPicksUnreadable = params.get("epicpicks") === "unreadable";
const namedPreviews = new Map<string, { id: string; name: string; folder: string }>();
const siteMode = params.get("site");
/** Tickets the mock's account made before, of each status, one of them on yoke.is signed out. */
const mockOldTickets = [
  { number: 31, subject: "How do I move a project to another Mac?", status: "awaiting_user", at: "2026-12-20T16:20:00Z", said: [["user", "How do I move a project to another Mac?"], ["admin", "Open Settings on the new Mac and pick Add project. Your files stay where they are."]] },
  { number: 24, subject: "An invoice in my company's name, for the credits our whole team bought in November and December", status: "resolved", at: "2026-12-11T09:05:00Z", said: [["user", "Could you send an invoice?"], ["admin", "Sent."]] },
  { number: 17, subject: "Can I use Yoke with Gemini?", status: "awaiting_support", at: "2026-12-02T12:00:00Z", said: [["user", "Can I use Yoke with Gemini?"]] },
].map(({ at, said, ...t }) => ({ ...t, url: `https://yoke.is/support/t/#${String(t.number).repeat(24)}`, messages: said.map(([role, body]) => ({ role, body, created_at: at })) }));
let mockTicket: { number: number; subject: string; url: string; status: string; messages: { role: string; body: string; created_at: string }[] } | null = null;
const demoPreview = (project: string) => `${project}.786b15ecd0f3da6e`;
const previewUrl = (id: string) => `https://ydp-${id.includes(".") ? id.toLowerCase().replace(".", "-") : "3f2a9c41d07be5a1c8e2"}.yoke-is.workers.dev`;
function namedProducts(project: string) {
  const demo = { id: demoPreview(project), name: "Metrics dashboard", folder: "dashboard" };
  const list = [...namedPreviews.values()].filter(product => product.id.startsWith(`${project}.`));
  return (siteMode === "several" ? [demo, ...list] : list).filter(product => previewOnline.get(product.id) !== false);
}
/** Each private product's links. `?links=two`: one used, one not; `?links=shared`: one for several people; `?links=fail`: they can't be read. */
const productLinks = new Map<string, ProductLink[]>();
function linksOf(product: string) {
  const ago = (days: number) => Date.now() - days * 86_400_000;
  const person = (n: number, name: string | null): LinkPerson => ({ id: String(n).repeat(32), at: ago(3 - n), name });
  const some: ProductLink[] = params.get("links") === "shared" ? [{ id: "c".repeat(32), used: ago(3), name: "Press list", expires: ago(-4), limit: 25, taken: 4, people: [person(0, "Ada Park"), person(1, "<b>Sam</b> ".repeat(12)), person(2, null)] }]
    : params.get("links") === "two" ? [{ id: "a".repeat(32), used: Date.now() - 2 * 86_400_000, name: "Ada Park" }, { id: "b".repeat(32), used: null, name: "Sam" }] : [];
  if (!productLinks.has(product)) productLinks.set(product, some);
  return productLinks.get(product)!;
}
/** Each project's secret links, as `room_invites` lists them. */
const mockLinks = new Map<string, { id: string; role: string; url: string; created: number; joined: number; expires: number | null }[]>();
const mockLive = (l: { expires: number | null }) => l.expires === null || l.expires > Date.now();
// `?members=N`: the first project's room is open with N admitted people and one still waiting
// (as a Viewer with `&waiting=viewer`, or let in before and asking again with `&waiting=again`).
// The app reads the room only while the relay is up, so add `&relay=up` to see them.
// `?photos`: every other person has a photo.
/** The core reads only with the token of the account the window asks as. */
function supportAsked(a: Record<string, unknown> | undefined) {
  if (!a?.expectedUser) throw { kind: "account", message: "A different account is signed in now. Close this and try again." };
}

/** Messages with the Yoke team (support_dm_*): DROdio is the first member, since Help's Send DM looks
 *  for that name (src/supportDmLogic.ts). Every other name here is made up. */
const mockSupport: {
  ids: number;
  /** Your handle while you're on the team. */
  member: string | null;
  members: { handle: string; name: string }[];
  conversations: { id: number; as: "user" | "member"; with: { handle?: string; name: string }; blocked?: boolean; messages: { id: number; from: "me" | "them"; body: string; created_at: string }[] }[];
} = { ids: 0, member: null, members: [{ handle: "cs_00000000000000d1", name: "DROdio" }], conversations: [] };
if (params.get("supportdm") === "blocked") {
  mockSupport.ids = 1;
  mockSupport.member = mockSupport.members[0].handle;
  // window.__leaveSupportTeam(): you're taken off the team, so yoke.is lists none of its conversations.
  (window as unknown as { __leaveSupportTeam: () => void }).__leaveSupportTeam = () => {
    mockSupport.member = null;
    mockSupport.conversations = mockSupport.conversations.filter((c) => c.as !== "member");
  };
  mockSupport.conversations.push(
    { id: 1, as: "member", with: { name: "Bob Reyes" }, blocked: true, messages: [{ id: 1, from: "them", body: "Buy my course on agents!", created_at: new Date(Date.now() - 3600e3).toISOString() }] },
    { id: 2, as: "member", with: { name: "Eve Larsen" }, blocked: true, messages: [] },
  );
} else if (params.has("supportdm")) {
  mockSupport.ids = 2;
  mockSupport.conversations.push({ id: 1, as: "user", with: mockSupport.members[0], messages: [
    { id: 1, from: "me", body: "Hey @DROdio, I wanted to share this with you: the Board feels great.", created_at: new Date(Date.now() - 3600e3).toISOString() },
    { id: 2, from: "them", body: "Thanks! Glad it helps. What would you change first?", created_at: new Date(Date.now() - 600e3).toISOString() },
  ] });
}
// Two more members, whom the @ menu offers too.
mockSupport.members.push({ handle: "cs_0011223344556677", name: "Ada Park" }, { handle: "cs_8899aabbccddeeff", name: "Sam Ortiz" });
const photoOf = (i: number) => (params.has("photos") && i % 2 === 0 ? { photo: `https://img.clerk.com/mock-${i}` } : {});
if (params.has("members")) {
  const names = ["Sam Ortiz", params.has("namesakes") ? "Sam Ortiz" : "Priya Nair", "Bo Chen", "Ada Lovelace", "Kenji Sato", "Lena Fischer", "Omar Haddad"];
  const n = Math.min(Number(params.get("members")) || 3, names.length);
  rooms.set("01SEEDLOCAL", { online: true, held: [], channel_readers: names.slice(0, n).map((_, i) => `m${i}`).filter((id) => !params.has("oldyoke") || id !== "m1"), members: [...names.slice(0, n).map((name, i) => ({ id: `m${i}`, name, admitted: true, ...photoOf(i) })), { id: "mw", name: "Wren Ito", admitted: false, ...photoOf(8), ...(params.get("waiting") === "viewer" ? { role: "viewer" } : {}), ...(params.get("waiting") === "again" ? { asked_again: true } : {}) }, ...(params.has("nameless") ? [{ id: "mn", name: "Someone with no name", admitted: true }] : [])], ...(params.has("nameless") && { came: { mn: { by: "address", at: Date.now() - 3 * 86_400_000 } } }), ...(params.has("domains") ? { left_domain: [{ id: "user_kim", name: "Kim", domain: "ibm.com" }] } : {}) });
}
// `?people=1`: the People page as a host sees it: they own the agents, and two guests are in the first project's room.
const peopleDemo = params.has("people");
/** Notes to oneself (self_dm_*). */
const mockSelf: { notes: { id: string; text: string; when: number }[]; deleted: { id: string; text: string; when: number }[] | null } = { notes: [], deleted: null };
/** Direct messages: project → the other member → the messages, oldest first; and what was read. */
type MockDm = { id: string; from: string; to: string; text: string; at: number; delivered: boolean; when: number; picture?: string; picture_unconfirmed?: boolean };
const mockDms = new Map<string, Map<string, MockDm[]>>();
const mockDmRead = new Map<string, number>();
/** Conversations deleted from this Mac, kept for Undo: "project|with" → its messages. */
const mockDmDeleted = new Map<string, MockDm[]>();
if (params.has("dms") && params.get("mode") === "guest") {
  // An invited person's window: the host wrote to Sam.
  const t = Date.now() - 20 * 60_000;
  mockDms.set("01SEEDLOCAL", new Map([["host-me", [{ id: "dm-h1", from: "host-me", to: "user_sam", text: "Thanks for joining. Ping me here if anything's unclear.", at: t, delivered: true, when: t }]]]));
} else if (params.has("dms")) {
  const t = Date.now() - 20 * 60_000;
  mockDms.set("01SEEDLOCAL", new Map([["m0", [
    { id: "dm-1", from: "m0", to: "host-me", text: "Quick one before standup: can you look at the onboarding copy?", at: t, delivered: true, when: t },
    { id: "dm-2", from: "m0", to: "host-me", text: "No rush, just not in the main thread.", at: t + 60_000, delivered: true, when: t + 60_000 },
  ]]]));
}
if (params.has("livemove")) rooms.set("01SEEDLOCAL", { ...(rooms.get("01SEEDLOCAL") as object ?? { online: true, held: [], members: [] }), movable: true });
if (peopleDemo) rooms.set("01SEEDLOCAL", { online: true, held: [], members: [{ id: "m0", name: "Priya Nair", admitted: true, role: "owner", ...photoOf(0) }, { id: "m1", name: "Sam Ortiz", admitted: true, role: "viewer" }] });
// Wren has written already: the host's app holds a message from someone not admitted yet.
if (params.has("members"))
  (rooms.get("01SEEDLOCAL") as { held: unknown[] }).held.push({ member: "mw", id: "held-wren-1", text: "Hi! Could the Concierge add me to the launch checklist?", held_at: Date.now() - 2 * 3_600_000 });
// `&held`: an admitted member's message to a named agent waits for the host's Approve too.
if (params.has("members") && params.has("held"))
  (rooms.get("01SEEDLOCAL") as { held: unknown[] }).held.unshift({ member: "m0", id: "held-sam-1", text: "@AD can you draft the release notes for v0.2 from the merged PRs?", cook: "AD", held_at: Date.now() - 12 * 60_000 });
// `&startedhire`: an admitted Owner's new agent started unasked, and is listed until dismissed.
if (params.has("members") && params.has("startedhire"))
  (rooms.get("01SEEDLOCAL") as { added?: unknown[] }).added = [{ member: "m0", id: "started-hire-1", name: "wren", at: Date.now() - 4 * 60_000, unasked: true }];
// `&heldhire`: an admitted Owner's new agent waits for the host's Approve.
if (params.has("members") && params.has("heldhire"))
  (rooms.get("01SEEDLOCAL") as { held: unknown[] }).held.unshift({ member: "m0", id: "held-hire-1", text: "Add a Codex agent called Finch", hire: { name: "Finch", backend: "codex" } });
// `&heldhire=busy`: what the host's app says of Finch after an Approve, as HostRoom::hired settles it.
type MockHire = { member: string; id: string; hire?: { name: string; start?: { state: string; error?: string }; no_room?: boolean; unchecked?: boolean }; approved?: unknown };
const hireQueues = params.get("heldhire") === "busy";
if (hireQueues) (window as unknown as { __hire: (to: string) => void }).__hire = (to) => {
  const room = rooms.get("01SEEDLOCAL") as { held: MockHire[]; added?: unknown[] };
  const x = room.held.find((m) => m.hire);
  if (!x?.hire) throw new Error("no new agent is held");
  delete x.approved;
  delete x.hire.no_room;
  delete x.hire.start;
  if (to === "added") {
    room.held = room.held.filter((m) => m !== x);
    room.added = [{ member: x.member, id: x.id, name: x.hire.name, at: Date.now() }];
  } else if (to === "room" || to === "unchecked") {
    x.hire.no_room = true;
    x.hire.unchecked = to === "unchecked";
    x.approved = { state: "approved_by", name: "Me" };
  } else x.hire.start = to === "starting" ? { state: "starting" } : { state: "failed", error: to };
  void emit("room-changed", "01SEEDLOCAL");
};
/** Approve on a new agent while another starts: kept as approved. False for anything else. */
function queuesHire(a: Record<string, string>): boolean {
  const room = rooms.get(a.id) as { held: MockHire[] } | undefined;
  const x = hireQueues && a.act === "approve" ? room?.held.find((m) => m.hire && m.member === a.member && m.id === a.msg) : undefined;
  if (!x?.hire) return false;
  delete x.hire.start;
  x.approved = { state: "approved_by", name: "Me" };
  return true;
}
// `&heldoffer`: an admitted Owner's own agent, on their Mac, waits for the host's Approve to return, after they removed it.
if (params.has("members") && params.has("heldoffer"))
  (rooms.get("01SEEDLOCAL") as { held: unknown[] }).held.unshift({ member: "m0", id: "held-offer-1", text: "Let scout, a Gemini agent on their Mac, join again", offer: { name: "scout", runtime: "gemini" }, held_at: Date.now() - 5 * 60_000 });
// The Owners' agents the host's window lists: `&owneragent` approved, and a waiting `&heldoffer`.
if (params.has("members") && (params.has("owneragent") || params.has("heldoffer"))) {
  const r = rooms.get("01SEEDLOCAL") as { members: { id: string; name: string }[]; owner_agents?: unknown[] };
  const owner = r.members.find((m) => m.id === "m0")?.name ?? "";
  r.owner_agents = [
    ...(params.has("owneragent") ? [{ member: "m0", owner, name: "finch", runtime: "codex" }] : []),
    ...(params.has("heldoffer") ? [{ member: "m0", owner, name: "scout", runtime: "gemini", waiting: true }] : []),
  ];
}
if (params.has("members") && params.has("manyowners"))
  (rooms.get("01SEEDLOCAL") as { owner_agents?: unknown[] }).owner_agents = [["user_2bq7Kd", "Sam Ortiz", "finch"], ["user_2bq9Xw", "Sam Ortiz", "wren"], ["user_2bq4Lm", "Maximiliana Featherstonehaugh-Villanueva", "heron"], ["user_2bq5Rt", "", "lark"]]
    .map(([member, owner, name]) => ({ member, owner, name, runtime: "codex" }));
if (params.has("members") && params.has("requests"))
  (rooms.get("01SEEDLOCAL") as { requests?: unknown[] }).requests = [
    { member: "user_lena", name: "Lena Fischer", email: "lena@example.com", photo: params.has("photos") ? "https://img.clerk.com/mock-4" : null, status: "open", item: { kind: "task", id: "yoke-7k2.4" } },
    { member: "user_omar", name: "Omar Haddad", email: "omar@example.com", photo: null, status: "invited", item: { kind: "epic", id: "yoke-7k2" } },
  ];
// `__guestCame("mz", "Zoe Lind", project?)`: someone opened an invite and waits to be let in.
(window as unknown as { __guestCame: (member: string, name: string, project?: string) => void }).__guestCame = (member, name, project = "01SEEDLOCAL") => {
  const room = (rooms.get(project) ?? { online: true, held: [], members: [] }) as { members: object[] };
  room.members = [...room.members, { id: member, name, admitted: false, role: "collaborator" }];
  rooms.set(project, room);
  void emit("room-changed", project);
};
// `__adminBrings("finch")`: an Admin let in to the selected project adds an agent from their own Mac.
(window as unknown as { __adminBrings: (project: string, name: string) => void }).__adminBrings = (project, name) => {
  const p = load().find((x) => x.name === project)!;
  const room = rooms.get(p.id) as { members: unknown[]; owner_agents?: unknown[] };
  room.members = [...room.members, { id: "m-ana", name: "Ana Ruiz", role: "owner", admitted: true }];
  room.owner_agents = [{ member: "m-ana", owner: "Ana Ruiz", name, runtime: "claude" }];
  void emit("room-changed", p.id);
};
// `__guestLeft("mw")`: someone waiting to join leaves, as the relay tells the host's Yoke.
(window as unknown as { __guestLeft: (member: string) => void }).__guestLeft = (member) => {
  for (const [id, r] of rooms) {
    const room = r as { members: { id: string; admitted: boolean }[]; held: { member: string }[] };
    if (!room.members.some((m) => m.id === member && !m.admitted)) continue;
    room.members = room.members.filter((m) => m.id !== member);
    room.held = room.held.filter((m) => m.member !== member);
    void emit("room-changed", id);
  }
};
/** `?devices`: the code each waiting device shows, which only its own person can read. */
const deviceCodes = new Map([["d1", "123456"], ["d2", "654321"]]);
type MockDevice = { id: string; member: string; device: string; at: number; matched: boolean };
if (params.has("devices") && rooms.get("01SEEDLOCAL"))
  (rooms.get("01SEEDLOCAL") as { device_asks?: MockDevice[] }).device_asks = [
    { id: "d1", member: "m0", device: "Studio Mac", at: Date.now() - 60_000, matched: false },
    { id: "d2", member: "m1", device: "MacBook Air", at: Date.now(), matched: false },
  ];
// `window.__heldIn(name)`: with members, a message Sam sent in the channel called that comes to wait for the host's Approve.
(window as unknown as { __heldIn: (name: string) => void }).__heldIn = (name) => {
  const channel = mockChannels("01SEEDLOCAL").channels.find((c) => c.name === name)!.id;
  (rooms.get("01SEEDLOCAL") as { held: unknown[] }).held.push({ member: "m0", id: `held-in-${name}`, text: "Could we name it after the lake?", channel, held_at: Date.now() });
  void emit("room-changed", "01SEEDLOCAL");
};
// `__askToAdd("finch")`: with members, an admitted Owner asks to add an agent while the window is open.
(window as unknown as { __askToAdd: (name: string) => void }).__askToAdd = (name) => {
  (rooms.get("01SEEDLOCAL") as { held: unknown[] }).held.push({ member: "m0", id: `held-${name}`, text: `Add a Claude agent called ${name}`, hire: { name, backend: "claude" }, held_at: Date.now() });
  void emit("room-changed", "01SEEDLOCAL");
};
const unreachable = params.has("unreachable");
/** `?restart=`: the local project's kitchen, or with `mac-` the other Mac's, as Yoke starts it again
 *  after it went down on its own. */
let mockRestart = params.get("restart");
let mockStart = params.get("start");
// `?slow=1`: kitchen_status takes 1.5s, to exercise late refreshes, and add_project 4s.
const slow = params.has("slow");
const remoteLastSeen = Date.now() - 30 * 60_000;
// Chat: a progress note after 2 s and the answer after 5 s; `?silent=1` never answers.
const silent = params.has("silent");
let shots = 0;
/** `?repair=`: what Fix with Claude asks the person for. */
const askedRepair = params.get("repair");
let mockRepair: object | null = !askedRepair ? null
  : { id: "r1", project: "01SEEDLOCAL", ...(["start", "permissions"].includes(askedRepair) ? { kind: askedRepair } : { kind: "button", button: askedRepair }) };
// The starter-CI pull request the mock "opened", so Open pull request shows it.
let mockCiOpen = false;
/** What `report` in src-tauri/src/repair_context.rs builds after a start refused with `code`. */
const repairFacts = (code: string) => `# Agent repair facts\n\n## Versions\n- Yoke: ${version}\n- Kitchen: 39\n- Claude: 2.1.358\n- Codex: unknown\n- macOS: 15.1\n\n## Formats\n- State: 16\n- Reads minimum: unknown\n- Reads maximum: 16\n- Writes: unknown\n\n## Readiness\n- Lifecycle: unknown\n- Lead alive: unknown\n- Lead ready: unknown\n- Saved session matches: unknown\n- Blocked: unknown\n- Paused: unknown\n\n## Steps\n- start: ${code}; duration_ms: 812\n\n## Resources\n- Free disk bytes: 41943040000\n- Agents: unknown\n- Waiting tickets: unknown\n- Uncertain tickets: unknown\n`;
/** The recent log as `log_copy::text` cleans it. */
const cleanLog = () => [
  `Yoke ${version}`, "macos 15.1 aarch64", "",
  "Yoke's recent log (5 lines). It keeps only what Yoke knows to be safe: the fixed words of its own log lines, times, counts, durations, its own ids and the kinds of errors. Everything else reads [hidden]: chat, names, projects, file contents, paths, links, keys and tokens, email addresses, phone numbers, street and IP addresses, the rest of an error, and any line Yoke doesn't recognize.",
  "",
  "2026-12-21 10:02:11 -0800 yoke: kitchen [hidden] on [hidden] is not open; starting it again",
  "2026-12-21 10:02:14 -0800 stop: couldn't reach [hidden] to reopen kitchen [hidden], trying again in 30s: [hidden] (connection refused)",
  "2026-12-21 10:03:40 -0800 yoke: joined room: no word from the relay; reconnecting",
  "2026-12-21 10:04:12 -0800 yoke ui: slow redraw: 412 ms, 2210 events in the thread on screen",
  "2026-12-21 10:05:02 -0800 [hidden]",
].join("\n");
// Log links made from Copy logs in this page, newest first (log_link.rs keeps them in log-links.json).
// ?logUploadLost seeds the upload whose response never reached the Mac, with only Delete available.
let mockLogLinks: { url: string; expires_at: string; pending?: boolean }[] = params.has("logUploadLost")
  ? [{ url: `https://yoke.is/api/log-uploads?pending=${"a".repeat(64)}`, expires_at: "", pending: true }]
  : [];
let mockKwInstalled = false;
const mockReviews = new Map<number, number>();
const mockOpenPulls = [
  { number: 133, title: "Rank results by freshness", head: "5be1c7d20a", author: "wren", hours: 2 },
  { number: 131, title: "Log slow queries", head: "c92d8104e1", author: "ada", hours: 25 },
  { number: 129, title: "Cache the index", head: "f03b2c19d4", author: "wren", hours: 72 },
  { number: 127, title: "Retry failed crawls", head: "77d01e2a9c", author: "sam", hours: 120 },
].map(({ hours, ...pull }) => ({ ...pull, created_at: new Date(Date.now() - hours * 3_600_000).toISOString() }));
/** The last drawing the Canvas saved, as base64 PNG. */
let drawn: string | null = null;
// `?grok=1`: a configured @grok alias. Bot replies are canned, like a stub plow.
const BOTS_KEY = "yoke-mock-bots";
const GUIDELINES_KEY = "yoke-mock-guidelines";
const AUTONOMY_TEXT_KEY = "yoke-mock-autonomy-instructions";
/** Each level's agent instructions the way the Rust core words them (risk.rs default_instructions),
 *  from that level's own thresholds, plus any wording saved in the mock. */
function autonomyInstructions() {
  const own = JSON.parse(localStorage.getItem(AUTONOMY_TEXT_KEY) ?? "{}") as Record<string, string>;
  const names = { low: "Low", medium: "Medium", high: "High", "very-high": "Very high" } as const;
  const order = ["low", "medium", "high", "very-high"] as const;
  return AUTONOMY_LEVELS.map((p) => {
    const at = order[Math.min(order.indexOf(p.merge), order.indexOf(p.act))];
    const deploys = p.deploy ? "" : " a deployment (automatic deploys are off),";
    const first = p.code === "yolo" ? " ship the smallest version that works and is safe now and improve it after, give an open question a sensible default instead of waiting for an answer, and" : "";
    const fallback = at === "low"
      ? `- Autonomy is ${p.name}. Ask the owner before you change anything: read, research and propose freely, recommend one option, then wait for a go-ahead before acting or merging.\n`
      : `- Autonomy is ${p.name}. Act on everything below ${names[at]} risk without asking the owner: pick the option you'd recommend, do it, and say what you chose in your reply. Ask only for work at ${names[at]} risk or higher,${deploys} spending money, acting as the owner with people outside the project, or a step only a person can do (a sign-in, a password, a device in their hands). Below that,${first} never end with "Approve?" or "Shall I…?".\n`;
    return { level: p.code, text: own[p.code] ?? fallback, default: fallback, custom: p.code in own };
  });
}
const REPLACEMENTS_KEY = "yoke-mock-replacements";
const replacements = () => JSON.parse(localStorage.getItem(REPLACEMENTS_KEY) ?? "[]");
if (params.has("grok") && !localStorage.getItem(BOTS_KEY)) {
  localStorage.setItem(BOTS_KEY, JSON.stringify({ aliases: { grok: "cht_mockgrok" }, plow_home: null }));
}
const bots = () => JSON.parse(localStorage.getItem(BOTS_KEY) ?? "null") ?? { aliases: {}, plow_home: null };
const saveBots = (b: unknown) => localStorage.setItem(BOTS_KEY, JSON.stringify(b));
let botPolls = 0;
// Add agents → chat list: `?chats=empty`, `?chats=noplow`, `?chats=signedout` or `?chats=error`;
// otherwise a few made-up chats.
const chatsMode = params.get("chats") ?? "ready";
const mockChats = [
  { uid: "cht_mockgrok", name: "Grok", members: ["You", "Grok"], kind: "agent", people: [] },
  { uid: "cht_mockcodex", name: "Codex", members: ["You", "Codex"], kind: "agent", people: [] },
  { uid: "cht_mockteam", name: "Launch crew", members: ["You", "Ada", "Linus", "Grace"], kind: "people", people: ["Ada", "Linus", "Grace"] },
  { uid: "cht_mockpair", name: "Patrick, Sam", members: ["You", "Patrick", "Sam"], kind: "people", people: ["Patrick", "Sam"] },
  { uid: "cht_mockself", name: "Just you", members: ["You"], kind: "own_line", people: [] },
];
// Add agents → Claude and Codex tiles: `?hire=signedout`, `?hire=missing` or `?hire=error`; otherwise
// the cook is hired and joins the mock's status.
const hireMode = params.get("hire") ?? "hired";
const hiredCooks: { name: string; backend: string; swarm: string; model?: string; effort?: string }[] = params.has("agentnames")
  ? [{ name: "Atlas", backend: "claude" }, { name: "Cedar", backend: "codex" }, { name: "Finch", backend: "claude" }]
      .map((cook) => ({ ...cook, swarm: JSON.stringify(["local", "yoke"]) })) : [];
// Add agents → model choice per project and runtime, as agent-models.json keeps it.
/** This Mac's node agents, as node_agents lists them: each one Add starts. */
const mockNodeAgents: { id: string; name: string; project: string; life: string; runtime: string; tag?: string; at: number }[] =
  params.get("nodeagents") === "unconfirmed"
    ? [
        { id: "mock-Atlas", name: "Atlas", project: "01SEEDLOCAL", life: "unconfirmed", runtime: "claude", tag: "mock-Atlas.t1", at: Date.now() },
        // Saved before each spawn had a tag of its own.
        { id: "mock-Birch", name: "Birch", project: "01SEEDLOCAL", life: "unconfirmed", runtime: "claude", at: Date.now() - 1 },
      ]
    : params.get("nodeagents") === "running"
      ? [{ id: "mock-Atlas", name: "Atlas", project: "01SEEDLOCAL", life: "running", runtime: "claude", at: Date.now() }, { id: "mock-Birch", name: "Birch", project: "01SEEDLOCAL", life: "running", runtime: "codex", at: Date.now() - 1 }]
      : [];
const mockModels = new Map<string, { model?: string; effort?: string }>();
const mockConcierges = new Map<string, string>();
/** The first project's bd copy of its project server (`bdcopy`), or none: it hasn't moved. */
const mockCopy = params.has("bdcopy")
  ? { seq: 12, matched: Date.now(), put_back: ["yoke-7k2.4"], only_in_bd: ["yoke-7k2", "crawl-rate-cap"], comments_only_in_bd: [], status_bd_lacks: [], not_taken: [] }
  : null;
for (const cook of hiredCooks) registerMockAgent("01SEEDLOCAL", cook.name, cook.backend);
// Add agents → account sign-in: `?signin=fail` ends in an error, `?signin=noemail` asks for a
// name; the link stays up until a code is sent or a few polls pass. `?accounts` seeds saved ones.
const signinMode = params.get("signin") ?? "ok";
let workerSupervisorSigned = false;
let workerCodeFailed = false;
/** `?worker-new-mac`: what the pretend Mac still needs before setup can check it. */
let workerContact: "trust" | "login" | "ready" = "trust";
let workerContactUndo: ("trust" | "authorize")[] = [];
let signin: { provider: string; polls: number; coded: boolean; account?: string } | null = null;
// Settings → Accounts: the person's other Macs, one whose Kitchen can't take a second login.
const otherMacs: { host: string; logins: number; added: { id: string; at: number }[]; problem?: string }[] = params.get("othermacs") === "picture"
  ? [{ host: "Sunroom iMac", logins: 1, added: [] }, { host: "Garden Mac mini", logins: 1, added: [] }]
  : params.has("othermacs")
  ? [{ host: "studio-mini", logins: 1, added: [] }, { host: "den-imac", logins: 1, added: [], problem: "The Kitchen on den-imac is too old to start agents on a second login. Update it there first." }]
  : [];
let otherSignin: { host: string; polls: number; coded: boolean } | null = null;
const nowSec = () => Math.floor(Date.now() / 1000);
const mockAccount = (id: string, provider: string, label: string, over: Record<string, unknown> = {}) => {
  const keychain = (over.keychain as boolean | undefined) ?? (!id.endsWith("-default") && provider === "claude");
  return {
    id, provider, label, dir: id.endsWith("-default") ? "" : `/Users/me/Library/Application Support/is.yoke.app/accounts/${id}`,
    expected_email: null, keychain, token_ends: keychain ? nowSec() + 300 * 86400 : null, logged_in: true, email: null, warning: null, meter: null, tap: false, pending: false, ...over,
  };
};
const meterOf = (...used: number[]) => ({ windows: used.map((u, i) => ({ name: i ? "7-day" : "5-hour", used_percent: u, resets_at: nowSec() + (i ? 400000 : 7200) })), plan: null, as_of: nowSec(), source: "kitchen" });
// The plan-limit banner: `?accounts&limit=96` sets the first account's 5-hour use; `&solo` leaves
// it the only Claude account, so the banner says Yoke will stop soon.
const limitPct = Number(params.get("limit") ?? 62);
// `?spend=92` gives this Mac's Claude login a monthly spend cap at 92% used; the work account's reads unknown.
const spendOf = params.has("spend") ? { used_percent: Number(params.get("spend")) || 0, as_of: Math.floor(Date.now() / 1000) } : null;
const savedAccounts: Record<string, unknown>[] = params.has("accounts")
  ? [
      mockAccount("claude-default", "claude", "This Mac's Claude login", { email: "me@example.com", meter: meterOf(limitPct, 81), spend: spendOf, same_login_as: params.has("maclogin") ? "Personal" : null }),
      ...(params.has("solo") ? [] : [mockAccount("01jwork", "claude", "work@example.com", { email: "work@example.com", meter: meterOf(12, 34), spend: params.has("spend") ? { used_percent: null, as_of: Math.floor(Date.now() / 1000) } : null })]),
      // `&codexused=12`: Codex's own log says its weekly limit is 12% used; without it, no reading.
      mockAccount("codex-default", "codex", "This Mac's Codex login", params.has("codexused") ? { meter: { windows: [{ name: "7-day", used_percent: Number(params.get("codexused")) || 0, resets_at: nowSec() + 400000 }], plan: null, as_of: nowSec(), source: "codex log" } } : {}),
      // `&codex=old|new`: a saved Codex account, on a swarm that can't run agents on it yet or can; and one that needs a fresh sign-in.
      ...(params.has("codex") ? [mockAccount("01jcodex", "codex", "Codex work", { meter: meterOf(8, 20) }), mockAccount("01jdeep", "codex", "Codex old")] : []),
      // `&dup`: a second sign-in to the work account's login, flagged as a likely duplicate.
      ...(params.has("dup") ? [mockAccount("01jdup", "claude", "Personal Max", { email: "work@example.com", duplicate_of: "work@example.com" })] : []),
      // `&maclogin`: this Mac's own Claude login is signed in to a saved account, listed once as that account.
      ...(params.has("maclogin") ? [mockAccount("01jpersonal", "claude", "Personal", { email: "me@example.com", mac_login: true, meter: meterOf(limitPct, 81) })] : []),
      // `&folder`: a Claude login in its own folder, which trusts your projects.
      ...(params.has("folder") ? [mockAccount("01jteam", "claude", "Team", { email: "team@example.com", keychain: false, trust_projects: true })] : []),
      // `&signedout`: a folder login whose sign-in expired, with a status-line reading from 2d 21h ago,
      // and one whose sign-in Yoke couldn't check.
      // `&tokens`: a folder account that took a one-year token ending in 9 days.
      ...(params.has("tokens")
        ? [mockAccount("01jnight", "claude", "Night shift", { email: "night@example.com", keeps_folder: true, trust_projects: true, token_ends: nowSec() + 9 * 86400 - 600, meter: meterOf(8, 22) })]
        : []),
      ...(params.has("signedout")
        ? [
            mockAccount("01jstudio", "claude", "Marlow Studio", { email: "studio@example.com", keychain: false, trust_projects: true, logged_in: false, sign_in: "out", meter: { ...meterOf(3, 3), as_of: nowSec() - (2 * 86400 + 21 * 3600), source: "status line" } }),
            mockAccount("01jlab", "claude", "Lab", { email: "lab@example.com", keychain: false, trust_projects: true, logged_in: false, sign_in: "unchecked", meter: meterOf(20, 40) }),
          ]
        : []),
    ]
  : params.has("nologin")
    ? [mockAccount("claude-default", "claude", "This Mac's Claude login", { logged_in: false }), mockAccount("codex-default", "codex", "This Mac's Codex login", { logged_in: false })]
    : [];
// Updates: `?update=none` (default), `?update=ready` or `?update=error`; `?noauto=1` starts
// with the launch check off. Checks take a second; "Restart to update" reloads at v0.2.0.
const AUTO_KEY = "yoke-mock-auto-update";
const BACKLOG_SWEEP_KEY = "yoke-mock-backlog-sweep";
const LEAD_AUDIT_KEY = "yoke-mock-lead-audit";
const COMMIT_SESSIONS_KEY = "yoke-mock-commit-sessions";
const VOICES_KEY = "yoke-mock-voices";
type MockVoices = { voices: Record<string, { default?: string | null; agents: Record<string, string> }>; speed: { default?: number | null; agents: Record<string, number> } };
function mockVoices(): MockVoices {
  return JSON.parse(localStorage.getItem(VOICES_KEY) ?? "null") ?? { voices: { system: { default: "com.apple.voice.compact.en-US.Samantha", agents: {} } }, speed: { agents: {} } };
}
if (params.has("noauto") && !localStorage.getItem(AUTO_KEY)) localStorage.setItem(AUTO_KEY, "off");
const autoUpdate = () => localStorage.getItem(AUTO_KEY) !== "off";
const SWITCH_AT_KEY = "yoke-mock-switch-at";
/** Settings → Usage limits: whether the watcher moves agents paused on a limit (off unless set). */
const MOVE_PAUSED_KEY = "yoke-mock-move-paused";
const BUILDER_INDEX_KEY = "yoke-mock-builder-index";
/** Settings → Integrations: the Builder Index username, and whether a (made-up) key is saved. */
const BUILDER_INDEX_USER_KEY = "yoke-mock-builder-index-user";
const BUILDER_INDEX_HAS_KEY = "yoke-mock-builder-index-has-key";
// Anonymous usage: this copy shares none, so no note shows, unless `?usage=` says so.
const usageMock = { available: params.has("usage"), on: params.has("usage"), ask: ["ask", "stuck"].includes(params.get("usage") ?? ""), sent: params.get("usage") === "on" };
const usageCalls: Record<string, unknown>[] = ((globalThis as { __usageCalls?: Record<string, unknown>[] }).__usageCalls = []);
const BUILDER_INDEX_CONSENT_KEY = "yoke-mock-builder-index-consent";
const builderIndexView = () => {
  const on = localStorage.getItem(BUILDER_INDEX_KEY) === "true";
  const username = localStorage.getItem(BUILDER_INDEX_USER_KEY);
  const hasKey = localStorage.getItem(BUILDER_INDEX_HAS_KEY) === "true";
  const consented = localStorage.getItem(BUILDER_INDEX_CONSENT_KEY) === "true";
  const waiting = !on ? null
    : !consented ? "Turn the switch off and on again to start reporting."
    : !username ? "Add your Builder Index username to start reporting."
    : !hasKey ? "Add your Builder Index API key to start reporting."
    : null;
  return { builder_index: on, builder_index_username: username, builder_index_has_key: hasKey, builder_index_waiting: waiting };
};
const builderIndexConsent = () => {
  if (localStorage.getItem(BUILDER_INDEX_KEY) === "true" && localStorage.getItem(BUILDER_INDEX_USER_KEY) && localStorage.getItem(BUILDER_INDEX_HAS_KEY) === "true")
    localStorage.setItem(BUILDER_INDEX_CONSENT_KEY, "true");
};
/** Agents kept paused on a limit from their ⋯ menu, as `[project, cook]` pairs. */
const KEPT_PAUSED_KEY = "yoke-mock-kept-paused";
const keptPaused = (): { project: string; cook: string }[] => {
  try {
    return (JSON.parse(localStorage.getItem(KEPT_PAUSED_KEY) ?? "[]") as [string, string][]).map(([project, cook]) => ({ project, cook }));
  } catch {
    return [];
  }
};
const switchAt = () => Number(localStorage.getItem(SWITCH_AT_KEY) ?? 90);
const updated = params.has("updated");
// Settings > 1Password: `?op=missing|off|one|two|slow|odd` (default two accounts, like a person with
// work and personal); the vault chosen is kept in localStorage.
const opMode = params.get("op") ?? "two";
const OP_KEY = "yoke-mock-op";
const opAccounts = [
  { user_uuid: "MOCKPERSONAL0000000000000A", email: "you@example.com", url: "my.1password.com" },
  { user_uuid: "MOCKWORK000000000000000000", email: "you@work.example", url: "work.1password.com" },
].slice(0, opMode === "one" ? 1 : 2);
const opVaults = [
  { id: "mockprivate000000000000000", name: "Private" },
  { id: "mockbackups000000000000000", name: "Yoke backups" },
  { id: "mockshared0000000000000000", name: "Shared with the team" },
];
const opChoice = () => JSON.parse(localStorage.getItem(OP_KEY) ?? "null");
// Each local project has the same four .env files; backing one up is kept in localStorage.
const ENV_KEY = "yoke-mock-env";
const envBacked = (): Record<string, boolean> => JSON.parse(localStorage.getItem(ENV_KEY) ?? "{}");
const setEnvBacked = (key: string, on: boolean) => localStorage.setItem(ENV_KEY, JSON.stringify({ ...envBacked(), [key]: on }));
const envRows = (id: string) => [
  { path: ".env", state: envBacked()[`${id}/.env`] ? "backed_up" : "never_backed_up", ignored: true, updated_at: null },
  { path: ".env.local", state: envBacked()[`${id}/.env.local`] ? "backed_up" : "changed", ignored: true, updated_at: "2026-12-12T18:00:00Z" },
  envBacked()[`${id}/api/.env`]
    ? { path: "api/.env", state: "backed_up", ignored: true, updated_at: "2026-12-10T09:00:00Z" }
    : { path: "api/.env", state: "only_in_vault", ignored: null, updated_at: "2026-12-10T09:00:00Z" },
  { path: "web/.env", state: "tracked_by_git", ignored: false, updated_at: null },
];
const updateChecks: string[] = [];
(window as unknown as { mockUpdateChecks: string[] }).mockUpdateChecks = updateChecks;

// Memory: the local project is opted in with a key and gets Hooli's moments (add `?hooli=1` for
// their beads on the board, so the graph links them). `?memory=error` fails the read.
const SPARKLE_KEY = "yoke-mock-sparkle";
// ?agents-pending: the seed project was ticked before agents' conversations went to Sparkle.
const sparkle = (): { projects: string[]; agent_projects: string[]; transcript_projects: string[]; has_key: boolean } => {
  const v = JSON.parse(localStorage.getItem(SPARKLE_KEY) ?? "null") ?? { projects: ["01SEEDLOCAL"], agent_projects: params.has("agents-pending") ? [] : ["01SEEDLOCAL"], transcript_projects: params.has("agents-pending") || params.has("sessions-pending") ? [] : ["01SEEDLOCAL"], has_key: true };
  return { ...v, agent_projects: v.agent_projects ?? [], transcript_projects: v.transcript_projects ?? [] };
};
const saveSparkle = (v: unknown) => localStorage.setItem(SPARKLE_KEY, JSON.stringify(v));
type MockFeedback = { action: number; moment: string; dismissed: boolean; actor: string; at: number };
const feedbackLog = (project: string): MockFeedback[] => JSON.parse(localStorage.getItem(`yoke-mock-feedback-${project}`) ?? "[]");
const dismissedFinds = (project: string) => [...new Map(feedbackLog(project).map((action) => [action.moment, action])).values()].filter((action) => action.dismissed);
const libraryFinds = new Map<string, Moment[]>();
const foundMoments = (project: string) => [...hooliMoments(), ...(libraryFinds.get(project) ?? [])];

const hooli = params.has("hooli");
let attachFailed = false;
let mockTitle = "Yoke";
let mockBadge = 0;
const MEMORIES_KEY = "yoke-mock-memories";
const memories = (): SavedMemory[] => JSON.parse(localStorage.getItem(MEMORIES_KEY) ?? "null") ?? SAVED_MEMORIES;

const HOOLI_ASK = "01M9MAJBPEPKKS6V7RJBGMYF48";
/** Hooli's tasks; with `?filed`, srch-43 cites the ask that scene adds to the chat. */
const hooliBeads = () => [
  ...HOOLI_BEADS.map((b) => (params.has("filed") && b.id === "srch-43" ? { ...b, description: `Asked in Yoke msg ${HOOLI_ASK}.` } : b)),
  ...NEEDS_BEADS,
];
// Beads: `dev/beads.local.json` (a real `bd list --json --all` dump, not in git)
// when present, re-read on every poll; else a small built-in set.
// The built-in set is a handful of tasks (one in Backlog), too few for a count to differ; a dump holds
// private titles a public PR can't show. A check that needs many tasks routes the file to a
// made-up list instead, with no mock change:
//   page.route('**/dev/beads.local.json*', (r) => r.fulfill({ json: list, headers: { etag: '"x"' } }))
// (dev/needsYou.check.mjs, dev/taskPage.check.mjs). A raw dump leaves out empty `labels` and
// `dependencies`, so code that runs boardLogic on one directly defaults them, as the Rust Bead does.
async function beads(): Promise<unknown[]> {
  const r = await fetch(`/dev/beads.local.json?t=${Date.now()}`).catch(() => null);
  if (r && r.ok && (r.headers.get("content-type") ?? "").includes("json")) return r.json();
  return hooli ? hooliBeads() : SAMPLE_BEADS;
}
/** The local list's version, as the backend gives one when asked with `known`: the dump's
 *  ETag (no read of the file), or the built-in set itself, plus the priorities set here. */
async function beadsVersion(): Promise<string> {
  const r = await fetch("/dev/beads.local.json", { method: "HEAD", cache: "no-store" }).catch(() => null);
  const dump = r && r.ok && (r.headers.get("content-type") ?? "").includes("json");
  const list = dump ? `${r.headers.get("etag") ?? Date.now()}` : JSON.stringify(hooli ? hooliBeads() : SAMPLE_BEADS);
  return `${list}|${JSON.stringify([...priorities])}`;
}
const SAMPLE_BEADS: Record<string, unknown>[] = [
  { id: "yoke-7k2", title: "Voice composer", status: "open", issue_type: "epic", created_at: "2026-12-15T17:04:00Z", created_by: "sous", description: "msg-01M9MAJBPEPKKS6V7RJBGMYF47. Talk to the composer instead of typing." },
  { id: "yoke-7k2.1", title: "Capture the mic at 16 kHz mono", status: "closed", issue_type: "task", parent: "yoke-7k2", assignee: "eng1" },
  { id: "yoke-7k2.4", title: "Detect when speech starts and stops", status: "in_progress", issue_type: "task", parent: "yoke-7k2", assignee: "eng1", labels: ["voice", "size:S", "risk:low"], description: "Ana (Yoke msg 01M9MAJBPEPKKS6V7RJBGMYF46): stop recording when she stops talking." },
  { id: "yoke-7k2.5", title: "Ask for microphone access on first use", status: "open", issue_type: "task", parent: "yoke-7k2", labels: ["blocked", "risk:high"], dependencies: [{ depends_on_id: "yoke-7k2.4", type: "blocks" }], description: "Waiting on yoke-7k2.4. Review yoke-is/yoke#48 and set YOKE_CLERK_ISSUER in clerk.json." },
  { id: "yoke-7k2.6", title: "Scale the countdown with transcript confidence", status: "open", issue_type: "task", parent: "yoke-7k2", labels: ["voice", "ui", "size:M", "risk:medium"] },
  // needs-you: the mock agent waits on a person, so its mark is amber.
  { id: "yoke-7k2.7", title: "Mock data for the board", status: "in_progress", issue_type: "task", parent: "yoke-7k2", assignee: "mock", labels: ["needs-you"] },
];
// `?epics=1`: more epics to rank, short and long titles, ranked and not.
if (params.has("epics")) {
  SAMPLE_BEADS.push(
    { id: "yoke-r4m", title: "Rooms", status: "open", issue_type: "epic", rank: 1 } as never,
    { id: "yoke-r4m.1", title: "Invite by link", status: "in_progress", issue_type: "task", parent: "yoke-r4m", assignee: "eng2" },
    { id: "yoke-r4m.2", title: "Seal every frame", status: "closed", issue_type: "task", parent: "yoke-r4m" },
    { id: "yoke-b9z", title: "Board round 3: ranked epics, epic pills and the chat backlinks that jump to a message", status: "open", issue_type: "epic", rank: 2 } as never,
    // needs-you: its epic is amber.
    { id: "yoke-b9z.1", title: "Rank epics", status: "open", issue_type: "task", parent: "yoke-b9z", labels: ["needs-you"] },
    { id: "yoke-u2p", title: "Auto-update", status: "open", issue_type: "epic", priority: 1 } as never,
    { id: "yoke-u2p.1", title: "The updater crashes on launch", status: "open", issue_type: "bug", parent: "yoke-u2p", priority: 0 } as never,
    { id: "yoke-q7d", title: "Docs site", status: "open", issue_type: "epic", priority: 3 } as never,
  );
}
// `?donestages`: done tasks closed with a pull request each: one still open, one merged after the
// latest release and one in it (`pull_request_stage` below), beside the plain Done one.
if (params.has("donestages")) {
  SAMPLE_BEADS.push(
    { id: "yoke-7k2.2", title: "Show the transcript as it arrives", status: "closed", issue_type: "task", parent: "yoke-7k2", close_reason: "Fixed by #301; it merges with the next review" },
    { id: "yoke-7k2.3", title: "Send on a long pause", status: "closed", issue_type: "task", parent: "yoke-7k2", close_reason: "Closed on merge: yoke-is/yoke#330 merged as 4ba38eac0a" },
    { id: "yoke-7k2.8", title: "Cancel with Escape", status: "closed", issue_type: "task", parent: "yoke-7k2", close_reason: "Merged in #213 (c38c9287)" },
  );
}
// `?shipped`: a task the host asked for in chat, closed with a pull request that is in a release.
const SHIPPED_ASK = "01MADK2QG7A1B2C3D4E5F6G7H8";
if (params.has("shipped")) {
  SAMPLE_BEADS.push({ id: "yoke-7k2.9", title: "Stop recording with Escape", status: "closed", issue_type: "task", parent: "yoke-7k2", description: `Yoke msg-${SHIPPED_ASK}`, closed_at: new Date(Date.now() - 20 * 60_000).toISOString(), close_reason: "Merged in #213 (c38c9287)" } as never);
  if (localStorage.getItem("yoke.inbox.shipped") === null) localStorage.setItem("yoke.inbox.shipped", JSON.stringify({ since: Date.now() - 3_600_000, answered: {} }));
}
// `?needs=N`: N more tasks labelled needs-you, for a wide count in the app bar, with mixed
// priorities so the Inbox's order shows. Hooli's fixture is shared, so its list gets them where it
// is returned instead.
const NEEDS_BEADS: { id: string; title: string; status: string; issue_type: string; priority?: number; labels: string[] }[] = Array.from({ length: Number(params.get("needs") ?? 0) }, (_, n) => (
  { id: `yoke-n${n + 1}`, title: `Decide option ${n + 1}`, status: "open", issue_type: "task", priority: [3, 0, 4, 1, 2][n % 5], labels: ["needs-you"] }
));
// `?urgent=N`: N more Urgent tasks, the first four quiet: the Inbox's Too many Urgent tasks lists them.
const URGENT_BEADS = !params.has("urgent") ? [] : Array.from({ length: Number(params.get("urgent") || 12) }, (_, n) => (
  { id: `yoke-u${n + 1}`, title: ["Say why a sign-in failed", "Retry a dropped upload", "Keep the draft when the window closes", "Show the host's local time"][n] ?? `Fix report ${n + 1}`, status: n === 2 ? "in_progress" : "open", issue_type: "task", priority: 0, labels: [] as string[], assignee: n === 2 ? "eng1" : undefined }
));
/** What the core would have saved for it (src-tauri/src/urgent.rs). */
const urgentList = {
  rows: URGENT_BEADS.slice(0, 4).map((b, n) => ({ id: b.id, assignee: b.assignee ?? null, quiet_since: Date.now() - (n === 2 ? 6 : n + 1.5) * 86_400_000 })),
  answers: [] as { id: number; kind: "lowered" | "kept"; at: number; rows: { id: string }[]; tasks: Record<string, string> }[],
};
const urgentView = () => structuredClone({ urgent: URGENT_BEADS.length, ...urgentList });
// `?merge=N`: one more needs-you task, whose agent asks to merge PR #N; left out, PR #49, which
// the mock shows open (it draws N % 3 == 1 as open).
const MERGE_PR = params.has("merge") ? params.get("merge") || "49" : null;
if (MERGE_PR) NEEDS_BEADS.push({ id: "yoke-m1", title: "Land the voice composer", status: "open", issue_type: "task", labels: ["needs-you", "risk:medium"] });
// `?hands=tasks`: two needs-you tasks under Only you can do, one asking for an approval and one for a step.
if (params.get("hands") === "tasks") NEEDS_BEADS.push(
  { id: "yoke-h1", title: "Give the launch page its own address", status: "open", issue_type: "task", priority: 1, labels: ["needs-you"] },
  { id: "yoke-h2", title: "Send receipts from the company's address", status: "open", issue_type: "task", priority: 2, labels: ["needs-you"] });
// `?livemove`: a needs-you task whose fix is moving the project to the live server, which Yoke can do.
if (params.has("livemove")) NEEDS_BEADS.push({ id: "yoke-lm1", title: "Invite links point at the staging server", status: "open", issue_type: "task", labels: ["needs-you", "risk:low"] });
if (!hooli) SAMPLE_BEADS.push(...NEEDS_BEADS, ...URGENT_BEADS);
/** Priorities changed from a card's pill, over whatever the beads say. */
const priorities = new Map<string, number>();
/** Each change to a task's status, priority, assignee or labels, and each claim, as
 *  `bd history --events` reads them. The mock agent claimed
 *  its task and asked for a person an hour ago, with its own bd calls. */
const fieldLog: { bead: string; at: string; by: string; field: string; before: string | null; after: string | null }[] = [
  { bead: "yoke-7k2.7", at: new Date(Date.now() - 65 * 60_000).toISOString(), by: "mock", field: "claim", before: null, after: "mock" },
  { bead: "yoke-7k2.7", at: new Date(Date.now() - 60 * 60_000).toISOString(), by: "mock", field: "label", before: null, after: "needs-you" },
];
const logField = (bead: string, field: string, before: unknown, after: unknown) => {
  const text = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v));
  if (text(before) !== text(after)) fieldLog.push({ bead, at: new Date().toISOString(), by: "Me", field, before: text(before), after: text(after) });
};
type MockKitchen = { host: string; name: string; id?: string; before?: string; result: string; problem?: string };
/** The kitchens a stop leaves: `?stopped=partial` has one still running and one out of reach. */
const stoppedKitchens = (how: string | null): MockKitchen[] => [
  { host: "local", name: "yoke", id: "k1", before: "running", result: "suspended" },
  { host: "local", name: "site", id: "k2", before: "suspended", result: "suspended" },
  how === "partial"
    ? { host: "studio", name: "api", result: "unreachable", problem: "studio: ssh: connect to host studio: timed out" }
    : { host: "studio", name: "api", id: "s1", before: "running", result: "suspended" },
  ...(how === "partial" ? [{ host: "local", name: "docs", id: "k3", before: "running", result: "running", problem: "kitchen suspend on local: busy" }] : []),
];
(window as unknown as { __captureAnywhere: () => void }).__captureAnywhere = () => void emit("capture-anywhere", null);
let mockStop: {
  stopped: boolean;
  at?: number;
  by?: string;
  running: string[];
  kitchens: MockKitchen[];
  settled: boolean;
  finishing?: string[];
  checked: boolean;
  saved: boolean;
  global_key: boolean;
  not_reopened?: string[];
  not_reopened_at?: number;
  node_unconfirmed?: boolean;
} = {
  stopped: params.has("stopped"),
  at: params.has("stopped") ? Date.now() - 4 * 60_000 : undefined,
  by: params.has("stopped") ? (params.get("stopped") === "unreadable" ? "unreadable" : "key") : undefined,
  running: ["Terminals"],
  kitchens: params.has("stopped") && params.get("stopped") !== "unreadable" ? stoppedKitchens(params.get("stopped")) : [],
  settled: params.get("stopped") !== "jump",
  finishing: params.get("stopped") === "jump" ? ["a pull request's move to the front of the merge queue"] : undefined,
  checked: params.get("stopped") !== "unreadable",
  node_unconfirmed: params.get("stopped") === "node",
  saved: true,
  global_key: !params.has("nokey"),
};
/** The host's answers to one-reading cards, as readings.rs keeps them. */
const readingAnswers: (Record<string, unknown> & { id: string; bead: string; undone: [string, number] | null; waits: string | null })[] = [];
const holdReading = (bead: string, on: boolean) => {
  const b = SAMPLE_BEADS.find((x) => x.id === bead) as { labels: string[] } | undefined;
  if (b) b.labels = [...b.labels.filter((l) => l !== "one-reading"), ...(on ? ["one-reading"] : [])];
};
const settleReadings = () => {
  for (const x of readingAnswers.filter((r) => r.waits)) {
    x.waits = null;
    if (!x.undone) holdReading(x.bead, false);
  }
  void emit("readings-changed", "");
};
/** Project id → the outside sessions connected to it. */
const sessionMembers = new Map<string, { name: string; by: string; at: number }[]>();
/** Bead id → who the host chose as Accountable (Yoke keeps it, not bd): a member by id, the host by name. */
const accountable = new Map<string, import("../src/arciPeople").ArciEntry>();
const pickName = (e: import("../src/arciPeople").ArciEntry | undefined) => (e === undefined ? null : typeof e === "string" ? e : e.name);
/** Project id → the agent its person's chat goes to first, as `chat/front_desk.rs` keeps it. */
const mockFrontDesks = new Map<string, string>();
/** Bead id → who is Consulted and Informed (Yoke keeps them, not bd). */
const arciLists = new Map<string, import("../src/arciNotice").ArciLists>();
const accountableLog: { bead: string; at: number; by: string; before: string | null; after: string | null; before_id?: string; after_id?: string }[] = [];
/** A moved project's old secret links on the test server. */
// The domains a project on the project server is open to (`domains`); without the flag no project
// is on the server, so Share has no Domain row.
let mockDomains = [{ domain: "ibm.com", role: "collaborator", created: Date.UTC(2026, 11, 10), joined: 4 }];
let oldLinks = [{ id: "old-viewer", role: "viewer", created: Date.UTC(2026, 11, 2) }, { id: "old-collab", role: "collaborator", created: Date.UTC(2026, 11, 9) }];
/** The mock project's own Accountable person, as `accountable.rs` keeps it. */
let projectAccountable: import("../src/projectAccountableLogic").ProjectAccountable = { name: "Me", chosen: false };
let projectAccountableVersion = 0;
/** The project's jobs, as `src-tauri/src/jobs.rs` keeps them: each job and its change count. */
type MockJob = { on: boolean; lead?: string; workers?: string[]; rules?: { id: string; text: string; check?: unknown; blocking?: boolean }[]; version: number };
const jobs = new Map<string, MockJob>();
const jobChanges = new Map<string, MockJob[]>();
type MockBreak = { bead: string; title: string; assignee: string };
/** `?leads`: whether each job's rules hold, as `rule_check::JobStatus` gives it, and the exceptions accepted. */
const jobStatus = new Map<string, { version: number; rules: { id: string; verdict: string; breaks: MockBreak[] }[]; blocked: number; flag?: string }>();
const acceptedBreaks = new Set<string>();
if (params.has("leads")) {
  const copy = { id: "r1", text: "Only copywriters write customer-facing copy.", check: { label: "copy", allowed: ["copywriter"], fallback: "Copy goes to a copywriter" }, blocking: true };
  const review = { id: "r2", text: "Every PR gets a reviewer before merge.", check: { label: "review", allowed: ["reviewer"], fallback: "Ask a reviewer to take it" } };
  jobs.set("marketing", { on: true, lead: "reviewer", workers: ["ops", "guest"], rules: [copy], version: 2 });
  jobs.set("engineering", { on: true, lead: "app", workers: ["mock"], rules: [review], version: 1 });
  jobStatus.set("marketing", { version: 2, blocked: 1, flag: "Copy goes to a copywriter", rules: [{ id: "r1", verdict: "exception", breaks: [{ bead: "yoke-7k2.5", title: "Rewrite the pricing page headline", assignee: "ops" }] }] });
  jobStatus.set("engineering", { version: 1, blocked: 0, flag: "Ask a reviewer to take it", rules: [{ id: "r2", verdict: "exception", breaks: [{ bead: "yoke-7k2.7", title: "Merge the sample beads", assignee: "mock" }] }] });
}
const jobsView = () => ({ jobs: Object.fromEntries(jobs), changes: Object.fromEntries([...jobChanges].map(([k, v]) => [k, v.length])) });
/** The message the Audit log's first entry is about: the first the host sent in `project`. */
const auditedMessage = (project: string) => thread(project).find((e) => e.type === "sent")?.id ?? "01MOCKM1";
/** Each project's channels, as `src-tauri/src/channels.rs` keeps them: the added ones and where each message was sent. */
type MockChannel = { id: string; name: string; at: number; agents?: string[]; people?: string[]; joined?: string[] };
const channelStore = new Map<string, { channels: MockChannel[]; placed: Record<string, string>; threads?: Record<string, string> }>();
const mockChannels = (project: string) => {
  let saved = channelStore.get(project);
  if (!saved) channelStore.set(project, saved = { channels: [], placed: {} });
  return saved;
};
const channelsView = (project: string) => {
  const saved = mockChannels(project);
  return { channels: [{ id: "general", name: "General", at: 0 }, ...saved.channels], placed: { ...saved.placed }, ...(params.has("movedproject") ? { moved: true } : {}), ...(params.has("hostonly") ? { host_only: { "01MSGLAUNCH1": 0 } } : {}), ...(saved.threads ? { threads: { ...saved.threads } } : {}) };
};
/** The channels the host's app shares with an invited person (`shared_with` in channels.rs): never one they aren't in. */
const channelsForGuest = (project: string) => {
  const { channels, placed, threads } = channelsView(project);
  const open = (channels as MockChannel[]).filter((c) => !c.people || c.people.includes("user_sam")).map((c) => (c.joined ? { ...c, joined: c.joined.filter((m) => m === "user_sam") } : c));
  return { channels: open, placed: Object.fromEntries(Object.entries(placed).filter(([, c]) => open.some((o) => o.id === c))), names: { user_sam: "Sam", m2: "Bo Chen" },
    threads: Object.fromEntries(Object.entries(threads ?? {}).filter(([m]) => !placed[m] || open.some((o) => o.id === placed[m]))) };
};
/** Takes the guest Sam out of a channel, or removes it when `people` is null, as the host does while Sam writes. */
(window as unknown as { __closeChannel: (project: string, channel: string, people: string[] | null) => void }).__closeChannel = (project, channel, people) => {
  const saved = mockChannels(project);
  saved.channels = saved.channels.flatMap((c) => (c.id !== channel ? [c] : people ? [{ ...c, people }] : []));
  void emit("guest-changed", null);
};
const placeInChannel = (project: string, message: string, channel: string | undefined) => {
  if (!channel || channel === "general") return;
  const saved = mockChannels(project);
  if (saved.channels.some((c) => c.id === channel)) saved.placed[message] = channel;
};
const comments = new Map<string, { author: string; text: string; created_at: string }[]>([
  ["yoke-7k2.7", [{ author: "mock", text: "Unblock: approve using the sample beads from the docs as the board's mock data.", created_at: "2026-12-12T09:20:00Z" }]],
  ["yoke-7k2.5", [{ author: "ops", text: "Log: Mic prompt wired behind the Talk button; tests pass.", created_at: "2026-12-12T08:40:00Z" }, { author: "ops", text: "Unblock: approve asking for microphone access the first time someone presses Talk; I'll ship it right after.", created_at: "2026-12-12T09:10:00Z" }]],
]);
if (params.get("hands") === "tasks") {
  comments.set("yoke-h1", [{ author: "app", text: "Unblock:\nThe blocker: The launch page has no address of its own, and buying one spends money.\nProposed fix: Buy orchard-launch.example for $12 a year and point it at the page.\nWhat you can do: Approve buying orchard-launch.example.", created_at: "2026-12-12T09:30:00Z" }]);
  comments.set("yoke-h2", [{ author: "app", text: "Unblock:\nThe blocker: The mail service sends receipts only once the company's address is confirmed.\nProposed fix: Confirm the address; the agents turn receipts on after that.\nWhat you can do: Press the link in the mail service's message to billing@orchard.example.", created_at: "2026-12-12T09:40:00Z" }]);
}
if (params.has("livemove")) comments.set("yoke-lm1", [{ author: "sous", text: "Unblock:\nThe blocker: Yoke itself now makes production invites, but the project you share is still saved on the old staging server, so its invites open the staging site.\nProposed fix: Move the project to the live server, then send a fresh invite.\nWhat you can do: in Yoke, open the project's menu and choose Move to the live server, then share the project again.", created_at: "2026-12-18T17:43:00Z" }]);
if (MERGE_PR) comments.set("yoke-m1", [{ author: "app", text: `Unblock: approve merging PR #${MERGE_PR}. It ships the voice composer behind a flag, so nothing changes until someone turns the flag on; checks and review passed.`, created_at: "2026-12-12T09:30:00Z" }]);
/** Canvas scenes by bead, kept in localStorage so a reload keeps the drawing. */
const CANVAS_KEY = "yoke-mock-canvas:";
const bead = (b: Record<string, unknown>) => ({
  description: "", priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null, ...b,
});

// `?noname`: the person never set a name, so their email's first part stands in for it.
const MOCK_PERSON = { user_id: "user_mock", name: params.has("noname") ? "" : params.has("firstsignin") ? "Marlow" : "Ana Lee", email: params.has("noname") ? "marlow@example.com" : "ana@example.com", org: params.has("noteam") ? null : "org_mock", org_name: params.has("noteam") ? null : params.has("firstsignin") ? "Yoke project" : "Hooli hackathon" };
let person: typeof MOCK_PERSON | null = params.has("signedin") ? MOCK_PERSON : null;
/** The signed-in person's photo: `?ownphoto` starts with one. */
let ownPhoto = params.has("ownphoto") ? mockFace(5) : null;
let inviteTaken = false;

const YOKE_SESSION = "/Applications/Yoke.app/Contents/MacOS/yoke-session";
// The app opens on the first of these, which marks its chat read (see the header on unread Inbox items).
const seed: Project[] = [
  { id: "01SEEDLOCAL", name: "Yoke", folder: "/Users/me/agents/yoke", kitchen: { host: "local", name: "yoke" }, chief: "AD" },
  { id: "01SEEDREMOTE", name: "Sunroom iMac", folder: "/Users/me/Plow/agents/sunroom-imac", kitchen: { host: "imac", name: "sunroom-imac" }, chief: "AP" },
  { id: "01SEEDREMOTEREPO", name: "Site", folder: "/Users/me/code/site", kitchen: { host: "imac", name: "site" } },
];
// `?tasknews`: the host is Accountable for yoke-7k2.7, which waits on them (needs-you, with an
// Unblock comment) and so is blocked, and the Inbox has that news. The task really is blocked, so
// a read of the tasks keeps the news (`pruneTaskNews`). Seeded once, so marking it seen holds. The
// news is the Yoke project's (01SEEDLOCAL), which holds the sample tasks; with `hooli` it has none.
if (params.has("tasknews")) {
  accountable.set("yoke-7k2.7", "Me");
  if (localStorage.getItem("yoke.inbox.tasks") === null) {
    localStorage.setItem("yoke.inbox.tasks", JSON.stringify([{ project: "01SEEDLOCAL", id: "yoke-7k2.7", title: "Mock data for the board", to: "blocked", why: "accountable", at: Date.now() - 5 * 60_000 }]));
  }
}
// `?waiting=Site:2,Yoke:1`: that many people waiting to join each project (by name or id), in its
// open room beside anyone `?members` admitted. With `?calm=1` Site's light is green, with no red
// reason of its own, so waiting people there are the only thing that can turn it red.
for (const [name, count] of (params.get("waiting") ?? "").split(",").filter(Boolean).map((s) => s.split(":"))) {
  const id = seed.find((p) => p.name === name || p.id === name)?.id;
  if (!id) continue;
  const r = (rooms.get(id) ?? { online: true, held: [], members: [] }) as { members: { id: string; name: string; admitted: boolean }[] };
  const who = ["Mika Hart", "Theo Park", "Noor Aziz", "Iris Vale", "Juno Reyes"];
  for (const [i, n] of who.slice(0, Number(count) || 1).entries()) r.members.push({ id: `w-${id}-${i}`, name: n, admitted: false });
  rooms.set(id, r);
}
// `?shared`: a second project run by the same kitchen as Yoke, as projects added before each
// got its own kitchen are, with nothing blocked on its board. Its own beads: none (its square
// is gray), `&orchard=working` (a task in progress: green) or `&orchard=needs` (also a task
// labelled needs-you: amber).
/** Parts the mock host sent the guest, until it takes them. */
const hostSent: Part[] = [];
/** Cursors the mock host passed on, until the guest takes them. `window.__hostPoint("bead/canvas", x, y, sel?, name?)`
 *  has someone point there (`sel: ["mock-box"]` selects the box); a null `doc` takes them off every canvas. */
const hostCursors: { from: string; name: string; cursor: { doc: string | null; x: number; y: number; sel: string[] } }[] = [];
(window as unknown as { __hostPoint: (doc: string | null, x: number, y: number, sel?: string[], name?: string) => void }).__hostPoint = (doc, x, y, sel = [], name = "Host") => {
  hostCursors.push({ from: name === "Host" ? "host" : name, name, cursor: { doc, x, y, sel } });
  void emit("guest-canvas", "");
};
/** `window.__hostFrame(n)`: a frame from the host's app reached the guest's Yoke, with the first `n`
 *  of two tasks that became done and blocked, and concern the guest. */
let hostChanges = 0;
(window as unknown as { __hostFrame: (n: number) => void }).__hostFrame = (n) => {
  hostChanges = n;
  void emit("guest-changed", null);
};
/** `window.__hostAdded(n)`: the same, with the first `n` of two tasks the host put the guest on the
 *  Consulted or Informed list of. */
let hostAdded = 0;
(window as unknown as { __hostAdded: (n: number) => void }).__hostAdded = (n) => {
  hostAdded = n;
  void emit("guest-changed", null);
};
let host: Promise<{ room: CanvasRoom }> | null = null;
function mockHost() {
  host ??= (async () => {
    const { CanvasRoom } = await import("../src/canvas/canvasSync");
    const { convertToExcalidrawElements } = await import("@excalidraw/excalidraw");
    const shapes = (s: Parameters<typeof convertToExcalidrawElements>[0]) => convertToExcalidrawElements(s, { regenerateIds: false }) as unknown as El[];
    const scene = JSON.stringify({
      type: "excalidraw",
      // No label: text is measured as it's made, and the hand-drawn face isn't loaded until an editor opens.
      elements: shapes([{ type: "rectangle", id: "mock-box", x: 120, y: 120, width: 260, height: 140, backgroundColor: "#FFB200", fillStyle: "solid" }]),
      appState: {},
      files: {},
    });
    const room: CanvasRoom = new CanvasRoom(
      { send: async (parts) => (hostSent.push(...parts), void emit("guest-canvas", "")) },
      "host",
      async () => scene,
      undefined,
      undefined,
      true,
      // Every task has two canvases added to it.
      async () => ["c1", "c2"],
    );
    // `doc` is `bead/canvas`, as a canvas tab names it.
    (window as unknown as { __hostDraw: (doc: string) => Promise<void> }).__hostDraw = async (doc) => {
      const c = await room.open(doc);
      c.edit(shapes([{ type: "ellipse", x: 460, y: 140, width: 180, height: 120, label: { text: "and this, live" } }]), {});
    };
    return { room };
  })();
  return host;
}

// ?cutoff: the guest (mode=guest) or the host's first room is out of the host's organization.
const cutOff = params.has("cutoff");
// ?revoked (or revoked=deleted): the relay said the host removed the guest (mode=guest or joined),
// or the host stopped sharing. The guest's Yoke leaves on its own, so a guest-only window that
// reloads starts fresh. (?removed alone stays on screen, as a removal the relay didn't confirm.)
const removedBy = params.get("revoked");
const LEFT_REMOVED = "mock.leftRemoved";
const leftRooms = new Set<unknown>();
/** What the app answers a cut-off guest's send, steer or canvas ask (`GuestRoom::ended` in guest.rs). */
const CUT_OFF = { kind: "failed", message: "This project no longer lets your Yoke account in." };
// ?access=viewer (or owner): the guest's role in the room; Collaborator otherwise.
let ownerLinks: { id: string; role: string; url: string; created: number; joined: number | null }[] = [
  { id: "mock-collaborator", role: "collaborator", url: "https://yoke.is/join/mock#k=mock&i=collaborator&n=Yoke", created: 0, joined: 2 },
];
let ownerGuests = [
  { id: "user_sam", name: "Sam", admitted: true, role: "owner" },
  { id: "user_kim", name: "Kim Lee", admitted: false, role: "viewer", ...photoOf(2) },
  { id: "user_ana", name: "Ana", admitted: true, role: "collaborator" },
];
/** Set once the Join form's link is redeemed: from then on a first run answers as Sam's room, and a Mac
 *  with projects of its own has Sam's room, `INVITED`, next to them. `?joined` starts that way. A
 *  Mac can join another too: `SECOND`, Lantern's room. */
const INVITED = "a".repeat(32);
const SECOND = "b".repeat(32);
let joined: string[] = params.has("joined") ? (params.get("joined") === "2" ? [INVITED, SECOND] : [INVITED]) : [];
/** The rooms this Mac is a guest in, first joined first. */
const roomsIn = (): string[] => params.get("mode") === "guest" ? [load()[0].id, ...joined] : joined.length && firstRun ? [load()[0].id, ...joined.slice(1)] : joined;
/** Each task's newest comment, counted back from now in turn: 1 h, 2 days, 21 min, 17 s. */
const commentTimes = (ids: string[]) => {
  const ages = [3_600_000, 2 * 86_400_000, 21 * 60_000, 17_000];
  return Object.fromEntries(ids.map((id, i) => [id, new Date(Date.now() - ages[i % ages.length]).toISOString()]));
};
/** The tasks as a room's snapshot carries them: in-progress tasks with `last_comment` (`with_last_comments` in beads.rs). */
const withLastComments = (list: Record<string, unknown>[]) => {
  const times = commentTimes(list.filter((b) => b.status === "in_progress" && b.issue_type !== "epic").map((b) => String(b.id)));
  return list.map((b) => (times[String(b.id)] ? { ...b, last_comment: times[String(b.id)] } : b));
};
/** Whether this Mac is a guest in project `id`. A `?mode=guest` Mac that chose to host owns the
 *  projects it adds from then on. */
const guestIn = (id: unknown) => (params.get("mode") === "guest" && !(hostsToo && added(id))) || joined.includes(String(id));
/** Set when a `?mode=guest` Mac chooses to host, as from a joined guest's Add project. */
let hostsToo = false;
/** `?devices` as a guest: where the host's confirming of this Mac stands; null once let in. */
let guestDevice: { step: string; code: string | null } | null = params.has("devices") ? { step: "needed", code: null } : null;
(window as unknown as { __deviceAdmitted: () => void }).__deviceAdmitted = () => {
  if (guestDevice?.step === "confirmed") guestDevice = null;
  void emit("guest-changed", null);
};
/** Sam's messages the host hasn't approved (`held`) or got (`hostaway`, `norelay`) yet. */
const guestOutbox: { id: string; text: string; context?: string; channel?: string; at: number; ack: { status: "held" } | null }[] = [];
const mockRegistry = (id: string) => ({ project_id: id, revision: 0, repositories: ["team/app", "team/api"],
  storage: find(id)?.storage ?? { tasks: "beads", memories: "markdown", chat: "webdav" } });
let rejoined = false;
/** An Owner guest's new agents the mock host keeps for its Approve (`mode=guest&access=owner&held`). */
const guestHires: { id: string; name: string; state: "waiting" | "starting" | "room" }[] = [];
/** This Mac's own agents an Owner guest's Yoke offered to the project (`mode=guest&access=owner&myagents`). */
const guestOffers: { name: string; runtime: string; state: string; error?: string; withdraw?: boolean; chosen?: boolean }[] = params.has("myagents")
  ? [{ name: "scout", runtime: "claude", state: "waiting" }, { name: "probe", runtime: "codex", state: "approved" }, { name: "ranger", runtime: "gemini", state: "removed" }, ...(params.has("unclaimed") ? [{ name: "kestrel", runtime: "claude", state: "approved", chosen: false }] : [])]
  : [];
/** Messages from the project that wait for this person's Approve before their own agent starts (`agentasks`). */
let guestAgentAsks: { id: string; agent: string; text: string; name: string; at: number; waiting: boolean }[] = params.has("agentasks")
  ? [
      { id: "ask-1", agent: "probe", text: "@probe can you check the signup page on a phone?", name: "Kim Lee", at: Date.now() - 4 * 60_000, waiting: true },
      { id: "ask-2", agent: "probe", text: "@probe MOCK-REFUSE\nIt has two lines.", name: "Omar Haddad", at: Date.now() - 60_000, waiting: true },
    ]
  : [];
/** The last Stop, message to an Owner's agent and answer, for a check to read. */
const ownerAgentCalls: unknown[] = [];
(window as unknown as { mockOwnerAgentCalls: unknown[] }).mockOwnerAgentCalls = ownerAgentCalls;
/** Whether the host is here while this guest waits to be let in (`askedin`); null once they are in. */
let askedIn: boolean | null = params.has("askedin") ? params.get("askedin") === "here" : null;
Object.assign(window, {
  __hostHere: (here: boolean) => { askedIn = here; void emit("guest-changed", null); },
  __letIn: () => { askedIn = null; void emit("guest-changed", null); },
});
/** By joined project, the folder this person's own agents last worked in. */
const ownFolders = new Map<string, string>();
const guestView = (room = roomsIn()[0]) => ({ folder: ownFolders.get(room) ?? null, hires: [...guestHires], offers: guestOffers.map((o) => ({ ...o })), agent_asks: room === roomsIn()[0] ? guestAgentAsks.map((x) => ({ ...x })) : [], registry: mockRegistry("01MOCKHOSTPROJECT"), room, member: "user_sam", name: "Sam", connected: !cutOff && !params.has("norelay"), host_online: askedIn ?? !params.has("hostaway"), admitted: askedIn === null, asked: askedIn === null ? null : { name: "Marlow", here: askedIn }, access: params.get("access") ?? "collaborator", removed: cutOff || params.has("removed") || removedBy !== null, revoked: removedBy !== null && removedBy !== "deleted", deleted: removedBy === "deleted", left_org: cutOff, not_let_in: params.has("notletin") && !rejoined, problem: null, omitted_beads: 0, outbox: [...guestOutbox], ...(guestDevice && room === roomsIn()[0] ? { device: { ...guestDevice } } : {}), host: { name: "Marlow", ...photoOf(4) }, host_id: "host-me", channels: params.has("oldhost") ? null : channelsForGuest(room) });
/** A guest reads the host's own messages under the name the host shares, as guest.rs `lines` gives them. */
const asRead = (id: string, events: ChatEvent[]): ChatEvent[] =>
  !guestIn(id) ? events : events.filter((e) => !(mockChannels(id).placed[e.id] && !params.has("oldhost") && !channelsForGuest(id).placed[e.id])).map((e) => (e.type === "sent" && e.author?.role !== "guest" ? { ...e, author: { name: guestView().host.name, role: "host" as const } } : e));
const SHARED = "01SEEDSHARED";
const sharedBeads = (): unknown[] => {
  const mode = params.get("orchard");
  const working = { id: "dro-1", title: "Rewrite the About page", status: "in_progress", issue_type: "task", assignee: "eng1" };
  const needs = { id: "dro-2", title: "Mint a deploy token for the site", status: "open", issue_type: "task", labels: ["needs-you"] };
  return mode === "needs" ? [working, needs] : mode === "working" ? [working] : [];
};
if (params.has("shared")) seed.splice(1, 0, { id: SHARED, name: "Orchard", folder: "/Users/me/code/orchard-website", kitchen: { host: "local", name: "yoke" }, chief: "AD" });

type MockAction = { id: string; at: number; project: string; kind: "added" | "own_team" | "claude_pointer" | "codex_hooks"; summary: string; before?: { host: string; name: string }; after: { host: string; name: string }; file?: string; undone: boolean; dismissed?: boolean };
const actions: MockAction[] = [];
// ?codex-hooks: Yoke has just removed bd's Codex hooks from the first project.
if (params.has("codex-hooks")) actions.push({ id: "01ACTHOOKS", at: Date.now(), project: seed[0].id, kind: "codex_hooks", summary: `Removed ${seed[0].folder}/.codex/hooks.json, which made Codex agents here stop and ask about hooks. If it is in git, commit the removal so new worktrees leave it out too.`, after: seed[0].kitchen, file: `${seed[0].folder}/.codex/hooks.json`, undone: false });
/** Projects whose mock folder has a CLAUDE.md: ?claude-md gives every project one. */
const claudeMd = new Set<string>();
const folderName = (f: string) => f.split("/").filter(Boolean).pop() ?? "project";
/** Whose agents these are: the person signed in to Yoke. Off this Mac the app records an owner by
 *  their account, so Marlow carries the account id a joined guest's view names as the host (`host_id`). */
const marlow = { name: "Marlow", user_id: "host-me", this_mac: false };

const status: KitchenStatus = {
  kitchen_id: "0000000000000000",
  agents: [
    { name: "sous", role: "sous", state: "idle", active: null, backend: "claude", owner: marlow },
    { name: "app", role: "eng", state: "busy", active: "424d9c61", active_seconds: 250, queued: 2, backend: "claude", model: "opus", effort: "high", owner: marlow },
    { name: "mock", role: "eng", state: "busy", active: "a0ec9e61", active_seconds: 1900, backend: "codex", owner: marlow },
    // Owners of every length, and one named from the Mac's account (nobody signed in).
    { name: "reviewer", role: "reviewer", state: "idle", active: null, backend: "claude", owner: { name: "Bo", this_mac: true } },
    { name: "ops", role: "eng", state: "busy", active: "b17c0d2e", backend: "claude", blocked: { reason: "permission prompt" }, owner: { name: "Maximiliana Featherstonehaugh-Abernathy", this_mac: false } },
    // Owner not known yet: no line.
    { name: "guest", role: "eng", state: "blocked", active: null, queued: 1, backend: "claude", blocked: { reason: "Claude stopped picking up tickets; ticket requeued; restart the agent." } },
  ],
};
/** `?people=1`: the first project's agents, named for who holds Hooli's tasks (`?hooli=1`). */
const peopleAgents: KitchenStatus["agents"] = [
  { name: "ranker", role: "eng", state: "busy", active: "people-1", backend: "claude", model: "opus" },
  { name: "tests", role: "eng", state: "busy", active: "people-2", backend: "codex" },
  { name: "crawler", role: "eng", state: "idle", active: null, backend: "claude" },
].map((x) => ({ ...x, owner: { name: "Ana Lee", user_id: "user_mock", this_mac: false } }));
// `?remotecooks`: AP plus four cooks; the hook changes the next polled snapshot.
const remoteSample = (id: string) => (params.has("remotecooks") || params.has("macs")) && id === "01SEEDREMOTE";
/** `?macs`: one person's agents on two Macs, recorded under two names, and a guest's. */
const macsMe = { name: "Marlow", this_mac: true };
const macsSignedIn = { name: "ana@example.com", user_id: "user_mock", this_mac: false };
/** An earlier account of the same person's, as the core marks it, and someone else with their shown name. */
const macsEarlier = { name: "ana@example.com", user_id: "user_before", this_mac: false, same_as: "user_mock" };
const macsNamesake = { name: "Marlow", user_id: "user_namesake", this_mac: false };
const macsGuest = { name: "Noor Aziz", user_id: "user_noor", this_mac: false };
const macsAgents: KitchenStatus["agents"] = [
  { name: "sous", role: "sous", state: "idle", active: null, backend: "claude", owner: macsMe },
  { name: "hazel", role: "eng", state: "busy", active: "424d9c61", backend: "claude", owner: macsSignedIn },
  { name: "maple", role: "eng", state: "busy", active: "a0ec9e61", backend: "codex", owner: macsEarlier },
  { name: "otter", role: "reviewer", state: "idle", active: null, backend: "claude", owner: macsMe },
  ...(params.has("namesake") ? [{ name: "twin", role: "eng", state: "idle", active: null, backend: "claude", owner: macsNamesake }] : []),
  { name: "noor-1", role: "eng", state: "busy", active: "b17c0d2e", backend: "claude", owner: macsGuest },
  { name: "noor-2", role: "eng", state: "idle", active: null, backend: "codex", owner: macsGuest },
];
/** `?ownerask`: agents only a matching name links to the person, or with `=mac` added while nobody was signed in, until `agent_owner_claim` answers. */
let ownerClaim: boolean | null = params.has("assumedowners") ? true : null;
const askedOwner = () => ({ name: "Ana Lee", ...(new URLSearchParams(location.search).get("ownerask") === "mac" ? { this_mac: true, ask_as: "this-mac:1-4" } : { user_id: "user_before", this_mac: false }), ...(ownerClaim === null ? { ask: "user_mock" } : ownerClaim ? { same_as: "user_mock" } : { not_mine: "user_mock" }) });
const askedAgents = (): KitchenStatus["agents"] => ["hazel", "maple", "otter", "willow"].map((name) => ({ name, role: "eng", state: "idle", active: null, backend: "claude", owner: askedOwner() }));
const remoteStatus: KitchenStatus = { kitchen_id: "mock-remote", agents: [
  { name: "sous", role: "sous", state: "busy", active: null, backend: "claude", owner: marlow },
  { name: "sun-1", role: "eng", state: "busy", active: "remote-1", backend: "codex", owner: marlow },
  { name: "sun-2", role: "eng", state: "busy", active: "remote-2", backend: "claude", queued: 2, owner: marlow, limits: meterOf(47, 73).windows },
  { name: "sun-3", role: "eng", state: "idle", active: null, backend: "codex", owner: marlow },
  { name: "sun-4", role: "eng", state: "blocked", active: "remote-4", backend: "claude", blocked: { reason: "permission prompt" }, owner: marlow },
] };
const remoteTasks = remoteStatus.agents.filter((a) => a.role !== "sous").map((a, i) => bead({ id: `yoke-sun${i + 1}`, title: `Remote work for ${a.name}`, status: "in_progress", issue_type: "task", assignee: a.name }));
const remoteBrief = { tickets: { "remote-1": "yoke-sun1: Build the remote feature", "remote-2": "yoke-sun2: Review the changes", "remote-4": "yoke-sun4: Check permissions" }, last_reports: {} };
if (params.has("remotecooks")) (window as unknown as { __remoteCookState: (name: string, state: string | null) => void }).__remoteCookState = (name, state) => {
  if (state === null) remoteStatus.agents = remoteStatus.agents.filter((a) => a.name !== name);
  else { const a = remoteStatus.agents.find((a) => a.name === name); if (a) a.state = state; }
};

/** Each project's room, once Invite people opens one. */
let phones = [{ id: "0123456789abcdef", name: "iPhone 16 Pro", env: "production", created: 1 }];
let phonePaired = true;
/** Set by `agent_move_paused`: `?limitpause` agents have moved to another account. */
let limitMoved = false;
/** The move `agent_last_move` offers to undo, as the core logs it. */
let lastMove: Record<string, unknown> | null = params.has("moved")
  ? { at: Math.floor(Date.now() / 1000) - 60, project: "01SEEDLOCAL", cook: "app", from: "claude-default", from_label: "This Mac's Claude login", to: "01jwork", to_label: "work@example.com", at_percent: 97 }
  : null;
/** After Move back the watcher holds the moved-back agents, as the core's log says. */
let movedBack = false;
const onLiveServer = { relay: "https://yoke.is", test_server: false };
/** How often `room_owned` was asked, for `?sharedlist=once`. */
let ownedReads = 0;
let ownedRooms = [
  { room: "0123456789abcdef0123456789abcdef", created: Date.UTC(2026, 10, 2), project: "p1", name: "Yoke", ...onLiveServer },
  { room: "fedcba9876543210fedcba9876543210", created: Date.UTC(2026, 8, 14), project: null, name: null, ...onLiveServer },
  {
    room: "00112233445566778899aabbccddeeff",
    created: Date.UTC(2026, 7, 3),
    project: "p2",
    name: "Lantern",
    relay: "https://relay-staging.yoke.is",
    test_server: true,
  },
  { room: "8899aabbccddeeff0011223344556677", created: Date.UTC(2026, 11, 9), project: null, name: "Launch plan", on_server: true, ...onLiveServer },
  { room: "7788990011aabbccddeeff2233445566", created: Date.UTC(2026, 6, 20), project: null, name: "Launch plan", old_room: true, relay: "https://relay-staging.yoke.is", test_server: true },
];
/** `?heldrestart`: the reviewer is held for a turn that was never seen to end, until its Restart. */
const held = params.has("heldrestart") ? status.agents.find((x) => x.name === "reviewer") : undefined;
if (held) Object.assign(held, { state: "blocked", blocked: { id: "startup", kind: "startup", reason: "reviewer's Claude has a turn that was released or interrupted, and kitchen hasn't seen it end, so it doesn't restart reviewer on the delivery mod by itself. To restart it now with its conversation, run kitchen restart reviewer. If that turn is still running, this ends it." } });
/** Cooks `agent_retire` clocked out; they leave the mock's status. */
const retired = new Set<string>(params.has("agentnames") ? ["app", "mock", "ops", "guest", "reviewer"] : []);

const threadKey = (id: string) => `yoke-mock-thread-${id}`;
// `?realthread`: the local project's thread is `dev/thread.local.jsonl` (a real
// `threads/<id>.jsonl`, not in git), held in memory: one that long outgrows localStorage.
const heldThreads = new Map<string, ChatEvent[]>();
if (params.has("realthread")) {
  const r = await fetch("/dev/thread.local.jsonl").catch(() => null);
  const lines = r?.ok ? (await r.text()).split("\n").filter(Boolean) : [];
  heldThreads.set(seed[0].id, lines.map((l) => JSON.parse(l) as ChatEvent));
}
// `?bigthread=N`: a thread as long as a busy project's after months, but all questions and answers,
// the heaviest kind for the chat (a real one is mostly agents' tickets and reports): each turn is
// an ask, two progress notes and a final answer of several paragraphs, all answered, and an hour
// (with `oldmention`, 5 minutes) apart from the next turn back from now.
if (params.has("bigthread")) {
  const n = Math.max(4, Number(params.get("bigthread")) || 30_000);
  const turns = Math.floor(n / 4);
  const paragraph = (i: number, k: number) => `Paragraph ${k} of answer ${i}. ${"The change is in, the tests pass, and the next step is written down on the task. ".repeat(8)}`;
  const events: ChatEvent[] = [];
  for (let i = 0; i < turns; i++) {
    const at = Date.now() - (turns - i) * (params.has("oldmention") ? 300_000 : 3_600_000);
    const id = `big${i}`;
    if (params.has("oldmention") && turns - i === Math.min(turns, 1_440)) events.push({ type: "sent", id: "oldmention", at: at - 1_000, to: seed[0].id, label: "Concierge", text: "@Ana @Me could you look at the harbour lights?", author: { id: "user_omar", name: "Omar Diaz", role: "guest" } });
    events.push(
      { type: "sent", id, at, to: seed[0].id, label: "Concierge", text: `Question ${i}: ${"what changed, and what is left? ".repeat(3)}` },
      { type: "reply", id, at: at + 1_000, file: `${id}.p1.md`, seq: 1, is_final: false, text: `Looking into question ${i}.` },
      { type: "reply", id, at: at + 2_000, file: `${id}.p2.md`, seq: 2, is_final: false, text: `Still on question ${i}: reading the code.` },
      { type: "reply", id, at: at + 3_000, file: `${id}.md`, seq: null, is_final: true, text: [1, 2, 3, 4, 5].map((k) => paragraph(i, k)).join("\n\n") },
    );
  }
  heldThreads.set(seed[0].id, events);
}
const thread = (id: string): ChatEvent[] => heldThreads.get(id)?.slice() ?? JSON.parse(localStorage.getItem(threadKey(id)) ?? "[]");
/** As help_tickets.rs: the link of a ticket filed from Help's card, kept over a reload. */
function keepHelpTicket(message: string | undefined) {
  if (!message) return;
  const all = JSON.parse(localStorage.getItem("yoke-mock-help-tickets") ?? "{}") as Record<string, string[]>;
  (all[message] ??= []).push("https://yoke.is/support/t/#0123456789abcdef0123456789abcdef0123456789abcdef");
  localStorage.setItem("yoke-mock-help-tickets", JSON.stringify(all));
}
const record = (id: string, e: ChatEvent) => {
  const held = heldThreads.get(id);
  if (held) held.push(e);
  else localStorage.setItem(threadKey(id), JSON.stringify([...thread(id), e]));
  // Nothing answers an event until mockIPC below, and a line seeded before it is in the app's first read.
  if (!params.has("nopush") && "__TAURI_INTERNALS__" in window) void emit("thread-changed", id);
};
// window.__agentMentions(project, text, channel?): Sam asks something and the agent Dragon answers with
// `text`, which can @-mention the host, as a check of mention banners needs. With `channel`, both
// are in it.
(window as unknown as { __agentMentions?: (project: string, text: string, channel?: string) => string }).__agentMentions = (project, text, channel) => {
  const id = `01MENTION${Date.now()}`;
  if (channel) placeInChannel(project, id, channel);
  record(project, { type: "sent", id, at: Date.now(), text: "Who should check the launch copy?", to: project, label: "Dragon", cook: "Dragon", author: { id: "user_sam", name: "Sam", role: "guest" } });
  record(project, { type: "reply", id, at: Date.now() + 1, file: `${id}.md`, seq: null, is_final: true, from: "Dragon", text });
  return id;
};
// ?audit=long: the message its log's first entry is about.
if (params.get("audit") === "long" && !thread("01SEEDLOCAL").length) {
  record("01SEEDLOCAL", { type: "sent", id: "01MSGAUDITED", at: Date.now() - 50 * 60_000, text: "Draft the **launch post** for Tuesday.", to: "01SEEDLOCAL", label: "Concierge" } as ChatEvent);
  channelStore.set("01SEEDLOCAL", { channels: [{ id: "launch", name: "Launch", at: 1 }], placed: { "01MSGAUDITED": "launch" } });
}
// ?dms: Priya's line in the chat, so her name is a pill whose card offers Message.
// Launch is everyone's, Design is for Sam and Bo, and Hiring for Bo alone, so Sam isn't told of it.
if (params.has("demochannels") && !mockChannels("01SEEDLOCAL").channels.length) {
  const [sam, bo] = params.get("mode") === "guest" ? ["user_sam", "m2"] : ["m0", "m2"];
  mockChannels("01SEEDLOCAL").channels.push(
    { id: "c-launch", name: "launch", at: 1 },
    { id: "c-design", name: "design", at: 2, people: [sam, bo] },
    { id: "c-hiring", name: "hiring", at: 3, people: [bo] },
    ...(params.has("joinchannel") ? [{ id: "c-engineering", name: "engineering", at: 5, joined: [] }] : []),
    ...(params.has("demogroup") ? [{ id: "c-group", name: "Engineering", at: 6, people: ["m1", "m2", "m3", "mw"] }] : []),
    ...(params.has("channelagents") ? [{ id: "c-build", name: "build", at: 4, agents: ["mock"] }] : []),
  );
  const said = (id: string, text: string, channel: string, minutes: number, guest?: string) => {
    if (!thread("01SEEDLOCAL").some((e) => e.id === id))
      record("01SEEDLOCAL", { type: "sent", id, at: Date.now() - minutes * 60_000, text, to: "01SEEDLOCAL", label: "AD", ...(guest ? { author: { id: guest, name: guest === sam ? "Sam" : "Bo Chen", role: "guest" } } : {}) } as ChatEvent);
    placeInChannel("01SEEDLOCAL", id, channel);
  };
  said("01MSGLAUNCH1", "Launch is Thursday. Draft the announcement and the checklist.", "c-launch", 24);
  if (params.has("hostonly") && !thread("01SEEDLOCAL").some((e) => e.type === "reply" && e.id === "01MSGLAUNCH1"))
    record("01SEEDLOCAL", { type: "reply", id: "01MSGLAUNCH1", at: Date.now() - 20 * 60_000, file: "launch.md", seq: null, is_final: true, text: "Drafted both. The checklist has nine steps." } as ChatEvent);
  said("01MSGLAUNCH2", "Can the checklist include the pricing page?", "c-launch", 18, sam);
  said("01MSGDESIGN1", "Let's settle the icon before anyone else sees it.", "c-design", 12);
  said("01MSGHIRING1", "Bo, two candidates for the support role are in.", "c-hiring", 8);
}
if (params.has("idsshown") && !thread(seed[0].id).some((e) => e.id === IDS_SHOWN_MESSAGE))
  // Not record(): that announces the line, and nothing answers an event until mockIPC below.
  localStorage.setItem(threadKey(seed[0].id), JSON.stringify([...thread(seed[0].id), { type: "sent", id: IDS_SHOWN_MESSAGE, at: Date.now() - 10 * 60_000, text: "Ship task-mb2 once PR 41 is merged.", to: seed[0].id, label: "AD" }]));
if (params.has("dms") && !thread("01SEEDLOCAL").some((e) => e.id === "01MSGDMPRIYA"))
  record("01SEEDLOCAL", { type: "sent", id: "01MSGDMPRIYA", at: Date.now() - 30 * 60_000, text: "I'll take the onboarding copy pass this afternoon.", to: "AP", label: "AP", author: { id: "m0", name: "Priya Nair", role: "guest" } } as ChatEvent);
if (params.has("personpanel") && !thread("01SEEDLOCAL").some((e) => e.id === "01MSGPANEL1")) {
  const priya = { id: "m0", name: "Priya Nair", role: "guest" as const };
  record("01SEEDLOCAL", { type: "sent", id: "01MSGPANEL1", at: Date.now() - 20 * 60_000, text: "Draft the welcome email for new teams.", to: "AP", label: "AP", author: priya } as ChatEvent);
  record("01SEEDLOCAL", { type: "reply", id: "01MSGPANEL1", at: Date.now() - 15 * 60_000, file: "01MSGPANEL1.md", seq: null, is_final: true, text: `Should it go out from your address or the team's?\n${NEEDS_ANSWER_MARKER}` } as ChatEvent);
}
/** Post `text` in the project's chat unasked, as an outbox file does: it names no channel, so it is in General. */
(window as unknown as { __agentPosts?: (project: string, text: string) => string }).__agentPosts = (project, text) => {
  const id = `01POST${Date.now()}`;
  record(project, { type: "posted", id, at: Date.now(), file: `${id}.md`, text, by_concierge: true } as ChatEvent);
  return id;
};
/** `value` as it arrives over Tauri's IPC, as JSON, so its size costs what it would; each
 *  answer's size is kept in `window.__chatBytes` for benchmarks. */
function wire<T>(cmd: string, value: T): T {
  const json = JSON.stringify(value);
  ((window as unknown as { __chatBytes?: { cmd: string; bytes: number }[] }).__chatBytes ??= []).push({ cmd, bytes: json.length });
  return JSON.parse(json) as T;
}
const IMAGE_LINE = /^!\[([^\]\n]*)\]\((data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2})\)$/;
/** A PNG, GIF or JPEG's size from its header, as chat.rs's `image_size` reads it. */
function headerSize(data: string): string {
  const b = atob(data.slice(data.indexOf(",") + 1));
  const at = (i: number) => b.charCodeAt(i);
  const be16 = (i: number) => (at(i) << 8) | at(i + 1);
  if (b.startsWith("\x89PNG")) return `.${(be16(16) << 16) | be16(18)}.${(be16(20) << 16) | be16(22)}`;
  if (b.startsWith("GIF8")) return `.${at(6) | (at(7) << 8)}.${at(8) | (at(9) << 8)}`;
  if (at(0) === 0xff && at(1) === 0xd8) {
    for (let pos = 2; pos + 9 <= b.length && at(pos) === 0xff;) {
      const m = at(pos + 1);
      if (m === 0xff) pos++;
      else if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return `.${be16(pos + 7)}.${be16(pos + 5)}`;
      else if (m === 0xd9 || m === 0xda) break;
      else pos += 2 + be16(pos + 2);
    }
  }
  return "";
}
/** Where an event is in the thread, for an image's reference: its index, or the `line` it was
 *  seeded with. The app's own thread file only grows, so a place there never changes; a check that
 *  puts an event in the middle seeds each with its line. */
const lineOf = (e: ChatEvent, at: number) => (e as { line?: number }).line ?? at;
/** The events at `from` on in thread `id` as the window gets them: each image a reference
 *  (`yoke-image:<thread>.<index>.<n>.<length>[.<width>.<height>]`), as chat.rs's
 *  `refer_images` sends them. */
function referImages(id: string, events: ChatEvent[], from = 0): ChatEvent[] {
  return events.map((e, i) => {
    let n = 0;
    const refer = (text: string) => text.split("\n").map((line) => {
      const m = IMAGE_LINE.exec(line.trim());
      return m ? `![${m[1]}](yoke-image:${id}.${lineOf(e, from + i)}.${n++}.${m[2].length}${headerSize(m[2])})` : line;
    }).join("\n");
    const x = { ...e } as ChatEvent & { text?: string; context?: string };
    if (typeof x.text === "string") x.text = refer(x.text);
    if (typeof x.context === "string") x.context = refer(x.context);
    return x;
  });
}
/** The data URL a reference stands for. */
function referredImage(reference: string): string {
  const [id, at, n] = reference.replace(/^yoke-image:/, "").split(".");
  const e = thread(id).find((e, i) => lineOf(e, i) === Number(at)) as (ChatEvent & { text?: string; context?: string }) | undefined;
  const images = [e?.text, e?.context].flatMap((t) => (t ?? "").split("\n").map((l) => IMAGE_LINE.exec(l.trim())?.[2]).filter((d): d is string => !!d));
  const data = images[Number(n)];
  if (!data) throw { kind: "not_found", message: "That image is no longer in this thread." };
  return data;
}
/** A poll's answer as the backend sends it: what followed cursor `since` (here an index into
 *  the thread). */
// `?frontline`: how each message the front line took stands (as live_line.rs), by project.
const frontLines = new Map<string, HandoffLine[]>();
const frontLine = {
  /** Message `id` stands at `line`; none once it is answered. */
  stands(project: string, id: string, line: Omit<HandoffLine, "id" | "ask"> & { ask?: boolean } | null) {
    const others = (frontLines.get(project) ?? []).filter((l) => l.id !== id);
    frontLines.set(project, line ? [...others, { id, ask: false, ...line }] : others);
    void emit("thread-changed", project);
  },
  writes: (project: string, id: string, text: string | null) => void emit("front-line-text", { thread: project, id, text }),
  /** The whole reply; `ends` when no agent is to answer after it. */
  replies: (project: string, id: string, text: string, ends = false) => record(project, { type: "reply", id, at: Date.now(), file: `front-${id}`, seq: null, is_final: ends, text }),
};
(window as unknown as { __frontLine: typeof frontLine }).__frontLine = frontLine;
async function runFrontLine(project: string, id: string) {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const words = "I'm passing the slow sidebar to a researcher now. If you know when it started, tell me and I'll add it.".split(" ");
  await wait(900);
  for (let n = 1; n <= words.length; n++) {
    frontLine.writes(project, id, words.slice(0, n).join(" "));
    await wait(60);
  }
  frontLine.replies(project, id, words.join(" "));
  const to = "researcher-1";
  frontLine.stands(project, id, { stage: "sent", to, since: Date.now() });
  await wait(2500);
  frontLine.stands(project, id, { stage: "picked_up", to, at: Date.now(), since: Date.now() });
}
function polled(cmd: string, id: string, events: ChatEvent[], since: unknown) {
  const from = typeof since === "number" && since <= events.length ? since : null;
  return wire(cmd, { events: referImages(id, events.slice(from ?? 0), from ?? 0), errors: [], handoffs: guestIn(id) ? [] : frontLines.get(id) ?? [], cursor: events.length, full: from === null });
}
// `?agentcontrols`: outgoing transport requests, persisted across preview reloads.
const agentReceipt = (id: string) => `yoke-mock-agent-receipt-${id}`;
if (params.has("agentcontrols") && !thread(seed[0].id).some(e=>e.id==="01AGENTCONTROLUNCERTAIN")) {
  const project=seed[0].id;
  for(const [id,text] of [["01AGENTCONTROLUNCERTAIN","@AP check the mobile layout before merging"],["01AGENTCONTROLOPEN","@AP review the navigation changes"]]) {
    record(project,{type:"agent_chat",id,at:Date.now()-60000,from:{name:"AD",project},to:{name:"AP",project:seed[1].id,mac:"Sunroom iMac"},text,file:`${id}.md`,request_hash:"mock-request"});
  }
  localStorage.setItem(agentReceipt("01AGENTCONTROLOPEN"),"true");
}
function agentRequests(id: string): AgentRequestState[] {
  const events=thread(id);
  return events.filter(e=>e.type==="agent_chat"&&e.request_hash&&e.from.project===id&&!e.reply_to).map(e=>{
    if(e.type!=="agent_chat")throw Error("not an agent request");
    const finished=events.some(r=>r.type==="agent_chat"&&r.reply_to===e.id&&r.is_final);
    const cancelled=events.some(r=>r.type==="cancelled"&&r.id===e.id);
    const resent=events.find(r=>r.type==="agent_chat"&&r.resend_of===e.id);
    const state:AgentRequestState["state"]=finished?"finished":cancelled?"cancel_requested":localStorage.getItem(agentReceipt(e.id))==="true"?"open":"uncertain";
    const active=state==="open"||state==="uncertain";
    return {id:e.id,state,can_cancel:active,can_resend:state==="uncertain"&&!resent,can_poll:active,resend_id:resent?.id??null};
  });
}
/** A poll's answer with the host's request controls, as `chat_poll` and `chat_agent_action` send it. */
const agentSnapshot = (cmd: string, id: string, events: ChatEvent[], since?: unknown) => ({ ...polled(cmd, id, events, since), agent_requests: agentRequests(id) });
// `?remote-recovery`: a fake remote permission recovery, with no network calls.
if (params.has("remote-recovery") && !thread(seed[0].id).some((e) => e.id === "01RECOVERYDONE")) {
  const at = Date.now() - 60_000;
  const from = { name: "Yoke", project: seed[0].id };
  const to = { name: "AP · Fake worker", project: seed[1].id };
  record(seed[0].id, { type: "posted", id: "01RECOVERYPREVIEW", at, file: "remote-preview.md", text: "Browser preview · fake remote only. No Mac contacted." });
  for (const [i, text] of [
    "AP is waiting on a permission prompt on Fake worker. Checking the refusal option.",
    "Sent Escape to decline the permission request. Yoke sent no approval key.",
    "The permission prompt cleared after Escape.",
    "Message queued for AP: Continue with the fake fixture; leave the protected file alone.",
  ].entries()) record(seed[0].id, { type: "agent_chat", id: i === 3 ? "01RECOVERYDONE" : `01RECOVERY${i}`, at: at + (i + 1) * 1000, from, to, text });
}

// `?agentactivity`: routine activity is collapsible; a marked permission question stays visible.
if (params.has("agentactivity") && !thread(seed[0].id).some((e) => e.id === "01ACTIVITYTICKET")) {
  const project = seed[0].id;
  const at = Date.now() - 8 * 60_000;
  const ad = { name: "AD", project };
  const cook = { name: "cx-v", project };
  const ap = { name: "AP", project: seed[1].id, mac: "Sunroom iMac" };
  const events: ChatEvent[] = [
    { type: "sent", id: "01ACTIVITYHUMAN", at, to: project, label: "AD", text: "Keep me in the loop while the agents coordinate." },
    { type: "reply", id: "01ACTIVITYHUMAN", at: at + 30_000, file: "activity-ack.md", seq: null, is_final: true, text: "I’ll keep agent activity here. Anything that needs you will stay visible." },
    { type: "agent_chat", id: "01ACTIVITYTICKET", at: at + 60_000, from: ad, to: cook, activity: "ticket", text: "Build the Memory map out · task-n7hv\n\nKeep the source message beside each memory and verify the compact layout.\n\nDone when: the dev mock is verified and the change ships with tests." },
    { type: "agent_chat", id: "01ACTIVITYREPORT", at: at + 2 * 60_000, from: cook, to: ad, activity: "report", text: "Done · PR #350 · tests passed\n\nThe map and source message fit at desktop and compact widths. All tests passed." },
    { type: "agent_chat", id: "01ACTIVITYHIRE", at: at + 3 * 60_000, from: ad, to: { name: "cx-z", project }, activity: "hired", text: "Codex · project Yoke\n\nAdded to the project’s agent team with Codex." },
    { type: "agent_chat", id: "01ACTIVITYOUT", at: at + 4 * 60_000, from: ad, to: { name: "cx-old", project }, activity: "clocked_out", text: "Work complete\n\nThe agent finished its ticket and stopped." },
    { type: "agent_chat", id: "01ACTIVITYREMOTE", at: at + 5 * 60_000, from: ad, to: ap, text: "Verify relay delivery across both Macs\n\nKeep your replies in this project chat." },
    { type: "agent_chat", id: "01ACTIVITYNEEDS", at: at + 6 * 60_000, from: ap, to: ad, text: "<!-- yoke:needs-answer -->\nAP is waiting on a permission prompt on Sunroom iMac. Review the request on that Mac to let it continue." },
  ];
  for (const e of events) record(project, e);
}

// `?notpickedup`: Yoke's notes on a message and an agent's request that nobody has picked up. Only
// the message's needs the person.
if (params.has("notpickedup") && !thread(seed[0].id).some((e) => e.id === "01NOTPICKEDUP")) {
  const project = seed[0].id;
  const at = Date.now() - 6 * 60_000;
  const note = (about: string, to: string, text: string): ChatEvent => ({ type: "agent_chat", id: `not-picked-up-${about}`, at: at + 5 * 60_000, from: { name: "Yoke", project }, to: { name: to, project }, reply_to: about, is_final: false, text });
  const events: ChatEvent[] = [
    { type: "agent_chat", id: "01NOTPICKEDUPASK", at, from: { name: "AD", project }, to: { name: "AP", project: seed[1].id }, text: "@AP Review the relay change before it merges", file: "ask.md", request_hash: "mock-request" },
    { type: "sent", id: "01NOTPICKEDUP", at, to: project, label: "AD", text: "Fix the login page, then list what changed" },
    note("01NOTPICKEDUPASK", "AD", "Can't tell whether AP picked up AD's request “@AP Review the relay change before it me…”. Check AP's live screen."),
    note("01NOTPICKEDUP", "you", "<!-- yoke:needs-answer -->\nNot picked up: AD is paused, so it isn't working on your message “Fix the login page, then list what chang…”. Check AD's live screen."),
  ];
  for (const e of events) record(project, e);
}

// `?lifecycle`: source-backed history survives after the short-lived agent is gone.
if (params.has("lifecycle") && !thread(seed[0].id).some((e) => e.id === "01SOURCESTART")) {
  const project = seed[0].id;
  const from = { name: "Yoke", project };
  const to = { name: "flash", project };
  const at = Date.now() - 60_000;
  record(project, { type: "agent_chat", id: "01SOURCESTART", at, from, to, activity: "hired", observed: false, text: "This agent was added to the project roster.\n\nRecorded by the swarm runtime at the time of the change. The requester was not recorded." });
  record(project, { type: "agent_chat", id: "01SOURCESTOP", at: at + 1000, from, to, activity: "clocked_out", observed: false, text: "This agent was removed from the project roster.\n\nRecorded by the swarm runtime at the time of the change. The requester was not recorded." });
}

// `?agentchats`: both directions of an agent exchange among human-facing messages.
if (params.has("agentchats") && !thread(seed[0].id).some((e) => e.type === "agent_chat")) {
  const project = seed[0].id;
  const at = Date.now() - 5 * 60_000;
  const ad = { name: "AD", project };
  const ap = { name: "AP", project: seed[1].id };
  const events: ChatEvent[] = [
    { type: "sent", id: "01AGENTHUMAN", at, to: project, label: "AD", text: "Please coordinate the relay work with AP." },
    { type: "reply", id: "01AGENTHUMAN", at: at + 60_000, file: "agent-chat-ack.md", seq: null, is_final: true, text: "I’ll coordinate here so you can follow along." },
    { type: "agent_chat", id: "01AGENTOUT", at: at + 2 * 60_000, from: ad, to: ap, text: "Can you verify the relay on the Sunroom iMac? Keep replies in this project chat." },
    { type: "agent_chat", id: "01AGENTBACK", at: at + 3 * 60_000, from: ap, to: ad, text: "On it. I’ll check delivery across both Macs and report the result here." },
    { type: "posted", id: "01AGENTUPDATE", at: at + 4 * 60_000, file: "agent-chat-update.md", text: "AP is checking delivery. I’ll bring you the result." },
  ];
  for (const e of events) record(project, e);
}
// `?agentpaused`: AD and AP traded six thread posts with no word from the person, so Yoke holds the
// next and says so in the chat.
if (params.has("agentpaused") && !thread(seed[0].id).some((e) => e.id === "01AGENTPAUSED")) {
  const project = seed[0].id;
  const at = Date.now() - 10 * 60_000;
  const ad = { name: "AD", project };
  const ap = { name: "AP", project: seed[1].id };
  const said = ["@AP can you take the relay check?", "@AD yes, after the build.", "@AP the build is green.", "@AD relay looks slow on the iMac.", "@AP try the staging relay.", "@AD staging is slow too."];
  said.forEach((text, n) => record(project, { type: "agent_chat", id: `01AGENTLOOP${n}`, at: at + n * 60_000, from: n % 2 ? ap : ad, to: n % 2 ? ad : ap, text }));
  record(project, { type: "posted", id: "01AGENTPAUSED", at: at + 7 * 60_000, file: "agent-thread-paused-0a1b2c3d4e5f6071.md", text: "<!-- yoke:needs-answer -->\n**Agents paused, waiting for you.** They have posted 6 times in a row in their thread with no word from you. Write in the message box at the bottom of Chat and Yoke sends their next post." });
}
// `?agentnames`: one naming pool across runtimes, visible in chat and agent terminals.
if (params.has("agentnames") && !thread(seed[0].id).some((e) => e.id === "01NAMEDATLAS")) {
  const p = seed[0].id;
  const at = Date.now() - 120_000;
  record(p, { type: "sent", id: "01NAMEDATLAS", at, to: p, label: "Atlas", cook: "Atlas", text: "@Atlas make the map easier to scan." });
  record(p, { type: "reply", id: "01NAMEDATLAS", at: at + 30_000, file: "atlas.md", seq: null, is_final: true, text: "The map is ready for a look. Cedar is checking the tests." });
  record(p, { type: "sent", id: "01NAMEDCEDAR", at: at + 60_000, to: p, label: "Cedar", cook: "Cedar", text: "@Cedar check the compact layout and keyboard navigation." });
  record(p, { type: "reply", id: "01NAMEDCEDAR", at: at + 90_000, file: "cedar.md", seq: null, is_final: true, text: "Both checks passed. Finch is reviewing the change." });
}

/** What Sam's room holds when a Mac with projects of its own joins it: its host's thread and tasks. */
let tasksUnsent = params.has("unsent"), agentsUnsent = tasksUnsent;
Object.assign(window, { __sendTasks: () => { tasksUnsent = false; }, __sendAgents: () => { agentsUnsent = false; void emit("guest-changed", INVITED); } });
const invitedBeads = [
  { id: "launch-1", title: "Write the launch page", status: "in_progress", issue_type: "task", assignee: "app" },
  { id: "launch-2", title: "Pick a launch day", status: "open", issue_type: "task" },
  { id: "launch-3", title: "Draw the logo", status: "closed", issue_type: "task" },
];
function fillInvited() {
  if (thread(INVITED).length) return;
  const at = Date.now() - 10 * 60_000;
  record(INVITED, { type: "sent", id: "01INVITED", at, text: "Who is on the launch page?", to: INVITED, label: "AD" });
  record(INVITED, { type: "reply", id: "01INVITED", at: at + 60_000, file: "01INVITED.md", seq: null, is_final: true, text: "app is writing it now, as launch-1. The launch day, launch-2, is still open." });
}
if (joined.length) fillInvited();

// `?prompts=120`: the local project's thread starts with that many answered prompts, for the prompt rail.
const longThread = Number(params.get("prompts") ?? 0);
if (longThread && !thread(seed[0].id).length) {
  const start = Date.now() - longThread * 15 * 60_000;
  const asks = ["Add a dark mode toggle to Settings", "Why does the board flicker on refresh?", "Ship the voice composer behind a flag", "Write release notes for 0.1.3\nKeep them short\nOne line per fix", "Thanks", "Here is the crash log from this morning; read all of it before you change anything.\n\n" + "thread 'main' panicked at src/relay.rs:212: connection reset by peer\n".repeat(12)];
  const events: ChatEvent[] = Array.from({ length: longThread }, (_, i) => {
    const at = start + i * 15 * 60_000;
    const id = `01LONG${String(i).padStart(4, "0")}`;
    const text = `#${i + 1}: ${asks[i % asks.length]}`;
    const answer = i % 3 ? "Done." : "Done. Here is what changed:\n\n- one\n- two\n- three";
    return [
      { type: "sent", id, at, text, to: seed[0].id, label: "AD" },
      { type: "reply", id, at: at + 60_000, file: `${id}.md`, seq: null, is_final: true, text: answer },
    ] as ChatEvent[];
  }).flat();
  localStorage.setItem(threadKey(seed[0].id), JSON.stringify(events));
}

// `?hooli=1`: the local project's thread is Hooli's chat, where the Memory view's items came from.
if (hooli && !thread(seed[0].id).length) localStorage.setItem(threadKey(seed[0].id), JSON.stringify(hooliThread(seed[0].id)));

// `?posted`: the local project's Concierge posts unasked, as from its outbox.
if (params.has("posted") && !thread(seed[0].id).some((e) => e.type === "posted")) {
  const text = "**Research finished:** the relay holds 500 frames or 24 h per room.\n\n- Guests away longer lose what scrolled out\n- Filed as yoke-r2x";
  record(seed[0].id, { type: "posted", id: "01POSTED", at: Date.now(), file: "relay-research.md", text });
}

// `?asks`: a Concierge posts a question marked as needing an answer, so its project's square is
// amber until you write in its thread: Orchard's with `?shared` (Yoke's board is red), else Yoke's.
const asker = params.has("shared") ? SHARED : seed[0].id;
if (params.has("asks") && !thread(asker).some((e) => e.id === "01ASKS")) {
  const text = "<!-- yoke:needs-answer -->\nShould the relay keep frames for 24 h or 7 days? I recommend 24 h: less to store, and guests rarely stay away longer.";
  record(asker, { type: "posted", id: "01ASKS", at: Date.now(), file: "relay-retention.md", text });
}

if (params.has("shipped") && !thread("01SEEDLOCAL").some((e) => e.id === SHIPPED_ASK))
  record("01SEEDLOCAL", { type: "sent", id: SHIPPED_ASK, at: Date.now() - 26 * 3_600_000, text: "When I'm recording, pressing Escape should stop it.", to: "01SEEDLOCAL", label: "Concierge" } as ChatEvent);

// `?settled`: the Concierge asks a question, then a later post of its own marks it settled.
if (params.has("settled") && !thread(seed[0].id).some((e) => e.id === "01MA7K4A30SQ542A3WYBX82W3A")) {
  const now = Date.now();
  record(seed[0].id, { type: "posted", id: "01MA7K4A30SQ542A3WYBX82W3A", at: now - 120_000, file: "settled-ask.md", text: "<!-- yoke:needs-answer -->\nWhich should go first?\n\nA. The relay retention change\nB. The invite email copy\nC. The board paging" });
  record(seed[0].id, { type: "posted", id: "01MA7K4A30SQ542A3WYBX82W3B", at: now - 60_000, file: "settled-ask-done.md", text: "<!-- yoke:resolved msg-01MA7K4A30SQ542A3WYBX82W3A -->\nWithdrawn: the relay change already landed, so B and C go in that order." });
  // The same in the agents' own thread: AP asks AD, then settles it itself.
  const ap = { name: "AP", project: seed[0].id }, ad = { name: "AD", project: seed[0].id };
  record(seed[0].id, { type: "agent_chat", id: "01MA7K4A30SQ542A3WYBX82W3C", at: now - 90_000, from: ap, to: ad, text: "<!-- yoke:needs-answer -->\nShould I rebase the relay branch before review?" });
  record(seed[0].id, { type: "agent_chat", id: "01MA7K4A30SQ542A3WYBX82W3D", at: now - 30_000, from: ap, to: ad, text: "<!-- yoke:resolved msg-01MA7K4A30SQ542A3WYBX82W3C -->\nNo need: it merged cleanly." });
}

// `?filed`: an ask a bead cites though its reply names other beads only (two pills inline, a "Filed as" pill
// under it), then one nothing cites. With `?hooli=1`, one ask, which Hooli's srch-43 cites.
const FILED_ASK = hooli ? HOOLI_ASK : "01M9MAJBPEPKKS6V7RJBGMYF46";
if (params.has("filed") && !thread(seed[0].id).some((e) => e.id === FILED_ASK)) {
  const now = Date.now();
  const ask = (id: string, at: number, text: string, answer: string) => {
    record(seed[0].id, { type: "sent", id, at, text, to: seed[0].id, label: "AD" });
    record(seed[0].id, { type: "reply", id, at: at + 60_000, file: `${id}.md`, seq: null, is_final: true, text: answer });
  };
  if (hooli) ask(FILED_ASK, now - 120_000, "Test the freshness flag before tonight's rollout", "On it. I'll tell you when the tests pass.");
  else {
    ask(FILED_ASK, now - 600_000, "Stop recording when I stop talking", "On it, under yoke-7k2. The detector work is under way now, with the countdown next as yoke-7k2.6. The mock data is yoke-7k2.7, which waits on you.");
    ask("01M9MAJBPEPKKS6V7RJBGMYF47", now - 300_000, "Make the board load faster on big projects", "Done, the board pages now.");
  }
}

// `?models`: the Concierge's replies written on three models, one named only once `__nameModel()` is
// called, as the app names it a few seconds after the reply; and one whose model isn't known.
if (params.has("models") && !thread(seed[0].id).some((e) => e.id === "01MODELOPUS")) {
  const p = seed[0].id;
  const ask = (id: string, minutes: number, text: string, answer: string, model?: string) => {
    const at = Date.now() - minutes * 60_000;
    record(p, { type: "sent", id, at, text, to: p, label: "AD" });
    record(p, { type: "reply", id, at: at + 20_000, file: `${id}.md`, seq: null, is_final: true, text: answer });
    if (model) record(p, { type: "model", id, at: at + 20_000, file: `${id}.md`, model });
  };
  ask("01MODELNONE", 9, "Is the build green?", "Yes, every check passed.");
  ask("01MODELOPUS", 7, "Who has the export task?", "Otter has it.", "claude-opus-5-5");
  ask("01MODELCODEX", 5, "Can you check the copy?", "I checked it. Two words changed.", "gpt-6.1-sol");
  ask("01MODELLATE", 3, "What's next?", "The import screen is next.");
  (window as unknown as { __nameModel: () => void }).__nameModel = () =>
    record(p, { type: "model", id: "01MODELLATE", at: Date.now(), file: "01MODELLATE.md", model: "claude-fable-5-2" });
}

// `?media`: a reply carries its pictures in the same Markdown stored by the backend.
if (params.has("media") && !thread(seed[0].id).some((e) => e.id === "01MEDIA")) {
  const id = "01MEDIA";
  record(seed[0].id, { type: "sent", id, at: Date.now() - 1000, text: "Show me the options for yoke-7k2.4", to: seed[0].id, label: "AD" });
  const text = `**Choose a look** for yoke-7k2.4. I recommend A.\n\n![Option A](${mockThumb(640)})`;
  record(seed[0].id, { type: "reply", id, at: Date.now(), file: `${id}.md`, seq: null, is_final: true, text });
  record(seed[0].id, { type: "reply", id, at: Date.now() + 1, file: `${id}.1.md`, seq: 1, is_final: false, text: `Another option, from the same chat.\n\n![Option B](${mockThumb(480)})` });
  record(seed[0].id, { type: "posted", id: "01M9MAJBPEPKKS6V7RJBGMYF46", at: Date.now() + 2, file: "evidence.md", text: `Evidence from the task's cited chat.\n\n![Evidence](${mockThumb(320)})` });
}

// `?taskrefs`: a reply naming tasks in backticks alone (pills), in commands and ones it doesn't have (code).
if (params.has("taskrefs") && !thread(seed[0].id).some((e) => e.id === "01TASKREFS")) {
  const id = "01TASKREFS", at = Date.now() - 60_000, p = seed[0].id;
  record(p, { type: "sent", id, at, text: "Where are the voice tasks?", to: p, label: "AD" });
  record(p, { type: "reply", id, at: at + 30_000, file: `${id}.md`, seq: null, is_final: true, text: "I claimed `task-7k2.4` under `yoke-7k2`.\n\n- **`yoke-7k2.6`** is next\n- `task-7k2.5` waits on it\n\nTo read one, run `bd show yoke-7k2.4`. I found no `task-nope`.\n\n```\nbd show yoke-7k2.4\n```" });
}

// `?reactions`: cheap acks: an agent's ✅ on your message, and 👍 from it and you on its reply.
if (params.has("reactions") && !thread(seed[0].id).some((e) => e.id === "01REACT")) {
  const id = "01REACT", at = Date.now() - 90_000, p = seed[0].id;
  const agent = { name: "atlas", role: "agent" as const };
  record(p, { type: "sent", id, at, text: "Merge the board paging fix once CI is green.", to: p, label: "AD" });
  record(p, { type: "reply", id, at: at + 30_000, file: `${id}.md`, seq: null, is_final: true, text: "Merged. The board pages on big projects now." });
  record(p, { type: "reaction", id: "01REACTA", at: at + 5_000, target: `message|${id}`, emoji: "✅", on: true, author: agent });
  record(p, { type: "reaction", id: "01REACTB", at: at + 40_000, target: `reply|${id}|${id}.md`, emoji: "👍", on: true, author: agent });
  record(p, { type: "reaction", id: "01REACTC", at: at + 50_000, target: `reply|${id}|${id}.md`, emoji: "👍", on: true });
}

// `?prs`: PR references in sent/reply prose and task details, with all three states.
if (params.has("prs") && !thread(seed[0].id).some(e => e.id === "01PRS")) {
  const at = Date.now() - 60_000;
  record(seed[0].id, { type: "sent", id: "01PRS", at, text: "Review PR #326, yoke-site#58 and yoke-is/yoke#327.", to: seed[0].id, label: "AD" });
  record(seed[0].id, { type: "reply", id: "01PRS", at: at + 1000, file: "prs.md", seq: null, is_final: true, text: "PR #326 is ready. Also PRs #327 and #328, [review](https://github.com/yoke-is/yoke/pull/329). Code stays literal: `PR #330`." });
}

// `?bareprs`: an agent's reply that names pull requests by number alone, as agents write them.
if (params.has("bareprs") && !thread(seed[0].id).some(e => e.id === "01BAREPRS")) {
  const at = Date.now() - 60_000;
  record(seed[0].id, { type: "sent", id: "01BAREPRS", at, text: "What's left on Noor's two PRs?", to: seed[0].id, label: "AD" });
  record(seed[0].id, { type: "reply", id: "01BAREPRS", at: at + 1000, file: "bareprs.md", seq: null, is_final: true, text: "Both need a merge with main:\n\n- **#1062** Someone who stopped waiting to join no longer shows as waiting\n- **#1247** waits on review\n\nStep #12 of the plan stays text." });
}

// `?replymentions` (with `members=N`): an agent writes people's names as it reads them.
if (params.has("replymentions") && !thread(seed[0].id).some((e) => e.id === "01REPLYMENTIONS")) {
  const at = Date.now() - 60_000;
  record(seed[0].id, { type: "sent", id: "01REPLYMENTIONS", at, text: "Who can check the launch copy?", to: seed[0].id, label: "AD" });
  record(seed[0].id, { type: "reply", id: "01REPLYMENTIONS", at: at + 1000, file: "replymentions.md", seq: null, is_final: true, text: "@Sam Ortiz can check the copy, and @Priya has the screenshots. I asked @reviewer to run the tests." });
}

// `?arci`: a reply that addresses people with all four ARCI letters.
if (params.has("arci") && !thread(seed[0].id).some((e) => e.id === "01ARCI")) {
  const at = Date.now() - 60_000;
  record(seed[0].id, { type: "sent", id: "01ARCI", at, text: "Who has the voice composer?", to: seed[0].id, label: "AD" });
  record(seed[0].id, { type: "reply", id: "01ARCI", at: at + 1000, file: "arci.md", seq: null, is_final: true, text: "[A] @Ana owns the voice composer and [R] @eng1 is building it. [C] @ops, were you aware the mic prompt moved? [I] @app, it lands today." });
}

// `?mentioned` (with `?people&relay=up&signedin`): Priya, admitted to the first room, @-mentions the
// signed-in host, Ana, twice; the rail shows a blue mark for each until Ana opens it.
if (params.has("mentioned") && !thread(seed[0].id).some((e) => e.id === "01MENTION1")) {
  const at = Date.now() - 5 * 60_000;
  const priya = { id: "m0", name: "Priya Nair", role: "guest" as const };
  record(seed[0].id, { type: "sent", id: "01MENTION1", at, text: "@Ana can you check the pricing copy before Friday?", to: seed[0].id, label: "AD", author: priya });
  record(seed[0].id, { type: "sent", id: "01MENTION0", at: at + 30_000, text: "The onboarding screens look good to me.", to: seed[0].id, label: "AD", author: priya });
  record(seed[0].id, { type: "sent", id: "01MENTION2", at: at + 60_000, text: "@Ana the launch date moved, see the new plan.", to: seed[0].id, label: "AD", author: priya });
}
// `__mentionNow(text)`, with `?mentioned`: Priya sends another message now, for a check to see it arrive.
if (params.has("mentioned")) (window as unknown as { __mentionNow: (text: string) => void }).__mentionNow = (text) => {
  record(seed[0].id, { type: "sent", id: `01MENTIONNOW${Date.now()}`, at: Date.now(), text, to: seed[0].id, label: "AD", author: { id: "m0", name: "Priya Nair", role: "guest" } });
};

// `?asked`: task-7k2.6 was filed from the host's chat message, so its Accountable defaults to the host
// "asked in chat".
if (params.has("asked") && !thread(seed[0].id).some((e) => e.id === "01ASKED")) {
  record(seed[0].id, { type: "sent", id: "01ASKED", at: Date.now() - 120_000, text: "Scale the countdown with how sure the transcript is.", to: seed[0].id, label: "AD" });
  const b = SAMPLE_BEADS.find((x) => x.id === "yoke-7k2.6");
  if (b) b.description = "Filed from msg-01ASKED.";
}

// `?onereading`: Priya asked for one thing, the host later asked for another, and the Concierge labelled
// task-7k2.6 one-reading: its card shows both asks. A second card, on task-7k2.4, names a message this
// chat doesn't have, and that task isn't held.
if (params.has("onereading")) {
  const b = SAMPLE_BEADS.find((x) => x.id === "yoke-7k2.6") as { labels: string[] } | undefined;
  if (b && !b.labels.includes("one-reading")) b.labels.push("one-reading");
}
if (params.has("onereading") && !thread(seed[0].id).some((e) => e.id === "01MA2R7PVQZH4EQDN36ZJBBQ8H")) {
  const at = Date.now() - 3 * 86_400_000;
  const priya = { id: "m0", name: "Priya Nair", role: "guest" as const };
  record(seed[0].id, { type: "sent", id: "01MA2R7PVQZH4EQDN36ZJBBQ8H", at, text: "Make the countdown shorter when the transcript is confident, so quick notes send fast.", to: seed[0].id, label: "AD", author: priya });
  record(seed[0].id, { type: "reply", id: "01MA2R7PVQZH4EQDN36ZJBBQ8H", at: at + 60_000, file: "a.md", seq: null, is_final: true, text: "Filed as yoke-7k2.6." });
  const now = Date.now() - 20 * 60_000;
  record(seed[0].id, { type: "sent", id: "01MA2R7PVQZH4EQDN36ZJBBQ8J", at: now, text: "Keep the countdown a fixed 3 seconds. A changing countdown is confusing.", to: seed[0].id, label: "AD" });
  record(seed[0].id, { type: "reply", id: "01MA2R7PVQZH4EQDN36ZJBBQ8J", at: now + 60_000, file: "b.md", seq: null, is_final: true, text: "<!-- yoke:one-reading bead=task-7k2.6 a=msg-01MA2R7PVQZH4EQDN36ZJBBQ8H b=msg-01MA2R7PVQZH4EQDN36ZJBBQ8J -->\nThese two asks pull task-7k2.6 opposite ways, so I've held it.\n\nProposed reading: keep 3 seconds as the default, and shorten it to 1.5 seconds only when the transcript is confident. I recommend Agree: it keeps the countdown predictable and still lets quick notes send fast." });
  record(seed[0].id, { type: "posted", id: "01MA2R7PVQZH4EQDN36ZJBBQ8K", at: now + 120_000, file: "c.md", text: "<!-- yoke:one-reading bead=task-7k2.4 a=msg-01MA2R7PVQZH4EQDN36ZJBBQ8H b=msg-01M9MAJBPEPKKS6V7RJBGMYF00 -->\nThe speech detector may also conflict with an older ask.\n\nProposed reading: detect pauses of 2 seconds or more. I recommend Keep both if the older ask was about something else." });
}

// `?meet`: Priya and the host settle on a time, and the Concierge suggests it for their calendars; a
// second suggestion names a day that doesn't exist.
if (params.has("meet") && !thread(seed[0].id).some((e) => e.id === "01MA2R7PVQZH4EQDN36ZJBBQ9A")) {
  const at = Date.UTC(2026, 11, 29, 18);
  const say = (id: string, minutes: number, text: string, author?: { id: string; name: string; role: "guest" }) =>
    record(seed[0].id, { type: "sent", id, at: at + minutes * 60_000, text, to: seed[0].id, label: "AD", ...(author ? { author } : {}) });
  say("01MA2R7PVQZH4EQDN36ZJBBQ99", 0, "This was great. Let's talk tomorrow at three?", { id: "m0", name: "Priya Nair", role: "guest" });
  say("01MA2R7PVQZH4EQDN36ZJBBQ9A", 1, "Yes, three works.");
  record(seed[0].id, { type: "posted", id: "01MA2R7PVQZH4EQDN36ZJBBQ9B", at: at + 120_000, file: "meet.md", text: "You settled on tomorrow, Wednesday, at 3:00 PM Pacific.\n\n<!-- yoke:meet start=2026-12-30T15:00 zone=America/Los_Angeles minutes=30 Talk again, about the book -->" });
  record(seed[0].id, { type: "posted", id: "01MA2R7PVQZH4EQDN36ZJBBQ9C", at: at + 180_000, file: "meet2.md", text: "And a check-in at the end of February.\n\n<!-- yoke:meet start=2027-02-30T15:00 zone=America/Los_Angeles minutes=30 Check-in -->" });
}

// `?code`: a Concierge post with inline code and a code block, as commands show in chat.
if (params.has("code") && !thread(seed[0].id).some((e) => e.id === "01CODE")) {
  const text = "Run `bd ready` to see what's next. To check a change before you push:\n\n```sh\nnpm ci\nnpm test\n```\n\nThen `git push -u origin HEAD`.";
  record(seed[0].id, { type: "posted", id: "01CODE", at: Date.now(), file: "code.md", text });
}

// `?doclinks`: a Concierge post that links to files by their paths, as agents write them.
if (params.has("doclinks") && !thread(seed[0].id).some((e) => e.id === "01DOCLINKS")) {
  const text = "The evaluation is written up in [autonomy-by-role-evaluation.md](/Users/ada/yoke/docs/autonomy-by-role-evaluation.md). An [older draft](docs/gone.md) and [the site](https://yoke.is) are there too, but not [this one](file:///etc/notes.md). The caps are set in [caps.ts:12](/Users/ada/yoke/src/caps.ts:12), and [step 3](docs/plan.md:40) of the plan uses them.";
  record(seed[0].id, { type: "posted", id: "01DOCLINKS", at: Date.now(), file: "doclinks.md", text });
}

/** A check sets this to keep agents at "Looking into it." until it has seen that: the app polls every
 *  4 s, so it can otherwise first ask once the answer is due too. */
const holdAnswers = window as unknown as { __yokeHoldAnswers?: boolean };

function due(id: string): ChatEvent[] {
  const out = thread(id);
  if (silent || params.has("frontline") || heldThreads.has(id)) return out;
  for (const e of out) {
    if (e.type !== "sent" || out.some((c) => c.type === "cancelled" && c.id === e.id)) continue;
    const age = Date.now() - e.at;
    const has = (file: string) => out.some((r) => r.type === "reply" && r.file === file);
    if (age > 2000 && !has(`${e.id}.1.md`)) record(id, { type: "reply", id: e.id, at: Date.now(), file: `${e.id}.1.md`, seq: 1, is_final: false, text: "Looking into it." });
    if (age > 5000 && !holdAnswers.__yokeHoldAnswers && !has(`${e.id}.md`)) record(id, { type: "reply", id: e.id, at: Date.now(), file: `${e.id}.md`, seq: null, is_final: true, text: /^\s*@help\b/i.test(e.text) ? MOCK_HELP : `${e.label} here. You said: “${e.text}”\n\n${e.context ? mockAbout(e.context) : "Second paragraph."}` });
  }
  return thread(id);
}

// Help's answer, as a Concierge on the Help preamble writes it: an answer, then a ticket block.
const MOCK_HELP = "The docs say a project shows **offline** when Yoke can't run `kitchen status` there. Yours answers from the terminal, so this looks like a Yoke bug, worth a ticket.\n\n<!-- yoke:ticket\nsubject: Project shows offline while its kitchen runs\nsummary: Since 0.1.3 the Yoke project shows offline in the sidebar, while kitchen status in the project folder answers normally. Restarting Yoke didn't help.\n-->\n\nAnything else I can look at?";

// A canned answer to a drag-to-chat message, built from its context block the
// way a sous would read it: one JSON element per line.
function mockAbout(block: string): string {
  const items = block.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>);
  const bead = items.find((c) => c.kind === "bead");
  if (bead) return `(mock) That's ${bead.id}, “${bead.title}”, in ${bead.column}${bead.epic ? ` under the epic “${bead.epic}”` : ""}.`;
  const control = items.find((c) => c.kind === "control");
  if (control) return `(mock) You selected the control “${control.purpose}”. To add a project, click it, choose the folder and its kitchen.`;
  return `(mock) You selected ${items.length} element(s): ${items.map((c) => c.kind).join(", ")}.`;
}

/** Every ticket body the mock "sent", message text after the preamble, for headless checks. */
const tickets: { to: string; body: string; cook?: string }[] = [];
let sentMessageCount = 0;
(window as unknown as { __yokeTickets: typeof tickets }).__yokeTickets = tickets;

// `?mode=fresh`: a first run, with no projects until Host setup opens one. Its projects stay in
// this page, so a first run and the default mock's saved projects never mix.
let firstRun: Project[] | null = params.get("mode") === "fresh" ? [] : null;
const load = (): Project[] => firstRun ?? JSON.parse(localStorage.getItem(KEY) ?? "null") ?? seed;
/** Projects added in the mock start as a new swarm would: its Concierge and no tasks. */
const added = (id: unknown) => typeof id === "string" && id.startsWith("01MOCK");
/** Host setup steps installed so far; on a first run, none. */
const setupDone = new Set(params.get("mode") === "fresh" ? [] : ["kitchen", "bd", "claude", "tmux", "sign_in"]);
let setupFails = params.has("setup-fail");
/** A Mac without what agents run in, as `cant_run_agents` in bridge.rs: a project made there has none. */
const agentless = (host: string) => host === "local" && ["kitchen", "claude", "tmux"].some((t) => !setupDone.has(t));
const save = (p: Project[]) => (firstRun ? (firstRun = p) : localStorage.setItem(KEY, JSON.stringify(p)));
const find = (id: unknown) => load().find((p) => p.id === id) ?? (id === INVITED || id === SECOND ? { ...seed[0], id } : undefined);
// The joined project borrows seed[0]'s fields (find), but its swarm is on the host's Mac: agents
// added there never join this Mac's own swarm.
const swarmOf = (p: Project | undefined) => !p ? "" : p.id === INVITED || p.id === SECOND ? "invited" : JSON.stringify([p.kitchen.host, p.kitchen.name]);

// `?voice=1`: a build with voice; the mic replays dev/voice-events.json (see dev/voice.ts).
// `?voice=denied`: the mic fails to start, as when access was refused.
// `?voice=notyou`: every judged segment scores as someone else's voice, so Speak holds it.
// `?voice=unchecked`: a voice is enrolled but the check fails, so Speak holds every segment.
const VOICEPRINT_KEY = "yoke-mock-voiceprint";
const voice = params.has("voice");
let voiceTimers: number[] = [];
// The recording is one utterance: a mic reopened later hears silence.
let replayed = false;

// Read-aloud: the Mac's speech engine, simulated. Each word of an utterance is reported every
// 250 ms, then it ends. `window.__tts` records what was spoken and charged.
let ttsTimers: number[] = [];
const ttsLog: unknown[][] = ((window as unknown as { __tts: unknown[][] }).__tts = []);
function ttsMock(cmd: string, a: Record<string, unknown>) {
  ttsLog.push([cmd, a]);
  const stopAll = () => { ttsTimers.forEach(clearTimeout); ttsTimers = []; };
  switch (cmd) {
    // Read-aloud: one credit per started 1,000 spoken characters, debited from the mock balance.
    case "tts_charge": {
      if (localStorage.getItem("yoke-mock-ai") === "off") return { status: "ai_off" };
      if (params.has("credits-unavailable")) return { status: "unavailable" };
      if (Number(a.chars) > 100_000) return { status: "too_long" };
      const balance = Number(localStorage.getItem("yoke-mock-credit-units") ?? (Number(params.get("credits") ?? 100) * 1_000_000));
      const cost = Math.max(1, Math.ceil(Number(a.chars) / 1000)) * 1_000_000;
      if (balance < cost) return { status: "no_credits" };
      localStorage.setItem("yoke-mock-credit-units", String(balance - cost));
      return { status: "ok", balance_units: balance - cost };
    }
    case "tts_speak": {
      stopAll();
      const id = String(a.id);
      const words = [...String(a.text).matchAll(/\S+/g)];
      ttsTimers = words.map((m, i) => window.setTimeout(() => void emit("tts_word", { id, start: m.index, len: m[0].length }), i * 250));
      ttsTimers.push(window.setTimeout(() => void emit("tts_done", { id }), words.length * 250));
      return null;
    }
    case "tts_stop":
      stopAll();
      return null;
    case "tts_preview":
      stopAll();
      if (localStorage.getItem("yoke-mock-ai") === "off") throw { kind: "ai_off", message: "AI Enabled is off on this Mac." };
      return null;
    case "tts_natural_preference": {
      const key = "yoke-mock-natural-voice";
      if (typeof a.on === "boolean") localStorage.setItem(key, a.on ? "on" : "off");
      return localStorage.getItem(key) === "on";
    }
    case "tts_natural":
      return (window as Window & { __naturalSpeech?: (text: string) => unknown })
        .__naturalSpeech?.(String(a.text)) ?? { status: "fallback" };
    case "tts_voices":
      return [
        { id: "com.apple.voice.compact.en-US.Samantha", name: "Samantha", language: "en-US", quality: "default", gender: "female" },
        { id: "com.apple.voice.enhanced.en-US.Evan", name: "Evan", language: "en-US", quality: "enhanced", gender: "male" },
        { id: "com.apple.siri.natural.en-US.Aaron", name: "Aaron", language: "en-US", quality: "premium", gender: "male" },
        { id: "com.apple.voice.compact.en-GB.Daniel", name: "Daniel", language: "en-GB", quality: "default", gender: "male" },
        { id: "com.apple.voice.compact.en-AU.Karen", name: "Karen", language: "en-AU", quality: "default", gender: "female" },
        { id: "com.apple.voice.compact.fr-FR.Thomas", name: "Thomas", language: "fr-FR", quality: "default", gender: "male" },
      ];
  }
  throw new Error(`mock: unknown ${cmd}`);
}

mockIPC(async (cmd, args) => {
  if (cmd.startsWith("project_link")) return projectLinksMock(cmd, args as Record<string, string>, params.has("projectlinks") && guestIn((args as { project: string }).project) ? "admin" : params.get("projectlinks"), load());
  if (cmd === "item_share_members_apart") return params.has("itemsapart");
  if (cmd.startsWith("item_share_")) return itemShareMock(cmd, args);
  if (cmd.startsWith("stream_")) return streamMock(cmd, args, params.get("streamstops") === "hang", params.get("streamwho") === "lost", params.has("streamheld"));
  if (cmd === "item_shares_made_before") return madeBeforeMock(params.has("madebefore") ? load()[0].id : null, params.has("idsshown") ? load()[0].id : null);
  if (cmd === "worker_setup") {
    cmd = `worker_${(args as {action:string}).action}`;
    // `?worker-slow`: sign-in answers take 3 s, so a code typed meanwhile can be watched surviving
    // the redraw. `?worker-code-fail`: the Claude code exchange fails once, keeping the pasted code.
    if (params.has("worker-slow") && ["worker_status", "worker_login_code"].includes(cmd)) await new Promise(r => setTimeout(r, 3000));
    if (cmd === "worker_login_code" && params.has("worker-code-fail") && !workerCodeFailed) { workerCodeFailed = true; throw new Error("exchange failed"); }
  }
  const a = (args ?? {}) as Record<string, string>;
  // Held messages, as the host's app treats them with Hold off: Send and Discard take one,
  // Admit sends the member's, Remove drops them. The switch below answers the act itself.
  if (cmd === "room_act" && ["approve", "discard", "admit", "revoke"].includes(a.act) && !queuesHire(a)) {
    const r = rooms.get(a.id) as { held: { member: string; id: string }[] } | undefined;
    if (r) r.held = r.held.filter((x) => x.member !== a.member || (a.msg !== undefined && x.id !== a.msg));
  }
  const availability = availabilityMock(cmd, a);
  if (availability !== undefined) return availability;
  if (cmd.startsWith("tts_")) return ttsMock(cmd, args as Record<string, unknown>);
  if (voice && cmd.startsWith("voice_")) {
    switch (cmd) {
      case "voice_status":
        return { available: true, mic: "authorized", settings_link: false, model_ready: true, model_loaded: true, listening: false };
      case "voice_start":
        if (params.get("voice") === "denied") throw { kind: "mic-denied", message: "Microphone access was denied." };
        voiceTimers.forEach(clearTimeout);
        voiceTimers = replayed
          ? []
          : (voiceEvents as { t: number; type: string }[]).map((e) => {
              const judged = {
                notyou: { score: 0.12, matched: false },
                unchecked: { score: 0, matched: false, unchecked: "model" },
              }[params.get("voice") ?? ""];
              const ev = judged && e.type === "partial" ? { ...e, voice: judged } : e;
              return window.setTimeout(() => void emit("voice://event", ev), e.t);
            });
        replayed = true;
        return "MacBook Pro Microphone";
      case "voice_stop":
        voiceTimers.forEach(clearTimeout);
        voiceTimers = [];
        void emit("voice://event", { type: "final", text: "" });
        return "";
      case "voice_voiceprint":
        return JSON.parse(localStorage.getItem(VOICEPRINT_KEY) ?? "null");
      case "voice_enroll": {
        await new Promise((r) => setTimeout(r, 3000));
        const print = { enrolled_at: Math.floor(Date.now() / 1000) };
        localStorage.setItem(VOICEPRINT_KEY, JSON.stringify(print));
        return print;
      }
      case "voice_forget":
        localStorage.removeItem(VOICEPRINT_KEY);
        return null;
      default:
        return null;
    }
  }
  if (cmd === "agent_move_paused") {
    // `?movefail`: the core's plain-words refusal, as the banner shows it under the button.
    if (params.has("movefail")) throw { kind: "failed", message: "command failed: Yoke couldn't move the agent: the agent stays paused on \"This Mac's Claude login\": the new agent couldn't start (There's no folder /work/app on this Mac: choose another.)." };
    // The limit-paused agents resume on the other account, so they're no longer paused.
    limitMoved = true;
    lastMove = { at: Math.floor(Date.now() / 1000), project: "01SEEDLOCAL", cook: "app", from: "claude-default", from_label: "This Mac's Claude login", to: "01jwork", to_label: "work@example.com" };
    return [lastMove];
  }
  if (cmd === "agent_last_move") return {
    last: lastMove,
    held: movedBack || params.has("moveretry")
      ? load().flatMap((p) => status.agents.filter((x) => x.role !== "sous").map((x) => ({ project: p.id, cook: x.name, ...(movedBack ? {} : { retry_at: Math.floor(Date.now() / 1000) + 2400 }) })))
      : [],
    failures: params.get("moved") === "handoff" ? [{ at: Math.floor(Date.now() / 1000) - 60, detail: "The new agent couldn't start.", project: "01SEEDLOCAL", cook: "app" }] : [],
    switch_at: switchAt(),
    move_paused: localStorage.getItem(MOVE_PAUSED_KEY) === "true",
    kept: keptPaused(),
  };
  // ?assumedowners: Yoke took four agents added while nobody was signed in as the person's.
  if (cmd === "agent_owner_assumed") return params.has("assumedowners") && ownerClaim !== null
    ? [{ me: "user_mock", was: "this-mac:1-4", yours: ownerClaim, agents: ["hazel", "maple", "otter", "willow"].map((n) => ["01SEEDLOCAL", n]) }] : [];
  if (cmd === "agent_owner_claim") {
    ownerClaim = a.yours as unknown as boolean | null;
    return null;
  }
  if (cmd === "agent_keep_paused") {
    const rest = keptPaused().filter((k) => k.project !== a.project || k.cook !== a.cook);
    const next = a.keep ? [...rest, { project: a.project, cook: a.cook }] : rest;
    localStorage.setItem(KEPT_PAUSED_KEY, JSON.stringify(next.map((k) => [k.project, k.cook])));
    return a.keep;
  }
  // As limit_move::classify reads the sample swarm: everything but its own Claude agents stays.
  if (cmd === "agent_move_plan") {
    const project = load()[0]?.id ?? "01SEEDLOCAL";
    return status.agents.map((x) => {
      const backend = x.backend ?? "claude";
      const limitPaused = params.has("limitpause") && !limitMoved && x.role !== "sous";
      const how = x.role === "sous" ? "concierge"
        : backend !== "claude" ? "codex"
        : x.owner !== marlow ? "not_yours"
        : !limitPaused && !["idle", "busy"].includes(x.state) ? "not_running"
        : keptPaused().some((k) => k.project === project && k.cook === x.name) ? "kept"
        : movedBack ? "held"
        : "replaced";
      return { project, cook: x.name, account: x.account ?? `${backend}-default`, how };
    });
  }
  if (cmd === "agent_move_back") {
    // Back on the full account, so they pause on its limit again; the move is no longer offered.
    limitMoved = false;
    lastMove = null;
    movedBack = true;
    // The lead's move back is a request Kitchen finishes when the lead resumes on the account.
    return { state: a.cook === "sous" ? "lead_pending" : "moved" };
  }
  if (cmd === "agent_restart") {
    await new Promise((done) => setTimeout(done, 1500));
    if (held) Object.assign(held, { state: "idle", blocked: null });
    return { state: "back" };
  }
  if (cmd === "agent_retire") {
    if (status.agents.find((x) => x.name === a.cook)?.role === "sous") throw { kind: "invalid", message: "The Concierge can't be retired." };
    retired.add(a.cook);
    return null;
  }
  // The sample's idle agents stay on screen however long the page is open.
  if (cmd === "agent_retire_finished") return { state: "waiting" };
  if (cmd === "agent_brief" && remoteSample(a.id)) return remoteBrief;
  if ((cmd.startsWith("agent_") && cmd !== "agent_hire" && cmd !== "agent_models" && cmd !== "agent_thread_post") || cmd === "set_agent_alias" || cmd === "progress_pictures" || cmd === "room_pictures") {
    // As the host's app, which answers an Owner it let in and nobody else.
    if (cmd === "room_pictures" && !(guestIn(a.id) && params.get("access") === "owner")) throw { kind: "invalid", message: "Only an Admin the owner let in can see the agents' pictures." };
    return agentMock(cmd, a);
  }
  if (cmd.startsWith("terminal_")) return terminalMock(cmd, args as Record<string, unknown>);
  if (cmd.startsWith("library_")) {
    const guest = guestIn(a.id) ? { name: "Sam", access: guestView().access } : null;
    const carried = (file: string) => {
      const events = thread(a.id);
      const gone = new Set(events.flatMap((e) => (e.type === "cancelled" && e.deleted ? [e.id] : [])));
      return events.some((e) => e.type === "sent" && e.author?.role !== "guest" && !gone.has(e.id) && e.text.split("\n").some((l) => l.startsWith("- /") && l.endsWith(file)));
    };
    const library = params.get("library");
    const opts = { carried, demo: library === "demo" || library === "draft", draft: library === "draft", picture: () => mockThumb(320), pdfPage: () => mockPdfPage(0, 640), guest, priya: params.has("personpanel") };
    const available = () => !guest && sparkle().projects.includes(a.id) && localStorage.getItem("yoke-mock-ai") !== "off";
    if (cmd === "library_memory_available") return available();
    if (cmd === "library_make_memories") {
      if (!available()) throw { kind: "invalid", message: "Turn on AI and Memory for this project." };
      if (mockStop.stopped) throw { kind: "stopped", message: "Everything is stopped. Resume to find memories." };
      const items = libraryMock("library_list", a, opts) as LibraryItem[];
      const item = items.find((i) => i.id === a.item);
      if (!item || !isMemorySource(item)) {
        throw { kind: "invalid", message: "Choose a pasted note or a .txt, .md or .pdf file." };
      }
      if (a.expectedFile !== item.file) throw { kind: "invalid", message: "This item changed. Open it again to use its latest text." };
      const { data } = libraryMock("library_content", a, opts) as { data: string };
      let text: string;
      if (item.file && isMemoryPdfFile(item.file, item.size)) {
        // The mock simulates PDFKit only for the explicit browser fixture.
        if (data !== btoa("%PDF-1.4\n% Yoke mock: selectable text\n")) {
          throw { kind: "invalid", message: "This PDF has no selectable text." };
        }
        text = "Send the signed release checklist to the project owner.";
      } else {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
      }
      if (!isMemoryText(text)) throw { kind: "invalid", message: "Choose plain text with up to 8,000 characters." };
      const id = `library-moment-${item.id}-${item.file}`;
      const found = libraryFinds.get(a.id) ?? [];
      if (!found.some((moment) => moment.id === id)) {
        found.push({ id, kind: "memory", title: null, text: text.trim().split("\n")[0], speaker: { key: "person:AD", name: "AD" }, at: Date.now(), turn_ids: [], library_item: item.id });
        libraryFinds.set(a.id, found);
      }
      return 1;
    }
    return libraryMock(cmd, a, opts);
  }
  switch (cmd) {
    // Clerk sign-in: `?signedin=1` starts signed in; Sign in takes a second, as the browser would.
    // `?noteam`: the signed-in person is on no team (their sign-in carries no organization).
    // `?nosignin=1`: this build has no Clerk settings, so sign-in isn't available.
    // `?signincheck=fail`: the saved sign-in can't be checked (offline at launch), until Sign in.
    case "auth_person":
      if (params.get("signincheck") === "late" ? !("mockSignInReached" in window) : params.get("signincheck") === "fail" && !person) throw { kind: "unchecked", message: "Couldn't reach sign-in." };
      return person;
    case "auth_available":
      return !params.has("nosignin");
    case "auth_sign_in":
      await new Promise((r) => setTimeout(r, 1000));
      if (params.get("yokesignin") === "fail") throw { kind: "auth", message: "Sign-in didn't finish. Try again." };
      return (person = MOCK_PERSON);
    case "auth_sign_out":
      if (a.expectedUser && a.expectedUser !== person?.user_id) throw { kind: "account", message: "A different account is signed in now. Close this and try again." };
      return (person = null);
    case "auth_remove_mac":
    case "auth_delete_account":
      await new Promise((r) => setTimeout(r, 600));
      if (a.expectedUser !== person?.user_id) throw { kind: "account", message: "A different account is signed in now. Close this and try again." };
      return (person = null);
    case "auth_cancel_sign_in":
      return null;
    case "node_paired":
      return mockNodePaired;
    case "node_unpair":
      await new Promise((r) => setTimeout(r, 600));
      if (params.get("nodepaired") === "stuck") throw { kind: "refused", message: "This Mac's Yoke node isn't running." };
      if (!mockNodePaired) throw { kind: "invalid", message: "This Mac isn't paired." };
      mockNodePaired = false;
      mockNodeRevoked = false;
      return null;
    // `?erases`: deleting the account takes projects on the server with it.
    case "auth_projects":
      return params.has("erases") ? [
        { project: "a".repeat(32), name: "Community garden", people: 12 },
        { project: "b".repeat(32), name: "Spring newsletter", people: 1 },
        { project: "c".repeat(32), name: "Recipe notes", people: 0 },
      ] : [];
    case "auth_project_read":
      await new Promise((r) => setTimeout(r, 200));
      return { events: [], seq: 0, more: false, tasks: [], channels: [], members: [], memories: [] };
    case "auth_save_export":
      return `${a.name}.json`;
    case "auth_photo":
      return ownPhoto;
    case "auth_set_name":
    case "auth_set_photo":
    case "auth_remove_photo":
      await new Promise((r) => setTimeout(r, 400));
      if (a.expectedUser !== person?.user_id) throw { kind: "account", message: "A different account is signed in now. Close this and try again." };
      if (cmd === "auth_set_name") person = { ...person!, name: String(a.name) };
      else ownPhoto = cmd === "auth_set_photo" ? `data:image/jpeg;base64,${a.jpeg}` : null;
      return person;
    case "person_photo":
      return mockFace(Number(String(a.photo).match(/mock-(\d+)$/)?.[1] ?? 0));
    // `?stopped`: the window opens stopped, as after a relaunch.
    case "stop_state":
      return mockStop;
    case "stop_all":
      if (!mockStop.stopped) mockStop = { ...mockStop, stopped: true, at: Date.now(), by: String(a.by) };
      // A retry reaches every kitchen.
      mockStop = { ...mockStop, kitchens: stoppedKitchens(null), checked: true };
      return mockStop;
    case "stop_suspended_kitchens":
      return [
        { host: "local", name: "yoke" },
        { host: "studio", name: "api" },
      ];
    // `?reopenfails`: Resume can't reopen one kitchen until Retry.
    case "resume_all":
      setTimeout(settleReadings, 100);
      return (mockStop = {
        ...mockStop,
        stopped: false,
        at: undefined,
        by: undefined,
        kitchens: [],
        saved: true,
        not_reopened: params.has("reopenfails") ? ["api on studio: ssh: connect to host studio: timed out"] : [],
        // A failure saved by yesterday's run.
        not_reopened_at: params.has("reopenfails") ? Date.now() - 86_400_000 : undefined,
      });
    case "stop_retry_reopen":
      return (mockStop = { ...mockStop, not_reopened: [], not_reopened_at: undefined });
    // ?mode=guest: a guest in a room on the first project, as Sam (?project=NAME names it).
    case "app_mode":
      if (params.has("pause-app-mode")) {
        await new Promise<void>((resume) => {
          window.addEventListener("release-mock-app-mode", () => resume(), { once: true });
          document.documentElement.dataset.appModePaused = "";
        });
      }
      if (removedBy !== null && sessionStorage.getItem(LEFT_REMOVED)) return { mode: "fresh", rooms: [] };
      if (params.get("mode") === "guest" || (joined.length && firstRun)) return { mode: "guest", rooms: roomsIn().map(guestView) };
      return { mode: params.get("mode") === "fresh" ? "fresh" : "host", rooms: roomsIn().map(guestView) };
    case "guest_view":
      return roomsIn().includes(String(a.id)) ? guestView(String(a.id)) : null;
    // Join as Sam; `?joinerror=CODE` fails with the relay's CODE, worded as the core words it.
    case "guest_join": {
      await new Promise((r) => setTimeout(r, 400));
      const code = params.get("joinerror");
      if (code) throw { kind: code === "name_needed" ? code : "failed", message: JOIN_ERRORS[code] ?? "Yoke couldn't join this project just now. Try again, or ask the owner for a new link." };
      const room = String(a.link).includes(SECOND) ? SECOND : INVITED;
      joined = [...joined.filter((id) => id !== room), room];
      rejoined = true;
      fillInvited();
      // A first run that joins sees the host's projects.
      if (firstRun) firstRun = [...seed];
      return guestView(firstRun && joined.length === 1 ? undefined : room);
    }
    case "guest_leave":
      joined = joined.filter((id) => id !== a.id);
      leftRooms.add(a.id);
      if (removedBy !== null && roomsIn().every((id) => leftRooms.has(id))) sessionStorage.setItem(LEFT_REMOVED, "1");
      return null;
    // `?invite=1`: Yoke was opened with an invite link, which the window takes once.
    case "take_join_link": {
      const link = params.has("invite") && !inviteTaken ? `yoke://join/${params.get("invite") === "2" ? SECOND : INVITED}#k=mock-key&i=mock-secret` : null;
      inviteTaken = true;
      return link;
    }
    case "relay_up":
      return params.get("relay") === "up";
    case "ensure_project_swarms": {
      if (params.has("slowswarm")) await new Promise((r) => setTimeout(r, 4000));
      const projects = load().map(p => ({ ...p, kitchen: { host: p.kitchen.host, name: p.kitchen.name.startsWith("no-swarm:") ? p.kitchen.name : p.folder.split("/").filter(Boolean).pop() || p.id } }));
      save(projects); return projects;
    }
    case "list_projects": {
      const p = load();
      save(p);
      // A guest's window lists only the room, shaped as guest.rs GuestRoom::project draws it.
      // ?project=NAME names it. Other commands still find the first seeded project by this id.
      const shared = (id: string) => ({ id, name: id === SECOND ? "Lantern" : params.get("project") ?? "Shared project", folder: "", kitchen: { host: "the owner's Mac", name: "kitchen" }, chief: p[0].chief ?? "", subtitle: "", improving: false });
      if (params.get("mode") === "guest") return [...roomsIn().map(shared), ...(hostsToo ? p.filter((q) => added(q.id)) : [])];
      if (joined.length && firstRun) return roomsIn().map(shared);
      return [...p, ...joined.map(shared)];
    }
    case "change_memory_provider": {
      const storage = mockRegistry(a.id).storage;
      const change = { memories: (a.choice as unknown as {provider:string}).provider };
      save(load().map(p => p.id === a.id ? { ...p, storage: { ...storage, ...change } as Project["storage"] } : p));
      return null;
    }
    case "sync_project_tasks":
      if (params.has("syncfail")) throw { kind: "refused", message: "GitHub sync stopped: GitHub token not configured (set github.token)" };
      return { issues: 12, github: a.tracker === "beads" ? { pulled: 3, created: 2, updated: 1, pushed: 4, conflicts: 0 } : null };
    case "open_local_web": return null;
    case "change_task_tracker": {
      const storage = { ...mockRegistry(a.id).storage, tasks: "beads" } as Project["storage"];
      save(load().map(p => p.id === a.id ? { ...p, task_tracker: "beads", storage } : p));
      return null;
    }
    case "add_project": {
      if (slow) await new Promise((r) => setTimeout(r, 4000));
      // On this Mac the project gets its own kitchen, named after its folder; a name alone gets a
      // new folder under ~/Projects. A simplified copy of setup::folder_for_new for dev pages:
      // it doesn't give a taken name a -2.
      const folder = a.folder.trim() || `/Users/me/Projects/${a.name.trim().replace(/\s+/g, "-").replace(/[^\p{L}\p{N}._-]/gu, "").replace(/^\.+/, "") || "Project"}`;
      const id = `01MOCK${Date.now()}`;
      const alone = a.host === "local" && (!!a.withoutAgents || agentless(a.host));
      const kitchen = alone ? `no-swarm:${id}` : folder.split("/").filter(Boolean).pop() ?? "project";
      const p: Project = { id, name: a.name, folder, kitchen: { host: a.host, name: kitchen } };
      if (a.storage) {
        const { environment, tasks, memories, chat } = a.storage as unknown as NonNullable<Project["storage"]>;
        p.storage = { environment, tasks, memories, chat };
        p.task_tracker = tasks;
      }
      save([...load(), p]);
      if (a.host === "local")
        actions.push({ id: `01ACT${Date.now()}`, at: Date.now(), project: p.id, kind: "added", summary: `Added ${p.name} ${alone ? "without agents" : "with its own swarm"} in ${p.folder}, and set up beads there.`, after: p.kitchen, undone: false });
      return p;
    }
    case "rename_project": {
      save(load().map((p) => (p.id === a.id ? { ...p, name: a.name, subtitle: a.subtitle ?? p.subtitle, folder: a.folder ?? p.folder } : p)));
      return find(a.id);
    }
    case "set_improving": {
      save(load().map((p) => (p.id === a.id ? { ...p, improving: Boolean(a.on) } : p)));
      return load().find((p) => p.id === a.id);
    }
    // As concierge_model.rs; `?claude=out` is a Mac where Claude Code is signed out.
    case "concierge_model": {
      const out = params.get("claude") === "out" ? "not signed in on this Mac" : null;
      return {
        picks: [...["default", "opus", "fable"].map((id) => ({ id, unavailable: out })), { id: "codex", unavailable: "can't run a Concierge yet" }],
        chosen: mockConcierges.get(a.id) ?? "default",
        shared_with: [],
      };
    }
    case "set_concierge_model":
      if (params.get("kitchen") === "old") throw { kind: "refused", message: "Kitchen, the swarm engine on this Mac, is too old to change the Concierge's model. Update it, then pick the model again." };
      mockConcierges.set(a.id, a.pick);
      return "done";
    case "front_desks":
      return Object.fromEntries(mockFrontDesks);
    case "set_front_desk":
      if (typeof a.cook === "string") mockFrontDesks.set(a.id, a.cook);
      else mockFrontDesks.delete(a.id);
      return null;
    case "set_chief": {
      save(load().map((p) => (p.id === a.id ? { ...p, chief: a.chief.trim() || undefined } : p)));
      return find(a.id);
    }
    case "remove_project":
      save(load().filter((p) => p.id !== a.id));
      return null;
    case "pull_request": {
      const number = Number(a.number);
      const repo = a.repo ? String(a.repo).includes("/") ? String(a.repo) : `yoke-is/${a.repo}` : "yoke-is/yoke";
      const state = a.destinationOnly || params.get("prs") === "unavailable" ? null : number % 3 === 0 ? "merged" : number % 3 === 1 ? "open" : "closed";
      return { repo, url: `https://github.com/${repo}/pull/${number}`, state };
    }
    // The pull requests the sample's done tasks name: one open, one merged after the latest
    // release and one in it. `?prs=unavailable` reads none.
    case "pull_request_stage": {
      const number = Number(a.number);
      const repo = a.repo ? String(a.repo).includes("/") ? String(a.repo) : `yoke-is/${a.repo}` : "yoke-is/yoke";
      const state = params.get("prs") === "unavailable" ? null : number % 3 === 0 ? "merged" : number % 3 === 1 ? "open" : "closed";
      return { repo, url: `https://github.com/${repo}/pull/${number}`, state, live: state === "merged" && number < 300 ? "release v0.1.12" : null };
    }
    // Settings → Macs: each other Mac's pairing with Yoke's node (`?machines=`).
    case "machine_state": {
      const flag = params.get("machines");
      if (!mockMachines && flag && flag !== "unavailable") {
        const at = { host: "imac", key: "imac-node-key", done: [], started: 0 };
        mockMachines = new Map([["imac", {
          pairing: { ...at, state: "pairing", step: "copy" },
          paired: { ...at, state: "paired", version: "0.1.28" },
          needs_update: { ...at, state: "needs_update", version: "0.2.0" },
          key_changed: { ...at, state: "key_changed" },
          failed: { ...at, state: "failed", step: "agent", reason: "imac didn't answer over SSH" },
        }[flag] ?? { ...at, state: "unpaired" }]]);
      }
      return { available: flag !== "unavailable", machines: [...(mockMachines ?? new Map()).values()].filter((m) => m.state !== "unpaired") };
    }
    case "node_macs": {
      if (!person) throw { kind: "invalid", message: "Sign up or log in to Yoke first, then try again." };
      if (params.get("nodemacs") === "fail") throw { kind: "refused", message: "Yoke couldn't read your list of Macs. Try again." };
      return [
        ...(mockNodePaired ? [{ id: "node-this", name: "Ana's MacBook Pro", online: !mockNodeRevoked, seen: Date.now(), this_mac: true, ...(mockNodeRevoked ? { revoked: { at: Date.now(), reason: "revoked" } } : {}) }] : []),
        { id: "node-studio", name: "Studio", online: true, seen: Date.now() - 4_000, this_mac: false },
        { id: "node-air", name: "MacBook Air", online: false, seen: Date.now() - 3 * 3_600_000, this_mac: false },
      ].filter((m) => !mockMacsRemoved.has(m.id));
    }
    case "node_pair": {
      if (!person) throw { kind: "invalid", message: "Sign up or log in to Yoke first, then try again." };
      // The node's Touch ID prompt takes a moment.
      await new Promise((r) => setTimeout(r, 1500));
      mockNodePaired = true;
      mockNodeRevoked = false;
      return "node-this";
    }
    case "node_revoke": {
      if (params.get("noderevoke") === "fail") throw { kind: "refused", message: "Yoke couldn't remove that Mac. It is still paired. Try again." };
      mockMacsRemoved.add(String(a.id));
      return null;
    }
    case "machine_pair":
    case "machine_update": {
      const host = String(a.host);
      mockMachines ??= new Map();
      mockMachines.set(host, { host, key: null, done: [], started: 0, state: "pairing", step: "copy" });
      setTimeout(() => mockMachines!.set(host, { host, key: "imac-node-key", done: [], started: 0, state: "paired", version: "0.1.28" }), 3000);
      return null;
    }
    case "machine_unpair": {
      mockMachines?.delete(String(a.host));
      return { host: a.host, state: "unpaired", key: null, done: [], started: 0 };
    }
    case "kitchens_overview": {
      // One card per kitchen the mock projects use, plus a running kitchen no project uses.
      const all = load();
      const cards = new Map<string, Record<string, unknown>>();
      all.forEach((p, i) => {
        const key = `${p.kitchen.host}/${p.kitchen.name}`;
        const c = cards.get(key) ?? {
          host: p.kitchen.host, name: p.kitchen.name, folder: p.folder, projects: [], concierge: i === 0,
          reach: p.kitchen.host === "local" ? "ok" : unreachable ? "unreachable" : "ok",
          problem: p.kitchen.host !== "local" && unreachable ? `ssh: connect to host ${p.kitchen.host} port 22: Operation timed out` : null,
          sous: i === 0 ? "busy" : "idle", sous_blocked: p.name === "Site", cooks_busy: i === 0 ? 2 : 0, cooks_blocked: 0, cooks_total: i === 0 ? 5 : 1, unread: i === 0 ? 3 : 0,
        };
        if (c.reach !== "ok") Object.assign(c, { sous: null, cooks_busy: 0, cooks_total: 0, unread: 0 });
        (c.projects as unknown[]).push({ id: p.id, name: p.name });
        cards.set(key, c);
      });
      return [
        ...cards.values(),
        { host: "local", name: "scratch", folder: "/Users/me/scratch", projects: [], concierge: false, reach: "ok", problem: null, sous: "idle", sous_blocked: false, cooks_busy: 0, cooks_blocked: 0, cooks_total: 0, unread: 0 },
      ];
    }
    case "team_offer": {
      const all = load();
      const p = all.find((x) => x.id === a.id);
      return !!p && p.kitchen.host === "local" && all[0]?.id !== p.id && all.some((o) => o.id !== p.id && o.kitchen.host === "local" && o.kitchen.name === p.kitchen.name);
    }
    case "give_own_team": {
      const all = load();
      const p = all.find((x) => x.id === a.id)!;
      const was = all.find((o) => o.id !== p.id && o.kitchen.name === p.kitchen.name);
      const after = { host: "local", name: folderName(p.folder) };
      save(all.map((x) => (x.id === p.id ? { ...x, kitchen: after } : x)));
      const act: MockAction = { id: `01ACT${Date.now()}`, at: Date.now(), project: p.id, kind: "own_team", summary: `Gave ${p.name} its own Concierge, started in ${p.folder}, and set up beads there. ${p.kitchen.name.startsWith("no-swarm:") ? "Before, it had none." : `Before, it shared ${was?.name ?? p.kitchen.name}'s.`}`, before: p.kitchen, after, undone: false };
      actions.push(act);
      return act;
    }
    case "claude_pointer_offer": {
      const p = load().find((x) => x.id === a.id);
      return !!p && p.kitchen.host === "local" && !params.has("claude-md") && !claudeMd.has(p.id);
    }
    case "point_claude_md": {
      const p = load().find((x) => x.id === a.id)!;
      claudeMd.add(p.id);
      const act: MockAction = { id: `01ACT${Date.now()}`, at: Date.now(), project: p.id, kind: "claude_pointer", summary: `Wrote ${p.folder}/CLAUDE.md with one line, @AGENTS.md, so Claude agents read this project's AGENTS.md.`, after: p.kitchen, file: `${p.folder}/CLAUDE.md`, undone: false };
      actions.push(act);
      return act;
    }
    case "last_project_action": {
      // As the app: any open action on one file, or the latest other one while it's open.
      const mine = [...actions].reverse().filter((x) => x.project === a.id);
      const routing = mine.find((x) => !changedOneFile(x));
      return mine.find((x) => !x.undone && !x.dismissed && (changedOneFile(x) || x === routing)) ?? null;
    }
    case "team_shared_choice": {
      const p = load().find((x) => x.id === a.id);
      const last = [...actions].reverse().find((x) => x.project === a.id && !changedOneFile(x));
      const back = !!p && last?.kind === "own_team" && last.undone && last.before?.host === p.kitchen.host && last.before?.name === p.kitchen.name;
      return back ? last : null;
    }
    case "dismiss_project_action":
      actions.find((x) => x.id === a.action)!.dismissed = true;
      return null;
    case "undo_project_action": {
      const act = actions.find((x) => x.id === a.action)!;
      act.undone = true;
      if (act.kind === "own_team") save(load().map((x) => (x.id === act.project ? { ...x, kitchen: act.before! } : x)));
      else if (act.kind === "claude_pointer") claudeMd.delete(act.project);
      else if (act.kind === "added") save(load().filter((x) => x.id !== act.project));
      return act;
    }
    case "list_kitchens":
      return [{ id: "09d9", name: "yoke", cwd: "/Users/me/agents/yoke", running: true }];
    case "kitchen_status": {
      if (slow) await new Promise((r) => setTimeout(r, 1500));
      const p = find(a.id);
      if (a.id === INVITED && agentsUnsent) throw { kind: "failed", message: "The owner hasn't shared its agents yet." };
      if (p?.kitchen.name.startsWith("no-swarm:")) return { kitchen_id: "", agents: [] };
      if (peopleDemo) return { ...status, agents: a.id === "01SEEDLOCAL" ? peopleAgents : [] };
      // Remote outage fixtures retain an earlier confirmed sighting, without real SSH.
      if (p && p.kitchen.host !== "local" && params.has("remote")) {
        rememberRemote(p, remoteLastSeen);
        if (params.get("remote") === "identity") throw { kind: "unreachable", message: "REMOTE HOST IDENTIFICATION HAS CHANGED! Host key verification failed." };
        if (params.get("remote") === "local-access") throw { kind: "unreachable", message: "couldn't execute ssh: Permission denied (os error 13)" };
        if (params.get("remote") === "local-key") throw { kind: "unreachable", message: 'Load key "/Users/me/.ssh/key": Permission denied\nuser@imac: Permission denied (publickey)' };
        if (params.get("remote") === "login") throw { kind: "unreachable", message: "user@imac: Permission denied (publickey,password)." };
        if (params.get("remote") === "refused") throw { kind: "unreachable", message: "ssh: connect to host imac port 22: Connection refused" };
        if (params.get("remote") === "dns") throw { kind: "unreachable", message: "ssh: Could not resolve hostname imac" };
        if (params.get("remote") === "identity-unconfirmed") throw { kind: "unreachable", message: "imac: Yoke couldn't confirm that the Mac answering is the one this Mac knows as imac. If it is, connect once in Terminal with `ssh -o HostKeyAlias=imac imac.local` and accept its key, then try again." };
        if (params.get("remote") === "swarm-down") throw { kind: "failed", message: "kitchen daemon is not running" };
        throw { kind: "unreachable", message: "ssh: connect to host imac port 22: No route to host" };
      }
      if (p && p.kitchen.host === "local" && mockRestart === "starting") throw { kind: "restarting", message: "This project's agents are starting again." };
      if (p && p.kitchen.host === "local" && mockRestart === "failed") throw { kind: "restart_failed", message: "command failed: kitchen open on local: Claude is not logged in. Run claude in Terminal to sign in." };
      if (p && (p.kitchen.host === "local" ? mockRestart === "off" : p.id === "01SEEDREMOTE" && mockRestart === "mac-off")) throw { kind: "not_running", message: "command failed: kitchen status: ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume in /work/chef" };
      const version = /^(mac-)?(newer|older)$/.exec(mockRestart ?? "");
      if (p && version && (version[1] ? p.id === "01SEEDREMOTE" : p.kitchen.host === "local")) throw { kind: `agents_${version[2]}`, message: "command failed: kitchen status: ERR_KITCHEN UNSUPPORTED: kitchen format version 9" };
      if (p?.kitchen.host === "local" && mockRestart === "closed") throw { kind: "kitchen_closed", message: "command failed: kitchen status: ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open in /work/chef" };
      if (p?.kitchen.host === "local" && mockRestart === "refused") throw { kind: "failed", message: "command failed: kitchen status on local: ERR_KITCHEN supervisor unavailable: os error 35" };
      if (p?.id === "01SEEDREMOTE" && mockRestart === "mac-starting") throw { kind: "restarting", message: "This project's agents are starting again." };
      if (p?.id === "01SEEDREMOTE" && mockRestart === "mac-failed") throw { kind: "restart_failed", message: "command failed: kitchen open on imac: Claude is not logged in. Run claude in Terminal to sign in." };
      if (p && p.kitchen.host !== "local" && unreachable) {
        throw { kind: "unreachable", message: `can't reach ${p.kitchen.host}: ssh: connect to host ${p.kitchen.host} port 22: Operation timed out` };
      }
      const joined = hiredCooks.filter((c) => c.swarm === swarmOf(p)).map((c) => {
        registerMockAgent(a.id, c.name, c.backend);
        return { name: c.name, role: "eng", state: "idle", active: null, backend: c.backend, model: c.model, effort: c.effort, owner: marlow };
      });
      // `?calm`: no agent is blocked, so a project's light shows its board and its working agents.
      const calm = (x: object) => !params.has("calm") || !("blocked" in x && x.blocked);
      // Kitchen reads an agent at any numbered choice as blocked, an optional tip included.
      const atPrompt = (x: KitchenStatus["agents"][number]) => (x.role === "sous" && conciergeAtPrompt() ? { ...x, state: "busy", blocked: { reason: "Claude blocked, needs approval: Bash" } } : x);
      // As the core does: a kitchen the stop suspended has its agents read "stopped".
      const suspended = mockStop.stopped && !!p && mockStop.kitchens.some((k) => k.host === p.kitchen.host && k.name === p.kitchen.name && k.result === "suspended");
      const exited = !!p && (p.kitchen.host === "local" ? mockRestart === "exited" : p.id === "01SEEDREMOTE" && mockRestart === "mac-exited");
      const resting = (x: KitchenStatus["agents"][number]) => (suspended ? { ...x, state: "stopped" } : exited && x.role === "sous" ? { ...x, state: "exited", active: null } : x);
      // `?limitpause`: kitchen's pause on a spend limit, as the 2026-12 one read, for the red banner.
      const limitPaused = (x: KitchenStatus["agents"][number]) => (params.has("limitpause") && !limitMoved && x.role !== "sous" ? { ...x, state: "paused", paused: "rate_limit: You've hit your monthly spend limit · your weekly limit resets 3pm" } : x);
      // `?busylead`: the lead in a turn of its own, each message sent to it a ticket behind that turn.
      const busyLead = (x: KitchenStatus["agents"][number]) => (params.has("busylead") && x.role === "sous" ? { ...x, state: "busy", queued: tickets.filter((t) => t.to === a.id && !t.cook).length } : x);
      // `?researchers`: the lead's researchers, one on a person's question and one waiting.
      const researchers = params.has("researchers") && !added(a.id) ? [
        { name: "researcher-1", role: "researcher", state: "busy", active: "424d9c61", backend: "claude", owner: marlow },
        { name: "researcher-2", role: "researcher", state: "idle", active: null, backend: "codex", owner: marlow },
      ] : [];
      const own = added(a.id) ? status.agents.filter((x) => x.role === "sous") : [...status.agents, ...researchers];
      const listed = remoteSample(a.id) ? remoteStatus.agents : params.has("macs") && a.id === "01SEEDLOCAL" ? macsAgents : [...own, ...joined, ...(params.has("ownerask") && a.id === "01SEEDLOCAL" ? askedAgents() : [])];
      // A guest's agents come from the host's room, which names each ticket's task by its bead (room.rs task_beads).
      const shared = (x: KitchenStatus["agents"][number]) => {
        if (!guestIn(a.id)) return x;
        const task = /^\s*([A-Za-z0-9_.-]+)/.exec(MOCK_TICKETS[x.active ?? ""] ?? "")?.[1].replace(/\.+$/, "");
        return task && SAMPLE_BEADS.some((b) => b.id === task) ? { ...x, task } : x;
      };
      const theirs = guestIn(a.id) && params.has("guestowneragent") ? { owner_agents: [{ member: "m-ana", owner: "Ana Ruiz", name: "finch", runtime: "codex" }] } : {};
      if (guestIn(a.id) && params.has("guestagentless")) return { kitchen_id: "", agents: [], without_agents: true };
      const waits = (p?.kitchen.host === "local" && mockRestart === "held") || (p?.id === "01SEEDREMOTE" && mockRestart === "mac-held") ? { awaiting_release: true } : {};
      return { ...(remoteSample(a.id) ? remoteStatus : status), ...theirs, ...waits, agents: listed.filter((x) => !retired.has(x.name) && calm(x)).map(busyLead).map(atPrompt).map(resting).map(limitPaused).map(shared).map((x) => (guestIn(a.id) ? x : { ...x, autonomy: rowAutonomy(a.id, x.name) })) };
    }
    case "has_beads":
      return remoteSample(a.id) || find(a.id)?.kitchen.host === "local";
    case "worker_contact": case "worker_trust": case "worker_authorize": case "worker_contact_undo": {
      await new Promise((r) => setTimeout(r, 300));
      if (!params.has("worker-new-mac")) workerContact = "ready";
      if (cmd === "worker_trust" && workerContact === "trust") { workerContact = "login"; workerContactUndo = ["trust"]; }
      if (cmd === "worker_authorize" && workerContact === "login") { workerContact = "ready"; workerContactUndo = [...workerContactUndo, "authorize"]; }
      if (cmd === "worker_contact_undo") { workerContactUndo = workerContactUndo.filter((w) => w !== a.what); workerContact = a.what === "trust" ? "trust" : "login"; }
      const revoked = params.has("worker-revoked-key") && workerContact === (params.get("worker-revoked-key") || "trust");
      const noPassword = workerContact === "login" && !revoked ? params.get("worker-no-password") : null;
      const trust = workerContact === "trust" && !revoked, known = trust && params.has("worker-known-key");
      return { step: revoked ? "revoked" : noPassword ? "own_key" : workerContact, no_password: noPassword === "cant_check" || noPassword === "folder" ? { [noPassword]: "/etc/ssh/ssh_known_hosts" } : noPassword, address: a.host, fingerprint: trust ? "SHA256:q2B8m3cT7yVx1LkPz0FhR9wJdA6sNeUoGi4XbM5tKc" : null, key_type: trust ? "ssh-ed25519" : null, known_key: known, known_as: known ? "100.101.7.12" : null, undo: workerContactUndo };
    }
    case "nearby_macs": await new Promise((r) => setTimeout(r, 400)); return params.has("worker-no-macs") ? [] : params.has("worker-one-mac") ? [{name:"Sunroom iMac",host:"Sunroom-iMac.local"}] : [{name:"Sunroom iMac",host:"Sunroom-iMac.local"},{name:"Studio Mac mini",host:"Studio-Mac-mini.local"},...(params.has("worker-tailnet-mac") ? [{name:"Office iMac",host:"office-imac.tail1234.ts.net",via:"tailscale"}] : [])];
    // Addresses that turn ssh away, for seeing worker setup's words: off.local has Remote Login off,
    // denied.local turns down the sign-in.
    case "worker_default_folder": case "worker_folders": {
      if (/(^|@)off\.local$/.test(a.host)) throw { kind: "refused", message: "Remote Login is off on that Mac. Turn it on in System Settings → General → Sharing → Remote Login. Remote Management and Screen Sharing don't let Yoke in." };
      if (/(^|@)denied\.local$/.test(a.host)) throw { kind: "refused", message: "That Mac turned down the sign-in. Yoke signs in with your account name on this Mac: if yours is different there, type the address as name@address. If it's the same, that Mac doesn't accept this Mac's key yet." };
      if (cmd === "worker_default_folder") { await new Promise((r) => setTimeout(r, 200)); return {path: "/Users/marlow/Projects", made: true}; }
      const tree: Record<string,string[]> = {"/Users/marlow":["Desktop","Documents","Downloads","Projects"],"/Users/marlow/Projects":["shop-app","yoke","notes-site"],"/Users":["marlow","Shared"],"/":["Applications","Library","Users"]}; const path = a.path || "/Users/marlow"; await new Promise((r) => setTimeout(r, 200)); return {path, folders: tree[path] ?? []}; }
    case "worker_repair_history": return {phase:"blocked",cleanup_pending:true,free_gb:0,tools:[],detail:"Set aside setup history Yoke couldn't read (pending cleanups), keeping copies of the originals in Yoke's data folder. The supervisor may still be running. Retry setup or disconnect this worker to confirm it stopped.",demo:true};
    case "worker_cleanup": return {phase:"missing",free_gb:8.4,tools:[{id:"Codex",ready:false},{id:"Rust",ready:false},{id:"Node.js",ready:false}],detail:"Old setup downloads were cleaned. Your files were kept.",demo:true};
    case "worker_check": if (params.has("worker-history-unreadable")) return {phase:"blocked",cleanup_pending:true,free_gb:0,tools:[],detail:"Worker cleanup history couldn't be read. Existing agents were kept.",demo:true}; if (params.has("worker-cleanup-pending")) return {phase:"blocked",cleanup_pending:true,free_gb:0,tools:[],detail:"Setup cleanup needs attention. Retry setup or disconnect this worker to confirm the supervisor stopped.",demo:true}; return { phase: params.has("worker-low-disk") ? "blocked" : "missing", free_gb: params.has("worker-low-disk") ? 2 : 42.8, detail: "Yoke can install the missing tools on this Mac. The latest Yoke app goes in that Mac's Applications folder, unopened.", tools: [{id:"Codex",ready:false},{id:"Rust",ready:false},{id:"Node.js",ready:false},{id:"Swarm engine",ready:false},{id:"Session host",ready:false},{id:"Supervisor",ready:false},{id:"Task tracker",ready:false},{id:"Yoke app",ready:false}], demo: true };
    case "worker_install": workerSupervisorSigned = false; return { provider:"claude",phase:"signin",free_gb:39.6,tools:[{id:"Codex",ready:true,for_yoke:true},{id:"Rust",ready:true},{id:"Node.js",ready:true,for_yoke:true},{id:"Swarm engine",ready:true,for_yoke:true,...(params.has("worker-newer-kitchen") ? {kept:"newer than this Yoke's, so left as it is"} : {})},{id:"Session host",ready:true,for_yoke:true},{id:"Supervisor",ready:true,for_yoke:true},{id:"Task tracker",ready:true,for_yoke:true},{id:"Yoke app",ready:!params.has("worker-app-failed")}],detail:"Tools are ready. Sign in to Claude for the supervisor, then Codex for workers.",demo:true };
    case "worker_login": return workerSupervisorSigned ? { phase:"signin",free_gb:39.6,tools:[],detail:"Waiting for you to sign in to Codex in your browser.",code:"DEMO-CODE",url:"https://auth.openai.com/codex/device",provider:"codex",demo:true } : {provider:"claude",phase:"signin",free_gb:39.6,tools:[],detail:"Sign in to Claude for the supervisor, then Codex for workers.",url:"https://claude.ai/oauth/authorize?browser-preview=1",demo:true};
    case "worker_login_code": workerSupervisorSigned = true; return {provider:"codex",phase:"signin",free_gb:39.6,tools:[],detail:"Supervisor sign-in complete. Sign in to Codex for workers.",demo:true};
    case "worker_status": if (workerSupervisorSigned && params.has("worker-codex-waits")) return { phase:"signin",free_gb:39.6,tools:[],detail:"Waiting for you to sign in to Codex in your browser.",code:"DEMO-CODE",url:"https://auth.openai.com/codex/device",provider:"codex",demo:true };
      return !workerSupervisorSigned ? {provider:"claude",phase:"signin",free_gb:39.6,tools:[],detail:"Sign in to Claude for the supervisor.",url:"https://claude.ai/oauth/authorize?browser-preview=1",demo:true} : { phase:"ready",free_gb:39.6,tools:[],detail:"Signed in. Ready to start agents on your worker Mac.",demo:true };
    case "worker_start": {
      // As the core: the Mac is kept as one of the person's Macs, not a project.
      const to = (a as unknown as { target: { host: string; folder: string; name: string } }).target;
      if (!load().some((p) => p.id === "01WORKERMAC")) save([...load(), { ...seed[0], id: "01WORKERMAC", name: to.name, folder: to.folder, chief: "", subtitle: "", kitchen: { host: to.host, name: "worker" }, remote_agent: true }]);
      return { project: "01WORKERMAC", phase:"running",free_gb:39.6,tools:[],detail:"Worker agents are running on the preview Mac.",demo:true };
    }
    case "worker_disconnect": return {phase:"blocked",free_gb:0,tools:[],detail:"Worker disconnected. Installed tools and project files were kept.",demo:true};
    case "worker_cancel": return { phase:"blocked",free_gb:39.6,tools:[],detail:"Cancellation requested. Check this Mac to confirm setup stopped. Installed tools and your project files were kept.",demo:true };
    case "chat_history":
      // `window.__slowHistory = ms`: a chat so long that reading it takes that long.
      await new Promise((r) => setTimeout(r, (window as unknown as { __slowHistory?: number }).__slowHistory ?? 0));
      // `cursor`: with the cursor the first poll reads on from, as the core answers the host.
      if ((args as { cursor?: unknown }).cursor === true && !guestIn(a.id)) return polled("chat_history", a.id, asRead(a.id, thread(a.id)), (args as { since?: unknown }).since);
      return wire("chat_history", referImages(a.id, asRead(a.id, thread(a.id))));
    case "chat_image":
      if (params.has("slowimages")) await new Promise((r) => setTimeout(r, Number(params.get("slowimages")) || 1500));
      return wire("chat_image", referredImage((args as { reference: string }).reference));
    case "chat_send": {
      if (a.channel && a.channel !== "general" && !(guestIn(a.id) ? channelsForGuest(a.id) : channelsView(a.id)).channels.some((c) => c.id === a.channel)) throw { kind: "invalid", message: "That channel is gone. Choose another one." };
      // As channels.rs's refusal: a channel holding only some agents takes a message only to one of them.
      const only = a.channel ? mockChannels(a.id).channels.find((c) => c.id === a.channel && c.agents) : undefined;
      if (only?.agents && !(a.cook && a.cook !== "sous" && only.agents.includes(a.cook as string))) throw { kind: "invalid", message: `Only ${only.agents.map((x) => `@${x}`).join(", ")} can be asked in ${only.name}. Write to one of them, or send this in General.` };
      const to = find(a.to);
      const context = a.context?.trim() || undefined;
      // A cook answers under its name, like the Concierge.
      const named = a.cook as string | undefined;
      const configured = mockFrontDesks.get(a.to);
      const desk = !a.steer && (!named || named === configured) ? configured : undefined;
      const cook = named === "sous" ? undefined : named ?? desk;
      const listing = remoteSample(a.to) ? remoteStatus : status;
      if (cook && !listing.agents.some((x) => x.name === cook && x.role !== "sous") && !peopleAgents.some((x) => params.has("people") && x.name === cook) && !hiredCooks.some((x) => x.swarm === swarmOf(to) && x.name === cook)) throw { kind: "invalid", message: `${cook} isn't an agent in ${to?.name} any more.` };
      // A steer is typed into the cook's session, as lib.rs's chat_send does: no ticket.
      if (a.steer) {
        // What the host's app answers a guest's steer: someone removed is told so, anyone but an
        // Owner that only Owners steer, and an Owner that the host approves each request first,
        // unless the agent is at YOLO (or lets Sam's requests through).
        if (guestIn(a.id) && cutOff) throw CUT_OFF;
        if (guestIn(a.id) && params.get("access") !== "owner") throw { kind: "invalid", message: "Only an Admin who has been let in can steer an agent." };
        if (!cook || cook === "sous") throw { kind: "invalid", message: "Steer goes to one agent: start the message with its @name." };
        if (guestIn(a.id)) {
          const own = (await agentMock("agent_autonomy", { id: a.id, cook })) as { level: string; approves: { id: string }[] };
          if (own.level !== "yolo" && !own.approves.some((x) => x.id === "user_sam")) throw { kind: "invalid", message: "The owner approves each request to their agents first, so a steer can't go. Send it as a message instead." };
        }
        const agent = status.agents.find((x) => x.name === cook);
        if (agent && (agent.state === "blocked" || agent.blocked)) throw { kind: "invalid", message: `${cook} is waiting on a question or is blocked, so a steer could answer it. Answer it first, or press Send to queue the message.` };
        const s: ChatEvent = { type: "steered", id: `01MSG${Date.now()}`, at: Date.now(), text: a.text.trim(), to: a.to, label: cook, cook, entered: !a.text.includes("FAILPRESS"), ...(guestIn(a.id) ? { author: { id: "user_sam", name: "Sam", role: "guest" as const } } : {}) };
        record(a.id, s);
        placeInChannel(a.id, s.id, a.channel);
        return s;
      }
      // As chat/deliver.rs: with no agents in the project, it is for its people.
      if (to?.kitchen.name.startsWith("no-swarm:")) {
        const s: ChatEvent = { type: "sent", id: `01MSG${Date.now()}`, at: Date.now(), text: a.text.trim(), to: a.to, label: "", unwatched: true, ...(context ? { context } : {}) };
        record(a.id, s);
        placeInChannel(a.id, s.id, a.channel);
        return s;
      }
      // In a joined project the host's app records it as Sam's.
      const guest = guestIn(a.id);
      if (guest && cutOff) throw CUT_OFF;
      if (guest && (params.has("held") || params.has("hostaway") || params.has("norelay"))) {
        guestOutbox.push({ id: `held-${Date.now()}`, text: a.text, ...(context ? { context } : {}), ...(a.channel && a.channel !== "general" ? { channel: a.channel } : {}), at: Date.now(), ack: params.has("held") ? { status: "held" } : null });
        return null;
      }
      const author = guest ? { author: { id: "user_sam", name: "Sam", role: "guest" as const } } : {};
      const e: ChatEvent = { type: "sent", id: `01MSG${Date.now()}${++sentMessageCount}`, at: Date.now(), text: a.text, to: a.to, label: desk ? (to?.chief || "Concierge") : cook ?? (to?.chief || to?.name || "?"), ...(context ? { context } : {}), ...(cook ? { cook } : {}), ...(!guest && a.groupId ? { group_id: a.groupId } : {}), ...author };
      // As preamble::with_context places it after the preamble.
      tickets.push({ to: a.to, body: context ? `${context}\n\n${a.text.trimStart()}` : a.text, ...(cook ? { cook } : {}) });
      record(a.id, e);
      placeInChannel(a.id, e.id, a.channel);
      if (params.has("frontline") && !guest && !cook) {
        record(a.id, { type: "delivery", id: e.id, at: Date.now(), attempt: 1, state: "saved" });
        frontLine.stands(a.id, e.id, { stage: "replying" });
        if (!params.has("silent")) void runFrontLine(a.id, e.id);
      }
      return e;
    }
    // As channels.rs: General first, then the channels the host added; the host's alone.
    case "channels_list":
    case "channels_latest":
      return channelsView(a.id);
    case "channel_add": {
      const name = String((args as { name: string }).name ?? "").trim().replace(/^#+/, "").split(/\s+/).filter(Boolean).join(" ");
      if (!name) throw { kind: "invalid", message: "Give the channel a name." };
      if (name.length > 40) throw { kind: "invalid", message: "A channel's name can be at most 40 characters." };
      const saved = mockChannels(a.id);
      if (name.toLowerCase() === "general" || saved.channels.some((c) => c.name.toLowerCase() === name.toLowerCase())) throw { kind: "invalid", message: `There's already a channel named ${name}.` };
      const agents = (args as { agents?: string[] }).agents;
      if (agents && !agents.length) throw { kind: "invalid", message: "Choose at least one agent, or let every agent in." };
      const { people, back } = args as { people?: string[]; back?: { joined?: string[] } };
      const channel = { id: `01CHAN${Date.now()}${saved.channels.length}`, name, at: Date.now(), ...(agents ? { agents: [...new Set(agents)] } : {}), ...(people ? { people: [...new Set(people)] } : {}), ...(back ? back : { joined: [] }) };
      saved.channels.push(channel);
      return { channel, view: channelsView(a.id) };
    }
    // As channels.rs's set_people: who the channel is for, and who it was for before (for Undo).
    case "channel_people": {
      const { channel: id, people } = args as { channel: string; people?: string[] };
      if (id === "general") throw { kind: "invalid", message: "General is for everyone in the project." };
      const c = mockChannels(a.id).channels.find((x) => x.id === id);
      if (!c) throw { kind: "invalid", message: "That channel is gone." };
      const before = c.people ?? null;
      if (people) c.people = [...new Set(people)];
      else {
        if (c.people && c.joined) c.joined = [...new Set([...c.joined, ...c.people])];
        delete c.people;
      }
      return { view: channelsView(a.id), before };
    }
    // As channels.rs's set_agents: the agents the channel holds, and those it held before (for Undo).
    case "channel_agents": {
      const { channel: id, agents } = args as { channel: string; agents?: string[] };
      if (id === "general") throw { kind: "invalid", message: "General holds every agent." };
      if (agents && !agents.length) throw { kind: "invalid", message: "Choose at least one agent, or let every agent in." };
      const c = mockChannels(a.id).channels.find((x) => x.id === id);
      if (!c) throw { kind: "invalid", message: "That channel is gone." };
      const before = c.agents ?? null;
      if (agents) c.agents = [...new Set(agents)];
      else delete c.agents;
      return { view: channelsView(a.id), before };
    }
    // As channels.rs's name_thread: blank takes the name off; `before` is for Undo.
    case "thread_rename": {
      const { message, name: typed } = args as { message: string; name: string };
      const name = typed.trim().split(/\s+/).join(" ");
      if ([...name].length > 140) throw { kind: "invalid", message: "A thread's name can be at most 140 characters." };
      const names = (mockChannels(a.id).threads ??= {});
      const before = names[message] ?? null;
      if (name) names[message] = name;
      else delete names[message];
      return { view: channelsView(a.id), before };
    }
    // As channels.rs's move_messages: the message and what answers it, directly or not.
    case "thread_move": {
      const { message, channel } = args as { message: string; channel: string };
      const { placed } = mockChannels(a.id);
      const before = placed[message] ?? "general";
      const ids = new Set([message]);
      for (const e of thread(a.id)) if (ids.has((e.type === "sent" ? decodeReply(e.context)?.id : e.type === "posted" ? e.answers : undefined) ?? "")) ids.add(e.id);
      for (const id of ids) if (channel === "general") delete placed[id]; else placed[id] = channel;
      return { view: channelsView(a.id), before };
    }
    case "channel_remove": {
      const saved = mockChannels(a.id);
      const id = (args as { channel: string }).channel;
      const c = saved.channels.find((x) => x.id === id);
      if (!c) throw { kind: "invalid", message: "That channel is already gone." };
      if ((rooms.get(a.id) as { held?: { channel?: string }[] } | undefined)?.held?.some((x) => x.channel === id)) throw { kind: "invalid", message: `A message sent in ${c.name} is waiting in your Inbox, so it stays for now.` };
      if (Object.values(saved.placed).includes(id)) throw { kind: "invalid", message: `Messages were sent in ${c.name}, so it stays.` };
      saved.channels = saved.channels.filter((x) => x !== c);
      return { ...channelsView(a.id), removed: c };
    }
    // As chat.rs's interrupt_cook: Escape only on a busy agent with no question up.
    case "chat_interrupt": {
      const { id, to, cook } = args as { id: string; to: string; cook: string };
      if (guestIn(id)) throw { kind: "invalid", message: "Only the project owner can interrupt an agent." };
      const agent = status.agents.find((x) => x.name === cook && x.role !== "sous");
      if (!agent) throw { kind: "invalid", message: `${cook} isn't an agent in this swarm any more.` };
      if (agent.state === "blocked" || agent.blocked) throw { kind: "invalid", message: `${cook} is waiting on a question or is blocked, and Escape would decline it. Answer it first.` };
      if (agent.state !== "busy") throw { kind: "invalid", message: `${cook} isn't in the middle of a turn, so there's nothing to interrupt.` };
      const e: ChatEvent = { type: "interrupted", id: `01MSG${Date.now()}`, at: Date.now(), to, label: cook, cook };
      record(id, e);
      // Escape ended its turn: it waits at its prompt until told to go on. Kitchen hears of it a moment later.
      setTimeout(() => { agent.state = "idle"; }, 500);
      return e;
    }
    case "chat_cancel": {
      // As Threads::delete: deleting a message removes every send of it to the agents.
      const { message, delete: remove } = args as { message: string; delete?: boolean };
      // In a joined project the host's app cancels only the asker's own message, for an Owner or Collaborator.
      if (guestIn(a.id)) {
        if (cutOff) throw CUT_OFF;
        if (params.get("access") === "viewer") throw { kind: "invalid", message: "Only an Admin or Collaborator can cancel a message." };
        const hire = guestHires.findIndex((x) => x.id === message);
        if (hire >= 0) {
          guestHires.splice(hire, 1);
          return referImages(a.id, thread(a.id));
        }
        const waiting = guestOutbox.findIndex((x) => x.id === message);
        if (waiting >= 0) {
          guestOutbox.splice(waiting, 1);
          return referImages(a.id, thread(a.id));
        }
      }
      const sent = thread(a.id).find((e) => e.type === "sent" && e.id === message);
      if (guestIn(a.id) && (sent?.type !== "sent" || sent.author?.id !== "user_sam")) throw { kind: "invalid", message: "you can cancel only your own messages" };
      const group = remove && sent?.type === "sent" && sent.group_id ? sent.group_id : undefined;
      const ids = group ? thread(a.id).flatMap((e) => (e.type === "sent" && e.group_id === group ? [e.id] : [])) : [message];
      for (const id of ids) {
        const old = thread(a.id).some((e) => e.type === "sent" && e.id === id && e.at < Date.now() - 24 * 3600_000);
        const last = thread(a.id).filter((e) => e.type === "delivery" && e.id === id).at(-1);
        if (old && !(last?.type === "delivery" && last.state === "refused")) throw { kind: "invalid", message: "that message is more than a day old" };
      }
      for (const id of ids) record(a.id, { type: "cancelled", id, at: Date.now(), ...(remove ? { deleted: true } : {}) });
      return referImages(a.id, thread(a.id));
    }
    case "chat_record":
      record(a.id, (args as { event: ChatEvent }).event);
      return null;
    // As chat::ask_again: the host's open message; the mock's agents always still have it, so
    // they get a reminder and nothing is sent again.
    case "chat_ask_again": {
      if (guestIn(a.id)) throw { kind: "invalid", message: "Only the project owner can ask an agent again." };
      const { message } = args as { message: string };
      const sent = thread(a.id).find((e) => e.type === "sent" && e.id === message);
      if (sent?.type !== "sent") throw { kind: "invalid", message: "no such message in this thread" };
      const e: ChatEvent = { type: "asked_again", id: message, at: Date.now(), resent: false };
      record(a.id, e);
      return e;
    }
    // As chat::reaction's react: the host's, an offered emoji, on a message in the thread.
    case "chat_react": {
      if (guestIn(a.id)) throw { kind: "invalid", message: "Only the project owner can react here." };
      const { target, emoji, on } = args as { target: string; emoji: string; on: boolean };
      if (!(REACTIONS as readonly string[]).includes(emoji)) throw { kind: "invalid", message: "not a reaction Yoke offers" };
      const e: ChatEvent = { type: "reaction", id: `01REACT${Date.now()}`, at: Date.now(), target, emoji, on };
      record(a.id, e);
      return e;
    }
    // The mock sends no retries: `yoke-mock-still-asking` lists the messages one says Yoke still asks about, `yoke-mock-at-prompt` those at a prompt, `yoke-mock-at-work` those an agent is on.
    case "chat_poll":
      return { ...agentSnapshot("chat_poll", a.id, asRead(a.id, due(a.id)), (args as { since?: unknown }).since), still_asking: JSON.parse(localStorage.getItem("yoke-mock-still-asking") ?? "[]") as string[], at_prompt: JSON.parse(localStorage.getItem("yoke-mock-at-prompt") ?? "[]") as string[], at_work: JSON.parse(localStorage.getItem("yoke-mock-at-work") ?? "[]") as string[] };
    case "chat_outbox":
      return agentSnapshot("chat_outbox", a.id, asRead(a.id, thread(a.id)), (args as { since?: unknown }).since);
    // As the core does: one copy for each agent the post's leading @mentions name, from the host.
    case "agent_thread_post": {
      if (guestIn(a.id)) throw { kind: "invalid", message: "Only the owner can post to the agents' thread." };
      const text = String((args as { text?: unknown }).text ?? "").trim();
      const names: string[] = [];
      let rest = text;
      for (let m; (m = /^@([\w.-]+)[\s,]*/.exec(rest)); rest = rest.slice(m[0].length)) if (!names.includes(m[1])) names.push(m[1]);
      if (!names.length) throw { kind: "invalid", message: "agent message must start with @agent" };
      if (!rest.trim()) throw { kind: "invalid", message: "say something after @agent" };
      const at = Date.now();
      names.forEach((name, n) => record(a.id, { type: "agent_chat", id: `01HOSTPOST${at}${n}`, at, from: { name: "Me", project: a.id, person: true }, to: { name, project: a.id }, text }));
      return agentSnapshot("agent_thread_post", a.id, thread(a.id), (args as { since?: unknown }).since);
    }
    case "chat_agent_action": {
      if(guestIn(a.id))throw {kind:"invalid",message:"only the host can update agent requests"};
      const input=args as {id:string;message:string;action:"cancel"|"resend";confirm:boolean};
      const snapshot=agentSnapshot("chat_agent_action", input.id, thread(input.id));
      const request=snapshot.agent_requests.find(r=>r.id===input.message);
      const original=thread(input.id).find(e=>e.type==="agent_chat"&&e.id===input.message);
      if(!request||original?.type!=="agent_chat")throw {kind:"invalid",message:"no outgoing agent request here"};
      if(input.action==="cancel"){
        if(request.state==="cancel_requested")return snapshot;
        if(!request.can_cancel)throw {kind:"invalid",message:"this request is no longer open"};
        record(input.id,{type:"cancelled",id:input.message,at:Date.now()});
      }else{
        if(request.resend_id)return snapshot;
        if(!request.can_resend)throw {kind:"invalid",message:request.state==="open"?"delivery was confirmed; wait for its reply":"this request is no longer open"};
        if(!input.confirm)throw {kind:"invalid",message:"confirm that the recipient may already have the first request"};
        const id=`01AGENTRESEND${Date.now()}`;
        record(input.id,{...original,id,at:Date.now(),file:`${id}.md`,resend_of:original.id});
        localStorage.setItem(agentReceipt(id),"true");
      }
      return agentSnapshot("chat_agent_action", input.id, thread(input.id), (args as { since?: unknown }).since);
    }
    // The window's title and the dock badge both show in the tab's title; banners are kept in window.__banners, and
    // window.__clickBanner(i) stands in for a click on one.
    case "set_badge":
      mockBadge = (args as { count: number | null } | undefined)?.count ?? 0;
      document.title = mockBadge ? `(${mockBadge}) ${mockTitle}` : mockTitle;
      return null;
    case "set_theme":
      return null;
    case "set_title":
      mockTitle = (args as { title: string }).title;
      document.title = mockBadge ? `(${mockBadge}) ${mockTitle}` : mockTitle;
      return null;
    case "notify": {
      const w = window as unknown as { __banners?: unknown[]; __clickBanner?: (i: number) => void };
      (w.__banners ??= []).push(args);
      w.__clickBanner = (i) => { const b = w.__banners![i] as { thread: string; message?: string; inbox?: boolean }; void emit("attention://open", { thread: b.thread, message: b.message ?? null, inbox: !!b.inbox }); };
      return null;
    }
    case "beads_list": {
      // `window.__bdFails = { kind, message }` makes bd's reads fail, as bd timing out under load.
      if ((window as unknown as { __bdFails?: unknown }).__bdFails) throw (window as unknown as { __bdFails: unknown }).__bdFails;
      const listed = await (async () => {
        if (remoteSample(a.id)) return remoteTasks;
        if (find(a.id)?.kitchen.host !== "local") throw { kind: "failed", message: "command failed: bd list: Error: no beads database found" };
        if (a.id === SHARED) return sharedBeads().map((b) => bead(b as Record<string, unknown>));
        if (a.id === INVITED && tasksUnsent) throw { kind: "not_ready", message: agentsUnsent ? "This project hasn't sent its tasks to this Mac yet." : "This project has sent its agents, but not its tasks. If they don't come soon, ask the person who shared it to open its Board on their Mac." };
        if (a.id === INVITED) return invitedBeads.map(bead);
        if (added(a.id)) return typeof a.known !== "string" ? [] : a.known === "empty" ? { version: "empty" } : { version: "empty", beads: [] };
        const version = typeof a.known === "string" ? await beadsVersion() : null;
        if (version !== null && version === a.known) return { version };
        const list = (await beads()).map((b) => {
          const x = b as Record<string, unknown>;
          return bead(priorities.has(String(x.id)) ? { ...x, priority: priorities.get(String(x.id)) } : x);
        });
        return version === null ? list : { version, beads: list };
      })();
      // As the host's Mac answers: when each block began, known for task-7k2.7 alone.
      if (!guestIn(a.id) && !Array.isArray(listed)) {
        const held = ((await beads()) as { id: string; status: string; labels?: string[] }[])
          .filter((b) => b.status === "blocked" || (b.status !== "closed" && b.labels?.some((l) => l === "needs-you" || l === "one-reading")));
        return { ...listed, blocked_since: Object.fromEntries(held.map((b) => [b.id, b.id === "yoke-7k2.7" ? Date.now() - 3.5 * 3_600_000 : null])) };
      }
      // A guest's list is the host's snapshot: each in-progress task carries its newest comment time.
      if (!guestIn(a.id)) return listed;
      if (Array.isArray(listed)) return withLastComments(listed as Record<string, unknown>[]);
      const answer = listed as { beads?: Record<string, unknown>[] };
      return answer.beads ? { ...answer, beads: withLastComments(answer.beads) } : listed;
    }
    case "bead_create": {
      const hooks = window as unknown as { __bdWriteMs?: number; __bdWriteFails?: unknown };
      if (hooks.__bdWriteMs) await new Promise((r) => setTimeout(r, hooks.__bdWriteMs));
      if (hooks.__bdWriteFails) throw hooks.__bdWriteFails;
      const bead = `yoke-new${SAMPLE_BEADS.length}`;
      const at = new Date().toISOString();
      SAMPLE_BEADS.push({ id: bead, title: a.title, description: "", status: "open", issue_type: a.kind, priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: at, updated_at: at, closed_at: null });
      return bead;
    }
    case "bead_set_priority":
      logField(a.bead, "priority", priorities.get(a.bead) ?? (SAMPLE_BEADS.find((x) => x.id === a.bead) as { priority?: number } | undefined)?.priority, Number(a.priority));
      priorities.set(a.bead, Number(a.priority));
      return null;
    case "bead_activity":
      return commentTimes((args as { beads?: string[] }).beads ?? []);
    case "canvas_load":
      return localStorage.getItem(`${CANVAS_KEY}${a.bead}/${a.canvas ?? "canvas"}`);
    // Edit the stored scene in devtools while a room is open to see it taken in.
    case "canvas_stamp": {
      const scene = localStorage.getItem(`${CANVAS_KEY}${a.bead}/${a.canvas ?? "canvas"}`);
      if (scene === null) return null;
      const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(scene));
      return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
    }
    case "canvas_save": {
      const canvas = a.canvas ?? "canvas";
      const key = `${CANVAS_KEY}${a.bead}/${canvas}`;
      const had = localStorage.getItem(key) !== null;
      if (a.empty && !had) return "skipped";
      localStorage.setItem(key, String(a.scene));
      if ((args as { linked?: boolean }).linked) return "updated";
      const b = SAMPLE_BEADS.find((x) => x.id === a.bead) as Record<string, unknown> | undefined;
      if (b && !(b.labels as string[] | undefined)?.includes("canvas")) b.labels = [...((b.labels as string[] | undefined) ?? []), "canvas"];
      const rel = `.yoke/canvas/${a.bead}/${canvas}`;
      const text = `Canvas: ${rel}.excalidraw (drawn in Yoke; opens in Excalidraw). A picture of it sits beside it at ${rel}.png when Yoke could draw one.`;
      comments.set(a.bead, [...(comments.get(a.bead) ?? []), { author: "You", text, created_at: new Date().toISOString() }]);
      return "linked";
    }
    case "canvas_picture":
      return null;
    // The mock writes no files and shows no save panel: it answers as if Downloads were picked.
    case "canvas_export":
      (window as unknown as { exported?: unknown[] }).exported = [...((window as unknown as { exported?: unknown[] }).exported ?? []), a];
      return `/Users/me/Downloads/${a.name}`;
    // Saved nowhere: `saved` holds what was asked for, and `__downloadFails` or `__downloadMs` refuse or delay it.
    case "picture_download": {
      const w = window as unknown as { saved?: unknown[]; __downloadFails?: boolean; __downloadMs?: number };
      if (w.__downloadMs) await new Promise((r) => setTimeout(r, w.__downloadMs));
      if (w.__downloadFails) throw { kind: "failed", message: "No space left on device" };
      const { pictures } = args as { pictures: { name: string; data: string }[] };
      w.saved = [...(w.saved ?? []), pictures];
      return pictureFiles(pictures).map((f) => f.name);
    }
    case "canvas_send": {
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
      const dir = `.yoke/canvas/${a.bead}/sends/${stamp}-${a.canvas}`;
      const text = `Sent to agents: ${dir}/ (brief.md first${(args as { png?: string | null }).png ? ", canvas.png for the layout" : ""}). A snapshot: later edits to the canvas don't change it.`;
      comments.set(a.bead, [...(comments.get(a.bead) ?? []), { author: "You", text, created_at: new Date().toISOString() }]);
      ((window as unknown as { __briefs?: string[] }).__briefs ??= []).push(String((args as { brief?: string }).brief));
      return dir;
    }
    case "open_in_app": {
      // `?apps=missing`: neither desktop app is installed.
      if (params.get("apps") === "missing") throw { kind: "invalid", message: `Yoke couldn't open ${a.app === "codex" ? "Codex" : "Grok Bot"}. Is it installed on this Mac? Install it and sign in once, then try again` };
      ((window as unknown as { __openedApps?: unknown[] }).__openedApps ??= []).push({ app: a.app, text: a.text ?? null });
      const max = a.app === "grok" ? 1000 : 8000;
      return { prefilled: !!a.text && [...a.text].length <= max };
    }
    case "calendar_open":
      if ((window as unknown as { __calendarFails?: boolean }).__calendarFails) throw { kind: "failed", message: "open: zqxv" };
      ((window as unknown as { __calendar?: string[] }).__calendar ??= []).push(String((args as { text: string }).text));
      return null;
    case "open_url":
      ((window as unknown as { __opened?: string[] }).__opened ??= []).push(String(a.url));
      return null;
    case "open_storage":
      ((window as unknown as { __opened?: string[] }).__opened ??= []).push("System Settings > Storage");
      return null;
    case "agents_can_start":
      return mockStart !== null;
    case "start_agents": {
      await new Promise((r) => setTimeout(r, mockStart === "slow" ? 3000 : 300));
      if (mockStart && !["up", "held", "slow"].includes(mockStart)) return { state: "refused", code: mockStart, text: "Kitchen's own words about /work/chef." };
      const held = mockStart === "held";
      mockRestart = held ? (mockRestart === "mac-off" ? "mac-held" : "held") : null;
      return { state: "up", attempt: "a1" };
    }
    case "repair_asks":
      return mockRepair ? [mockRepair] : [];
    case "repair_answer":
      ((window as unknown as { __repairAnswers?: unknown[] }).__repairAnswers ??= []).push([a.id, a.yes]);
      mockRepair = null;
      return true;
    case "hand_out_work":
      await new Promise((r) => setTimeout(r, 300));
      mockRestart = null;
      return true;
    case "open_spoken_content":
      ((window as unknown as { __opened?: string[] }).__opened ??= []).push("System Settings > Spoken Content");
      return null;
    case "bead_comments":
    case "bead_show": {
      if ((window as unknown as { __bdFails?: unknown }).__bdFails) throw (window as unknown as { __bdFails: unknown }).__bdFails;
      const b = (remoteSample(a.id) ? remoteTasks : a.id === SHARED ? sharedBeads() : await beads()).find((x) => (x as { id: string }).id === a.bead);
      if (!b) throw { kind: "failed", message: `no bead ${a.bead}` };
      const detail = { bead: bead(b as Record<string, unknown>), comments: [{ author: "AD", text: params.has("prs") ? "Review PR #326 and yoke-site#58." : params.has("media") && a.bead === "yoke-7k2.4" ? `Filed from the Yoke chat.\n\n![Comment image](${mockThumb(240)})` : "Filed from the Yoke chat.", created_at: "2026-12-11T07:55:00Z" }, ...(comments.get(a.bead) ?? [])] };
      return cmd === "bead_comments" ? detail.comments : detail;
    }
    case "bead_blocked_comments":
      return Object.fromEntries(((args as { beads?: string[] }).beads ?? []).map((id) => [id, comments.get(id) ?? []]));
    case "host_name":
      return "Me";
    case "session_launch": {
      // As the core quotes it: the helper here, or the installed one over ssh for another Mac.
      const { project, name, there } = args as { project: string; name: string; there?: boolean };
      const q = (w: string) => (/^[\w\-./=:,@+%]+$/.test(w) ? w : `'${w.replaceAll("'", "'\\''")}'`);
      const helper = [YOKE_SESSION, "--project", project, "--name", name].map(q).join(" ");
      const host = load().find((p) => p.id === project)?.kitchen.host ?? "local";
      return host === "local" || there ? helper : `ssh -T -o BatchMode=yes -o ConnectTimeout=8 -o ServerAliveInterval=15 -o StrictHostKeyChecking=yes -- ${q(host)} ${q(helper)}`;
    }
    case "session_members":
    case "session_connect":
    case "session_disconnect": {
      const { id, name = "" } = args as { id: string; name?: string };
      const list = sessionMembers.get(id) ?? [];
      const same = (s: { name: string }) => s.name.toLowerCase() === name.toLowerCase();
      if (cmd === "session_connect" && list.some(same)) throw { kind: "invalid", message: `${name} is already used or reserved here: choose another name.` };
      if (cmd === "session_connect") sessionMembers.set(id, [...list, { name, by: "Me", at: Date.now() }]);
      if (cmd === "session_disconnect") sessionMembers.set(id, list.filter((s) => !same(s)));
      return sessionMembers.get(id) ?? [];
    }
    case "arci_lists":
      return Object.fromEntries(arciLists);
    case "arci_list_set": {
      const { list, names } = args as { list: "consulted" | "informed"; names: import("../src/arciPeople").ArciEntry[] };
      arciLists.set(a.bead, { ...arciLists.get(a.bead), [list]: names });
      return "Me";
    }
    case "accountable_list":
      return Object.fromEntries(accountable);
    case "project_accountable":
      return { now: projectAccountable, choices: ["Me", { id: "user_sam", name: "Sam" }], version: projectAccountableVersion };
    case "project_accountable_set": {
      const { name, member, version } = args as { name: string; member: string | null; version: number };
      if (version !== projectAccountableVersion) throw { kind: "invalid", message: "Someone changed who is Accountable since" };
      const before = projectAccountable;
      projectAccountable = member ? { name, id: member, chosen: true } : { name: "Me", chosen: false };
      projectAccountableVersion += 1;
      return { now: projectAccountable, choices: ["Me", { id: "user_sam", name: "Sam" }], version: projectAccountableVersion, before };
    }
    case "room_task_changes":
      // The host's app checks these against its own Change, so the mock can't drop a field the app reads.
      return [...roomTaskChanges.slice(0, hostChanges), ...roomTaskAdded.slice(0, hostAdded)];
    // A guest's room: who is Accountable, as the host sends it with the tasks.
    case "room_accountable":
      return guestIn(a.id) ? {
        host: "Ana Lee", people: ["Ana Lee", "Sam"], choices: ["Ana Lee", { id: "user_sam", name: "Sam" }], viewers: [{ id: "user_vera", name: "Vera Cruz" }],
        project: { name: "Ana Lee", chosen: false },
        chosen: Object.fromEntries([...accountable].map(([b, e]) => [b, pickName(e)])),
        chosen_ids: Object.fromEntries([...accountable].flatMap(([b, e]) => (typeof e === "string" ? [] : [[b, e.id]]))),
        // The host's Mac sends its own default for each task whose default turns on a cited chat
        // message (its own or its epic's). The mock's host can't find who sent those, so each one
        // falls to the project owner, as `default_for` in accountable.rs does.
        defaults: await (async () => {
          const all = (await beads()) as { id: string; parent?: string; description?: string }[];
          const cites = (b?: { description?: string }) => /\bmsg-[0-9A-Z]{6,}/.test(b?.description ?? "");
          const byId = new Map(all.map((b) => [b.id, b]));
          return Object.fromEntries(all.filter((b) => cites(b) || cites(byId.get(b.parent ?? ""))).map((b) => [b.id, { name: "Ana Lee", from: "host" }]));
        })(),
      } : null;
    case "accountable_set": {
      const { name: raw, member, expect, expect_member } = args as { name?: string; member?: string; expect?: string; expect_member?: string };
      const name = String(raw ?? "").trim();
      const was = accountable.get(a.bead);
      const before = pickName(was);
      const beforeId = typeof was === "string" ? undefined : was?.id;
      if (expect !== undefined && (expect_member ? expect_member !== beforeId : expect.toLowerCase() !== (before ?? "").toLowerCase()))
        throw { kind: "invalid", message: `Someone changed who is Accountable since: it's ${before ?? "the default"} now` };
      const after = !name ? undefined : member ? { id: member, name } : name;
      if (after !== undefined) accountable.set(a.bead, after);
      else accountable.delete(a.bead);
      const changed = (before ?? "") !== name || beforeId !== member;
      if (changed) accountableLog.push({ bead: a.bead, at: Date.now(), by: "Me", before, after: name || null, ...(beforeId ? { before_id: beforeId } : {}), ...(member && name ? { after_id: member } : {}) });
      return { changed, before: before ?? "", ...(beforeId ? { before_id: beforeId } : {}) };
    }
    case "jobs_list":
      return jobsView();
    case "jobs_status":
      return Object.fromEntries([...jobs].filter(([, j]) => j.on).map(([k, j]) => {
        const s = jobStatus.get(k) ?? { version: j.version, blocked: 0, rules: [] };
        const rules = s.rules.map((r) => ({ ...r, breaks: r.breaks.filter((b) => !acceptedBreaks.has(`${k}:${r.id}:${b.bead}`)) }));
        const to_review = rules.reduce((n, r) => n + r.breaks.length, 0);
        return [k, { ...s, rules: rules.map((r) => ({ ...r, verdict: r.breaks.length ? "exception" : "checked" })), to_review, flag: to_review || s.blocked ? s.flag : null }];
      }));
    case "jobs_accept": {
      const { job, rule, bead, undo } = args as { job: string; rule: string; bead: string; undo: boolean };
      if (undo) acceptedBreaks.delete(`${job}:${rule}:${bead}`);
      else acceptedBreaks.add(`${job}:${rule}:${bead}`);
      return null;
    }
    case "jobs_start_over":
      return null;
    case "urgent_look":
      return a.id === "01SEEDLOCAL" && URGENT_BEADS.length ? urgentView() : null;
    case "urgent_lower":
    case "urgent_keep": {
      const ids = (args as { beads: string[] }).beads;
      const rows = urgentList.rows.filter((r) => ids.includes(r.id));
      urgentList.rows = urgentList.rows.filter((r) => !ids.includes(r.id));
      const lowered = cmd === "urgent_lower";
      if (lowered) for (const id of ids) priorities.set(id, 1);
      urgentList.answers.push({ id: Date.now(), kind: lowered ? "lowered" : "kept", at: Date.now(), rows, tasks: lowered ? Object.fromEntries(ids.map((id) => [id, "lowered"])) : {} });
      return urgentView();
    }
    case "urgent_undo": {
      const at = urgentList.answers.findIndex((x) => x.id === (args as { answer: number }).answer);
      const [x] = urgentList.answers.splice(at, 1);
      if (x.kind === "kept") urgentList.rows.push(...(x.rows as typeof urgentList.rows));
      else for (const id of Object.keys(x.tasks)) priorities.set(id, 0);
      return urgentView();
    }
    case "readings_list":
      return readingAnswers;
    case "reading_answer": {
      const { card, choice } = args as { card: Record<string, unknown> & { bead: string }; choice: string };
      const waits = mockStop.stopped ? "notice" : null;
      readingAnswers.push({ ...card, id: `r${readingAnswers.length + 1}`, choice, by: "Me", at: Date.now(), undone: null, waits });
      if (!waits) holdReading(card.bead, false);
      return [...readingAnswers];
    }
    case "reading_undo": {
      const x = readingAnswers.find((r) => r.id === (args as { answer: string }).answer)!;
      const told = x.waits === null;
      Object.assign(x, { undone: ["Me", Date.now()], waits: told && mockStop.stopped ? "notice" : null });
      holdReading(x.bead, true);
      return [...readingAnswers];
    }
    case "reading_retry":
      settleReadings();
      return [...readingAnswers];
    case "jobs_set": {
      const { job, after, expect } = args as { job: string; after: MockJob | null; expect: number };
      const log = jobChanges.get(job) ?? [];
      if (log.length !== expect) throw { kind: "refused", message: "Someone changed this job since you opened it. Its current rules are shown now" };
      const before = jobs.get(job);
      const next = after ?? log[log.length - 1];
      if (!next) throw { kind: "refused", message: "There's no change to undo" };
      let n = Math.max(0, ...[...jobs.values()].flatMap((j) => (j.rules ?? []).map((r) => Number(r.id.slice(1)) || 0)));
      const rules = (next.rules ?? []).map((r) => ({ ...r, id: r.id || `r${++n}` }));
      const same = JSON.stringify(before?.rules ?? []) === JSON.stringify(rules);
      jobs.set(job, { ...next, rules, version: (before?.version ?? 0) + (same ? 0 : 1) });
      jobChanges.set(job, [...log, before ?? { on: false, version: 0 }]);
      return jobsView();
    }
    case "audit_page":
    case "audit_log": {
      // A project's log as the backend reads it, for ?audit: a message, then the gate's
      // entries as src-tauri/src/room.rs writes them (its test reads the same file): a request and
      // its approval, a request and its denial, and an automatic YOLO approval; ?audit=broken also breaks its chain.
      const now = Date.now();
      const base = { project: a.id, credential: "unknown", retention: "keep", prev: "", accountable: "Marlow" };
      const minutesAgo = [40, 35, 25, 20, 5];
      const long = params.get("audit") === "long";
      const log = {
        broken_at: params.get("audit") === "broken" ? 3 : null,
        entries: [
          ...Array.from({ length: long ? 250 : 0 }, (_, i) => ({ ...base, id: `old${i}`, at: now - (400 - i) * 60_000, kind: "agent_message", action: "dragon wrote to Concierge", actor: { name: "dragon", kind: "agent" }, agent: "dragon", requester: "dragon", link: `agent:c${i}`, output: "sha256:0" })),
          { ...base, id: "a1", at: now - 50 * 60_000, kind: "message", action: "Marlow asked Concierge in Yoke", actor: { name: "Marlow", kind: "person" }, agent: "Concierge", agent_owner: { name: "Marlow" }, requester: "Marlow", approval: { mode: "not_required" }, link: `message:${auditedMessage(a.id)}` },
          ...gateEntries.map((e, i) => ({ ...base, ...e, id: `a${i + 2}`, at: now - minutesAgo[i] * 60_000 })),
        ],
      };
      if (cmd === "audit_log") return log;
      const total = log.entries.length;
      const end = (args as { before: number | null }).before ?? total;
      const from = Math.max(0, end - 100);
      return { entries: log.entries.slice(from, end), from, total, broken_at: log.broken_at, context: [] };
    }
    case "audit_message": {
      const entry = (args as { entry: string }).entry;
      // The denied request was never sent on, so the chat has no copy of it.
      if (entry === "a4" || entry === "a5") return "missing";
      const sent = thread(a.id).find((e) => e.type === "sent" && e.id === auditedMessage(a.id)) as { text?: string } | undefined;
      const words = entry === "a1" ? sent?.text ?? "" : entry.startsWith("old") ? "The build is **green**. Ready for review." : "Can dragon draft the launch post?";
      return { text: { words, host_only: words.includes("<!-- yoke:imessage ") } };
    }
    case "audit_download":
      return `${(args as { name: string }).name}.md`;
    case "bead_field_changes":
      return fieldLog.filter((c) => c.bead === a.bead).map(({ bead: _, ...c }) => c);
    case "accountable_history":
      return accountableLog.filter((c) => c.bead === a.bead).map(({ bead: _, ...c }) => c);
    case "bead_write": {
      // Changes the built-in set (a beads.local.json dump is re-read and stays as it is).
      // A check stands in for a slow bd (`__bdWriteMs`) or one that refuses the write (`__bdWriteFails`).
      const hooks = window as unknown as { __bdWriteMs?: number; __bdWriteFails?: unknown };
      if (hooks.__bdWriteMs) await new Promise((r) => setTimeout(r, hooks.__bdWriteMs));
      if (hooks.__bdWriteFails) throw hooks.__bdWriteFails;
      const b = SAMPLE_BEADS.find((x) => x.id === a.bead) as Record<string, unknown> | undefined;
      const w = (args as { write: { kind: string; title?: string; text?: string; status?: string } }).write;
      if (b && w.kind === "title") b.title = w.title;
      // As the backend does: a task nobody is Responsible for can't go In progress.
      if (b && w.kind === "status" && w.status === "in_progress" && b.issue_type !== "epic" && !String(b.assignee ?? "").trim())
        throw { kind: "refused", message: "Nobody is Responsible for this task yet. Pick who has it before it goes In progress." };
      if (b && w.kind === "status") {
        logField(a.bead, "status", b.status, w.status);
        b.status = w.status;
        // As bd does: only a closed task has a reason and a time it was closed.
        b.closed_at = w.status === "closed" ? new Date().toISOString() : null;
        b.close_reason = null;
        const labels = (b.labels ?? []) as string[];
        if (w.status !== "blocked" && labels.includes("needs-you")) {
          logField(a.bead, "label", "needs-you", null);
          b.labels = labels.filter((label) => label !== "needs-you");
        }
      }
      // As the backend does: each only from the state it expects.
      if (b && w.kind === "reopen") {
        if (b.status !== "closed") throw { kind: "changed", message: "Someone had already reopened the task." };
        logField(a.bead, "status", b.status, "open");
        Object.assign(b, { status: "open", closed_at: null, close_reason: null });
      }
      if (b && w.kind === "close") {
        if (b.status !== "open") throw { kind: "changed", message: "The task has changed since, so it wasn't closed. You can close it on the Board." };
        logField(a.bead, "status", b.status, "closed");
        Object.assign(b, { status: "closed", closed_at: new Date().toISOString(), close_reason: (w as { reason?: string }).reason });
      }
      if (b && w.kind === "rank") b.rank = (w as { rank?: number | null }).rank ?? null;
      if (b && w.kind === "assignee") {
        const to = (w as { assignee?: string }).assignee?.trim() || null;
        logField(a.bead, "assignee", b.assignee, to);
        b.assignee = to;
      }
      if (w.kind === "comment") comments.set(a.bead, [...(comments.get(a.bead) ?? []), { author: "Me", text: w.text!, created_at: new Date().toISOString() }]);
      return "Me";
    }
    case "update_schedule":
      // Stands in for the backend's first background check.
      if (!updated && autoUpdate() && params.get("update") === "ready")
        setTimeout(() => void emit("update-ready", { kind: "ready", version: "0.2.0" }), 1000);
      return { check_ms: 3_600_000, e2e_restart_ms: null };
    case "app_version":
      return updated ? "0.2.0" : version;
    case "help_tickets":
      return JSON.parse(localStorage.getItem("yoke-mock-help-tickets") ?? "{}");
    case "report_preview":
      // The shape src-tauri/src/report.rs builds.
      if ((args as { repair?: string }).repair) return { version, os: "macos 15.1 aarch64", diagnostics: repairFacts(mockStart ?? "failed") };
      return { version, os: "macos 15.1 aarch64", diagnostics: cleanLog() };
    case "log_copy_text":
      // What src-tauri/src/log_copy.rs builds: only what is known to be safe.
      await new Promise((r) => setTimeout(r, 300));
      return cleanLog();
    case "log_links":
      return mockLogLinks;
    case "log_link_make": {
      // What src-tauri/src/log_link.rs answers once yoke.is made the link, or with `?loglinks=off`,
      // while yoke.is makes none.
      await new Promise((r) => setTimeout(r, 300));
      if (params.get("loglinks") === "off") throw { kind: "failed", message: "yoke.is isn't making log links right now. You can still paste the copied logs." };
      const link = { url: `https://yoke.is/logs/${"5e".repeat(24)}`, expires_at: new Date(Date.now() + 7 * 86400e3).toISOString() };
      mockLogLinks = [link, ...mockLogLinks.filter((l) => l.url !== link.url)];
      return link;
    }
    case "log_link_delete":
      await new Promise((r) => setTimeout(r, 200));
      mockLogLinks = mockLogLinks.filter((l) => l.url !== (args as { url: string }).url);
      return "deleted";
    case "report_send":
      keepHelpTicket((args as { help?: string }).help);
      await new Promise((r) => setTimeout(r, 600));
      return { url: "https://yoke.is/support/t/#0123456789abcdef0123456789abcdef0123456789abcdef", diagnostics_dropped: false };
    // Support on yoke.is: a ticket's number, link and conversation, and the customer success group.
    // Each answer of yours gets support's reply on the next read.
    case "support_ticket_create": {
      await new Promise((r) => setTimeout(r, 400));
      if (params.get("support") === "fail") throw { kind: "support", message: "Support on yoke.is can't be reached right now. Try again in a few minutes." };
      const message = String(a.message).trim();
      mockTicket = {
        number: 42,
        subject: message.split("\n")[0].slice(0, 80),
        url: "https://yoke.is/support/t/#0123456789abcdef0123456789abcdef0123456789abcdef",
        status: "awaiting_support",
        messages: [{ role: "user", body: message, created_at: new Date().toISOString() }],
      };
      return mockTicket;
    }
    // The account's tickets, one made elsewhere among them; `?support=listfail` or `none` for the rest.
    case "support_tickets_mine": {
      await new Promise((r) => setTimeout(r, 300));
      if (params.get("support") === "listfail") throw { kind: "support", message: "Yoke couldn't reach yoke.is. Check your connection and try again." };
      if (params.get("support") === "none") return { tickets: [], more: false };
      const rows = [...(mockTicket ? [mockTicket] : []), ...mockOldTickets];
      return { more: false, tickets: rows.map((t) => ({ number: t.number, subject: t.subject, status: t.status, updated_at: t.messages.at(-1)!.created_at, url: t.url, signed_in: t.number !== 17 })) };
    }
    case "support_ticket_read": {
      const old = mockOldTickets.find((t) => t.number === Number(a.number) && t.url === a.link);
      if (old) {
        await new Promise((r) => setTimeout(r, 200));
        return structuredClone(old);
      }
      if (!mockTicket || mockTicket.number !== Number(a.number)) throw { kind: "support", message: "Yoke doesn't have that ticket's link on this Mac any more." };
      if (params.get("support") === "replaced") throw { kind: "support-link", message: "This ticket's link no longer works. If you replaced it, open the ticket from Your tickets on yoke.is." };
      if (mockTicket.messages.at(-1)?.role === "user") {
        mockTicket.messages.push({ role: "admin", body: "Thanks, we're looking into it. Which version of Yoke are you on?", created_at: new Date().toISOString() });
        mockTicket.status = "awaiting_user";
      }
      return mockTicket;
    }
    case "support_ticket_send": {
      const old = mockOldTickets.find((t) => t.number === Number(a.number) && t.url === a.link);
      if (old) {
        old.messages.push({ role: "user", body: String(a.message).trim(), created_at: new Date().toISOString() });
        old.status = "awaiting_support";
        return structuredClone(old);
      }
      if (!mockTicket || mockTicket.number !== Number(a.number)) throw { kind: "support", message: "Yoke doesn't have that ticket's link on this Mac any more." };
      if (params.get("support") === "replaced") throw { kind: "support-link", message: "This ticket's link no longer works. If you replaced it, open the ticket from Your tickets on yoke.is." };
      mockTicket.messages.push({ role: "user", body: String(a.message).trim(), created_at: new Date().toISOString() });
      mockTicket.status = "awaiting_support";
      return mockTicket;
    }
    case "support_team":
      return mockSupport.members;
    case "whats_new":
      if (params.get("release") === releasedNotes.version) {
        const seen = localStorage.getItem("yoke-mock-release-seen");
        return (a.again || seen !== releasedNotes.version) ? releasedNotes : null;
      }
      // After the mock's restart (`updated=1`), once until "Got it"; from the label, always.
      if (params.get("updated") === "slow") await new Promise((r) => setTimeout(r, 2500));
      if (!updated || (!a.again && localStorage.getItem("yoke-mock-seen") === "0.2.0")) return null;
      // The mock updates to 0.2.0; its notes are v0.1.10's, the first written with demos.
      return { version: "0.2.0", notes: WHATS_NEW_NOTES };
    case "whats_new_seen":
      if (params.get("release") === releasedNotes.version) {
        localStorage.setItem("yoke-mock-release-seen", String(a.version));
        return null;
      }
      localStorage.setItem("yoke-mock-seen", String(a.version));
      return null;
    case "update_check": {
      updateChecks.push(new Date().toISOString());
      await new Promise((r) => setTimeout(r, 1000));
      const mode = params.get("update") ?? "none";
      if (updated || mode === "none") return { kind: "up-to-date" };
      if (mode === "error") return { kind: "error", message: "could not reach the release server" };
      return { kind: "ready", version: "0.2.0" };
    }
    case "update_restart": {
      const next = new URL(location.href);
      next.searchParams.set("updated", "1");
      setTimeout(() => location.replace(next), 300);
      return null;
    }
    case "room_device_code":
    case "room_device_admit": {
      const r = rooms.get(a.id) as { device_asks?: MockDevice[] } | undefined;
      const ask = r?.device_asks?.find((x) => x.id === a.ask);
      if (!r || !ask) throw { kind: "failed", message: "That device isn't waiting any more." };
      if (cmd === "room_device_code") {
        if (deviceCodes.get(ask.id) !== a.code) throw { kind: "failed", message: "The codes don't match. Someone may be in the way." };
        ask.matched = true;
      } else r.device_asks = r.device_asks!.filter((x) => x !== ask);
      return structuredClone(r);
    }
    case "guest_device_ask":
      guestDevice = { step: "asked", code: null };
      setTimeout(() => { guestDevice = { step: "code", code: "123456" }; void emit("guest-changed", null); }, 600);
      return guestView();
    case "guest_device_confirm":
      guestDevice = { step: "confirmed", code: "123456" };
      return guestView();
    case "room_view": {
      // The app leaves dismissed requests out of the view.
      const r = rooms.get(a.id) as { requests?: { status: string }[] } | undefined;
      return r ? { ...r, requests: r.requests?.filter((q) => q.status !== "dismissed") } : null;
    }
    case "room_domains":
      return params.has("domains") ? { domains: mockDomains, not_set_up: params.get("domains") === "off" } : null;
    case "room_domain_add": {
      const domain = String(a.domain ?? "").trim().toLowerCase();
      if (["gmail.com", "outlook.com", "yahoo.com"].includes(domain))
        throw { kind: "failed", message: "Free email domains like gmail.com can't be added. Invite people by email instead." };
      if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) throw { kind: "failed", message: `${domain} isn't a domain. Type one like example.com.` };
      if (mockDomains.length >= 10) throw { kind: "failed", message: "This project is shared with 10 domains already. Remove one to add another." };
      const had = mockDomains.find((d) => d.domain === domain);
      if (had && had.role !== a.role) throw { kind: "failed", message: `${domain} is already shared at another role. Remove it, then add it again to change its role.` };
      const added = had ?? { domain, role: a.role, created: Date.now(), joined: 0 };
      if (!had) mockDomains = [...mockDomains, added];
      return added;
    }
    case "room_domain_remove": {
      const had = mockDomains.find((d) => d.domain === a.domain);
      if (!had) throw { kind: "failed", message: `This project isn't shared with ${a.domain}.` };
      mockDomains = mockDomains.filter((d) => d !== had);
      return { domain: had.domain, removed: had.joined };
    }
    // Direct messages: the host is host-me, a guest user_sam (dm.rs keeps them per project).
    case "support_dm_team":
      supportAsked(a);
      return { ok: true, members: mockSupport.members };
    case "support_dm_list": {
      supportAsked(a);
      const after = Number(a?.after ?? 0);
      const conversations = mockSupport.conversations
        .map((c) => ({ ...c, messages: c.messages.filter((m) => m.id > after) }))
        .filter((c) => c.messages.length || (after === 0 && c.blocked));
      const last = Math.max(after, ...conversations.flatMap((c) => c.messages.map((m) => m.id)));
      return { ok: true, member: mockSupport.member, conversations, last, next: null };
    }
    case "support_ticket_updates": {
      supportAsked(a);
      const at = (min: number) => new Date(Date.now() - min * 60e3).toISOString();
      return { ok: true, member: params.has("supporttickets"), more: false, tickets: !params.has("supporttickets") ? [] : [
        { number: 143, kind: "new", subject: "The Board stays empty after a restart", message: 31, body: "It worked yesterday. Now every column says there are no tasks, and reloading the window or signing out and in again changes nothing at all.", created_at: at(4), url: "https://yoke.is/admin#t143" },
        { number: 139, kind: "message", subject: "Can't hear Speak", message: 29, body: "Still quiet after I picked another output.", created_at: at(50), url: "https://yoke.is/admin#t139" },
        { number: 131, kind: "reply", subject: "Invite link expired", message: 24, body: "Invite links last a week. Make a new one in People.", created_at: at(300), url: "https://yoke.is/support/t/#mock" },
      ] };
    }
    case "support_dm_send": {
      supportAsked(a);
      const message = String(a?.message ?? "").trim();
      if (!message) throw { kind: "invalid", message: "Write a message first." };
      let c = a?.conversation != null ? mockSupport.conversations.find((x) => x.id === Number(a.conversation)) : mockSupport.conversations.find((x) => x.with.handle === a?.to);
      if (!c) {
        const to = mockSupport.members.find((m) => m.handle === a?.to);
        if (!to) throw { kind: "invalid", message: "That person can't be reached here any more." };
        c = { id: mockSupport.conversations.length + 1, as: "user", with: to, messages: [] };
        mockSupport.conversations.push(c);
      }
      const id = ++mockSupport.ids;
      c.messages.push({ id, from: "me", body: message, created_at: new Date().toISOString() });
      return { ok: true, conversation: c.id, message: id };
    }
    case "support_dm_block":
      supportAsked(a);
      for (const c of mockSupport.conversations) if (c.id === Number(a?.conversation)) c.blocked = Boolean(a?.on);
      return { ok: true, blocked: Boolean(a?.on) };
    case "self_dm_list":
      supportAsked(a);
      return mockSelf.notes;
    case "self_dm_add": {
      supportAsked(a);
      const text = String(a?.text ?? "").trim();
      if (!text) throw { kind: "account", message: "Type a message first" };
      mockSelf.notes = [...mockSelf.notes, { id: `dm-self-${mockSelf.notes.length}`, text, when: Date.now() }];
      return null;
    }
    case "self_dm_delete":
      supportAsked(a);
      mockSelf.deleted = mockSelf.notes;
      mockSelf.notes = [];
      return null;
    case "self_dm_undelete": {
      supportAsked(a);
      const back = mockSelf.deleted;
      mockSelf.deleted = null;
      if (back) mockSelf.notes = [...back, ...mockSelf.notes];
      return back !== null;
    }
    case "dm_conversations":
    case "dm_conversation":
    case "dm_read":
    case "dm_send":
    case "dm_resend":
    case "dm_forget":
    case "dm_unforget": {
      const me = guestIn(a.id) ? "user_sam" : "host-me";
      const of = mockDms.get(a.id) ?? new Map<string, MockDm[]>();
      mockDms.set(a.id, of);
      const shown = (m: MockDm) => ({ ...m });
      if (cmd === "dm_conversations") {
        const conversations = [...of].filter(([, ms]) => ms.length).map(([w, ms]) => ({
          with: w, last: shown(ms[ms.length - 1]),
          unread: ms.filter((m) => m.from !== me && m.when > (mockDmRead.get(`${a.id}|${w}`) ?? 0)).length,
        })).sort((x, y) => y.last.when - x.last.when);
        return { me, conversations };
      }
      if (cmd === "dm_conversation") {
        const messages = (of.get(a.with) ?? []).map((m) => (a.have?.includes(m.id) ? { ...m, picture: undefined } : shown(m)));
        (window as unknown as { __dmPictures?: number[] }).__dmPictures?.push(messages.filter((m) => m.picture).length);
        return { me, messages };
      }
      if (cmd === "dm_read") {
        mockDmRead.set(`${a.id}|${a.with}`, Math.max(mockDmRead.get(`${a.id}|${a.with}`) ?? 0, Number(a.at)));
        return null;
      }
      if (cmd === "dm_forget") {
        const had = of.get(a.with) ?? [];
        if (!had.length) throw { kind: "invalid", message: "There's no conversation with them here to delete" };
        mockDmDeleted.set(`${a.id}|${a.with}`, had);
        of.delete(a.with);
        return null;
      }
      if (cmd === "dm_unforget") {
        const kept = mockDmDeleted.get(`${a.id}|${a.with}`);
        if (!kept) return false;
        mockDmDeleted.delete(`${a.id}|${a.with}`);
        const since = of.get(a.with) ?? [];
        of.set(a.with, [...kept, ...since.filter((m) => !kept.some((k) => k.id === m.id))]);
        return true;
      }
      const list = of.get(a.to) ?? [];
      if (cmd === "dm_resend") {
        const m = list.find((x) => x.id === a.message && x.from === me);
        if (!m) throw { kind: "invalid", message: "That message isn't one you sent here" };
        setTimeout(() => { m.delivered = true; m.picture_unconfirmed = false; }, 1200);
        return null;
      }
      const text = String(a.text ?? "").trim();
      if (!text) throw { kind: "invalid", message: "Type a message first" };
      if (guestIn(a.id) && params.get("access") === "viewer" && !list.some((m) => m.from === a.to))
        throw { kind: "invalid", message: "A Viewer can answer a direct message but can't start one" };
      const now = Date.now();
      const m: MockDm = { id: `dm-${now}`, from: me, to: a.to, text, ...(a.picture ? { picture: a.picture } : {}), at: now, delivered: false, when: now };
      of.set(a.to, [...list, m]);
      if (!text.includes("OFFLINE")) setTimeout(() => { m.delivered = true; m.picture_unconfirmed = !!m.picture && text.includes("OLDER"); }, 1200);
      return null;
    }
    case "room_create": {
      if (params.get("quota") === "full")
        throw { kind: "failed", message: "You've reached 50 shared projects. Stop sharing one you no longer use to share another." };
      const r = { online: !cutOff, cut_off: cutOff, movable: params.has("testserver"), members: [{ id: "m1", name: "Sam", admitted: false, role: "collaborator" }, { id: "m2", name: "Ada", admitted: true, role: "viewer" }], held: [] };
      rooms.set(a.id, r);
      return r;
    }
    case "room_move": {
      const r = rooms.get(a.id) as Record<string, unknown> | undefined;
      if (!r) throw { kind: "failed", message: "this project isn't shared" };
      const moved = { ...r, movable: false, moved: true };
      rooms.set(a.id, moved);
      return moved;
    }
    // The test-server room's secret links, after a move.
    case "room_old_links":
      return oldLinks;
    case "room_old_link_revoke":
      oldLinks = oldLinks.filter((l) => l.id !== a.link);
      return null;
    // Your rooms: one for an open project, one opened elsewhere, one on the test server; ?quota=full refuses a new one.
    case "room_owned":
      if (params.get("sharedlist") === "down" || (params.get("sharedlist") === "once" && ownedReads++ > 0))
        return { rooms: [], quota: null, asked: ["https://yoke.is"], unlisted: [{ relay: "https://yoke.is", server: "Yoke's server", kind: "passing", message: "Yoke can't reach the sharing service. Check your connection, then try again." }] };
      return { rooms: ownedRooms, quota: 50, asked: ["https://yoke.is", "https://relay-staging.yoke.is"], unlisted: [] };
    case "room_delete":
      if (params.get("stopsharing") === "lost") throw { kind: "passing", message: "Yoke can't reach the sharing service. Check your connection, then try again." };
    {
      const old = ownedRooms.some((r) => r.room === a.room && "old_room" in r);
      ownedRooms = ownedRooms.filter((r) => r.room !== a.room);
      return old;
    }
    case "room_invite_email":
      if (params.get("invitemail") === "down") throw { kind: "invite_not_emailed", message: "Yoke couldn't email the invite, so its link was turned off. You can send a new one yourself." };
      return Math.random().toString(16).slice(2, 18).padEnd(16, "0");
    case "room_invite":
      return { id: Math.random().toString(16).slice(2, 18).padEnd(16, "0"), link: `https://yoke.is/join#mock-invite${a.bead ? `&b=${a.bead}` : ""}` };
    // Secret links: one live link per role per project, the same link until it is revoked or runs
    // out (`lasts` milliseconds after it was made).
    case "room_link": {
      const list = mockLinks.get(a.id) ?? [];
      let link = list.find((l) => l.role === a.role && mockLive(l));
      if (!link) {
        const id = Math.random().toString(16).slice(2, 18).padEnd(16, "0");
        const now = Date.now();
        link = { id, role: a.role, url: `https://yoke.is/join#mock-link-${a.role}-${id.slice(0, 6)}`, created: now, joined: 0, expires: a.lasts ? now + Number(a.lasts) : null };
        mockLinks.set(a.id, [...list, link]);
        return link;
      }
      // Already there: like the real one, handed out without its count.
      return { ...link, joined: null };
    }
    case "room_link_lasts": {
      const link = (mockLinks.get(a.id) ?? []).find((l) => l.id === a.link);
      if (!link) throw new Error("That link was revoked, so it can't be changed.");
      link.expires = a.lasts ? Date.now() + Number(a.lasts) : null;
      return link.expires;
    }
    // The secret links, and the invite history: those links, and with ?members=N a past that
    // shows each state.
    case "room_invites": {
      const day = 86_400_000;
      const now = Date.now();
      const open = (mockLinks.get(a.id) ?? []).map((l) => ({ id: l.id, role: l.role, reusable: true, created: l.created, expires: l.expires, status: mockLive(l) ? "active" : "expired", revoked: null, by: "host", revoked_by: null, people: [] }));
      const past = params.has("members") && a.id === "01SEEDLOCAL"
        ? [
            { id: "h1", role: "owner", reusable: false, created: now - 2 * day, expires: now + 5 * day, status: "used", revoked: null, by: "host", revoked_by: null, people: ["mw"] },
            { id: "h2", role: "collaborator", reusable: true, created: now - 4 * day, expires: null, status: "revoked", revoked: now - day, by: { owner: "m0" }, revoked_by: { owner: "m0" }, people: ["m1", "m2"] },
            { id: "h3", role: "viewer", reusable: false, created: now - 12 * day, expires: now - 5 * day, status: "expired", revoked: null, by: "host", revoked_by: null, people: [] },
          ]
        : [];
      return { links: (mockLinks.get(a.id) ?? []).filter(mockLive), history: [...open, ...past].sort((x, y) => y.created - x.created) };
    }
    case "room_link_revoke":
      mockLinks.set(a.id, (mockLinks.get(a.id) ?? []).filter((l) => l.id !== a.link));
      return false;
    case "room_links_revoke_all": {
      const n = (mockLinks.get(a.id) ?? []).length;
      mockLinks.delete(a.id);
      return { links: n, invites: 0 };
    }
    // The mock room has no guests: what the host draws goes nowhere, and nothing comes in.
    case "room_canvas_send":
    case "room_canvas_cursor":
    case "guest_canvas_cursor":
      return null;
    case "room_canvas_take":
      return { parts: [], cursors: [], asks: [] };
    case "room_canvas_send_for":
    case "room_canvas_refuse":
      return null;
    // As an Owner guest (?mode=guest&access=owner), the mock host's app answers: Kim waits for Admit.
    case "guest_invite":
      await new Promise((r) => setTimeout(r, 300));
      // Shaped like the real single-use invite: the role is the host's record, not in the link.
      return `https://yoke.is/join/mock#i=invite-${a.role}&w=mock&n=${encodeURIComponent(a.name)}`;
    // The mock host's app puts Sam in a public channel, or takes them out, as room.rs's set_joined.
    case "guest_channel_join": {
      const { channel: id, join } = args as { channel: string; join: boolean };
      await new Promise((r) => setTimeout(r, 300));
      if (cutOff) throw CUT_OFF;
      const c = mockChannels(a.id).channels.find((x) => x.id === id && (!x.people || x.people.includes("user_sam")));
      if (!c) throw { kind: "invalid", message: "That channel is gone. Choose another one." };
      if (c.joined) c.joined = [...c.joined.filter((m) => m !== "user_sam"), ...(join ? ["user_sam"] : [])];
      return null;
    }
    // An Owner's new agent: the mock host's app starts it, as its own Add agents would.
    case "guest_hire": {
      await new Promise((r) => setTimeout(r, 600));
      if (params.get("access") !== "owner") throw { kind: "invalid", message: "Only an Admin who has been let in can add agents." };
      if (cutOff) throw CUT_OFF;
      const project = find(a.id);
      if (!project) throw { kind: "invalid", message: "That project is no longer here." };
      const swarm = swarmOf(project);
      const occupied = [...status.agents.map((x) => x.name), ...hiredCooks.filter((c) => c.swarm === swarm).map((c) => c.name), "sous", "Concierge"];
      if (occupied.some((n) => n.toLowerCase() === a.name.toLowerCase())) throw { kind: "invalid", message: `${a.name} is already used or reserved here: choose another name.` };
      if (params.has("held")) {
        const state = (["starting", "room"] as const).find((s) => s === params.get("held")) ?? "waiting";
        guestHires.push({ id: `hire-${guestHires.length + 1}`, name: a.name, state });
        // The host's answer reaches the real guest as a room frame, and the room loop then fires guest-changed.
        void emit("guest-changed", null);
        return { state: state === "waiting" ? state : "starting", name: a.name };
      }
      hiredCooks.push({ name: a.name, backend: a.backend, swarm });
      registerMockAgent(a.id, a.name, a.backend);
      void emit("guest-changed", null);
      return { state: "added", name: a.name };
    }
    // As GuestRoom::withdraw_offer and offer_again: Withdraw waits for the host's Yoke to take the
    // agent out (never with myagents=away; it refuses with myagents=refuses). Offer again puts it back at once, except one the host
    // removed, which the mock host holds for its Approve.
    case "guest_withdraw_agent":
    case "guest_offer_agent": {
      await new Promise((r) => setTimeout(r, 300));
      if (params.has("offersfail")) throw { kind: "failed", message: params.get("offersfail") };
      const o = guestOffers.find((x) => x.name.toLowerCase() === String(a.name).toLowerCase());
      const running = mockNodeAgents.find((n) => n.life === "running" && n.name.toLowerCase() === String(a.name).toLowerCase());
      if (!o && cmd === "guest_offer_agent" && running) {
        guestOffers.push({ name: running.name, runtime: running.runtime, state: "approved" });
        return guestOffers.map((x) => ({ ...x }));
      }
      if (!o) throw { kind: "invalid", message: "That agent isn't one you offered to this project." };
      if (cmd === "guest_offer_agent" && o.chosen === false && o.state === "approved") {
        o.chosen = true;
        return guestOffers.map((x) => ({ ...x }));
      }
      if (cmd === "guest_offer_agent") o.state = o.state === "removed" ? "waiting" : "approved";
      else if (o.state === "declined" || o.state === "removed") o.state = "withdrawn";
      else if (o.state !== "withdrawn") {
        o.state = "withdrawing";
        if (params.get("myagents") !== "away") {
          setTimeout(() => {
            if (o.state !== "withdrawing") return;
            if (params.get("myagents") === "refuses") Object.assign(o, { state: "refused", withdraw: true, error: "Withdraw didn't go through: relay error" });
            else o.state = "withdrawn";
            void emit("guest-changed", null);
          }, 1500);
        }
      }
      return guestOffers.map((x) => ({ ...x }));
    }
    // As Guest::answer_agent_ask: Approve sends it on to the agent, Deny tells its sender.
    case "guest_answer_agent_ask": {
      await new Promise((r) => setTimeout(r, 300));
      const { ask, yes } = args as { ask: string; yes: boolean };
      if (guestAgentAsks.find((x) => x.id === ask)?.text.includes("MOCK-REFUSE")) throw { kind: "invalid", message: "Everything is stopped. Resume, then try again." };
      ownerAgentCalls.push(["answer", ask, yes]);
      guestAgentAsks = guestAgentAsks.flatMap((x) => (x.id !== ask ? [x] : yes ? [{ ...x, waiting: false }] : []));
      return null;
    }
    // As HostRoom::ask_owner_agent: the message goes in the thread, with a line on where it stands.
    case "owner_agent_ask": {
      if (a.text.includes("MOCK-REFUSE")) throw { kind: "invalid", message: "Sam Ortiz's agent can't take messages until Sam Ortiz opens the newest Yoke." };
      ownerAgentCalls.push(["ask", a.member, a.agent, a.text, a.channel ?? null]);
      const id = `01ASK${Date.now()}`;
      const author = guestIn(a.id) ? { author: { id: "user_sam", name: "Sam", role: "guest" as const } } : {};
      record(a.id, { type: "bot", id, at: Date.now(), alias: a.agent, role: "me", from: "me", text: a.text, ...author });
      placeInChannel(a.id, id, a.channel);
      record(a.id, { type: "bot", id, at: Date.now() + 1, alias: a.agent, role: "note", from: "", text: `Waiting for Sam Ortiz to approve this for ${a.agent}.` });
      // A joined project's window reads its thread again when the room changes, not on thread-changed.
      if (guestIn(a.id)) void emit("guest-changed", a.id);
      return null;
    }
    case "guest_dismiss": {
      const at = guestHires.findIndex((x) => x.id === a.msg);
      if (at >= 0) guestHires.splice(at, 1);
      return null;
    }
    case "check_in":
      return null;
    case "check_ins":
      // `?checkins=none`: an older Yoke hosts it, or nobody has checked in.
      if (params.get("checkins") === "none") throw { kind: "room", message: "not a Library ask: unknown variant `check_ins`." };
      return { host: 20, people: { m0: 150, user_ana: 1500 } };
    case "guest_members": {
      await new Promise((r) => setTimeout(r, 300));
      if (a.act === "admit") ownerGuests = ownerGuests.map((m) => (m.id === a.member ? { ...m, admitted: true } : m));
      if (a.act === "remove") ownerGuests = ownerGuests.filter((m) => m.id !== a.member);
      return ownerGuests;
    }
    case "guest_links":
    case "guest_link":
    case "guest_link_revoke": {
      await new Promise((r) => setTimeout(r, 300));
      if (cmd === "guest_link" && !ownerLinks.some((l) => l.role === a.role))
        ownerLinks = [...ownerLinks, { id: `mock-${a.role}`, role: a.role, url: `https://yoke.is/join/mock#k=mock&i=${a.role}&n=${encodeURIComponent(a.name)}`, created: Date.now(), joined: 0 }];
      if (cmd === "guest_link_revoke") ownerLinks = ownerLinks.filter((l) => l.id !== a.link);
      return ownerLinks;
    }
    // As a guest, a Send to agents: the mock host takes it like a message.
    case "guest_canvas_ask":
      if (cutOff) throw CUT_OFF;
      await new Promise((r) => setTimeout(r, 300));
      return null;
    // As a guest (?mode=guest), the mock plays the host: every task has two canvases, each
    // with a box on it, and `window.__hostDraw("bead/canvas")` has the host draw another
    // while the tab is open.
    case "guest_canvas_send":
      await (await mockHost()).room.receive((a.parts as unknown as Part[]).map((p) => ({ ...p, from: "user_sam" })));
      return null;
    case "guest_canvas_take":
      return { parts: hostSent.splice(0), resync: false, cursors: hostCursors.splice(0) };
    // Your phone: a stand-in QR code (a real one is drawn by the Rust side), and one paired phone.
    case "phone_pair":
      phonePaired = true;
      return {
        link: "yoke://pair/mock#k=mock",
        svg: "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 21 21'><rect width='21' height='21' fill='#fff'/><path d='M1 1h7v7H1zM13 1h7v7h-7zM1 13h7v7H1zM10 10h2v2h-2zM14 14h3v3h-3z' fill='#15140F'/></svg>",
      };
    case "phone_devices":
      return { paired: phonePaired, devices: phones, error: null };
    case "phone_unpair":
      phones = [];
      phonePaired = false;
      return null;
    case "room_join_request": {
      // Admit marks the request invited (the relay emails it); Dismiss hides it; Undo of either opens it again.
      const r = rooms.get(a.id) as { requests?: { member: string; status: string }[] } | undefined;
      const x = r?.requests?.find((q) => q.member === a.member);
      if (!r || !x) throw { kind: "failed", message: "That request to join is gone: they may have joined already." };
      if (a.act === "admit" && params.get("invitemail") === "down")
        throw { kind: "invite_not_emailed", message: "Yoke couldn't email them the invite, so its link was turned off and their request is open again. You can send a new one yourself." };
      if (a.act === "admit") x.status = "invited";
      if (a.act === "reopen" || a.act === "uninvite") x.status = "open";
      if (a.act === "dismiss") x.status = "dismissed";
      return null;
    }
    case "room_act": {
      if (a.act === "close") rooms.delete(a.id);
      // Admit lets a waiting member in; Remove takes them out.
      const r = rooms.get(a.id) as { members: { id: string; admitted: boolean }[] } | undefined;
      if (r && a.act === "admit") r.members = r.members.map((m) => (m.id === a.member ? { ...m, admitted: true } : m));
      if (r && a.act === "revoke") r.members = r.members.filter((m) => m.id !== a.member);
      // Approve and Deny answer a held request, which then stops waiting.
      const held = r as { held?: { member: string; id: string }[] } | undefined;
      if (held?.held && (a.act === "approve" || a.act === "discard") && !queuesHire(a)) held.held = held.held.filter((m) => !(m.member === a.member && m.id === a.msg));
      const listed = held as { added?: { member: string; id: string }[] } | undefined;
      if (listed?.added && a.act === "discard") listed.added = listed.added.filter((m) => !(m.member === a.member && m.id === a.msg));
      // As HostRoom::remove_agent: the host's Remove of an Owner's approved agent.
      const owned = r as { owner_agents?: { member: string; name: string; waiting?: boolean }[] } | undefined;
      if (a.act === "stop_agent") ownerAgentCalls.push(["stop", a.member, a.agent]);
      if (a.act === "remove_agent") {
        const at = owned?.owner_agents?.findIndex((x) => x.member === a.member && !x.waiting && x.name.toLowerCase() === a.agent.toLowerCase()) ?? -1;
        if (at < 0) throw { kind: "invalid", message: "That agent is no longer in the project" };
        owned!.owner_agents!.splice(at, 1);
      }
      return rooms.get(a.id) ?? null;
    }
    case "voices_get":
      return mockVoices();
    case "voices_set": {
      const v = mockVoices();
      // A change sets a default and drops any agent's own choice, as the app does.
      const c = a.change as unknown as { kind: string; source?: string; voice?: string | null; speed?: number | null };
      if (c.kind === "voice") (v.voices[c.source!] ??= { agents: {} }).default = c.voice ?? null;
      else v.speed.default = c.speed ?? null;
      v.speed.agents = {};
      for (const [k, src] of Object.entries(v.voices)) {
        src.agents = {};
        if (src.default == null) delete v.voices[k];
      }
      localStorage.setItem(VOICES_KEY, JSON.stringify(v));
      return v;
    }
    case "ai_status": {
      const enabled = localStorage.getItem("yoke-mock-ai") !== "off";
      const unavailable = params.has("credits-unavailable") || params.has("verify-email");
      const value = Number(localStorage.getItem("yoke-mock-credit-units") ?? (Number(params.get("credits") ?? 100) * 1_000_000));
      const balance = unavailable ? null : Math.max(0, value);
      return { enabled, active: enabled && balance !== null && balance > 0, balance_units: balance, units_per_credit: 1_000_000, verify_email_url: params.has("verify-email") ? "https://yoke.is/sign-in/verify-email" : null, problem: params.has("verify-email") ? "To use credits, verify your email address in Settings, under Credits." : unavailable ? "Credits are unavailable. Try again shortly." : null };
    }
    case "set_ai_enabled":
      localStorage.setItem("yoke-mock-ai", a.on ? "on" : "off");
      return a.on;
    // Read-aloud: one credit per started 1,000 spoken characters, debited from the mock balance.
    case "tts_charge": {
      if (localStorage.getItem("yoke-mock-ai") === "off") return { status: "ai_off" };
      if (params.has("credits-unavailable")) return { status: "unavailable" };
      if (Number(a.chars) > 100_000) return { status: "too_long" };
      const balance = Number(localStorage.getItem("yoke-mock-credit-units") ?? (Number(params.get("credits") ?? 100) * 1_000_000));
      const cost = Math.max(1, Math.ceil(Number(a.chars) / 1000)) * 1_000_000;
      if (balance < cost) return { status: "no_credits" };
      localStorage.setItem("yoke-mock-credit-units", String(balance - cost));
      return { status: "ok", balance_units: balance - cost };
    }
    case "set_auto_update":
      localStorage.setItem(AUTO_KEY, a.on ? "on" : "off");
      return a.on;
    case "set_switch_at":
      localStorage.setItem(SWITCH_AT_KEY, String(a.percent));
      return a.percent;
    case "set_move_paused":
      localStorage.setItem(MOVE_PAUSED_KEY, String(a.on));
      return a.on;
    case "usage_view": return { ...usageMock };
    case "usage_noted": case "usage_count": case "usage_day":
      // As the Mac does: nothing counts before the note is up.
      if (cmd === "usage_noted" || !usageMock.ask || usageCalls.some((c) => c.cmd === "usage_noted")) usageCalls.push({ cmd, ...a });
      return null;
    case "usage_set":
      Object.assign(usageMock, { on: a.on, ask: false });
      usageCalls.push({ cmd, ...a });
      if (params.get("usage") === "stuck") throw { kind: "failed", message: "Off until you quit Yoke, but that couldn't be saved. Try again." };
      return a.on;
    case "usage_sent_show": return null;
    case "set_builder_index":
      localStorage.setItem(BUILDER_INDEX_KEY, String(a.on));
      if (a.on) builderIndexConsent();
      else localStorage.removeItem(BUILDER_INDEX_CONSENT_KEY);
      return a.on;
    case "set_builder_index_account": {
      const username = String(a.username ?? "").trim();
      if (!username) throw { kind: "invalid", message: "Enter your Builder Index username." };
      if (localStorage.getItem(BUILDER_INDEX_USER_KEY) !== username) localStorage.removeItem(BUILDER_INDEX_CONSENT_KEY);
      localStorage.setItem(BUILDER_INDEX_USER_KEY, username);
      if (String(a.key ?? "").trim()) localStorage.setItem(BUILDER_INDEX_HAS_KEY, "true");
      builderIndexConsent();
      return null;
    }
    case "forget_builder_index":
      for (const k of [BUILDER_INDEX_KEY, BUILDER_INDEX_USER_KEY, BUILDER_INDEX_HAS_KEY, BUILDER_INDEX_CONSENT_KEY]) localStorage.removeItem(k);
      return null;
    case "set_agent_sessions":
      localStorage.setItem(AGENT_SESSIONS_KEY, a.on ? "on" : "off");
      return a.on;
    case "set_commit_sessions":
      localStorage.setItem(COMMIT_SESSIONS_KEY, String(a.on));
      return a.on;
    case "set_backlog_sweep":
      localStorage.setItem(BACKLOG_SWEEP_KEY, String(a.enabled));
      return a.enabled;
    case "set_lead_audit":
      localStorage.setItem(LEAD_AUDIT_KEY, String(a.on));
      return a.on;
    case "account_rename": {
      const acc = savedAccounts.find((x) => x.id === a.id);
      if (acc) acc.label = a.label;
      return null;
    }
    case "account_trust": {
      const acc = savedAccounts.find((x) => x.id === a.id);
      if (acc) acc.trust_projects = a.allow;
      return null;
    }
    case "account_sign_in_again": {
      const acc = savedAccounts.find((x) => x.id === a.id);
      if (acc) Object.assign(acc, { pending: true, signInAt: Date.now() + 2500 });
      return null;
    }
    // The Terminal sign-in of `&signedout` finishes 2.5 s after Sign in again.
    case "account_pending_done": {
      const acc = savedAccounts.find((x) => x.pending);
      if (!acc || Date.now() < Number(acc.signInAt)) return !acc;
      Object.assign(acc, { pending: false, logged_in: true, sign_in: "in", meter: null });
      return true;
    }
    // Stop using token: the account is back on its folder login.
    case "account_stop_token": {
      const acc = savedAccounts.find((x) => x.id === a.id);
      if (!acc?.keychain || !acc.keeps_folder) throw { kind: "invalid", message: `${acc?.label ?? a.id} has no folder login to go back to; remove it instead` };
      Object.assign(acc, { keychain: false, keeps_folder: false, token_ends: null });
      return null;
    }
    case "account_keep_duplicate": {
      const acc = savedAccounts.find((x) => x.id === a.id);
      if (acc) acc.duplicate_of = null;
      return null;
    }
    // Knightwatch reviews: `?knightwatch=unreadable` fails to load; modes are kept in localStorage.
    case "knightwatch_settings":
      if (params.get("knightwatch") === "unreadable") throw { kind: "failed", message: "expected value at line 1 column 2" };
      return { modes: JSON.parse(localStorage.getItem("yoke-mock-knightwatch") ?? "{}") };
    case "set_knightwatch_mode": {
      const modes = { ...JSON.parse(localStorage.getItem("yoke-mock-knightwatch") ?? "{}"), [a.project]: a.mode };
      localStorage.setItem("yoke-mock-knightwatch", JSON.stringify(modes));
      return { modes };
    }
    // Accounts: `dev/accounts.local.json` (a real `yoke-live accounts`, not in git), else none.
    case "accounts_list": {
      const r = await fetch(`/dev/accounts.local.json?t=${Date.now()}`).catch(() => null);
      // Vite answers a missing file with its HTML page.
      return r?.ok && r.headers.get("content-type")?.includes("json") ? [...(await r.json()), ...savedAccounts.filter((x) => !String(x.id).endsWith("-default"))] : savedAccounts;
    }
    case "codex_limits": {
      await new Promise((r) => setTimeout(r, 300));
      return a.id === "01SEEDREMOTE" ? { "sun-1": { windows: [{ name: "7-day", used_percent: 58, resets_at: nowSec() + 300000 }], plan: null, as_of: nowSec() - 60, source: "codex log" } } : {};
    }
    case "op_status": {
      if (opMode === "slow") await new Promise((r) => setTimeout(r, 3000));
      const none = { choice: null, accounts: [], chosen_account_missing: false };
      if (opMode === "missing") return { state: "cli_missing", ...none };
      if (opMode === "off") return { state: "integration_off", ...none };
      if (opMode === "odd") return { state: "no_answer", message: "1Password: [ERROR] something new", ...none };
      const c = opChoice();
      const account = opAccounts.find((x) => x.user_uuid === c?.account);
      if (account) return { state: "ready", account, choice: c, accounts: opAccounts, chosen_account_missing: false };
      const missing = !!c;
      const rest = { choice: null, accounts: opAccounts, chosen_account_missing: missing };
      return opAccounts.length === 1 ? { state: "ready", account: opAccounts[0], ...rest } : { state: "account_ambiguous", ...rest };
    }
    case "op_vaults":
      await new Promise((r) => setTimeout(r, 200));
      return opVaults;
    case "env_list":
      await new Promise((r) => setTimeout(r, 300));
      return { git: "repo", rows: envRows(String(a.id)) };
    case "env_backup":
      await new Promise((r) => setTimeout(r, 400));
      return (a.paths as unknown as string[]).map((path) => {
        const first = path === ".env";
        setEnvBacked(`${a.id}/${path}`, true);
        return { path, outcome: first ? { kind: "created", item: "MOCKITEM0001", version: 2 } : { kind: "updated" } };
      });
    case "env_restore":
      await new Promise((r) => setTimeout(r, 400));
      return (a.paths as unknown as string[]).map((path) => {
        setEnvBacked(`${a.id}/${path}`, true);
        const fresh = path === "api/.env";
        return { path, outcome: { kind: "restored", sha256: "mock", replaced: !fresh, excluded: fresh ? [`/${path}`, `/${path}.yoke-replaced`] : [] } };
      });
    case "env_undo_restore":
      setEnvBacked(`${a.id}/${a.path}`, false);
      return null;
    case "env_delete_replaced":
      return null;
    case "env_undo_backup":
      setEnvBacked(`${a.id}/${a.path}`, false);
      return null;
    case "op_choose": {
      const before = opChoice();
      if (a.choice) localStorage.setItem(OP_KEY, JSON.stringify(a.choice));
      else localStorage.removeItem(OP_KEY);
      return before;
    }
    case "set_sparkle": {
      const v = sparkle();
      v.projects = v.projects.filter((p) => p !== a.id).concat(a.on ? [a.id] : []);
      v.agent_projects = v.agent_projects.filter((p) => p !== a.id).concat(a.on ? [a.id] : []);
      v.transcript_projects = v.transcript_projects.filter((p) => p !== a.id).concat(a.on ? [a.id] : []);
      saveSparkle(v);
      if (!a.on) {
        localStorage.removeItem(`yoke-mock-feedback-${a.id}`);
        libraryFinds.delete(a.id);
      }
      return v.projects;
    }
    case "allow_memory_agents": {
      const v = sparkle();
      if (!v.projects.includes(a.id)) throw { kind: "invalid", message: "Memory is off for this project." };
      if (!v.agent_projects.includes(a.id)) v.agent_projects.push(a.id);
      if (!v.transcript_projects.includes(a.id)) v.transcript_projects.push(a.id);
      saveSparkle(v);
      return null;
    }
    case "set_sparkle_key": {
      const key = String(a.key).trim();
      if (key && !/^spk_(test|live)_/.test(key)) throw { kind: "failed", message: "That isn't a Sparkle API key: they start with spk_test_ or spk_live_." };
      saveSparkle({ ...sparkle(), has_key: !!key });
      return null;
    }
    // ?slowmemories: a first read of saved memories that takes 20 seconds, with an earlier copy kept.
    case "memories_last":
      return params.has("slowmemories") ? memories().slice(1) : null;
    case "memories_list":
      if (params.has("slowmemories")) await new Promise((r) => setTimeout(r, 20_000));
      return [...memories()].sort((x, y) => (x.priority ?? 9) - (y.priority ?? 9) || x.key.localeCompare(y.key));
    case "memory_save": {
      const text = String(a.text).replace(/^\[P[0-4]\]\s*/, "").trim();
      if (!text) throw { kind: "invalid", message: "a memory needs some text" };
      // As the core does: a memory keeps who it came from; a new one is the host's, now.
      const was = memories().find((m) => m.key === a.key);
      const said = was?.said ?? { by: "AD", at: Math.floor(Date.now() / 60_000) * 60_000, message: null };
      const rest = memories().filter((m) => m.key !== a.key);
      localStorage.setItem(MEMORIES_KEY, JSON.stringify([...rest, { key: a.key, text, priority: a.priority ?? null, said }]));
      return null;
    }
    case "memory_forget": {
      const was = memories().find((m) => m.key === a.key);
      if (!was) throw { kind: "invalid", message: `nothing is saved as mem:${a.key}` };
      localStorage.setItem(MEMORIES_KEY, JSON.stringify(memories().filter((m) => m.key !== a.key)));
      return was;
    }
    case "memory_restore": {
      const m = a.memory as unknown as SavedMemory;
      if (memories().some((x) => x.key === m.key)) throw { kind: "invalid", message: `mem:${m.key} was saved again after it was deleted; edit that one instead` };
      localStorage.setItem(MEMORIES_KEY, JSON.stringify([...memories(), m]));
      return null;
    }
    case "memory_noise": {
      const rows = new Map<string, { kind: string; fires: number; dismissed: number }>();
      for (const project of sparkle().projects) for (const moment of foundMoments(project)) {
        const row = rows.get(moment.kind) ?? { kind: moment.kind, fires: 0, dismissed: 0 };
        row.fires += 1;
        row.dismissed += Number(dismissedFinds(project).some((action) => action.moment === moment.id));
        rows.set(moment.kind, row);
      }
      return { rates: [...rows.values()].sort((a, b) => a.kind.localeCompare(b.kind)), unavailable: [] };
    }
    // ?othermemory: Memory from two other accounts is still on this Mac.
    case "memory_others":
      return new URLSearchParams(location.search).has("othermemory") && !sessionStorage.getItem("mock-other-memory-trashed") ? ["user_2old", "user_2gone"] : [];
    case "memory_trash_others":
      sessionStorage.setItem("mock-other-memory-trashed", "1");
      return Array.isArray(a.users) ? a.users.length : 0;
    case "memory_feedback": {
      const project = String(a.id);
      if (!sparkle().projects.includes(project)) throw { kind: "invalid", message: "Memory is off for this project." };
      if (!foundMoments(project).some((moment) => moment.id === a.moment)) throw { kind: "invalid", message: "That found moment is no longer available." };
      const actions = feedbackLog(project);
      const latest = [...actions].reverse().find((action) => action.moment === a.moment);
      if (!a.dismissed && latest?.action !== Number(a.expected)) throw { kind: "invalid", message: "This dismissal changed. Reload Memory before undoing it." };
      if (!!latest?.dismissed !== !!a.dismissed) {
        actions.push({ action: actions.length + 1, moment: String(a.moment), dismissed: !!a.dismissed, actor: "AD", at: Date.now() });
        localStorage.setItem(`yoke-mock-feedback-${project}`, JSON.stringify(actions));
      }
      return dismissedFinds(project);
    }
    // As an Owner guest (?mode=guest&access=owner), the mock host's app answers with what its
    // Memory found, without the ones it dismissed or which Library item a find came from.
    case "room_memory": {
      if (!guestIn(a.id)) throw { kind: "invalid", message: "This project's Memory is on this Mac." };
      if (params.get("access") !== "owner") throw { kind: "invalid", message: "Only an Admin the owner let in can open the project's Memory." };
      await new Promise((r) => setTimeout(r, 200));
      if (params.get("memory") === "off") throw { kind: "invalid", message: "The owner hasn't turned on Memory for this project." };
      const dismissed = dismissedFinds(a.id);
      const moments = foundMoments(a.id).filter((m) => !dismissed.some((d) => d.moment === m.id)).map((m) => ({ ...m, library_item: undefined }));
      return { state: "ready", moments, feedback: [], missing: [] };
    }
    case "memory_read": {
      await new Promise((r) => setTimeout(r, 400));
      const v = sparkle();
      if (!v.projects.includes(a.id)) return { state: "off" };
      const askAgents = !v.agent_projects.includes(a.id);
      const askTranscripts = !v.transcript_projects.includes(a.id);
      const moments = foundMoments(a.id);
      const balance = Number(localStorage.getItem("yoke-mock-credit-units") ?? (Number(params.get("credits") ?? 100) * 1_000_000));
      const notice = localStorage.getItem("yoke-mock-ai") === "off" ? "AI Enabled is off on this Mac."
        : params.has("credits-unavailable") ? "Memory is paused. Check your credits and try again shortly."
        : balance < 50_000 ? "Memory is paused: no credits left." : null;
      if (notice) return { state: "ready", moments, feedback: dismissedFinds(a.id), missing: [], ask_agents: askAgents, ask_transcripts: askTranscripts, notice };
      // ?memory=own: credits aren't available, so Memory read with the person's own Sparkle key.
      if (params.get("memory") === "own") return { state: "ready", moments, feedback: dismissedFinds(a.id), missing: [], ask_agents: askAgents, ask_transcripts: askTranscripts, key: "own" };
      if (params.get("memory") === "error") return { state: "error", message: "Sparkle refused this Memory allowance. Check your credits and try again." };
      // ?memory=sessions: the log of agents' terminal sessions can't be read, so none are kept.
      if (params.get("memory") === "sessions") return { state: "ready", moments, feedback: dismissedFinds(a.id), missing: [], ask_agents: askAgents, ask_transcripts: askTranscripts, sessions_unkept: true };
      // ?memory=undefined: the organization has none of the catalog's moments live, so none are found.
      const catalog = momentCatalog.moments.filter((m) => m.enabled).map((m) => m.name);
      if (params.get("memory") === "undefined") return { state: "ready", moments: moments.filter((m) => !catalog.includes(m.kind)), feedback: dismissedFinds(a.id), missing: catalog, ask_agents: askAgents, ask_transcripts: askTranscripts };
      // ?memory=reading: lines were just sent and Sparkle is still reading them.
      if (params.get("memory") === "reading") return { state: "ready", moments, feedback: dismissedFinds(a.id), missing: [], ask_agents: askAgents, ask_transcripts: askTranscripts, reading: true };
      return { state: "ready", moments, feedback: dismissedFinds(a.id), missing: [], ask_agents: askAgents, ask_transcripts: askTranscripts };
    }
    case "account_signin_start":
      signin = { provider: a.provider, polls: 0, coded: false, ...(a.account ? { account: String(a.account) } : {}) };
      return { state: "starting", provider: a.provider };
    case "account_signin_poll": {
      if (!signin) return { state: "idle" };
      const s = signin;
      s.polls += 1;
      if (s.polls < 2) return { state: "starting", provider: s.provider };
      if (!s.coded && s.polls < 12) {
        return s.provider === "claude"
          ? { state: "open", provider: "claude", url: "https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A61592%2Fcallback", code: null }
          : { state: "open", provider: "codex", url: "https://auth.openai.com/codex/device", code: "YCIC-LFHTS" };
      }
      if (signinMode === "fail") return { state: "failed", provider: s.provider, message: "Claude's sign-in ended without a token. Start it again, and sign in with a Pro or Max plan." };
      if (signinMode === "noemail" || s.provider === "codex") return { state: "needs_name", provider: s.provider };
      return saveSignin("new@example.com");
    }
    case "account_signin_code":
      if (signin) signin.coded = true;
      return null;
    case "account_signin_name":
      if (!a.label.trim()) throw { kind: "invalid", message: "Name the account" };
      return saveSignin(a.label.trim());
    case "account_signin_cancel":
      signin = null;
      return null;
    case "remote_logins":
      return otherMacs;
    case "remote_signin_start":
      otherSignin = { host: String(a.host), polls: 0, coded: false };
      return { state: "starting", provider: "claude" };
    case "remote_signin_poll": {
      const s = otherSignin;
      if (!s) return { state: "idle" };
      s.polls += 1;
      if (s.polls < 2) return { state: "starting", provider: "claude" };
      if (!s.coded) return { state: "open", provider: "claude", url: "https://claude.com/cai/oauth/authorize?code=true", code: null };
      const mac = otherMacs.find((m) => m.host === s.host)!;
      otherSignin = null;
      if (signinMode === "fail") return { state: "failed", provider: "claude", message: `${mac.host} already has that Claude login, so adding it again would gain nothing. Start again and sign in with another account.` };
      mac.logins += 1;
      mac.added.push({ id: `added-${mac.logins}`, at: Date.now() });
      return { state: "saved_there", host: mac.host, logins: mac.logins };
    }
    case "remote_login_remove": {
      const mac = otherMacs.find((m) => m.host === a.host)!;
      mac.added = mac.added.filter((l) => l.id !== a.id);
      mac.logins -= 1;
      return null;
    }
    case "remote_signin_code":
      if (otherSignin) otherSignin.coded = true;
      return null;
    case "remote_signin_cancel":
      otherSignin = null;
      return null;
    case "set_risk_levels": {
      const definitions = a.definitions as unknown as Record<string, string>;
      if (!["low", "medium", "high", "very-high"].includes(definitions.ask_before_merging_at ?? "medium")) throw { kind: "invalid", message: "Choose a risk level." };
      if (["low", "medium", "high", "very_high"].some((key) => typeof definitions[key] !== "string" || !definitions[key].trim() || [...definitions[key]].length > 8000)) throw { kind: "invalid", message: "Each risk definition needs text." };
      localStorage.setItem("yoke-mock-risk-levels", JSON.stringify(definitions));
      return null;
    }
    case "set_autonomy_instructions": {
      const own = JSON.parse(localStorage.getItem(AUTONOMY_TEXT_KEY) ?? "{}") as Record<string, string>;
      // A way to see a refused save: the core refuses text over 8000 characters.
      if (a.text.includes("MOCK-REFUSE")) throw { kind: "invalid", message: "Keep a level's instructions under 8000 characters." };
      if (a.text.trim()) own[a.level] = a.text.trim(); else delete own[a.level];
      localStorage.setItem(AUTONOMY_TEXT_KEY, JSON.stringify(own));
      return null;
    }
    case "capacity_estimate":
      if (params.has("capacity-unavailable")) return { agents: 0, capacity: 0, complete: false, hosts: [{ host: "local", agents: null, capacity: null }, { host: "offline.local", agents: null, capacity: null }] };
      // `?one-mac`: only this Mac, an 18-core, 128 GiB one: one agent per core.
      if (params.has("one-mac")) return { agents: 8, capacity: 18, complete: true, hosts: [{ host: "local", agents: 8, capacity: 18 }] };
      return { agents: 12, capacity: 48, complete: false, hosts: [{ host: "local", agents: 8, capacity: 36 }, { host: "studio.local", agents: 4, capacity: 12 }, { host: "offline.local", agents: null, capacity: null }] };
    // Settings → Macs, agents and room on each: this Mac, a worker with a claimed task, and one that didn't answer.
    case "fleet_read":
      return [
        { host: "local", problem: null, agents: { working: 3, idle: 1, blocked: 1, other: 0 }, queued: 2, room: 4, capacity: 12, free_memory_percent: 41.2, idle_cpu_percent: 63.8, claimed: [{ agent: "oak", id: "yoke-7k2.4", title: "Fleet view in Settings" }], claims_problem: null },
        { host: "studio.local", problem: null, agents: { working: 0, idle: 2, blocked: 0, other: 0 }, queued: 0, room: 6, capacity: 8, free_memory_percent: 70, idle_cpu_percent: 91, claimed: [], claims_problem: null },
        { host: "offline.local", problem: "offline.local didn't answer within 60 s", agents: null, queued: null, room: null, capacity: null, free_memory_percent: null, idle_cpu_percent: null, claimed: null, claims_problem: null },
      ];
    // Settings → Disk space: a run that cleared folders, one that found none, and one that failed.
    case "build_cleanup_state": {
      const run = (project: string, host: string, hours: number, outcome: string, n: number) => ({ at: Date.now() / 1000 - hours * 3600 - 60, project, host, outcome, cleared: Array.from({ length: n }, (_, i) => ({ worktree: `/work/${i}`, folder: "node_modules" })), free_before: n ? 15.2e9 : null, free_after: n ? 23.1e9 : null, unconfirmed: null });
      return { pause: mockStop.stopped ? "stopped" : null, folders: 3, running: false, runs: [run("Yoke", "local", 3, "done", 4), run("Yoke", "studio.local", 5, "done", 0), run("Garden", "offline.local", 1, "failed", 0)] };
    }
    case "autoscale_kept":
      return null;
    case "autoscale_state":
    case "autoscale_set": {
      if (cmd === "autoscale_set") localStorage.setItem("yoke-mock-autoscale", String(a.enabled));
      const enabled = localStorage.getItem("yoke-mock-autoscale") === "true";
      // As the backend: staffing that is on but paused by Stop says so.
      const note = enabled && mockStop.stopped ? "Automatic staffing is on, paused while everything is stopped." : "";
      return { enabled, note, last: null, pending: null, managed: [] };
    }
    case "autoscale_undo":
      localStorage.setItem("yoke-mock-autoscale", "false");
      return { enabled: false, note: "Staffing change undone.", last: null, pending: null };
    // As request_cap.rs keeps them: per project, no limit until the host sets one, each change
    // logged for Undo.
    case "request_cap":
    case "request_cap_set":
    case "request_cap_undo": {
      type Limits = Record<string, number | null>;
      const x = a as unknown as { project: string; limit: Limits; expect: number };
      // Set by dev/requestCap.check.mjs to show a read that fails, then recovers.
      if (localStorage.getItem("yoke-mock-request-cap-broken")) throw { kind: "io", message: "request-cap/P.json can't be read" };
      const store = `yoke-mock-request-cap-${x.project}`;
      const log = JSON.parse(localStorage.getItem(store) ?? "[]") as { before: Limits; after: Limits }[];
      const now = () => (log.length ? log[log.length - 1].after : {});
      if (cmd !== "request_cap" && x.expect !== log.length) throw { kind: "refused", message: "The limits changed since you opened Settings. Their current values are shown now." };
      if (cmd === "request_cap_set") log.push({ before: now(), after: x.limit });
      if (cmd === "request_cap_undo") {
        const last = log[log.length - 1];
        if (!last) throw { kind: "refused", message: "There's no change to undo" };
        log.push({ before: now(), after: last.before });
      }
      localStorage.setItem(store, JSON.stringify(log));
      return { limit: now(), changes: log.length, can_undo: log.length > 0 };
    }
    case "hands_list":
    case "hands_refresh": return hands();
    case "hands_set_done": {
      const next = hands();
      const item = next.items.find(i => i.id === a.id);
      if (item) item.done = Boolean(a.done);
      localStorage.setItem("yoke-mock-hands", JSON.stringify(next));
      return next;
    }
    case "get_settings":
      return { risk_levels: JSON.parse(localStorage.getItem("yoke-mock-risk-levels") ?? "null") ?? {
        ask_before_merging_at: "medium",
        low: "Docs, copy, tests, internal tools, UI that's easy to undo; no data, auth or billing.",
        medium: "Changes to what users see or how the product behaves, new endpoints with no auth or billing, dependency bumps, public privacy wording; reverts cleanly.",
        high: "Auth, API keys, billing and metering, storing or deleting user data, database migrations, public API contracts.",
        very_high: "Irreversible or acting outside our systems: destroying real data, rotating secrets or credentials, spending money, legal or privacy commitments, production infra changes that could lock people out, rewriting history on main, acting as the owner with third parties.",
      }, ...(params.has("autonomy-unreadable") ? { autonomy_instructions: [], autonomy_instructions_error: "Saved autonomy instructions could not be read." } : { autonomy_instructions: autonomyInstructions() }), sparkle: sparkle(), auto_update: autoUpdate(), switch_at: switchAt(), move_paused: localStorage.getItem(MOVE_PAUSED_KEY) === "true", backlog_sweep: localStorage.getItem(BACKLOG_SWEEP_KEY) === "true", lead_audit: localStorage.getItem(LEAD_AUDIT_KEY) === "true", agent_sessions: localStorage.getItem(AGENT_SESSIONS_KEY) !== "off", commit_sessions: localStorage.getItem(COMMIT_SESSIONS_KEY) === "true", commit_sessions_old_kitchen: params.has("old-kitchen"), ...builderIndexView(), bots: bots(), guidelines: localStorage.getItem(GUIDELINES_KEY) ?? "", replacements: replacements(), instructions: defaultInstructions(), tools: { kitchen: "/Users/me/.local/bin/kitchen", bd: "/opt/homebrew/bin/bd", plow: "/Users/me/.local/bin/plow", ssh: "/usr/bin/ssh" } };
    case "set_replacements": {
      const rows = (a.rows as unknown as { heard: string; write: string }[]).map((r) => ({ heard: r.heard.trim(), write: r.write.trim() })).filter((r) => r.heard);
      localStorage.setItem(REPLACEMENTS_KEY, JSON.stringify(rows));
      return rows;
    }
    case "instruction_updates":
      return instructionUpdates.list();
    case "instruction_update_accept":
    case "instruction_update_skip":
    case "instruction_update_undo":
      return instructionUpdates.act(cmd, String(a.id));
    case "set_default_instructions":
      setDefaultInstructions(a.text);
      return null;
    case "set_guidelines":
      localStorage.setItem(GUIDELINES_KEY, a.text.trim());
      return null;
    case "set_bot_alias": {
      const b = bots();
      const alias = a.alias.replace(/^@/, "").toLowerCase();
      if (!/^cht_/.test(a.chat)) throw { kind: "invalid", message: `a Plow chat uid looks like cht_…: "${a.chat}"` };
      b.aliases[alias] = a.chat;
      saveBots(b);
      return b;
    }
    case "start_plow_chat": {
      // A handle with "person" in it answers as a person; anything else as an agent named for it.
      await new Promise((r) => setTimeout(r, 400));
      const handle = String(a.handle).trim();
      if (!/^\+[1-9][\d ().-]{7,}$|^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(handle)) throw { kind: "invalid", message: "a number needs its country code, like +1 415 555 0100" };
      const person = handle.includes("person");
      const name = person ? "Dana" : handle.includes("@") ? handle.split("@")[0].replace(/^./, (c) => c.toUpperCase()) : "Atlas";
      const chat = { uid: `cht_mock${mockChats.length}`, name, members: ["You", name], kind: person ? "people" : "agent", people: person ? [name] : [] };
      mockChats.push(chat);
      return { chat, created: true };
    }
    case "list_plow_chats":
      await new Promise((r) => setTimeout(r, 400));
      if (chatsMode === "error") throw { kind: "timeout", message: "timed out: plow: no answer in 30s" };
      if (chatsMode === "noplow") return { state: "no_plow" };
      if (chatsMode === "signedout") return { state: "signed_out", detail: "this machine has no Plow agent credential" };
      return { state: "ready", chats: chatsMode === "empty" ? [] : mockChats };
    case "rename_bot_alias": {
      const b = bots();
      if (a.to in b.aliases && a.to !== a.from) throw { kind: "invalid", message: `@${a.to} is already taken` };
      b.aliases[a.to] = b.aliases[a.from];
      delete b.aliases[a.from];
      saveBots(b);
      return b;
    }
    case "remove_bot_alias": {
      const b = bots();
      delete b.aliases[a.alias];
      saveBots(b);
      return b;
    }
    case "set_plow_home": {
      const b = bots();
      b.plow_home = a.path;
      saveBots(b);
      return b;
    }
    case "set_tool_path":
      return {};
    case "bot_send":
      if (!(a.alias in bots().aliases)) throw { kind: "invalid", message: `@${a.alias} isn't set up: add its Plow chat in Settings` };
      if (params.has("nocred")) throw { kind: "invalid", message: "Plow isn't set up on this Mac: this machine has no Plow agent credential" };
      botPolls = 0;
      return { chat: bots().aliases[a.alias], baseline: "msg_2", sent_uid: "msg_3", outcome_unknown: false };
    case "bot_poll":
      botPolls += 1;
      return botPolls < 2 ? [] : [{ uid: "msg_4", body: "Hey! Grok here. What can I help with?", sender: { display_name: "Grok" }, created_at: null }];
    case "bd_init":
      await new Promise((r) => setTimeout(r, 9000));
      throw { kind: "failed", message: "bd init: mock has no remote folder" };
    case "setup_install":
      await new Promise((r) => setTimeout(r, 800));
      if (a.step === "claude" && setupFails) {
        setupFails = false;
        throw { kind: "failed", message: "Claude Code's installer failed: curl: (6) Could not resolve host: claude.ai" };
      }
      if (a.step === "sign_in" && !setupDone.has("claude")) throw { kind: "refused", message: "Install Claude Code first." };
      setupDone.add(a.step);
      return null;
    case "choose_host":
      hostsToo = params.get("mode") === "guest";
      return null;
    case "setup_status":
      return ["kitchen", "bd", "claude", "tmux", "sign_in"].map((id) => {
        const done = setupDone.has(id);
        const detail = id === "sign_in" ? (done ? "signed in" : "sign in to Claude, then come back") : done ? (id === "kitchen" ? "/Users/me/.yoke/kitchen/0.1.0-39/kitchen" : `/Users/me/.local/bin/${id}`) : "not installed";
        if (id === "sign_in" && setupDone.has("claude") && params.has("setup-unchecked")) return { id, done: false, unchecked: true, detail: "couldn't check: claude auth status: timed out" };
        return { id, done, unchecked: false, detail };
      });
    case "setup_open": {
      const name = folderName(a.folder);
      const p: Project = { id: `01MOCK${Date.now()}`, name, folder: a.folder, kitchen: { host: "local", name } };
      save([...load(), p]);
      return p;
    }
    // The core's lists (agent_models.rs) and the project's last choice for the runtime.
    case "codex_accounts":
      return { supported: params.get("codex") === "new", sign_in_again: ["01jdeep"] };
    case "agent_models":
      return {
        models: a.backend === "codex" ? ["sol", "luna", "astra"] : ["fable", "opus", "sonnet"],
        efforts: ["low", "medium", "high", "xhigh", "max"],
        saved: mockModels.get(JSON.stringify([a.id, a.backend])) ?? {},
      };
    case "node_agent_start": {
      await new Promise((r) => setTimeout(r, 400));
      mockNodeAgents.unshift({ id: `mock-${a.name}`, name: a.name, project: a.id, life: "running", runtime: a.backend ?? "claude", at: Date.now() });
      return `mock-${a.name}`;
    }
    // As guest.rs work_in: the folder picked, or a new one named after the project, kept for the next.
    case "guest_own_agent_start": {
      await new Promise((r) => setTimeout(r, 400));
      const folder = a.folder || "/Users/sam/Projects/Launch";
      ownFolders.set(a.id, folder);
      mockNodeAgents.unshift({ id: `mock-${a.name}`, name: a.name, project: a.id, life: "running", runtime: a.backend ?? "claude", at: Date.now() });
      return { agent: `mock-${a.name}`, folder };
    }
    case "guest_own_agent_stop":
    case "node_agent_stop": {
      const agent = mockNodeAgents.find((n) => n.id === a.agent);
      // As the node: one that may not have started is ended by its tag, here as if something carried it.
      if (agent?.life === "unconfirmed" && !agent.tag) return "unconfirmed";
      if (agent?.life !== "running" && agent?.life !== "unconfirmed") return "already_finished";
      agent.life = "stopped";
      return "cancelled";
    }
    case "own_agents_here":
      return mockNodeAgents.filter((n) => n.life === "running").map((n) => [n.name, n.runtime]);
    case "message_timing_read":
      return {
        messages: 72,
        stages: [
          { stage: "received", count: 72, median_ms: 640, p95_ms: 4_200 },
          { stage: "first_words", count: 66, median_ms: 146_000, p95_ms: 3_156_000 },
          { stage: "picked_up", count: 61, median_ms: 95_000, p95_ms: 2_900_000 },
          { stage: "answered", count: 58, median_ms: 344_000, p95_ms: 5_460_000 },
        ],
        stand_in: 0,
        raced: 0,
      };
    case "guest_own_agents":
    case "node_agents":
      if (params.get("nodeagents") === "failed") throw { kind: "failed", message: "This Mac's Yoke node isn't running." };
      return mockNodeAgents.filter((n) => n.project === a.id).map((n) => ({ ...n }));
    // A project moved to its server: its bd copy, as the app's last pass left it.
    case "bd_mirror_now":
      return mockCopy && a.id === "01SEEDLOCAL" ? { ...mockCopy } : null;
    case "bd_mirror_seen":
      if (mockCopy) mockCopy.put_back = mockCopy.put_back.filter((id) => !(a.ids as unknown as string[]).includes(id));
      return { ...mockCopy };
    case "agent_hire": {
      await new Promise((r) => setTimeout(r, 800));
      if (hireMode === "error") throw { kind: "failed", message: "command failed: kitchen hire on local: no running kitchen" };
      // Like the backend on this Mac: Claude Code's fix is a Host setup step, Codex's is commands.
      const codex = a.backend === "codex";
      if (hireMode === "signedout")
        return codex
          ? { state: "problem", message: "Codex isn't signed in on this Mac. To sign in, run this in Terminal on this Mac, then click Add again.", commands: ["codex login"], setup: null }
          : { state: "problem", message: "Claude Code isn't signed in on this Mac. Sign in, then click Add again.", commands: [], setup: "sign_in" };
      if (hireMode === "missing")
        return codex
          ? { state: "problem", message: "Yoke can't find Codex on this Mac. If it isn't installed, run these in Terminal on this Mac, one at a time, to install it and sign in. Then click Add again.", commands: ["npm install -g @openai/codex", "codex login"], setup: null }
          : { state: "problem", message: "Yoke can't find Claude Code on this Mac. Install it, sign in, then click Add again.", commands: [], setup: "claude" };
      const project = find(a.id);
      if (!project) throw { kind: "invalid", message: "That project is no longer here." };
      const swarm = swarmOf(project);
      const roster = [...status.agents.filter((agent) => !retired.has(agent.name)), ...hiredCooks.filter((cook) => cook.swarm === swarm)];
      const aliases = mockAgentAliases()[a.id] ?? {};
      const occupied = [...roster.flatMap((agent) => [agent.name, aliases[agent.name] ?? ""]), "sous", "Concierge",
        ...load().flatMap((p) => [p.chief ?? "", p.name, slugAlias(p.name)])];
      if (occupied.some((name) => name.toLowerCase() === a.name.toLowerCase()))
        return { state: "problem", message: `${a.name} is already used or reserved here: choose another name.`, commands: [], setup: null };
      hiredCooks.push({ name: a.name, backend: a.backend, swarm, model: a.model, effort: a.effort });
      // Like the core: the runtime's defaults forget the project's choice.
      const modelKey = JSON.stringify([a.id, a.backend]);
      if (a.model || a.effort) mockModels.set(modelKey, { ...(a.model ? { model: a.model } : {}), ...(a.effort ? { effort: a.effort } : {}) });
      else mockModels.delete(modelKey);
      registerMockAgent(a.id, a.name, a.backend);
      return { state: "hired" };
    }
    case "plugin:dialog|open": {
      const options = a.options as { directory?: boolean; title?: string; defaultPath?: string } | undefined;
      if (options?.title === "Choose a product folder") return `${options.defaultPath}/${siteMode === "worker" ? "apps/api" : "dashboard"}`;
      if (options?.directory === false) return ["/Users/me/agents/yoke/notes/design review.pdf"];
      return "/Users/me/projects/new-thing";
    }
    // ?noscreen: Yoke hasn't been given Screen Recording yet.
    case "screenshot_access":
      return noScreen() ? "not_granted" : "granted";
    // macOS answers "not yet" at once and shows its prompt; the mock's person then says yes,
    // so the next screenshot is taken as if Yoke had been reopened.
    case "screenshot_request_access": {
      const was = noScreen() ? "not_granted" : "granted";
      localStorage.setItem("yoke.mock.screenGranted", "1");
      return was;
    }
    case "selection_capture":
      return mockThumb();
    case "share_hint":
    case "share_image":
      return null;
    // Blogs, as a connected blog's MCP server would answer: `?blogs` starts with one connected.
    case "blog_list":
      return mockBlogs();
    case "blog_connect": {
      if (!/^https:\/\//.test(String(a.url))) throw { kind: "invalid", message: "Use the blog’s MCP address, starting with https://." };
      const blog = { id: `blog-${mockBlogs().length + 1}`, name: String(a.name).trim() || "My blog", url: String(a.url), can_undo: true };
      mockBlogs().push(blog);
      return blog;
    }
    case "blog_disconnect":
      mockBlogs().splice(mockBlogs().findIndex((b) => b.id === a.id), 1);
      return null;
    case "blog_draft":
      if (!String(a.title).trim()) throw { kind: "invalid", message: "Give the post a title." };
      return { content: "draft-1", preview: "https://example.com/p/draft-1?preview=1", undo: "delete the draft" };
    case "blog_undo":
      return { content: a.content };
    // ⌘⇧2 from another app: `window.__captureAnywhere()` stands in for the key. Stop refuses the
    // capture, as the app's command gate does.
    case "screenshot_take":
      if (mockStop.stopped) throw { kind: "stopped", message: "Everything is stopped. Resume to take a screenshot." };
      localStorage.setItem("yoke.mock.screenGranted", "1");
      return `/tmp/yoke-shots/Screenshot-${++shots}.png`;
    case "screenshot_open_settings":
      return null;
    // A short, as the Mac makes it once its recording ends; Stop refuses it as the app's gate does.
    case "short_clip_record":
      if (mockStop.stopped) throw { kind: "stopped", message: "Everything is stopped. Resume to record a short video." };
      if (noScreen()) throw NO_SCREEN;
      // A check holds the recording open with `window.__clipHold`, a promise it settles itself.
      await (window as unknown as { __clipHold?: Promise<void> }).__clipHold;
      return `/tmp/yoke-clips/Yoke-short-${++shots}.mp4`;
    // A screen video: recording starts at once and Stop answers the saved file; the global Stop
    // refuses a start as the app's gate does, and a stop after it keeps nothing.
    case "screen_video_prepare":
      if (mockStop.stopped) throw { kind: "stopped", message: "Everything is stopped. Resume to record a video." };
      if (noScreen()) throw NO_SCREEN;
      return null;
    case "screen_video_start":
      if (mockStop.stopped) throw { kind: "stopped", message: "Everything is stopped. Resume to record a video." };
      return { cap: 600, sound: true, x: 0, y: 0 };
    case "screen_video_stop":
      return mockStop.stopped ? null : { path: `/tmp/yoke-videos/Yoke-video-${++shots}.mp4`, early: false };
    case "screen_video_recording":
      return !mockStop.stopped;
    case "screen_video_reveal":
      return null;
    case "page_preview_open": {
      const url = new URL(String(a.url));
      if (url.origin !== location.origin) throw {kind:"invalid",message:"The browser mock previews its local fixture only."};
      return params.has("visual-work") ? `${location.origin}/dev/visual-preview-wrapper/${++shots}` : url.href;
    }
    case "sketch_draft": {
      const key = `yoke-mock-sketch-${a.id}`;
      if (a.clear) { localStorage.removeItem(key); return null; }
      if (a.draft) { localStorage.setItem(key, JSON.stringify(a.draft)); return a.draft; }
      return JSON.parse(localStorage.getItem(key) ?? "null");
    }
    case "sketch_history":
      return JSON.parse(localStorage.getItem(`yoke-mock-sketches-${a.id}`) ?? "[]").map(({ scene: _, ...item }: { scene: string }) => item);
    case "sketch_history_keep": {
      const key = `yoke-mock-sketches-${a.id}`;
      const keep = a.keep as unknown as { id: string | null; name: string; kind: string; scene: string; channel?: string };
      const list = JSON.parse(localStorage.getItem(key) ?? "[]") as { id: string; kind: string }[];
      // As the core does, an attached or a removed entry isn't written over: Undo still needs a removed one.
      const gone = JSON.parse(localStorage.getItem(`yoke-mock-sketches-removed-${a.id}`) ?? "[]") as { id: string }[];
      const fixed = list.some((e) => e.id === keep.id && e.kind === "attached") || gone.some((e) => e.id === keep.id);
      const id = keep.id && !fixed ? keep.id : `01MOCK${String(Date.now()).padStart(20, "0")}`;
      const entry = { id, name: keep.name.trim(), kind: keep.kind, at: Date.now(), ...(keep.channel ? { channel: keep.channel } : {}) };
      localStorage.setItem(key, JSON.stringify([{ ...entry, scene: keep.scene, thumb: `data:image/png;base64,${a.thumb}` }, ...list.filter((e) => e.id !== id)]));
      return entry;
    }
    // Removed sketches wait beside the list for Undo; the app deletes them after a day.
    case "sketch_history_removed":
      return JSON.parse(localStorage.getItem(`yoke-mock-sketches-removed-${a.id}`) ?? "[]").map(({ scene: _, thumb: __, ...item }: { scene: string; thumb: string }) => item);
    case "sketch_history_remove":
    case "sketch_history_restore": {
      const kept = `yoke-mock-sketches-${a.id}`, gone = `yoke-mock-sketches-removed-${a.id}`;
      const [from, to] = cmd === "sketch_history_remove" ? [kept, gone] : [gone, kept];
      const read = (key: string) => JSON.parse(localStorage.getItem(key) ?? "[]") as { id: string; at: number }[];
      const entry = read(from).find((e) => e.id === a.entry);
      if (!entry) throw { kind: "invalid", message: cmd === "sketch_history_remove" ? "That sketch isn't in this project's history." : "That sketch can't be brought back any more." };
      localStorage.setItem(from, JSON.stringify(read(from).filter((e) => e.id !== a.entry)));
      const list = [entry, ...read(to)];
      localStorage.setItem(to, JSON.stringify(to === kept ? list.sort((x, y) => y.at - x.at) : list));
      return null;
    }
    case "sketch_history_scene": {
      // A removed one's drawing is still there for its day, as in the app.
      const read = (list: string) => JSON.parse(localStorage.getItem(`yoke-mock-${list}-${a.id}`) ?? "[]") as { id: string; scene: string }[];
      const found = [...read("sketches"), ...read("sketches-removed")].find((e) => e.id === a.entry);
      if (!found) throw { kind: "invalid", message: "That sketch's drawing isn't on this Mac." };
      return found.scene;
    }
    case "drawing_save": {
      drawn = String(a.png);
      if (!a.scene) return `/tmp/yoke-shots/Drawing-${++shots}.png`;
      const id = `01JF${String(++shots).padStart(22, "0")}`;
      localStorage.setItem(`yoke-mock-scene-${id}`, String(a.scene));
      return `/tmp/yoke-shots/Sketch-${id}.png`;
    }
    case "sketch_scene": {
      const scene = localStorage.getItem(`yoke-mock-scene-${a.sketch}`);
      if (!scene) throw { kind: "invalid", message: "its drawing isn't on this Mac." };
      return scene;
    }
    case "dropped_paths":
      return (a.names as unknown as string[]).map((n) => (window as unknown as { __dropped?: string[] }).__dropped?.find((path) => path.endsWith(`/${n}`)) ?? null);
    case "chat_attach": {
      const path = String(a.path);
      // ?attach=fail-once: the first drawing's attach fails as a project on another Mac can, to show the retry.
      if (params.get("attach") === "fail-once" && path.includes("/Drawing-") && !attachFailed) {
        attachFailed = true;
        throw { kind: "unreachable", message: "Couldn't reach imac." };
      }
      // As capture.rs `local_picture`: a joined project takes pictures only, inside the message.
      if (guestIn(a.id) && !/\.(png|jpe?g|gif|heic|webp)$/i.test(path)) throw { kind: "invalid", message: "Only pictures can be attached in a project you joined." };
      // A drawing shows itself; any other picture a stand-in for sips' thumbnail.
      const thumb = /\/(Drawing|Sketch)-/.test(path) && drawn ? `data:image/png;base64,${drawn}` : mockThumb();
      // A PDF: a picture of its first page, as sips draws one.
      if (/\.pdf$/i.test(path)) return { path, name: path.split("/").pop(), thumb: mockPdfPage(0, 160), image: mockPdfPage(0, 792) };
      return { path, name: path.split("/").pop(), ...(/\.(png|jpe?g|gif|heic|webp)$/i.test(path) ? { thumb, image: thumb } : {}) };
    }
    case "document_read": {
      if (String(a.path).endsWith("gone.md")) throw { kind: "refused", message: "There is no such document in the project's folder." };
      if (String(a.path).endsWith(".ts")) return { name: "caps.ts", text: "// Caps only ever lower a level: *never* raise one.\nexport const caps = {\n  Owner: \"YOLO\",\n  Guest: \"Intern\",\n};\n" };
      return { name: String(a.path).split("/").pop(), text: "# Autonomy by role\n\n**Verdict:** go ahead, one role at a time.\n\n| Role | Level |\n|---|---|\n| Owner | YOLO |\n| Guest | Intern |\n\n- Caps only ever lower a level.\n- An unknown role gets nothing.\n\nNext: [the plan](plan.md)." };
    }
    case "reveal_file": {
      if (mockStop.stopped) throw { kind: "stopped", message: "Everything is stopped. Resume to show a file in Finder." };
      ((window as unknown as { __revealed?: unknown[] }).__revealed ??= []).push(a.path);
      return null;
    }
    // Every PDF in the mock has MOCK_PDF_PAGES pages; ?pdf=fail: none can be read on this Mac.
    case "pdf_pages": {
      if (params.get("pdf") === "fail") throw { kind: "invalid", message: `${a.path} isn't on this Mac.` };
      const from = Number(a.from), count = Math.min(4, Number(a.count));
      await new Promise((r) => setTimeout(r, 250));
      const pages = [];
      for (let i = from; i < Math.min(MOCK_PDF_PAGES, from + count); i++) pages.push(mockPdfPage(i, 1400));
      return { total: MOCK_PDF_PAGES, pages };
    }
    // `?site=worker`: its keys by name; a value is dropped, as the app never gives one back.
    case "worker_keys": return [...workerKeysOf(String(a.id))];
    case "worker_key_set": workerKeysOf(String(a.id)).add(String(a.name)); return [...workerKeysOf(String(a.id))].sort();
    case "worker_key_remove": workerKeysOf(String(a.id)).delete(String(a.name)); return [...workerKeysOf(String(a.id))];
    case "site_access_set": previewAccess.set(String(a.id), String(a.access)); return null;
    case "site_preview_open":
      ((window as unknown as { __opened?: string[] }).__opened ??= []).push(`as the owner: ${a.id}`);
      return null;
    // `?site=none`: no built site; `?site=live`: a preview is up; `?site=paused`: waiting for credits; `?site=several`: the project and its dashboard;
    // `?site=unlisted`: the relay has a product up that this Mac never logged; `?site=worker`: the project deploys as its own Worker;
    // `?site=without-worker`: a Worker project whose relay can't host Workers, so its static site goes alone;
    // `?site=unreadable`: its wrangler config can't be read.
    case "site_deploy_state":
    {
      const id = String(a.id);
      const project = id.split(".", 1)[0];
      const named = id === project ? null : namedProducts(project).find(product => product.id === id);
      const live = previewOnline.get(id) ?? (id === project ? ["live", "paused", "several"].includes(siteMode ?? "") : !!named);
      const paused = live && (siteMode === "paused" || siteMode === "several" && id === demoPreview(project)) && !previewOnline.has(id);
      const pack = { state: paused ? "paused" : live ? "live" : "none", paid_until: live ? Date.now() + 21 * 86_400_000 : null, price_credits: 5 };
      const url = previewUrl(id);
      const now = Date.now() / 1000;
      const history = live ? [
        { at: now - 4 * 60, project: String(a.id ?? ""), action: "deploy", ok: true, url, by: "Wren Ito", commit: "3f2a9c4" },
        { at: now - 3 * 3600, project: String(a.id ?? ""), action: "deploy", ok: true, url, by: "Wren Ito", commit: "a81d0e7" },
        { at: now - 2 * 86400, project: String(a.id ?? ""), action: "take_down", ok: true, by: "Wren Ito" },
      ] : [];
      return { local: find(project)?.kitchen.host === "local", access: previewAccess.get(id) ?? "permissioned", site: named?.folder ?? (siteMode === "none" || siteMode === "unreadable" ? null : siteMode === "worker" || siteMode === "without-worker" ? "public" : "dist"), worker: siteMode === "worker" && !named ? "wrangler.jsonc" : named && /api/i.test(named.folder) ? "wrangler.toml" : null, without_worker: siteMode === "without-worker" && !named ? "wrangler.jsonc" : null, refused: siteMode === "unreadable" && !named ? "wrangler.jsonc couldn't be read as a wrangler config." : null, live: live ? url : null, skipped: live ? ["/credentials.js"] : [], history, can_roll_back: live, pack, products: id === project ? namedProducts(project) : [],
        unlisted: siteMode === "unlisted" && id === project && previewOnline.get(`${project}.0123456789abcdef`) !== false
          ? [{ id: `${project}.0123456789abcdef`, url: previewUrl(`${project}.0123456789abcdef`), state: "live", paid_until: Date.now() + 27 * 86_400_000, price_credits: 5 }] : [] };
    }
    // A picked product folder: one with a wrangler config in its name deploys as that Worker.
    case "site_product_plan": {
      const prefix = `${find(String(a.id))?.folder}/`, folder = String(a.folder);
      if (!folder.startsWith(prefix)) throw { kind: "invalid", message: "Pick a folder inside this project." };
      const picked = folder.slice(prefix.length);
      return /worker|api/i.test(picked) ? { site: `${picked}/public`, worker: "wrangler.toml", refused: null, without_worker: null } : { site: picked, worker: null, refused: null, without_worker: null };
    }
    // Shipped: three sample products; `?shipped=none` ships nothing, `?shipped=slow` answers after 3 s.
    case "products": {
      if (params.get("shipped") === "none") return [];
      if (params.get("shipped") === "slow") await new Promise((r) => setTimeout(r, 3000));
      const project = String(a.project);
      if (siteMode === "several" || namedPreviews.size) {
        const own = previewOnline.get(project) ?? (siteMode === "live" || siteMode === "several");
        const products = [...(own ? [{ id: project, name: find(project)?.name ?? "Preview" }] : []), ...namedProducts(project)];
        return products.map(({ id, name }) => {
          const paused = siteMode === "several" && id === demoPreview(project) && !previewOnline.has(id);
          return { id, project, name, url: previewUrl(id), visibility: previewAccess.get(id) === "public" ? "public" : "private", admins_only: previewAccess.get(id) === "admins", can_switch: !paused, state: paused ? "paused" : "live", description: null, built_by: "Wren Ito", deployed_at: opened };
        });
      }
      return SHIPPED.map(([id, name, description, state, access, built_by, ago]) => ({ id, project, name, url: `https://ydp-${id}.yoke-is.workers.dev`, visibility: (previewAccess.get(id) ?? access) === "public" ? "public" : "private", admins_only: previewAccess.get(id) === "admins", can_switch: state === "live", state, description, built_by, deployed_at: opened - ago }));
    }
    case "product_links":
      if (params.get("links") === "fail") throw { kind: "failed", message: "Couldn't read this product's links." };
      return [...linksOf(String(a.id))];
    case "product_link_make": {
      const random = () => crypto.randomUUID().replace(/-/g, "");
      // A relay from before links for several people makes one for one person, which the app removes.
      if (a.shared && params.get("links") === "old") throw { kind: "failed", message: "Links for several people aren't available yet." };
      linksOf(String(a.id)).push({ id: random(), used: null, name: String(a.name), ...(a.shared ? { expires: Date.now() + 7 * 86_400_000, limit: 25, taken: 0, people: [] } : {}) });
      return `https://relay-staging.yoke.is/preview/ydp-${a.id}#link=${random()}`;
    }
    case "product_link_email":
      linksOf(String(a.id)).push({ id: crypto.randomUUID().replace(/-/g, ""), used: null, name: String(a.email) });
      ((window as unknown as { __opened?: string[] }).__opened ??= []).push(`mail to ${a.email} about ${a.name}`);
      return null;
    case "product_link_close":
      // Closed with nobody in by it, a link leaves the list.
      productLinks.set(String(a.id), linksOf(String(a.id)).map((l) => (l.id === a.link ? { ...l, expires: Date.now() } : l)).filter((l) => !l.people || l.people.length || l.expires! > Date.now()));
      return null;
    case "product_link_person_remove":
      productLinks.set(String(a.id), linksOf(String(a.id)).map((l) => (l.id === a.link ? { ...l, people: l.people!.filter((p) => p.id !== a.person) } : l)));
      return null;
    case "product_link_remove":
      productLinks.set(String(a.id), linksOf(String(a.id)).filter((l) => l.id !== a.link));
      return null;
    case "product_thumbnail": {
      const sample = SHIPPED.findIndex(([id]) => id === a.id);
      const kind = sample === -1 && (siteMode === "several" || namedPreviews.size) ? String(a.id).includes(".") ? 0 : 1 : sample;
      return kind < 0 ? null : `data:image/svg+xml;utf8,${encodeURIComponent(shippedThumb(kind))}`;
    }
    case "site_deploy": {
      let id = String(a.id);
      const product = a.product as unknown as { name: string; folder: string } | undefined;
      if (product) {
        const prefix = `${find(id)?.folder}/`;
        const { folder } = product, name = product.name.trim();
        const normalized = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");
        if (!folder.startsWith(prefix)) throw { kind: "invalid", message: "Pick a folder inside this project." };
        if ([find(id)?.name ?? "", ...namedProducts(id).map(product => product.name)].some(used => normalized(used) === normalized(name))) {
          throw { kind: "invalid", message: "Pick a different product name." };
        }
        const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${id}\n${normalized(name)}`));
        const key = [...new Uint8Array(hash, 0, 8)].map(n => n.toString(16).padStart(2, "0")).join("");
        id = `${id}.${key}`;
        // A picked folder named for an API needs a key: its first deploy is refused until it has one.
        if (/api/i.test(folder) && !workerKeysOf(id).has("API_KEY")) return { at: Date.now() / 1000, project: id, action: "deploy", ok: false, reason: "This Worker needs a key named API_KEY. Add it under Keys, then deploy." };
        namedPreviews.set(id, { id, name, folder: folder.slice(prefix.length) });
      }
      previewOnline.set(id, true);
      return { at: Date.now() / 1000, project: id, action: "deploy", ok: true, url: previewUrl(id), undo: "take the preview down", skipped: ["/credentials.js"] };
    }
    // Where each epic deploys: the project's own preview, or a named product (`?site=several` has one).
    // `?epicpicks=unreadable`: the saved picks can't be read until one is made.
    case "epic_deploy_targets": {
      const project = String(a.id);
      const targets = [{ preview: project, name: find(project)?.name ?? "Preview" }, ...namedProducts(project).map((p) => ({ preview: p.id, name: p.name }))];
      return { targets, chosen: Object.fromEntries([...epicTargets].filter(([key]) => key.startsWith(`${project}/`)).map(([key, t]) => [key.slice(project.length + 1), t])), unreadable: epicPicksUnreadable };
    }
    case "epic_deploy_target_set": {
      const project = String(a.id);
      const key = `${project}/${a.epic}`;
      const named = namedProducts(project).find((p) => p.id === a.preview);
      const own = a.preview == null || a.preview === project;
      if (!own && !named) throw { kind: "invalid", message: "That preview isn't one of this project's. Refresh, then choose again." };
      epicPicksUnreadable = false;
      if (own || !named) { epicTargets.delete(key); return null; }
      epicTargets.set(key, { preview: named.id, name: named.name });
      return null;
    }
    case "site_roll_back":
      return { at: Date.now() / 1000, project: String(a.id ?? ""), action: "roll_back", ok: true, url: previewUrl(String(a.id)), undo: "roll back again", by: "Wren Ito" };
    // `?orphans`: a removed project left a preview up.
    case "orphan_previews":
      return params.has("orphans") && !previewOnline.has("01removed")
        ? [{ id: "01removed", url: "https://removed--ydp-4b1e0c9a7d2f3e8a1c6b.yoke-is.workers.dev", state: "live", paid_until: Date.now() + 12 * 86_400_000, price_credits: 5 }] : [];
    case "orphan_take_down":
      previewOnline.set(String(a.id), false);
      return { at: Date.now() / 1000, project: String(a.id ?? ""), action: "take_down", ok: true };
    case "site_take_down":
      previewOnline.set(String(a.id), false);
      return { at: Date.now() / 1000, project: String(a.id ?? ""), action: "take_down", ok: true };
    // `?ci=none`: no GitHub origin; `?ci=pr`: Yoke's starter-CI pull request is open.
    case "starter_ci_state": {
      const content = "# Starter CI from Yoke: runs this project's tests and build on every push and pull request,\n# on GitHub's runners and your account's Actions minutes. Edit it freely.\nname: CI\non:\n  push:\n  pull_request:\npermissions:\n  contents: read\njobs:\n  test-and-build:\n    runs-on: macos-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm ci\n      - run: npm run test\n      - run: cargo test --manifest-path src-tauri/Cargo.toml\n";
      if (params.get("ci") === "none") return { plan: null, reason: "Starter CI needs the project's origin on GitHub.com.", pending: null };
      return { plan: { repo: "hooli/search", path: ".github/workflows/yoke-ci.yml", kind: "tauri", runner: "macos-latest", content, digest: "mock" }, reason: null, pending: params.get("ci") === "pr" || mockCiOpen ? { at: Date.now() / 1000, project: String(a.id ?? ""), action: "open", ok: true, repo: "hooli/search", pr: 142, url: "https://github.com/hooli/search/pull/142" } : null };
    }
    case "starter_ci_open":
      mockCiOpen = true;
      return { at: Date.now() / 1000, project: String(a.id ?? ""), action: "open", ok: true, repo: "hooli/search", pr: 142, url: "https://github.com/hooli/search/pull/142", undo: "close the pull request" };
    case "starter_ci_close":
      mockCiOpen = false;
      return { at: Date.now() / 1000, project: String(a.id ?? ""), action: "close", ok: true, repo: "hooli/search", pr: 142 };
    // `?kwsetup=1`: the CLI isn't installed yet; `?kwmode=off|on-request`. A review asked for runs for 20 s.
    case "knightwatch_pulls":
      return { mode: params.get("kwmode") ?? "automatic", pulls: mockOpenPulls.map(({ number, title, head }) => ({
        number, title, head, review: Date.now() - (mockReviews.get(number) ?? 0) < 20_000 ? "running" : null,
        refused: params.get("kwfork") === String(number) ? "This pull request comes from a fork, so Knightwatch doesn't review it on this Mac." : null,
      })) };
    case "knightwatch_review":
      mockReviews.set(Number(a.pr), Date.now());
      return null;
    case "knightwatch_setup":
      return mockKwInstalled || !params.has("kwsetup") ? { ready: true, installed: true, missing: [] } : { ready: false, installed: false, missing: ["Knightwatch's CLI isn't installed yet"] };
    case "install_knightwatch":
      mockKwInstalled = true;
      return { ready: true, installed: true, missing: [] };
    // The note the person typed in the Deploy tab, as .yoke/deploy.md would hold it.
    // With `previous`, the note shown, it replaces that note or, with empty text, clears it.
    case "deploy_note_save": {
      const text = String(a.text).trim();
      const previous = (args as { previous?: string }).previous;
      if (previous === undefined ? mockDeployNote !== null : previous !== mockDeployNote) throw { kind: "invalid", message: "The deployment note changed since it was shown here, so it was left as it is. Refresh to see it." };
      mockDeployNote = text ? `${text}\n` : null;
      return null;
    }
    case "merge_queue":
    case "merge_queue_jump":
    case "merge_queue_undo":
      return { ...mockMergeQueue(cmd, params, Number(a.pr)), ...(guestIn(a.id) ? { repository: undefined } : {}) };
    case "deploy_merged_count":
      return [2, 12, 39].find((_, i) => Date.now() - Date.parse(String(a.since)) < [10, 40, 100][i] * 86_400_000) ?? null;
    case "deploy_note_read":
      return mockDeployNote;
    case "deploy_inspect":
      if (params.get("shipping") === "error") throw { kind: "failed", message: "mock offline" };
      return {
        repository: params.get("shipping") === "unknown" ? null : "hooli/search",
        open_pulls: params.get("shipping") === "unknown" ? null : mockOpenPulls,
        methods: params.get("shipping") === "unknown" ? [] : [
          { name: "GitHub Releases", evidence: "Published release v2.8.0", candidate: false },
          { name: "GitHub Actions", evidence: "Workflow candidate: Deploy search", candidate: true },
        ],
        instructions: mockDeployNote, warnings: [], needs_instructions: params.get("shipping") === "unknown" && !mockDeployNote,
        // `?checks=failing|pending|none|unknown`: the head's GitHub checks (passing by default).
        head_checks: params.get("shipping") === "unknown" ? null : {
          sha: "c92d8104e1b7a3f5d60c4e9a8b21f37d5e0a6c11",
          state: params.get("checks") ?? "passing",
          failing: params.get("checks") === "failing" ? ["test", "build"] : [],
          pending: params.get("checks") === "pending" ? ["build"] : params.get("checks") === "failing" ? ["lint"] : [],
        },
        knightwatch: params.get("shipping") === "unknown" ? [] : [
          { pr: 131, state: "changes_requested", reviewed_sha: "c92d8104e1", at: "2026-12-14T09:12:00Z", current_head: "c92d8104e1", stale: false, unchecked: false, reasons: ["The final editor requested changes."], probes: ["The session token reaches the query log."] },
          { pr: 129, state: "approved", reviewed_sha: "a18e490b77", at: "2026-12-13T17:40:00Z", current_head: "f03b2c19d4", stale: true, unchecked: false, reasons: [], probes: [] },
          { pr: 127, state: "failed", reviewed_sha: "77d01e2a9c", at: "2026-12-13T11:05:00Z", current_head: null, stale: false, unchecked: false, reasons: ["Missing accepted output for aggregator."], probes: [] },
        ],
      };
    default:
      throw { kind: "failed", message: `mock: no handler for ${cmd}` };
  }
}, { shouldMockEvents: true });

/** When the page opened: a sample keeps its deploy time, part of what it is, however often it's read. */
const opened = Date.now() / 1000;

/** Sample products: preview id, name, description, relay state and access, who deployed it, seconds ago. */
const SHIPPED: [string, string, string, string, string, string, number][] = [
  ["metrics", "Metrics dashboard", "Internal: signups, revenue and uptime at a glance.", "live", "permissioned", "Wren Ito", 2 * 3600],
  ["signup", "Beta signup form", "Public form for the beta waitlist.", "live", "public", "Ada Park", 26 * 3600],
  ["logs", "Log viewer", "Internal: search the swarm's logs.", "paused", "permissioned", "Wren Ito", 5 * 86400],
];

/** A small drawing of each sample's page: a chart, a form, a log. */
function shippedThumb(kind: number): string {
  const frame = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200"><rect width="320" height="200" fill="#fff"/><rect width="320" height="22" fill="#f1f0ec"/><circle cx="12" cy="11" r="4" fill="#d6d3cb"/><circle cx="24" cy="11" r="4" fill="#d6d3cb"/>${body}</svg>`;
  if (kind === 0) return frame([40, 70, 55, 95, 80, 120, 105].map((v, i) => `<rect x="${30 + i * 38}" y="${180 - v}" width="24" height="${v}" rx="3" fill="${i === 6 ? "#ffb200" : "#cfccc4"}"/>`).join("") + `<rect x="30" y="34" width="120" height="10" rx="3" fill="#15140f"/>`);
  if (kind === 1) return frame(`<rect x="90" y="36" width="140" height="12" rx="3" fill="#15140f"/>` + [64, 96, 128].map((y) => `<rect x="90" y="${y}" width="140" height="20" rx="4" fill="none" stroke="#cfccc4"/>`).join("") + `<rect x="90" y="160" width="140" height="22" rx="4" fill="#15140f"/>`);
  return frame(Array.from({ length: 10 }, (_, i) => `<rect x="16" y="${32 + i * 16}" width="46" height="8" rx="2" fill="#d6d3cb"/><rect x="70" y="${32 + i * 16}" width="${120 + ((i * 53) % 110)}" height="8" rx="2" fill="${i === 6 ? "#ffb200" : "#e5e3dd"}"/>`).join(""));
}

function saveSignin(label: string) {
  const provider = signin?.provider ?? "claude";
  // A token for a saved account: it now runs on the token, in its own folder.
  const target = savedAccounts.find((x) => x.id === signin?.account);
  if (target) {
    Object.assign(target, { keychain: true, keeps_folder: true, token_ends: nowSec() + 365 * 86400, logged_in: true, sign_in: null, meter: null });
    signin = null;
    return { state: "saved", account: target, signed_in_as: target.email ?? undefined };
  }
  const acc = mockAccount(`01jnew${savedAccounts.length}`, provider, label, { email: provider === "claude" && label.includes("@") ? label : null });
  savedAccounts.push(acc);
  signin = null;
  return { state: "saved", account: acc };
}

if (params.get("deploy") === "1") (await import("./deployMock")).mountDeployMock();
else await import("../src/main");
// page.goto resolves on load, before mock.html's dynamic import reaches mockIPC above.
// Headless checks wait for this mark; a command sent earlier fails and the view shows its error state.
document.documentElement.dataset.mockReady = "";

const MOCK_PDF_PAGES = 7;

/** A stand-in for a PDF page as PDFKit draws it: a letter-size page of headings and text lines,
 *  `size` pixels tall. */
function mockPdfPage(index: number, size: number): string {
  const c = document.createElement("canvas");
  c.height = size;
  c.width = Math.round((size * 612) / 792);
  const g = c.getContext("2d")!;
  g.scale(size / 792, size / 792);
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, 612, 792);
  g.fillStyle = "#15140f";
  g.font = "600 30px system-ui, sans-serif";
  g.fillText(index === 0 ? "Design review" : `Section ${index}`, 60, 96);
  g.font = "400 15px system-ui, sans-serif";
  g.fillStyle = "#6b675d";
  g.fillText(index === 0 ? "Attachments, thumbnails and the viewer" : `Page ${index + 1} of ${MOCK_PDF_PAGES}`, 60, 126);
  g.fillStyle = "#ffb200";
  if (index === 0) g.fillRect(60, 156, 492, 180);
  g.fillStyle = "#c9c6bd";
  for (let y = index === 0 ? 372 : 170; y < 720; y += 22) g.fillRect(60, y, 492 - ((y * 7) % 5) * 40, 9);
  g.fillStyle = "#6b675d";
  g.font = "400 12px system-ui, sans-serif";
  g.fillText(String(index + 1), 300, 760);
  return c.toDataURL("image/png");
}

/** A stand-in for sips' thumbnail: a little window-like picture. */
function mockThumb(size = 160): string {
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const g = c.getContext("2d")!;
  g.scale(size / 160, size / 160);
  g.fillStyle = "#f4f3ef";
  g.fillRect(0, 0, 160, 160);
  g.fillStyle = "#ffffff";
  g.fillRect(14, 30, 132, 116);
  g.fillStyle = "#e4e2dc";
  g.fillRect(14, 14, 132, 16);
  g.fillStyle = "#ffb200";
  g.fillRect(26, 46, 60, 10);
  g.fillStyle = "#c9c6bd";
  for (let y = 66; y < 136; y += 14) g.fillRect(26, y, 108 - (y % 3) * 12, 6);
  return c.toDataURL("image/png");
}

/** A stand-in for the photo at someone's address: a drawn face, a different one for each `n`. */
function mockFace(n: number): string {
  const c = document.createElement("canvas");
  c.width = c.height = 192;
  const g = c.getContext("2d")!;
  const pick = (from: string[]) => from[n % from.length];
  const circle = (x: number, y: number, r: number, fill: string) => {
    g.fillStyle = fill;
    g.beginPath();
    g.arc(x, y, r, 0, 2 * Math.PI);
    g.fill();
  };
  g.fillStyle = pick(["#9cc3d5", "#e8c39e", "#b7cfa4", "#d7b3c9", "#f0d58c"]);
  g.fillRect(0, 0, 192, 192);
  circle(96, 206, 74, pick(["#3f5f7d", "#7d3f4a", "#39634c", "#4d4470"]));
  circle(96, 78, 50, pick(["#3b2a20", "#1d1a18", "#8a5a2b"]));
  circle(96, 90, 42, pick(["#f0c9a6", "#c98f63", "#8d5a3b", "#e6b58f"]));
  circle(81, 88, 4, "#2a221c");
  circle(111, 88, 4, "#2a221c");
  g.strokeStyle = "#2a221c";
  g.lineWidth = 4;
  g.beginPath();
  g.arc(96, 98, 16, 0.2 * Math.PI, 0.8 * Math.PI);
  g.stroke();
  return c.toDataURL("image/png");
}

// ?attach: a file and a screenshot attached to the chat's next message, as if both icons were clicked.
if (params.has("attach")) {
  setTimeout(() => {
    for (const label of ["Attach a file", "Take a screenshot"]) document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)?.click();
  }, 1500);
}

function hands(): { items: { id: string; project: string; source: string; need: { title: string; steps: string[] }; done: boolean; active: boolean; settled?: string; todo?: string }[] } {
  const saved = localStorage.getItem("yoke-mock-hands");
  if (saved) return JSON.parse(saved);
  if (params.get("hands") === "tasks") {
    const project = load()[0]?.id ?? "";
    return { items: [
      { id: "address", project, source: `task/${project}/yoke-h1`, need: { title: "Buy the launch page's address", steps: ["Check the name and the price.", "Say whether to buy it."] }, done: false, active: true },
      { id: "receipts", project, source: `task/${project}/yoke-h2`, need: { title: "Confirm the billing address", steps: ["Open the message from the mail service.", "Press Confirm."] }, done: false, active: true },
    ] };
  }
  return { items: params.has("hands") ? [
    { id: "sign-in", project: load()[0]?.id ?? "", source: "reply/sign-in", need: { title: "Finish signing in", steps: ["Open Settings → Accounts and choose Sign in.", "Complete the browser's sign-in, then return to Yoke."] }, done: false, active: true },
    { id: "device", project: load()[1]?.id ?? load()[0]?.id ?? "", source: "reply/device", need: { title: "Connect your Mac", steps: ["Wake the other Mac and connect it to the same network, as PR #12 shows."] }, done: false, active: true, ...(params.get("hands") === "swept" ? { todo: "Wake the other Mac and join it to this Mac's network." } : {}) },
    ...(params.get("hands") === "swept" ? [
      { id: "merged", project: load()[0]?.id ?? "", source: "reply/merged", need: { title: "Approve the export change", steps: ["Say yes in the chat."] }, done: true, active: true, settled: "Its pull request merged yesterday." },
      { id: "choice", project: load()[0]?.id ?? "", source: "reply/choice", need: { title: "Pick the export's file name", steps: ["Reply with a name."] }, done: true, active: true, settled: "The Concierge decided it: kept the project's name, as other exports do." },
    ] : []),
  ] : [] };
}

let blogs: { id: string; name: string; url: string; can_undo: boolean }[] | null = null;
function mockBlogs() {
  blogs ??= params.has("blogs") ? [{ id: "blog-1", name: "Team blog", url: "https://example.com/api/mcp/", can_undo: true }] : [];
  return blogs;
}
