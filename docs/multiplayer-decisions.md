# Multiplayer decisions

Code, tests and specs cite these as `(D9)` or "multiplayer D9". They come from the multiplayer
design that sharing a project was built from. This file lists the ones still cited, as they stand
now. A change that goes against one says so in its PR, and updates its entry here in the same PR.
Other specs number their own decisions (the web app's and the iOS app's among them), and they cite
these with the word "multiplayer".

How the pieces work end to end, and what leaves the Mac, is in AGENTS.md under "What leaves the
Mac, and how".

## D2. A Mac that only joins runs no tools

A joined project is drawn from the host's frames, and its messages go out as sealed `send` frames
for the host to act on. A Mac that only joins never runs or looks for kitchen, `bd` or other tools
(the top of `src-tauri/src/guest.rs`, the `guest` flag in `src-tauri/src/bridge.rs`); one that
hosts projects of its own goes on hosting them.

## D3. The host's app is the sole authority

For a shared project, only the host's app talks to the swarm, reads the agents' replies and keeps
the thread. It turns each `send` frame into a ticket for the project's Concierge or one of its
agents, after checking who sent it, and broadcasts the thread, tasks and agents back
(`src-tauri/src/room.rs`).

## D7. End-to-end encryption

Frame bodies are sealed with the room key, and the relay carries ciphertext only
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
  (`src-tauri/src/room.rs`). Nothing an invited person does runs on their own Mac's tools.

## D10. Voice sends on a pause for an invited person only once they turn it on

Auto-send starts off for an invited person, and they can turn it on (`becomeGuest` in
`src/guest.ts`). On a Mac that hosts, each project it joined keeps its own Auto-send, off until it
is turned on there (`src/voicePrefs.ts`).

## D13. The host admits each person

A person who redeems an invite waits until the host presses Admit. Only the host's own Admit sets
it, whatever the relay says (`src-tauri/src/room.rs`). Someone the host removed waits for Admit
again when they come back.

## D14. Identity comes from the relay, never the frame

A member's id is their Clerk user id. The relay stamps `from` with the id of the signed-in socket
and ignores any sender a frame claims (`relay/src/room.ts`). Names and emails come from Clerk
through the relay, never from the person's own app.

## D15. Each message is delivered once

Each message an invited person sends carries an id inside its sealed body and waits in an outbox
on their Mac until the host acknowledges it. It goes again on each new connection, and the host
drops a repeat by its id (`src-tauri/src/guest.rs`).

## D16. Identity is Clerk

Yoke signs in to Clerk with OAuth and PKCE in the system browser, through a one-shot loopback
listener on `127.0.0.1` (`src-tauri/src/auth.rs`).
