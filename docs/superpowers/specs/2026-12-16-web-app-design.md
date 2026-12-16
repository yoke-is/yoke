# Yoke web app at app.yoke.is: design

Date: 2026-12-16 · Epic: epic-wex8t · Spike: task-wex8t.1 · Replaces the open decision in task-08wvd (DROdio picked option 1, a browser client, msg-01M9Y9D3K9ACAHRZJN4F1FFA5M).

Goal: someone invited to a project opens the link, signs up, and lands in the project in their browser, with no install. They see everything a guest sees in the Mac app (chat, board, agents, shared canvases) and can do what their role allows. Running agents still needs the Mac app, which the web app offers as step two.

## 1. The invite flow (fixed by DROdio, msg-01M9Y9JYED168S24FXR501116Y)

1. The host sends the invite link as today: `https://<relay>/join/<room>#k=<key>&i=<secret>[&n=<name>][&b=<bead>]`.
2. The join page's **default button becomes "Open in browser"**. It goes to `https://app.yoke.is/join/<room>#<same fragment>&r=<relay host>`. "Open in Yoke for Mac" (`yoke://join/…`) stays as a small text link for people who already have the app. The "Download Yoke for Mac" button leaves the join page.
3. The web app asks the person to sign in, or sign up. It uses the relay's hosted email-code page, which already creates the account when the email is new (docs/project-sharing.md, "Hosted email-code page").
4. The web app redeems the invite and opens the project. A single-use invite waits for Admit, as on the Mac.
5. Inside the web app, a banner reads: "Download Yoke for Mac to run your own agents in this project." Download is step two, not part of joining.

Returning later: `app.yoke.is` lists the rooms this browser has joined. A link opened again goes straight in.

## 2. What runs unchanged in a browser

Counted on `f0007ef9`. Non-test `src/` outside `src/mobile` is 32,147 lines in 235 files:

| Group | Files | Lines | Web build |
|---|---|---|---|
| Pure: no Tauri import, no `call()` | 141 | 13,599 | Unchanged |
| Use only `call()` from `src/app.ts:128` (the single desktop `invoke`) and app state | 80 | 14,702 | Unchanged once `call` has a web answer |
| Import `@tauri-apps/*` directly | 14 | 3,846 | Unchanged through a build-time alias (D2). Only the guest-reachable ones need a web answer |

The guest view's own modules come to 29 files and 9,253 lines: guest, guestOwner, chat, thread, chatView, composer, agentsPanel, board, boardLogic, boardView, toolbar, sidebar, markdown, the canvas modules, signin, stop, app and main. They already branch on `state.role === "guest"`. The proof that they run in a browser is `dev/mock.html`, which runs the whole UI, guest mode included (`?mode=guest&access=viewer|owner`, `dev/mock.ts:321-334`), in Chrome by answering IPC with `mockIPC` (`dev/mock.ts:729`). The web build swaps that mock for a real transport.

What does **not** exist in TypeScript is the guest's backend. Today Rust does it: `guest.rs` (3,779 lines, about half of them tests) holds the socket, redeem, the outbox, Owner asks and the local state. `seal.rs` (278 lines) seals and opens frames, and `canvas_room.rs` handles canvas parts. The iPhone app has no reusable piece: it compiles `seal.rs` in Rust, speaks the control-room protocol rather than the guest one, and keeps the key out of the page (`src-tauri-ios/src/link.rs:1-9`). So the web app needs a TS port of the guest client. That port is the largest chunk.

**Decision D1: port to TypeScript, not WASM.** `guest.rs` is tied to tungstenite, files and threads. Only `seal.rs` and the frame structs would cross over to WASM cleanly, and a WASM toolchain in the web CI job costs more than about 60 lines of seal logic. Both sides share fixed test vectors so they can't drift (Chunk 1).

**Decision D2: one transport seam.** `vite.web.config.ts` aliases `@tauri-apps/api/core` and `@tauri-apps/api/event` to `src/web/tauri.ts`, which hands `invoke(cmd, args)` and `listen(event, cb)` to the web guest client. This is the seam `mockIPC` already proves. The 14 direct importers and the `call()` users compile unchanged, and none of the UI modules needs editing. A command the web doesn't answer throws a `UiError` of kind `not_in_browser`. The UI already hides those commands for guests, so the error only matters for missed paths.

## 3. Guest commands and their browser equivalents

The authoritative list is `GUEST_SAFE` (`src-tauri/src/lib.rs:298-373`): a guest's window may run nothing else.

