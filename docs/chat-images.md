# Images in chat

Yoke accepts a standalone Markdown image line with an embedded raster image:

```text
![Option A](data:image/png;base64,BASE64_BYTES)
```

Use PNG, JPEG, GIF or WebP, with base64 on one line. Each image destination must
be at most 6 MiB. Yoke does not load remote images, SVG, file URLs or local paths.

An agent can write these lines into its usual `~/.yoke/replies/<message>.md`
reply or outbox Markdown file, using the existing temporary-file then rename
protocol. The image bytes are saved in Yoke's thread JSONL, so the image remains
visible after its original file is removed or Yoke restarts. No sidecar path is
needed. Put the option name in the image label, and keep explanatory text outside
the image line. Fenced examples stay code.

An answer about UI or design leads with a picture whose label says whether it is
a concept or an actual capture. Before sending one, an agent runs `perl
~/.yoke/check-pictures.pl FILE` on it. The check lists what to fix: no picture,
one that is missing its label, late, damaged, cut short, too large, not alone on
one line, or only an address. A `preview` card counts as the picture. It reads
the file alone, so passing says nothing about delivery. Yoke keeps the check on
each agent's Mac beside `~/.yoke/presence.json`
(`src-tauri/preamble/check-pictures.pl`). An answer that needs no picture skips
it.

Yoke also looks at the pictures in each reply and post as it shows them. Where
one is damaged, cut short, too large, not alone on one line or only an address,
the message says so and asks the person to request it again. The message is
never held back, no agent is ticketed, and the agent's own file keeps what it
wrote (`src-tauri/src/reply_pictures.rs`).

Both of those read a picture's outline, not its image data. When the browser
can't draw one, the chat says so under it, once it comes near the view
(`src/components/messageImage.ts`). A damaged picture the browser still draws,
blank or in part, isn't caught.

The person's image attachments keep their original agent-readable paths and add
a PNG preview, up to 1600 pixels on the longest side and 4 MiB, to the message.
Click a chat picture to enlarge it; Escape or Close dismisses it. Zoom with a trackpad pinch, ⌘-scroll,
a click on the picture (another click shows all of it again) or the + and − buttons, and drag or scroll with two
fingers to move around a zoomed picture. The bar under it has Copy, Download, Sketch and Share.

Memory receives an image placeholder, never image bytes. Shared room messages
still have their existing 190 kB frame limit: a larger message shares an image
notice instead of an incomplete data URL; its full images remain on the Owner’s Mac.
