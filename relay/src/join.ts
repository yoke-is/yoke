// The invite page at /join/<roomId>. The room key and invite secret ride in the
// URL fragment, which browsers never send to a server. The page reads it once,
// clears it from the address bar and history, and hands it to the app. It loads
// no analytics or other outside script, and its CSP forbids any network request.

export const DOWNLOAD_URL = "https://github.com/yoke-is/yoke/releases/latest/download/Yoke.dmg";

interface JoinWindow {
  location: { hash: string; pathname: string; origin: string };
  history: { replaceState(data: unknown, unused: string, url: string): void };
  document: { getElementById(id: string): { hidden: boolean; href: string; value: string } | null };
}

/** Runs in the browser; it is embedded in the page with Function.prototype.toString. */
export function joinPage(w: JoinWindow): void {
  var frag = w.location.hash.replace(/^#/, "");
  var path = w.location.pathname;
  if (w.location.hash) w.history.replaceState(null, "", path);
  var room = (path.match(/^\/join\/([0-9a-f]{32})\/?$/) || [])[1];
  var ok = !!room && /(^|&)k=[^&]+/.test(frag) && /(^|&)i=[^&]+/.test(frag);
  var el = function (id: string) {
    return w.document.getElementById(id)!;
  };
  if (!ok) {
    el("missing").hidden = false;
    return;
  }
  el("open").href = "yoke://join/" + room + "#" + frag;
  el("link").value = w.location.origin + "/join/" + room + "#" + frag;
  el("invite").hidden = false;
}

const script = `(${joinPage.toString()})(window);`;

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Join a Yoke room</title>
<style>
  body { font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif; margin: 0; background: #faf9f6; color: #1d1d1b; }
  main { max-width: 34rem; margin: 12vh auto; padding: 0 1.5rem; }
  h1 { font-size: 1.6rem; margin: 0 0 .5rem; }
  a.button { display: inline-block; padding: .65rem 1.1rem; border-radius: .5rem; background: #1d1d1b; color: #fff; text-decoration: none; margin: .5rem .5rem .5rem 0; }
  a.button.secondary { background: transparent; color: #1d1d1b; border: 1px solid #1d1d1b; }
  input { width: 100%; box-sizing: border-box; font: 13px ui-monospace, Menlo, monospace; padding: .5rem; border: 1px solid #ccc; border-radius: .4rem; }
  ol { padding-left: 1.2rem; }
  .muted { color: #6b6b66; font-size: .9rem; }
</style>
</head>
<body>
<main>
  <section id="invite" hidden>
    <h1>You're invited to a Yoke room</h1>
    <p>Someone shared their Yoke project with you. You'll chat with their agents together.</p>
    <a class="button" id="open" href="#">Open in Yoke</a>
    <a class="button secondary" href="${DOWNLOAD_URL}">Download Yoke for Mac</a>
    <h2>If Open in Yoke does nothing</h2>
    <ol>
      <li>Download and open Yoke.</li>
      <li>Choose <b>Join with a link</b>.</li>
      <li>Paste this link:</li>
    </ol>
    <input id="link" readonly aria-label="Invite link">
    <p class="muted">This link works once. Keep it to yourself; whoever uses it first joins the room.</p>
  </section>
  <section id="missing" hidden>
    <h1>This invite link is incomplete</h1>
    <p>Open the full link from your invitation again. If you reloaded this page, that's why: the page forgets the secret part of the link as soon as it reads it.</p>
    <a class="button secondary" href="${DOWNLOAD_URL}">Download Yoke for Mac</a>
  </section>
</main>
<script>${script}</script>
</body>
</html>
`;

let csp: Promise<string> | undefined;

async function policy(): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(script));
  const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
  return [
    "default-src 'none'",
    `script-src 'sha256-${hash}'`,
    "style-src 'unsafe-inline'",
    "connect-src 'none'",
    "img-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export async function joinResponse(): Promise<Response> {
  csp ??= policy();
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": await csp,
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

export { html as JOIN_HTML };
