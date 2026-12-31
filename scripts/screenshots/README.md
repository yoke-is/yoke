# Current app images

`App screenshots` runs on **every push to main**, including merge-queue merges.
It starts the browser dev mock, captures Chat, Board and Memory, then renders every
`DEMO_IDS` scene through the app's own `demo()` function in reduced-motion mode.
No desktop app or personal project data is used by the capture. Dependency install
and Chrome run in a read-only job with checkout credentials unpersisted. PRs
that touch the UI or capture tooling also run capture, without publishing.
The current app CSP is applied. Content assertions and dimensions fail the run
instead of publishing an empty view. The mock's displayed version comes from
package.json. The reserved, empty Memory map remains exactly as the app renders it.

Each run uploads `app-images-APP_SHA` (90-day retention), including a manifest
with the source commit, dirty-checkout flag, version, image dimensions and alt text. After a successful
capture the workflow publishes to **app-screenshots**, a generated-assets branch
whose root contains PNGs, manifest.json and an ownership marker. It never writes to
main, creates a release, changes branch protection or opens a bot PR. Only the separate publisher job on main receives `contents: write`; it runs
Python and git without npm, browsers or dependency lifecycle scripts; no new secret or cross-repo token
is needed. Publishing uses normal fast-forward pushes. Concurrent captures all
run (workflow-level concurrency could discard intermediate pending merges); an older result never replaces a newer source. A failed capture/publish leaves
the last successful images in place and a red workflow. Re-run the failed workflow
or run it manually to recover.

Consumers share these URLs (GitHub's raw CDN can cache them for a few minutes):

```
https://raw.githubusercontent.com/yoke-is/yoke/app-screenshots/chat.png
https://raw.githubusercontent.com/yoke-is/yoke/app-screenshots/board.png
https://raw.githubusercontent.com/yoke-is/yoke/app-screenshots/memory.png
https://raw.githubusercontent.com/yoke-is/yoke/app-screenshots/demo-agent-logos.png
https://raw.githubusercontent.com/yoke-is/yoke/app-screenshots/manifest.json
```

The README and yoke.is app tour use the same images. New docs can embed them
without copying binaries. These are current-app images with sample data, not
release-specific promises: versioned release visuals remain immutable. Keep a
new screenshot consumer behind the publisher's first successful run when landing
across repositories; merge the publisher, verify the raw URLs, then the consumer.

Local capture (headless Chrome only):

```sh
npm ci
npx playwright-core install chromium
python3 scripts/check-ui.py --timeout 180 -- node scripts/screenshots/capture.mjs /tmp/yoke-images
```

Set `CHROME` to a cached compatible Chrome executable if desired. On a shared Mac,
put `bash scripts/slot.sh --` before `node`. Inspect the output before publishing.
`publish.py` requires a clean capture and checkout whose manifest matches the current HEAD and refuses
an existing branch without its ownership marker. Historical generated image
commits remain on that branch; the source branch gets no recurring binary commits.

## Release feature captures

What's new can show a real capture of each feature above its bullet. For a release, give each
feature bullet (a new feature is never listed under Fixes, which need no picture) a `<!-- demo:ID -->`, add a scene for that ID to `release-scenes.mjs`, and run
from a clean checkout:

```sh
python3 scripts/check-ui.py -- node scripts/screenshots/release-features.mjs --version X.Y.Z
```

Pull requests that touch the UI run every scene (`--all --out DIR` instead of `--version`), so a renamed
label fails there instead of at the next release. To look at only the scenes you changed, pass
`--scenes ID[,ID] --out DIR` instead; run `--all` once before review. Each run first clears the
`.png` files in its `--out` folder. A scene that times out gets one more try in a fresh page; the
run ends by naming each scene that passed only on its second try, so the flake can be fixed.

It reads `docs/releases/vX.Y.Z.md`, refuses bullets with no ID or no scene, and replaces
`src/assets/whats-new/release/` with that release's images and `captures.json`, once every scene has passed. A capture shows
only in the release it was taken for; other releases keep their animated demos. Each scene's
`steps` (two or more) become the cards that walk through the picture, in What's new and enlarged: the script finds each
step's control and records where it is in the picture, and fails when it isn't there. `--notes` and
`--out` let you try it against a draft without touching the bundled folder.

The release email and the changelog publish these pictures, so `--version` fails when one shows a task or
epic id, a sample Mac's computer name (`studio-mini`) or an internal tool's name. `--all` and `--scenes` only
list those scenes. Change the scene's sample data or frame less of the window. Task and epic pills,
as on Board cards, are drawn without their id, so only ids in other text need this.

A scene that fails only in CI usually fails under load. `scene-repeat.mjs` runs one scene many
times at once on a slowed CPU, with no retry, and prints how many runs failed and each distinct
error with the runs it came from:

```sh
python3 scripts/check-ui.py --timeout 600 -- node scripts/screenshots/scene-repeat.mjs --scene ID --repeat 40 --parallel 4 --throttle 6
```
