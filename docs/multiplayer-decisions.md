# Multiplayer decisions

Code, tests and specs cite these as `(D9)` or "multiplayer D9". They come from the multiplayer
design that sharing a project was built from. This file lists the ones still cited, as they stand
now. A change that goes against one says so in its PR, and updates its entry here in the same PR.
Other specs number their own decisions (the web app's and the iOS app's among them), and they cite
these with the word "multiplayer".

A project is in one of two states. **Moved**: its tasks, chat, channels and requests to agents live on
the project server (`relay/src/projectLog.ts`), which is their one writer. **Not moved**: the host's app
holds them and shares them through a sealed room, as every project did first. D2, D3, D7, D14 and D16
say what holds in each. No released app moves a project yet. The sealed room, and what is said here
about a project not moved, go when the last project has moved.

How the pieces work end to end, and what leaves the Mac, is in AGENTS.md under "What leaves the
Mac, and how".

## D2. A Mac runs agents only for its own signed-in person

In a moved project, any member's Mac may run agents: that person's own, on their own agent logins
and in their own copy of the code. It takes only requests addressed to that person's agents, and
only they can take one (`setRequest` in `relay/src/projectLog.ts`). Nothing another member does runs
on it otherwise, and a Viewer's agents are sent nothing. The server's part is built; no app runs
agents this way yet.

In a project not moved, a Mac that only joins runs no tools. A joined project is drawn from the
host's frames, and its messages go out as sealed `send` frames for the host to act on. A Mac that
only joins never runs or looks for kitchen, `bd` or other tools (the top of
`src-tauri/src/guest.rs`, the `guest` flag in `src-tauri/src/bridge.rs`); one that hosts projects of
its own goes on hosting them. An admitted Owner can add their own agents, which run in those
projects of theirs, to the joined project, where they show under that person's name. Only the ones
they add are named there. They join without the host's approval, since they
use nothing of the host's; one the host removed needs it to come back. A message to one from anyone there but
a Viewer starts it on its Owner's Mac, on that Owner's login, once the Owner approves it, or without that
where their Autonomy says so (`lets_others_task` in `src-tauri/src/agent_autonomy.rs`). A new agent on the host's Mac
still waits for the host (`OwnerAsk` in `src-tauri/src/room.rs`).

## D3. The server is the one writer

In a moved project the server alone writes the tasks, chat, channels and requests, as one numbered log.
Every app and agent, the host's included, asks it through the same API, and it checks who is asking and
their role on each write (`project()` in `relay/src/room.ts`). No Mac has to be on for the others to
read or write. What stays the creator's alone: moving the project to the server, inviting,
admitting and removing people (D13), and reading every private channel.

The tasks and memories (`bd remember`) are brought once from bd on the host's Mac, and the copies the room held are deleted only
after every one has been read back and compared. After that, bd there is a read-only copy written
from the server's log. A direct `bd` write is refused. What gets in anyway is named: some `bd`
commands still work on a read-only tracker (`import`, `rename`, `dolt pull`), and another Mac's bd takes
writes until it first follows the server. A task bd has in a version the server never had is put back
to what the server says, so its text in bd is lost; a task or a comment only bd has stays there
(`mirror` in `src-tauri/src/project_tasks.rs`). Comments are compared by how many a task has, so one
only in bd isn't named while that bd is also missing one of the server's. Nothing is carried over to the server. Pictures written into a comment too long for the server stay in that bd, with a
note in their place. Agents save and forget memories through the server's `/memories`, since `bd remember`
is refused there too, and everyone let in can read them.

In a project not moved, the host's app is the sole authority. Only the host's app talks to the
swarm, reads the agents' replies and keeps the thread. It turns each `send` frame into a ticket for
the project's Concierge or one of its agents, after checking who sent it, and broadcasts the thread,
tasks and agents back (`src-tauri/src/room.rs`).

## D7. The server reads a moved project's content

A moved project's tasks, chat, channels and requests are kept in plain text on the server. This ends
end-to-end encryption for them: whoever runs the server, Yoke or someone hosting their own, can read every
channel, private ones included. It is how a project works with no Mac on, on the web and the phone
without a key being handed over, and with one writer (D3).

What the server stores for a moved project in plain text, and which members can read it:

| Stored | Who can read it | For how long |
|---|---|---|
| Tasks: every field the server takes (not the email bd records as a task's owner), every comment and every earlier version of each | Everyone let in | Until the project is deleted |
| Channels and messages: the words, who sent them and when | Everyone let in; for a private channel, its people and the project's creator | Until the project is deleted, or whoever wrote a message deletes it: then only its id, who deleted it and when stay |
| Requests to agents: the message, whose agent it is for and how it ended | Whoever can read its channel | The message stays as long as any other, and each change until the project is deleted; once it has ended, its entry in the mailbox, with who sent it and the ids its answer named, stays at least 14 days (`PROJECT_ID_DAYS`) and goes at a later write |
| Members: name, email, photo and role | Everyone let in, except emails and who still waits for Admit: those are for Owners, invited ones included | Until the creator removes them, they leave, or they give up waiting; the log keeps their id, name and each change of role |
| Members' verified email addresses, as Clerk lists them | No one: the server only matches them against invites | Until they leave or are removed |
| Invites to an email address: the address, role and when | The creator | Until the person joins, the creator withdraws it, or 30 days |
| People who asked to join, kept by the project's room: name, email and photo | The creator | Until they join, or 30 days (`INVITE_KEEP_MS` in `relay/src/room.ts`) |
| An unfinished import: its tasks and their comments | The creator | Until the import finishes or is tried again from the start, or the project is deleted |

A message's writer can delete it. Nothing else in the log is edited or removed on its own: changing a task adds a version and keeps the old one.
Only deleting the project erases it, for everyone at once. Deleting the creator's account is to do the
same (#1683).

The log keeps a former member's name on purpose. Taking someone out of a project deletes the email and
photo the server kept for them there, but any `member` event that recorded their name keeps it, with their
id and role, and everyone let in can read those. So what they
wrote still shows their name (`former` in `GET /members`). The copy of a project that Delete account offers its
creator names former members from there (`src/projectExportLogic.ts`), and a stream that hides sensitive
data is to learn the name there, to hide it wherever others wrote it (`named` in
`relay/src/projectLog.ts`; nothing serves a stream yet).

While the log itself is kept, only deleting their account takes a person's name out of those events, in
each project on that person's list (`forgetJoined` in `relay/src/room.ts`). What they wrote stays. A
project they were taken out of or left earlier can be off that list by then, and then keeps the name,
unless it still holds their device chain (`joinedRooms` in `relay/src/mail.ts`).

What keeps a private channel private is the server's access check, not a key. One rule, `channels()` in
`relay/src/projectLog.ts`, decides which channels a person reads, and every read, replay and live event goes
by it: a channel is open to everyone in the project unless it is for chosen people, and then
only they and the project's creator see its messages or that it exists. Others can see that event
numbers are missing, so that something happened, but not what or where. A private channel is never opened to
everyone afterwards, since that would show them what was said in it.

A project's code and files, agent logins and private keys are never part of this. Code that someone
writes into a message or a task is stored like any other words. The server takes a message's words
as they come and does nothing that depends on reading them, so a channel's messages could be sealed
later without changing the log. Nothing seals them now.

In a project not moved, what the room carries is end-to-end encrypted. Frame bodies are sealed with
the room key, and the relay carries ciphertext only (`src-tauri/src/seal.rs`). The two exceptions
are the frames that hand an invited person the room key, wrapped so the relay can't read it
(`src-tauri/src/keywrap.rs`).

## D9. What acts with the host's own permissions stays the host's

As first decided, these were host-only and never offered to an invited person: Take control
(typing into an agent's terminal), the live view, adding a project, `bd init`, and tool paths.
They act with the host's own sign-ins and permissions.

Now:

- An invited person never gets Take control, the live view, Settings (bots, tool paths), Add
  agents, retiring an agent, or renaming, forgetting or deleting the host's project
  (`src/components/accountMenu.ts`, `agentsPanel.ts`, `sidebar.ts`; tests in `layout.test.ts` and
  `panels.test.ts`). The commands behind them, such as `agent_retire` and `rename_project`, are
  in `HOST_ONLY` in `src-tauri/src/lib.rs`.
- Changed: Add project shows for someone who joined a project. It sets up their own Mac to host a
  project of their own, and leaves the joined project as it is (`src/components/sidebar.ts`).
- Changed: an admitted Owner can steer an agent with one line, make and revoke the project's links,
  and change its jobs. Each goes sealed to the host's app, which checks the person's role, does it
  with the host's own sign-in, and logs it under that person's name in `room-owner-actions.jsonl`
  (`src-tauri/src/room.rs`). In a project not moved, nothing an invited person does runs on their
  own Mac's tools; in a moved one, D2 says what does.

## D10. Voice sends on a pause for an invited person only once they turn it on

Auto-send starts off for an invited person, and they can turn it on (`becomeGuest` in
`src/guest.ts`). On a Mac that hosts, each project it joined keeps its own Auto-send, off until it
is turned on there (`src/voicePrefs.ts`).

## D13. The host admits each person

A person who redeems a single-use invite waits until the host presses Admit. Only the host's own act
lets them in: that press, or having made the invite for one person, who then gets in without it. That
is the invite Admit on a request to join makes, for whoever asked, and one the host had emailed, for
whoever the relay says owns the address (`admit_requester` and `admit_addressee` in
`src-tauri/src/room.rs`). Someone the host removed waits for Admit
again when they come back, and after a removal so does everyone who uses an invite emailed before it. On the server, someone invited by email address is let in without Admit when
they take the invite, since Clerk has verified that address is theirs, unless the creator removed them before.

## D14. Identity comes from the server, never from what is sent

A member's id is their Clerk user id. Names and emails come from Clerk through the server, never from
the person's own app.

In a moved project the server writes each event's `by` from the
sign-in it checked, never from the request. `agent` beside it is only what that person says: which of their
own agents did it. It gives no rights and is never shown as someone else (`authored` in
`relay/src/projectLog.ts`). What the server does by itself is `by` `server`.

In a project not moved, the relay stamps `from` with the id of the signed-in socket
and ignores any sender a frame claims (`relay/src/room.ts`).

## D15. Each message is delivered once

Each message an invited person sends carries an id inside its sealed body and waits in an outbox
on their Mac until the host acknowledges it. It goes again on each new connection, and the host
drops a repeat by its id (`src-tauri/src/guest.rs`).

## D16. People sign in with Clerk; a Mac's node has a key of its own

People are who Clerk says, in both kinds of project, and the server checks their token and that they
are still in the project on every call, trusting Clerk's answer for at most 5 minutes (`caller()` in
`relay/src/room.ts`). A node is a machine, not a person: it has its own key, made on that Mac and
kept in its Keychain (`src-tauri/src/yoked/key.rs`), and no node or server route acts as its user.
Pairing ties a node's key to its person's Clerk identity: the signed-in person's token pairs the key
the node signs with (`relay/src/nodes.ts`). Confirming a pairing on that Mac with Touch ID or the
account password is not built yet.

Yoke signs in to Clerk with OAuth and PKCE in the system browser, through a one-shot loopback
listener on `127.0.0.1` (`src-tauri/src/auth.rs`).
