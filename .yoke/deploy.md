# How Yoke ships

Checked 2026-12-14 against main; the desktop upload steps were added 2026-12-16. Each claim names the file it comes from. This is guidance, not proof of what is live.

## Production targets

| Target | Where it runs | Defined in |
|---|---|---|
| Desktop app (macOS, Apple silicon only) | Signed, notarized DMG plus auto-update files on this repo's GitHub Releases | `scripts/release-local.sh`, `.github/workflows/release.yml`, `src-tauri/tauri.conf.json` |
| Relay | Cloudflare Worker: `relay-staging.yoke.is` (default env) and, in `env.production`, routes on `yoke.is` (`/api/rooms*`, `/api/orgs/*`, `/api/health`, `/join/*`) | `relay/wrangler.toml`, `relay/README.md` |
| yoke.is site | Cloudflare Worker serving static files, in the private repo yoke-is/yoke-site | that repo's `README.md` ("Deploy") and `.github/workflows/test.yml` |
| iPhone app | Not shipped. CI builds it unsigned for the simulator; "Signing and TestFlight upload come later" | `.github/workflows/ios.yml` |

## Release and deploy steps

**Desktop app** (`AGENTS.md` "Releasing", `scripts/release-local.sh`):
1. Merge a version-bump PR (version in `src-tauri/tauri.conf.json`). Release notes go in `docs/releases/vX.Y.Z.md`.
2. In a fresh clone of main, on a person's Mac: `APPLE_SIGNING_IDENTITY="Developer ID Application: …" scripts/release-local.sh --notes FILE`. This runs the release gate (`scripts/ci/release-gate.mjs`: docs, yoke.is Features page and changelog must cover the user-visible changes, or each gap gets `--waive KEY=REASON`). Then it builds, signs, notarizes and staples the app and DMG, and writes the update files.
   A release cut by an agent often runs with the Mac's screen locked, and the notarytool keychain profile can't be read then (the run stops at notarizing with "No Keychain password item found"). Notarize with an App Store Connect API key instead: leave `NOTARY_PROFILE` unset and set `APPLE_API_KEY`, `APPLE_API_ISSUER` and `APPLE_API_KEY_PATH` (a mode-600 `.p8` file) for that one run, as the `scripts/release-local.sh` header describes. Where the key is kept is in the release owner's notes, not in this repo.
3. The script prints the files to upload: the DMG (also uploaded as `Yoke.dmg`) and the updater files (`latest.json`, the `.app.tar.gz` and its `.sig`). Upload them to a draft, the way `release.yml` does, with the tag on the version-bump merge commit and the notes file as the body (as v0.1.23 was). From the fresh clone, with `V=X.Y.Z`, `SHA` the bump's merge commit, and `BUNDLE` the bundle folder the script printed:
   ```sh
   gh release create "v$V" -R yoke-is/yoke --draft --target "$SHA" --title "Yoke v$V" --notes-file "docs/releases/v$V.md"
   cp "$BUNDLE/dmg/Yoke_${V}_aarch64.dmg" /tmp/Yoke.dmg
   gh release upload "v$V" -R yoke-is/yoke "$BUNDLE/dmg/Yoke_${V}_aarch64.dmg" /tmp/Yoke.dmg "$BUNDLE"/updater/* --clobber
   gh release view "v$V" -R yoke-is/yoke --json assets -q '.assets[].name'
   ```
   The draft must list `Yoke.dmg`, `Yoke_X.Y.Z_aarch64.dmg`, `latest.json`, `Yoke_X.Y.Z_aarch64.app.tar.gz` and its `.sig`, and the uploaded `latest.json` must name version X.Y.Z and that archive. Publishing can't be undone, so a person approves it first; then `gh release edit "v$V" -R yoke-is/yoke --draft=false`. `…/releases/latest/download/latest.json` then serves the new version.
   Then free the work that waited on the release. Close its tracker task (`bd search "v$V"` finds it, titled like "Release vX.Y.Z"): every task with a `bd dep` on it becomes ready. A wait written only in words (a comment saying it waits for the release) frees nothing, so list the open tasks that name the version or wait on a release anywhere in their text or comments. Each is a candidate: read its wait and unblock it only if this release met it. The list can miss a wait worded another way, so an empty list isn't proof. From the tracker's folder:
   ```sh
   bd export | jq -r --arg v "$V" 'select(.status=="open" or .status=="blocked" or .status=="in_progress")
     | select([.title, .description, .notes, (.comments // [])[].text] | map(. // "") | join(" ")
       | test("(^|[^0-9.])v?" + ($v | gsub("[.]"; "[.]")) + "($|[^0-9]|[.][^0-9])|(wait|waits|waiting|until|after) (for |on )?(the )?(next |Mac |desktop |app )*release"; "i"))
     | "\(.id) [\(.status)] \(.title)"'
   ```
