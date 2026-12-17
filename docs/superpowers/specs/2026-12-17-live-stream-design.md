# Live stream a project: design

Date: 2026-12-17 · Epic: yoke-26fvy · Task: yoke-26fvy.1 · Status: design for review. No code until it is reviewed. Risk high: it publishes a whole project outside the room, possibly to anyone with a link.

Goal: the host presses **Live stream** at the top of a project and gets a secret link. Whoever opens it watches the whole project in a browser as it happens (chat, board, epics, tasks, agents) and can click around everything but change nothing. With **Hide sensitive data** on, everything sensitive shows as a blur. DROdio's hard rule: the blur is drawn where text was removed on the host's Mac. The original characters never reach the relay or the viewer's browser, so no setting, bug or developer tool on the viewer's side can reveal them.

## Open questions for DROdio

1. **Is Hide sensitive data on by default, and forced on for Anyone with the link?** Recommendation: on by default for every stream, and locked on (checked and greyed out) when the visibility is Anyone with the link. Project members may turn it off.
2. **Are people's names sensitive?** Recommendation: with Hide sensitive data on, a person's name is blurred everywhere except the host's own name, and people's photos are not sent. Agents' names, roles and states stay visible, since they are how the project works. A members-only stream without Hide shows names as the app does.
3. **Images, attachments and canvases.** Pixels can't be checked for sensitive text on the Mac without a model, and Yoke calls no model APIs. Recommendation: a stream never sends images, attachments or canvases in v1. Each one shows as "Image not shown in the live stream", whatever the Hide setting.
4. **May the relay carry and keep a stream's sealed frames?** It is a new kind of data through an existing hosted piece (§7), which AGENTS.md says needs a person's yes. Recommendation: yes. The relay holds only ciphertext, keeps only the latest snapshots and 200 messages, and deletes them when the stream ends or has been idle for 24 hours.
5. **Where does the viewer open before app.yoke.is is in production?** Its production deploy (yoke-wex8t.16) waits on you. Recommendation: build and prove the stream on app-staging.yoke.is and relay-staging.yoke.is. The PR that adds the Live stream button to the app lands only once app.yoke.is is live, so no stream link points at a page that isn't there and no release carries a hidden button.

## 1. What exists to build on

