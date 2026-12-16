# Room key per device: design

Date: 2026-12-16 · Bead: yoke-cz1.25 (epic yoke-cz1) · Status: design for review. No code until it is reviewed. Risk high: it decides who can get a room's key.

## 1. The gap

Since #1004, a single-use invite link carries no room key. The guest's Yoke makes a one-time X25519 key pair, sends the host its public half under a MAC keyed by the invite's token, and the host's app wraps the room key to it when the host presses Admit (`src-tauri/src/keywrap.rs`, `HostRoom::on_key_ask` and `HostRoom::admit` in `src-tauri/src/room.rs`). Every room the app makes is `guest_scope=project` (`src-tauri/src/relay.rs:317`), so a Clerk organization membership never opens a room. What is left:

- **A second Mac, or a reinstall.** The key lives in one `guest.json` per install (`src-tauri/src/guest.rs`, `Joined.key`). Nothing on main moves it to another install. An existing member's new Mac can't ask: `on_key_ask` only accepts an ask whose MAC matches an outstanding invite's token (`room.rs:907-913`). So the member needs a new invite from the host, then the host's Admit, and the host has to be online for both.
- **No key change after Remove.** The room key is made once in `new_room` (`room.rs:3078`) and never replaced. `HostRoom::revoke` (`room.rs:2431`) and the relay's `DELETE /members/:id` (`relay/src/room.ts:520`) cut the person's sockets and delete their frames, but a removed person keeps the key on disk. Anyone who later gets the room's ciphertext from the relay (its operator, or a copy of its storage) can give it to them, and they can read it. A reusable secret link also carries the key itself in `#k=` (`room.rs:3110-3128`), so revoking that link stops new joins through the relay but not decryption by someone who kept it.

#316 (device credentials for Memory) closed without merging and is about something else. There is nothing to build on.

## 2. Goals and non-goals

Goals, in order:
1. A member adds their own second Mac without an invite and without the host being online.
2. A member whose only install is gone gets back in without a new invite. That still needs the host, as today, but only an Admit click.
3. Removing a person, or one of their devices, changes the room key, so they can't read anything sent after it.

Non-goals: hiding who is in a room from the relay (it already knows); protecting against a compromised device that is still trusted; forward secrecy inside one key epoch; the host's own second Mac (control rooms, `device: "remote"`, have their own rules); the iPhone app. The browser client (`docs/superpowers/specs/2026-12-16-web-app-design.md`) is a later consumer of this design and is covered in §9.

## 3. Threat model

The same one `keywrap.rs` states. The relay carries frames and must never be able to read a room key. That includes a relay whose operator, or whoever altered it, is hostile. What a hostile relay can already do today and still can after this design: withhold or delay frames, see who talks when, and (with an invite link it has read, one it emailed for example) redeem it first and wait for the host's Admit.

What this design must not add: any path where the relay can get a room key sealed to a key it chose **without a person comparing something on two screens**. Every new way to hand over a key is checked against that rule in §5.

## 4. Decisions

