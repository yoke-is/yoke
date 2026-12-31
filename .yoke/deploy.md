# How Yoke ships

Checked 2026-12-19 against main, and the yoke.is site's route on 2026-12-22. Each claim names the file it comes from. This is guidance, not proof of what is live.

## Production targets

| Target | Where it runs | Defined in |
|---|---|---|
| Desktop app (macOS, Apple silicon only) | Signed, notarized DMG plus auto-update files on this repo's GitHub Releases | `scripts/release-local.sh`, `.github/workflows/release.yml`, `src-tauri/tauri.conf.json` |
| Relay | Cloudflare Worker: `relay-staging.yoke.is` (default env) and, in `env.production`, the routes on `yoke.is` that the file lists. Released Mac apps use `https://yoke.is` (`DEFAULT_RELAY` in `src-tauri/src/relay.rs`) | `relay/wrangler.toml`, `relay/README.md` |
| yoke.is site | Cloudflare Worker serving static files. The site is the public repo yoke-is/yoke-website; the private repo yoke-is/yoke-site deploys it | yoke-website's `.github/workflows/test.yml`, yoke-site's `.github/workflows/deploy.yml` |
| iPhone app | TestFlight, internal testing only: `testflight.yml`, run by hand from main, signs and uploads it. On a PR, CI builds it for the simulator, signed ad hoc with no certificate, and for a device, signed the way `testflight.yml` does up to Apple's part, with no secret | `.github/workflows/testflight.yml`, `.github/workflows/ios.yml` |

## Release and deploy steps

**Desktop app** (`AGENTS.md` "Releasing", `scripts/release-local.sh`):
1. Merge a version-bump PR (version in `src-tauri/tauri.conf.json`). Release notes go in `docs/releases/vX.Y.Z.md`.
2. In a fresh clone of main, on a person's Mac: `APPLE_SIGNING_IDENTITY="Developer ID Application: …" scripts/release-local.sh --notes FILE`. This runs the release gate (`scripts/ci/release-gate.mjs`: docs, yoke.is Features page and changelog must cover the user-visible changes, or each gap gets `--waive KEY=REASON`). Then it builds, signs, notarizes and staples the app and DMG, and writes the update files.
   A release cut by an agent often runs with the Mac's screen locked, and the notarytool keychain profile can't be read then. With no terminal attached, the script stops before building unless `NOTARY_PROFILE` names a profile. Notarize with an App Store Connect API key instead: leave `NOTARY_PROFILE` unset and set `APPLE_API_KEY`, `APPLE_API_ISSUER` and `APPLE_API_KEY_PATH` (a mode-600 `.p8` file) for that one run, as the `scripts/release-local.sh` header describes. Where the key is kept is in the release owner's notes, not in this repo.
3. When it finishes, the script prints the publish steps with the version, the commit and the files filled in. Run them from the same clone: create a draft release with the notes as its body, upload the DMG (also as `Yoke.dmg`) and the update files (`latest.json`, the `.app.tar.gz` and its `.sig`), check the assets, export the release's visuals in a yoke-website PR, merge it and start yoke-site's Deploy for it, then publish (the printed command does nothing until yoke.is serves that export). The draft's `--target` is the commit that was built (`git rev-parse HEAD` in that clone), even when main has moved past the version bump, so the tag matches the build and the next release's gate counts from the right place. Before publishing, check that the uploaded `latest.json` names the new version and its archive: `gh release download vX.Y.Z -R yoke-is/yoke -p latest.json -O - | jq '.version, .platforms["darwin-aarch64"].url'`. Publishing can't be undone. It needs no person's approval once the release gate and review pass, unless any task in it is `risk:very-high` (`AGENTS.md` "Releasing"). `…/releases/latest/download/latest.json` then serves the new version.
   Then free the work that waited on the release. Close its tracker task (`bd search "v$V"` finds it, titled like "Release vX.Y.Z"): every task with a `bd dep` on it becomes ready. A wait written only in words (a comment saying it waits for the release) frees nothing, so list the open tasks that name the version or a next, Mac, desktop or app release anywhere in their text or comments. Each is a candidate: read its wait and unblock it only if this release met it. The list can miss a wait worded another way, so an empty list isn't proof. From the tracker's folder:
   ```sh
   V=X.Y.Z  # the version just published
   bd export | jq -r --arg v "$V" 'select(.status=="open" or .status=="blocked" or .status=="in_progress")
     | select([.title, .description, .notes, (.comments // [])[].text] | map(. // "") | join(" ")
       | test("(^|[^0-9.])v?" + ($v | gsub("[.]"; "[.]")) + "($|[^0-9.]|[.]($|[^0-9]))|(next|Mac|desktop|app) release"; "i"))
     | "\(.id) [\(.status)] \(.title)"'
   ```
4. `.github/workflows/release.yml` can do the same build in CI when started by hand; started from a `v*` tag, it attaches the build to that tag's *draft* release. A tag alone starts no run. The local build is the path in use (`AGENTS.md`).

**Web app** (`web/wrangler.toml`): app-staging.yoke.is deploys itself on merge (`.github/workflows/web-staging.yml`). app.yoke.is is deployed by hand. It can be undone, so whether to ask first follows the current Autonomy policy (`AGENTS.md`, "Before you ask a person"):

