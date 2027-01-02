import antigravity from "../../src/assets/kinds/antigravity.svg";
import claude from "../../src/assets/kinds/claudecode.svg";
import codex from "../../src/assets/kinds/codex.svg";
import gemini from "../../src/assets/kinds/gemini.svg";
import grok from "../../src/assets/kinds/grok.svg";
import { redactedParts } from "../../src/redactedText";
import client from "./shared-item-client.js";
import linkSession from "./shared-link-session.js";
import videoClient from "./shared-video-client.js";
import type { SharePreview } from "./room";
import { signInPage, type SignInEnv } from "./sign-in";

const ID = /^[0-9a-f]{32}$/;
const STYLE = `
:root{--done:#15140f;color-scheme:light dark;font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#21201c;background:#f7f6f2}
*{box-sizing:border-box}
body{margin:0}
main{max-width:46rem;margin:clamp(1rem,7vh,5rem) max(clamp(1rem,5vw,3rem),calc((100% - 46rem) / 2));padding:clamp(1.25rem,5vw,3rem);border:1px solid #e1ded6;border-radius:1rem;background:#fff}
header{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:.5rem 1rem;margin:0 0 .85rem}
h1{flex:1 1 16rem;margin:0;font-size:clamp(1.5rem,5vw,2.35rem);line-height:1.18;overflow-wrap:anywhere}
article{white-space:pre-wrap;overflow-wrap:anywhere}
article p{margin:0 0 .75rem}
article ul,article ol{margin:0 0 .75rem;padding-left:1.5rem}
article li{margin:.15rem 0}
article .md-heading{margin:1rem 0 .4rem;font-size:1.05rem;line-height:1.3}
article code{padding:.05em .3em;border-radius:4px;font:.88em/1.4 ui-monospace,"SF Mono",monospace;background:#f1f0ec}
article pre{margin:0 0 .75rem;padding:.75rem 1rem;border-radius:8px;background:#f1f0ec;overflow-x:auto;white-space:pre}
article pre code{padding:0;background:none}
.redacted{display:inline-block;min-width:1em;border-radius:4px;background:rgba(33,32,28,.25);filter:blur(1.5px);white-space:pre;vertical-align:-.1em;line-height:1}
article .md-quote{margin:0 0 .75rem;padding:1px 0 1px .75rem;border-left:3px solid #ffb200;color:#55534b}
article .md-quote>:last-child{margin-bottom:0}
article hr{margin:1rem 0;border:0;border-top:1px solid #e1ded6}
@media (prefers-color-scheme:dark){.redacted{background:currentColor;opacity:.3}}
.banner .redacted{background:currentColor;opacity:.3}
article .markdown-table{max-width:100%;margin:0 0 .75rem;overflow-x:auto}
article .markdown-table table{border-collapse:collapse;width:max-content;min-width:100%}
article .markdown-table th,article .markdown-table td{padding:6px 10px;border:1px solid #e1ded6;text-align:left;vertical-align:top;max-width:36em;overflow-wrap:anywhere}
article .markdown-table th{font-weight:600;background:#f1f0ec}
article .markdown-table .md-align-center{text-align:center}
article .markdown-table .md-align-right{text-align:right}
article .md-link{display:inline;margin:0;padding:0;border:0;text-decoration:underline}
.arci{display:inline-flex;align-items:center;justify-content:center;width:1.25em;height:1.25em;margin:0 2px;border-radius:3px;font-size:.8em;font-weight:700;line-height:1;color:#fff;vertical-align:.05em}
.arci-a{background:#7c4dcc}
.arci-r{background:#2f6fd6}
.arci-c{background:#1f7a45}
.arci-i{background:#e0b100;color:#2b2400}
nav{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:.5rem;margin-left:auto}
nav a{margin:0}
nav .primary{border-color:#ffb200;color:#21201c;background:#ffb200;font-weight:600;text-decoration:none}
nav .primary:hover{background:#f0a400}
nav:empty{display:none}
p{margin:.75rem 0}
p:empty{display:none}
a{display:inline-block;margin:.4rem 0;padding:.48rem .85rem;border:1px solid currentColor;border-radius:6px;color:#6b4700;text-underline-offset:.16em}
a:focus-visible{outline:2px solid currentColor;outline-offset:3px}
.mention{font-weight:600;border-radius:4px;background:rgb(21 20 15/.07);box-shadow:0 0 0 2px rgb(21 20 15/.07)}
.agent-pill{display:inline-flex;align-items:center;gap:4px;padding:0 7px;border-radius:6px;font:500 12px/1.6 ui-monospace,"SF Mono",monospace;background:#f1f0ec;box-shadow:inset 0 0 0 1px #e5e3dd;vertical-align:baseline}
.agent-pill .kind{display:inline-flex;width:12px;height:12px;color:#807e77}
.agent-pill .kind svg{width:100%;height:100%}
.person-mention{display:inline-flex;align-items:center;gap:4px;vertical-align:bottom}
.member-avatar{flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:50%;overflow:hidden;background:#21201c;color:#fff;font-size:8px;font-weight:600}
.member-avatar img{width:100%;height:100%;object-fit:cover}
.reply{display:grid;gap:.5rem;margin-top:1.25rem}
.reply-status{margin:0;font-size:.9rem}
.sent{display:grid;gap:.5rem;margin:1.25rem 0 0;padding:0;list-style:none}
.sent li{justify-self:end;max-width:85%;padding:.5rem .8rem;border-radius:12px;background:#fff3d6;white-space:pre-wrap;overflow-wrap:anywhere}
button:disabled{opacity:.6;cursor:default}
video{display:block;width:100%;max-height:75vh;border-radius:8px;background:#000}
video[hidden],progress[hidden]{display:none}
progress{width:100%;accent-color:#ffb200}
textarea{width:100%;padding:.6rem .7rem;border:1px solid #cfcabf;border-radius:8px;font:inherit;color:inherit;background:transparent;resize:vertical}
input{width:100%;padding:.6rem .7rem;border:1px solid #cfcabf;border-radius:8px;font:inherit;color:inherit;background:transparent}
.name-field{display:grid;gap:.35rem;font-weight:600}
.name-field input{font-weight:400}
button{justify-self:end;padding:.48rem 1rem;border:0;border-radius:6px;font:inherit;font-weight:600;color:#21201c;background:#ffb200;cursor:pointer}
button:hover{background:#f0a400}
button:focus-visible,textarea:focus-visible,input:focus-visible{outline:2px solid currentColor;outline-offset:2px}
dialog{max-width:min(26rem,100%);padding:1.5rem;border:1px solid #e1ded6;border-radius:1rem;color:inherit;background:#fff}
dialog::backdrop{background:rgba(20,19,17,.45)}
dialog h2{margin:0 0 .5rem;padding-right:1.75rem;font-size:1.25rem;line-height:1.3;overflow-wrap:anywhere}
dialog .redacted{max-width:100%;overflow:hidden}
dialog .close{position:absolute;top:1.2rem;right:.75rem;display:grid;place-items:center;width:2.25rem;height:2.25rem;padding:0;color:inherit;background:none}
dialog .close:hover{background:rgba(127,127,127,.18)}
dialog .close svg{width:1.125rem;height:1.125rem}
.choices{display:flex;flex-wrap:wrap;align-items:center;gap:.75rem;margin-top:1rem}
.choices:empty{display:none}
.choices a{margin:0}
.choices .primary{border-color:#ffb200;color:#21201c;background:#ffb200;font-weight:600;text-decoration:none}
.choices .primary:hover{background:#f0a400}
.choices .quiet{padding:.48rem .25rem;border:0;font-weight:400;color:inherit;background:none;text-decoration:underline}
.banner{position:sticky;top:0;z-index:1;display:flex;align-items:center;gap:.5rem;min-height:2.25rem;margin:0 0 0;padding:.35rem clamp(.75rem,4vw,1.5rem);font-size:.875rem;color:#fff;background:#15140f}
.banner .brand{display:inline-flex;align-items:center;gap:.4rem;margin:0;padding:0;border:0;font-weight:700;color:#fff;text-decoration:none;letter-spacing:.01em}
.banner .brand svg{width:1.25rem;height:1.25rem}
.banner .project{font-weight:500;color:#e8e5dc;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.banner .project{margin-left:-.5rem}
.banner .project:not(:empty)::before{content:": "}
.banner .account{display:inline-flex;align-items:center;gap:.4rem;margin-left:auto;color:#e8e5dc;white-space:nowrap}
.banner .account[hidden]{display:none}
.avatar{display:inline-grid;place-items:center;width:1.4rem;height:1.4rem;border-radius:50%;font-size:.75rem;font-weight:700;color:#15140f;background:#ffb200}
.title-row{display:flex;flex:1 1 16rem;flex-wrap:wrap;align-items:center;gap:.4rem .75rem}
.title-row h1{flex:1 1 12rem;font-size:clamp(1.35rem,4vw,1.75rem)}
.pill{display:inline-flex;align-items:center;gap:5px;margin:0 1px;padding:3px 6px;border:0;border-radius:5px;font:500 .78rem/1.2 ui-monospace,"SF Mono",Menlo,monospace;color:#15140f;background:#f1efe9;box-shadow:inset 0 0 0 1px #dedad0;text-decoration:none;white-space:nowrap;vertical-align:baseline}
.pill:hover{background:#e8e5dc}
.pill .dot{display:inline-block;width:7px;height:7px;border-radius:2px;background:var(--dot)}
.pill svg.mark{color:var(--dot)}
.pill .badges{display:inline-flex;align-items:center;gap:4px}
.prio{display:inline-block;padding:2px 4px;border-radius:4px;font:700 .68rem/1 system-ui,sans-serif;color:#fff;background:var(--pc)}
.prio.outline{border:1px solid #807e77;color:#15140f;background:none}
.size{display:inline-block;padding:1px 4px;border:1px solid #dedad0;border-radius:4px;font:700 .68rem/1.1 system-ui,sans-serif}
.item-pill{flex:none;font-size:.85rem}
.section-title{margin:1.5rem 0 .5rem;font-size:1rem}
.details{display:grid;gap:.35rem;margin:0}
.details div{display:grid;grid-template-columns:7rem 1fr;align-items:center;gap:.75rem}
.details dt{color:#6b6860}
.details dd{display:flex;flex-wrap:wrap;align-items:center;gap:.35rem;margin:0}
.status{display:inline-flex;align-items:center;gap:6px;font-weight:500}
.status::before{content:"";width:8px;height:8px;border-radius:2px;background:var(--dot)}
.risk{padding:1px 5px;border:1px solid #7c3aed;border-radius:4px;color:#15140f;background:#fff;font-size:.8rem;font-weight:600}
.label{padding:2px 7px;border-radius:5px;font-size:.8rem;background:#f1efe9}
.lanes{display:grid;grid-template-columns:repeat(auto-fit,minmax(9rem,1fr));gap:1rem;margin-top:1.25rem}
.lanes section{display:flex;flex-direction:column;align-items:flex-start;gap:.4rem}
.lanes h3{margin:0;font-size:.9rem}
.lanes .count{font-weight:400}
.lanes .more{margin:0;font-size:.85rem;color:#6b6860}
@media(prefers-color-scheme:dark){:root{--done:#efece4;color:#efece4;background:#181715}.pill,.label{color:#efece4;background:#2e2b26;box-shadow:inset 0 0 0 1px #48443d}.pill:hover{background:#3a362f}.details dt,.lanes .more{color:#b3aea3}.prio.outline,.size{border-color:#6b6860;color:inherit}main,dialog{border-color:#48443d;background:#23211d}a{color:#ffd185}textarea,input{border-color:#5a554c}.sent li{background:#3a3222}.mention{background:rgb(255 255 255/.1);box-shadow:0 0 0 2px rgb(255 255 255/.1)}.agent-pill{background:#302d28;box-shadow:inset 0 0 0 1px #48443d}.agent-pill .kind{color:#a8a49b}.member-avatar{background:#efece4;color:#181715}article code,article pre{background:#2e2b26}article .md-quote{color:#b3aea3}article .markdown-table th{background:#2e2b26}article .markdown-table th,article .markdown-table td{border-color:#48443d}}
`;