| # | Decision | Why |
|---|---|---|
| K1 | **Each install has a device key.** On first need, Yoke makes an Ed25519 signing key and an X25519 key for receiving keys. The secrets go in one Keychain item, service `is.yoke.app.device` (`is.yoke.app.dev.device` in dev builds), next to the Clerk item (`auth.rs:147`). The device id is the first 16 bytes of SHA-256 over both public keys, base64url. Sign-out keeps the device key; it belongs to the install, not the session. | A long-lived key per install is what lets a key be sealed to a device that is offline at the moment it is sealed. Keychain keeps it out of `guest.json`, which is a 0600 file anyone with the user's file access can copy. |
| K2 | **A device is trusted for a member only through a signature chain the host can check.** The first device of a member in a room is trusted when the host Admits it (as today): its key ask carries the device's X25519 key in place of today's one-time key, plus its Ed25519 key and a signature over both, all under the invite token's MAC. There is no other way to become a member's first device: a statement that names itself a first device without an Admit or a K4 confirmation is refused, whatever room-key MAC or sealed proof it carries, because the old key proves nothing about the sender (§8). Every later device is added by an existing trusted device of the same member, which signs a statement `{room, member, new device public keys, added at}`. The relay stores these statements; it can't forge one, because it holds no device's signing key. A device is trusted while the device that signed it was trusted **when the host stored the statement**: the host's app numbers statements in the order it stores them, countersigns each addition and each revocation with its number, and refuses any statement from a device that it receives after that device's revocation, whatever the statement's own `added at` says (a signer writes that time, and a thief with a revoked Mac can backdate it). Member devices trust a chain device only through the host's countersigned statements, and treat it as revoked from its countersigned revocation on. A relay can delay a revocation reaching the host; Settings › Devices shows "Removing…" until the host's countersigned revocation comes back, and "Removed" only then. The member's own other devices don't wait to stop trusting the removed device: from their own signed revocation they accept nothing more it signs. That is all they do locally; they drop no keys and remove no device from the chain, so a stolen device that signs revocations of the member's others can at most make them ignore each other's statements until the host's countersignature settles it. Revoking a device does not by itself drop the devices it added (K9 says what does). | The relay can't add a device of its own: the host and other devices check every statement against the chain before sealing to it. |
| K2a | **The host's device key is pinned by every member device, and only it starts an epoch.** The host's app has a device key too (K1). Its Ed25519 public key travels inside every key it hands over: inside the wrap at Admit (authenticated by the invite token), inside a K4 wrap (authenticated by the code exchange), and from an old device to a new one inside a K3 wrap. A member device pins it on first receipt. If the host's Mac loses that key (a reinstall, a wiped Keychain), members' devices refuse its new rows; each member's device then goes through K4 once more, which pins the new host key through the two-way code check. There is no other re-pin path, so a relay can't announce a new host key. A new host key starts a new chain generation, with the generation number in each countersignature; devices order countersignatures by (generation, number) and ignore ones under a superseded host key. The host's app re-countersigns only the statements and revocations kept in its own room file, never copies fetched back from the relay, which could withhold a revocation. After a reinstall the room file is gone too, so no chain carries over: every member device enrolls again through K4, and Settings › Devices on each member device says "The host needs to confirm this Mac again". | Rows on the relay (K5) need a signer the relay can't be, and the device must already know that signer's key from a path the relay can't forge. |
| K3 | **Adding a second Mac is "Link a device", done by the member alone.** On the new Mac, Join → "I already use Yoke on another Mac". Both Macs sign in as the same Clerk user. The relay pairs them through a short-lived mailbox. Each screen shows a six-digit code derived from both devices' public keys; the member checks they match and presses Confirm on the old Mac. The old Mac then signs the new device (K2) and, for every room where this person is an invited member (never a room the Mac hosts: the host's own second Mac is a non-goal), wraps each epoch key it holds to the new device's X25519 key with the existing `keywrap` construction (ephemeral X25519, HKDF, ChaCha20-Poly1305, bound to room, member and both keys), with the pinned host key beside it. The whole hand-over (room, member, both devices' public keys, the wrapped keys and the host pin) is signed by the old device's Ed25519 key, the one the code covered, and the new device checks that signature before it unwraps anything (§4, code exchange). | Goal 1 with no host. The code comparison is the "two screens" check from §3: a relay that swaps in its own key gets a different code. Both screens are in front of the same person, so the check is easy. |
| K4 | **A member with no other device asks the host for their device.** The new install joins the room it is already a member of without an invite (the relay already lets a member's Clerk user connect; only the key is missing). It sends a `devask` frame with its public keys. The host sees "Jane Doe wants this room on a new device" with a six-digit code from the code exchange (§4), which covers both the device's and the host's public keys, and an Admit button that is enabled only after the host types the code Jane reads to them (call, chat, in person). The check runs both ways: Jane's new device shows the same code with "The host sees this code", and it accepts no hand-over or host key until she presses it. She presses it once the host tells her their Yoke said "Code matches", which it shows only when the code the host typed equals the one it computed itself. A relay answering in the host's name never reaches the real host, so the host never sees "Code matches" to tell her. The host then signs the device into the chain and sends the current epoch key wrapped to it, with the host's device key, signed by that host key (the one the code covered); the device checks the signature before it unwraps. | Goal 2. Without the code, the relay could send a `devask` in any member's name at any time and be handed the key at the next Admit; that would be wider than today's exposure, which needs an unused invite link. Typing the code makes this the same two-screen check as K3. The device side matters too: a relay that answers a `devask` in the host's name, with keys of its own, can make the device show a code, but the real host never sees an ask, so the host can't confirm it. Today's path (a new invite, then Admit) stays as it is. |
| K5 | **The host seals the room key for each trusted device and the relay keeps the sealed copies, signed.** A new table on the room's Durable Object: `room_keys (epoch, device, member, wrapped, signer, signature, created)`. The signature is the writer's Ed25519 signature over `(room, epoch, member, device, wrapped)`. A device that connects reads the rows for its own device id and opens a row only when it is signed by the pinned host key (K2a), or by a device in its member's own chain (a K3 hand-over) when the key in it matches the fingerprint `HKDF(epoch key, "yoke-epoch-id")` that the host signed into its announcement of that epoch (K6a). A row whose signer is revoked is never opened. A new epoch is used only once a host-signed row for it, or a chain row matching its host-signed fingerprint, has been opened. The host writes rows at Admit, at a K4 Admit, after checking a K3 statement, and at every key change (K7). | A device that was offline during a key change catches up from the relay without the host online. Epoch 0 predates announcements, so at migration (§8) the host's app also signs an announcement for epoch 0 with its fingerprint; a chain row for epoch 0 is checked against it like any other. Rows are ciphertext for one device; the relay learns nothing new. Device wraps have no invite token to prove who wrote them (§7), so the signature is what stops the relay writing a row with a key it chose and moving every device onto it. |
| K6 | **Frames name their key epoch.** Body format becomes `<id>.v3.<epoch>.<b64(nonce‖ct)>`, and the epoch is part of the associated data (`yoke-room-v3\0{sender}\0{kind}\0{room}\0{id}\0{epoch}`, beside `seal.rs:162`). A device keeps the keys of earlier epochs it was given, so it can still read the 24-hour backlog and saved threads. `v2.` bodies stay readable as epoch 0. | A key change needs a way to say which key sealed a frame. Binding the epoch in the AD stops the relay relabeling a frame. |
| K6a | **Only the newest epoch seals.** Each key change comes with an epoch announcement signed by the host's device key: `{room, epoch, fingerprint, last seq the host accepted under the epoch before}`. A device seals only under the newest epoch it has a signed announcement for. It opens an older epoch's frames only at or below that announcement's last seq, which covers the backlog and saved threads; a live frame under an older epoch is dropped. The host, which acts on everything an invited person sends, drops any guest frame under an epoch older than its current one, whether it arrives live or in a backlog replay after a restart, and answers the sender (once per member per epoch) with its signed announcement of the current epoch, so a device that was merely behind fetches the new row and resends from its outbox. Announcements are stored in their own table on the room's Durable Object, `epochs (epoch, announcement)`, not in the 24-hour backlog, so a device that joins or reconnects later still gets every one; a device that has a row for an epoch but no announcement for it doesn't use that row. A device that sees an announcement or a frame for an epoch newer than its own stops sending until it has opened that epoch's row, and says "Waiting for the new room key". | Without it, a removed person who kept the old key could, with a relay's help, inject frames under it after the change. A relay that hides a key change from a device entirely can still keep that device on the old key until it hears from the host; that is a relay withholding frames, which §3 already allows, and the host still refuses what the device sends. One gap is accepted: the cutoff is a relay-assigned seq, and the old key is symmetric, so a removed person working with a relay can insert frames into the old-epoch history a device fetches after the change. They show as history, never live, and the host acts on none of them: it drops every guest frame under an old epoch, replayed ones included. |
| K7 | **Removing a person or a device changes the key.** Only the host does it (D3 in the multiplayer spec: the host app is the sole authority). Remove, Remove device and Stop sharing make a new random key for the next epoch, wrap it to every remaining trusted device (K5), and switch sealing to it once the rows are stored. The same step re-makes every live role link's token (K8), and that comes first: the host's app records a new token for each live role link in its own room file and stops answering for the old ones, then stores the new rows, then announces the epoch, and tells the relay to retire the old link secrets, retrying until it does. A relay that can't be reached doesn't hold up Remove: K8 answers only for tokens the host holds as live, so an old token gets no key whatever the relay does. The Share dialog shows each role's new link to copy and send again, and says the old ones stopped working. A member with no enrolled device can't read the new epoch (an older Yoke can't enroll one, so the host's app goes by that, not by a version the relay could fake): the Remove confirmation names them ("Sam and Lee haven't confirmed a device yet and lose this project until they do"), and the change goes ahead; Remove is not held up by someone else's device. Canvas and Library frames use the room key too (`canvas_room.rs`, `library_room.rs`), so they switch with it. | Goal 3. Wrapping to every remaining device, not to people, means a member's devices that were offline pick it up at their next connect. Re-making the links' tokens matters because the relay refuses a removed person a reusable link only for that Clerk account (`room.ts:634-635`): with a second account and a kept link they would otherwise be let in at once (`room.ts:652-660`) and handed the new key automatically. |
| K8 | **Reusable secret links stop carrying the key.** A role link becomes `#i=<secret>&w=<token>` like a single-use one, and a device that joins through it asks for the key under the token's MAC as today. The difference from a single-use link: the host's app answers that ask by itself, without Admit, because the link's role already admits at once (`room.ts:652-660`). It answers only for a token it still holds as live (not an old token a key change re-made, and from a link it made) and never for a Clerk id on its own removed list: a removed person's ask waits for an explicit Admit, whatever the relay let through. | A link with `#k=` holds the key forever and outlives any key change. A link with a token can be re-made, which leaves the old token answering for nothing, and carries nothing a key change has to chase. |
| K6b | **Which epochs a device gets.** A device a member adds with K3 gets every epoch key the old device holds, so it reads the same history. A new member, or a device added by K4, gets the current epoch only; the relay's backlog under older epochs stays closed to them, and any older history they see is what the host's app sends them sealed under the current epoch. | A new member never had the older keys; there is no reason to hand them over. |
| K9 | **A member can remove their own device** from Settings › Devices: "Remove this Mac" or a lost one from another Mac. That posts a revocation statement signed by a still-trusted device of theirs (or by the host). When the removed device added others, the statement lists every device in that subtree by name and when it was added, and the person ticks which to keep; kept devices are re-signed by the device making the statement, the rest are revoked with it. The host checks the statement and runs K7. A host can also remove any device of any member, with the same list. | A lost Mac is the common case; the member is the person who knows. Dropping the whole subtree would cut off a member who lost the Mac that added their others; keeping it silently would keep a device a thief added with the stolen Mac. Asking by name settles both. |

Open, decided here so implementation doesn't stall (change them in review if wrong):
- K8 makes a role link depend on the host being online for a newcomer's key. A Viewer link opened while the host is offline waits with "Waiting for the host's Mac" until it is back. That is a regression for the "send a link and walk away" case, and it is accepted: a key that outlives Remove is worse.
- The six-digit code (K3, K4) is 20 bits, so it must not be something the relay can search for offline. A relay that sees a device's public keys could otherwise try key pairs of its own until one gives the same code (about a million tries, seconds of work). So the code comes from a commit-then-reveal exchange: the new device first sends `H(public keys ‖ nonce_new)`; the other side (old device in K3, host in K4) answers with its own random `nonce_other`; only then does the new device reveal its keys and `nonce_new`, and both compute the code from HKDF over both public keys and both nonces. Both sides' public keys (Ed25519 and X25519, the host's in K4, the old device's in K3) go into the code, so whatever is later signed by the other side's Ed25519 key is bound to what the person compared. A relay that substitutes keys must commit before it sees `nonce_other`, so it gets one guess per exchange: one in a million. To keep it from retrying until it wins, a mismatch is shown as "The codes don't match. Someone may be in the way.", and after 3 mismatches within an hour, the side that shows them (the old device in K3, the host in K4) refuses another exchange for that member (in K3, that Clerk user) for an hour, whatever device key the next exchange names, since a relay can make a fresh device key for every try. In K4 the host also rations the exchanges, not the asks: it answers at most 3 commits per member per hour, whatever device key each names. A fourth commit within the hour gets no nonce and waits; the host never drops a pending ask to make room for it, so a relay can't push the real ask out while the member reads their code (§11). A pending ask that is neither admitted nor declined expires after 10 minutes. The counts are kept in the device's Keychain item or the host's room file, so a restart doesn't reset them. Enough for a handful of people.

## 5. Key handover paths, checked against §3

| Path | Who wraps | What stops a relay key | Host online? |
|---|---|---|---|
| Single-use invite → Admit (today) | Host | MAC under the invite token; host's Admit | Yes |
| Role link (K8) | Host, automatically | MAC under the link's token; the relay never sees the token unless it served the link (same exposure as today's `#k=`, which hands it the key outright) | Yes |
| Link a device (K3) | Member's old device | Code compared on two screens, from a commit-then-reveal exchange | No |
| New device, no other (K4) | Host | Code read to the host and typed, from a commit-then-reveal exchange | Yes |
| Key change (K7) | Host | Only devices in the signed chain; rows signed by the pinned host key (K2a, K5) | No, for the devices: they fetch rows |
| Migration (§8) | Host | A key change at the host's first launch on the new version, then K4's typed code for each device; nothing rests on epoch 0 | Yes |

