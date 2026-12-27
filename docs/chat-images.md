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

The person's image attachments keep their original agent-readable paths and add
a PNG preview, up to 1600 pixels on the longest side and 4 MiB, to the message.
Click a chat picture to enlarge it; Escape or Close dismisses it. Zoom with a trackpad pinch, ⌘-scroll,
a double-click or the + and − buttons, and drag to move around a zoomed picture.

Memory receives an image placeholder, never image bytes. Shared room messages
still have their existing 190 kB frame limit: a larger message shares an image
notice instead of an incomplete data URL; its full images remain on the host Mac.