/** Each agent kind's mark, as the app draws it in a mention (`src/components/kindIcon.ts`), with
 *  the name of what runs it. Bundled files from this repo; the page clones them into its pills. */
const KINDS: [string, string, string][] = [
  ["claude", "Claude Code", claude],
  ["codex", "Codex", codex],
  ["gemini", "Gemini", gemini],
  ["antigravity", "Antigravity", antigravity],
  ["grok", "Grok", grok],
];
const kindMarks = KINDS.map(([key, label, svg]) =>
  `<span class="kind" data-kind="${key}" data-label="${label}">${svg.replace(/<title>[^<]*<\/title>/, "").replace(/ style="[^"]*"/g, "")}</span>`).join("");

/** A slim bar in the site's black and amber: Yoke's symbol and name, the project, and who is signed in. */
const BANNER = `<div class="banner"><a class="brand" href="https://yoke.is" target="_blank" rel="noopener noreferrer"><svg viewBox="-72 -125 116 116" aria-hidden="true"><path d="M-63 -104.9C-45 -104.9 -22 -70.45 0 -70.45M-63 -85.9C-45 -85.9 -22 -68.68 0 -68.68M-63 -66.9H0M-63 -47.9C-45 -47.9 -22 -65.12 0 -65.12M-63 -28.9C-45 -28.9 -22 -63.35 0 -63.35" fill="none" stroke="#fff" stroke-width="6.1" stroke-linecap="round" stroke-linejoin="round"/><path d="M.4 -66.9H32.5" stroke="#FFB200" stroke-width="13.2" stroke-linecap="round"/></svg>Yoke</a><span class="project"></span><span class="account" hidden></span></div>`;

