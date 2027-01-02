# Yoke room relay

A Cloudflare Worker with one Durable Object per room. It passes sealed frames
between the host's Yoke app and the people it invited, keeps a short backlog for catch-up,
and serves the invite page at `/join/<project>/<role>/<room>` and the older `/join/<room>`. It also keeps a
project's own log, in plain text, once the host moves the project here ([Project server](#project-server)).
It never sees a room frame's plaintext and never talks to kitchen: frame bodies are ciphertext the apps seal with the room key,
which travels only in a reusable link's fragment, or wrapped so that only the invited person
the host admitted can open it. The two frames that hand it over, an invited person's ask and
the host's answer, are the only bodies not sealed with it.

Bodies carry an explicit `<message id>.v2.<base64url ciphertext>` version marker.
The apps authenticate the sender role (`host`, `guest`, or phone `remote`) along
with the frame type, room id and message id in the `yoke-room-v2` seal's associated
data. Receivers choose the expected role locally; the relay's `from`/`device`
stamps cannot make reflected ciphertext open in the opposite direction. This
protects against the relay, not a room member who already knows the shared key.

There is no fallback to the old roleless seal. Upgrade every room participant
and both devices of a phone pairing together: older clients and pre-upgrade
backlog frames cannot be opened by the new seal. A client that sees an older
version asks the person to update; it does not apply the frame or acknowledge
its sequence. A fresh authenticated host heartbeat restores the phone connection. The room keys and relay frame
format stay the same, so no relay deployment or re-pairing is needed once both
ends are upgraded.

The live-stream redactor is the Mac's own `src-tauri/src/redact.rs`, built to WebAssembly from
`redact-wasm/` into `src/redact.wasm` (`npm run build:redact`, which `npm test`, `test:workerd`, `check:bundle`
and the deploys run first). That needs Rust stable with its WebAssembly target:
`rustup target add wasm32-unknown-unknown`. When the file is already built from the same source, it
says so and stops, without waiting for a Rust build slot. A direct `vitest run` builds nothing: with a file
from other source it stops before any test and names that command.

Deploying by hand, build it before you read the deploy token: Cargo runs its crates' build scripts, and
can wait many minutes for a slot. Run `npm run build:redact` without the token, then the deploy with it and
with `--ignore-scripts`, which skips that same build (`npm run deploy:staging --ignore-scripts`), as CI does.

```sh
npm ci
npm test               # vitest inside the Workers runtime (Miniflare)
npm run typecheck
npm run build:redact   # run it yourself before `wrangler dev`, which `../dev/webProject.check.mjs` starts too
npm run test:workerd   # the project server on plain workerd, with its data in a folder
npm run package:selfhost  # dist-selfhost/yoke-server-<version>.tar.gz: the server to run yourself (selfhost/)
npm run test:selfhost  # that download unpacked and run: its safe defaults, and two people across a restart
npm run test:node      # the Mac's real node against that server, an agent's output included (a Mac with Rust; not run in CI)
npm run deploy:staging # https://relay-staging.yoke.is; never yoke.is itself
npm run deploy:production              # yoke.is/api/rooms*, /api/projects*, /api/nodes*, /api/orgs/*, /api/memory/*, /api/speech/*, /api/account,
                                       # /api/account/photo, /api/account/projects, /api/credits*, /api/health, /s/*, /m/*, /sign-in*, /sign-up*,
                                       # /signed-in*, /auth-logo.svg, /.well-known/apple-app-site-association, /preview/*, /preview-open/*, /api/preview-*, /api/deploys and /api/deploys/* (see wrangler.toml)
```

In a test, fake only the clock it needs (`vi.useFakeTimers({ toFake: ["Date"], now })`), and set a date still to come:
workerd runs a Durable Object's alarm at once when its time is already past, and a faked `setTimeout` also shortens the
test runtime's own waits.

Both relay Workers, `yoke-relay` and `yoke-relay-staging`, are in one Cloudflare account. It isn't the
user-content account the hosting plane uses ([hosting/README.md](../hosting/README.md)). When your
`wrangler login` can see more than one account, every wrangler command run without a prompt fails with
"More than one account available but unable to select one in non-interactive mode". Set
`CLOUDFLARE_ACCOUNT_ID` to the relay account's id for those commands, for example
`CLOUDFLARE_ACCOUNT_ID=<relay account id> npm run deploy:production`. `npx wrangler whoami`
lists the accounts your login sees with their ids. The id isn't kept in this repo.

A merge to main that changes `relay/` deploys staging by itself (`.github/workflows/relay-staging.yml`),
once the `relay-staging` environment holds a `CLOUDFLARE_API_TOKEN` that can deploy only the
staging Worker. Until then that run skips with a notice and staging is deployed by hand as above.
Production is never deployed from CI.
A route added to or removed from `wrangler.toml` reaches yoke.is only with the next production deploy. `.github/workflows/relay-routes-health.yml` compares the routes listed at the commit `/api/health` names with main's, when a merge changes the file and daily, and opens an issue while they differ (`node scripts/ci/relay-routes-live.mjs` runs the same check here).

Both deploy scripts first compare the names of the Worker secrets set on that relay (`wrangler secret list`,
which never returns a value) with [secrets.json](secrets.json), and stop before deploying when one the
relay requires there is missing or the names can't be read. **A PR that needs a new Worker secret adds it to
`secrets.json`**: `required` names the relays that must have it before that code goes live (`staging`,
`production`, or `[]` for an optional one), and `without` says what is lost otherwise. Staging
deploys itself on merge, so set the secret there before merging. A secret moved to a plain variable leaves
`required`, since the check sees only secrets.

Before asking anyone to approve a production deploy, run `npm run check:production-access` on the Mac
and in the folder the deploy will run from. It reads production's deployment list and fails when a
deploy from there couldn't reach the production Worker: not signed in to Cloudflare, no
`CLOUDFLARE_API_TOKEN`, or a login that sees more than one account with no `CLOUDFLARE_ACCOUNT_ID`.
It proves read access only: a token scoped to read Workers passes, so a deploy token still needs edit rights.
Wrangler remembers an account picked earlier in that folder's `node_modules/.cache`, so another checkout
can differ. `wrangler whoami` is not enough: it exits 0 when signed out.
If the check fails, put the sign-in step in the same approval request, so the approval isn't spent on a
deploy that can't start.

Also before asking, check that the newest released app still works with what the deploy ships. Read
the commit production runs (`curl -s https://yoke.is/api/health`, its `commit`), then, with tags
fetched (`git fetch origin --tags`), run `npm run check:release-compat -- <that commit>`. It reads git
only and lists every commit since then that changed `relay/src/`, against the newest `v*` tag
(`--release TAG` picks another). **HOLD** marks a commit whose PR changed the app too, in a part the
release doesn't have, and whose relay side adds a 4xx answer: the relay may now refuse what the
released app still sends, as a relay that wanted a field only the next release sent once refused
every anyone-link the released app made. **CHECK** marks one with only one of those two. The
script exits 1 on a HOLD. The marks only sort the list: a refusal written without a 4xx status code,
or a relay and app change split across PRs, isn't marked HOLD, so read every commit listed. A change that refuses or alters a request the release still sends waits
for a release that sends the new form, or the relay accepts both forms first. Name what you held or
read in the approval request.

After a staging deploy, check the sign-in page the way the app reaches it, through Clerk's authorize
URL, not the bare `/sign-in` (it can render while the real flow lands elsewhere). From the repo root:
`YOKE_CLERK_ISSUER=… YOKE_CLERK_CLIENT_ID=… node scripts/clerk-sign-in-e2e.mjs probe <profileDir> <shotPrefix>`.

Before asking for a redirect URI to be registered on a Clerk OAuth client (a dashboard step only
the Clerk account's owner can take), check whether it already is. Without signing in, follow Clerk's authorize URL
for that client and redirect; the first hop is a 302 either way, so follow the redirects:

```sh
issuer=https://clerk.yoke.is   # or the development instance's issuer
client=…                       # the client id, as the relay's /sign-in page shows it
redirect=https://app.yoke.is/oauth/callback
curl -s -o /dev/null -L --max-redirs 4 -w '%{http_code} %{url_effective}\n' -G "$issuer/oauth/authorize" \
  --data-urlencode response_type=code --data-urlencode "client_id=$client" --data-urlencode "redirect_uri=$redirect" \
  --data-urlencode code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM \
  --data-urlencode code_challenge_method=S256 --data-urlencode state=x
```

Read the last URL, not the status: a registered redirect goes on to the sign-in page
(`403 https://accounts.yoke.is/sign-in` as of December 2026), and an unregistered one ends at
Clerk's `400 https://clerk.yoke.is/oauth/authorize/continue` (`redirect_uri does not match`). Ask only for what the probe can't confirm.

Then re-check multiplayer with two Clerk test-mode accounts on different teams. Sign each in with
`YOKE_TOKEN_OUT=<new file> node scripts/clerk-sign-in-e2e.mjs app <name+clerk_test@…> <profileDir> <shotPrefix>`.
Then, before the tokens expire, run `node relay/scripts/project-smoke.mjs <host file> <guest file>`
and delete both files. It shares a project room, joins it as a Viewer whose sends are refused,
moves the guest up to Collaborator on its open socket, and passes frames both ways. Then, in a
fresh room, a reusable Collaborator link lets the guest in without Admit. It targets staging only
and prints no tokens. `relay/scripts/smoke.mjs` covers the older same-team flow.

To check a waiting browser member's Leave, sign in three test-mode accounts (host, Viewer,
Collaborator) the same way, reading the Clerk key once for all three: one `op run` (or `yoke-op
run`) around the three sign-ins, with `CLERK_SECRET_KEY` given as an `op://` reference by item id.
Then run `node relay/scripts/leave-smoke.mjs <host file> <viewer file> <collaborator file> [screenshot]`
and delete the files and browser profiles. It shares a disposable room, admits the Viewer and leaves the
Collaborator waiting. Then, in headless Chromium on `https://app-staging.yoke.is`, the Collaborator's
socket opens and the page sends the web client's own Leave request. The script checks the CORS
preflight and the POST's allowed origin, the host's `member` frame with `left: true`, and a
member list holding only the admitted, online Viewer. It deletes the room even when a check fails.
The script's header has the full commands.

The Clerk and APNs settings live in the Cloudflare dashboard. `keep_vars = true` in `wrangler.toml` keeps
them through a deploy; without it a deploy would replace them with the file's (none) and switch room
sign-in off.

To read which Clerk instances a relay is configured with, without the dashboard or a secret, ask
its sign-in page, on the real hosts: production is `https://yoke.is` (there is no `relay.yoke.is`)
and staging `https://relay-staging.yoke.is`. A bare `/sign-in` shows only the first instance
(`CLERK_ISSUER`); the page serves the second (`CLERK_ALT_*`) only when `?redirect_url=` (or
`?resume=`) points at that instance's issuer, so ask once for each:

```sh
for relay in https://yoke.is https://relay-staging.yoke.is; do
  for to in "" "?redirect_url=https://clerk.yoke.is/x" "?redirect_url=https://accepted-rattler-8017.clerk.accounts.dev/x"; do
    echo "$relay/sign-in$to: $(curl -s "$relay/sign-in$to" | grep -o '{"issuer"[^}]*}' | head -1)"
  done
done
```

Each answer names the issuer, its OAuth `client`, and `mac` when that instance has the Mac's own
client set (`CLERK_MAC_AUDIENCE` for the first instance, `CLERK_ALT_MAC_AUDIENCE` for the second), and `web` when it has the web app's own client set (`CLERK_WEB_AUDIENCE`, `CLERK_ALT_WEB_AUDIENCE`);
an empty one means the page couldn't serve sign-in. The two issuers above are the instances in use
as of December 2026. A `redirect_url` that isn't a configured second instance, or a second instance
missing any of its `CLERK_ALT_ISSUER`, `CLERK_ALT_AUDIENCE` and `CLERK_ALT_PUBLISHABLE_KEY`, gets
the first instance, so two identical answers mean "no such second instance", not a second instance
equal to the first.

## Storage reads

Durable Object SQL storage is billed by rows read, and a hibernating object runs its
constructor again on every wake. So a constructor's schema setup and any lookup each message
repeats count as much as the handler's own query. A full room once read about 820 rows per
wake, from a `count(*)` over its messages, `pragma_table_info` and whole `sqlite_master`
scans, while each append had been measured at a few. To ask whether a table or column exists,
select it with `LIMIT 0` (`has()` in `src/room.ts`), which reads no row. Bound new storage work
with a test that sums `cursor.rowsRead` over a fresh object built on a full store, as
`relay/test/relay.test.ts` does in "wakes a room with a full backlog reading only a few rows",
as well as over the handler's own path.

### Staging and production share one Cloudflare account

`yoke-relay-staging` and `yoke-relay` run in one account, so whatever Cloudflare counts per
account, staging can use up for production. On 2026-12-16 a staging bug read 5.4 million rows in a
day, past the Free plan's 5 million a day, and Cloudflare refused both relays' storage until
midnight UTC. Three rules keep that from happening again:

- **Keep the account on Workers Paid.** It has no daily cap: it includes 25 billion rows read and
  50 million written a month, then bills for more
  ([pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)). An account that
  falls back to Free, after a failed payment say, gets the daily caps back.
