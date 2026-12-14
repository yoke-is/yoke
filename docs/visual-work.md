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

The app permits a private preview protocol rather than arbitrary HTTP frames. A one-use local wrapper permits only the requested page origin and contains no scripts or host APIs. Both frames omit same-origin, top-navigation, popup, download and device permissions. The remote page can make its normal resource requests, as a website does. No local material is proxied or uploaded. Guests see literal private-network addresses, `.local` names and localhost references as **Host only**. This is an address heuristic: other names, including private DNS names, can resolve differently on each Mac; Yoke does not relay a host server. Stop removes live frames and invalidates pending wrappers; Resume never reloads them automatically.

## Sketches

Draw on a canvas opens the existing editor inline in the conversation. Its normal drawing, text, undo and clear tools remain available. Add a note, then **Attach sketch** to stage one matching PNG and editable `.excalidraw` revision for the next message. Nothing is sent until the normal Send action. Once sent, the picture appears in the conversation and the related task’s Media.

**Keep draft** hides the editor without discarding it. Draft scene and note are kept per project as plain JSON under the app’s `sketches` folder and read again after restart. An attachment freezes one revision; edits made while its picture is exported remain a separate draft. Failed attachment or draft cleanup remains visible and retryable. The normal message log, cancellation and Stop rules apply to sending.

Attached pictures and editable scenes remain together under the app’s `sketches` folder. Their generated file identity distinguishes revisions. Text-only snippets, agent tickets and Memory exports carry a page reference or image notice instead of encoded picture bytes.

Generated attachment pairs are retained so earlier messages can still open their editable scene, following the existing screenshot attachment policy; removing a pending chip does not delete a source file.

## Repeat the browser check

Install the repo dependencies, start `npm run dev -- --host 127.0.0.1`, and run `scripts/slot.sh -- env PREVIEW_ORIGIN=http://127.0.0.1:5173 CHROME_PATH=/path/to/chrome SCREENSHOT_DIR=/private/tmp/visual-work node dev/visualWork.check.mjs`. The repo's Playwright dependency supplies `playwright-core`; install its matching Chromium and WebKit browsers before the run. The check uses the opt-in `/dev/mock.html?visual-work=1` fixture under the production CSP, never a desktop app window.
