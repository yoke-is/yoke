# User-project hosting

The relay keeps its existing preview path until `DEPLOY_DISPATCH_NAMESPACE` and `DEPLOY_CONTENT_DOMAIN` are configured. With them set, uploads go to one Workers for Platforms namespace. A flat `project--ydp-<id>.<domain>` address reaches the dispatcher, which checks current Public/Permissioned access before invoking user code.

## Local verification and its limit

From `relay/`, run `npm ci`, `npm test` and `npm run test:hosting`. The last command starts the production dispatcher, access-check signer/verifier and outbound policy in local Wrangler, with fake membership and a service-binding adapter for dispatch. It verifies routing, cookie exchange, credential stripping, limit arguments, egress denial, pause and takedown responses. It removes its temporary state and stops its own processes.

This adapter is explicit: **it does not prove Cloudflare's namespace isolation, CPU budget, subrequest enforcement or outbound interception**. Wrangler 4.173.1 refuses an actual dispatch namespace with `remote=false` before starting: `Dispatch Namespace bindings do not support local development.` Its supported development binding uses a remote namespace. A paid account and subscription must already exist; the setup helper below can create only the staging namespace. [Cloudflare local-development reference](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/reference/local-development/).

## Staging namespace setup and real-platform check

`node hosting/scripts/namespace.mjs --plan` prints the staging-only setup without credentials or network calls. With the hosting account injected, `--check` reads the existing namespace and `--apply` creates it only if missing, with `trusted_workers: false`. Neither command deletes or changes an existing namespace or touches production. An API that omits the existing namespace's trust flag is reported as requiring invocation verification, not assumed safe. [Cloudflare namespace API](https://developers.cloudflare.com/api/workers-for-platforms/dispatch-namespaces/methods/create/).

From the repository root:

```sh
CLOUDFLARE_ACCOUNT_ID=<hosting account id> \
CLOUDFLARE_API_TOKEN=<token> \
node hosting/scripts/namespace.mjs --check
```

Use the same two variables with `node hosting/scripts/staging-smoke.mjs --run /private/tmp/namespace-evidence.json` for a real platform test. It uploads uniquely named probe scripts into `yoke-user-staging`, deploys temporary dispatcher/outbound Workers, tests actual namespace invocation, credential stripping, untrusted request features, CPU termination, subrequest limits, egress denial and cache isolation when available, then deletes every probe and records cleanup. The temporary public endpoint requires a random test key. Its membership decision is explicitly simulated: this does not prove the real Clerk-to-relay sign-in flow. No production namespace, relay binding, DNS record or paid subscription is changed. The account must already have a `workers.dev` subdomain for the temporary endpoint; the probe does not complete account onboarding itself. Run only after the offline setup tests and local hosting check pass.

## Production configuration

User content uses the founder's `yoke-site.com` domain and a separate Cloudflare account. Supply that account through `CLOUDFLARE_ACCOUNT_ID` when deploying the hosting Workers; never inherit the relay account. Supply its token through `CLOUDFLARE_API_TOKEN`. No account ID or credential belongs in the repository. New previews default to Permissioned; Public requires an explicit owner action.

| Environment | Dispatch namespace | Content domain | `DEPLOY_HOST_SUFFIX` / `HOST_SUFFIX` | Relay origin |
| --- | --- | --- | --- | --- |
| Staging (default) | `yoke-user-staging` | `yoke-site.com` | `--staging` | `https://relay-staging.yoke.is` |
| Production (`--env production`) | `yoke-user-prod` | `yoke-site.com` | empty | `https://yoke.is` |

