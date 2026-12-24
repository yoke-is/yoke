// The invite landing page. The invite secret, and the room key (or, in a
// single-use invite, a one-time token in its place), ride in the URL fragment,
// which browsers never send to a server. The page reads it once, clears it from
// the address bar and history, and hands it to the app. It loads no analytics or
// other outside script, and its CSP forbids any network request.
//
// This page serves links on the relay's own address. Links on yoke.is open on the
// yoke.is site Worker's copy (yoke-is/yoke-site src/join.js); keep the two alike.

import { parseInvitePath } from "../../src/invitePath";

const DOWNLOAD_URL = "https://github.com/yoke-is/yoke/releases/latest/download/Yoke.dmg";

interface JoinWindow extends Pick<EventTarget, "addEventListener" | "removeEventListener"> {
  location: { hash: string; pathname: string; origin: string };
  history: { replaceState(data: unknown, unused: string, url: string): void };
  document: Pick<EventTarget, "addEventListener"> & {
    hidden: boolean;
    hasFocus(): boolean;
    getElementById(id: string): EventTarget & { hidden: boolean; href: string; className: string; textContent: string | null; after(node: unknown): void } | null;
  };
  setTimeout(fn: () => void, delay: number): number;
  clearTimeout(id: number): void;
  navigator?: { userAgent?: string; maxTouchPoints?: number };
}

/** Runs in the browser; it is embedded in the page with Function.prototype.toString. */
export function joinPage(w: JoinWindow, webRelay = "", webApp = "", parsePath = parseInvitePath): void {
  var frag = w.location.hash.replace(/^#/, "");
  var path = w.location.pathname;
  if (w.location.hash) w.history.replaceState(null, "", path);
  var invite = parsePath(path);
  var room = invite?.room.toLowerCase();
  var ok = !!room && /(^|&)[kw]=[^&]+/.test(frag) && /(^|&)i=[^&]+/.test(frag);
  var d = w.document;
  var download = d.getElementById("download")!;
  if (!ok) {
    d.getElementById("missing")!.hidden = false;
    download.hidden = false;
    return;
  }
  // The app reaches the room on the relay the link names, else on the one serving this page.
  if (!/(^|&)relay=[^&]+/.test(frag)) frag += "&relay=" + w.location.origin;
  var mac = d.getElementById("mac")!;
  var relay = ((frag.match(/(?:^|&)relay=([^&]+)/) || [])[1] || "").replace(/\/$/, "").toLowerCase();
  // The deployed web app must be ready on the relay named in the invitation. It opens both
  // kinds of invite: one with the room key, and a single-use one, whose token it uses to ask
  // the host's app for the key.
  var app = relay === webRelay ? webApp : "";
  var open = d.getElementById("open")!;
  // A single-use invite works once. Opened in the browser on a Mac, it would be spent there
  // instead of in Yoke for Mac, so on a Mac that stays the main button, with the download under
  // it for someone who doesn't have it yet. iPadOS Safari reports a Mac too, but a Mac has no
  // touch points.
  var nav = w.navigator;
  var onMac = !!nav && /Macintosh/.test(nav.userAgent || "") && !((nav.maxTouchPoints || 0) > 0);
  var macFirst = !app || (onMac && !/(^|&)k=[^&]+/.test(frag));
  open.hidden = !app;
  download.hidden = !macFirst;
  if (macFirst) mac.className = "button";
  if (app && macFirst) {
    open.className = "mac";
    // The smaller link goes to the right of the main button.
    mac.after(open);
  }
  var status = d.getElementById("mac-status")!;
  var launchCheck = 0;
  function setFallback(show: boolean) {
    // The Mac app may have opened and taken a single-use invite: then the browser can't use it.
    var help = !macFirst ? "Yoke for Mac didn’t open? Join in your browser."
      : app ? "If Yoke for Mac didn’t open, download it and open this invite again, or join in your browser."
      : "Yoke for Mac didn’t open? Download it, then open this invite again.";
    status.textContent = show ? help : "";
    if (macFirst) {
      mac.className = show ? "mac" : "button";
      download.className = show ? "button" : "mac";
    }
  }
  function offerFallback() {
    if (d.hidden) return;
    // The browser's launch prompt can take focus. Offer help when the page is active again.
    if (!d.hasFocus()) w.addEventListener("focus", offerFallback, { once: true });
    else setFallback(true);
  }
  function cancelLaunchCheck() {
    w.clearTimeout(launchCheck);
    w.removeEventListener("focus", offerFallback);
  }
  mac.addEventListener("click", function () {
    cancelLaunchCheck();
    setFallback(false);
    launchCheck = w.setTimeout(offerFallback, 2000);
  });
  d.addEventListener("visibilitychange", function () { if (d.hidden) cancelLaunchCheck(); });
  w.addEventListener("pagehide", cancelLaunchCheck);
  // The project's name, as the host's app put it in the link. It is shown as
  // text only, so a hand-made link can't add markup. The invisible and bidi
  // characters the app drops from display names are dropped here too, so a name
  // can't show blank or reordered; joiners and variation selectors stay, for
  // emoji and the scripts that need them.
  var name = invite?.project || "";
  var raw = (frag.match(/(?:^|&)n=([^&]*)/) || [])[1];
  try {
    if (raw) name = decodeURIComponent(raw);
  } catch {
    // Fall back to the project's name in the path.
  }
  name = name
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufeff\uffa0\ufff0-\ufff8\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e00ff}\u{e01f0}-\u{e0fff}]/gu, "")
    .replace(/\s+/g, " ");
  // Whole characters as people see them (an emoji sequence is one), so the cap
  // never splits one; leading ones with nothing visible (a lone joiner) go.
  var parts: string[] =
    typeof Intl !== "undefined" && Intl.Segmenter
      ? Array.from(new Intl.Segmenter().segment(name.trim()), function (s) {
          return s.segment;
        })
      : Array.from(name.trim());
  var visible = /[^\s\u180b-\u180d\u180f\u200c\u200d\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u;
  while (parts.length && !visible.test(parts[0])) parts.shift();
  name = parts.slice(0, 40).join("").trim();
  var mark = d.getElementById("mark")!;
  mark.textContent = name ? parts[0].toUpperCase() : "";
  mark.hidden = !name;
  d.getElementById("name")!.textContent = name || "a Yoke project";
  // This hint describes the invitation; the relay still enforces the stored role.
  var legacyRole = (frag.match(/(?:^|&)r=([^&]*)/) || [])[1];
  var role = legacyRole || invite?.role;
  var action = role === "viewer" ? "view" : role === "owner" || role === "lead" || role === "collaborator" ? "collaborate on" : "join";
  d.getElementById("invitation")!.textContent = "You're invited to " + action;
  // The apps accept the original path and read display hints from its fragment.
  if (legacyRole === undefined && role) frag += "&r=" + role;
  if (raw === undefined && name) frag += "&n=" + encodeURIComponent(name);
  mac.href = "yoke://join/" + room + "#" + frag;
  if (app) open.href = app + "/join/" + room + "#" + frag;
  d.getElementById("invite")!.hidden = false;
}