## 6. Relay changes

- Tables on the room DO: `room_keys` (K5) and `device_chain (room, member, device, statement, signature, signer, revoked)`. The relay's write rules: the host writes any row; a member writes `device_chain` rows for their own member id and `room_keys` rows only for devices of their own member id (a K3 hand-over). It checks size and those rules, nothing else; the host and devices check signatures. The `revoked` column is a cache of a signed revocation statement, which devices check for themselves.
- A pairing mailbox for K3, keyed by Clerk user id: two sockets of the same user exchange at most 4 frames within 5 minutes, then it is deleted. It lives in a per-user DO or in the existing account DO; the implementation chunk picks one.
- `Remove` (`room.ts:520`) also deletes that member's `room_keys` and `device_chain` rows.
- A `devask` frame type, sent unsealed, accepted like `KEY_ASK` (`room.ts:70`) from an existing member with no invite, and counted against the same `HELD_MAX`.

## 7. App changes

- `device.rs` (new): make, load and sign with the device key (K1); the code (K3, K4); chain statements and their checks (K2).
- `keywrap.rs`: wrap to a device's X25519 key with the device id in the info. Every wrap to a device (a K3 hand-over, a K4 hand-over, a `room_keys` row) carries the wrapper's Ed25519 signature over `(room, epoch, member, device, wrapped)`, and the device checks that signature against the signer the rules allow (the pinned host key; for a K3 hand-over, the old device whose key went into the confirmed code) before it calls `unwrap`. A wrap with no valid signature is never opened.
- `seal.rs`: v3 bodies with an epoch (K6); keep v2.
- `room.rs`: epochs in `Room` (`key` becomes `keys: Vec<{epoch, key}>`), K4 Admit with code, K7 on revoke, answering token asks from role links (K8).
- `guest.rs`: key rows on connect; Link a device; Remove device.
- UI: Join → "I already use Yoke on another Mac"; Settings › Devices; the host's code field on a device ask.

