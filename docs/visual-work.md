# See the work and respond in place

The visual design study in [PR #326](https://github.com/yoke-is/yoke/pull/326) is the baseline: show the actual choices, keep pages and pictures beside their conversation, and collect the same media above a task’s chat mentions. Images keep their existing shared viewer. Task media links back to its source conversation.

## Pages

An agent can include an explicit `preview` fence in its reply and the task comment:

````markdown
```preview
{"id":"landing-page","url":"http://localhost:3000/","title":"Landing page","revision":"r1","capturedAt":"2026-12-13T12:00:00Z"}
```
````

An optional `snapshot` is an embedded PNG, JPEG, GIF or WebP data URL, within the same 6 MiB encoded limit as chat images. It is a supplied still, never evidence that the server is currently running. A reported capture time and revision label identify that still. Without a supplied picture the card says so. Ordinary links keep their existing behavior.

The card names the origin before connecting. **Load live page** requests that page only when the person presses it. **Reload** requests a fresh view; **Snapshot** closes the live frame and returns to the still. Expand opens the same card at full size, with Close returning to its original place. A page can refuse embedding or redirect elsewhere; Open externally remains available. A loaded frame is not a verified successful page response.

The app permits a private preview protocol rather than arbitrary HTTP frames. A one-use local wrapper permits only the requested page origin and contains no scripts or host APIs. Both frames omit same-origin, top-navigation, popup, download and device permissions. The remote page can make its normal resource requests, as a website does. No local material is proxied or uploaded. People invited to the project see literal private-network addresses, `.local` names and localhost references as **Host only**. This is an address heuristic: other names, including private DNS names, can resolve differently on each Mac; Yoke does not relay a host server. Stop removes live frames and invalidates pending wrappers; Resume never reloads them automatically.

On a host-only page card in a project on this Mac, **Deploy preview** opens the built-preview settings: the folder to publish, current access and price. **Deploy and share** uses the same filtered static-site deployment as the Deploy tab, then records its stable address in the sealed project thread. A failed share can be retried without redeploying. No upload or share happens merely because a card is shown.

The published address replaces matching cards in chat and task Media, including after reload; the original dev-server reference remains in the stored conversation. New previews stay Permissioned; existing previews keep their current access. Invited people can Load live page or Open externally, where Permissioned previews can require browser sign-in. A published build is not hot reload: newer source changes need another build and deploy. No dev-server traffic is tunneled. Stop or closing the publishing dialog prevents late sharing after an upload finishes.

## Sketches

Draw on a canvas opens the existing editor inline in the conversation. Its normal drawing, text, undo and clear tools remain available. Add a note, then **Attach sketch** to stage one matching PNG and editable `.excalidraw` revision for the next message. Nothing is sent until the normal Send action. Once sent, the picture appears in the conversation and the related task’s Media.

**Keep draft** hides the editor without discarding it. Draft scene and note are kept per project as plain JSON under the app’s `sketches` folder and read again after restart. An attachment freezes one revision; edits made while its picture is exported remain a separate draft. Failed attachment or draft cleanup remains visible and retryable. The normal message log, cancellation and Stop rules apply to sending.

Attached pictures and editable scenes remain together under the app’s `sketches` folder. Their generated file identity distinguishes revisions. Text-only snippets, agent tickets and Memory exports carry a page reference or image notice instead of encoded picture bytes.

Generated attachment pairs are retained so earlier messages can still open their editable scene, following the existing screenshot attachment policy; removing a pending chip does not delete a source file.

## Share a selection to X

To enable sharing a selection to X in a build, set `YOKE_X_CLIENT_ID` to the public OAuth 2.0 Native App client ID at compile time. Register `http://127.0.0.1:18493/callback` in the X Developer Console and enable read and write access. The X developer app needs API access for uploading media and creating posts. No client secret is required. A local development run can read the same public ID from its environment.

Sign in to Yoke, connect X under **Settings → Social accounts**, then open Share on a selection and select your connected account. **Send** posts the current image with the text you wrote. Use **Undo** in Share to remove a confirmed post.

## Repeat the browser check

For publishing a built preview, record the actual native thread post and isolated wrapper, then replay them under the production CSP with host, Viewer and Collaborator windows. The HTTPS demo is intercepted locally; the check does not make a paid deployment:

```sh
fixture_dir=$(mktemp -d)
(cd src-tauri && YOKE_PUBLISHED_PREVIEW_FIXTURE="$fixture_dir/post.json" \
  YOKE_PREVIEW_FIXTURE="$fixture_dir/wrapper.json" YOKE_PREVIEW_TEST_URL=https://built.example.test/ \
  ../scripts/cargo-slot.sh test --features dev-tools,update-e2e --lib page_)
PUBLICATION_FIXTURE="$fixture_dir/post.json" PREVIEW_FIXTURE="$fixture_dir/wrapper.json" \
  SCREENSHOT_DIR="$fixture_dir/shots" scripts/slot.sh -- \
  python3 scripts/check-ui.py --timeout 240 -- node dev/guestPreviewDeploy.check.mjs
```

The check needs two browsers and a Rust toolchain. After `npm ci`, install the Chromium and WebKit builds that the repo's pinned `playwright-core` expects with `npx playwright-core install chromium webkit`. Leave `CHROME_PATH` unset to use that Chromium, or set it to another Chrome. Rust stable records the wrapper fixture.

`scripts/check-ui.py` starts its own Vite server on a free port and stops it afterwards, so the check never depends on a server that is already running. Inside that run, the Rust test `protocol_response_is_scoped_single_use_and_refused_while_stopped` records the preview protocol's responses for the same origin, and the browser check replays them. Build the Rust tests first, so the build doesn't count against the check's deadline:

```sh
(cd src-tauri && ../scripts/cargo-slot.sh test --features dev-tools,update-e2e --lib --no-run)
python3 scripts/check-ui.py --timeout 600 -- sh -c '
set -e
origin=${YOKE_MOCK_URL%/dev/mock.html}
out=$(mktemp -d)
(cd src-tauri && YOKE_PREVIEW_TEST_URL="$origin/dev/visualWorkPage.html" YOKE_PREVIEW_FIXTURE="$out/fixture.json" \
  ../scripts/cargo-slot.sh test --features dev-tools,update-e2e --lib page_preview::tests::protocol_response)
PREVIEW_ORIGIN="$origin" PREVIEW_FIXTURE="$out/fixture.json" SCREENSHOT_DIR="$out" \
  scripts/slot.sh -- node dev/visualWork.check.mjs
echo "Screenshots: $out"'
```

The check opens the opt-in `/dev/mock.html?visual-work=1` fixture under the production CSP in headless Chromium and WebKit. It never opens a desktop app window.
