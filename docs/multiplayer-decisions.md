# Multiplayer decisions

Code, tests and specs cite these as `(D9)` or "multiplayer D9". They come from the multiplayer
design that sharing a project was built from. This file lists the ones still cited, as they stand
now. A change that goes against one says so in its PR, and updates its entry here in the same PR.
Other specs number their own decisions (the web app's and the iOS app's among them), and they cite
these with the word "multiplayer".

D2, D3, D7, D14 and D16 changed on 2026-12-18, when DROdio decided that a hosted server holds each
project and reads its content. No app uses it yet, so every project today is one that hasn't moved.
Each of those entries says the rule for a project on the server, and all but D16, which is the same
for both, then say the rule for one that hasn't moved ("Not moved yet"). Code and specs that cite
D2, D3, D7 or D14 for the host's app, or for frames sealed with the room key, mean the second. These
are decisions, not a list of what is built: what the server does so far is in
[relay/README.md](../relay/README.md#project-server), and anything missing there isn't built yet.

How the pieces work end to end, and what leaves the Mac, is in AGENTS.md under "What leaves the
Mac, and how".

## D2. A Mac that joins runs only its own person's agents

**On the server:** a Mac may bring agents to a project someone else started. Its node, the background
process that runs agents, starts them there with that person's own sign-ins. Nobody else in the
project can make that Mac run anything its person hasn't allowed. No Mac works this way yet: the node
must enforce it before one does. Someone who brings no agents needs no Mac and no tools.

**Not moved yet:** a Mac that only joins runs no tools at all. A joined project is drawn from the
host's frames, and its messages go out as sealed `send` frames for the host to act on. It never runs or
looks for kitchen, `bd` or other tools (the top of `src-tauri/src/guest.rs`, the `guest` flag in
`src-tauri/src/bridge.rs`); one that hosts projects of its own goes on hosting them.

## D3. The server is the sole authority

**On the server:** the server is the only writer of a project's tasks, chat, channels and mailbox,
and holds the one copy of each (`relay/src/projectLog.ts`). Every Mac, browser and phone is a client
of it, the creator's Mac included, so people can read and write with every Mac off. The server
checks who is asking and their role before each read and write. Code and working files stay on the
Macs. `bd` on a Mac is a read-only copy of the server's tasks. The creator alone still invites,
admits and removes people (D13), from their own Yoke app, so letting someone in or
taking them out waits for that.

**Not moved yet:** the host's app is the sole authority. Only it talks to the swarm, reads the agents'
replies and keeps the thread. It turns each `send` frame into a ticket for the project's Concierge or
one of its agents, after checking who sent it, and broadcasts the thread, tasks and agents back
(`src-tauri/src/room.rs`).

**Moving:** a project's tasks are in one place or the other, never both. Moving them deletes the sealed
copy the relay held, and nothing moves them back.

## D7. The server reads project content

**On the server:** a project's tasks, chat, channels and mailbox are plain text to the server.
People without a Mac read them when no Mac is online to hand over a key, and only a server that can
read them can be their one writer. Connections are encrypted (TLS). What the server holds is not
end-to-end encrypted.

- **Whoever runs the server can read everything in it**, private channels included: Yoke for the
  hosted one, or whoever hosts their own.
- **A private channel is kept private by the server's access checks**, not by a key of its own. Its
  chosen people and the project's creator can read it. To anyone else, an invited Owner included, it
  doesn't exist: one rule decides it for live events, replays, history and the channel list. They
  can still see a gap in the event numbers, so they can tell that something happened, not what or
  where.
- **The server never holds code**, private keys or an agent's sign-in.

**Not moved yet:** frame bodies are sealed with the room key, and the relay carries ciphertext only
(`src-tauri/src/seal.rs`). The two exceptions are the frames that hand an invited person the room
key, wrapped so the relay can't read it (`src-tauri/src/keywrap.rs`).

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
  (`src-tauri/src/room.rs`). Nothing an invited person does runs on their own Mac's tools,
  until their Mac brings agents as D2 says.

## D10. Voice sends on a pause for an invited person only once they turn it on

Auto-send starts off for an invited person, and they can turn it on (`becomeGuest` in
`src/guest.ts`). On a Mac that hosts, each project it joined keeps its own Auto-send, off until it
is turned on there (`src/voicePrefs.ts`).

## D13. The host admits each person

A person who redeems an invite waits until the host presses Admit. Only the host's own Admit sets
it, whatever the relay says (`src-tauri/src/room.rs`). Someone the host removed waits for Admit
again when they come back.

## D14. Identity comes from the sign-in, never the message

A person's id is their Clerk user id. Names and emails come from Clerk through the relay, never from
the person's own app.

**On the server:** every write is recorded as by the person whose access token sent it. A write may also
name which of that person's agents made it. That name is the sender's own claim, which the server
doesn't check, so it is always shown with the person and decides nothing about access.

**Not moved yet:** the relay stamps `from` with the id of the signed-in socket and ignores any sender a
frame claims (`relay/src/room.ts`).

## D15. Each message is delivered once

Each message an invited person sends carries an id inside its sealed body and waits in an outbox
on their Mac until the host acknowledges it. It goes again on each new connection, and the host
drops a repeat by its id (`src-tauri/src/guest.rs`).

## D16. A person is their Clerk identity, on any device

The Mac app signs in to Clerk with OAuth and PKCE in the system browser, through a one-shot loopback
listener on `127.0.0.1` (`src-tauri/src/auth.rs`). The web app signs in to the same Clerk account in the
browser, and that is all someone without a Mac needs.

**On the server:** a Mac that runs agents also has a key of its own, kept in its Keychain. Pairing will
tie that key to the person's Clerk identity, confirmed with Touch ID or their password, so a Mac is
known by its key and never by a name or address. Pairing this way isn't built yet.