| Piece | Where | What the stream reuses |
|---|---|---|
| Secret links (epic yoke-0cajl) | `src-tauri/src/item_shares.rs`, `item_share_snapshots.rs`; relay `item_shares` table and `GET/PUT/PATCH/DELETE /api/rooms/<room>/shares/<id>` (`relay/src/room.ts`); dialog `src/components/secretShare.ts` | The dialog with its visibility choice (Anyone with this link can view, Project members), the link form with the key in `#k=`, the relay's membership check for members-only reads (`shareActor`), the refresh loop that obeys the global Stop (`stop::spawn`, `Halt`), and the action log line with its undo (`rooms::log_link`) |
| Web app (epic yoke-wex8t) | `src/web/` (`seal.ts`, `guest.ts`, `tauri.ts`, `auth.ts`, `store.ts`), `web/worker.mjs`, design `2026-12-16-web-app-design.md` | The UI modules running in a browser through the D2 `invoke`/`listen` seam, the TS seal with vectors shared with Rust, web sign-in for members-only streams, the CSP and no-third-party-script rules |
| Viewer role | relay `GUEST_TYPES` and `ROOM_ROLES` (`relay/src/room.ts:38`, `:45`); `access === "viewer"` in `src/guest.ts`, `src/role.ts` | The UI already hides every write control for a Viewer: no composer, no drag on the board, no Owner asks |
| Secret screen (#1183, #1312) | `src-tauri/src/secrets.rs`, `src/secretRedaction.ts`, `test-fixtures/secret-redaction.json` | Its key and token detection: known prefixes and high-entropy words. Not its Chief share-link exemption (§3) |
| What a guest gets today | `HostRoom::broadcast` and `snapshot` (`src-tauri/src/room.rs:3331-3460`), the room socket, `MAX_PLAIN` 190,000 | The three frame kinds the guest UI already renders: `event` (chat deltas), `beads` (the whole board) and `agents` (the whole swarm), fitted to the frame cap |

What does **not** work as is: a guest today is a member of the project's room, and every frame in that room is sealed once with the one room key and fanned out to every member (`room.rs:3331`). The host can't send one member a redacted copy and another the original. So a stream is a separate channel with its own key (D2).

## 2. Where redaction runs (D1)

**Decision D1: on the host's Mac, in the Rust core, on the full text of each field, before any trimming to fit a frame and before sealing.** Never in the relay and never in the browser. Redacting first matters: a 40-character key trimmed to 25 characters would fall under the entropy test's 32-character floor.

- The relay can't redact: it only ever holds ciphertext, and keeping it that way is a product promise.
- The browser must not: anything the browser receives, its owner can read.
- The Rust core already owns everything that leaves the Mac. Redaction sits in one function on one path: `stream::frame(kind, value) -> Result<Frame, Withheld>` builds the stream's projection, passes every text field through the redactor, then seals. There is no other route from project data to a stream frame.

Fail closed:
- **Allowlisted projection.** A stream frame is not the room frame minus some fields. It is a new value built field by field (§4). A field added to `Bead`, `Event` or the agents snapshot later does not reach a stream until someone adds it to the projection, with a redaction rule.
- **Hidden parts never enter the projection.** Agent-to-agent chat and reactions are dropped, as the room already drops them (`room.rs:3337`). Yoke's `<!-- yoke:… -->` markers, `Attached:` blocks of local paths and inline images are stripped as item shares strip them (`shared_text`, `item_share_snapshots.rs:15`), before redaction.
- **Every free-text field is redacted**: chat text, titles, descriptions, close reasons, labels, agent names and task notes, project name, file names, link text and link targets. Only fields of known shape pass untouched: ids that match the bead or event id pattern, status, priority, counts, timestamps, role and state enums.
- **An error withholds.** If redaction or projection fails for an item, that item is replaced by "Not shown in the live stream" and the failure goes to the Mac's log, without the text.
- **Over-redaction is the accepted error.** A blurred word that was harmless costs a viewer a word. A leaked key can't be taken back.

## 3. What counts as sensitive, and how each is found

The redactor is `src-tauri/src/redact.rs`: `spans(text) -> Vec<(Range<usize>, Kind)>`, then `apply(text, spans) -> String` with placeholders (§4). Spans that overlap merge to the widest, and its kind is the first in the list below. Detectors are regular expressions and small checks; no model, no network.

**What Hide sensitive data turns on.** The `secret`, `env` and `link` kinds, and `url` for private hosts and userinfo, run on every stream whatever the setting: a key or a Yoke invite link (which carries a room key) never goes to a viewer. Hide adds every other kind.

| Kind | Detector | What is hidden |
|---|---|---|
| `secret` | `secrets.rs`: the prefix list and the entropy test, through a new `secrets::spans` that `secrets::redact` is rebuilt on (its fixture unchanged). The stream calls it in a stricter mode: no Chief share-link exemption, more prefixes (`sk_`, `rk_`, `pk_`, `npm_`, `glpat-`, `AIza`, `xapp-`, `shpat_`), hex words from 24 characters, and UUIDs | The whole word |
| `env` | A line `[export ]NAME=value` or `NAME: value` where NAME is upper snake case, or any key whose name contains `key`, `token`, `secret`, `password`, `passwd`, `pwd`, `auth`, `credential`, `dsn` or `private` (in any case, also in JSON and YAML) | The value; the name stays, so `STRIPE_KEY=` reads as a setting being configured |
| `link` | Capability links: Yoke's own (any URL with `#k=`, `#i=` or `&i=` in its fragment, `/join/`, `/s/`, `/live/` paths on yoke.is, app.yoke.is, relay hosts and their staging hosts) and other services' share links (Chief `chief.bot/shared/…`, Zoom, Google Docs, Dropbox, Slack webhooks, preview hosts such as `*.ngrok.app`, `*.pages.dev`, `*.vercel.app`) | The whole URL |
| `url` | Every other URL. Private hosts: `localhost`, an IP literal, `*.local`, `*.internal`, `*.lan`, `*.corp`, `*.home.arpa` or a single label; any URL with userinfo (`user:pass@`) | The whole URL for a private host or userinfo. Otherwise the host stays and the path, query and fragment are hidden, except an allowlist of paths that name nothing private: `github.com/<org>/<repo>` and its `pull`, `issues` and `commit` paths, and `yoke.is` docs pages. Many share links keep their secret in a short path segment, so over-hiding is the safe side |
| `email` | `local@domain.tld` | The whole address |
| `phone` | Ten or more digits with the usual separators (`+`, spaces, dots, dashes, parentheses), not part of a longer token, not a date, version, SHA or bead id | The whole number |
| `address` | A house number, one to four words, and a street suffix (Street, St, Avenue, Ave, Road, Rd, Boulevard, Blvd, Lane, Ln, Drive, Dr, Way, Court, Ct, Place, Pl), optionally followed by a unit and a ZIP or postcode; a ZIP+4 alone. English-language addresses only in v1 | The whole address |
| `path` | A home folder: `/Users/<name>`, `/home/<name>`, `C:\Users\<name>`, `~<name>` | The user name segment only: `/Users/█████/projects/yoke` |
| `ip` | IPv4 and IPv6 literals outside documentation ranges | The address |
| `card` | 13 to 19 digits passing Luhn | The number |
| `person` | Names of people the host's Mac knows: the room's members and invitees, and authors of chat events who aren't the host or an agent (question 2). Matched without case at word boundaries, as the full name, as the first name alone when it has 3 or more letters, and as an @mention | The name, wherever it appears in text, agent names included, and the author field of their messages (shown as "Member" with a blur) |

Names of people Yoke has never heard of (in prose, in a task body) are not detected in v1: finding arbitrary names needs a model. The note says so in the docs page, and the Hide sensitive data checkbox's help text says "emails, phone numbers, addresses, keys, private links and the names of people in this project", not "all personal data".

The corpus for chunk .3 lives in `test-fixtures/stream-redaction.json`: realistic positives for every kind (a Chief share link, hex keys of 24 to 39 characters and every listed prefix among them) and realistic negatives that must pass untouched (bead ids, short SHAs of 7 to 12 characters, dates, version numbers, `github.com/<org>/<repo>/pull/<n>`, ordinary prose with numbers, Markdown, code identifiers). Full 40-character SHAs are hidden, as the outbound screen already hides them: accepted over-redaction.

## 4. A blurred span on the wire, and on screen (D3)

**Decision D3: a placeholder is a private-use-area token in the text: `U+E000`, one kind letter, the length in decimal, `U+E001`.** For example `see \uE000e12\uE001 for access` for a 12-character email. It carries the kind and a length, and not one original character.

- **Length is coarsened.** The length sent is the original's character count rounded up to a multiple of 4, at least 4 and at most 48. A blur that is too exact tells a viewer more than it needs (a 4-digit PIN versus a 6-digit one).
- **Forgery is harmless.** Before redaction the host removes every `U+E000`–`U+E001` from the source text, so a placeholder in a stream can only come from the redactor. Placeholders are drawn only in the stream viewer (`guest_view` says `stream: true`); everywhere else they render as the literal characters, so a member can't forge a "Hidden email" in the app.
- **Kind letters:** `s` secret, `v` env value, `k` link, `u` url, `e` email, `p` phone, `a` address, `h` path, `i` ip, `c` card, `n` person, `x` unknown or withheld.
- **Why in-band:** placeholders sit inside titles, bodies and chat text, which the UI already renders with Markdown and `textContent`. An in-band token goes through every existing field and the beads fitting in `room.rs`. A side table of offsets would break the moment fitting trims text. The stream's fitting never cuts inside a placeholder; if a frame still arrives with a `U+E000` and no `U+E001`, the viewer draws a blur to the end of that field.
- **Drawing it:** the Markdown renderer and every plain-text renderer in the guest UI turn a placeholder into `<span class="redacted" data-kind="e" aria-label="Hidden email">` filled with that many `U+2007` (figure space) characters. CSS draws it as a rounded block of the ink colour at 25% opacity with a 4px blur of its own edges, and the screen reader reads "Hidden email". Copying the text copies the figure spaces. There is no text under the blur to reveal, because none was sent.
- **Inside URLs and code:** a URL whose query was hidden is drawn as its visible part followed by the blur, and is not a link. Inline code and code blocks draw the blur inside the code style.

## 5. How a viewer gets the whole project, live (D2, D4)

**Decision D2: a stream is a channel, with its own key, of the relay room that holds the project's secret links.** Not a second room, not a member of the project room. That room is the project's room, or the links-only room item shares already make for a project that isn't shared or whose room is on another relay (`Rooms::new_item_room`, `item-rooms/`). So any project can stream, and the stream link names that room's relay.

- **Relay.** The project room's Durable Object gains a `streams` table `(id, visibility, created_at, ended)` and per-stream frame storage that keeps only the latest frame of each snapshot kind and the latest 200 `event` frames. A stream lives in the same Durable Object as the project's item shares, so the members-only check uses the same membership rules as `shareActor` (on a new path, since the token comes in the `watch` frame rather than a header) and Stop needs no cross-object call. A stream with no host frame for 24 hours is ended by the relay, as Stop would.
- **Host to relay.** By HTTP, as item shares publish: `POST /api/rooms/<room>/streams/<id>/frames` with a batch of sealed frames, from the host's own sign-in only (not a guest, not the owner's phone). This works for a links-only room, which the host's Mac never holds a socket to. The relay stores them against the stream and forwards them to that stream's sockets. A stream frame is never delivered to the project room's members, and project room frames are never delivered to stream sockets.
- **Key.** Each stream has a fresh 32-byte key made on the Mac. Frames are sealed with the existing v2 seal (`seal.rs`, XChaCha20-Poly1305) with sender `host`, the stream id as the room and kinds `event`, `beads`, `agents`, `history`, `state`. Each sealed body carries a sequence number and the host's time; the viewer ignores a snapshot older than the one it holds, so a relay replaying old ciphertext can't pass it off as current. The key travels only in the link's fragment; the relay never holds it. The TS seal in `src/web/seal.ts` opens them with no new crypto.
- **Link.** `https://app.yoke.is/live/<room>/<stream>#k=<key>[&relay=<origin>]`. The relay host goes in the fragment only when it differs from the default, as invite links do.
- **Viewer to relay.** `wss://<relay>/api/rooms/<room>/streams/<stream>/ws`. The first frame is `{"type":"watch","token"?:...}`. For a members-only stream the token is required and the relay checks project membership, then checks it again on the room sockets' schedule (`MEMBER_TTL_MS`) and closes the socket with 4003 when the host removes the person. For Anyone with the link no token is sent. The reply is `hello {stream, seq}`, then the stored snapshots and the latest 200 events, then live frames. The socket accepts nothing else from the viewer except ping: a viewer can't send a frame of any kind.
- **What the host publishes.** `beads` (the whole board, every epic and task, with the redacted projection of each bead and its comment count; comments and the Accountable and RACI people fields stay out, as yoke-0cajl.20 decided for shared items), `agents` (names, roles, states, the task each works on; owners blurred under question 2), `event` (each new chat message, redacted, images replaced), `history` (the latest 200 messages, sent at start, whenever a message is edited or deleted, and whenever the relay reports it lost its store) and `state` (live or paused). A viewer arriving at any moment gets the whole board and the latest 200 messages; older chat isn't sent. The snapshot kinds are published when they change, at most once every 2 seconds, so a burst of board changes costs one frame. Chat events go as they happen.
- **Viewer in the browser (D4).** The web app gains a `/live/<room>/<stream>` route, matched before `takeStartupLinks` (`src/web/sharedItemLink.ts`) would read the fragment as an invite. For Anyone with the link it keeps nothing in IndexedDB, `localStorage` or `sessionStorage` and holds the key in memory only. A members-only viewer who must sign in first has the key kept in that tab's `sessionStorage` across the sign-in redirect and removed on return, as shared items keep their target (`SHARED_ITEM_AFTER_SIGN_IN`), and sign-in writes the web app's usual browser record. Either way the fragment is stripped before first render. It answers the D2 seam's read commands (`guest_view` with `access: "viewer"` and `stream: true`, `beads_list`, `chat_history`, `chat_poll`, `kitchen_status`) from stream state and refuses every other command. The existing guest board, epic and task panels, chat and agents views render as they do for a Viewer, so every view is clickable and none can change anything. A banner across the top reads "Live: watching <project>" with the time of the latest frame, "Paused" after a `state` frame says so, and the host offline state after 45 s without a frame. Anyone-with-the-link viewers are never asked to sign in; members-only viewers sign in through the existing web sign-in.
- **Limits.** At most 100 viewer sockets per stream (the 101st gets "This live stream is full"), and at most 3 live streams per project. Both are relay constants, reversible.

