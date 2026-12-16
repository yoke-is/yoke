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
| K2 | **A device is trusted for a member only through a signature chain the host can check.** The first device of a member in a room is trusted when the host Admits it (as today): its key ask carries the device's X25519 key in place of today's one-time key, plus its Ed25519 key and a signature over both, all under the invite token's MAC. Every later device is added by an existing trusted device of the same member, which signs a statement `{room, member, new device public keys, added at}`. The relay stores these statements; it can't forge one, because it holds no device's signing key. A device is trusted while the device that signed it was trusted **when it signed**; revoking a device does not by itself drop the devices it added (K9 says what does). | The relay can't add a device of its own: the host and other devices check every statement against the chain before sealing to it. |
| K2a | **The host's device key is pinned by every member device, and only it starts an epoch.** The host's app has a device key too (K1). Its Ed25519 public key travels inside every key it hands over: inside the wrap at Admit (authenticated by the invite token), inside a K4 wrap (authenticated by the code exchange), and from an old device to a new one inside a K3 wrap. A member device pins it on first receipt. | Rows on the relay (K5) need a signer the relay can't be, and the device must already know that signer's key from a path the relay can't forge. |
| K3 | **Adding a second Mac is "Link a device", done by the member alone.** On the new Mac, Join → "I already use Yoke on another Mac". Both Macs sign in as the same Clerk user. The relay pairs them through a short-lived mailbox. Each screen shows a six-digit code derived from both devices' public keys; the member checks they match and presses Confirm on the old Mac. The old Mac then signs the new device (K2) and wraps every room key it holds to the new device's X25519 key with the existing `keywrap` construction (ephemeral X25519, HKDF, ChaCha20-Poly1305, bound to room, member and both keys). | Goal 1 with no host. The code comparison is the "two screens" check from §3: a relay that swaps in its own key gets a different code. Both screens are in front of the same person, so the check is easy. |
| K4 | **A member with no other device asks the host for their device.** The new install joins the room it is already a member of without an invite (the relay already lets a member's Clerk user connect; only the key is missing). It sends a `devask` frame with its public keys. The host sees "Jane Doe wants this room on a new device" with a six-digit code from the device's keys, and an Admit button that is enabled only after the host types the code Jane reads to them (call, chat, in person). The host then signs the device into the chain and wraps the key to it. | Goal 2. Without the code, the relay could send a `devask` in any member's name at any time and be handed the key at the next Admit; that would be wider than today's exposure, which needs an unused invite link. Typing the code makes this the same two-screen check as K3. Today's path (a new invite, then Admit) stays as it is. |
| K5 | **The host seals the room key for each trusted device and the relay keeps the sealed copies, signed.** A new table on the room's Durable Object: `room_keys (epoch, device, member, wrapped, signer, signature, created)`. The signature is the writer's Ed25519 signature over `(room, epoch, member, device, wrapped)`. A device that connects reads the rows for its own device id and opens a row only when it is signed by the pinned host key (K2a), or, for an epoch the device already knows the host started, by a device in its member's own chain (a K3 hand-over). A new epoch is used only once a host-signed row for it has been opened. The host writes rows at Admit, at a K4 Admit, after checking a K3 statement, and at every key change (K7). | A device that was offline during a key change catches up from the relay without the host online. Rows are ciphertext for one device; the relay learns nothing new. Device wraps have no invite token to prove who wrote them (§7), so the signature is what stops the relay writing a row with a key it chose and moving every device onto it. |
| K6 | **Frames name their key epoch.** Body format becomes `<id>.v3.<epoch>.<b64(nonce‖ct)>`, and the epoch is part of the associated data (`yoke-room-v3\0{sender}\0{kind}\0{room}\0{id}\0{epoch}`, beside `seal.rs:162`). A device keeps the keys of earlier epochs it was given, so it can still read the 24-hour backlog and saved threads. `v2.` bodies stay readable as epoch 0. | A key change needs a way to say which key sealed a frame. Binding the epoch in the AD stops the relay relabeling a frame. |
| K7 | **Removing a person or a device changes the key.** Only the host does it (D3 in the multiplayer spec: the host app is the sole authority). Remove, Remove device and Stop sharing make a new random key for the next epoch, wrap it to every remaining trusted device (K5), and switch sealing to it once the rows are stored. The same step withdraws every role link (K8); the Share dialog says the links were withdrawn and offers to make new ones. Canvas and Library frames use the room key too (`canvas_room.rs`, `library_room.rs`), so they switch with it. | Goal 3. Wrapping to every remaining device, not to people, means a member's devices that were offline pick it up at their next connect. Withdrawing the links matters because the relay refuses a removed person a reusable link only for that Clerk account (`room.ts:635-636`): with a second account and a kept link they would otherwise be let in at once (`room.ts:652-656`) and handed the new key automatically. |
| K8 | **Reusable secret links stop carrying the key.** A role link becomes `#i=<secret>&w=<token>` like a single-use one, and a device that joins through it asks for the key under the token's MAC as today. The difference from a single-use link: the host's app answers that ask by itself, without Admit, because the link's role already admits at once (`room.ts:652-656`). | A link with `#k=` holds the key forever and outlives any key change. A link with a token can be withdrawn and re-made and carries nothing a key change has to chase. |
| K9 | **A member can remove their own device** from Settings › Devices: "Remove this Mac" or a lost one from another Mac. That posts a revocation statement signed by a still-trusted device of theirs (or by the host). When the removed device added others, the statement lists every device in that subtree by name and when it was added, and the person ticks which to keep; kept devices are re-signed by the device making the statement, the rest are revoked with it. The host checks the statement and runs K7. A host can also remove any device of any member, with the same list. | A lost Mac is the common case; the member is the person who knows. Dropping the whole subtree would cut off a member who lost the Mac that added their others; keeping it silently would keep a device a thief added with the stolen Mac. Asking by name settles both. |

Open, decided here so implementation doesn't stall (change them in review if wrong):
- K8 makes a role link depend on the host being online for a newcomer's key. A Viewer link opened while the host is offline waits with "Waiting for the host's Mac" until it is back. That is a regression for the "send a link and walk away" case, and it is accepted: a key that outlives Remove is worse.
- The six-digit code (K3, K4) is 20 bits, so it must not be something the relay can search for offline. A relay that sees a device's public keys could otherwise try key pairs of its own until one gives the same code (about a million tries, seconds of work). So the code comes from a commit-then-reveal exchange: the new device first sends `H(public keys ‖ nonce_new)`; the other side (old device in K3, host in K4) answers with its own random `nonce_other`; only then does the new device reveal its keys and `nonce_new`, and both compute the code from HKDF over both public keys and both nonces. A relay that substitutes keys must commit before it sees `nonce_other`, so it gets one guess per exchange: one in a million. Enough for a handful of people.

## 5. Key handover paths, checked against §3

| Path | Who wraps | What stops a relay key | Host online? |
|---|---|---|---|
| Single-use invite → Admit (today) | Host | MAC under the invite token; host's Admit | Yes |
| Role link (K8) | Host, automatically | MAC under the link's token; the relay never sees the token unless it served the link (same exposure as today's `#k=`, which hands it the key outright) | Yes |
| Link a device (K3) | Member's old device | Code compared on two screens, from a commit-then-reveal exchange | No |
| New device, no other (K4) | Host | Code read to the host and typed, from a commit-then-reveal exchange | Yes |
| Key change (K7) | Host | Only devices in the signed chain; rows signed by the pinned host key (K2a, K5) | No, for the devices: they fetch rows |
| Migration (§8) | Host | MAC under the room key, and only in rooms that never removed anyone; elsewhere K4 | Yes |

