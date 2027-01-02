# Yoke for iOS: design

Date: 2026-12-12 · Epic: yoke-29w · Status: approved 2026-12-12 (relay plus Clerk, Tauri 2 iOS, builds in CI on a macOS runner). Amended the same day for the four-state status and the APNs check (D7).

Goal: from the iPhone, see every project's state, chat with its agents and people, move board cards, answer an agent's question with one tap, and get pinged only when something waits on you.

## 1. Ideas from Sparkle mobile (read-only, a private repo; no code copied)

Sparkle's app is an Expo "approvals remote": it mirrors the Mac's roster over a relay and answers prompts. Worth borrowing:

| Idea | Yoke use |
|---|---|
| The phone is a **thin remote**: it renders what the Mac sends, and the Mac is the authority. | Same (§2, A1). |
| **Host presence** plus an "account mismatch" empty state ("connected, but no Mac on this account") instead of an endless spinner. | Projects screen empty states. |
| **Answer card**: project first, agent second; a plain-words question; the exact terminal text verbatim in a capped monospace box; reply chips; free-text fallback; a risk badge. | Ask card (§3). |
| Approve and Deny chips **only** for an approval prompt, never faked onto a question the parser didn't understand. | Ask options come only from the host's parse. |
| A **stale notification** routes into the agent's current state with an "already handled" banner, never a dead end. The push carries the room and frame `seq`, so a cold start can catch up and route. | Push tap handling. |
| Not connected: keep the card and say "not sent", never drop the answer silently. | Outbox and send state. |
| **Mock or demo mode** that runs the whole UI with no backend. It's useful for development and for App Review's sign-in. | Reuse Yoke's `dev/mock.html` data as the demo mode. |
| A device registry with a human device name; **Unpair** revokes on the server (best effort, 5 s timeout) and always succeeds locally. | Paired devices list on the Mac. |
| Red sorts first; workers nest under their parent; per-row elapsed timers re-render on their own. | Projects and agents lists. |

Not borrowed: streaming raw PTY bytes to the phone and emulating VT100 there (heavy, and it leaks the terminal); its one-time-code auth hand-off (Yoke already has Clerk OAuth with PKCE); Expo or React Native (§2).

## 2. Architecture

The phone can’t run a swarm, so every action goes to the host Mac, and the Mac carries it out.

**A1. Transport: ride the multiplayer relay with Clerk sign-in. Recommended.** The relay is already deployed on yoke.is, end-to-end encrypted, Clerk-authenticated and backlogged (multiplayer spec D4–D7, D14–D16), and the host app already has a room client (`src-tauri/src/room.rs`, `relay.rs`, `seal.rs`).