4. `.github/workflows/release.yml` can do the same build in CI on a `v*` tag or a manual run, and attaches it to a *draft* release. The last three tag-triggered runs show `cancelled` or no result (`gh run list -w release.yml`). Whether CI or the local build is the path in use: **unknown** from the repo alone. `AGENTS.md` says releases are cut locally.

**Relay** (`relay/README.md`, `relay/package.json`): `cd relay && npm ci && npm test && npm run typecheck`, then `npm run deploy:staging` (staging only) or `npx wrangler deploy --env production`. Several relay sections are marked "not deployed" in `relay/README.md` (agent mail, Memory provisioning, credit accounts). Which of those are live in production: **unknown**. Account deletion is routed in production (`yoke.is/api/account`, 401 without a token) but refuses with 503 until the production Worker has `SPARKLE_PARTNER_KEY` and `CLERK_SECRET_KEY`; on 2026-12-14 it had no secrets at all.

**yoke.is site** (yoke-site `.github/workflows/test.yml`): merging to that repo's main deploys it. The `Test` workflow runs the tests, then `wrangler deploy` (skipped if a newer main exists), then `ops/verify-live.mjs`. No build step. A manual `npx wrangler@4 deploy` with a Cloudflare API token also works (yoke-site `README.md`).

## Verify what's live

- Desktop: `gh release list -R yoke-is/yoke` (latest published release). The app checks `https://github.com/yoke-is/yoke/releases/latest/download/latest.json` (`src-tauri/tauri.conf.json`, `requireSignedVersion: true`). The download link `…/releases/latest/download/Yoke.dmg` moves only when a release is published, never for a draft (`release.yml` header).
- Relay: `GET https://yoke.is/api/health` and `https://relay-staging.yoke.is/api/health` return `{service: "yoke-relay", protocol}` (`relay/src/index.ts`). They report the protocol, not the deployed commit, so the deployed relay commit is **unknown**.
- Site: the `deploy` job of yoke-site's `Test` run for the merge commit (`gh run list -R yoke-is/yoke-site -w test.yml -b main`), whose last step checks the production files, and the page itself.

## Human actions required

- **Signing and notarization** (desktop): a Developer ID Application identity in the releaser's keychain, a notarization credential, and the updater signing key with its password (`scripts/release-local.sh` header). In CI these are secrets in the `release` environment (`release.yml` header).
- **Publishing a release** is irreversible and asks a person first (`AGENTS.md` "Releasing").
- **Relay production deploy**: Cloudflare credentials. The Clerk and APNs settings live in the Cloudflare dashboard, and `keep_vars = true` keeps them through a deploy (`relay/README.md`). The credits Durable Object migration is to be applied "only through the normal reviewed deployment" (`relay/README.md`).
- **Site deploy**: none beyond merging. The workflow holds the Cloudflare token as a repository secret (yoke-site `.github/workflows/test.yml`).
- **iPhone**: Apple team signing keys and TestFlight setup, not done yet (`ios.yml`).