## 6. Relay changes

- Tables on the room DO: `room_keys` (K5) and `device_chain (room, member, device, statement, signature, signer, revoked)`. The relay checks nothing in them except size and that a member writes only their own rows; the host and devices check signatures.
- A pairing mailbox for K3, keyed by Clerk user id: two sockets of the same user exchange at most 4 frames within 5 minutes, then it is deleted. It lives in a per-user DO or in the existing account DO; the implementation chunk picks one.
- `Remove` (`room.ts:520`) also deletes that member's `room_keys` and `device_chain` rows.
- A `devask` frame type, sent unsealed, accepted like `KEY_ASK` (`room.ts:70`) from an existing member with no invite, and counted against the same `HELD_MAX`.

## 7. App changes

- `device.rs` (new): make, load and sign with the device key (K1); the code (K3, K4); chain statements and their checks (K2).
- `keywrap.rs`: wrap to a device's X25519 key with the device id in the info, reusing `wrap`/`unwrap` with the token replaced by a fixed salt for device wraps. A fixed salt means anyone who knows a device's public key can make a wrap that opens; the row signature (K5) is what authenticates it, so `unwrap` for device rows is called only after the signature check.
- `seal.rs`: v3 bodies with an epoch (K6); keep v2.
- `room.rs`: epochs in `Room` (`key` becomes `keys: Vec<{epoch, key}>`), K4 Admit with code, K7 on revoke, answering token asks from role links (K8).
- `guest.rs`: key rows on connect; Link a device; Remove device.
- UI: Join → "I already use Yoke on another Mac"; Settings › Devices; the host's code field on a device ask.