| Command or event (caller) | Mac today | Web |
|---|---|---|
| `app_mode` (main.ts:177) | Reads the `mode` file (guest.rs:48-61) | Always `{mode:"guest", room}` for the open room |
| `take_join_link`, event `join-link` (guest.ts:64,77) | Deep link | `location.hash` from the join page, then the hash is stripped (`history.replaceState`) |
| `choose_host` (guest.ts:132) | Host or Join fork | Not offered. The welcome screen is "Paste an invite link" |
| `guest_join` (guest.ts:104 → guest.rs:392) | `parse_link`, a trusted-relay check, `POST /api/rooms/<room>/redeem` with a Bearer token, `guest.json` (0600), then the socket | Same in TS. `fetch` needs CORS (Chunk 2). State goes in IndexedDB (D4) |
| `guest_view`, `list_projects`, `kitchen_status`, `has_beads`, `beads_list`, `chat_history`, `chat_poll`, `chat_outbox` | Read local `GuestRoom` state (guest.rs:1019-1107) | Read local JS state. No network |
| event `guest-changed` (guest.ts:163) | Emitted on each frame | Emitted by the TS client |
| `chat_send`, with `steer` for Owners (chat.ts:438) | Outbox on disk, then a sealed `send` frame (guest.rs:510-551, 662-683) | Same: IndexedDB outbox, then a sealed `send` over the WebSocket |
| `guest_leave`, `guest_dismiss` | Delete the file or one outbox entry | Delete from IndexedDB |
| `guest_invite`, `guest_members`, `guest_link`, `guest_links`, `guest_link_revoke` (guestOwner.ts) | Owner asks: a sealed `send {ask, reply}`, where `reply` is a fresh key. The host answers sealed with it; the guest waits up to 20 s (guest.rs:555-642) | Same in TS |
| `guest_canvas_take/send/ask/cursor`, event `guest-canvas` (canvas/live.ts, board.ts:546) | Sealed `yjs` parts, and cursors as `presence` id `cursor` (canvas_room.rs:76-205) | Same in TS. Yjs already runs in the frontend |
| `relay_up` (room.ts:277) | `GET /api/health`, protocol 2 | `fetch` (CORS) |
| `auth_person`, `auth_available`, `auth_sign_in`, `auth_cancel_sign_in`, `auth_sign_out` (signin.ts) | Clerk OAuth PKCE over a loopback; refresh token in the Keychain (auth.rs) | Clerk OAuth PKCE by redirect (D3) |
| `auth_delete_account` | Relay `DELETE /api/account` | `fetch` (CORS) |
| `auth_remove_mac` | Clears the Keychain | Not offered (Sign out covers it) |
| `open_url`, `page_preview_open` (markdownView.ts:38,78; board.ts:1460,1487) | System browser, native frame | `window.open(url, "_blank", "noopener,noreferrer")`. Live page previews are not offered |
| `canvas_export` (canvas/panel.ts:296) | Writes a file | Browser download of a Blob |
| `get_settings`, `set_*` that guests may call | Local settings file | `localStorage`, defaults otherwise |
| `stop_state`, `stop_all`, `resume_all`, event `stop-changed` | Global Stop also stops the guest's connection | `stop_state` is always "running". Stop is not offered: closing the tab is the stop |
| `agent_aliases` (agents.ts:24) | Host's local store | Empty list |
| `notify`, `set_badge`, `attention://open` | Dock badge, notification | Not in v1. `document.title` shows the count |
| `report_preview`, `report_send`, `log_ui` | Support ticket, UI log | Not in v1 (`log_ui` goes to `console`) |
| `voice_*`, `chat_record`, `tts_*`, `app_version`, `update_*`, `whats_new*`, `open_in_app`, shortcuts and menu events | Mac features | Not offered (hidden) |

### Relay protocol the TS client speaks (unchanged relay frames)