## 6. Starting, stopping and revoking (D5)

- **Start.** Live stream at the top of the project opens `openSecretShare` with the visibility select and one more checkbox, Hide sensitive data (question 1). Create makes the stream on the relay (`PUT /api/rooms/<room>/streams/<id>`, host only), saves `{id, project, key, visibility, hide}` in `streams.json` (0600) under the app's data folder, starts publishing, and copies the link. The project's top bar then shows "Live" with the viewer count the relay reports and a Stop button.
- **Hide sensitive data is fixed per stream.** Turning it off on a live link would expose text to viewers who were promised less; changing it means Stop and a new stream. Visibility can narrow while live (to members-only closes every unsigned socket at once). It can widen to Anyone with the link only on a stream made with Hide on: the relay stores the `hide` flag at create and refuses that `PATCH` otherwise, and the Mac refuses it first.
- **Stop.** `DELETE /api/rooms/<room>/streams/<id>`: the relay marks the stream ended, deletes its stored frames, and closes every viewer socket with code 4010 ("stream ended"). A later open of the link gets `410 stream_ended`, and the viewer shows "This live stream has ended". The Mac stops its publisher at once. Until the relay confirms, the project shows "Stopping…", not ended, and the Mac retries; the key is deleted from `streams.json` only after the relay confirms. The key is never reused.
- **The global Stop** sends a `paused` state frame and halts the publisher like every other loop (`stop::Halt`). Nothing on the Mac runs for the stream while stopped, which is what "one key stops everything" promises; the relay goes on serving the last frames it holds, as it does for secret links. Stop doesn't end the stream: Resume publishes again. Quitting the app leaves it paused the same way, and the 24-hour idle end applies.
- **Removing the project's room** (Stop sharing) and forgetting the project end every stream of that project.
- **Log and undo.** Start, stop, visibility changes and the Hide setting go in the action log with `rooms::log_link` (`stream_start` with undo "stop the stream", `stream_stop` with undo "start a new stream"). Once the master audit log (yoke-6oe4w.4) exists, the same entries go there too.