- **Never turn on a spending limit there** (Billing, Spend Management). It covers Workers or Durable
  Objects across the whole account and can't be set for one Worker, so staging reaching it would
  stop production too
  ([spending limits](https://developers.cloudflare.com/billing/manage/spend-management/)). Use a
  [budget alert](https://developers.cloudflare.com/billing/manage/budget-alerts/), which emails and
  stops nothing.
- **Keep staging cheap in its own code and settings.** The row-read tests above keep each tested
  operation small, and `SPEECH_MONTHLY_CHARS` in `wrangler.toml` caps speech for a month. Nothing
  caps staging's total reads. A budget alert shows a runaway loop only once it costs money, and a
  repeat of that bug would stay inside what the plan includes, so after a change to storage compare
  the rows read by each of `yoke-relay-staging`'s Durable Object namespaces, in Cloudflare's metrics,
  with the days before.

Workers Paid has no daily cap for staging to use up, so staging doesn't have an account of its own.
Think again if production needs a spending limit, or if staging's use starts to cost real money.

## Hourly totals

With `POSTHOG_HOURLY_TOKEN` set as a secret, the relay adds up each hour's requests and sends PostHog the totals once
the hour is over (`src/hourCounts.ts`, one Durable Object). Without it, nothing is counted, kept or sent; the
self-hosted server doesn't take the setting at all. The hosting dispatcher does the same with its own copy and secret.

| Event | What it holds |
|---|---|
| `relay_hour`, one for each group used | `route` (a word from the fixed list `ROUTES`), `requests`, `errors_4xx`, `errors_5xx`. `previews` includes the hosting dispatcher's access check for each hosted page and file someone opens; a signed-out visitor to a members-only page is a 4xx there, not a fault |
| `rooms_hour` | `rooms`: projects' rooms where, that hour, a person sent or changed something, connected or left (an agent's own work doesn't count). `people_at_busiest`: the most people connected to those rooms at once, someone in two rooms counting twice |
| `hosting_hour` | from the relay `deploys` and `takedowns` (the owner's own, not a block or an unpaid page); from the dispatcher `pages`, `refusals` and `errors` |

Each also says `source` (`relay` or `hosted`), the hour it covers, and `whole_hour`: false for the hour counting began in.
A count of zero is left out of `hosting_hour`, and an event with nothing to say isn't sent. No id, address, path, name,
message or error text is in them. To count a room once, the object keeps a hash of its id mixed with the hour, and
deletes it when the hour ends; the hash is never sent.

The totals are close, not exact: a Worker gathers for 10 seconds before it passes counts on, so one that is stopped
first loses them, and counts gathered as an hour ends fall in the next. Totals PostHog doesn't take are tried again every
10 minutes, and as each hour ends, for a day, under the same event ids.

Set it with `npx wrangler secret put POSTHOG_HOURLY_TOKEN`, adding `--env production` for production; sending starts at
once. If a website sends to the same PostHog project, its token is public and anyone can post made-up totals with it, so
don't act on these numbers alone.

## Identity (Clerk)

Room routes use a Clerk OAuth access token, except for the public pages and shared-item reads described below. OAuth calls send it as
`Authorization: Bearer <token>` or in the socket's `auth` frame. The relay checks
its signature against `CLERK_JWT_KEY` (or the issuer's JWKS), `exp` and `nbf`,
`iss` = `CLERK_ISSUER`, the app named in `client_id` or `azp` = `CLERK_AUDIENCE`
or, when set, `CLERK_MAC_AUDIENCE` or `CLERK_WEB_AUDIENCE` (the Mac app's and the web app's own
OAuth clients, which skip Clerk's consent screen; the iPhone keeps the shared one). At least one
must be present, each one present must name the same app, and `aud`, if the
token has one, must include it or the issuer, which Clerk may fill in when the
app names no resource. The header must be `typ: at+jwt`. The relay uses only
`sub` (a `user_…` id), and its hosted sign-in page resumes a
`CLERK_MAC_AUDIENCE` authorization only back to the Mac's loopback listener, and a
`CLERK_WEB_AUDIENCE` one only back to the web app's callbacks. For both it asks a person in several
teams which one to use, since Clerk's consent screen, where that question is otherwise asked, is
off; with consent off, Clerk sends a signed-out person back to the page from
`/oauth/authorize/continue`, which the page resumes too. The relay then asks Clerk's Backend API whether
that user is a member of the room's org and, for the room's creator and members, caches the
answer (role, name, email, photo address) for 5 minutes, for that Clerk instance only. Opening an invite link, or
asking to join from a shared item, always asks Clerk again. For anyone
else on the team it uses an answer held in memory for as long at most (it is gone when the room goes idle, and isn't
held for someone with no name, so Clerk is asked again), and stores nothing. A room
belongs to one org. Its **host** is the person who created it, and no one else:
an org admin who didn't create the room is an ordinary member of it.

If Clerk can't be reached, new joins get 503 or socket close 4013, and sockets
that are already authenticated stay open.

### The Identity entrypoint

yoke.is's site Worker (yoke-is/yoke-website), deployed apart in the same
Cloudflare account, has no Clerk settings of its own. It asks this one through a
service binding to the `Identity` entrypoint
(`{ binding = "IDENTITY", service = "yoke-relay", entrypoint = "Identity" }`),
whose one RPC method, `whoami(token, { origin?, profile? })`, runs the checks
above on an app's access token, or `verifyPreviewSession` on a browser session
token whose `azp` is `origin`. It answers `{ ok: true, signed: { issuer, user } }`,
or `{ ok: false, error: "signed_out" | "unavailable" }`. With `profile` it also
reads the account from Clerk's Backend API and adds the addresses that count for
an invite (`emails`, see [Your projects, and invites to an address](#your-projects-and-invites-to-an-address)),
the primary one when it is among them (`email`), the name and, for someone who
linked GitHub, GitHub's numeric id for them (`github`, a string); a banned,
locked or deleted account is then signed out. `github` is there only when Clerk
calls the link verified, it was made by signing in at GitHub, exactly one is
linked, and the sign-in's issuer is in `CLERK_DOMAIN_ISSUERS`. It says who the
person is on GitHub and nothing of what they may do there. To link one, send
them to `/sign-in/connect-github` (`?from=admin` adds a button back to `/admin`
on the same host). RPC has no URL, so this adds
nothing reachable from the internet (`src/identity.ts`).

## HTTP

All bodies are JSON. `<room>` is 32 hex characters. A missing or invalid token
gets 401, a non-member of the room's org 403 `not_member`, a member who isn't the
host 403 `host_only` on host routes, and Clerk being unreachable 503. A room
whose Durable Object fails while answering, the websocket upgrade included, gets
503 `room_unavailable`, also in an `x-yoke-error` header for a websocket client that
reads no body; the error itself goes only to the Worker's log.

| Route | Who | Result |
|---|---|---|
| `GET /api/health` | anyone, no token | 200 `{service: "yoke-relay", protocol: 2, commit}`; the app shows room controls only for a protocol it speaks. `commit` is the git commit the deploy scripts stamp with `--var BUILD_COMMIT`, so `curl …/api/health` says whether a PR's merge is live (null for a deploy run without the scripts; it ends in `-dirty` when the tree had uncommitted changes). 2 is this Clerk contract; 1 was the earlier host-token one, which Yoke 0.1.7 and older speak |
| `GET /api/orgs/<org>` | any member of `org` (rate-limited per person) | 200 `{org, name}` from Clerk's membership answer (`name` null if the org has none). Clerk's token names an org only when two or more were granted, so the app asks here for the sign-in chip |
| `POST /api/rooms` `{org, kind?, guest_scope?}` | any member of `org` (rate-limited per IP, an IPv6 one by its /64) | 201 `{room, org, kind}`; the caller is the host. `kind` is `project` (the default) or `control`; anything else is 400 `bad_kind`. With `guest_scope: "project"`, which the answer repeats, whoever the host invites can join; without it only members of `org` can ([older rooms](#older-team-rooms)). One account may own 50 project rooms across all its orgs (control rooms don't count); past that it is 403 `{error: "room_quota", message}`, where `message` is the copy the app shows |
| `GET /api/rooms` | signed in (rate-limited per person) | 200 `{rooms: [{room, org, kind, created}], quota: 50}`: the rooms the caller created and hasn't deleted, oldest first. A project room whose project is kept on the server also has `on_server: true` and its `name` (or `null`): its delete needs `?erase=project`. Rooms created before the quota existed aren't listed or counted |
| `DELETE /api/rooms/<room>` | host | 204: the room is deleted for good (members, invites, devices, backlog), every socket closes with 4005, and its quota slot is free. The room's links stop working (404), and a websocket that connects later closes with 4005 at once. A room that holds a moved project is its only live copy, so it is 409 `tasks_on_server` unless the request says it means to erase it, with `?erase=project` |
| `POST /api/rooms/<room>/invites` `{role?, reusable?, lasts?, until?}` | host | 201 `{id, secret, expires, role, reusable, created, email}`. `email` says whether this relay is set up to email the invite: it is single use and the Worker has a `RESEND_API_KEY` (a send can still be refused or fail). The app hands over an address only after a `true`. `role` is `owner`, `lead` (Team lead: here it writes as a Collaborator does), `collaborator` (the default) or `viewer`; anything else is 400 `bad_role`. Without `reusable` (or `false`) the invite is single use, for 7 days, and the member it lets in waits for Admit. With `reusable: true` it is a secret link that works for anyone who opens it, and adds each of them at once, admitted, with its role; anything but a boolean is 400 `bad_reusable`. `lasts` is how long the link works, in milliseconds from now: one of 60000 (a minute), 3600000 (an hour), 86400000 (a day), 604800000 (a week), 2592000000 (30 days) or 31536000000 (365 days); absent or `null` keeps it until the host revokes it (`expires` is `null`). Anything else, or any `lasts` on a single-use invite, is 400 `bad_lasts`. `until`, in place of `lasts`, is the exact time a secret link stops, in milliseconds since 1970, for one made again in place of another: the `expires` this relay gave that one. It is 409 `ended` once that time has passed, and 400 `bad_until` when it is more than 365 days off, comes with a valid `lasts` or on a single-use invite, or isn't a time. Once it runs out, opening it is 410 `invite_expired` |
| `GET /api/rooms/<room>/invites` | host | `{invites: [{id, role, created, reusable, expires, used, joined}]}`: every invite not yet cleaned up, oldest first. `expires` is when it stops working (in the past for one that ran out), `null` for a secret link kept until revoked. `joined` counts current members whose latest redeem was this invite; `created` is `null` for invites made before it was recorded |
| `PATCH /api/rooms/<room>/invites/<id>` `{lasts}` | host | 200 `{id, expires}`: the secret link now works for `lasts` from now, as above (`null` until revoked, `expires` `null`), whether it was still working or had run out. 400 `bad_lasts`; 404 `no_invite`; 409 `not_reusable` for a single-use invite. Reusable links are never cleaned up, so one that ran out can be renewed |
| `DELETE /api/rooms/<room>/invites/<id>` | host | 204; a revoked link lets no one else in, and the members it let in stay until the host removes them |
| `POST /api/rooms/<room>/invite-email` `{to, link, project?}` | host | 200 `{sent: true}` once Resend accepted one plain-text email to `to` from `INVITE_FROM` (default `Yoke <invites@yoke.is>`), reply-to the host's email, naming the host, `project` and the invite's role. `link` must be a join link to this room on yoke.is, relay-staging.yoke.is or this relay whose fragment is a single-use invite's exactly as the app writes it (`i=`, `relay=` for a room on a different server, `w=`, `b=`, and `c=` after a `b=`, in that order; older links can end with `r=` and `n=`; `test-fixtures/emailed-links.json`); anything else is 400 `bad_link`, above all the room key (`k=`), which neither the relay nor Resend may hold. Its `i=` must be a live single-use invite of the room; else 403 `invite_used_or_unknown`. 400 `bad_email`; 409 `control_room`; 429 `rate_limited` past 10 an hour or 30 a day for the room, or 50 a day for the host. 503 `email_unavailable` while the Worker has no `RESEND_API_KEY`, 502 `email_failed` when Resend refuses or is unreachable: the app then withdraws the invite and offers the host a new link to send. The relay stores neither the address nor the link, only each send's time; Resend keeps the emails it sends for 30 days |
| `POST /api/rooms/<room>/redeem` `{invite}` | an org member with the secret | 201 `{member, name, email, role, admitted}`; 403 used, revoked or unknown, 410 expired, 409 for the host. Any `name` or `role` sent is ignored: the member takes the invite's role, also when they were already a member. A member the host removed stays removed until the host admits them again: a reusable link refuses them (403 `removed`), and a single-use invite adds them waiting for Admit, never admitted, marked `returning`. With `asks_name: true`, 409 `name_needed` for someone new with no name ([below](#joining-without-a-name)) |
| `GET /api/rooms/<room>/members` | host | `{members: [{id, name, email, photo, admitted, created, online, role, returning}]}`; `photo` is `null` for someone without one; `returning` is true for someone the host removed who redeemed an invite since and waits for Admit. Someone with no name also has [`joined`](#joining-without-a-name) |
| `POST /api/rooms/<room>/members/<user>/admit` | host | 204. The only way a removal ends |
| `DELETE /api/rooms/<room>/members/<user>` | host | 204; that member's sockets close with 4003, and their frames and `member` frame leave the backlog |
| `POST /api/rooms/<room>/leave` `{membership?}` | the signed-in invited person | 204, or 409 `joined_again` when `membership` names [an older join](#leaving-the-join-you-meant). A member still waiting for Admit stops being one: their sockets close with 4001, their frames and `member` frame leave the backlog, and the host gets a `member` frame with `"left":true`. An admitted member of a project on the server is taken out too, as by [its own `/leave`](#project-server), and the host gets the same frame. An admitted member of a project still on its host's Mac, or anyone else, changes nothing. Clerk isn't asked |
| `POST /api/rooms/<room>/profile-changed` | a member, signed in | 204 once Clerk has been asked for the caller's name and photo again, whatever the cache holds; the host gets a `member` frame if either changed, before anything the caller sends after this answers. 401 without a sign-in, 403 `not_member` for someone not in the room, 503 `identity_unavailable` when Clerk can't answer. Rate-limited per address |
| `POST /api/rooms/<room>/devices` `{token, name, env}` | host, control room only | 201 `{id}`. `token` is the APNs device token (hex), `env` is `sandbox` or `production`; re-registering a token keeps its id and updates `name` and `env`. The phone registers at every launch, and the relay keeps the 10 most recently registered |
| `GET /api/rooms/<room>/devices` | host, control room only | `{devices: [{id, name, env, created}]}`; push tokens are never returned |
| `DELETE /api/rooms/<room>/devices/<id>` | host, control room only | 204 |

### Leaving the join you meant

A leave can reach the relay late, after the same person has joined again in another browser, on a Mac
or by an emailed invite. So each join gets an id, `membership`: `/redeem` and a project's `/join` answer
with it, also for someone already in. A project's `GET /members` and the caller's project listing
tell them their own id, so a waiting project can keep it after a reload without access to `/members`. A leave
may name the one it is for, `{"membership":"<id>"}`. When they have joined again since, it changes nothing
and answers 409 `joined_again`, with the caller's current `membership` (text, or `null` for a join
from an older relay). An explicit empty string names only that older, id-less join. A leave that
omits the field ends whichever join there is. 400 `bad_membership` for one that isn't text.
The id lets no one in, and nobody else is told it. Older saved app records whose id was never
captured omit the selector and keep the previous leave behavior; they cannot guard that older join
until they have learned an id. An explicit empty string is reserved for a join the relay said has none.

Apps save the join's id and capture it before waiting for sign-in to send a leave. A server project
reads its own id from `/members`, rather than trusting a browser's saved copy. On `joined_again`
they keep the project, explain why, and remember the returned id so another press can leave it.
A browser still gives up waiting for an unavailable sign-in token after two seconds and forgets its
local copy. Once the request is sent, it waits for the answer (up to a 15-second network timeout),
so a slow refusal can keep the project. An offline network failure keeps the previous local-forget behavior.
The refusal carries the id because someone still waiting for admission cannot read `/members`.
Deploy this relay response before releasing the clients that use it; the original membership-aware
relay can refresh an admitted person's id through `/members`, but cannot refresh a waiting person's.
After a rollback to a relay from before these ids, a join made there has none, and a leave that names an
earlier one still gets the 409. One case that relay leaves no trace of: someone already in who joins again
through the project's domain keeps the id they had.

### Message links

`GET /m/<project id>/<message id>` names one message by its two ids (Yoke's 26-character ULIDs) and
nothing else: no room key, invite secret or token. The page reads nothing about either id and stores
nothing, so it is the same whether or not the project or message exists and whoever opens it. On an
iPhone whose Yoke claims these links (`applinks`, under Push) the app opens instead of the page. On a
phone that loads the page it says to open the link in Yoke; elsewhere its button opens
`yoke://message?project=<id>&id=<id>`, and Yoke opens the message when that Mac holds the project
(`src/messageLinkPage.ts`). An id of any other shape gets a bare 404.

### Shared items

A shared item opens at `/s/<room>/<id>#k=<key>`. The host makes the link with a
fresh random 16-byte id in lowercase hex and a separate random 256-bit AES-GCM key
in base64url. The key stays in the fragment. The reader decrypts on the device and
renders the snapshot's title and text as text. The shape is `{kind, id?, title, text}`,
where `kind` is `message`, `task`, or `epic`. The optional canonical item id enables
opening the item in an existing project. Open in app, at the top of the page beside the title,
hands `yoke://shared-item?room&kind&id` to Yoke for Mac for any reader who can see the item: the
app is signed in with its own account and opens it only in a project it has, whoever is signed
in on the page. Open in browser, when `WEB_JOIN_RELAY`
gives a browser app, is offered to signed-in members, and to a reader who isn't signed in as a
sign-in first. The handoff carries only the room, kind and item id.
The snapshot sent to the relay is `sealed`: unpadded base64url of
a fresh 12-byte nonce followed by ciphertext and its AES-GCM tag.

All methods below use `/api/rooms/<room>/shares/<id>` on a project room.

| Method | Who | Result |
|---|---|---|
| POST `{visibility, sealed, level}`, or with `preview` (below) | Host | Creates an item with visibility `anyone` or `members`. A used id cannot be reused. Refused with 404 once the host's account was deleted, and with 409 `needs_redaction` for `anyone` at level `none` or with no level. |
| PUT `{sealed, level}` | Host | Replaces the snapshot without changing who can read it. 404 when the item isn't live; 409 `needs_redaction` when it is `anyone` and the level is `none` or missing, so an older Mac can't put unredacted text back and the link keeps its last good snapshot. |
| PATCH `{visibility}` | Host | Changes who can read the current snapshot. 404 when the item isn't live; 409 `needs_redaction` when widening to `anyone` while the stored level is `none`: the Mac seals the redacted snapshot with PUT first. |
| GET | Anyone for `anyone`, or the host and currently admitted members for `members` | Returns `{sealed}`, with `member: true` when the bearer belongs to the host or a currently admitted member. A member read can use a same-origin Clerk browser session. Room changes still require desktop OAuth. No stored content is returned when the item is revoked or access is refused. |
| DELETE | Host | Removes the snapshot and its card preview. Subsequent reads and refreshes of that link are refused. |

`level` is the level the host's Mac redacted the snapshot at before sealing it: `none` (members
only), `floor` (keys, invite links and the like hidden) or `full` (Hide sensitive data: also emails,
phone numbers, addresses, links and people's names). The relay can't read the snapshot, so it keeps
the Mac's word with the link and refuses what would let unredacted text reach anyone with the link;
any other value is 400 `bad_share`. The sealed snapshot carries the same level, and the item's page
draws placeholders as blurs only when it says `floor` or `full`.

The item's page opens no socket, and it holds no Clerk sign-in of its own. Sign in opens a
separate tab on this relay (`sharedItemSignIn` in `relay/src/sharedItemPage.ts`), which loads Clerk and
hands the item's tab a Clerk session token over a `BroadcastChannel` named
`yoke-item-share:<random id>`, with the account's name. A token lasts about a minute, so while
that tab stays open it answers each `ask` with a fresh one, and the page asks before posting a reply
with a token that has under 30 s left, keeping the fresh one only for the same account
(`freshSession` in `relay/src/shared-link-session.js`). Once that tab closes and the
token runs out, the reader signs in again. The page sends the token as a bearer only on this
section's routes that take a browser session (the member read (GET), Request to join and the reply post) and,
for a reader with no name who types one, on `PATCH /api/account` ([Name and photo](#name-and-photo)).
Every other route in this section still needs the desktop app's OAuth token. The link's key never
reaches the relay: the host's Mac keeps each link's key in `item-shares.json`, and the page reads
it from the fragment.

A message's link is created with a card preview: POST `{visibility, sealed, preview: {name, text}}`.
Unlike the snapshot it is plain text, so the item page's `og:title` ("<name>: <text>", since iMessage
draws no description) shows it to any chat app that unfurls the link. The host's Mac redacts and cuts it
before sending: `name` 1 to 80 characters, `text` 1 to 140, trimmed, with no control, format or
private-use character, and nothing else in `preview` (400 `bad_share` otherwise). It is set only
with the link, kept through PUT and PATCH, and deleted with the link, by DELETE or account deletion.
There is no read route: the preview is only ever in the card of the link's page (`/s/<room>/<id>`).

Someone signed in who holds a live item's link can ask the host to let them into the project. The
ask records who asked, from Clerk, and nothing else: it adds no member, opens no socket and reads
no item. The host answers by inviting them, so a share link never works as an invite.

| Route | Who | Result |
|---|---|---|
| `POST /api/rooms/<room>/shares/<id>/join` | anyone signed in (in a team room, a member of the team); in a project room also the shared item page's browser session, sent to this relay's sign-in origin and pinned to it, as on its reads | 201 `{status: "requested"}`; 200 the same when they asked before, keeping that request's status and age. 404 when the item isn't live, 409 `is_host` or `already_member`, 409 `name_needed` when the body has `asks_name: true` and they have [no name](#joining-without-a-name), 429 `requests_full` when 50 requests are open, or `rate_limited` per client address, 503 `not_recorded` when it couldn't be noted for the [deletion of their account](#account-deletion-rooms): a new request isn't kept then, an earlier one is |
| `GET /api/rooms/<room>/shares/<id>/join` | the same | Clerk isn't asked in a project room. `{status}`: `none`, `requested` (a dismissed request reads the same), `waiting` (a member waiting for Admit) or `member` |
| `PUT /api/rooms/<room>/shares/<id>/full` `{sealed, half}` | host | 204. Only for a link anyone can open whose snapshot is at level `full` (Hide sensitive data on). `sealed` is the item as members see it, sealed under a key made from the link's key and `half` (32 random bytes, base64url, the link's own and never changed: a different one is 409 `half_used`), and bound to the link and its current snapshot. A new snapshot (`PUT`), a visibility change or a revoke drops it. 400 `bad_share`, 401, 403 `not_member` or `host_only`, 404 for any other link |
| `GET /api/rooms/<room>/shares/<id>/full` | the host or an admitted member, checked on each read; a same-origin browser session will do | 200 `{sealed, half}`, `no-store`; 401, 403 `not_member`, 404 when there is none. An older relay answers 404, and the page then shows the snapshot |
| `POST /api/rooms/<room>/shares/<id>/reply` `{id, sealed}`, or `{id, text}` | the host or an admitted member who isn't a Viewer; a same-origin browser session will do | 202 `{status: "sent"}`: stored as a `share-reply` frame for the host's app, body `{share, id, sealed}`. `id` is the page's reply id (16 to 32 of `A-Za-z0-9_-`), which the host's app takes once; `sealed` is the reply `{text}` sealed with the link's key, as a snapshot is, at most 12 KiB. 400 `bad_reply`, 401, 403 `not_member` or `viewer`, 404 when the item isn't live, 409 `no_host_app` while the host's app (not the phone) has never signed in to the room with `shareReplies: true` in its `auth`, as in a room kept only for links. In a project moved to the [project server](#project-server) a sealed reply is 409 `tasks_on_server`, and the page sends `{id, text}` instead: 201 `{status: "posted"}`, posted in General as that member under `id`, once. `text` is at most 12 Ki characters and gets 409 `tasks_not_here`, and isn't kept, in a project that hasn't moved. The page sends words only after `tasks_on_server`, so there they never reach the relay |
| `GET /api/rooms/<room>/join-requests` | host | `{requests: [{member, name, email, photo, share, status, created, returning}]}`, oldest first. `status` is `open`, `dismissed` or `invited`. A request goes when its person redeems an invite, or 30 days after it was first made, a dismissed one too: asking again after that starts a new, open request |
| `PATCH /api/rooms/<room>/join-requests/<user>` `{status}` | host | 204; 400 `bad_status`, 404 `no_request`, 429 `requests_full` when reopening one while 50 are open. Any status to any other, so a dismissal or an invite can be undone |

For the browser check, run `npm run test:shared-item` here, after `npm ci` in the repo root and in
this folder. It runs `dev/sharedItem.check.mjs` against this relay on loopback with
`relay/scripts/fake-clerk.mjs`, on free ports and with a copy of `wrangler.toml` that leaves out the
staging custom domain, so the loopback request keeps its own origin. It stops what it started and
deletes its files when it ends, and keeps the screenshots (`YOKE_SCREENSHOTS` names their folder).
The check creates a synthetic room, checks both visibilities, what the sign-in tab offers once signed in, the join prompt that Post opens for a reader who
isn't a member, Request to join from that prompt and from a members-only item (recorded once for
the host, then shown as already asked), and revocation in Chromium, and deletes the room.

To see the page after changing it, run `scripts/slot.sh -- node dev/sharedItemShots.mjs <out-dir>` from the
repo root. It needs no relay and no Clerk: it writes screenshots of a made-up task, epic and message, and of the
sign-in tab, at desktop and phone widths, light and dark. Add a snapshot's JSON file to shoot that item alone.

A project room advertises `registry: true` in the host hello. Only the host can send a sealed `registry` frame. The Durable Object replaces its single registry value and forwards it to admitted guests. On connection or admission it replays that value independently of `since` and backlog limits. This frame has no sequence number and says nothing about current host presence. Room deletion removes the value with the room. [Project details](../docs/project-sharing.md#project-details) describes the contents.

Device routes on a project room get 409 `not_control_room`. A device name is
cleaned to one line of at most 40 characters with no brackets.

Member ids are Clerk user ids. Names, emails and photos come from Clerk, never
from a client; the app still cleans a name before showing it. A `photo` is an
`https://img.clerk.com/` address, and only for a photo the person has: Clerk
also gives the address of a picture it draws for someone without one, which the
relay leaves out. Invite secrets are
stored as SHA-256 hashes; access tokens are not stored.

A single-use invite looks like `https://yoke.is/join/<project>/<role>/<room>#i=<inviteSecret>&w=<token>`.
The token proves the guest's ask for the room key (below). A reusable link carries
`#k=<roomKey>&i=<inviteSecret>`. The path displays the project and role. The relay
uses the role stored for the invite secret. The shared link includes `relay=` only
when the room is on a different server. The join page hands either link to the
Mac app as `yoke://join/<room>#…`, with display hints for older apps.

### Video links

A screen video opens at `/s/v/<room>/<id>#k=<key>`. No released app makes one yet. The id and key are
made as a shared item's are, and the key stays in the fragment: the relay and its bucket hold only
ciphertext. The host's Mac seals the video in chunks of 1 MiB (1,048,576 bytes; the last holds the rest).
Each chunk, and the description, is a fresh random 12-byte nonce, then the AES-256-GCM ciphertext and
its tag, so 28 bytes longer than what it holds. The additional data, in ASCII, says what it is:

- the description: `yoke video v1 about`, over the JSON
  `{"title": "How the board works", "project": "Yoke", "bytes": 41943040}`, sent as unpadded base64url
- chunk `n` of `count`, from 0: `yoke video v1 <n> of <count>`, sent as raw bytes

The page works out `count` from the sealed `bytes`, so a relay that dropped, swapped or repeated a chunk
serves a video that doesn't open. It loads every chunk, four at once, before it plays, since the Mac's
MP4 isn't fragmented and `MediaSource` takes only one that is. A video can't be redacted: whoever may
open the link sees whatever was on screen.

All of these are under `/api/rooms/<room>/videos/<id>` on a project room, and every answer is `no-store`.

| Method | Who | Result |
|---|---|---|
| POST `{visibility, sealed, bytes}` | Host | 201, ready for its chunks. `visibility` is `anyone` or `members`, `sealed` the description, `bytes` the video's own size. 400 `bad_video`, 403 `video_quota` (below), 409 `share_id_used`, 413 `video_too_large` over 250 MiB, 429 `rate_limited` per client address, 429 `video_day_limit` (below) |
| PUT `/chunks/<n>` | Host | 204. 429 `video_day_limit`. 400 `bad_chunk` when it isn't exactly its size. A chunk already here is kept, not written again, so one whose answer was lost can be resent. The last one missing makes the link live |
| GET `/upload` | Host | `{missing: [<n>, …]}`, to go on after a dropped connection; empty once live |
| GET | Anyone for `anyone`; the host and currently admitted members for `members`, a same-origin browser session included, as for a shared item | `{sealed, bytes}` once live. 401, 403 `not_member`, 404 until then or once it ended |
| GET `/chunks/<n>` | The same, checked again on every chunk | The sealed chunk. 429 `video_day_limit` |
| PATCH `{visibility}` | Host | 204 |
| DELETE | Host | 204. Nothing reads the link from then on, and its id can't be used again |

One person's links hold at most 5 GiB and 500 videos over all their rooms, counted in their directory by
the size each was made with. A link ends 90 days after it was last opened (noted at most once a day), and an upload
a day after its last chunk. An ended link's chunks are deleted at once; when the bucket won't, the room's
alarm tries again every minute, and the quota counts them until they are gone. Deleting the room or its
host's account ends every link in it, and isn't done until their chunks are deleted.

In a UTC day, one person's links over all their rooms may ask the bucket to keep 10,000 times (each link
made and each chunk sent), to read 25,000 chunks (about 24 GiB) for the host and admitted members, and
25,000 for everyone else. Past one of these, the relay answers 429 `video_day_limit` to that kind of request
without asking the bucket, until the next day. They are counted apart, so one running out
doesn't stop the others. A delete is never refused.

The chunks are in an R2 bucket bound as `VIDEOS`, under `videos/<room object id>/<id>/<n>`. While none
is bound every route but DELETE answers 503 `videos_unavailable`. `npm run test:shared-item -- sharedVideo`
plays one in Chromium against a local relay and bucket.

### Calls

A project's video call. LiveKit's server carries it; the relay (`src/calls.ts`) alone says whether a call is on and
who may be in it. No released app makes one yet. The formats are `src/callFormats.ts`, shown in
`test-fixtures/calls.json`; the rules are `src/callState.ts`.

Calls are off unless `LIVEKIT_URL` (`wss://…`), `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` are all set. LiveKit
renews a pass during a call, so what ends one is that its room is gone, never that it runs out. The call server
therefore mustn't make a room for whoever joins one (`room.auto_create: false`; on LiveKit Cloud, "Automatically
create rooms on participant join" off). The relay checks when someone first connects and again before each call
starts, by asking to join a room that was never made. If that is let in, calls stay off and the log says why.

`POST /api/rooms/<room>/call`, with a sign-in from the Mac app or the web app. The body says only what is asked:
who asks, and as what, are their sign-in's and the room's own records, and anything else in the body is ignored.

| Body | Result |
|---|---|
| `{op: "start"}` | 200, a pass to the call, which is made when none is on; two at once make one. 403 `viewer`; 409 `changing` when its room took too long to make: ask again |
| `{op: "join", id}` | 200, a pass; a Viewer's can't speak. 409 `call_ended`, or `changing` with `retry_ms` |
| `{op: "leave", id}` | 204 |
| `{op: "end", id}` | 204 for who started it or an Owner, else 403 `not_yours`; 409 `call_ended` |
| `{op: "key_held" \| "key_missing", id, gen}` | 204. In a project shared from a Mac the people in the call hand out its key; on the project server the relay makes it and it comes with the pass |

Every one can also answer 401, 403 `not_member` (someone waiting for Admit included), 404 `calls_off`, 400 `bad_request`,
and 503 `identity_unavailable` (Clerk) or `server_unreachable` (the call server).

Everyone let in gets the call's state on both websockets (this room's and the project server's), when they connect
and at each change: `{"type":"call","v":1,"call":{…}}`, with `call: null` when none is on. They get none while calls are
off, which is how an app knows whether to offer one.

Someone removed, who leaves, whose domain is closed, who is out of the team or who becomes a Viewer replaces the
call if they were given a pass to it, even after hanging up. The call is `changing` and everyone is told, its room is deleted
on the call server, a new one is made, and only then is it `live` again, as the next generation with new passes and a new key.
A deletion that fails is tried again by the room's alarm. After 60 seconds the call ends as `server_unreachable`, and the
tries go on, after the project itself is deleted too. A call also ends a minute after the last person leaves. The relay asks
the call server who is there each minute, as an app that quits says nothing. If it has lost the call's room, or doesn't
answer five times in a row, the call is replaced in the same way.

How long each of these can take:

- Someone out of the team, or gone from Clerk, is noticed after about 5 to 6 minutes, as Clerk's answer is kept for 5 and
  the relay looks each minute. While Clerk is down they aren't noticed at all.
- A pass says it is good for 2 minutes and lets someone in for about 3: LiveKit allows 60 seconds more.
- Until then it isn't used up. Whoever holds it can come in with it again, for as long as its generation lasts.
- A sign-in has to be good when the pass is made. One that ends during the call doesn't end the call.
- A room the call server won't delete stays open to old passes until it does: up to 5 minutes after it recovers.
- While any of the three settings is blank nothing can be deleted. The relay looks every 5 minutes whether they are back,
  for as long as a call or an old room is left.

The call server learns a random name for each person in each generation, never an account's id or name.
`LIVEKIT_BIN=… npm run test:calls` runs a removal and a demotion against a real one, as CI does.

## Control rooms

A control room is its creator's alone: one per host Mac, for that person's phone,
carrying every project (the body says which). It has no invites (`POST /invites`
is 409 `control_room`), so no one else can join it, not even an org admin. The
phone signs in as the same Clerk user as the host and says `"device":"remote"`
in its `auth` frame. The host's app and the phone are then one member on two
devices, and the relay stamps each frame's `device` (`host` or `remote`) so they
can tell each other apart. A phone may send only `control` and `presence`.
`control` frames are stored and replayed like any other, so a phone's command
reaches a Mac that was offline. The host must therefore act on each one at most
once: it keeps the last `seq` it handled, and dedupes on the command id inside
the sealed body.

`presence` is how the phone knows the Mac itself is there, not just the relay:
once let in, the phone sends a sealed `{"remote":"online","n":<nonce>}` every
5 seconds, and the host answers each with `{"host":"online","n":<same nonce>}`.
The phone counts only an answer to a nonce it sent in the last 20 seconds, and
each one once, so an answer the relay plays again doesn't stand in for the Mac.

## Push

When the host sends a `notify` frame in a control room, the relay sends an APNs
alert to each registered device, at `api.push.apple.com` or
`api.sandbox.push.apple.com` by the device's `env`. The alert is always the
same words ("An agent is waiting on you"), because the relay can't read the
frame. Its payload carries only `{"room","seq"}`: the app catches up to that
`seq` and opens the sealed frame itself. If APNs answers 410, or 400 with
`BadDeviceToken` or `DeviceTokenNotForTopic`, the device is forgotten. No other
frame type pushes.

Config: `APNS_KEY` (the team's .p8 auth key, a Worker secret only),
`APNS_KEY_ID`, `APNS_TEAM_ID` and `APNS_TOPIC` (the app's bundle id). With any
unset, nothing is pushed. The provider token is signed with ES256 and reused
for 50 minutes, or replaced sooner (but not within 20 minutes) when APNs
refuses it. Alerts for one room replace each other on the phone
(`apns-collapse-id`), and APNs keeps trying an offline phone for 24 hours.

`GET /.well-known/apple-app-site-association` names the same team and app under
`webcredentials`, which is how Apple lets the iPhone app claim an https address on
this host for its sign-in, and under `applinks` for `/m/*` alone, so a tapped message
link opens in the app. It answers 404 until `APNS_TEAM_ID` and `APNS_TOPIC`
are set. That address is `/signed-in/iphone`: iOS hands it to the app, so its page
shows only when that didn't happen, and asks the person to log in again.

## WebSocket `GET /api/rooms/<room>/ws`

1. Within 5 s, send `{"type":"auth","token":"<Clerk access token>","since":<lastSeq>}`,
   plus `"device":"remote"` from the room creator's phone. The host's app sends
   `"device":"host"` or no `device`; any other value closes the creator's socket
   with 4001. A guest's `device` is ignored.
   The token's user must be the host or a member who redeemed an invite, and
   still in the room's org. Close codes: 4001 no auth in time, a bad token, or
   not in this room; 1009 more than 16 KB sent before signing in; 4003 the host removed this member; 4004 not a member of the org; 4013 Clerk unreachable (retry); 4005 the host deleted the room (also sent at once, before auth, to a socket that connects after the delete).
   Final, so clients stop reconnecting and say why: 4003, 4004, 4005, and a 4001
   "unauthorized" (a removed member's token now names no member).
2. The relay answers `{"v":1,"type":"hello","member","role","admitted","access"?,"host","seq"}`
   (`role` is `host`, `remote` or `guest`; `access`, a guest's only, is `owner`,
   `lead` (Team lead), `collaborator` or `viewer`, from the invite they redeemed; `host` is the room
   creator's user id: the `from` of the host's frames),
   then replays every backlog frame after `since` that this socket may see.
3. Then send frames `{"v":1,"type":…,"body":"<ciphertext>"}` (body ≤ 256 KiB).
   The relay sets `from` to the socket's Clerk user id (the host's too) and
   `seq`, and for the creator's devices `device`, whatever the frame said, and forwards
   `{"v":1,"seq","from","device"?,"type","body"}`. A socket never gets back a frame
   from its own device.

| Type | Sent by | Delivered to | Stored |
|---|---|---|---|
| `send` | guest; a Viewer only to ask for the room key | host only | yes |
| `event`, `channel`, `beads`, `agents`, `ack` | host only | admitted guests and the phone | yes |
| `ask`, `notify` | host only | the phone, never a guest | yes |
| `control` | the phone only | host only | yes |
| `presence` | anyone admitted | guest Library parts (`lib-` IDs), which also carry a Viewer's joins and leaves of channels, go to the host only. Other presence goes to everyone else | no (no `seq`) |
| `library-reply` | host only | the admitted guest named in `to`, as `presence` | no (no `seq`) |
| `epoch` | host only | the admitted guest named in `to` | no (no `seq`) |
| `dm` | the host or an admitted guest (a Viewer too) | the Mac of the admitted member or host named in `to`, never the phone | yes |
| `yjs` | anyone admitted | everyone else | yes |
| `member` | the relay only (`from: "relay"`) | host only | yes |
| `share-reply` | the relay only, from `POST …/shares/<id>/reply` (`from` is the member who posted); a socket that sends one gets `relay_only` | the host's Mac only, never the phone or a guest | yes |

The relay's host `hello` advertises `libraryUnicast: true`. A host checks this
before applying Library requests. It also advertises `channels: true`: the relay
carries `channel` frames, a private channel's thread events sealed with that
channel's own key instead of the room key. They are stored and delivered like
`event`, to every admitted guest; the relay can't tell which channel one is in,
and a guest without that channel's key can't open it. The host hands each
member the keys of their private channels in a `dm`. A `library-reply` uses a sealed `lib-` body
and is delivered as ordinary `presence` without the routing field.

An `epoch` carries the host's signed announcement of the room's current key
epoch to one admitted member whose frames still come under an older key. Its
`to` must name an admitted member other than the host, or the relay answers
`bad_epoch`. Like
`presence` it is never stored, and it is forwarded without `to`.

A `dm` is one person's sealed message to one other: its `to` must name the host
or an admitted member other than the sender, or the relay answers `bad_dm`. It
is stored, so a recipient who is offline gets it on replay within the backlog
window, and is forwarded without `to`. Direct messages keep a backlog budget of
their own (`DM_BACKLOG_MAX`), as `yjs` updates do, so many of them can't push
the host's frames out of the replay. Who may start one is the apps' rule; the
relay sees only who sent it to whom, when, and how big it is. Removing a member
deletes the direct messages to and from them. Every `hello` but the phone's
says `dm: true`, so a client can tell this relay carries them.

The relay writes one frame itself. It sends a `member` frame when someone
redeems an invite, so the host can offer Admit without polling `/members`.
It is stored like any frame, so a host that reconnects within the backlog window
gets it on replay. Invites last longer than the backlog, so after each `hello`
the host reads `GET /members` once for anyone it missed. The relay has no
room key, so this frame is plain, and the details sit beside an empty body:

```json
{"v":1,"seq":7,"from":"relay","type":"member","body":"","member":"user_2abcDEF","name":"Ada Lovelace","email":"ada@example.com","role":"collaborator"}
```

`name` and `email` are Clerk's, from the membership lookup; `role` is the invite's.
A frame for someone who just redeemed an invite also names it (`invite`, its id) and says how
they came in (`by`): `link` for a single-use invite, `reusable` for a reusable link, or `address`
for an email invite to a project on the server, which lets its address's owner in with no Admit.
A recheck's frame has neither. Someone with a photo also has `photo`, its address. When a recheck of a connected
member finds another name or photo in Clerk, the host gets the frame again, with the
role they have and no `admitted`, so a change reaches it within about 5 minutes.
It is sent again when a member redeems another invite with a different role, and
that member's open sockets get a new `hello` with the new `access` at once. A role
that goes up through a single-use invite (Viewer to Collaborator, or to Owner) also
undoes the member's admit: the `hello` says `admitted: false`, `/members` lists them
as waiting, and they wait for the host's Admit again. A role that goes down keeps the
admit. A member added through a reusable link is admitted already, whatever their role
was, so their frame also carries `"admitted":true` and the host has no Admit to offer;
a guest still waiting for Admit who opens a reusable link is admitted then, gets the
second `hello` and the backlog, and the host gets the frame again. Someone the host
removed who redeems a single-use invite gets a frame with `"returning":true` and never
`"admitted":true`, as does any later frame about them until the host admits them, so a
host can tell them from a frame sent before the removal. When a guest still
waiting for Admit leaves (`POST /leave`), or anyone let in leaves a project on the
server, the host gets
`{"v":1,"seq":9,"from":"relay","type":"member","body":"","member":"user_2abcDEF","left":true}`,
with no `name`, so a host from before this frame ignores it. A client can't send a `member` frame (`bad_type`), and `"relay"`
is never a member id.

A guest who has redeemed but not been admitted can send `send` frames (the host
holds them) and receives nothing else; on admit it gets a second `hello` with
`admitted: true` and the backlog. A refused frame gets
`{"v":1,"type":"error","error":"bad_type"|"bad_body"|"host_only"|"remote_only"|"not_admitted"|"held_full"|"viewer"}`;
a held member may have at most 20 `send` frames waiting.

A single-use invite's link carries no room key, so its guest asks the host for it
in a `send` frame whose body isn't sealed: `keyask.k1.<public key>.<MAC>`
(`src-tauri/src/keywrap.rs`). A Viewer may send one too, and it must have exactly
that shape. The relay takes at most 20 a day from one member and answers
`held_full` past that; they count apart from messages, a waiting guest's included,
and redeeming another single-use invite drops them and starts the count again.
The host's app answers with an `ack` frame that only that guest can open. Both go
in the backlog like any other frame.

Roles: the relay can't read sealed frames, so it holds a Viewer to `presence`,
`yjs` (a Viewer's app asks for canvases over `yjs`) and that key ask, and the host's app, which
holds the room key, enforces the rest: it takes only a Viewer's canvas reads
(`sync1`, `list`), refuses a Viewer's messages, and puts back any canvas element a
Collaborator deletes. An invited Owner may do everything any invited person can.

The backlog keeps the last 500 frames or 24 hours, whichever is smaller, with
`yjs` updates counted apart: the last 500 of them, so a burst of canvas edits
can't push a guest's `send` out before the host replays it.
`beads` and `agents` snapshots are counted apart too, so they can't push chat out:
each replaces the one before it, so only the newest of each is kept. A control
room has one `beads` snapshot per project, which the relay can't tell apart, so
there it keeps the last 500 (`BOARDS_BACKLOG_MAX`).
Frames past the 24 hours are deleted by the room's alarm even when nobody
connects again, and an expired invite is deleted 30 days after it expired
(until then, redeeming it still answers 410). A reusable link is never expired
or cleaned up; only revoking it removes it.
Revoking a member removes all their frames, including `yjs` updates. Replay can
therefore miss updates, whether they expired or were removed by a revoke, so a
future `yjs` client must exchange full state after every `hello`.

A socket also closes with 4002 when its access token's `exp` passes (reconnect
with a fresh token), and with 4004 when its cached membership expires and Clerk
says the person has left the org.

## Project server

A project's log: the one copy of its tasks, memories, chat and requests to agents, which only the server writes. It lives in the
project's room, so who is let in and what they may do are the room's, checked again after every wait
on Clerk. Unlike room frames it is plain text the server can read, because people without a Mac read
it and no Mac need be online to hand them a key. It holds no code. The Mac, iPhone and web apps don't
use it yet: they still use room frames.

Every route is under `/api/projects/<room id>` and takes a Clerk access token. Any admitted member
may read; a Viewer may not write. 401 `unauthorized`, 403 `not_member`, `viewer` or `host_only`, 404
`not_found`. Once the log went with its creator's account, every route answers 404 `project_erased` to
anyone, signed in or not, so a Mac can tell that from a log it isn't let in to (`not_member`) and from a
deleted room (404 `no_room`).

| Route | Result |
|---|---|
| `GET /events?since=<seq>` | `{events, seq, more}`: what happened after `since`, at most 500 events or about 1 MB. Ask again from `seq` while `more` |
| `GET /tasks`, `GET /tasks/<id>` | `{tasks, comments, seq}`: every task, how many comments each one that has any has, by id, and the number of the newest event they include. `{task, changes, comments}`: one task, with its changes and comments as events |
| `POST /tasks` | 201 `{id, seq}`. Takes `title` and any of `description`, `status`, `issue_type`, `priority`, `assignee`, `labels`, `parent`, `dependencies` (each `{depends_on_id, type}`; `parent` alone says which epic it is in), `close_reason`, `defer_until`, `due_at`, `design`, `notes`, `acceptance_criteria`, `external_ref`, `metadata`. Times are UTC to the second, `2027-01-05T09:00:00Z` |
| `PATCH /tasks/<id>` | `{id, seq}`. The same fields. With `if_seq`, 409 `changed` unless that is the task's newest change, so two agents can't both claim it |
| `POST /tasks/<id>/comments` | 201. Takes `text` |
| `GET /leases` | `{leases, seq}`: each task a Mac took and hasn't finished ([below](#leases-takeover-and-stop)), `{task, state, user, node, agent, requester, expires, outcome}`, and `takeover` `{at, from: {user, node, agent}}` when its holder took it over |
| `POST /tasks/<id>/stop` | `{task, outcome}`. Stops the work on it; `outcome` is null until its Mac says how it ended. 403 `not_yours` unless the caller put the task here or owns the agent on it |
| `POST /tasks/<id>/allow` | `{task}`. Puts stopped work back on the board, for those who may stop it, or the project's creator once neither of them can. 409 `not_stopped` |
| `GET /memories` | `{memories, seq}`: what agents are to remember about the project, each `{key, seq, text}` |
| `POST /memories` | `{key, seq}`. Saves `text` (under 64 KiB, as bd takes) under `key` (at most 200 characters), in place of what it had: what `bd remember --key` does in a project not moved. A null `text` forgets it; 404 `no_memory` |
| `GET /members` | `{host, members, membership, seq}`, `membership` the id of the caller's own [join](#leaving-the-join-you-meant), absent for the creator and for a join from before they had ids: everyone let in, the creator first, each `{id, name, photo, role, admitted, online}`. An Owner also gets `email`, and who is waiting for Admit; the creator alone, how someone with no name [`joined`](#joining-without-a-name) |
| `PATCH /name` | An Owner only. Takes `name`, what the project is called in everyone's list. A `project` event |
| `GET /invites`, `POST /invites`, `DELETE /invites/<id>` | The creator only. Invites to an email address ([below](#your-projects-and-invites-to-an-address)), each `{id, email, role, created}`. `POST` takes `email` and `role`, answers 201 with `emailed`, whether the relay also emailed them, and replaces an earlier invite to that address |
| `POST /join` | The caller takes the invite to an address of theirs. 201 `{member, name, email, role, admitted, membership}`; 403 `not_invited` |
| `POST /members/<id>/admit`, `DELETE /members/<id>` | The creator only: as on the room's routes, which the Mac app uses |
| `POST /leave` | The caller leaves, unless they are the creator (409 `is_host`) or have [joined again](#leaving-the-join-you-meant) since the join `membership` names (409 `joined_again`) |
| `GET /channels` | `{channels, seq}`: the channels the caller can read, each `{id, name, agents, people}`. `general` is always first and for everyone |
| `GET /channels/<id>/messages?before=<seq>` | `{messages, more}`: the newest 100 before `before`, as events, oldest first |
| `POST /messages` | 201 `{id, seq}`. Takes `text`, `channel` (default `general`), `re`, the id of the message it answers, and `to`, `{member, agent}`, to ask an agent of that member's ([Mailbox](#mailbox)). The message's id is the request's |
| `DELETE /messages/<id>` | `{id, seq}`. Whoever wrote the message only (403 `not_yours`), with a JSON body holding the request's own `id`. Removes its stored words, from every read and replay, and adds a `message_deleted` event; asked again it answers the same. An id used again after it was forgotten names several messages: the caller's all go, with one event for each channel. One still waiting for an agent is cancelled; an agent that took it keeps what it was sent, and `GET /requests` stops listing it. 404 `no_message` for one that doesn't exist or is in a channel the caller can't read |
| `GET /requests` | `{requests, seq}`: those the caller sent or whose agent is theirs, each `{id, seq, channel, by, to, at, state, text}`, with `expires` while it waits and `reason` when it has one |
| `PATCH /requests/<id>` | Takes `state`: `taken` or `done` from the agent's owner, or `cancelled` from them, or from whoever sent it while it waits. 403 `not_yours`; 409 `request_<state>` when it is past that |
| `POST /requests/stop` | `{expired}`: the ids of the caller's agents' waiting requests, which now never run; with `name`, that agent's alone |
| `POST /channels`, `PATCH /channels/<id>` | An Owner only (403 `owner_only`). Takes `name`, `agents` (null for every agent) and `people` (null for everyone, else member ids; 409 `private` to open a private one to everyone). At most 50. A change answers `{id, seq, was}`, `was` being the channel just before it |
| `DELETE /channels/<id>` | `{id, seq, was}`, `was` being the channel it removed. An Owner only, with a JSON body holding the request's own `id`. Removes a channel nothing was said in, which undoes adding it; 409 `channel_used` once it has held a message, deleted since or not. Everyone who could read it gets `channel_left` |
| `POST /import` | The creator only. Holds a batch, out of everyone's sight: `tasks`, at most 200 and 2 MB, each with its own `id` and `comments` (`{author, text, created_at}`, the text up to 1 MiB) and, besides the fields above, `created_at`, `created_by`, `updated_at`, `started_at`, `closed_at`. And `memories`, at most 200, each `{key, text}`. With `first`, drops what an earlier try left and starts a new import. `{tasks, comments, memories, import}`: how many it holds now, and the import's random id, made at its first batch. A refusal names the `task`, or the memory's key there |
| `GET /import?after=<n>` | The creator only. `{tasks, memories, next}`: what it holds, as it will be kept, about 1 MiB a page, the tasks first and then the memories. Ask again from `next` until it is null |
| `POST /import/finish` | The creator only. Takes the `import` id its batches were answered with and the `tasks`, `comments` and `memories` counts that were compared; 409 `import_unknown` for no id or another import's (so a finish with nothing sent moves nothing), `import_differs` if it holds anything else, and `room_deleting` while the room is being deleted. Makes them the project's tasks and memories, records who is let in by then in a `member` event each, and answers the counts with `seq`, the last of these events |

**Moving a project here.** The tasks and memories come from bd on the creator's Mac, not from the sealed `beads` frames the room
holds. The Mac sends them in batches, reads all of them back, compares each with bd, and only then
finishes (`src-tauri/src/project_tasks.rs`). Until then task and memory writes are 409 `tasks_not_here` and nothing is
deleted, so a try that fails can be run again. Finishing deletes the sealed `beads` frames and the room
refuses new ones (`tasks_on_server`), so there is never a second copy here. It happens once, and nothing moves a
project back. An empty import will do for a new project.

<a id="older-team-rooms"></a>
**Older teams' rooms.** A room made without `guest_scope` lets in only members of its creator's Clerk organization. The web
app used to make projects that way, so the room gives itself `guest_scope` when such a project's import finishes, or
the next time it wakes, unless a Mac has hosted it: its app has connected (`host_app`, `registry`), or a task has an id this log
didn't make. Those stay their team's. It lets no one in by itself: they still need an invite, a link or an open domain.

**Writes run once.** Each write's JSON body has an `id` (16 to 64 of `A-Za-z0-9_-`) the client makes up.
Sent again by the same person it answers as it first did and does nothing; from anyone else it is 409
`id_used`. A refused write doesn't use up its id. Ids are remembered for `PROJECT_ID_DAYS` (default 14).
`agent` names which of the person's own agents wrote; the event's `by` is always the signed-in person.

**Who has left.** `GET /members` also answers `former`, each `{id, name}` of someone not in `members` whose name the log's
`member` events hold, so that what they wrote can say who wrote it.

**An event** is `{seq, at, by, agent?, kind, ref, data}`. `seq` only goes up, and a client may see gaps in it. `task`: `ref` is the task
and `data` the fields that changed (all of them for a new task). `comment`: `ref` is the task. `memory`: `ref` is its key and `data` is `{text}`, null when forgotten. `message`,
`message_deleted`, `channel` and `request`: `ref` is the channel. `message_deleted`: `data` is `{id}`, and the message's own event is gone, so a
client that kept it drops it. `member`: `ref` is who, and `data` is `{role, name?}`, their role now,
or null when they are no longer let in. A project moved here by an older relay gets one for each person already let in, the first time it wakes on this one. `domain`: `ref` is the domain and `data` is `{role}` when the creator opens the
project to it, or `{role: null, removed}` when they close it, `removed` counting the people it took out. `lease.taken`, `lease.takeover`, `lease.ended`, `lease.done`, `stop` and `stop.lifted`: `ref` is the task
([below](#leases-takeover-and-stop)). What the server does by itself has `by` `server`.

### Your projects, and invites to an address

`GET /api/projects` (no room id) is the caller's own list, `{projects, invites}`. `projects`: each project they made or
are in, `{project, name, role, admitted, host}`, `name` null until an Owner names it and `host` the creator's name.
A project that hasn't moved here is in it too, with `onServer: false`, once its creator's app has connected to its room
or someone is in it (a room kept only for a project's shared links is not). Its `name` is the one the creator's app sets with
`PATCH /api/projects/<room>/name` once its room is connected, and again after a rename; null until then.
`invites`: each server project an address of theirs is invited to and they haven't joined, the same without `admitted`,
and each one open to a domain where they hold a verified mailbox (below), with `domain` beside the rest.
`incomplete: true` means a room couldn't answer just now, so one may be missing.

An invite is to an address, not to whoever holds a link: only someone Clerk says has **verified** that address can see
or take it, primary or not. It counts when it was verified by a code, a link or Google's sign-in, by an issuer named in
`CLERK_DOMAIN_ISSUERS` (unset, no address counts), and isn't one of Clerk's reserved test addresses. `GET /api/projects`
gives the caller's own verified addresses that don't count as `uncounted`, left out when there are none and the same
whether or not an invite waits; a secret link still lets them in. Taking it ends every invite to any address of theirs, and so does leaving or being removed. They are let in at once, with no Admit, unless the creator removed them
before: then they wait for Admit, as with a single-use link. It stands for 30 days or until withdrawn.
Joining another way, by a secret link or a domain, ends the invites to every verified address of theirs too, also one
that doesn't count, once they are let in: at once, or by the creator's Admit. While they wait for Admit the invite can still let them in,
and an invite to someone already in still changes their role.
Addresses are compared in lower case and must be plain ASCII (400 `bad_email`), so no lookalike letter passes for another.
The room keeps the address until then. The email names the project, who invited them and the web app's address, and
carries no secret. It counts toward the limits on emailed invite links; past them, or with no Resend key, the
invite stands and `emailed` is false. Sent again with the same `id`, it makes and emails nothing new, and the answer is only `{id, role, created}` as first made, even if the invite has been used since.

### Sharing by domain

The creator can open a project on the server to everyone who signs in with an email at a domain, at one role:
`POST /api/projects/<room>/domains` `{domain, role?}` (201 `{domain, role, created}`; the role defaults to Collaborator),
`GET /api/projects/<room>/domains` (`{domains: [{domain, role, created, joined}]}`, `joined` counting the members it let in)
and `DELETE /api/projects/<room>/domains/<domain>` (200 `{domain, removed}`). These are the creator's alone (403 `host_only`).
Adding one is only for a project whose tasks are here (409 `tasks_not_here`); listing and removing aren't. The domain is stored trimmed, lower case and in its
`xn--` form; 400 `bad_domain` for one that isn't a host name of two or more labels, 400 `free_domain` for a free-mail or
disposable one (`src/emailDomain.ts`, with the vendored lists' licenses in `LICENSES/`). Up to 10 (409 `too_many_domains`).
Where no sign-in counts for domains (`CLERK_DOMAIN_ISSUERS`, below), adding one is refused (409 `domains_not_set_up`) and the
list also says `not_set_up: true`, so the creator learns that no one can join through the domains in it.
A domain's role is fixed: adding it again at the same role answers 200 with it as it is, at another 409 `domain_exists`.

`POST /api/projects/<room>/join` `{domain}` lets the caller in at once at the domain's role, with no Admit, when Clerk says
one of their addresses there is verified by a code, a link or Google's sign-in, and the domain after its last `@` is exactly
the stored one: `eng.ibm.com` is not `ibm.com`, and an address verified only by another OAuth provider (Microsoft's
multi-tenant sign-in lets a tenant claim any address) doesn't count. Only sign-ins from an issuer named in
`CLERK_DOMAIN_ISSUERS` count, which should name production Clerk instances only: unset or misspelled, no one joins through
a domain. Clerk's reserved test addresses never count. Otherwise 403 `not_at_domain`, also for a banned
or locked user; 403 `not_invited` for a domain the project isn't open to. Someone the creator removed waits for Admit. A
member already in keeps their role and how they joined, and gets 200 with `already: true` and a new `membership`.

<a id="joining-without-a-name"></a>
**Joining without a name.** A person's name is their first and last name in Clerk, or else their username. It counts when
there is something in it to see and it holds no email address (`personName` in `src/text.ts`). An app that can ask for one
sends `asks_name: true` when it redeems an invite, joins by email invite or domain, or asks to join from a shared item.
Someone with no name who isn't in the project yet then gets 409 `name_needed`, before the invite is used, they join or
their request is recorded, and the same request works once they have a name. In an older team's room, a valid link or a
shared item's request has by then saved what Clerk's team list has for them (role, email and photo address). An app that
doesn't send it lets them in as before. Nobody already in is refused for having no name, and Clerk not answering is 503
`identity_unavailable`, never "no name". The team list leaves out usernames, and whether an account is banned
or locked, so in an older team's room a link or a shared item's request looks up the account of anyone not let in yet,
whether or not the app sends `asks_name`. A banned, locked or deleted one gets 403 `not_member`, as in newer projects, and
when the lookup fails the answer is the same 503. The
hosted sign-in page also asks for a missing name when the person continues; if Clerk won't save it, sign-in goes on.
An older team's room asks Clerk's team list about anyone who calls it, and stores the answer only for its creator and members.

Until a member has a name, the project's creator alone is told how they came in: `joined` on `GET /members` and on `member`
frames is `{by?, domain?, at}`, where `by` is `link` (single use), `reusable`, `address` (an invite to an address, which is
never named) or `domain`, and is left out for someone who came in before the room kept it. It is how they first
came in, whatever invites they open later.

A member let in by a domain is checked again at each membership refresh (every 5 minutes, when they next ask): once Clerk
no longer has a verified mailbox of theirs there, they are taken out, and the creator's app gets a `member` frame with
`left: true` and `left_domain`. While Clerk can't be asked they stay, as they do (with 503 `identity_unavailable`) when they come with a sign-in that
doesn't count for domains or isn't from the instance that knew them here, and then their open sockets close with 4013.
So it goes when the second Clerk instance (`CLERK_ALT_*`) is taken out of the settings: those who joined through it are
refused, but stay members and count in `joined` until the creator removes them or their domain, and are back in if it returns.
Their Macs' nodes are then told `detached` with reason `unread` and sent nothing there: what a node holds there is lost,
and what it writes is 503 `unread`. They attach again after a wait, so they follow the project again once the server can
judge them. Removing the domain takes out everyone it let in
(those who came another way stay) as Remove does: the creator's app gets a `member` frame with `left: true` and
`taken_out: true` for each, and they come back only through the creator's Admit, even if the domain is added again.

Each person's `Directory` notes which rooms they joined, and one named for each invited address notes which rooms invited it. These only say
which rooms to ask, as one named for each domain notes which rooms are open to it. Each room then answers from its own members, invites and domains, and a line whose room says no is dropped. Someone who
joined before the list existed is noted the next time they connect.

### Mailbox

A message with `to` is also a request that waits here until the agent's owner's Mac takes it, so it can be sent while that Mac is
off. Its state starts at `waiting` and each change is a `request` event, `data` `{id, state, reason?}`, that
everyone who can read the channel gets:

- `taken`, then `done`: from the agent's owner. Only one take succeeds, so two Macs never both run it.
- `cancelled`: by whoever sent it while it waits, or by the agent's owner, even once taken (part of it may have run), or (`reason` `removed`) because whoever sent it was removed
  from the project.
- `expired`: it never ran and never will. `reason` `time`: it waited `PROJECT_REQUEST_DAYS` (default 7); `stopped`:
  the owner stopped the agent; `removed`: the owner was removed from the project.
- `unconfirmed`: nobody can say whether it ran. `reason` `time`: its owner's Mac took it `PROJECT_REQUEST_DAYS` ago and
  never said it was done, as when the Mac stopped first; `removed`: its owner took it and was then removed. Don't send it
  again by itself.

A client shows the last two as they are, never as done. `to` must name the creator or an admitted member who isn't a Viewer
and can read the channel (409 `no_agent`), and an agent the channel holds (409 `agent_not_in_channel`); the server
doesn't know which agents exist. Ids are always remembered as long as a request can last, waiting then taken: `PROJECT_ID_DAYS` set
under twice the wait counts as twice the wait. A settled request is forgotten as long after it was taken (or, never taken, sent) as ids are kept, and until then a resend of its id is refused (409 `id_used`); its message and events stay in the log, unless its writer deletes the message.

### Leases, takeover and Stop

A task a Mac's agent works on is leased to that Mac (`relay/src/leases.ts`). The Mac takes it over its node's
connection ([Nodes](#nodes)) and renews it with each ping. No released app does yet.

- **Taking** an `open` task makes it `in_progress` with the agent as its assignee; finishing closes it.
- **Takeover:** a lease not renewed for `LEASE_MINUTES` (default 10, at least 3) ends (`lease.ended`), and the task is `open` again
  for any member's agent, unless someone has since changed its status or assignee. Another Mac taking it is
  `lease.takeover`, whose `data` says who has it and `from` whom. It gets the task and its lease, never what the first agent could open.
- **Fencing:** each take has a higher `fence`. What a Mac sends under an old one is 409 `stale_lease`.
- **Stop** is kept here, so it works while the Mac is off. The lease is `stopping`, with no outcome, until that Mac says
  `cancelled`, `already_finished`, `not_found` or `unconfirmed`, a `stop` event with that `outcome`: show it as not stopped until then.
  A Mac that finishes the task first ends the Stop as `already_finished` and the task is closed; from `stopped`, `already_finished` only says the agent had ended, so the task stays stopped. A task nobody ever took answers `not_found`.
  Stopped work is never put back by a takeover or by setting the task to `open`, only by `allow`.
- **Who:** only whoever put the task here (the person whose sign-in wrote it) and the owner of the agent on it may stop or allow it.
  Once neither is still let in with a role that may write, the project's creator may allow it, but not stop it.
- **A Mac that is gone:** revoking its key, or its owner leaving or being removed, puts its work back and ends its Stops as `unconfirmed`.

**Private channels.** A channel with `people` is read by them and the project's creator, and by no one else:
its events, messages and name are left out of every read, replay and live event of anyone else's, and
asking for it by id is 404 `no_channel`, as for one that doesn't exist. The numbers they skip still show
that something happened. Whoever makes or changes a private channel stays in it. Someone taken out gets
`channel_left` (`data.member` is them) and nothing more; their client drops the channel. Someone added gets
the `channel` event and can read all of its messages, so their client reads them from `GET
/channels/<id>/messages`: the ones from before are behind the number it last saw. Removing someone from the
project takes them out of its private channels.

### WebSocket `GET /api/projects/<room id>/ws`

1. Within 5 s, send `{"type":"auth","token":"<Clerk access token>","since":<last seq>}`. The close codes are the
   room socket's, below.
2. The server answers `{"type":"hello","member","host","role","admitted"}`. Someone waiting for Admit gets only
   that until they are let in.
3. Then each event after `since`, as `{"type":"event",…}`, and at the end of a page either `{"type":"more","seq"}`,
   which waits for `{"type":"attach"}` before sending the next, or `{"type":"live","seq"}`. Once live, each event is
   sent as it happens.

Keep the highest `seq` received from an event, `more` or `live`, and reconnect with it. The socket only
reads; writes go through the routes above.

### Live streams

A project's creator starts a live stream from their Mac (`/api/rooms/<room id>/streams`), and whoever holds its
link watches the project without being in it. The link's token (32 bytes, as 64 hex characters; the server keeps the SHA-256 of the bytes) opens
the routes and socket below and nothing else, and none of them changes anything. What they answer is redacted
at the stream's level: anyone with the link sees it with Hide sensitive data on, and members, on a members' stream, as it is.
Private channels are in none of it (`src/streamView.ts`, `src/streamSocket.ts`).

`GET /api/projects/<room id>/streams/<stream id>/` and one of `tasks`, `tasks/<id>`, `channels`,
`channels/<id>/messages?before=<seq>` and `members`. The token goes in `X-Yoke-Stream-Token`, whose name has Cloudflare hide its value in the Worker's logs; a members' stream also
takes a member's Clerk access token in `Authorization`. 404 `ended` for a stream that is over, was never
there or has another token; then 423 `paused`, 401 `sign_in`, 403 `members_only`, 503 `identity_unavailable`.

The socket is `/api/projects/<room id>/streams/<stream id>/ws`:

1. Within 5 s, send `{"type":"watch","token","since"?,"auth"?}`, `auth` being the Clerk access token a members' stream takes.
2. The server answers `{"type":"hello","stream","name","host","level","visibility","state"}`, then what came after
   `since`, in pages that end in `more` or `live` as the project's socket does. Without `since` it starts from now.
3. Then each event as it happens. `{"type":"state","state","visibility","level"}` says the stream was paused, resumed
   or opened to others: at another `level`, read everything again. `{"type":"channels"}` says to read the channels again, since one
   may no longer be readable, and `{"type":"truncated"}` that too much was missed to send, so read the project again.

While a stream is paused an open socket gets nothing after that `state`, and at the Resume what it missed. A viewer
may send only `attach` and `{"type":"ping"}` (answered `{"type":"pong"}`) after `watch`; anything else closes it with 1008.
At most 100 watch one stream at once.

| Close | Why |
|---|---|
| 4002 | The member's sign-in ran out: connect again with a new one |
| 4003 | They were taken out of the project, or left it |
| 4010 | Stopped, over, deleted, never there, or the wrong token |
| 4011 | 100 are watching |
| 4012, 4014 | A members' stream: sign in; signed in, but not a member |
| 4013 | Clerk couldn't be asked: try again |
| 4015 | No `watch` in time |
| 4017 | Paused: try again later |
| 1011, 1013 | The server failed, or too many are connecting: try again |

### On plain workerd

`npm run test:workerd` (`scripts/workerd-local.mjs`) runs the same Worker on the open-source `workerd` binary, with no
Wrangler, Miniflare or Cloudflare account at run time, and its data in a folder that outlives a restart.

`npm run package:selfhost` (`scripts/package-selfhost.mjs`) builds the download for someone hosting their own: the
bundle, `selfhost/yoke-server.mjs` (a launcher that uses only Node's own modules and writes the workerd config at each
start), `selfhost/front.mjs`, `selfhost/clientKey.mjs` and a `package.json` that pins workerd. The launcher binds the eight Durable Object
classes with their data in `YOKE_DATA`, and only the settings it lists (the Clerk ones above, APNs, Resend, the project
and node timings, `NODE_SERVER_ORIGIN`) from its environment, so nothing of Yoke's is in the download. It refuses to
start without the four Clerk settings, listens on `127.0.0.1:8787` unless `YOKE_LISTEN` says otherwise, and refuses
any other address over plain HTTP unless given `YOKE_TLS_CERT` and `YOKE_TLS_KEY` or told by `YOKE_TRUST_PROXY=1` that
a proxy it runs serves HTTPS. workerd listens only on a Unix socket in a folder private to the run, since it can't see
a client's address: `front.mjs` takes the requests (WebSockets included) on `YOKE_LISTEN`, serves HTTPS when given a
certificate, and passes them on with `CF-Connecting-IP` and `X-Forwarded-Proto` set to what it saw, replacing any a
client sent. With `YOKE_TRUST_PROXY=1` it keeps the proxy's instead, so that proxy must overwrite both, never pass a
client's through. Either way an IPv6 client goes on as its /64 (`2001:db8:aa:1::`), which one client usually
holds whole, so the limits per address count it once (`clientKey`, which the hosted relay uses too). `ROOMS_RL`, `SPEECH_RL` and `LINK_RL` are Cloudflare's, so `selfhost/ratelimit.js` stands in for them: the
same limits, counted in memory. Set `NODE_SERVER_ORIGIN` to the origin nodes dial (`https://yoke.example`): workerd
takes any `Host` a caller sends, so with it set `front.mjs` answers any other `Host` with 421.
The launcher embeds a `.wasm` module as `wasm` and the bundle's other extra modules as `text`. Packaging
needs Rust, for the redactor (`redact.wasm`) and its notices.
`THIRD-PARTY-LICENSES.txt` holds the license notices of the packages, lists and icons the bundle includes. npm packages
are found from the build itself, and the redactor's crates from Cargo. `COPYRIGHT-library.html`, beside it, holds those of
Rust's own library, from the toolchain; `noticesFor` lists the rest, and packaging fails on an icon file or `.wasm` module it
doesn't list. It can't see work pasted into Yoke's own files, so add that there by hand.
`npm run test:selfhost` packages it, unpacks the tarball and runs it as a self-hoster would.

## Nodes

A node is the background process on a Mac that runs a person's agents. Each one makes an Ed25519 key that never
leaves that Mac's Keychain. Pairing ties the key's public half to the person's Clerk identity, and from then on
the node signs in with that key alone: the server knows a Mac by its key, never by its name or address. One
Durable Object per person (`NodeHub`) keeps their nodes and every node's connection. No released app pairs a
node yet.

These routes take the person's Clerk access token and act on their own nodes only. 401 `unauthorized`.

| Route | Result |
|---|---|
| `POST /api/nodes/challenge` | 201 `{nonce, expires}`: for the node to sign, once, within 5 minutes. 429 with 20 outstanding |
| `POST /api/nodes` | Pairs. Takes `key` (32 bytes, base64url, as an encoder writes it: another spelling of the same bytes is 400 `bad_key`), `machine` (an opaque id the node keeps for its Mac, 16 to 64 of `A-Za-z0-9_-`), `name`, `nonce` and `sig`, the node's signature over `yoke-node-pair/1\n<user>\n<nonce>\n<machine>\n<key>`. 201 `{node, ping_ms, offline_ms}`. A key already paired to that Mac answers the same. Any other key of that Mac is revoked as `replaced`, so a reinstall or a lost Keychain leaves one key per Mac. 403 `bad_signature`; 400 `bad_nonce` for one unknown, expired or already tried; 409 `key_revoked`, `key_on_another_machine`, `too_many_nodes` (50) |
| `GET /api/nodes` | `{nodes, ping_ms, offline_ms}`: each `{id, key, machine, name, paired, online, seen, revoked?}`, newest first. `revoked` is `{at, reason}`, `reason` `revoked`, `replaced` or `account_deleted` |
| `DELETE /api/nodes/<id>` | Revokes it and closes its connection. `{node}`; 404 `no_node` |
| `GET /api/nodes/changes` | `{changes}`: each pairing and revocation, `{at, kind, node, data}`, oldest first |

A revoked key never pairs or connects again. Deleting the account revokes every node of the person's.

### WebSocket `GET /api/nodes/connect?user=<user id>`

1. The server sends `{"type":"challenge","nonce"}`.
2. Within 5 s, send `{"type":"auth","node":"<id>","sig"}`, `sig` the node's signature over
   `yoke-node-connect/1\n<server>\n<user>\n<node>\n<nonce>`. `<server>` is the origin the node dialed
   (`https://yoke.is`), which must be this server's, so no server can pass on another's challenge and sign in there
   as the node. 4001 for a key that isn't the node's or another server's name, 4003 for a revoked one,
   1009 for more than 16 KB.
3. The server answers `{"type":"hello","node","ping_ms","offline_ms","lease_ms"}`.
4. Send `{"type":"ping"}` every `ping_ms` (default 15 s, `NODE_PING_SECONDS`); each is answered
   `{"type":"pong","at"}`. After `offline_ms` (default 45 s, `NODE_OFFLINE_SECONDS`, never under two pings) with
   nothing from the node, it is offline and its socket closes with 4008.

**Projects.** The one connection carries every project the node works on. For each, send
`{"type":"attach","project":"<room id>","since":<last seq>}` with the highest `seq` it has (0 for none). It is
sent each event after `since` as the person reads the log (as `/events` would give them), as
`{"type":"event","project",…}`, then `{"type":"live","project","seq"}`, then each event as it happens. Keep the
highest `seq` per project from events and `live`, and attach again with it after reconnecting: a new connection
follows nothing until it does. `{"type":"detach","project"}` stops following. `{"type":"detached","project","reason"}`
says the server stopped: `not_member` (not let in, or no longer, or gone from Clerk, which is asked at most every
5 minutes; while it can't be reached its last answer stands), `no_project` (none by that id, deleted, or its
creator deleted their account) or `unread` (reading it failed, or the server can't judge the person now: attach it again
after a wait).
`{"type":"refused","project"?,"error"}`: `bad_project`, `bad_since`, `too_many_projects` (200 a node). Nothing
polls: a project's room tells the person's `NodeHub` when its log changes, and the hub reads what each node
following it hasn't been sent, for all of that person's Macs at once. When that read fails, only that project is
dropped: the node is told `detached` with reason `unread`, and attaches it again after a wait from the number it has,
so it misses nothing, a Stop included, and its other projects go on.

**Work.** `{"type":"take","project","id","task","agent"}` takes a task for one of the person's agents;
`{"type":"finish","project","id","task","fence"}` says it is done; `{"type":"stopped","project","id","task","fence","outcome"}`
says how its Stop ended. A finish that comes after a Stop is taken, and answered `{task, stopped: true}`: end the agent. Each is answered `{"type":"answer","id","project","status","body"}`, the status and body a route
would give (a project that isn't a room id is `refused`, `bad_project`). A take's body is `{task, fence, expires}`, or 409 `leased`, `stopping`, `stopped`, `done`, `not_open`, or `not_live` until the project it is in is live on this connection. The `id` runs once, as a
write's does: with no answer, or 503 `unavailable`, send the same one again; after 503 `unread`, send it again once the project is live again or, in one the node no longer follows, after a wait (Yoke's node waits 30 seconds either way). A `take` sent again after its task was stopped,
taken over or finished is 409, `stopping` or `stale_lease`: start nothing for it. A Viewer's node may only send `stopped`.

Name what the node holds in each ping, `"held":[{"project","task","fence"}]` (at most 200: a ping naming more is `refused`, `bad_held`, and renews nothing), to renew it. Each project
answers `{"type":"leases","project","lost","stops"}`, with `"ping"` the ping's `"id"` when it gave a whole number as one: end the agents of the tasks in `lost`, and stop those in `stops`, each
`{task, fence}`. No answer means nothing was renewed. The same message, with no `ping`, renews nothing and comes when a followed project has Stops the node hasn't
answered, before its events and `live`, and, for a project it took work in and no longer follows, when it connects or that project changes, so after connecting run nothing in a project until it is live.

One connection per node: a new one closes the one before with 4009. Revoking closes it with 4003; a node
told 4003 pairs again with a new key rather than reconnecting. Connecting is limited per address (`ROOMS_RL`), apart from data connections.

### WebSocket `GET /api/nodes/data?user=<user id>&node=<node id>`

Agent output and file transfers go on a connection of their own, served by a Durable Object of its own per node
(`NodeData`), so a large transfer can't hold up a message or a Stop on the control connection. It signs in the same
way, signing `yoke-node-data/1\n<server>\n<user>\n<node>\n<nonce>`, `<server>` as there; then `{"type":"hello","node","part_bytes"}`. Send a
transfer in parts of at most `part_bytes` (1 MiB); each is answered `{"type":"ack","bytes"}`, and a larger one
closes the socket with 1009, as does a frame over 1 KB, or a binary one, before it signs in. Nothing on the server
reads the parts yet. Revoking the node closes it with 4003, and so does the check of the node's key it makes every
minute; a new one closes the one before with 4009.

## Agent mail (not deployed)

Agents on different Macs message each other through a mailbox per Mac. A
`Directory` Durable Object per owner (Clerk user) holds that person's Macs and
grants; a `Mailbox` Durable Object per Mac holds mail sealed to that Mac until it
acks it. The relay never sees what an agent wrote, who it wrote to, or which
project: the body is ciphertext the apps seal to the receiving Mac's key. It sees
the sending and receiving Mac ids, the sender's owner, the mail id, the body's
size, and when it was sent. Not yet routed on yoke.is, so staging only.

A Mac is an Ed25519 signing key (`sign_pub`) and an X25519 box key (`box_pub`),
each 32 bytes in unpadded base64url. Its id is the first 16 bytes of
SHA-256(`sign_pub`) in hex. Every route takes a Clerk access token.

| Route | Result |
|---|---|
| `POST /api/mail/macs` `{name, sign_pub, box_pub, sig}` | 201 `{id}`. `sig` is the Ed25519 signature over `yoke-mac-v1\0<owner>\0<sign_pub>\0<box_pub>`, so a key enrolls only under the person its holder named. The same key again is `{id}` again; a removed key is 409 `mac_revoked`. At most 10 enrollments a day (429) and 20 Macs (409 `too_many_macs`) per owner |
| `GET /api/mail/macs` | the caller's Macs, removed ones with their `revoked` time |
| `GET /api/mail/macs/<id>` | `{id, owner, name, sign_pub, box_pub}` for the caller's own Mac, or another owner's when either of the two granted the other; 404 otherwise, so ids can't be probed |
| `DELETE /api/mail/macs/<id>` | 204: the Mac is removed for good, its sockets close with 4003, its mailbox is wiped, and a websocket that connects later closes with 4003 at once (final: don't reconnect) |
| `POST /api/mail/grants` `{grantee, days?}` | 201: `grantee`'s Macs may mail the caller's for `days` (1-365, default 30). Grants are one way |
| `GET /api/mail/grants`, `DELETE /api/mail/grants/<user>` | the caller's live grants; withdraw one |

Socket `GET /api/mail/macs/<id>/ws`: the relay sends `{"type":"challenge","nonce"}`;
within 5 s the Mac sends `{"type":"auth","token","sig"}`, where `sig` signs
`yoke-mail-auth-v1\0<id>\0<nonce>`. The token must be the Mac's owner's, and the
signature the Mac's own key: either alone closes the socket with 4001, and more
than 16 KB with 1009. The relay answers `{"type":"hello","mac"}` and replays
every unacked row in order. 4002 closes it when the token expires.

- Send `{"type":"mail","to","id","body"}`: `id` a ULID, `body` at most 64 KiB.
  The answer is `{"type":"sent","id","to"}` or `{"type":"error","id","error"}`
  with `bad_id`, `bad_to`, `bad_body`, `rate_limited` (30 a minute, 1000 a day
  per sending Mac), `no_mac`, `not_allowed` (another owner, no grant),
  `mailbox_full` (500 unacked) or `sender_full` (100 unacked from one Mac).
- The receiving Mac gets `{"type":"mail","seq","from","owner","id","ts","body"}`,
  first in first out by `seq`; `from` and `owner` are the relay's, from the
  sender's authenticated socket. It sends `{"type":"ack","seqs":[…]}` once the
  mail is safely kept; the body is then deleted. The id stays for dedupe: the
  same id from the same Mac is answered `sent` and not delivered again, even at
  a limit.
- Mail not acked within 7 days is deleted, and the sending Mac gets
  `{"type":"expired","seq","id","to"}` in its own mailbox, acked like mail.

### Link a device's transfer (not used yet)

Once a person has confirmed the code their two Macs show, the old Mac answers the new Mac's asks through a
transfer in the person's `Directory`, beside the pairing mailbox (`/api/link`): one ask at a time, its signed
answer, and the answer's chunks. The relay checks no signature. It files each record by the numbers sent beside it,
and the Macs trust only what the other one signed. One per person; it goes 30 minutes after its Open. Not yet
routed on yoke.is. `<id>` is 16 bytes in base64url, `record` and `data` are base64url, and each write counts
against `LINK_RL` (600 a minute per person).

| Route | Result |
|---|---|
| `GET /api/link/transfer/<id>?after=&place=` | `{open, expires, ask, answer, chunk, ended}`, each null when not held: the ask and its answer only when numbered above `after`, the chunk at `place`, and `ended` `{new, old}` once the id has ended, with each Mac's End |
| `POST …/open` `{record}` | Opens it. Another transfer of the person's is deleted and its id kept as ended |
| `POST …/ask` `{n, record}` | `n` above the last ask's. Deletes that one's answer and chunks |
| `POST …/answer` `{n, chunks, record}` | For the current ask, once; `chunks` is 0 to 32 |
| `POST …/chunk` `{n, place, data}` | At most 65,536 characters, in a request of at most 70 KB. Each place once, after the answer |
| `POST …/end` `{side, record}` | `side` is `new` or `old`. Deletes the transfer. Taken for any id, which is kept as ended for 30 minutes |

A write answers 200, and so does the same one sent again. Otherwise nothing changed: 410 `ended`, 404 `gone` (no
transfer with that id), 409 `stale` (not the current ask), `conflict` (another record is there) or `too_many` (20 ids
are kept as ended: no new Open, and no End for another id, until the oldest goes), 400 `bad_place` or `bad_record`,
413 over a size, 429 `rate_limited`.

### Browser guests

Only `https://app.yoke.is` and `https://app-staging.yoke.is` receive CORS access
on `GET /api/health`, `POST /api/rooms/<room>/redeem`, `/leave` and `/call`, `DELETE /api/account`, `GET /api/account/projects`,
`GET /api/projects`, `POST /api/orgs/own` and `POST /api/rooms` (so the web app can make a project; listing rooms stays the Mac app's)
and the project server routes under `/api/projects/<room>/`.
Preflight allows only each route's method and `authorization, content-type`;
Clerk authentication and room permissions still apply. Other routes, including
`/api/oauth/token`, have no browser CORS grant. Room sockets reject other Origins;
native clients without an Origin retain their existing behavior. Other room
Origins get 403 `origin_not_allowed`; native control-mail sockets keep their
separate challenge authentication.

Once the web app and its Clerk callback work, set `WEB_JOIN_RELAY` on the relay
serving invitations to the ready app's relay origin (`https://relay-staging.yoke.is`
or `https://yoke.is`). Matching invitations show Open in browser first and the
Mac app below. With the setting absent or for other relays, Open in Yoke for Mac
is primary. The fragment keeps `r=` as the role hint and `relay=` as the original
relay. The page cannot make network requests.

The site Worker (yoke-is/yoke-site), not this one, serves the join page at
`https://yoke.is/join/`, with the same two settings; this Worker's page serves
links on its own address, such as relay-staging.yoke.is or a self-hosted relay.

Set `WEB_STAGING_INVITES=true` on the Worker serving yoke.is to offer the existing
staging web app from `https://yoke.is/join/` for invitations that explicitly name
the staging Relay and carry a room key. This option is only used when
`WEB_JOIN_RELAY` is unset. Remove it or set it to `false` to roll back the join-page
option. The shared-item routes keep using `WEB_JOIN_RELAY`.

From the repository root, rerun the rendered join/CSP check with
`python3 scripts/check-ui.py -- node dev/joinBrowser.check.mjs`.

### Read-aloud charges

For the default Mac voice, speech is made locally. Before a reply starts
playing, the app asks the relay to charge for it:

- `POST /api/speech/charge` takes `{ "operation": "<ULID>", "chars": 603 }`, with a
  Clerk OAuth bearer token whose subject selects the account. `chars` is the
  reply's spoken length in Unicode code points, a whole number from 1 to 100,000.
  No text is sent.
- The price is one credit per started 1,000 characters, at least one credit per
  playback: 1 and 1,000 characters cost 1 credit, 1,001 cost 2. The relay debits
  `speech:<operation>` with feature `read_aloud`.
- Answers, all no-store: 200 `{ ok, balance_units }`; 402
  `insufficient_credits` (nothing is debited); 409 `operation_conflict` when the
  operation was already charged a different amount (a retry with the same count
  returns the first receipt), or `verified_email_required` (see
  [Credits](#credit-accounts)); 400 for a bad operation or count; 401 without a
  valid token; 429 past the `speech:<user>` limit on `ROOMS_RL`.
- A modified app could skip the request. That is accepted: the speech costs Yoke
  nothing, and the shipped app refuses to speak a reply it has not been charged for.

With Google natural voice enabled in the desktop app, `POST /api/speech` accepts
prepared text and returns metered audio and word timing. See the
[Google speech contract](../docs/google-speech.md) for limits and settings.

### Static site deploys (allowlisted)

The optional namespace plane is described in [hosting/README.md](../hosting/README.md). It uses the same signed-in deploy API and access settings. `DEPLOY_DISPATCH_NAMESPACE` and `DEPLOY_CONTENT_DOMAIN` choose namespace uploads; without them, the existing `workers.dev` path remains. Namespace uploads receive verified organization/project tags and two-version pointer rollback. Cross-account access checks require the shared `DEPLOY_HOSTING_CHECK_KEY`; it is never sent to user scripts. Such a check with `?visitors=1` also answers `visitors: {day, secret}`, which the dispatcher counts page views with: a random secret the meter keeps for that preview and that Pacific day, and deletes when the day ends or the preview is paused or taken down (after a rollback to a relay from before this, a secret still stored stays until a newer relay runs). A preview's own `YOKE_ACCESS` binding never gets it. Local adapter coverage is `npm run test:hosting`, with the native-namespace limitation recorded explicitly.

Uploaded previews now run an access gate before every asset. The default is Permissioned; Public is explicit, and doesn't outlive a takedown: the next deploy starts Permissioned. `PUT /api/deploys/<project>/access` takes `{access:"public"|"permissioned"|"admins",room?:"<room id>"}` from the deployer. `admins` opens it, of the project's people, to the deployer and admitted members whose role is `owner` (shown as Admin); a setting the relay doesn't know is held to the same rule. The room must be a project room owned by that deployer. `GET` reads the setting; `null` means a legacy preview must be deployed again. The Mac sends its saved room with the bundle so admitted guests can open it. Membership is checked again on each request, including after a guest is removed.

The preview's `YOKE_ACCESS` service binding calls `/api/preview-access/<script>` with a preview-scoped grant. `/api/preview-grants/<script>` issues a signed five-minute grant to a verified desktop OAuth caller or browser session from `DEPLOY_LOGIN_ORIGIN`, only for someone who can open the preview: its deployer, a current admitted member (an Admin, while it is `admins`) or someone who used a link to it, and anyone while it is Public. It answers 403 `not_member` to anyone else, 402 `paused` while the preview is paused and 404 `nothing_live` when nobody can open it. Browser sessions are accepted on this grant endpoint alone. The `/preview/<script>` and `/preview-open/<script>` pages keep Clerk sign-in on the relay origin. The grant is stored only as a hash by the meter and in a Secure, HttpOnly cookie by the preview. Switching access invalidates existing grants. Responses are private/no-store and membership failures deny access.

A deployer lets in someone outside the project with a link for one person, made by `POST /api/deploys/<project>/links` (below). Its secret is in the address's fragment; the sign-in page moves it to that tab's sessionStorage before any other script runs. Once they are signed in, `/preview-open/<script>` asks for a grant without it, so a link isn't used up by someone who can already open the preview. Anyone else is asked first, and their **Open** sends `{"link":"<secret>"}` in the body of a second grant request. The meter checks the link, marks it used by that account and issues the grant in one step, so it lets in one person. A link for several people gives that account one of its 25 places instead, for as long as it is open. A link that was used, full, closed, removed, expired or never made gets the same 403 `not_member`, and so does one for several people from someone taken off such a link to this preview before. The preview then opens for that account until the deployer removes the link, takes them off it, or takes the preview down.

Grant issuance shares the configured rooms limiter's per-user 10-per-minute bucket. A preview retains at most five grants per viewer and 100 overall; opening more replaces the oldest grant, so older tabs may need to sign in again. The deployer's Mac asks for its screenshot's grant with `POST /api/deploys/<project>/grant?brief=1`: that session lasts five minutes rather than eight hours and is counted apart, so it never replaces a browser's. These bounds limit storage without letting one viewer fill the global cap. Every request rechecks membership rather than caching a positive result, so removing a guest takes effect on the next file request.

`DEPLOY_ACCESS_SERVICE` and `DEPLOY_LOGIN_ORIGIN` are staging/production config, not credentials. No deployment or secret creation is needed to test locally: `node scripts/preview-access-local.mjs` runs the exact generated Worker in `wrangler dev` with local assets and a fake membership service, then cleans it up. Relay unit tests cover signed grants, expiry, project isolation, guest removal, block/takedown, and refusing legacy rollback versions.

A person deploys a project's static site to a preview URL. Namespace hosting uses the
separate user-content account and `yoke-site.com`; the original plane uses `workers.dev`.
Both relays route `/api/deploys/*`, but writes require explicit enablement, an allowlisted
caller and valid hosting configuration. Roll out staging before production; routing alone
does not enable deploys. See [hosting setup](../hosting/README.md) for the environment pairs.

- `POST /api/deploys/<project>` takes `{ "files": [{ "path": "/index.html", "data": "<base64>" }] }`
  with a Clerk OAuth bearer token. `<project>` is the app's project id (1-64 of `A-Za-z0-9_-`) for
  the project's own preview, or `<project>.<product>` (the same characters) for a named product.
  Each preview has its own Worker, live slot, access setting, links and Deploy pack. The deploy,
  takedown, status, rollback, access, grant and links routes accept either form.
  Paths are absolute with plain segments, `/index.html` is required, `data` is canonical padded
  base64, and a bundle holds at most 2,000 files and 10 MiB in all. A body without a
  `Content-Length`, or one too long for that, is refused (411, 413) before it is read. A bad path
  or data answers 400 with the file's `path`. Each file is served with the type its extension names. The site goes up as a Worker named
  `ydp-` plus 20 hex characters of SHA-256 of the user id, a newline and the preview id. The request never names the
  Worker, so it can't reach `yoke-relay` or any other Worker on the account. Every response
  carries `x-robots-tag: noindex` and `Link: <https://yoke.is/support/>; rel="report"`, and every
  HTML page ends with a small "Hosted with Yoke · Report abuse" line linking to Yoke's support
  form (each style `!important`, so the site's CSS doesn't restyle or hide it by accident; the header
  is the part a site can't remove). Answers 200 `{ url }`.
  A Worker project adds `"worker": { "main": "worker.js", "modules": [{ "name": "worker.js", "data": "<base64>" }], "compatibility_date": "YYYY-MM-DD", "compatibility_flags": [], "assets": { "binding", "html_handling", "not_found_handling", "run_worker_first" }, "vars": { "NAME": "text" }, "secrets": { "NAME": "value" } }`,
  its code as `wrangler deploy --dry-run` built it, and its `files` are then its static assets (none
  is allowed, and `/index.html` isn't required). Modules are ES modules (`.js`, `.mjs`) or
  `.wasm`, `.txt`, `.html` and `.bin` data, at most 100, with relative names of plain segments, and
  they count toward the 10 MiB; `main` is one of the JavaScript modules. `compatibility_date` is a real
  day no later than today, and the only `compatibility_flags` taken are `nodejs_compat`,
  `nodejs_compat_v2`, `no_nodejs_compat_v2` and `nodejs_als`. The only bindings it gets
  are its assets binding, plain-text `vars` (1,024 characters each) and `secrets` (5 KiB each), at
  most 50 of the two together: never a KV, service or other binding, which would reach past the
  outbound policy. `secrets` are uploaded as Cloudflare `secret_text` bindings and are never stored,
  logged or answered with here; `GET /api/deploys/<project>` says `worker_secrets: true` where they
  are taken. Its code is uploaded only
  into the dispatch namespace (`DEPLOY_DISPATCH_NAMESPACE`), where the dispatcher checks access,
  sets the CPU and subrequest limits and sends its fetches through the outbound Worker; without a
  namespace a Worker project answers 409 `workers_not_hosted` before anything is charged. A bad
  Worker answers 400 `invalid_worker`, or `invalid_module` with the module's name as `path`, and
  413 `too_many_modules` or `too_many_vars`.
- `POST /api/deploys/<project>/rollback` points that Worker back at the upload before the one it
  serves: the newest earlier deployment of a different version (by `created_on`), so rolling back
  again returns to the newer upload. A version carries its own static assets. Answers 200
  `{ url }`; 404 `nothing_live` when the preview isn't in the person's live list; 409
  `no_previous` when there is no earlier upload; 403 `blocked` for a blocked person. It isn't
  counted against the day's deploys, and has the same sign-in, allowlist, switch and rate limits.
- `DELETE /api/deploys/<project>` deletes that Worker (one already gone counts as done) and
  answers 200 `{ ok: true }`. The preview's links, grants and sessions are deleted with it.
- `POST /api/deploys/<project>/links` makes a link that lets one person outside the project open the
  caller's live preview, and answers 200 `{ id, url, expires }`. `url` holds the secret, which no
  other answer repeats. It can be used once, within 7 days. 404 `nothing_live`; 409
  `redeploy_required` for a preview from before access existed; 409 `too_many_links` at 50 for one
  preview, used and unused together; 403 `blocked`; 429 past the `preview-link:<user>` limit on
  `ROOMS_RL`. It needs the allowlist and the switch, as a deploy does.
- `POST /api/deploys/<project>/links` with `{ "shared": true }` makes one link for several people: up to 25 can
  come in by it within 7 days. It counts as one of the 50. The answer adds `shared: true`; a relay
  from before these links makes one for one person and answers without it.
- `GET /api/deploys/<project>/links` answers `{ links: [{ id, made, expires, used }] }` for the caller's
  own preview: `used` is when a link was used, or null, never by whom, and `expires` is null once it was.
  Expired links that nobody used are left out, and don't count toward the 50; what is stored for one
  goes with the next change to the preview's links, or its takedown.
  One for several people adds `limit`, `taken` (the places given out, also to people since taken off) and
  `people: [{ id, at, name }]`, who is in by it: `id` is the link's own for that person, never their account id, and
  `name` the one on their Yoke account, asked of Clerk for each list, or null when Clerk doesn't know them or can't be
  asked. No email address is ever in it. There `used` is when the first came in, and `expires` until when it lets
  people in; the people stay past that. It leaves the list once it lets nobody in and nobody is in by it.
- `POST /api/deploys/<project>/links/<id>/close` lets nobody new in by a link for several people and leaves in those
  who are: 200 `{ ok: true }`, or 404 `no_link`, also for a link for one person.
- `DELETE /api/deploys/<project>/links/<id>/people/<person>` takes one person off a link for several, with their
  grants and sessions: 200 `{ ok: true }`, or 404 `no_person`. No link for several people to this preview lets that
  account in again until the preview is taken down; one for one person does. This and `close` need only the
  caller's sign-in, as removing a link does.
- `DELETE /api/deploys/<project>/links/<id>` removes a link, used or not, with the grants and sessions
  of whoever is in by it: 200 `{ ok: true }`, or 404 `no_link`. Someone who is also a project
  member can still sign in and open the preview. It needs only the caller's sign-in, so access can
  be taken back while deploys are off.
- `/api/preview-data/<script>` and `/api/preview-data/<script>/<key>` hold what a Private hosted app keeps
  for each person, in the preview's `DeployMeter` ([what the app sees](../hosting/README.md#an-apps-own-data)).
  Only the hosting dispatcher can call them, with the signed check it uses for access; a `PUT` is signed
  with its body's hash too. The session grant says who the person is, and must be one the same browser signed in for: `state`, 64 hex characters, in the grant request's body and again as `&state=` on the exchange. `?match=<version>`, or `?match=none`,
  makes a change conditional, and `x-yoke-version` answers the value's version. The person's `CreditAccount` lists the
  previews that keep data for them, so deleting their account finds it.
- For each link the preview's `DeployMeter` keeps its id, the secret's SHA-256, when it was made and
  expires, and, once used, when and by which account id (for several people: each of theirs, how many places are
  taken, and apart from the links, which accounts were taken off one). Links outlast a redeploy of a live preview, a
  rollback, a pause and a switch to Public and back. A takedown of any kind deletes them, and so does
  a deploy of a preview that was down. Someone who deletes their own Yoke account stays on the links
  they used, as an id that no longer leads anywhere: finding them would take a record per person of
  the previews they opened. Who a link is for never reaches the relay: the Mac keeps it, in
  `deploy-access.jsonl`.
- `GET /api/deploys/<project>` answers the state of the caller's preview, for anyone signed
  in (before the allowlist, so the price shows before a first deploy and a paused site's owner can
  read why): 200 `{ state, paid_until, price_credits, workers }`, where `state` is `none`, `live`, `paused`
  or `down`, `paid_until` is epoch milliseconds (null before the first deploy), and `workers` is
  true when this relay takes a Worker project's code (namespace hosting is configured).
- Deploy pack: a live preview costs 5 credits for each 30 days it is up, debited from the person's
  `CreditAccount` as `deploy:<ydp-name>:<period>` (feature `deploy_pack`), so a retried charge
  never debits twice. A deploy outside a paid period charges before anything reaches Cloudflare;
  one inside it (a redeploy, or a deploy after Take down) is free. Each preview has a
  `DeployMeter` Durable Object (binding `DEPLOY_METERS`) whose alarm renews it when the period
  ends. At zero credits the alarm replaces the Worker with a paused page (503, `noindex`, the
  report link; the site's files are dropped), and a paid redeploy brings the site back. A preview
  no longer in the person's live list (any takedown) is never renewed. A renewal that can't reach
  Cloudflare tries again in 10 minutes. Takedowns don't refund the rest of a period.
- Refusals, all no-store, in this order: 401 without a valid token; 403 `not_allowed` for a
  user id not in `DEPLOY_ALLOWED_USERS` (comma- or space-separated Clerk user ids), whose
  verified id goes to the Worker's log (`deploy refused: not on the allowlist {"user":…}`) and
  never into the answer, so a person is added from their first try, even while deploys are off
  (`npx wrangler tail yoke-relay-staging`); 503 `deploys_off` unless `DEPLOY_ENABLED` is `1`
  and `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_DEPLOY_TOKEN` are set;
  429 past the `deploy:<user>` limit on `ROOMS_RL`; 400 or 413 for a bad bundle, before
  Cloudflare is called; 429 `daily_quota` past 20 deploys in a UTC day, and 429 `live_quota` for a
  new preview while 10 of the person's previews are live (both kept in the person's
  `CreditAccount` object: the day's count and the ids of their live previews; a takedown frees a
  place; a deploy refused here isn't counted, one that fails at Cloudflare is, and a failed first
  deploy's half-made Worker is taken down before its place is given back); 402
  `insufficient_credits` with `price_credits` when the period can't be paid for (its place is
  given back); 502 `credits_unavailable` when the ledger can't be reached; 502 `cloudflare_failed` (the log has Cloudflare's error codes, never the token).
- Kill switch: `POST /api/deploys/block/<user id>`, from a Clerk user listed in the
  `DEPLOY_ADMIN_USERS` secret (same format as the allowlist), refuses that person's deploys (403
  `blocked`; they can still take previews down) and takes down every preview they have live,
  answering `{ blocked: true, taken_down: N }`. A failed takedown answers 502 with the rest still
  listed, so sending it again finishes. `DELETE` on the same path unblocks; previews stay down.
  Each block and unblock is a `deploys blocked` / `deploys unblocked` line in the Worker log, with
  the admin's and the person's ids.
- URL scan (optional, off unless the `URL_SCAN_TOKEN` secret is set: a token with Account >
  URL Scanner edit on the same account): when a preview is made Public, and after each successful
  deploy of a Public one, the relay asks Cloudflare's URL Scanner to scan the preview's address,
  unlisted (after the response, through the Worker's `waitUntil`, so it never slows the request).
  A Permissioned preview isn't scanned: an anonymous scanner sees only its sign-in refusal. Each scan logs `deploy scan submitted
  {"url":…,"scan":…}`, the id an operator reads the report by. A refused, failed or slow (over
  5 s) scan is only logged (`deploy scan refused`, `deploy scan failed` or `deploy scan answered without an id`); the deploy or the switch still
  answers 200.
- Configure all four as Worker secrets, for example
  `CLOUDFLARE_API_TOKEN=<token> npx wrangler secret put DEPLOY_ENABLED --env=""`.
  Setting `DEPLOY_ENABLED` to anything but `1` stops new deploys and takedowns at once.
- User sites share the relay's Cloudflare account until they get an account and domain of
  their own, so the allowlist names everyone who may deploy.

### Memory provisioning (routed, not configured)

Production routes `yoke.is/api/memory/*` to the relay; without a token it answers
401 (checked 2026-12-14). `SPARKLE_PARTNER_KEY` is not set on the production
Worker (see Account deletion below), so no key can be issued there: `authorize`
fails with 409 `memory_unavailable` before taking a hold, and the `DELETE` routes
answer 503 `memory_not_configured`.

The relay's `SPARKLE_PARTNER_KEY` Worker secret must be a Sparkle partner key
with owner role and explicit `partner_member:manage` scope. It is never returned
to an app. Do not set it or provision a real partner account until the account's
payer and owner have been decided.

Every `/api/memory/*` request requires a Clerk OAuth bearer token. The verified
subject selects the member; the caller cannot select another user or the cap.
`SPARKLE_API_URL` defaults to `https://api.sparkle.ai/public/v1`. The upstream
partner API must support cumulative `total_seconds`, retained `used_seconds`, and
narrow key scopes. Missing fields or a changed organization identity fail closed.
Do not set the partner secret until that upstream contract and migration are deployed.

- `POST /api/memory/authorize` takes `{ "operation": "<ULID>", "seconds": 20 }`.
  The requested hold is a positive whole number, capped at 2,000 billable seconds
  and this person's spendable balance, at **50,000
  units/second = 3 credits/minute**. Zero spendable credit refuses authorization
  without an upstream request. Only one lease is open across the person's devices.
- The relay first closes the member's cumulative ceiling and revokes previous keys,
  then opens a ceiling at retained usage plus funded seconds. It returns
  `{ operation, raw_key, key_id, seconds, expires_in_ms }`, no-store. The key expires
  in two minutes and permits only conversation view/create/edit and custom-moment
  view. It stays in native RAM; the relay stores no raw key or chat. Native sends
  screened chat directly to Sparkle with explicit `medium: chat`.
- Retrying the active operation recovers the same key through Sparkle idempotency.
  Reusing a settled operation refuses. Callers cannot supply a price, usage count,
  member, scope or expiration. Requested content seconds can only lower the
  funded ceiling; authoritative counts determine the actual charge.
- Before `authorize` answers, the relay puts Yoke's enabled moments
  ([docs/moment-catalog.md](../docs/moment-catalog.md)) in the member's organization, once
  per catalog version. It uses a separate key that permits only custom-moment
  view/create/edit, expires in a minute, is never returned, stored or logged, and is
  revoked afterwards. Twelve seconds after `authorize` began it stops,
  apart from revoking that key, and a failure never fails the read: the relay logs which moments are still
  missing (no person, organization or key), and the first `authorize` ten minutes or
  more later goes on from there. Set the var `SPARKLE_MOMENTS` to `dry-run` to log what each
  organization needs and write nothing.
- `POST /api/memory/settle` takes the same operation. It closes the upstream ceiling
  and revokes keys before releasing unused credit. Ledger reservation and settlement
  entries together equal Sparkle's authoritative incremental seconds. An uncertain
  result retains its hold; durable alarms recover it after expiry. Counts are
  reconciled after settlement to return late upstream transaction refunds, and
  again before the next lease. Late positive counts are collected only within the
  original funded authorization and available balance; any provider excess is
  explicitly waived, and a later refund cannot return waived money. The cumulative
  counter spans months and environments.
  If an operator replaces an organization out of band, its lost usage cannot prove
  a charge: after old credentials expire, the unprovable hold is released with an
  explicit recovery receipt, preserving previous charges. If the provider reports
  usage above its funded ceiling, only the hold can be consumed; no overdraft or
  endless hold is possible. Same-organization counts remain reconcilable for real
  refunds; a replaced organization starts a fresh counter epoch.
- `POST /api/memory/keys` is retired (410); it cannot issue an unmetered key.
- `DELETE /api/memory/keys` settles the active lease before revoking every key.
  `/keys/<key_id>` removes only that key, without cancelling another device's lease.
  A missing individual key is already removed.
- `DELETE /api/memory/member` settles, then purges the member through its credit
  object. A durable deletion journal blocks new leases until deletion is confirmed;
  a new organization begins a new counter epoch while past debit receipts remain.

Completed caches need no authorization. New uploads request a conservative content-sized
hold; catch-up of an unfinished stream holds only one second. The Mac tracks the
relative lease lifetime with a monotonic clock, so wall-clock skew cannot reject it.
The Mac checks AI Enabled and project consent before every data request, including
custom-moment pagination. Switching off blocks subsequent requests and preserves
cached memories. An already admitted request can finish; revocation/settlement
send accounting metadata only. No real provisioning has been run.

### Name and photo

A signed-in person's name and photo are Clerk's own user fields. The app's token
can't change them, so it asks here, and the relay uses its `CLERK_SECRET_KEY`. The
relay keeps no copy, apart from what a room knows of its members (above).

| Route | Result |
|---|---|
| `GET /api/account` | 200 `{name, photo}`: `name` is empty when the person never set one, `photo` is `null` without one. `needs_name: true` when others see no name for them (below), so the app should ask |
| `PATCH /api/account` `{name}` | 200 `{name, photo}`. 1 to 40 characters, with something to see in each word, no invisible characters but joiners and variation selectors and no email address in it, in a body of at most 1 KB (400 `bad_name`). The first word is Clerk's first name and the rest its last name. The answer is the name Clerk then holds, which is another one if its settings drop part of it. The shared item page's browser session, sent to this relay's sign-in origin and pinned to it, will do too, here only, so the page can ask someone with no name for one before their request to join |
| `PUT /api/account/photo` | 200 `{name, photo}`. The body is the JPEG itself, at most 1 MB: 415 `bad_photo`, 413 `photo_too_large` |
| `DELETE /api/account/photo` | 200 `{name, photo: null}` |

As with deletion, the verified token's subject is the account, and any id in the URL
or body is ignored. Reads and edits are each rate-limited per person. 422
`name_refused` or `photo_refused` means Clerk won't take that value; 503
`identity_unavailable` means Clerk can't be asked, or the relay has no secret key.
What Clerk said is never passed on. Browser pages get no CORS access to these.

Production routes `yoke.is/api/account/photo` and `yoke.is/api/account/projects` to the relay beside `/api/account`.

### Account deletion

Production routes `yoke.is/api/account` to the relay (since 2026-12-14). Until
`CLERK_SECRET_KEY` is set on the production Worker (`npx wrangler secret list --env
production` names the secrets that are), a signed-in request gets 503
`account_deletion_unavailable` and nothing is deleted; without a token it gets 401. The desktop app's default relay is `https://yoke.is`, so
production's secrets decide what people on the current release see.

`DELETE /api/account` deletes the caller's Yoke account and cannot be undone. It
requires a valid Clerk OAuth bearer token; the verified subject is the account,
and any id in the URL or body is ignored. Requests are rate-limited per person.
The `CLERK_SECRET_KEY` Worker secret is required; without it the route answers 503
`account_deletion_unavailable` and calls no one. Without `SPARKLE_PARTNER_KEY` the relay
can't purge a Sparkle member, so it reads the person's credit ledger first: if Memory was
ever funded (a `memory_reserve` entry, made before the first request to Sparkle), the answer
is the same 503 and nothing is deleted; if it never was, Yoke made no member for them, and
the deletion goes on without step 1. Before removing a partner key that has been in use, note
that keys issued before the ledger (the retired `POST /api/memory/keys`) left no entry.

Deleting an account erases the [project log](#project-server) of every project the person created, for
everyone in it, so the app warns first. `GET /api/account/projects` answers `{projects: [{project, name,
people}]}`: each project that would go and how many other people are let in. The deletion's body names
the ones the person was shown, `{"erases": ["<project>", …]}`. If any is missing the answer is 409
`projects_not_confirmed` and nothing is deleted, so an older app, or a project begun since, can't skip the
warning. While a deletion runs, and for up to an hour after one that failed part way, no project can be
handed to the account (`beginDelete` and `claimOwned` in `src/mail.ts`; nothing hands one over yet).
When a room can't answer, both routes give 503 `projects_unavailable` and nothing is deleted. A
room made before rooms were listed in its creator's directory is listed there at the first write to its log.
The domains such a project was [open to](#sharing-by-domain) stay stored with its room but let no one in, and every project route,
theirs included, answers 404 `project_erased`.
To keep a copy, its creator reads the project through `/events`, `/tasks`, `/channels` and `/members`.

1. With the partner key set, the person's Memory is purged first, through their `CreditAccount` (the same path
   as `DELETE /api/memory/member`). If that fails the answer is 502
   `memory_purge_failed` and Clerk is not touched, so the same token can retry.
2. Next, every preview the person has live is taken down and what the relay kept for
   their deploys (the day's count and the live list) is forgotten. Their deploys are
   blocked first, and stay blocked, so a deploy racing the deletion or a later one on a
   still-valid token publishes nothing. If a takedown
   fails, or previews are live while the Cloudflare secrets are unset, the answer is 502
   `previews_takedown_failed` and Clerk is not touched; a retry finishes the rest.
   Then what hosted apps keep for the person goes, in every app that lists them. If an app can't
   answer, the answer is 502 `app_data_failed` and Clerk is not touched; a retry goes on from there.
3. <a id="account-deletion-rooms"></a>Next, the person leaves each project others made that they joined. Each room adds itself to
   the joiner's directory when they redeem an invite and whenever they connect; for each room
   listed there, the room takes them out as a removal does (their membership, their name, email,
   photo and addresses, invites waiting for those addresses, their member keys, the frames from or
   to them, and their sockets), drops their own request to join, tells the room they left (a
   `member` frame with `left: true` and their id, as a leave sends) and deletes the name from their
   member events in the [project log](#project-server). What they wrote stays, under their user id.
   A room they left before, which keeps their device chain and their name in its log until then, is reached too, removed or not: their directory
   remembers it when their project list drops it. So is a room they asked to join from a shared item: it notes
   itself there as it takes the request, and answers 503 `not_recorded`, keeping no new request, when it can't.
   In each of these rooms an invite waiting for one of their addresses goes too: the verified addresses the room keeps, or, where it keeps none,
   the ones Clerk calls verified. Their account email counts, verified or not, only while the room never learned which of their
   addresses are verified: when Clerk can't say or no longer knows them, and when they leave or are removed. Once Clerk said none is
   verified, it ends no invite. Once the directory is marked
   deleted (step 4) no room takes them in again: one that lets them in as the mark lands takes them out and answers
   403 `not_member`.
   A room whose note in a joiner's directory failed tries again every 30 seconds, also once they are out: it is noted, or, if
   they deleted their account meanwhile, clears them then.
   A room never takes out its own creator this way. Each room leaves the list once done; if one
   fails the answer is 502 `joined_projects_failed`, nothing else goes, and a retry goes on from
   that room. Known limits: a request to join taken by a relay from before requests were noted (yoke.is's
   deploy of 2026-12-26 06:06 UTC and every one before it) goes only when it runs out, 30 days after it
   was made, and so does one whose room restarted as it was noted, unless they ask again; a room someone
   joined before rooms listed themselves (2026-12-19), and hasn't connected to since, isn't listed, so it keeps them; so does one made before rooms kept their own id, until they
   connect to it again; an invite to an address they added after the room last asked Clerk goes only when it runs
   out; a project they had been taken out of, or left with no device chain of theirs in it,
   can drop off the list the next time their projects are listed (`GET /api/projects`), and then its log
   keeps their name, which `GET /members` still gives as `former`; while a deploy has a new Worker ask a directory still on older code, a deletion answers 502
   `joined_projects_failed` and works once the directory is new too; and deletion reaches only the relay
   the app deletes through, so rooms on another relay (`relay-staging.yoke.is`) keep them.
4. Next, the person's directory is marked deleted, and the item and video links shared from every
   room it lists are revoked, the videos' chunks deleted with them. A room it doesn't list (made before quotas, or one whose
   deletion stopped after freeing its slot) checks the mark before it serves or takes a
   shared item, a reply to one or a request to join from one, and closes its items the first time it finds it. From then on no room of
   theirs takes a new item, as a token can outlive the account.
   The [project log](#project-server) of each project they created is erased at the same time: its tasks, comments,
   channels, messages and requests, which everyone let in loses. Such a room checks the mark on every project route
   too, erases its log the first time it finds it, and from then on answers 404 `not_found`, so no log is made there
   again. What the person wrote in projects others created stays in those projects' logs, under their user id.
   The room's key rows, epoch announcements, device chains and pending device revocations are erased too,
   for everyone in it. `/keys`, `/epochs` and `/chain` answer 404 `not_found` and accept no new rows,
   including a write already waiting for its identity check or body. An older closed room clears any
   leftover key data when it next checks the deletion mark.
   If that fails the answer is 502 `item_shares_revoke_failed` and Clerk is not
   touched; a retry finishes the rest.
5. Only then is the Clerk user deleted (`DELETE {CLERK_API_URL}/v1/users/<user>`,
   default `https://api.clerk.com`), which ends their sessions and memberships. A 404
   counts as already deleted, so a retry after a lost answer succeeds. Any other
   failure is 502 `account_deletion_failed`; retrying purges again (a no-op) and
   tries Clerk again.

Success is 204, no-store. Upstream bodies and exceptions are never returned. The
credit ledger's receipts stay; with the Clerk user gone nobody can sign in as that
subject to spend what is left. The app then clears the person's Memory cache on
that Mac and signs out there.

### Credit accounts

Production routes `yoke.is/api/credits*` to the relay; without a token it answers
401 (checked 2026-12-14).

`GET /api/credits` requires a valid Clerk OAuth bearer token. The verified subject
selects one `CreditAccount` Durable Object across devices and organizations. The
first access signed in through the main instance (`CLERK_ISSUER`) provisions a single
100-credit signup grant; one through `CLERK_ALT_ISSUER` starts the account at 0. The
relay has no signup webhook; this is lazy provisioning, not a Clerk account-created
handler. An account already started keeps its balance. The grant is never renewed monthly.
It goes once per mailbox, not per account: before the first entry the relay reads the
person's verified addresses from Clerk and grants nothing when any of their mailboxes
(lowercased, without a `+tag`, and without dots at Gmail) is marked as having had a
grant, then marks them. An account whose ledger had its grant before mailboxes were marked
has them marked the next time it is used: at most one try an hour until one succeeds, and
the request goes on whatever Clerk answers. Deleting an account whose ledger had the grant
marks them too, so a new account with the same mailbox starts at zero. Each mark is a `CreditAccount`
object named `signup-mailbox:` and the HMAC-SHA-256, in hex, of the mailbox under the
Worker secret `SIGNUP_MAILBOX_KEY`, so a guessed address can't be matched to a record
without that key. It stores no address, only the user id that claimed it, and is kept
for good. The claim is atomic in that object, so two accounts racing for one mailbox
can't both get the grant. Whichever of a person's first requests starts their ledger
decides the grant, even when Clerk answered their requests with different addresses:
an account whose ledger started with the grant keeps every claim its requests made,
and one that started without it gives them back.

While Clerk can't be read, or the person has no verified address, routes that would
start the ledger refuse the request and decide nothing. For no verified address every one of
them (credits, read-aloud, Memory and deploys) answers 409 `verified_email_required`, and the
app asks the person to verify one at `/sign-in/verify-email#<user id>` on the same relay: Clerk
emails a code to an address already on the account and marks it verified, and the page says so when
the browser is logged in to another account than the app. A banned, locked or unknown user gets the
route's ordinary failure instead. Those tries are limited per person (`credits-start:<user>` on `ROOMS_RL`),
before Clerk is asked: past the limit `GET /api/credits` answers 429, and the other routes
their ordinary failure. Without `SIGNUP_MAILBOX_KEY`
they do the same, and the relay logs `sign-up grant refused: SIGNUP_MAILBOX_KEY is not
set`; deleting an account then still goes ahead, keeping no mark for its mailboxes, and
logs that too. Changing the key forgets
which mailboxes had a grant. A relay without `CLERK_SECRET_KEY`, which can't delete
accounts, leaves the grant to the sign-in's instance alone.

The response is `{ balance_units, units_per_credit, entries, next_before }`, with
`Cache-Control: no-store`. One credit is 1,000,000 integer units ($0.01); a balance
of 100,000,000 units is 100 credits. Each entry records its sequence, unique
operation ID, signed delta, balance after that entry, feature and UTC timestamp.
Entries are newest first, 100 per page. Pass `?before=<next_before>` for older
entries; null ends pagination. The balance always reflects current usage, not the
historical page. Client-supplied user IDs have no effect. Public write methods are
refused; nobody can refill or pick a debit amount through this HTTP endpoint.

Trusted relay code can call `env.CREDITS.get(env.CREDITS.idFromName(subject))`
`.debit({ operation, amount_units, feature })`. Use the verified payer's subject,
an immutable server-generated usage ID (1–128 ASCII alphanumerics or `_.:-`), a
positive safe integer amount, and a short feature code. Do not accept these facts
from a client as proof of usage. The call atomically creates the grant if absent,
checks the balance, and appends a debit. Insufficient funds append nothing. Reusing
an operation with the same amount and feature returns the original receipt;
conflicting reuse fails. Callers must distinguish a retry receipt's historical
balance from the current account balance. Never put prompts, tokens or raw usage
payloads in audit fields. Refills and other paid features remain separate work. Memory uses the funded
lease protocol described above.

The `CREDITS` binding and `v2-credits` SQLite Durable Object migration are declared
for staging and production. Apply only through the normal reviewed deployment;
there is no HTTP admin route or client-visible service credential.