Staging uses flat labels such as `project--ydp-<id>--staging.yoke-site.com`, with its own Worker and outbound service. These fit the existing `*.yoke-site.com` certificate; nested staging wildcard TLS is not required. The production dispatcher rejects staging labels before its access check or namespace invocation, including when a missing staging route lets traffic fall through to production. The [more specific `*--staging.yoke-site.com/*` route](https://developers.cloudflare.com/workers/configuration/routing/routes/) must remain assigned to the staging dispatcher. These files configure routes but do not provision DNS or certificates. Staging's outbound policy blocks the entire `yoke-site.com` parent, including production previews.

Both environments share a registrable domain, so this is not a separate browser cookie boundary. The dispatcher's access cookie uses `__Host-`, but tenant JavaScript can still set parent-domain cookies for other tenant applications. Resolve the Public Suffix List and tenant-cookie policy before broadly enabling Public previews or Worker applications; this configuration change does not submit a PSL entry or enable hosting.

1. Configure the relay's `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_DEPLOY_TOKEN` for that hosting account, plus `DEPLOY_DISPATCH_NAMESPACE`, `DEPLOY_CONTENT_DOMAIN` and the matching `DEPLOY_HOST_SUFFIX`. Existing deploy enablement and user allowlisting remain required. The named staging namespace refuses a missing staging suffix before charging.
2. Use `hosting/wrangler.toml` and `hosting/outbound.toml` in that hosting account: default selects staging, `--env production` selects production. Their namespace, content domain, relay origin and routes are pinned as above. Provision proxied wildcard DNS and matching TLS before enabling the relay settings. `workers_dev=false` keeps dispatchers off default preview hostnames.
3. Set a random shared key of at least 32 characters as the dispatcher's `ACCESS_CHECK_KEY` secret and relay's `DEPLOY_HOSTING_CHECK_KEY` secret. Keep staging and production keys separate. No real key belongs in either TOML file.
4. Deploy the relay, outbound Worker and dispatcher through the normal reviewed process, then exercise a real namespace before opening it to users. No source changes are needed when supplying these settings.

The hosting account can be separate from the relay account: its access checks use HTTPS proofs bound to the request method, URL, grant hash and a 30-second time window. Service bindings are limited to one account; the dispatcher never needs a relay binding in the hosting account. User scripts receive only their assets binding, never the service-check key or Clerk credentials. The original preview path retains its same-account service check.

Changing accounts or planes does not migrate an existing live Worker. Take existing previews down before changing their hosting configuration, then deploy them again.

## Page views

With `POSTHOG_PROJECT_TOKEN` set as a secret on the dispatcher, it counts views of hosted pages in PostHog (`src/views.ts`). Without it, it sends nothing. Use the token of a PostHog project of its own, and set it with `npx wrangler secret put POSTHOG_PROJECT_TOKEN --config hosting/wrangler.toml`, adding `--env production` for production. Never use the token of a project that a website or an app also sends to: anyone can read it there and post made-up views straight to PostHog, past every limit here. Deploy the relay first: until it hands out the secrets below, nothing is counted. Setting it starts the sending at once, so do it last. Before that, turn on 'Discard client IP data' in the hosted pages' own project (not the website's), and check on a test Worker, with a server that echoes headers, that Cloudflare doesn't add the visitor's address to what the dispatcher sends.

Each page a person opens sends one `hosted_page_viewed` event with the preview's id (`page`), the Pacific day (as its first hour, never the moment) and a visitor's id: a keyed hash of their network address (an IPv6 one by its /64) and browser. The key is a random secret the relay makes for that preview and that day, answers with the access check and deletes when the day ends (`relay/src/visitorDay.ts`); Cloudflare's own backups of that storage last longer. So the same person has another id on another page and on another day. Unique visitors are counted per page and day: someone who comes on two days counts on each, someone whose network changes during the day counts again, and two people on one network with the same browser count once. Adding pages' visitors together counts someone once for each page they opened.

The event leaves out the page's address, path and project name, the referrer, the country and who is signed in. It isn't sent for a page's files, a frame (Safari before 16.4 doesn't say it is loading one, so there it is), a prefetch (nor when the person then opens that page without it loading again), a refused or failed visit, a bot or headless browser that says it is one, or for a visitor who sends Do Not Track or Global Privacy Control. A page that changes view without loading again counts once.