function nonce(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
}

function headers(policy: string): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": policy,
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex, nofollow",
  };
}

/** A page's script as one module: the session helpers, then the script that imports them. */
const inlined = (script: string) => `${linkSession.replace(/^export /gm, "")}\n${script.replace(/^import .*\n/, "")}`;

const attr = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const SEALED = "Open the link to read it. Its words are encrypted with a key only the link holds, so this preview can't show them.";

/**
 * The card a chat app (Slack, iMessage) draws for a shared item's link. The item is sealed with a key
 * only the link's fragment holds, which no server sees, so by default the card can't name who shared
 * it or quote it: it says what the link is and why the words aren't shown. When the host turned on
 * the link's preview, its Mac sent a name and a redacted excerpt in plain text, and the card shows those,
 * both in the title: iMessage draws only a card's title and picture, never its description.
 */
export function card(preview: SharePreview | null = null, sealed = SEALED): string {
  const title = preview ? `${preview.name}: ${preview.text}` : "Shared with you on Yoke";
  const description = preview ? "A message shared from Yoke." : sealed;
  return `<meta name="description" content="${attr(description)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Yoke">
<meta property="og:title" content="${attr(title)}">
<meta property="og:description" content="${attr(description)}">
<meta property="og:image" content="https://yoke.is/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="The Yoke logo: five strands merging into one amber bar above the word yoke.">
<meta name="twitter:card" content="summary_large_image">
`;
}