const script = `(${joinPage.toString()})(window, document.documentElement.dataset.webJoinRelay, document.documentElement.dataset.webJoinApp, ${parseInvitePath.toString()});`;

const render = (relay = "", app = "") => `<!DOCTYPE html>
<html lang="en" data-web-join-relay="${relay}" data-web-join-app="${app}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Join a Yoke project</title>
<style>
  body { font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif; margin: 0; background: #faf9f6; color: #1d1d1b; }
  main { max-width: 34rem; margin: 12vh auto; padding: 0 1.5rem; }
  h1 { font-size: 1.6rem; margin: 0 0 .5rem; }
  a.button { display: inline-block; padding: .65rem 1.1rem; border-radius: .5rem; background: #1d1d1b; color: #fff; text-decoration: none; margin: .5rem .5rem .5rem 0; }
  a.mac { display: block; font-size: .875rem; margin-top: .75rem; color: #56564f; }
  .ways { display: flex; flex-wrap: wrap; align-items: center; column-gap: 1rem; }
  .ways a.button { margin-right: 0; }
  .ways a.mac { margin-top: 0; }
  a.button[hidden], a.mac[hidden] { display: none; }
  #mac-status { margin: .75rem 0 0; }
  #mac-status:empty { margin: 0; }
  .lede { font-size: 1.1rem; margin: 0 0 .6rem; color: #6b6b66; }
  .project { display: flex; align-items: center; gap: .75rem; font-size: 1.8rem; font-weight: 600; margin: 0 0 1.5rem; overflow-wrap: anywhere; }
  .mark { flex: none; display: grid; place-items: center; width: 2.6rem; height: 2.6rem; border-radius: .6rem; background: #1d1d1b; color: #faf9f6; font-size: 1.3rem; }
  .mark[hidden] { display: none; }
</style>
</head>
<body>
<main>
  <section id="invite" hidden>
    <p class="lede" id="invitation">You're invited to join</p>
    <h1 class="project"><span class="mark" id="mark" aria-hidden="true" hidden></span><span id="name"></span></h1>
    <div class="ways">
      <a class="button" id="open" href="#">Open in browser</a>
      <a class="mac" id="mac" href="#">Open in Yoke for Mac</a>
    </div>
    <p id="mac-status" role="status"></p>
  </section>
  <section id="missing" hidden>
    <h1>This invite link is incomplete</h1>
    <p>Open the full link from your invitation again. If you reloaded this page, that's why: the page forgets the secret part of the link as soon as it reads it.</p>
  </section>
  <a class="mac" id="download" href="${DOWNLOAD_URL}" hidden>Download Yoke for Mac</a>
</main>
<script>${script}</script>
</body>
</html>
`;

let csp: Promise<string> | undefined;
const JOIN_HTML = render();
const browserApps = new Map([
  ["https://yoke.is", "https://app.yoke.is"],
  ["https://relay-staging.yoke.is", "https://app-staging.yoke.is"],
]);
const browserPages = new Map([...browserApps].map(([relay, app]) => [relay, render(relay, app)]));

export function webAppForRelay(relay = ""): string {
  return browserApps.get(relay) ?? "";
}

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

export async function joinResponse(webRelay?: string): Promise<Response> {
  csp ??= policy();
  return new Response(browserPages.get(webRelay ?? "") ?? JOIN_HTML, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": await csp,
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

export { JOIN_HTML };