In a minute and Cloudflare location, about 60 views from one address count, 300 of one page, and 1,000 in all; the rest go uncounted. An office behind one address shares its 60. The shared limits hold down PostHog's bill, but a few addresses can use one up, and real views there then go uncounted: treat the counts as approximate. The limits are per location, so set a spending limit in PostHog as well.

## An app's own data

A Private app can keep data for each person who uses it, so it shows the same thing on a Mac and a phone. The person's Yoke sign-in, which already opens the page, says whose data it is: the app has no sign-in code and never names anyone. [examples/word-list](examples/word-list/index.html) is a whole app in one file.

The app's page calls these with `fetch`, on its own address:

| Request | Answer |
| --- | --- |
| `GET /__yoke/data/<key>` | 200 with the JSON value, or 404 `no_value` |
| `PUT /__yoke/data/<key>` with a JSON body | 200 `{ok: true}`; replaces the value |
| `DELETE /__yoke/data/<key>` | 200 `{ok: true}`, or 404 `no_value` |
| `GET /__yoke/data` | 200 `{entries: [{key, bytes, version, updated}]}` |
| `DELETE /__yoke/data` | 200 `{ok: true}`; deletes everything the app keeps for this person |

- **Keys** are 1 to 64 letters, digits, `.`, `_` and `-`, starting with a letter or digit.
- **Limits, per person and app:** 64 KB a value (413 `value_too_large`), 200 keys and 1 MB in all (409 `full`), and about 600 requests a minute from one browser session (429 `rate_limited`).
- **Two devices at once:** a `GET` or `PUT` of a key answers its version in `ETag`. Send it back as `If-Match` with a `PUT` or `DELETE`, or send `If-None-Match: *` with a `PUT` for a key that has no value yet. If another device changed it first the answer is 412 `changed`: read it again, redo the change and retry. Without either header the last write wins. Nothing is pushed to an open page, so read again when it comes back into view (`visibilitychange`).
- **Other refusals** are `{error}` too: 403 `sign_in_required` (link to `/__yoke/sign-in?return=<path>`, as below), 403 `private_only` while the app is Public, 403 `own_page_only`, 400 `invalid_key`, `invalid_json` or `invalid_version`, and 503 `paused` or `unavailable`.

**Signing in.** On `sign_in_required`, show a link to `/__yoke/sign-in?return=<path>` on the app's own address; don't go there by itself. It is needed when the 8-hour session ends, when the person has lost access, and when the app was opened with a link made elsewhere, such as Yoke's own Open button. Such a link opens the app as whoever made it. If that were enough to save data, someone could send a member their own link and read what the member then typed. So data needs a session this browser signed in for: `/__yoke/sign-in` leaves a random mark in the browser's cookie, and the relay is told only its hash, once with the sign-in and once when the browser comes back.

**Who can read it.** Yoke gives a person's data only to that person's own session, and gives the app's owner no way to list or read anyone else's. The app's code runs in that person's browser though, so it can send what it reads anywhere: people trust an app's owner with what they put in it. The relay keeps the data as plain text that Yoke could read, so it isn't a place for passwords or keys. A Worker app's server code can't call this; only its pages can. Previews on `workers.dev` don't have it.

**Neighbouring apps.** All hosted apps share one domain, and browsers send the session cookie with a request another hosted app's page makes. So the dispatcher refuses a request whose `Sec-Fetch-Site` is anything but `same-origin`, or whose `Origin` isn't the app's own, and a `PUT` or `DELETE` with no `Origin`. An older browser that sends neither header with a `GET` is answered; the browser itself keeps another page from reading that answer. It sends no CORS headers. The screenshot Yoke takes for a card can't read data, since other people may see the picture.

**When it goes.** Data stays through a new deploy, Roll back, a pause and a switch to Public and back. Someone who loses access can't reach theirs, and finds it again if they are let back in. After Take down it is kept 30 days, in case the app is deployed again, then deleted. Deleting a Yoke account deletes that person's data in every app at once. Cloudflare's own backups of the storage last longer.

## Wishes

