# Blog drafts

Share can save the shown picture, with a post, as a draft on the person's own blog. Yoke
reaches the blog through the blog's MCP server, so any blog with a server that offers the tools
below can be connected. Yoke only saves drafts: publishing stays on the blog.

## Connecting a blog

Settings → Blogs takes a name, the server's MCP address and, if the server needs one, a key.
The address must be https, or http to this Mac (`localhost`, `127.0.0.1`, `[::1]`) for a server
running here. Connect starts an MCP session and lists the server's tools. A server without
`upload_image` and `create_content` is refused. The key is kept in the macOS Keychain and sent
as `Authorization: Bearer <key>`. It is never written to a file or shown again.

## The tools a blog's server offers

Yoke speaks MCP's Streamable HTTP transport: each JSON-RPC request is one POST, answered as JSON
or as an event stream. It sends `initialize` and `notifications/initialized` before its calls,
and carries back any `Mcp-Session-Id` the server sets. A tool answers with `structuredContent`,
or with JSON in its first text block.

| Tool | Arguments | Answer |
|---|---|---|
| `upload_image` | `filename`, `contentType`, `dataBase64` | `url`: where the blog hosts the picture |
| `create_content` | `title`, `bodyHtml` | `id` and, if it has one, `previewUrl`. Always a draft |
| `delete_content` (optional) | `id` | anything. Undo needs it |

`bodyHtml` starts with the picture, as `<figure><img src="…" alt="<title>"></figure>`, followed
by the post. The post uses only paragraphs, line breaks, bold, italic, links (http, https and
mailto), lists, `h2`/`h3` headings and block quotes. Anything else is removed before it is sent.

## In Share

**Blog** opens a "Draft on <blog>" box for each connected blog; pressing it again unticks them
and brings the caption back. Ticking one turns the caption into a rich-text
editor with a title. The X, LinkedIn and Copy caption buttons keep getting the post as plain
text. Save draft saves the draft on each ticked blog and shows Open draft and, when the server
offers `delete_content`, Undo. With a blog that can't delete drafts, Share says to delete an
unwanted draft on the blog.

## What is kept and what leaves the Mac

`blog-drafts.jsonl` in Yoke's data folder records each connect, disconnect, draft and Undo, with
the blog's name and the draft's id and preview address. It never holds the key or the post's
words. Connect, Save draft and Undo are refused while everything is stopped. Disconnect forgets
the blog and its key; drafts already saved stay on the blog. The blog keeps the picture at its
own address, which can be public even while the post is a draft.

## Testing without a real blog

The Rust tests in `src-tauri/src/blog_share.rs` run a local MCP server on `127.0.0.1` that
answers like a blog's. The mock page (`dev/mock.html?blogs`) starts with one blog connected.
