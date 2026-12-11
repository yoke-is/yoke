# Yoke room relay

A Cloudflare Worker with one Durable Object per room. It passes sealed frames
between the host's Yoke app and its guests, keeps a short backlog for catch-up,
and serves the invite page at `/join/<room>`. It never sees plaintext and never
talks to kitchen: frame bodies are ciphertext the apps seal with the room key,
which travels only in the invite link's fragment.

```sh
npm ci
npm test               # vitest inside the Workers runtime (Miniflare)
npm run typecheck
npm run deploy:staging # https://relay-staging.yoke.is; never yoke.is itself
npx wrangler deploy --env production   # yoke.is/api/rooms* and yoke.is/join/*
```

## HTTP

All bodies are JSON. `<room>` is 32 hex characters. Host-only routes take
`Authorization: Bearer <hostToken>`; a guest token gets 403, no or a bad token 401.

| Route | Who | Result |
|---|---|---|
| `POST /api/rooms` | anyone (rate-limited per IP) | 201 `{room, hostToken}` |
| `POST /api/rooms/<room>/invites` | host | 201 `{id, secret, expires}`; single use, 7 days |
| `DELETE /api/rooms/<room>/invites/<id>` | host | 204 |
| `POST /api/rooms/<room>/redeem` `{invite, name}` | anyone with the secret | 201 `{member, token, name}`; 403 used or unknown, 410 expired, 400 bad name |
| `GET /api/rooms/<room>/members` | host | `{members: [{id, name, admitted, created, online}]}` |
| `POST /api/rooms/<room>/members/<id>/admit` | host | 204 |
| `DELETE /api/rooms/<room>/members/<id>` | host | 204; that member's sockets close with 4003, and their frames and `member` frame leave the backlog |

A name is 1–40 characters after trimming, with no line breaks, control
characters or brackets (`[]{}<>()`). Tokens and invite secrets are stored as
SHA-256 hashes only.

Invite link: `https://yoke.is/join/<room>#k=<roomKey>&i=<inviteSecret>`. The
page hands it to the app as `yoke://join/<room>#k=…&i=…`.

## WebSocket `GET /api/rooms/<room>/ws`

1. Within 5 s, send `{"type":"auth","token":"…","since":<lastSeq>}`; otherwise
   (or with a bad token) the socket closes with 4001.
2. The relay answers `{"v":1,"type":"hello","member","role","admitted","seq"}`,
   then replays every backlog frame after `since` that this socket may see.
3. Then send frames `{"v":1,"type":…,"body":"<ciphertext>"}` (body ≤ 256 KiB).
   The relay sets `from` to the socket's member id (`"host"` for the host) and
   `seq`, whatever the frame said, and forwards
   `{"v":1,"seq","from","type","body"}`.

| Type | Sent by | Delivered to | Stored |
|---|---|---|---|
| `send` | guest | host only | yes |
| `event`, `beads`, `agents`, `ack` | host only | admitted guests | yes |
| `presence` | anyone admitted | everyone else | no (no `seq`) |
| `yjs` | anyone admitted | everyone else | yes |
| `member` | the relay only (`from: "relay"`) | host only | yes |

The relay writes one frame itself. It sends a `member` frame when someone
redeems an invite, so the host can offer Admit without polling `/members`.
It is stored like any frame, so a host that reconnects within the backlog window
gets it on replay. Invites last longer than the backlog, so after each `hello`
the host reads `GET /members` once for anyone it missed. The relay has no
room key, so this frame is plain, and the details sit beside an empty body:

```json
{"v":1,"seq":7,"from":"relay","type":"member","body":"","member":"m_0123456789abcdef","name":"Ada"}
```

`name` is the name the guest gave when redeeming (checked as above), and
nothing more. A client can't send a `member` frame (`bad_type`), and `"relay"`
is never a member id.

A guest who has redeemed but not been admitted can send `send` frames (the host
holds them) and receives nothing else; on admit it gets a second `hello` with
`admitted: true` and the backlog. A refused frame gets
`{"v":1,"type":"error","error":"bad_type"|"bad_body"|"host_only"|"not_admitted"|"held_full"}`;
a held member may have at most 20 `send` frames waiting.

The backlog keeps the last 500 frames or 24 hours, whichever is smaller.
Revoking a member removes all their frames, including `yjs` updates. Replay can
therefore miss updates, whether they expired or were removed by a revoke, so a
future `yjs` client must exchange full state after every `hello`.