While a Private app has wishes on, the line under each of its pages starts with **I wish…**, a link to a page of Yoke's own at `/__yoke/wish`. There, someone signed in writes up to 500 characters for the people who make the app, sends them, and can take any of theirs back. Once wishes are off again the link reads **Your wishes** and the page has no box. An app that never had them on answers 404. The owner's Yoke gets the words with a code in place of the person; the relay keeps who sent what ([design](../docs/superpowers/specs/2026-12-29-i-wish-design.md)).

**From inside the app.** An app with a text box of its own, such as a journal or a chat, can offer the page when someone writes "I wish": link to `/__yoke/wish#text=` followed by `encodeURIComponent(words)`. The page fills the box with them, and the person still presses Send. What is after the `#` goes to no server by itself. Open it as a page: it refuses to load in a frame.

Yoke's page calls these, and the app's own server code never sees them:

| Request | Answer |
| --- | --- |
| `POST /__yoke/wishes` with `{"id", "wish"}` | 201 `{"status": "kept"}`, or 200 for one this person sent before |
| `GET /__yoke/wishes` | 200 `{"open", "blocked", "wishes": [{"id", "at", "state", "wish"}]}`: this person's own. `state` is `kept`, `taken` once the owner's app has it, or `expired` when that didn't come for it in 30 days. The last two have no `wish`, as the relay no longer has the words |
| `DELETE /__yoke/wishes/<id>` | 204, or 404 `not_found`, also for someone else's |

- **Ids** are 16 to 32 lowercase hex characters, made by the page.
- **Limits:** 10 wishes in 24 hours for each person and app, counting those taken back (429 `too_many`), and 1,000 waiting for each app (409 `full`).
- **Other refusals** are `{error}`: 400 `invalid_wish`, 403 `own_page_only`, `sign_in_required`, `private_only` or `blocked`, 404 `wishes_off`, 409 `id_used`, 503 `paused` or `unavailable`. `blocked`, `wishes_off`, `full` and `too_many` refuse only a new wish, never a read or taking one back.
- The sign-in and the check for neighbouring apps are those of an app's own data, above. The app's code runs on the same address, so it could send a wish the person didn't press Send on, or read their earlier ones.

## Hourly totals

With `POSTHOG_HOURLY_TOKEN` set as a secret too, the dispatcher sends PostHog one `hosting_hour` event an hour: `pages` (web pages served), `refusals` (visits Yoke turned away, a paused page's included) and `errors` (answers of 500 and up, the page's own included). Page files, redirects and a page's own 'not found' are none of them. Nor is the wish page, or what a page asks of its app's own data or wishes (above), unless the app is paused (a refusal) or the call fails with 500 and up (an error). It holds nothing about a page or a visitor. `relay/README.md`, 'Hourly totals', says how they are gathered. The two secrets are apart so that each kind can go to its own PostHog project.

## Isolation, versions and cleanup

Each invocation sets a CPU budget of 50 ms and 50 subrequests; operator variables can select positive values up to 1,000. The dispatcher supplies the verified tenant to the outbound Worker. The policy refuses Yoke, Clerk and Sparkle hosts, numeric destinations and local/metadata names, and does not follow redirects around the check. Bindings bypass outbound interception, so the upload API supplies no privileged user bindings: a Worker project's own code (`relay/README.md`, `POST /api/deploys/<project>`) gets only its assets binding and plain-text variables, and goes only into the namespace. [Cloudflare custom limits](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/custom-limits/), [outbound controls](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/outbound-workers/).

Uploads get opaque organization and project tags derived from server-verified ownership, allowing bulk takedown by tag. Namespace scripts are immutable uploads with random version suffixes. The meter retains current and previous pointers; Roll back swaps them because namespace Workers have no deployment-version API. A third upload deletes the retired version. Failed deletion stays listed for later takedown. Account deletion, blocking and Take down remove every listed version. A preview that cannot renew loses its files and returns a paused response.

The meter resolves access and the selected version together, so a sharing change cannot authorize one build and then route to another. Membership checks fail closed and have bounded provider deadlines. Namespace scripts have no direct public route: the dispatcher supplies access checks and report-abuse headers for every response.
