// Run against the local relay and fake Clerk, never a deployed room:
//   node dev/sharePreview.check.mjs <relay-origin> <fixture-dir> [out-dir]
// Makes a task link (no preview) and a message link (made with its preview), reads each page's card
// tags as a chat app would, before and after revoking, and draws each card as a chat app lays one out.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import "./webBuild.mjs"; // Tries a refused screenshot again.

const [relay, fixture, out] = process.argv.slice(2);
const base = new URL(relay);
assert.equal(base.hostname, "127.0.0.1");
const { token: host, org } = JSON.parse(await readFile(join(fixture, "host.json"), "utf8"));

async function request(path, status, { method = "GET", token, body } = {}) {
  const headers = new Headers();
  if (token) headers.set("authorization", "Bearer " + token);
  if (body) headers.set("content-type", "application/json");
  const response = await fetch(new URL(path, base), {
    method, headers, body: body && JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, status, `${method} ${path}`);
  return response;
}

/** The card tags of the link's page, as an unfurler reads them: no fragment, no script. */
async function cardOf(page) {
  const html = await (await request(page, 200)).text();
  const head = /<head>([\s\S]*?)<\/head>/.exec(html)[1];
  const tag = (property) => {
    const m = new RegExp(`<meta property="${property}" content="([^"]*)">`).exec(head);
    return m && m[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  };
  return { site: tag("og:site_name"), title: tag("og:title"), description: tag("og:description") };
}

const directory = out ?? join(tmpdir(), "yoke-share-preview-" + Date.now());
await mkdir(directory, { recursive: true });
const { room } = await (await request("/api/rooms", 201, {
  method: "POST", token: host, body: { org, kind: "project", guest_scope: "project" },
})).json();
const root = `/api/rooms/${room}`;
let browser;
try {
  // The sealed snapshot's bytes don't matter to the card; the relay never reads them.
  const sealed = () => randomBytes(64).toString("base64url");
  const task = randomBytes(16).toString("hex");
  await request(`${root}/shares/${task}`, 201, { method: "POST", token: host, body: { visibility: "anyone", level: "floor", sealed: sealed() } });
  const off = await cardOf(`/s/${room}/${task}`);
  assert.equal(off.title, "Shared with you on Yoke");
  assert.match(off.description, /encrypted/);

  const id = randomBytes(16).toString("hex");
  const path = `${root}/shares/${id}`;
  const page = `/s/${room}/${id}`;
  // What the Mac sends with a message's link (built by src-tauri/src/item_share_preview.rs).
  const preview = {
    name: "Dragon",
    text: "Ship the v0.1.28 notes before Friday's demo. Ask [hidden] for the numbers and keep the dashboards out of the deck; I'll take the Q&A at the…",
  };
  assert.ok([...preview.text].length <= 140);
  await request(path, 201, { method: "POST", token: host, body: { visibility: "members", sealed: sealed(), preview } });
  const on = await cardOf(page);
  assert.deepEqual(on, { site: "Yoke", title: `Dragon: ${preview.text}`, description: "A message shared from Yoke." });
  await request(path, 204, { method: "DELETE", token: host });
  assert.deepEqual(await cardOf(page), off, "revoked, the card is generic again");

  browser = await chromium.launch();
  const shot = await browser.newPage({ viewport: { width: 560, height: 200 }, deviceScaleFactor: 2 });
  const escape = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const draw = async (card, name, label) => {
    await shot.setContent(`<!doctype html><meta charset="utf-8"><style>
      body{margin:0;padding:18px;font:15px/1.46 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1d1c1d;background:#fff}
      .note{font-size:12px;color:#616061;margin-bottom:8px}
      .link{color:#1264a3;margin-bottom:6px;font-size:14px}
      .card{border-left:4px solid #dddddd;padding:2px 0 2px 12px;max-width:500px}
      .site{font-weight:700;font-size:14px}.title{color:#1264a3;font-weight:700}.desc{margin-top:2px}
    </style><div class="note">${escape(label)}</div>
    <div class="link">${escape(new URL(`/s/${room}/${id}`, "https://yoke.is").href)}#k=…</div>
    <div class="card"><div class="site">${escape(card.site)}</div><div class="title">${escape(card.title)}</div><div class="desc">${escape(card.description)}</div></div>`);
    await shot.screenshot({ path: join(directory, name), fullPage: true });
  };
  await draw(on, "card-message.png", "A message's link, pasted: its card, from the page's og:title and og:description");
  await draw(off, "card-revoked.png", "The same link after Revoke: the preview is deleted and the card is generic (a task's link looks the same)");
  console.log("PASS local relay: a message link's card shows its name and excerpt; a task link's and a revoked link's are generic.");
  console.log("Screenshots in " + directory);
} finally {
  await browser?.close();
  await request(root, 204, { method: "DELETE", token: host });
}