## 7. What leaves the Mac

A new kind of data through an existing hosted piece: the relay carries and stores a stream's sealed frames (the latest snapshots and 200 messages) until the stream ends. It sees their size and timing and each viewer's IP address, as it does for rooms, and never the key. This needs DROdio's yes (question 4). AGENTS.md's "What leaves the Mac" list gains a **Live stream** entry in chunk .2, and the docs page, Features page and changelog follow in the chunk that ships the button.

Will frontier models or the vendors' apps ship this natively within a year? Not for Yoke projects: the stream shows Yoke's own board, chat and swarm across vendors, which no single vendor's app has.

## 8. Out of scope for v1

- Agents' live terminal screens. Guests don't see them today either; the agents view shows names, states and tasks.
- Images, attachments, canvases, page previews, Library, Memory and DMs (question 3; DMs are private by nature).
- Names of people Yoke doesn't know, and addresses not written in English.
- Video or audio, and viewers talking back (no chat, no reactions, no Ask to join from a stream page).
- A recording or replay after the stream ends.
- The iPhone app as a viewer, and streaming more than one project in one link.
- Per-field overrides (show this one email, hide this task).

## Chunks

### Global constraints

- **Operating point:** user-facing, public links. A host demos Yoke to an audience that may be anyone on the internet. Up to 100 concurrent viewers per stream, 3 streams per project, a board of up to a few thousand beads (the existing `MAX_PLAIN` fitting applies).
- **The relay stays ciphertext-only.** It never holds a stream key, never sees a stream's text, and never redacts.
- **Redaction runs only in the Rust core on the host's Mac**, on one path (`stream::frame`), on an allowlisted projection. Nothing is redacted in TypeScript, and the web app has no redaction code to bypass.
- **A stream viewer can send nothing** but `watch` and ping. The relay enforces it; the UI hiding write controls is not the enforcement.
- **No new crypto:** the v2 seal on both sides, with the shared vectors from yoke-wex8t.2.
- **The project room is unchanged** for its members: no new fields in its frames, and Mac and iPhone clients need no update.
- Agents never launch the app. UI is checked on the mock page and, for the viewer, in headless Chromium against app-staging with mock data.
- No real names, emails, keys or links in fixtures, screenshots or evidence: the corpus is made up and every key is a well-known test pattern.
- Each chunk is one PR off `origin/main`, with its checks from AGENTS.md's Definition of done.