## 8. Migration

Existing rooms are epoch 0 and keep working. A member's install that already holds the room key enrolls its device key on its first connection after the update. Its first-device statement carries a MAC over `(room, member, device public keys)` under `HKDF(room key, "yoke-device-v1")`, which only a holder of the room key can make; the host's app accepts a first device only with that MAC, signs it into the chain, and sends its own device key (K2a) sealed with the room key in reply. A member already on two Macs before this ships enrolls both this way; the host sees both in Settings › Devices and can remove either.

The MAC proves the room key, not the person, so it is only as good as the set of people who hold that key. In a room where the host has ever removed someone (`Room.revoked` is not empty), a removed person still holds epoch 0 and, with a hostile relay speaking as a current member (the relay stamps `from`, `room.ts:951`), could enroll a device of their own. In those rooms the host's app accepts no first-device statement by MAC: each member's device goes through K4 (a code typed by the host) once, and the host's first K7 then leaves the removed people behind. Old `#k=` role links keep working until the host's first key change, then stop opening new frames; the Share dialog says so and offers to make new ones.

## 9. Browser client

The web app (`app.yoke.is`) can hold a device key as a non-extractable WebCrypto key in IndexedDB (X25519 and Ed25519 are in current Chrome, Safari and Firefox). It then joins the same chain as any Mac. Until that client ships, nothing here depends on it.

## 10. What a reviewer should push on

- Whether K8's offline-host regression is acceptable, or role links should keep `#k=` with a key change re-making them.
- Whether K4's typed code is too much friction for a handful of people, given that today a reinstall already needs a new invite and Admit.
- The pairing mailbox's home (§6).

## Chunks

Each chunk is its own branch and PR from `origin/main`, risk high, reviewed against this spec. Done-when clauses name the tests; LOC are net, including tests.

1. **Device key and chain** (K1, K2, K2a). `device.rs`, Keychain item, statements and checks. Done when: tests make a device key, store and reload it through a stub keychain, sign and check a statement, and refuse a statement signed by a device outside the chain, by a device that was revoked before it signed, or for another room or member; a first-device statement without a valid room-key MAC is refused, and one is refused by MAC in a room with a past removal. About 360 LOC.
2. **Epochs and key rows** (K5, K6, K7, §8). Done when: tests show v3 round trips, v2 still opens as epoch 0, a relabeled epoch fails to open, Remove writes a new epoch's rows for every remaining trusted device and none for the removed one, and a device offline during the change opens new frames after reading its rows. A row the relay writes, or one signed by a device outside the chain, is not opened, and no new epoch is used without a host-signed row. Relay vitest covers `room_keys` write rules and their deletion on Remove. About 610 LOC.
3. **Link a device** (K3). Done when: tests show two devices of one user pair, matching codes lead to a signed statement and the old device's key rows for the new one, a relay that swaps a key produces different codes and nothing is wrapped, a reveal that doesn't match its commitment is refused, and the mailbox expires. A recorded run with two macOS users signed in as the same Clerk user shows the codes and the second Mac opening the thread. About 450 LOC.
4. **Device ask** (K4). Done when: tests show an existing member's new install sends a `devask`, the host's Admit stays disabled until the right code is typed, a wrong code wraps nothing, and a `devask` from a removed member is refused. About 300 LOC.
5. **Role links without the key** (K8) and **Remove device** (K9). Done when: tests show a role link carries no `k=`, a token ask from it is answered without Admit, a withdrawn link's token is refused, a key change withdraws every role link, and a member's signed revocation of their own device leads to a key change, re-signs the devices the person kept from the removed device's subtree, and revokes the rest. About 380 LOC.

Order: 1, then 2, then 3 and 4 in parallel, then 5. Chunks 1 and 2 alone close goal 3 for people who are removed; 3 closes goal 1; 4 closes goal 2.
