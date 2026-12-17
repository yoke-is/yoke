import client from "./shared-item-client.js";
import { signInPage, type SignInEnv } from "./sign-in";

const ID = /^[0-9a-f]{32}$/;
const STYLE = `
:root{color-scheme:light dark;font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#21201c;background:#f7f6f2}
*{box-sizing:border-box}
body{margin:0;padding:clamp(1rem,5vw,3rem)}
main{max-width:46rem;margin:clamp(1rem,7vh,5rem) auto;padding:clamp(1.25rem,5vw,3rem);border:1px solid #e1ded6;border-radius:1rem;background:#fff}
h1{margin:0 0 .85rem;font-size:clamp(1.5rem,5vw,2.35rem);line-height:1.18;overflow-wrap:anywhere}
article{white-space:pre-wrap;overflow-wrap:anywhere}
nav{display:flex;flex-wrap:wrap;gap:.5rem;margin-top:1rem}
nav:empty{display:none}
p{margin:.75rem 0}
p:empty{display:none}
a{display:inline-block;margin:.4rem 0;padding:.48rem .85rem;border:1px solid currentColor;border-radius:6px;color:#6b4700;text-underline-offset:.16em}
a:focus-visible{outline:2px solid currentColor;outline-offset:3px}
.reply{display:grid;gap:.5rem;margin-top:1.25rem}
textarea{width:100%;padding:.6rem .7rem;border:1px solid #cfcabf;border-radius:8px;font:inherit;color:inherit;background:transparent;resize:vertical}
button{justify-self:end;padding:.48rem 1rem;border:0;border-radius:6px;font:inherit;font-weight:600;color:#21201c;background:#ffb200;cursor:pointer}
button:hover{background:#f0a400}
button:focus-visible,textarea:focus-visible{outline:2px solid currentColor;outline-offset:2px}
dialog{max-width:26rem;padding:1.5rem;border:1px solid #e1ded6;border-radius:1rem;color:inherit;background:#fff}
dialog::backdrop{background:rgba(20,19,17,.45)}
dialog h2{margin:0 0 .5rem;font-size:1.25rem}
.choices{display:flex;flex-wrap:wrap;align-items:center;gap:.75rem;margin-top:1rem}
.choices a{margin:0}
.choices .primary{border-color:#ffb200;color:#21201c;background:#ffb200;font-weight:600;text-decoration:none}
.choices .primary:hover{background:#f0a400}
.choices .quiet{padding:.48rem .25rem;border:0;font-weight:400;color:inherit;background:none;text-decoration:underline}
@media(prefers-color-scheme:dark){:root{color:#efece4;background:#181715}main,dialog{border-color:#48443d;background:#23211d}a{color:#ffd185}textarea{border-color:#5a554c}}
`;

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

function html(title: string, body: string, scripts: string, token: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Yoke</title><style nonce="${token}">${STYLE}</style>
</head><body>${body}${scripts}</body></html>`;
}

export function sharedItemPage(room: string, id: string, webApp: string): Response {
  if (!ID.test(room) || !ID.test(id)) return new Response(null, { status: 404 });
  const token = nonce();
  const body = `<main data-item="/api/rooms/${room}/shares/${id}" data-room="${room}" data-web-app="${webApp}"><h1>Shared item</h1>
<p role="status">Opening shared item…</p><article hidden></article><nav aria-label="Open in Yoke"></nav>
<noscript>Turn on JavaScript to open this shared item.</noscript></main>
<dialog aria-labelledby="join-title"></dialog>`;
  return new Response(html("Shared item", body, `<script type="module" nonce="${token}">${client}</script>`, token), {
    headers: {
      ...headers(`default-src 'none'; script-src 'nonce-${token}'; style-src 'nonce-${token}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`),
      "cross-origin-opener-policy": "same-origin",
    },
  });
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
  const body = '<main><h1>Sign in to Yoke</h1><p role="status">Finishing sign-in…</p><nav aria-label="Open in Yoke"></nav></main>';
  // The item tab answers with what it now offers. Only these two destinations are drawn here.
  const target = "room=[0-9a-f]{32}&kind=(message|task|epic)&id=[A-Za-z0-9_.%-]{1,400}";
  const destinations = JSON.stringify([
    { label: "Open in Yoke for Mac", href: `^yoke://shared-item\\?${target}$` },
    ...(webApp ? [{ label: "Open in browser", href: `^${webApp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/#${target}$` }] : []),
  ]).replace(/</g, "\\u003c");
  const scripts = `<script nonce="${token}" defer crossorigin="anonymous" data-clerk-publishable-key="${publishable}" src="${issuer}/npm/@clerk/clerk-js@6/dist/clerk.browser.js"></script>
<script type="module" nonce="${token}">window.addEventListener('load', async () => {
  const status = document.querySelector('[role="status"]');
  try {
    await window.Clerk.load();
    const token = await window.Clerk.session?.getToken();
    if (!token) throw new Error();
    const channel = new BroadcastChannel('yoke-item-share:${channel}');
    const answered = new Promise((resolve) => {
      channel.addEventListener('message', (event) => { if (event.data?.done) resolve(event.data.done); });
      setTimeout(() => resolve(null), 15000);
    });
    channel.postMessage({ token });
    status.textContent = 'Signed in. Opening the shared item…';
    const done = await answered;
    channel.close();
    if (!done) {
      status.textContent = 'Signed in. Return to the shared item tab, or open the link again if you closed it.';
      return;
    }
    document.querySelector('h1').textContent = 'Signed in';
    const nav = document.querySelector('nav');
    const allowed = ${destinations};
    for (const link of Array.isArray(done.links) ? done.links.slice(0, 4) : []) {
      const kind = allowed.find((d) => d.label === link?.label);
      if (!kind || typeof link.href !== 'string' || !new RegExp(kind.href).test(link.href)) continue;
      const a = document.createElement('a');
      a.href = link.href;
      a.rel = 'noopener noreferrer';
      a.textContent = kind.label;
      nav.append(a);
    }
    const note = typeof done.note === 'string' ? done.note.slice(0, 300) : '';
    status.textContent = nav.children.length ? 'Open this item in Yoke.' : note || 'Return to the shared item tab.';
  } catch {
    status.textContent = 'Sign-in did not finish. Return to the shared item tab and try again.';
  }
});</script>`;
  return new Response(html("Sign in", body, scripts, token), { headers: headers(policy) });
}