### Chunk .2: Live stream button and dialog (yoke-26fvy.2)

Implements: §6 Start, the streaming state and Stop button, question 1's checkbox rule, §7's AGENTS.md entry.
Interfaces: produces `src-tauri/src/streams.rs` (`Streams::create(project, visibility, hide) -> StreamView`, `stop(project, id)`, `set_visibility`, `list(project)`), the commands `stream_create`, `stream_stop`, `stream_set_visibility`, `stream_state` (host only, not in `GUEST_SAFE`) with handlers in `dev/mockAgents.ts` (`stream_create` in `stop::REFUSED`, the other three in `stop::SAFE_WHILE_STOPPED`), the relay's `PUT`/`PATCH`/`DELETE /api/rooms/<room>/streams/<id>` with the `streams` table and its `hide` flag, the top-bar button, and `openSecretShare` taking an optional `hideSensitive` checkbox. Consumed by .3 (publisher start and stop) and .5.
Operating point: user-facing, public links.
Done when: mock-page screenshots show the Live stream button, the dialog with Hide sensitive data checked (and locked for Anyone with the link, if question 1 says so), and the streaming state with Stop; Rust tests cover create (key only in `streams.json` and the link, never in the relay request), stop (key deleted only after the relay confirms, "Stopping…" until then, action log line with its undo) and a relay refusal leaving nothing saved; relay vitest shows only the host can create, change or delete a stream, and widening a stream made with Hide off to Anyone is refused by the relay and the Mac; `npm run build`, `npm test`, cargo test, fmt and clippy pass. About 600 net LOC including tests.

