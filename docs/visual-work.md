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

The app permits a private preview protocol rather than arbitrary HTTP frames. A one-use local wrapper permits only the requested page origin and contains no scripts or host APIs. Both frames omit same-origin, top-navigation, popup, download and device permissions. The remote page can make its normal resource requests, as a website does. No local material is proxied or uploaded. People invited to the project see literal private-network addresses, `.local` names and localhost references as **Owner only**. This is an address heuristic: other names, including private DNS names, can resolve differently on each Mac; Yoke does not relay a host server. Stop removes live frames and invalidates pending wrappers; Resume never reloads them automatically.

On an Owner-only page card in a project on this Mac, **Deploy preview** opens the built-preview settings: the folder to publish, current access and price. **Deploy and share** uses the same filtered static-site deployment as the Ship tab, then records its stable address in the sealed project thread. A failed share can be retried without redeploying. No upload or share happens merely because a card is shown.

The published address replaces matching cards in chat and task Media, including after reload; the original dev-server reference remains in the stored conversation. New previews stay Permissioned; existing previews keep their current access. Invited people can Load live page or Open externally, where Permissioned previews can require browser sign-in. A published build is not hot reload: newer source changes need another build and deploy. No dev-server traffic is tunneled. Stop or closing the publishing dialog prevents late sharing after an upload finishes.

## Latest pictures

The pictures button at the top of the Agents panel opens **Latest pictures**: the newest picture each agent saved of what it is building, newest first, on this Mac and your other Macs. It looks for newer ones every 15 seconds while it is open. Glance at it now and then to catch work going the wrong way before it is finished.

- Press a picture to see it large.
- Press the agent's name for its details, or its task to open the task.
- **Write to** an agent opens its live view, where a line you type goes straight to it.

Agents save a picture when there is first something to see, after each visible change, and at least every few minutes while the work moves on. Each agent has one picture, which the next replaces. Under the list, Yoke names the agents at work that have none: work with nothing to see, such as a fix behind the scenes, has no picture. In a project shared with you, an Admin the owner let in has the same button and sees the pictures of the project's own agents, without **Write to**. They come from the owner's Yoke, so it has to be open and online. Team leads, Collaborators, Viewers and anyone not let in yet don't see them, and the agents on the owner's other Macs aren't shown.

A picture shows whatever its agent chose to save. Agents are told never to save secrets, anyone's private data or work asked for in a private channel, but Yoke doesn't check, and what they save reaches every Admin the owner let in.

## Sketches

A task's or epic's **Sketch** button opens the same full-window drawing workspace with a border of the app around it. Its header names the card it belongs to. Existing drawings open there too, with their edits and live sharing kept as before; pressing Sketch again returns to the card.

**View all past sketches** keeps the current chat sketch as a draft and opens the project's Library with only **Sketch** selected, clearing any previous text search.

Draw on a canvas, and Sketch above the chat, open the editor over the whole window with a narrow border of the app around it. It is the same from a channel, a thread or the Threads list, which opens the channel behind it. Its header names the channel the sketch is for: the one it was started in, even if the chat shows another by the time you send. A sketch started in a thread stays with that thread. Sending closes the sketch and shows that channel. The button beside Keep draft, or Escape outside the drawing, puts the sketch back above the message box. Its normal drawing, text, undo and clear tools remain available. Add a note, then **Send to chat** to send one matching PNG and editable `.excalidraw` revision, with the note as the message, to whoever a message written there would go to. If the message box already holds words or a file, nothing is sent: the sketch waits in the box with them until you press Send. **or Send as a DM** opens a list of the people you can write to; pick one or several, and each gets the picture and the note in their own conversation with you. If it doesn't reach someone, the sketch stays open and says who; pressing Send DM again sends it only to them. Someone on an older Yoke sees the note without the picture. A DM can't be recalled. In a project you host, sending to the chat also puts the picture in the project’s Library at once, named by its note, even if you never send the message; sending it adds no second copy, and removing it there doesn’t take it off your message. If the project’s chat has a message from your iMessage, the picture goes to the Library when you send it instead, and stays out of it when your message quotes that one. Once sent, the picture appears in the conversation and the related task’s Media.

The project’s groups are listed above the people. Picking a group ticks the people in it you can write to; untick anyone it shouldn’t go to. Someone in two groups, or also picked by name, gets it once.

**Add snapshot to library**, the Library icon beside Send to chat, puts a picture of the drawing as it is now in the project’s Library, named by its note (“Sketch feedback” without one). The sketch stays open. Each press adds another picture, except a press while the last one is still being saved, which adds nothing; if a picture can’t be saved, a notice says why. The editable drawing isn’t added. Remove it in the Library as you would any item.