1. Pick the commit. The web app calls the relay, so the relay live on yoke.is must have what it calls: `curl -s https://yoke.is/api/health` names the relay's commit. Deploy that same commit of the web app, or deploy the relay first when a newer one is wanted.
2. Check that commit out in a clean worktree, with the dependencies of the root and of `relay/` installed.
3. `./relay/node_modules/.bin/wrangler deployments list --env production --config web/wrangler.toml` ends with the version live now. Keep its id for the way back.
4. `npm run deploy:web:production` builds, deploys and stamps the commit, which `GET https://app.yoke.is/health.json` then returns as `commit`.
5. Open https://app.yoke.is, sign in, and join a project as a Viewer.

The way back is `./relay/node_modules/.bin/wrangler rollback VERSION_ID --env production --config web/wrangler.toml`. `.github/workflows/web-live-health.yml` checks every day and opens an issue once a merged change to the web app has waited more than 2 days (`node scripts/ci/web-live.mjs` runs the same check here).

**Relay** (`relay/README.md`, `relay/package.json`): `cd relay && npm ci && npm test && npm run typecheck`, then `npm run deploy:staging` (staging only) or `npm run deploy:production`. Both stop before deploying when a Worker secret that `relay/secrets.json` requires on that relay isn't set, and stamp the Worker with the commit, which `GET /api/health` returns as `commit`. Before a production deploy, `npm run check:production-access` says whether this Mac and folder can reach the production Worker. `npm run check:release-compat`, given the commit `/api/health` reports, lists the relay changes since that deploy that the newest release may not work with. Deploy the relay before an app release that needs a new route. Agent mail is marked "not deployed" in `relay/README.md` and has no production route. Account deletion is routed, but answers 503 until the production Worker has both `SPARKLE_PARTNER_KEY` and `CLERK_SECRET_KEY`. Each Worker also needs `SIGNUP_MAILBOX_KEY` (a long random string, kept for good: `npx wrangler secret put SIGNUP_MAILBOX_KEY --env=""` for staging, and `--env production`), set before deploying a relay that names mailbox sign-up records by it: without it no new account's credits start. `npx wrangler secret list --env production`, run in `relay/`, names the secrets that are set, never their values.

Build the relay's redactor before you read the deploy token: `npm run build:redact` in `relay/`, then the deploy with `--ignore-scripts`, which skips its own run of that Rust build. The build then neither sees the token nor waits for a build slot while the token is open.

**yoke.is site** (yoke-website `.github/workflows/test.yml`, yoke-site `.github/workflows/deploy.yml`): a change is a PR on yoke-website. Merging it deploys nothing: once yoke-website's `Test` run has passed on main's tip, start yoke-site's `Deploy` with that tip's full sha, `sha="$(gh api repos/yoke-is/yoke-website/commits/main -q .sha)" && [ -n "$sha" ] && gh workflow run deploy.yml -R yoke-is/yoke-site -f sha="$sha"`. It refuses a commit that isn't main's tip or hasn't passed its tests there, then applies the database migrations, deploys, and checks the production files. No build step.

## Verify what's live

- Web app, after every deploy of app.yoke.is: `node dev/webInvite.check.mjs --live`, from a checkout of the deployed commit with `npm ci` and `npx playwright-core install chromium webkit` done. In Chromium and WebKit it opens the page, then follows a made-up invite from yoke.is and checks it is still there after a sign-in that finishes, one that doesn't, and Back. It signs in nowhere: the sign-in and the relay's part are answered inside the browser. Exit 0 and "14 of 14 passed on the live app.yoke.is" is a pass. On a failure, the lines starting `FAIL` say what broke.
- Desktop: `gh release list -R yoke-is/yoke` (latest published release). The app checks `https://github.com/yoke-is/yoke/releases/latest/download/latest.json` (`src-tauri/tauri.conf.json`, `requireSignedVersion: true`). The download link `…/releases/latest/download/Yoke.dmg` moves only when a release is published, never for a draft (`release.yml` header).
- Web app: `GET https://app.yoke.is/health.json` returns `{service: "yoke-web", commit}`, the commit it was deployed from (`web/worker.mjs`).
- Relay: `GET https://yoke.is/api/health` and `https://relay-staging.yoke.is/api/health` return `{service: "yoke-relay", protocol, commit}` (`relay/src/index.ts`). `commit` is the commit the deployed relay was built from, or null when the deploy wasn't stamped with one (both deploy scripts stamp it).
- Site: `https://yoke.is/deployed-sha.txt` is the yoke-website commit yoke.is serves; the release gate reads the docs and Features page at that commit. Also yoke-site's `Deploy` run for the yoke-website commit (`gh run list -R yoke-is/yoke-site -w deploy.yml`), whose last step checks the production files, and the page itself.

## Human actions required

- **Signing and notarization** (desktop): a Developer ID Application identity in the releaser's keychain, a notarization credential, and the updater signing key with its password (`scripts/release-local.sh` header). In CI these are secrets in the `release` environment (`release.yml` header).
- **Publishing a very-high-risk release** asks a person first; any other goes out once the release gate and review pass (`AGENTS.md` "Releasing").
- **Relay production deploy**: Cloudflare credentials. The Clerk and APNs settings live in the Cloudflare dashboard, and `keep_vars = true` keeps them through a deploy (`relay/README.md`). The credits Durable Object migration is to be applied "only through the normal reviewed deployment" (`relay/README.md`).
- **Site deploy**: starting yoke-site's `Deploy` by hand after the merge, with an account that can run its workflows. The workflow holds the Cloudflare token as a repository secret (yoke-site `.github/workflows/deploy.yml`).
- **iPhone**: an App Store Connect API key, the Apple team id and the tester's Apple ID, as secrets of the `ios-release` environment (the header of `testflight.yml` names them).