- **Connect:** `wss://<relay>/api/rooms/<room>/ws`. First frame: `{"type":"auth","token":<access token>,"since":<last_seq>}` within 5 s. Reply: `hello {member, role:"guest", admitted, access, host, seq}`, then backlog replay after `since` (room.ts:30, 546-556).
- **Liveness:** ping every 20 s; the link is dead after 60 s of silence; reconnect with backoff from 1 s to 30 s. Close 4005 means the room was deleted, 4004 means left the org, 4003 or 4001 means removed. 4002 (token expired) and 4013 (Clerk unreachable) retry after a token refresh (guest.rs:1114-1265).
- **Receive** (opened as sender `host`, only from the hello's host id): `event` deltas, `beads` and `agents` full snapshots, `presence {host:"online"}` (host gone after 45 s), `ack {id, ack:{status}}`, `answer` for Owner asks, and `yjs`.
- **Send:** `send` (not as a Viewer, and before Admit at most 20 held), `presence` and `yjs` (room.ts:9, 612-627).
- **Seal:** XChaCha20-Poly1305 with a 32-byte key used directly and a random 24-byte nonce. The body is `<id>.v2.<base64url(nonce‖ct‖tag)>`, with AD `"yoke-room-v2\0{sender}\0{kind}\0{room}\0{id}"` (seal.rs:77-156). **WebCrypto has no (X)ChaCha20**, so the web build bundles `@noble/ciphers` (MIT, audited, no dependencies) and serves it from app.yoke.is. It loads from no CDN. Moving the protocol to AES-GCM would break every Mac and iPhone, so it is out.

### Gap the web app inherits from the Mac guest (not new)

A guest sees the thread only from the moment they join, plus whatever is still in the relay's backlog (24 h, 500 frames). There is no full-thread snapshot (`rooms.rs:288` `shown`). A web guest keeps its events in IndexedDB, so it matches the Mac guest while that storage lasts. A history snapshot frame is a separate feature, filed as a follow-up, not part of this epic.

## 4. Sign-in on app.yoke.is (D3)

Use the **same Clerk OAuth application** the Mac and iPhone use, with authorization code and PKCE (S256), by full-page redirect:

- The redirect chain: app.yoke.is stores `state` and the verifier in `sessionStorage`, then goes to Clerk's `/oauth/authorize?client_id…&redirect_uri=https://app.yoke.is/oauth/callback&code_challenge…&state…`. Clerk sends the person to the relay's `/sign-in?redirect_url=<that authorize URL>`. After sign-in, `resumeUrl()` returns them to the authorize URL, and Clerk redirects to the callback with `code` and the same `state`. The callback checks `state` against `sessionStorage` and exchanges the code. Every hop is a top-level navigation in the same tab, so `sessionStorage` survives.
- That last claim is tested, not assumed: the app sends `Cross-Origin-Opener-Policy: same-origin` and the sign-in page and Clerk may not, and browsers have differed on `sessionStorage` across a browsing-context-group switch. Chunk 3 runs the chain in Chromium, WebKit and Firefox with the production headers. If `state` is lost in any of them, the app drops COOP to `unsafe-none`. COOP only cuts the `window.opener` link to a cross-origin page that opened app.yoke.is, against cross-window leaks. The key's protection rests on the CSP and on no third-party script, so the loss is small, and Chunk 6 asserts whichever header set is chosen. The headless runs use `scripts/clerk-sign-in-e2e.mjs` with Clerk test-mode accounts. If Turnstile blocks headless WebKit or Firefox, those two runs go headed in CI, or are recorded on the bead as a known limit, with Chromium as the gate. Before release, a WebKit (Safari) pass of the chain is still required, by hand if need be, and recorded on the bead. The app sets no `Cross-Origin-Embedder-Policy`, so it isn't cross-origin isolated with or without COOP, and dropping COOP gates no feature. A grep of `src/` and Excalidraw's `dist` on `f0007ef9` finds no `SharedArrayBuffer` either.
- Register `https://app.yoke.is/oauth/callback` (and the staging origin's) as a redirect URI on the "Yoke desktop" OAuth application. This is DROdio's dashboard step (§7). A second application would need the relay to accept a second `CLERK_AUDIENCE` (`relay/src/clerk.ts:53-54`). One application avoids that.
- The relay's hosted page stays the sign-in UI and stays on the relay's origin. Its `resumeUrl()` allowlist (`relay/src/sign-in-client.js:134-137`) gains those `https://app.yoke.is` callbacks. **Clerk JS, Turnstile and Clerk Protect never load on app.yoke.is**: the sign-in page that loads them is on another origin, so the web app's CSP can allow no third-party script (§5).
- The web app does the PKCE itself in about 150 lines on WebCrypto (`crypto.subtle.digest`, `getRandomValues`). It keeps `state` and the verifier in `sessionStorage` across the redirect and sends the scopes the Mac does (`openid profile email offline_access user:org:read`, auth.rs:17).
- **Token exchange: verify first.** The browser calls Clerk's `/oauth/token` cross-origin, and nobody has checked whether Clerk sends CORS headers there for a public client. Chunk 3 starts with that probe. If Clerk refuses, the fallback is `POST /api/oauth/token` on the relay, which forwards the code and verifier to Clerk and stores nothing. That is a new kind of data through an existing hosted piece (AGENTS.md "No telemetry"), so it needs DROdio's yes before it ships.
- **Token storage, per tab:** the access token stays in memory only. The refresh token goes in that tab's `sessionStorage`, so it survives a reload and goes away when the tab closes. It never goes in IndexedDB or `localStorage`, and no tab reads another tab's token. Tabs share no lock and no token store. A new tab signs in through the hosted page, which shows "Continue as <name>" for an existing Clerk session, so that's one click (Chunk 3 checks this in WebKit and Firefox, where cookie rules could hide the session; if it fails, the copy says "sign in", not "one click"). A browser can't hold the person's sign-in past the tab, so a closed tab on a shared computer leaves no credential. One case degrades: "Duplicate tab" copies `sessionStorage`, so two tabs hold one refresh token. If Clerk rotates and revokes on reuse (the Chunk 3 probe records which), the second tab to refresh gets `invalid_grant` and shows the sign-in. If Clerk revokes the whole token family on reuse, the first tab signs in again too. Either way no message is lost, because the outbox is in IndexedDB. Each tab refreshes once per access-token lifetime, which the probe records. The probe also checks that rate against Clerk's documented rate limits. Sign out revokes this tab's refresh token (`/oauth/token/revoke`), then posts `{signed-out, sub}` on a `BroadcastChannel`, which reaches every open tab of the origin. IndexedDB keeps a sign-out epoch per `sub` (one record per person, as rooms are) that only ever increases, and only Sign out increases it. At sign-in a tab reads the current epoch and keeps it in its `sessionStorage` next to the refresh token, with its `sub` (read from its own token's claims). A reload reads both back. A duplicated tab inherits both and is checked like any other tab. A tab with no `sub` writes nothing. A second tab signing in leaves the epoch alone, so the first tab stays valid. Sign out increases the epoch, then deletes the decrypted content of that person's rooms only (rooms are keyed by `sub`, §5), keeping only what rejoining needs (D4). No acknowledgements are awaited. Every room write reads the epoch in the same `readwrite` transaction as the write and aborts on a mismatch, so a write racing the purge either lands before it, and is deleted with it, or aborts. Each tab of that person that hears the broadcast revokes its own token, closes its socket and drops its room view. The broadcast carries `{sub, epoch}`, and only tabs holding an older epoch act on it. A tab that missed it, being frozen or in the back-forward cache, finds the mismatch at its next write or on `pageshow` and `visibilitychange`. It then drops only its own token, socket and view. It doesn't broadcast and doesn't purge: the sign-out that bumped the epoch already purged, and a newer sign-in's content is not its to delete. That holds even if the person has signed in again elsewhere meanwhile.
- **Project-scoped admission already works for strangers:** a room shared since `guest_scope` exists admits any verified Clerk user through a valid link without org membership (`relay/src/room.ts:184,202,358`). Rooms shared before that marker still require org membership. The web app shows the relay's `not_member` message for those, as the Mac does.

## 5. The room key in a web page

The key travels only in the fragment, so it reaches neither the relay nor app.yoke.is's server. In a web page, the threat that matters is script running on the app's origin (XSS or a compromised dependency), because that script can read the key and the tokens. Mitigations, all required:

- **Fragment hygiene:** the join page passes the fragment straight through to app.yoke.is. The app reads it once and strips it with `history.replaceState` before anything else renders. Both pages send `Referrer-Policy: no-referrer`.
- **Storage (D4):** per room, IndexedDB holds `{room, relay, key, member, last_seq, events, beads, agents, outbox}`, the same as `guest.json` on the Mac. The page can then reopen a room without the link. The key is never written to `localStorage`, logs, `console` or error reports.
  - **Each room belongs to one Clerk user.** Records are keyed by the signed-in `sub`. The room list and every read show only that person's rooms, and none when no one is signed in.
  - **Losing the key strands a single-use guest.** A single-use invite is spent once redeemed. Redeeming it again, even as the same person, is `403 invite_used_or_unknown` (`relay/src/room.ts:354,379`), so a guest whose browser loses the room has to ask the host for a new link. Reusable links are unaffected: opening the same link again re-redeems it. So:
    - Before the redeem `POST`, a **pending** record `{sub, room, relay, key, invite secret, name}` is written. A 201 turns it into a joined room (adding `member` from the reply) and deletes the invite secret.
    - On the next load, a pending record is finished in this order. (1) Open the socket. Its `auth` frame carries only the Clerk access token, as today, so no member id is needed, and `hello` returns `member`. A `hello` means the earlier redeem went through, so the room is joined. (2) If the socket closes because the person isn't a member (4003 or 4001), the earlier `POST` never landed, or the host removed the person since: redeem once with the stored secret. A 201 joins as normal. A removed person gets `403 removed` even through a still-valid reusable link (`relay/src/room.ts:373`), so this retry can't re-admit someone the host removed. (3) Only a terminal answer to that redeem (403 used, revoked or removed, 410 expired, `not_member`) deletes the record with its key and secret, and the person sees the relay's message. A network failure keeps the record for the next load. A pending record never shows in the room list.
    - `navigator.storage.persist()` is called once a room is joined.
    - Sign out deletes the decrypted content (events, beads, agents, outbox) of the signing-out person's rooms and keeps only `{sub, room, relay, key, member, name}`. A key alone is useless to the next person on the browser, because the relay hands frames only to that member's own Clerk sign-in. On sign-in again, the room catches up from the relay's backlog. Anything older than the backlog (24 h, 500 frames: `BACKLOG_MS`, `BACKLOG_MAX` in `relay/src/room.ts:31-34`) is gone from this browser for good. If the outbox holds unsent messages, the sign-out confirm names how many will be lost. "Forget this browser's projects" (for a shared computer) signs out and deletes the keys too, and its confirm text says single-use links can't be reopened. Leave deletes one room.
  - Storage can still vanish: the person clears site data, or Safari's 7-day cap on script-written storage for a site not visited in 7 days applies. Then the web app shows "This browser no longer has the key to <project>. Ask the host for a new link." The host's Share dialog already makes a reusable link per role, and Chunk 7 makes docs/project-sharing.md recommend it for web guests.
- **CSP**, served as a header by the hosting Worker:
  `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' <relay https and wss origins for this environment> <clerk issuer>; worker-src 'self' blob:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'`, plus `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and `Cross-Origin-Opener-Policy: same-origin`. The Worker builds `connect-src` from an environment binding: production lists only `yoke.is`, and staging lists `relay-staging.yoke.is` (plus `yoke.is` if staging app must open production links). The web app's trusted-relay list is that same binding, so a link naming another relay is refused before any token is sent. `style-src 'unsafe-inline'` matches the Mac app's CSP (`tauri.conf.json:23`). Chunk 6 must show that Excalidraw runs without `'unsafe-eval'`. If it needs `'wasm-unsafe-eval'`, add that keyword alone, never `'unsafe-eval'`.
- **No third-party scripts:** no analytics, CDN, fonts or Clerk JS. A build check fails if `dist-web` references any origin outside the CSP list. It extends the existing `canvasFonts` esm.sh guard (`vite.config.ts:25-36`).
- **Rendering:** chat, board and agent text are built with DOM nodes and `textContent`. Non-test `src/` has 8 `innerHTML` writes and one `DOMParser` (`components/icons.ts:15`), all on constant SVG markup (agentTypeIcon, kindIcon, icons, agentsPanel ring, whatsNewDemos). It has no `insertAdjacentHTML`, `outerHTML` write, `srcdoc`, `document.write` or `createContextualFragment` (grep on `f0007ef9`). Those constant writes go through one named Trusted Types policy that accepts only the constant icon table. Trusted Types is enforced only by browsers that implement it (Chromium-based ones; check Safari and Firefox at build time), so the guard that holds everywhere is a CI grep. It fails on any of those sinks in `src/` outside the policy file. React's `dangerouslySetInnerHTML` is banned the same way in Yoke's code. Whether Excalidraw itself writes HTML sinks is unknown until it runs under enforcement. Chunk 6 checks that first. If it does, the choice is recorded on the bead, in this order of preference: a default policy that passes only the known Excalidraw call sites, then Trusted Types in report-only mode, then dropping `require-trusted-types-for` and relying on the CI grep.
- **Origins stay separate:** app.yoke.is serves only the web app, which keeps it apart from yoke.is (marketing site and relay sign-in page, which loads Clerk and Turnstile). Preview deploys stay on `workers.dev`.
- **Remote images** are blocked by `img-src`, as they already are in the Mac app (`tauri.conf.json:23`), so this is no difference for a guest. Chat images that travel in the room are `data:` or `blob:`.
- **Relay WebSocket `Origin` allowlist** (defence in depth, Chunk 2): a browser `Origin` is accepted only from app.yoke.is (and staging). A request with no `Origin`, from the native apps, is accepted as today.

Accepted risk: like any end-to-end-encrypted web client, the server that serves the code could serve code that reads the key. app.yoke.is is static files deployed from this public repo's CI, so the served code is the reviewed code.

## 6. Hosting on Cloudflare (D5)

- A new Worker, `yoke-web`, in `web/` of `yoke-is/yoke`, using **Workers static assets** (`[assets] directory = "../dist-web"`, SPA fallback to `index.html`). A small `fetch` handler adds the §5 headers to every response. There is no server logic and no storage.
- `app-staging.yoke.is` is deployed by CI on merge to main (same pattern as `relay-staging.yml`, with its own scoped token). `app.yoke.is` is deployed by hand, as the production relay is (`relay/README.md:28-29`). Both are custom domains on the `yoke.is` zone, next to the relay.
- The relay gains CORS for the web origins only: `Access-Control-Allow-Origin: https://app.yoke.is` (and staging), `Allow-Headers: authorization, content-type`, and an `OPTIONS` preflight. This applies to `/api/health`, `/api/rooms/<room>/redeem`, `/api/account` and, if D3 needs it, `/api/oauth/token`. Every other route sends no CORS header. Production needs the relay's production route list (`wrangler.toml:82-93`) to include any new path.
- Build: `web.html` + `src/web/main.ts`, `vite.web.config.ts` (`outDir: dist-web`, `canvasFonts()`, the D2 aliases), and `npm run build:web`. The Linux `web` CI job builds it and runs its tests.

## 7. What stays Mac-only

Running and steering agents (except an Owner's one-line steer, which the host's Mac carries out), the terminal and live agent view, adding projects or agents, the swarm (`kitchen`, `bd`), Library and Memory on disk, local files and attachments (file pickers, screenshots, PDFs), Deploy and Shipped, 1Password, Knightwatch, worker setup, phone pairing, voice dictation and read-aloud, the updater, Dock badges and notifications, global shortcuts, and hosting a project at all. The web app is a guest only. The download banner says so in one line.

### DROdio's steps (about 10 minutes)

1. Clerk dashboard → the "Yoke desktop" OAuth application → add the redirect URIs `https://app.yoke.is/oauth/callback` and `https://app-staging.yoke.is/oauth/callback`.
2. Cloudflare: a token that can deploy only the `yoke-web-staging` Worker, stored as `CLOUDFLARE_API_TOKEN` in a new `web-staging` GitHub environment. The custom domains are created by the first deploy.
3. If the Chunk 3 probe shows that Clerk's token endpoint has no CORS: approve the relay forwarding the OAuth code exchange (D3).

## Chunks

### Global constraints
- **Operating point:** invitees of a handful of hosts, non-technical, any OS and any modern browser (Chrome, Safari, Firefox, Edge; desktop first, phone usable but not tuned). One operator.
- **Repo:** everything goes in `yoke-is/yoke`: the web build in `src/web/`, hosting in `web/` and relay changes in `relay/`. One branch and one PR per chunk, from `origin/main`, with CI green.
- **The relay stays ciphertext-only.** No frame format, seal or role change. Mac and iPhone clients must not need an update, and no relay deployment may break them.
- **The web app is a guest only.** It never sends a frame a Mac guest couldn't, and the relay and the host enforce that already. The web app adds no new powers.
- The UI modules don't fork. The web build reaches them through D2's alias, and `state.platform === "web"` is checked only in the welcome screen, the download banner and the few replacements in §3.
- No secrets (room keys, invite secrets, tokens, Clerk keys) in logs, commits, evidence or reports. Screenshots are taken with mock data or test-mode accounts.
- No third-party script, font or CDN at runtime (§5). New dependencies: `@noble/ciphers` only.
- Verify UI in headless Chromium (and WebKit for Safari) at 1280×800 and 390×844 via `scripts/check-ui.py`. Never open a Yoke window on DROdio's desktop.
- AGENTS.md's hosted-pieces list gains app.yoke.is (what it serves, what it stores in the browser, and that it sends nothing new to the relay) in the chunk that ships it, as do docs/project-sharing.md, the Features page and the changelog.

### Chunk 1: Seal in TypeScript with shared vectors
Implements: §3 Seal, D1
Interfaces: produces `src/web/seal.ts` (`seal(key, sender, kind, room, id, plaintext)`, `open(...)`, `parseKey`) and `test-fixtures/seal-vectors.json`, consumed by chunks 4–5. Adds a `#[cfg(test)]` fixed-nonce helper in `seal.rs` that generates the vectors and checks them
Done when: a Rust test and a vitest both pass on the same vector file (seal with a fixed nonce matches byte for byte, and opening succeeds); TS refuses a wrong sender, a changed kind, room or id, a v1 body and a malformed body, each with the Rust error's meaning; a Mac-sealed frame captured from `relay/scripts/project-smoke.mjs` style data opens in TS. About 200 net LOC including tests.

### Chunk 2: Relay: CORS, WebSocket origin, sign-in allowlist, join page
Implements: §1 step 2, §4 allowlist, §5 Origin allowlist, §6 CORS
Interfaces: produces CORS and preflight for the four routes and the web origins, a WebSocket `Origin` check, `resumeUrl()` accepting the app.yoke.is callbacks, and the join page's "Open in browser" primary button (with `&r=<relay host>` added to the fragment) plus an "Open in Yoke for Mac" text link. Consumed by chunks 3–5
Done when: vitest shows a preflight from `https://app.yoke.is` answered with exactly the allowed origin, methods and headers; any other origin gets no CORS header; non-listed routes are unchanged; a socket with `Origin: https://evil.example` is refused while one with no `Origin` still connects; the sign-in allowlist accepts the two new callbacks and still refuses lookalikes (`https://app.yoke.is.evil.example`, http, other paths); the join page's CSP stays `connect-src 'none'`, its primary href carries the fragment unchanged plus `r=`, and the download button is gone. About 250 net LOC including tests.

### Chunk 3: Web sign-in (Clerk PKCE by redirect)
Implements: D3
Depends on: §7 step 1 (redirect URIs); §7 step 3 if the probe fails
Interfaces: produces `src/web/auth.ts` answering `auth_*`, `getAccessToken()` with refresh within 5 minutes of expiry, and the `/oauth/callback` route. Consumed by chunk 4
Done when: the probe result (does Clerk's `/oauth/token` answer a browser on app-staging with CORS?) is recorded on the bead, and the fallback is built only if it failed; vitest covers the S256 challenge against the RFC 7636 example, a `state` mismatch rejected, `invalid_grant` on refresh signing out, the access token absent from all storage, the refresh token only in that tab's `sessionStorage` and gone after Sign out; a headless run against staging with a Clerk test-mode account follows the whole chain (authorize, hosted page, resume, callback) with `state` intact in Chromium, WebKit and Firefox with the production headers, and reaches signed-in with `auth_person` showing the name; the probe also records Clerk's refresh-token rotation, and if rotation is on, a duplicated tab whose token was rotated by the other ends on the one-click sign-in with its outbox intact, a two-account test shows tab A (person A) and tab B (person B) unaffected by each other's refresh, signing out in one tab closes the other tab's socket and room view at once, a tab that missed the broadcast writes nothing after the purge and signs out on `visibilitychange` and on a back-forward-cache `pageshow`, including after the person signed in again in another tab (whose session and rooms stay intact), a second tab signing in leaving the first signed in, a reloaded tab keeping its epoch, a write in flight at purge time leaves no decrypted event behind, and a fresh tab after sign-in reaches signed-in through "Continue as" in WebKit and Firefox. The sign-in harness already exists (`scripts/clerk-sign-in-e2e.mjs`). Driving it in WebKit and Firefox, headed in CI if Turnstile needs it, is counted here. About 450 net LOC including tests.

### Chunk 4: Web guest client: join, socket, chat and board
Implements: §3 rows for join, view, chat, board, agents and leave; D4; relay protocol
Interfaces: consumes chunks 1–3 · produces `src/web/guest.ts` (a TS `GuestRoom`: `parseLink` with the same rules as guest.rs:83-144, including the trusted-relay list; redeem; socket loop; `onFrame` for `event`/`beads`/`agents`/`presence`/`ack`; IndexedDB store and outbox) and `src/web/tauri.ts` (the D2 `invoke`/`listen` shim answering every non-canvas, non-Owner row of §3)
Done when: vitest with a fake relay socket shows auth with `since`, backlog replay applied once, ping and dead-link detection, backoff, each close code's outcome (4005 deleted, 4003 removed, 4002 refresh-then-retry), frames from a non-host id ignored, a Viewer's composer refusing to send, a pre-Admit send held then delivered with its `ack`, the outbox surviving a reload, the fragment stripped before first render, a pending room finished by `hello` on the next load without a second redeem (the `POST` landed), a pending room finished by one redeem after a 4003 close (the `POST` never reached the relay), a pending room removed (key and secret gone) only after that redeem answers 403, a network failure keeping it, a pending room whose person was removed after the redeem landed ending, through a reusable link, on `403 removed`, and through a single-use link on `403 invite_used_or_unknown`, with the record deleted in both, user B signing in after user A seeing none of A's rooms, Sign out leaving none of that person's events, beads, agents or outbox in IndexedDB, and a lost room showing the "ask the host for a new link" state; a parse test table shared with guest.rs's cases; Leave removes one room and Forget this browser (which signs out and forgets every person's rooms on the browser) leaves IndexedDB empty, person B's rooms surviving person A's Sign out. The pending-join state machine, per-person scoping, the sign-out purge and `persist()` are counted here. About 1,150 net LOC including tests.

### Chunk 5: Web guest client: Owner asks and live canvas
Implements: §3 rows for `guest_invite/members/link(s)/link_revoke` and `guest_canvas_*`
Interfaces: consumes chunks 1 and 4 · produces Owner asks (fresh reply key, 20 s wait, sealed `answer` opened with the reply key) and canvas parts (`yjs` sealed parts with standard base64 `data`, `presence` cursors), emitting `guest-canvas`
Done when: vitest shows an Owner ask round trip against a fake host that answers sealed with the reply key; a non-Owner gets the UI's refusal without sending; a timeout after 20 s gives the Mac's message; canvas parts from the Mac fixture apply to a Yjs doc and a local edit produces parts the Rust `canvas_room` checks accept (shared fixture); a Viewer sends only `sync1`/`list`. About 500 net LOC including tests.

### Chunk 6: Web shell, build and hosting
Implements: D2 build, §1 steps 4–5 and the returning-visitor list, §5 CSP and Trusted Types, §6 hosting
Depends on: §7 step 2 for the CI deploy (the Worker can be deployed by hand to staging before that)
Interfaces: consumes chunk 4 · produces `web.html`, `src/web/main.ts`, `vite.web.config.ts`, `npm run build:web`, the welcome screen (paste a link, or your rooms), the Mac download banner, the §3 replacements (`window.open`, Blob download, `localStorage` settings), `web/` Worker with headers, `.github/workflows/web-staging.yml`, and the bundle-origin check
Done when: `npm run build:web` passes in the Linux `web` job; the bundle check fails a planted `https://cdn.example` reference; the sink grep fails a planted `insertAdjacentHTML`; the production header's `connect-src` names no staging origin; a headless Chromium run of `dist-web` served with the production headers shows zero CSP violations while opening chat, board and a canvas (mock transport), and zero Trusted Types violations, or the recorded fallback from §5 in effect; `curl -I https://app-staging.yoke.is/` shows the §5 headers; screenshots at 1280×800 and 390×844 of welcome, chat, board and the banner, in `evidence/web/`. About 500 net LOC including tests.

### Chunk 7: End to end on staging, and docs
Implements: §1 end to end; the epic's acceptance (task-08wvd: "a Viewer and a Collaborator can join from the chosen surface with no local setup beyond sign-in")
Interfaces: consumes chunks 2–6 · produces `relay/scripts/web-smoke.mjs` (Playwright: the host side as `project-smoke.mjs` does it, the guest in a browser), AGENTS.md hosted-pieces text, docs/project-sharing.md "Join in the browser", Features and changelog entries
Done when: on staging, with two Clerk test-mode accounts, a fresh browser profile opens a reusable Viewer link from the join page, signs up, lands in the project, sees the board and chat, and can't send; a Collaborator link's message reaches the host's thread with the guest as author and shows "sent"; an Owner link lists members; removing the guest closes their tab's room with the removed message; the run prints no tokens or keys; a recording in `evidence/web/`. About 250 net LOC including tests and docs.

Order: 1, 2 and 3 in parallel (3 starts with its probe); then 4; then 5 and 6 in parallel; then 7.

**Total: about 3,300 net LOC; expect about 4,100 after review.** In agent-days, counting review loops: chunk 1 is 0.5, chunk 2 is 1, chunk 3 is 2.5 (Clerk unknowns, three-browser chain), chunk 4 is 4 (the pending-join and per-person storage rules), chunk 5 is 1.5, chunk 6 is 1.5 and chunk 7 is 1.5. **That's about 12.5 agent-days of work.** The critical path is chunk 3 → 4 → 5 or 6 → 7, which is 9.5 agent-days. So with three agents it's about 10 calendar days. More agents don't shorten that path. DROdio's two dashboard steps (§7) come on top, and so does a third if the Clerk probe fails.

## Open questions (each answered by a chunk, not blocking the plan)

- Does Clerk's `/oauth/token` allow a browser origin? (Chunk 3 probe; fallback in D3.)
- Does Excalidraw 0.18 run under `script-src 'self'` with Trusted Types enforced? (Chunk 6; fallback: Trusted Types report-only on canvas pages only, recorded on the bead.)
- Phone browsers: usable but not tuned in this epic. The iPhone app remains the host's remote, not a guest client.