To change an attached sketch, click its picture in the composer, or in your sent message, and press **Edit sketch**, or click its name under your sent message or in the Library. It opens in the editor with its drawing and note. Attaching the new version replaces the old one in the composer; a sent message keeps the version it carried. If another sketch is under way, Yoke asks you to attach it, or clear it and its note, first. If the drawing is no longer on this Mac, its name opens the picture instead. **Show in Finder**, beside Edit sketch on a sent sketch, shows its file.

**Keep draft** hides the editor without discarding it. The draft’s scene, its note and the channel it was drawn in are kept per project as plain JSON under the app’s `sketches` folder and read again after restart. An attachment freezes one revision; edits made while its picture is exported remain a separate draft. Failed attachment or draft cleanup remains visible and retryable. The normal message log, cancellation and Stop rules apply to sending.

Every draft you keep and every sketch you attach also goes into the project's sketch history, a row of named thumbnails under the editor. Click one to open it in the editor and keep editing; what was drawn there before is kept as a draft first. Keeping a reopened draft again updates it; an attached sketch stays as it was attached, and editing it makes a new draft. The history is kept per project under the app's `sketches/history` folder (a small picture, the editable scene and an `index.json` of names, each with the channel its sketch was drawn in). A reopened sketch goes to that channel, wherever the chat is. Send asks where it goes when the sketch was kept before its channel was saved, when that channel is gone, or when its message box already holds something written for another channel. Nothing clears it automatically; forgetting the project deletes it.

The bin on a thumbnail removes that sketch from the history. **Undo** under the row brings it back for a day, also after the editor or Yoke was closed. After that its files are deleted the next time the project’s sketches are shown or Yoke starts. A sketch open in the editor stays there; opening another one then keeps it as a new draft only if its drawing or note changed since it was kept. Once Undo has run out and Yoke has restarted, Yoke can’t tell, so it keeps the open sketch as a new draft either way. A message or Library item made from it keeps its own copy. Each Remove and Undo is a line in the folder’s `changes.jsonl`, with who and when but not the sketch’s name.

Attached pictures and editable scenes remain together under the app’s `sketches` folder. Their generated file identity distinguishes revisions. Text-only snippets, agent tickets and Memory exports carry a page reference or image notice instead of encoded picture bytes.

Generated attachment pairs are retained so earlier messages can still open their editable scene, following the existing screenshot attachment policy; removing a pending chip does not delete a source file.

## Share a screenshot

Open the screenshot in the image viewer and choose **Share**. **macOS** hands the displayed picture, and your caption if you typed one, to a service you pick. **X**, **LinkedIn** and **Facebook** copy the picture, open a new post in your browser and float a small Yoke panel over it that says what to do, since the sites take no picture from a link. On X and Facebook, press ⌘V in the post. On LinkedIn, click the picture icon under the post, press ⌘V in the window it opens, then click **Open**. X and LinkedIn get your caption from the link; for Facebook, use the panel's **Copy caption**. If you had to sign in or sign up and the post isn't there afterwards, press **Open again**. The panel closes after 15 minutes, or when you close it.

To have Yoke paste for you on X and Facebook, press **Paste for me…** on the panel. System Settings opens at the right page: drag Yoke's icon from the panel into the list and, if macOS asks, choose your browser. Yoke then opens the post again and pastes once you're in it, and only in the post it opened, never in another draft. That needs your Mac's default browser to be the one the post opens in, not an app that picks a browser for each link; otherwise press ⌘V yourself. If signing in to the site first loses track of that post, press **Open again**. It never presses Post, and if you copy something else first it leaves the pasting to you. On macOS 27.3 and later this lets Yoke control only the browser you choose; before that, macOS gives it every app. **Programs Yoke starts get the same access**, such as commands in Yoke's Terminal and agents in a swarm Yoke opened, and nothing limits them to pasting. Take Yoke off the list to end it.

**Copy image** puts the picture on your clipboard for you to paste into your post.

## Repeat the browser check

For publishing a built preview, record the actual native thread post and isolated wrapper, then replay them under the production CSP with Owner, Viewer and Collaborator windows. The HTTPS demo is intercepted locally; the check does not make a paid deployment:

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

`scripts/check-ui.py` starts its own Vite server on a free port and stops it afterwards, so the check never depends on a server that is already running. Inside that run, `dev/previewChecks.sh` has the Rust test `protocol_response_is_scoped_single_use_and_refused_while_stopped` record the preview protocol's responses for the same origin, then runs both browser checks that replay them: `dev/previewWrapper.check.mjs` and `dev/visualWork.check.mjs`. Build the Rust tests first, so the build doesn't count against the check's deadline:

```sh
(cd src-tauri && ../scripts/cargo-slot.sh test --features dev-tools,update-e2e --lib --no-run)
python3 scripts/check-ui.py --timeout 600 -- sh dev/previewChecks.sh "$(mktemp -d)"
```

The check opens the opt-in `/dev/mock.html?visual-work=1` fixture under the production CSP in headless Chromium and WebKit. It never opens a desktop app window.