## 8. Migration

Rooms made before this ships are epoch 0, and epoch 0 may be held outside the room's current members: a removed person keeps it, a member who left on their own keeps it, and a reusable `#k=` role link carries it (`room.rs:3108-3112`) to whoever opened it, including a relay altered to read links opened on the join page it serves. The room's file on main records removals (`Room.revoked`) but not leaves, so the host's app can't tell which old rooms are clean. Any proof built on epoch 0 (a MAC under it, a reply sealed with it) is therefore no proof in an old room, and a relay speaking as a current member (it stamps `from`, `room.ts:951`) could use it to enroll a device of its own or to pass off a host device key it made.

So migration uses no epoch-0 proof:
- **The host's app changes the key (K7) the first time it starts on the new version,** in every room it hosts, with no members' devices enrolled yet. Epoch 0 stops sealing at once; anyone who holds it reads nothing sent after. The room's file records `migrated` only once the change is complete (role links' tokens re-made, rows stored, announcement sent). Until then the host's app seals nothing, acts on no frame it receives in that room (epoch 0 proves nothing there, per above), and sends only the change's own steps, retrying them at every launch and relay reconnect, so a failed or interrupted change never leaves epoch 0 sealing or steering anything. The project shows "Changing this project's key" while that lasts, and the step that failed when it does.
- **Each member's device enrolls through K4 once.** A member who opens the updated Yoke sees "The host needs to confirm this Mac" with a code, and the host's app lists every waiting device in one place, each with its code field, so a host with N members on M devices types M codes, each once. From the first launch, the host's Share dialog lists every admitted member with no enrolled device as "Needs to confirm a device", whether or not they have sent a `devask` yet, so nobody silently drops out of view. A member still on an older Yoke gets v3 bodies, whose marker isn't `v2.`, and their Yoke already reads that as a newer message version and asks them to update (`SealError::Version` and `UPDATE_REQUIRED`, `seal.rs:141-149`).
- **Old `#k=` role links are re-made** by that key change, as in K7: each live role link gets a new token-only link, and the Share dialog shows the new links and says the old ones stopped working.

