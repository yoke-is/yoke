/** Lets a hosted page be installed as an app: Add to Home Screen on a phone, Install in a desktop browser.
 *  The page's own manifest, name and icons are used when it has them. */

export const MANIFEST = "/__yoke/app.webmanifest";
export const ICON = "/__yoke/icon.svg";
/** Where an installed page opens, so that the relay hears of it and keeps it signed in. */
export const OPEN = "/__yoke/open";

const HERE = "https://preview.invalid";
/** The most of a page or its manifest that is read. A page's name and icons are in its head. */
const MOST_BYTES = 256 * 1024;
const MOST_NAME = 60;

/** `path` when it is one on this host that isn't Yoke's own, else the front page. */
export function insidePath(path: string | null): string {
  try {
    const url = new URL(path ?? "/", HERE);
    return url.origin === HERE && !url.pathname.startsWith("//") && !url.pathname.startsWith("/__yoke/") ? url.pathname + url.search + url.hash : "/";
  } catch { return "/"; }
}

const openAt = (path: string) => path === "/" ? OPEN : `${OPEN}?to=${encodeURIComponent(path)}`;

/** What may stand in a page's head; the first other tag ends one that isn't closed. */
const IN_HEAD = ["html", "head", "title", "meta", "link", "base", "style", "script", "noscript", "template"];

/** `page` with a manifest linked from its head, the only place browsers read one from. A browser asks for it
 *  without cookies unless its link says otherwise, and a private page answers nobody it doesn't know. */
export function installable(page: Response): Response {
  let linked = false, inert = 0; // Within a template, nothing is part of the page yet.
  const link = `<link rel="manifest" href="${MANIFEST}" crossorigin="use-credentials">`;
  return new HTMLRewriter()
    .on("template", { element(e) { inert++; e.onEndTag(() => { inert--; }); } })
    .on("link[rel]", { element(e) {
      if (!words(e.getAttribute("rel")).includes("manifest")) return;
      linked = true;
      try {
        if (new URL(e.getAttribute("href") ?? "", HERE).origin === HERE) e.setAttribute("crossorigin", "use-credentials");
      } catch { /* An address no browser can follow either. */ }
    } })
    // Only once the whole head has been read, so the page's own link is never missed.
    .on("head, html", { element(e) { e.onEndTag(end => { if (!linked) { linked = true; end.before(link, { html: true }); } }); } })
    .on("*", { element(e) { if (!linked && !inert && !IN_HEAD.includes(e.tagName)) { linked = true; e.before(link, { html: true }); } } })
    // A page of nothing but a title and scripts never leaves its head.
    .onDocument({ end(end) { if (!linked) end.append(link, { html: true }); } })
    .transform(page);
}

const words = (value: string | null) => (value ?? "").toLowerCase().split(/\s+/).filter(Boolean);

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", middot: "·", ndash: "–", mdash: "—", hellip: "…" };
const plain = (html: string) => html.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/gi, (all, dec?: string, hex?: string, name?: string) => {
  if (name) return Object.hasOwn(NAMED, name) ? NAMED[name]! : all;
  const code = dec ? Number(dec) : parseInt(hex!, 16);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
}).replace(/\s+/g, " ").trim();

interface Icon { src: string; sizes: string; type?: string }

/** An icon large enough to install with: browsers want 144 px or more, or one that scales. */
function icon(rel: string[], href: string | null, sizes: string | null, type: string | null): Icon | null {
  const apple = rel.includes("apple-touch-icon");
  if (!href || !(apple || rel.includes("icon"))) return null;
  let url: URL;
  try { url = new URL(href, HERE); } catch { return null; }
  if (url.protocol !== "https:" && url.protocol !== "data:") return null;
  const svg = type === "image/svg+xml" || /\.svg$/i.test(url.pathname) || href.startsWith("data:image/svg+xml");
  const said = svg ? "any" : words(sizes).find(s => s === "any" || Number(/^(\d+)x\d+$/.exec(s)?.[1] ?? 0) >= 144);
  // An Apple icon that says no size is 180 px, the one Apple asks for.
  const size = said ?? (apple && !sizes ? "180x180" : undefined);
  if (!size) return null;
  return { src: url.origin === HERE ? url.pathname + url.search : url.href, sizes: size, ...(svg ? { type: "image/svg+xml" } : type ? { type } : {}) };
}

