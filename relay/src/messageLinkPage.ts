// A message link (`/m/<project id>/<message id>`) names a message by its ids alone: no room key,
// invite secret or token. The page reads nothing about either id, so it looks the same whether
// or not the project or the message exists, and whoever opens it: it only hands the ids to Yoke
// on the reader's Mac, which opens the message there if it holds the project. An iPhone with Yoke
// opens the link in the app and never loads this page (`applinks` in iphone.ts).

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const IPHONE = /\b(iPhone|iPad|iPod)\b/;
/** A phone or tablet whose browser says so. iPadOS asking for the desktop site says Macintosh,
 *  and gets the Mac's page, whose note covers it. */
const PHONE = /\b(iPhone|iPad|iPod|Android)\b/;

const STYLE = `:root{color-scheme:light dark;font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#21201c;background:#f7f6f2}
body{margin:0}
main{max-width:32rem;margin:clamp(1rem,12vh,7rem) auto;padding:clamp(1.25rem,5vw,2.5rem);border:1px solid #e1ded6;border-radius:1rem;background:#fff}
h1{margin:0 0 .5rem;font-size:1.6rem;line-height:1.2}
p{margin:.5rem 0}
a{display:inline-block;margin:.75rem 0 .25rem;padding:.5rem .95rem;border-radius:6px;color:#21201c;background:#ffb200;font-weight:600;text-decoration:none}
a:focus-visible{outline:2px solid currentColor;outline-offset:3px}
.note{font-size:.9rem;color:#6b6860}
@media(prefers-color-scheme:dark){:root{color:#efece4;background:#181715}main{border-color:#48443d;background:#23211d}.note{color:#b3aea3}}`;

function nonce(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
}

/** The page for a message link's path after `/m/`, or a bare 404 when it isn't two ids Yoke makes. */
export function messageLinkPage(path: string, userAgent: string | null): Response {
  const [project = "", message = "", ...rest] = path.replace(/\/$/, "").split("/");
  if (rest.length || !ULID.test(project) || !ULID.test(message)) return new Response(null, { status: 404 });
  const token = nonce();
  const body = PHONE.test(userAgent ?? "")
    ? `<h1>Open in Yoke</h1><p>This message opens in Yoke on your Mac${IPHONE.test(userAgent ?? "") ? ", or in Yoke for iPhone paired with it" : ""}. This page can't show it.</p>`
    : `<h1>A message in Yoke</h1><p>Yoke opens it on the Mac that holds the project.</p>
<a href="yoke://message?project=${project}&amp;id=${message}">Open in Yoke</a>
<p class="note">On an iPhone or iPad without Yoke, open this link on your Mac.</p>`;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta property="og:site_name" content="Yoke">
<meta property="og:title" content="A message in Yoke">
<title>A message in Yoke</title><style nonce="${token}">${STYLE}</style>
</head><body><main>${body}</main></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; style-src 'nonce-${token}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex, nofollow",
      vary: "User-Agent",
    },
  });
}