Rooms made after this ships never had an epoch 0 outside the room: every device in them enrolls at Admit, K3 or K4.

## 9. Browser client

The web app (`app.yoke.is`) can hold a device key as a non-extractable WebCrypto key in IndexedDB (X25519 and Ed25519 are in current Chrome, Safari and Firefox). It then joins the same chain as any Mac. Until that client ships, nothing here depends on it.

## 10. What a reviewer should push on

- Whether K8's offline-host regression is acceptable, or role links should keep `#k=` with a key change re-making them.
- Whether K4's typed code is too much friction for a handful of people, given that today a reinstall already needs a new invite and Admit.
- The pairing mailbox's home (§6).
- §8's cost: after the host updates, every existing member's device needs one typed code before it can read the room again. The alternative, keeping epoch 0 sealing until members enroll, leaves the room readable by anyone who ever held a `#k=` link or was removed.

## 11. Two points the chunks settle (task-cz1.26)

Neither gives a relay a room key; both are about availability and recovery.

- **A fake device ask can stall a real one (K4).** A `devask` is unsealed and the relay stamps `from`, so a relay can file asks in Jane's name. Rule: the host rations the exchanges, not the asks. It answers at most 3 commits per member per hour, counted in its room file, whatever device key each names; a fourth commit within the hour gets no nonce and waits until the count allows it. Each answered commit is one online guess for a relay, one chance in a million, so it gets at most 3 an hour however many asks it files. The host never drops a pending ask to make room for another, so a fake ask can't push out the real one while the member reads their code. The host has one code field for the member, and the code it types is checked against every pending ask. It admits an ask only when the code matches that ask and no other: a code that matches more than one pending ask admits none and counts as a mismatch, so a fake ask whose code happens to equal the member's gains the relay nothing.
- **A stolen Mac can revoke the member's other devices first (K2, K9).** A pending revocation takes effect locally on the member's own devices at once, as K2 says: from it they accept nothing more the revoked device signs. This rule covers only the host's countersignature and the key change. The host countersigns a device's revocation of any device other than itself, and runs K7 for it, only once it confirms it in a dialog that names both devices ("Jane's MacBook wants to remove Jane's iMac"). A revocation of itself, or one made by the host, is countersigned at once. The host orders by when it received the revocation: it holds any statement from the revoked device that arrives after that, and countersigns it only if it declines the revocation. Two devices of one member that revoke each other appear in one dialog. Until the host decides, the most a stolen Mac does is make the member's devices ignore each other's statements, and the host can remove it from its own Settings › Devices.