function html(title: string, body: string, scripts: string, token: string, head = ""): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${head}<title>${title} · Yoke</title><style nonce="${token}">${STYLE}</style>
</head><body>${body}${scripts}</body></html>`;
}

export function sharedItemPage(room: string, id: string, webApp: string, preview: SharePreview | null = null): Response {
  if (!ID.test(room) || !ID.test(id)) return new Response(null, { status: 404 });
  const token = nonce();
  const body = `${BANNER}<main data-item="/api/rooms/${room}/shares/${id}" data-room="${room}" data-web-app="${webApp}"><header><div class="title-row"><h1>Shared item</h1></div><nav aria-label="Open in Yoke"></nav></header>
<p role="status">Opening shared item…</p><article hidden></article>
<noscript>Turn on JavaScript to open this shared item.</noscript></main>
<dialog aria-labelledby="join-title"></dialog><template id="kinds">${kindMarks}</template>`;
  // The same renderer as the app's, from its one source, ahead of the script that calls it.
  const script = `<script type="module" nonce="${token}">const redactedParts = ${redactedParts.toString()};\n${inlined(client)}</script>`;
  return new Response(html("Shared item", body, script, token, card(preview)), {
    headers: {
      ...headers(`default-src 'none'; script-src 'nonce-${token}'; style-src 'nonce-${token}'; img-src https://img.clerk.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`),
      "cross-origin-opener-policy": "same-origin",
    },
  });
}