| Option | Verdict |
|---|---|
| **Relay + Clerk** (the phone signs in as the host's own Clerk user) | Works anywhere, is already built and audited, is E2E, and its backlog covers iOS suspending the socket. Needs a new room kind and a push sender. **Choose.** |
| Direct to the Mac over Tailscale or the LAN | Needs a VPN or the same Wi-Fi, a listening port on the Mac, and its own auth. No. |
| A hosted Yoke backend that mirrors state | Breaks "the relay holds ciphertext only" and doubles the authority. No. |
| CloudKit or iCloud sync | Apple-only, slow, and opaque to the Worker. No. |

The gap: a project room today exists only once a host invites someone, and the relay treats any socket with the creator's `sub` as the host. So:

- **D1. Control room.** "Pair iPhone" on the Mac creates one **control room per host Mac** (`kind: "control"`). Only its creator's Clerk `sub` may join it; it has no invites. Every project is multiplexed into it: frame bodies carry `project`.
- **D2. Pairing by QR.** The Mac shows `yoke://pair/<roomId>#k=<roomKey>` as a QR code. The phone scans it, signs in with Clerk, and stores the room key in the iOS Keychain. The relay refuses the phone unless its `sub` equals the room's creator.
- **D3. Device role.** The `auth` frame gains `device: "host" | "remote"`, which the relay stamps on every frame. Host frame types (`event`, `beads`, `agents`, `ack`, and the new `ask` and `notify`) are accepted only from the `host` device. The host app accepts the new `control` frame only from a `remote` device whose `from` is the creator.
- **Inbox amendment (DROdio, msg-01MAJEMTDPF1JE7M8AHEPHYMBM, 2026-12-23).** The middle tab is Inbox and lists the same items as the Mac for its signed-in owner, except conversations and discussion lines that stay only on the Mac, with opening, comments and actions such as approval. The Mac window supplies its existing Inbox sources, including its read state, instead of the phone guessing membership from a limited thread history. The owner-only control room also accepts `inbox{item, revision, action, text?, view?}`: only a capability the Mac published for that exact item revision can run, and the callback stays on the Mac. An open view retains its conversation after the item leaves the unread list; closing that view only releases it and needs no current revision. A returning phone reopens a read from the current source or bounded source metadata remembered on the Mac, then receives a fresh capability; reopening grants no stale write. Read markers belong to the opened item, leaving other unread items and waiting questions alone. Task details and full direct-message conversations load when opened. It never accepts a tool, path, command or target supplied by the phone. Agent management remains Mac-only. Old Macs without this snapshot are shown as not ready, never as an empty Inbox. Queued, received and completed actions remain distinct. The roster remains one retained `agents` frame. Inbox parts use unstored `presence` frames; the phone's heartbeat asks for any version it lacks. After a completed command, it asks for a copy tagged with that command and waits for that complete copy before enabling the item's actions again. Visible read leases renew in unstored heartbeats, never as retained commands or receipts. Live view identities let a returning or reset view reopen; they do not change the action revision. Unread Yoke team conversations are represented only by a generic notice to read them on the Mac; their ids, names, message words and unread counts are not copied to the phone.

- **D4. Bounded powers.** A `control` frame is one of `send{project, text}` (mentions are written in the text, as on the Mac), `move{project, bead, to}` and `answer{ask, option | text}`. The host runs each through its existing paths, as the host, without the preamble Yoke adds to an invited person's message. The phone never gets Take control, live view, free keystrokes, Add project, `bd init` or tool paths (multiplayer D9). `answer` presses only keys the host itself parsed for that ask, and only after it checks the ask is still current.
- **D5. Asks** are a new host-side model: `{id, project, kind: "prompt" | "task", agent?, bead?, question, excerpt, options}`. A `prompt` is a numbered choice (a permission prompt, a picker) parsed from a blocked cook's screen (`kitchen peek`); answering it is `kitchen press` of the option's number. A `task` is an open bead labelled `needs-you` (the amber state); answering it comments on the bead and passes the comment to the Concierge, as the desktop board does. (Cook reports go to the Concierge, not to the person, so they are not a source.) The desktop shows the same asks, so this pays off on the Mac too.
- **D6. Push, "waiting on you" only.** The host sends `notify{askId | mentionId}` when a new ask opens or a person @mentions you. The relay sends an APNs alert to that user's registered devices with **generic text** ("An agent is waiting on you") and a payload of only `{room, seq}`: the ask's id is inside the sealed frame, which the app reads after catching up to `seq`. So no plaintext leaves E2E. Nothing else pushes. Later: a Notification Service Extension that decrypts a sealed preview.
- **D7. Push sender.** The relay signs APNs requests with the team's `.p8` key, held as a Worker secret, and calls APNs directly. Checked 2026-12-12: a deployed Worker's `fetch` to `api.sandbox.push.apple.com` gets APNs' own HTTP/2 answer (`403 MissingProviderToken`), which an HTTP/1.1 client can't get, so no FCM hop is needed.

**A2. Client stack: Tauri 2 iOS reusing Yoke's TypeScript UI. Recommended.**

| | Tauri 2 iOS (same repo) | Native SwiftUI |
|---|---|---|
| Reuse | Chat and thread rendering, markdown, board logic, `agentLogic` tones, frame rendering from the invited person's view, voice controller UI; the Rust `seal`, `room` and frame code compile for iOS unchanged. | None. Everything is rewritten, including XChaCha20 (CryptoKit lacks it: libsodium or a Rust FFI). |
| Feel | WKWebView: needs care with the keyboard, safe areas and scroll; there are no widgets or Live Activities. | Best. |
| Native needs | Small Swift plugins: APNs registration, ASWebAuthenticationSession for Clerk, Speech. QR scanning has an official plugin (`barcode-scanner`). | First-class. |
| Velocity | One codebase the swarm already works in daily, and the desktop and phone can't drift. | A second app to keep in step with every protocol change. |
| Risk | Tauri's mobile tooling is younger; every native capability means writing a plugin. | Time to first TestFlight. |

The UI is phone-shaped: a new mobile shell (tab bar: Projects, Inbox, Settings; a stack per project: Chat and Board) built from the existing components, not the desktop layout squeezed down. If the WKWebView feel fails the founder's bar after Chunk 4, the Rust core stays and only the view layer is redone in SwiftUI, calling it through UniFFI.

**Sign-in on iOS.** Clerk OAuth with PKCE as on the desktop (multiplayer D16), but the redirect is the custom scheme `is.yoke.ios://oauth/callback`, run through ASWebAuthenticationSession, because iOS has no loopback listener. A build made with `YOKE_IOS_HTTPS_CALLBACK=1` ends it on `https://yoke.is/signed-in/iphone` instead on iOS 17.4 and newer, an address iOS hands only to this app; it needs the Associated Domains capability on the App ID and that address beside the scheme in Clerk (`.github/workflows/testflight.yml`). Tokens go in the Keychain.

**Voice.** A hold-to-talk button using on-device `SFSpeechRecognizer` (`requiresOnDeviceRecognition`, so audio never leaves the phone), filling the composer; keyboard dictation works for free. Auto-send is off on the phone (as for invited people, D10). The desktop's whisper model is too big to ship in the app.

## 3. v1 scope

1. **Projects**: every project on the paired Mac, each with its light and its agents' in the four states the founder set for the desktop: red blocked, amber waiting on you, green working, gray idle (red, then amber, sorts first). The phone uses the desktop's shared status helper, not the older `agentTone` orange "problem". Agents nest beneath, with host presence and the empty states from §1.
2. **Chat per project**: the thread with @agent and @person mentions, sending as the host; people's messages from project rooms appear with their names.
3. **Board**: read the columns and move a card (a status picker, not drag), with the same comment, ticket and Undo as the desktop.
4. **Voice input** (§2).
5. **Push**: only for "waiting on you" (D6).
6. **Inbox tab and Ask card**: every open ask; one tap on an option answers it; free text answers a `report` ask.

Not in v1: live terminal view, Take control, adding projects or agents, joining someone else's project from the phone, iPad layout, Android.

## 4. Distribution: TestFlight under the existing Apple team

The team is the one whose Developer ID signs the Mac app (`APPLE_TEAM_ID` in the `release` environment). CI builds on a `macos` runner (this Mac has no full Xcode) and uploads with an App Store Connect API key.

What the founder must do (about 30 minutes):

1. **developer.apple.com → Identifiers:** register the App ID `is.yoke.ios` with the **Push Notifications** capability.
2. **Keys:** create an **APNs auth key** (.p8). Download it once, and put it and its Key ID in the 1Password "Yoke" vault.
3. **App Store Connect → Apps → +:** create the iOS app "Yoke" (choose a fallback name if "Yoke" is taken), bundle `is.yoke.ios`, SKU `yoke-ios`, primary language English.
4. **Users and Access → Integrations → App Store Connect API:** create a Team key with the **App Manager** role (or confirm that the existing notarization key has it). Put the Key ID, Issuer ID and .p8 in the vault, for CI signing and upload.
5. **Agreements, Tax and Banking:** make sure the Account Holder has accepted the current Program License Agreement (uploads stop otherwise).
6. **TestFlight → Internal Testing:** create a group "Yoke team" and add himself and any App Store Connect users. Internal builds need no review.
7. **Export compliance**, once: the app uses standard encryption (TLS and XChaCha20-Poly1305) only. Answer as "standard encryption, exempt" if he agrees; then `ITSAppUsesNonExemptEncryption=false` goes in the Info.plist.
8. **For external testers later:** a privacy policy URL (yoke.is/privacy), Beta App Description, feedback email, and a review sign-in (demo mode, or a Clerk test account).
9. **Clerk dashboard (not Apple):** add the redirect `is.yoke.ios://oauth/callback` to the "Yoke desktop" OAuth application, or create a "Yoke iOS" OAuth application with the same settings.
10. On the iPhone: install **TestFlight** and accept the invite.

## Chunks

### Global constraints
- **Operating point:** The founder and a few teammates on TestFlight internal testing; one operator. Size review to that.
- **Repos:** app and iOS target in `yoke-is/yoke` (public, MIT; `tauri ios init` in `src-tauri`); relay changes in the same repo's `relay/` Worker. One branch and draft PR per chunk from `origin/main`; CI green.
- **No Sparkle code.** Ideas only (§1). Open-source libraries are fine.
- The relay stays ciphertext-only (multiplayer D7). Push payloads carry no plaintext beyond ids.
- The phone never gets the host-only powers in D4, not even by a crafted frame; the **host** enforces this, not just the phone UI.
- No secrets (Clerk, APNs .p8, ASC key, room keys, tokens) in logs, commits or reports. Apple Team, Key and Issuer IDs stay out of the public repo: CI reads them from secrets.
- Never open a Yoke window on the founder's desktop: verify the mobile UI with `dev/mock.html` at a 390×844 viewport in headless Chrome, and the iOS build in a headless simulator (`simctl` screenshots) on CI or a machine with Xcode.
- Single-player and the multiplayer path for invited people stay unchanged; existing tests stay green.

### Chunk 1: Control room and device role (relay)
Implements: D1–D3 (relay side), D6 (device token registry)
Interfaces: produces `POST /api/rooms {kind:"control"}`, the `device` field on `auth` and on stamped frames, the `control`, `ask` and `notify` frame types, and `POST/GET/DELETE /api/rooms/<room>/devices` (APNs token, device name; control rooms only, so a device belongs to its room's creator), consumed by chunks 2–3
Done when: vitest shows that a control room refuses invites and any `sub` but its creator's; a `remote` socket's `event`, `beads`, `agents`, `ack`, `ask` or `notify` frame is dropped; a `host` socket's `control` frame is dropped; a forged `device` is overwritten by the relay; device register and unregister work, and a token is scoped to its `sub`. Budget about 250 net LOC including tests.

### Chunk 2: Host side: pairing, multiplexing, control ops, asks
Implements: D1, D2 (Mac side), D4, D5, D6 (host side)
Interfaces: consumes chunk 1 and the existing room client · produces "Pair iPhone" (a QR code), a paired-devices list with Unpair, per-project `event`/`beads`/`agents` frames in the control room, the ask detector, `ask` and `notify` frames, and handlers for `control` ops
Done when: tests with a fake Mac show that `send` lands as a host message without the preamble Yoke adds to an invited person's message; `move` runs the desktop's move path (status, comment, ticket); `answer` on a parsed prompt calls `kitchen press` with that option's key only after a fresh peek still shows the prompt, and a stale ask returns "already handled"; a `control` frame asking for anything outside D4 is refused; a `control` frame replayed after a relaunch (low `since`) or resent with the same command id acts once; a Claude Code choice prompt fixture parses into options; a `needs-you` bead becomes a `task` ask; one `notify` per new ask or mention, none for anything else. Budget about 600 net LOC including tests.

### Chunk 3: Push sender
Implements: D6, D7
Interfaces: consumes chunk 1's device registry and `notify` frames · produces APNs alerts with `{room, seq}` and generic text
Done when (a real push reaching a TestFlight build is a known limit here, checked under Chunk 4 once the founder's Apple steps are done; HTTP/2 from the Worker is already proven, D7): vitest with the push endpoint mocked shows that the JWT is signed with the .p8 and cached under 60 minutes, a 410 response removes the device, and no frame type other than `notify` triggers a push. Budget about 200 net LOC including tests.

### Chunk 4: iOS shell, sign-in and pairing
Implements: A2, §2 sign-in, D2 (phone side), §4 steps that CI can do
Depends on: §4 steps 1–5 and 9 by the founder
Interfaces: produces the iOS target, the mobile shell (Projects, Inbox and Settings tabs), Swift plugins for ASWebAuthenticationSession and APNs registration, QR pairing, the Keychain store, the relay connection with backlog catch-up on foreground, and a CI workflow that builds, signs and uploads to TestFlight
Done when: a TestFlight build installs on the founder's phone; a host `notify` shows the push alert on it (Chunk 3's live check); it signs in with Clerk, scans the Mac's QR code and shows "Connected to <Mac>"; a phone signed in as another user sees the mismatch state; backgrounding and returning catches up by `seq`; tokens live only in the Keychain (a test or grep). Screenshots in the evidence folder (`evidence/ios/`). Budget about 700 net LOC including tests.

### Chunk 5: Projects, chat and board
Implements: §3 items 1–3
Interfaces: consumes chunks 2 and 4 and the existing chat, board and `agentLogic` modules · produces the mobile Projects list, the project Chat and the Board with a status picker
Done when: tests map each of the four states to its colour through the shared helper and sort red, then amber, first; chat renders an @agent and an @person mention and sends through `control.send`; a card moved on the phone shows on the Mac's board with its comment, and Undo reverts it; headless-Chrome screenshots at 390×844 plus simulator screenshots for each screen. Budget about 550 net LOC including tests.

### Chunk 6: Inbox, Ask card, push taps and voice
Implements: §3 items 4–6, the §1 Ask card and stale-notification ideas
Interfaces: consumes chunks 2–5 · produces the Inbox tab, the Ask card, push-tap routing (cold and warm start), and hold-to-talk via a Speech plugin
Done when: tapping an option answers the agent on the Mac, end to end, with the ask disappearing on both; a push tap on a cold start opens the ask; a tap on an already-answered ask opens the agent with "already handled"; while offline, an answer stays on the card marked "not sent"; dictation fills the composer with on-device recognition and never auto-sends; a recording in the evidence folder. Budget about 450 net LOC including tests.

Order: 1, then 2 and 3 in parallel; 4 once the founder has finished §4 (it can start on the simulator before that); then 5, then 6. Total about 2,750 net LOC; expect about 3,500 after review.