## Chunks

### Global Constraints
- **Operating point:** a user-facing Mac app, used by a handful of people and one operator. Size the review bar to that, not to a large service.
- **Keys never leave the Mac in the clear.** Room keys, epoch keys, device secrets and invite tokens never appear in a log, a frame body other than a wrap, a ticket, a commit or a report. Device secrets live only in the Keychain item `is.yoke.app.device`.
- **The relay is untrusted for keys (§3).** Every path that hands over a key is either authenticated by a secret the relay doesn't hold (an invite token, the room key) or checked by a person comparing a code. No chunk may add one that isn't.
- **The host's app is the only authority** for epochs, chain countersignatures and Admit (D3 in the multiplayer spec).
- Keep `v2.` rooms and today's single-use invite flow working until chunk 2 migrates them. Existing tests stay green.
- Each chunk is its own branch and PR from `origin/main`, risk high, hand-reviewed against this spec.

### Chunk 1: Device key and signature chain
Implements: K1, K2, K2a, §11 (revocation confirmation)
Interfaces: produces `device.rs`, which makes, loads and signs with the device key, computes the device id, and builds and checks chain statements, countersignatures and revocations. Consumed by chunks 2–5.
Done when: tests make a device key, store and reload it through a stub keychain, and sign and check a statement. A first-device statement without an Admit or a K4 confirmation is refused, including one with a valid MAC under a key derived from the room key, sent with a `from` set to an admitted member. They refuse a statement signed by a device outside the chain, one signed by a device revoked before the host stored it, and one for another room or member. A backdated statement from a revoked device that arrives after the revocation is refused. A member device ignores a statement the host hasn't countersigned. A relay that reorders or withholds statements can't make a revoked device's addition count. After a host key change, the chain is re-countersigned under a new generation from the host's room file only, and with no room file every device re-enrolls. A revocation of another device takes effect at once on the member's own devices, while the host countersigns it and runs the key change only after the host confirms it; a revocation of itself is countersigned at once. A statement from the revoked device that the host receives after the revocation is held, and countersigned only if the host declines the revocation. Two devices of one member that revoke each other appear in one dialog.
Expected net LOC: about 420.