const SEALED_VIDEO = "Open the link to watch it. The video is encrypted with a key only the link holds, so this preview can't show it.";

/** A video link's page. It reads nothing about the link, so it looks the same whether or not there is
 *  one: its script asks the relay, and only the key in the link's fragment opens what comes back. */
export function sharedVideoPage(room: string, id: string): Response {
  if (!ID.test(room) || !ID.test(id)) return new Response(null, { status: 404 });
  const token = nonce();
  const body = `${BANNER}<main data-video="/api/rooms/${room}/videos/${id}"><header><div class="title-row"><h1>Shared video</h1></div><nav aria-label="Sign in"></nav></header>
<p role="status">Opening shared video…</p><progress aria-label="Loading the video" hidden></progress><video controls playsinline hidden></video>
<noscript>Turn on JavaScript to watch this video.</noscript></main>`;
  const script = `<script type="module" nonce="${token}">${inlined(videoClient)}</script>`;
  return new Response(html("Shared video", body, script, token, card(null, SEALED_VIDEO)), {
    headers: {
      ...headers(`default-src 'none'; script-src 'nonce-${token}'; style-src 'nonce-${token}'; media-src blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`),
      "cross-origin-opener-policy": "same-origin",
    },
  });
}

/**
 * What the sign-in tab offers from the item tab's answer: its Mac and browser links, in the item
 * tab's order, each only with the shape the item page itself builds. Its source runs in the page, so
 * it uses nothing outside itself.
 */
export function itemDestinations(done: unknown, webApp: string): { label: string; href: string }[] {
  const target = /^room=[0-9a-f]{32}&kind=(message|task|epic)&id=[A-Za-z0-9_.%-]{1,400}$/;
  const links = done && typeof done === "object" && Array.isArray((done as { links?: unknown }).links)
    ? (done as { links: unknown[] }).links.slice(0, 4)
    : [];
  const shown: { label: string; href: string }[] = [];
  for (const link of links) {
    if (!link || typeof link !== "object") continue;
    const { label, href } = link as { label?: unknown; href?: unknown };
    if (typeof href !== "string" || shown.some((s) => s.label === label)) continue;
    let query: string;
    if (label === "Open in app" && href.startsWith("yoke://shared-item?")) query = href.slice(19);
    else if (label === "Open in browser" && webApp && href.startsWith(webApp + "/#")) query = href.slice(webApp.length + 2);
    else continue;
    if (target.test(query)) shown.push({ label: label as string, href });
  }
  return shown;
}