### Chunk .3: Redaction on the host (yoke-26fvy.3)

Implements: §2, §3, §4's wire form and coarsening, §5's host publisher.
Interfaces: produces `src-tauri/src/redact.rs` (`spans`, `apply`, `redact`), `secrets::spans` with `secrets::redact` rebuilt on it (the existing fixture unchanged), `src-tauri/src/stream.rs` (the projection of `event`, `beads`, `agents`, `history`; `stream::frame`; the publisher loop under `stop::spawn`), the relay's `POST …/streams/<id>/frames`, host only, storing the latest of each snapshot and 200 events, and `test-fixtures/stream-redaction.json`. Consumes .2's `Streams`. Consumed by .4.
Operating point: user-facing, public links.
Done when: the corpus test replaces every positive with a placeholder of the right kind and coarsened length and leaves every negative byte for byte; a test builds the frames for a project seeded with every corpus positive in chat, titles, bodies, labels, agent tasks and file names, opens them with the stream key as a viewer would, and finds none of the originals (nor any 6-character substring of a secret) in the opened payload; a field added to `Bead` in a test does not appear in the stream frame; agent chat, reactions, `yoke:` markers and `Attached:` paths never appear; a key longer than the fitting limit is hidden whole, not trimmed then missed; with Hide off a key, a Yoke invite link and a Chief share link are still hidden; a redaction error withholds the item; placeholders in the source text are stripped; the global Stop halts the publisher; the relay refuses stream frames from a guest or the owner's phone and never forwards one to project members; cargo test, fmt, clippy and relay vitest pass. About 900 net LOC including the corpus and tests.