### Chunk 2: Key epochs, signed key rows, migration
Implements: K5, K6, K6a, K6b, K7, §6 (`room_keys`, `epochs`), §8
Interfaces: consumes chunk 1. Produces v3 sealing in `seal.rs`, `keys: Vec<{epoch, key}>` in `Room`, the relay's `room_keys` and `epochs` tables and their write rules, and the host's key change, which chunks 3–5 call.
Done when: tests show the following.
- **Sealing:** v3 round trips. v2 opens as epoch 0. A relabeled epoch fails to open.
- **Remove:** it writes rows for every remaining trusted device and none for the removed one. It re-makes every live role link's token on the Mac before the rows are stored, an old token gets no key, and a relay that fails to retire the old secrets doesn't stop it.
- **Offline devices:** a device that was offline during a change opens new frames after reading its row.
- **Rows:** a row the relay writes, one signed by a device outside the chain or a revoked one, and a chain row whose key doesn't match the host-signed fingerprint are not opened. No epoch is used without its signed announcement.
- **Old epochs:** live frames under an older epoch are dropped. The host drops guest frames under an older epoch, live or replayed, and answers once per member per epoch.
- **Migration:**
  - The host's first launch on the new version changes the key in every room it hosts.
  - Until that change is recorded as `migrated`, the host acts on no frame it receives in that room.
  - A change that fails midway resumes at the next launch.
  - Share lists every member with no enrolled device.
- **Relay:** vitest covers the write rules and their deletion on Remove.

Expected net LOC: about 720.

### Chunk 3: Link a device
Implements: K3, the code exchange in §4, the pairing mailbox in §6
Interfaces: consumes chunks 1 and 2. Produces Join → "I already use Yoke on another Mac" and the old Mac's Confirm.
Done when: tests show the following.
- Two devices of one user pair. Matching codes lead to a countersigned statement and signed rows for the new device.
- A relay that swaps one key, or sits in the middle of both sides with nonces of its own, produces different codes.
- A hand-over the relay replaces after the codes match fails its signature check.
- A reveal that doesn't match its commitment is refused.
- After 3 mismatches within an hour, a fourth exchange is refused, also after a restart.
- A room the old Mac hosts is not handed over.
- The mailbox expires.

A recorded run with two macOS users signed in as one Clerk user shows the codes and the second Mac opening the thread.
Expected net LOC: about 450.

### Chunk 4: Device ask confirmed by the host
Implements: K4, §11 (pending asks)
Interfaces: consumes chunks 1 and 2. Produces the `devask` frame (relay and app), the host's list of waiting devices with code fields, and the device's "The host sees this code".
Done when: tests show the following.
- The host's Admit stays disabled until the right code is typed, and a wrong code never shows "Code matches" and wraps nothing.
- The device accepts nothing before the member confirms.
- A wrap or host pin that the relay substitutes fails its signature check.
- A relay answering as the host gets nothing accepted.
- The fourth exchange for a member after 3 mismatches within an hour is refused, even with a new device key each time.
- With up to 3 answered asks for a member, one typed code admits only the ask it matches, and a fake ask doesn't push out the real one. Each wrong typed code counts once toward the cap, however many asks are pending. A pending ask expires after 10 minutes.
- A fourth commit for a member within the hour gets no nonce, and waits without dropping a pending ask.
- A typed code that matches two pending asks admits neither and counts as a mismatch.
- A `devask` from a removed member is refused.
- A new host key is pinned this way after the host's key is lost.

Expected net LOC: about 380.

### Chunk 5: Role links without the key, Remove device
Implements: K8, K9
Interfaces: consumes chunks 1–4. Produces token role links in Share, Settings › Devices, and revocation statements.
Done when: tests show the following.
- A role link carries no `k=`, and a token ask from it is answered without Admit.
- The host's app refuses an old token after a key change re-made it, even when a stub relay still accepts it.
- An ask from a Clerk id on the host's removed list waits for Admit.
- A member's signed revocation of their own device leads to a key change. It re-signs the devices the person kept from that device's subtree and revokes the rest.
- With the host offline, the member's other devices refuse anything the removed device signs while Settings shows "Removing…".

Expected net LOC: about 380.

Order: 1, then 2, then 3 and 4 in parallel, then 5.