/** Sign-in runs in a tab opened without an opener. Only its session token crosses to the item tab. */
export function sharedItemSignIn(env: SignInEnv & { DEPLOY_LOGIN_ORIGIN?: string }, channel: string, complete: boolean, webApp = ""): Response {
  if (!ID.test(channel)) return new Response(null, { status: 404 });
  const origin = env.DEPLOY_LOGIN_ORIGIN;
  if (!origin) return new Response("Sign-in is unavailable.", { status: 503, headers: { "cache-control": "no-store" } });
  const login = signInPage(env, { home: `${origin}/s/auth/${channel}/token` });
  login.headers.set("cache-control", "no-store");
  login.headers.set("referrer-policy", "no-referrer");
  login.headers.set("x-robots-tag", "noindex, nofollow");
  login.headers.set("x-content-type-options", "nosniff");
  if (login.status !== 200 || !complete) return login;
  const policy = login.headers.get("content-security-policy");
  const token = /'nonce-([^']+)'/.exec(policy ?? "")?.[1];
  if (!policy || !token) return login;
  const issuer = new URL(env.CLERK_ISSUER!).origin;
  const publishable = env.CLERK_PUBLISHABLE_KEY!;
  const body = '<main><h1>Sign up or log in to Yoke</h1><p role="status">Finishing sign-in…</p><nav aria-label="Open in Yoke"></nav></main>';
  const scripts = `<script nonce="${token}" defer crossorigin="anonymous" data-clerk-publishable-key="${publishable}" src="${issuer}/npm/@clerk/clerk-js@6/dist/clerk.browser.js"></script>
<script type="module" nonce="${token}">const destinations = ${itemDestinations.toString()};
const webApp = ${JSON.stringify(webApp).replace(/</g, "\\u003c")};
window.addEventListener('load', async () => {
  const status = document.querySelector('[role="status"]');
  try {
    await window.Clerk.load();
    const token = await window.Clerk.session?.getToken();
    if (!token) throw new Error();
    const channel = new BroadcastChannel('yoke-item-share:${channel}');
    let answered = false;
    let late;
    channel.addEventListener('message', async (event) => {
      // Kept open after the hand-off, this tab gives the item tab a fresh session token each time it
      // asks, so a reply written minutes later still posts. Clerk renews the session here.
      const ask = event.data?.ask;
      if (answered && typeof ask === 'string' && ask.length <= 64) {
        let fresh = null;
        try {
          fresh = (await window.Clerk.session?.getToken({ skipCache: true })) || null;
        } catch {}
        channel.postMessage({ ask, fresh });
        return;
      }
      const done = event.data?.done;
      if (!done || typeof done !== 'object' || answered) return;
      answered = true;
      clearTimeout(late);
      // A page kept in the back/forward cache may come back and answer again, so only a real close says so.
      window.addEventListener('pagehide', (hidden) => {
        if (!hidden.persisted) channel.postMessage({ gone: true });
      });
      document.querySelector('h1').textContent = 'Signed in';
      const note = typeof done.note === 'string' ? done.note.slice(0, 300) : '';
      // Only a member can reply on the item tab or open the item in Yoke; anyone else is told why
      // not, without links that would open nothing.
      if (done.reply !== true) {
        status.textContent = note || "This account isn't a member of this project. Ask a project member to add you.";
        return;
      }
      const nav = document.querySelector('nav');
      for (const link of destinations(done, webApp)) {
        const a = document.createElement('a');
        a.href = link.href;
        a.rel = 'noopener noreferrer';
        a.textContent = link.label;
        nav.append(a);
      }
      // This tab keeps a member who can reply there signed in.
      status.textContent = 'Return to the shared item tab to reply there' + (nav.children.length ? ', or open the item in Yoke' : '') +
        '. Keep this tab open while you reply.';
    });
    const user = window.Clerk.user;
    channel.postMessage({ token, name: user?.fullName || user?.firstName || user?.username || '' });
    status.textContent = 'Signed in. Opening the shared item…';
    late = setTimeout(() => {
      if (!answered) status.textContent = 'Signed in. Return to the shared item tab, or open the link again if you closed it.';
    }, 15000);
  } catch {
    status.textContent = 'Sign-in did not finish. Return to the shared item tab and try again.';
  }
});</script>`;
  return new Response(html("Sign up or log in", body, scripts, token), { headers: headers(policy) });
}