### Chunk .4: Stream viewer in the web app (yoke-26fvy.4)

Implements: §4 drawing, §5 viewer socket and `/live/` route, the limits.
Interfaces: produces the relay's `streams/<id>/ws` with `watch`, members-only check, replay of stored frames and the 100-socket cap; `src/web/stream.ts` (socket, open, state in memory) answering the seam's read commands; the `/live/` route in `src/web/main.ts`; the placeholder renderer in the Markdown and text views with `.redacted` styles, active only when `stream: true`. Consumes .3's frames and the web app's seal and sign-in.
Operating point: user-facing, public links.
Done when: a headless Chromium run against app-staging and relay-staging, with a test project whose host publisher is driven by a test harness (no app window), shows the board, an epic and a task opened by click, chat, and agents; a new message and a board change arriving live within 3 s; blurred placeholders drawn with no original text anywhere in the DOM or the page's network responses; a placeholder typed in the ordinary guest view shown as literal text; an older snapshot replayed after a newer one ignored; no composer, drag or other write control, and a crafted `send` frame from the viewer closing its socket; a members-only stream refusing an unsigned viewer and admitting a signed-in member; the fragment stripped before render; for Anyone, nothing in IndexedDB, `localStorage` or `sessionStorage`; for members-only, the key gone from `sessionStorage` after sign-in returns; screenshots at 1280×800 and 390×844 in `evidence/live-stream/`. About 800 net LOC including tests.

### Chunk .5: Stop ends every viewer and the link (yoke-26fvy.5)

Implements: §6 Stop, global Stop, Stop sharing, visibility narrowing, the action log and the audit-log hook.
Interfaces: produces the relay's 4010 close and `410 stream_ended`, stored-frame deletion on stop, the viewer's ended state, and the stream entries for yoke-6oe4w.4's log once it exists (a bd dependency, not a blocker for the rest). Consumes .2 and .4.
Operating point: user-facing, public links.
Done when: a relay test shows a connected viewer closed with 4010 within 2 s of Stop, a fresh open answered `410 stream_ended`, and no stored frames left; switching to members-only closes unsigned sockets; removing a member closes their members-only stream socket with 4003; a stream idle for 24 hours is ended with its frames deleted; Stop sharing or forgetting the project ends its streams; a Rust test shows the global Stop sending `paused`, halting the publisher without ending the stream, and Resume publishing again; the viewer shows "This live stream has ended"; start, stop, visibility and Hide appear in the action log with their undo text. About 300 net LOC including tests.

Order: .2 and .3 in parallel (they meet at `Streams`, which .2 defines first as a stub .3 can build on); then .4; then .5. **Total: about 2,700 net LOC.** Chunk .2 lands as two PRs: the core, relay and dialog first, and the top-bar button last, once app.yoke.is is live (question 5).