/** What a page that has no manifest is installed as: its title, or `fallback`, and its own icons. */
export async function manifestFor(page: Response, fallback: string): Promise<Record<string, unknown>> {
  let title = "", within = false, done = false, drawing = 0;
  const icons: Icon[] = [];
  if (page.ok && page.headers.get("content-type")?.startsWith("text/html")) {
    const read = new HTMLRewriter()
      // A drawing in the page can have a title of its own.
      .on("svg", { element(e) {
        drawing++;
        // One that closes itself has no end tag to wait for.
        try { e.onEndTag(() => { drawing--; }); } catch { drawing--; }
      } })
      .on("title", {
        element() { within = !done && !drawing; done ||= within; },
        text(t) { if (within) { title += t.text; if (t.lastInTextNode) within = false; } },
      })
      .on("link[rel]", { element(e) {
        const found = icon(words(e.getAttribute("rel")), e.getAttribute("href"), e.getAttribute("sizes"), e.getAttribute("type"));
        if (found && icons.length < 10) icons.push(found);
      } })
      .transform(page);
    await textWithin(read);
  }
  const name = [...(plain(title) || fallback)].slice(0, MOST_NAME).join("");
  const letter = /[\p{L}\p{N}]/u.exec(name)?.[0] ?? "Y";
  return {
    id: "/", name, start_url: OPEN, scope: "/", display: "standalone",
    // Only when the page has none: a browser takes one that scales over the page's own.
    icons: icons.length ? icons : [{ src: `${ICON}?letter=${encodeURIComponent(letter)}`, sizes: "any", type: "image/svg+xml" }],
  };
}

/** Whether `answer` to `request` is a manifest: many are served as plain JSON. */
export function isManifest(request: Request, answer: Response): boolean {
  const type = answer.headers.get("content-type")?.split(";")[0]!.trim().toLowerCase();
  return answer.status === 200 && (type === "application/manifest+json" || (type === "application/json" && request.headers.get("sec-fetch-dest") === "manifest"));
}

/** The page's own manifest, which is at `at`, opening through Yoke. One that can't be read, or that starts on
 *  another site, goes as it is. */
export async function throughYoke(manifest: Response, at: URL): Promise<Response> {
  const text = await textWithin(manifest.clone());
  try {
    const own = JSON.parse(text ?? "") as Record<string, unknown> | null;
    if (!own || typeof own !== "object" || Array.isArray(own)) return manifest;
    const start = own.start_url && typeof own.start_url === "string" ? new URL(own.start_url, at) : new URL("/", at);
    if (start.host !== at.host) return manifest;
    const path = insidePath(start.pathname + start.search + start.hash);
    const headers = new Headers(manifest.headers);
    headers.delete("content-length");
    // Its id is its start address when it says none, and must stay that one. Its scope has to hold both
    // where it opens and where that leads; without one it would be Yoke's own folder.
    return new Response(JSON.stringify({ ...own, id: own.id ?? path, start_url: openAt(path), scope: "/" }), { status: manifest.status, headers });
  } catch { return manifest; }
}

/** All of `body`, or null past the most that is read. */
async function textWithin(body: Response): Promise<string | null> {
  if (!body.body) return "";
  const reader = body.body.getReader(), decoder = new TextDecoder();
  let text = "", size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    if ((size += value.byteLength) > MOST_BYTES) { await reader.cancel().catch(() => {}); return null; }
    text += decoder.decode(value, { stream: true });
  }
}

/** A page without an icon gets its first letter. */
export function letterIcon(asked: string | null): string {
  const letter = /^[\p{L}\p{N}]$/u.test(asked ?? "") ? asked!.toUpperCase() : "Y";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" fill="#ffb200"/><text x="256" y="256" dy=".36em" text-anchor="middle" font-family="system-ui,-apple-system,sans-serif" font-weight="700" font-size="300" fill="#15140f">${letter}</text></svg>`;
}

/** The project's part of a page's address, as a name: `shop-stats` is Shop stats. */
export function nameFromHost(host: string): string {
  const slug = host.split("--ydp-")[0]!.replace(/-+/g, " ").trim();
  return slug ? slug[0]!.toUpperCase() + slug.slice(1) : "Yoke page";
}
