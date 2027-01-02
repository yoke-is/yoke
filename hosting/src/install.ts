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

/** `response` with Yoke's manifest linked, when it is a page: one the person opened, or a whole one that a script asked
 *  for, as a page that works offline does, and not a piece of one. The link goes first in the head: browsers use the first one, and only from there. The
 *  page's own manifest is still what it is installed as, since [`manifestFor`] answers with that. */
export function installable(request: Request, response: Response): Response {
  let whole = ["document", null].includes(request.headers.get("sec-fetch-dest"));
  const { pathname, search, origin } = new URL(request.url), page = insidePath(pathname + search);
  // With its host, since a page can say its addresses start elsewhere. With the cookie, which a browser leaves out unless told: a private page answers nobody it doesn't know.
  const link = `<link rel="manifest" href="${origin}${MANIFEST}${page === "/" ? "" : `?page=${encodeURIComponent(page)}`}" crossorigin="use-credentials">`;
  let linked = false;
  return new HTMLRewriter().onDocument({ doctype() { whole = true; } }).on("*", { element(e) {
    whole ||= e.tagName === "html" || e.tagName === "head";
    if (linked || e.tagName === "html") return;
    linked = true;
    if (!whole) return;
    if (e.tagName === "head") e.prepend(link, { html: true }); else e.before(link, { html: true });
  } }).transform(response);
}

const words = (value: string | null) => (value ?? "").toLowerCase().split(/\s+/).filter(Boolean);

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", middot: "·", ndash: "–", mdash: "—", hellip: "…" };
const decoded = (html: string) => html.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/gi, (all, dec?: string, hex?: string, name?: string) => {
  if (name) return Object.hasOwn(NAMED, name) ? NAMED[name]! : all;
  const code = dec ? Number(dec) : parseInt(hex!, 16);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
});

interface Icon { src: string; sizes: string; type?: string }

/** An icon large enough to install with: browsers want 144 px or more, or one that scales. */
function icon(at: URL, base: URL, rel: string[], href: string | null, sizes: string | null, type: string | null): Icon | null {
  const apple = rel.includes("apple-touch-icon");
  if (!href || !(apple || rel.includes("icon"))) return null;
  let url: URL;
  try { url = new URL(href, base); } catch { return null; }
  if (url.origin !== at.origin && url.protocol !== "https:" && url.protocol !== "data:") return null;
  const svg = type === "image/svg+xml" || /\.svg$/i.test(url.pathname) || href.startsWith("data:image/svg+xml");
  const said = svg ? "any" : words(sizes).find(s => s === "any" || Number(/^(\d+)x\d+$/.exec(s)?.[1] ?? 0) >= 144);
  // An Apple icon that says no size is 180 px, the one Apple asks for.
  const size = said ?? (apple && !sizes ? "180x180" : undefined);
  if (!size) return null;
  return { src: url.origin === at.origin ? url.pathname + url.search : url.href, sizes: size, ...(svg ? { type: "image/svg+xml" } : type ? { type } : {}) };
}

/** What the page at `at` is installed as: its own manifest, else its title, or `fallback`, and its own icons. `get`
 *  asks the hosted site for an address. */
export async function manifestFor(at: URL, get: (at: URL) => Promise<Response>, fallback: string): Promise<Record<string, unknown>> {
  const page = await get(at);
  let manifest = "", base: URL | undefined; // Where the page says its addresses start.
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
      .on("base[href]", { element(e) {
        try { base ??= new URL(decoded(e.getAttribute("href")!), at); } catch { /* As if it said none. */ }
      } })
      .on("link[rel]", { element(e) {
        const rel = words(e.getAttribute("rel"));
        if (rel.includes("manifest")) manifest ||= decoded(e.getAttribute("href") ?? "").trim();
        const found = icon(at, base ?? at, rel, decoded(e.getAttribute("href") ?? ""), e.getAttribute("sizes"), e.getAttribute("type"));
        if (found && icons.length < 10) icons.push(found);
      } })
      .transform(page);
    await textWithin(read);
  }
  const own = manifest && await ownManifest(manifest, at, base ?? at, get);
  if (own) return own;
  const name = [...(decoded(title).replace(/\s+/g, " ").trim() || fallback)].slice(0, MOST_NAME).join("");
  const letter = /[\p{L}\p{N}]/u.exec(name)?.[0] ?? "Y";
  return {
    id: at.pathname + at.search, name, start_url: openAt(at.pathname + at.search), scope: "/", display: "standalone",
    // Only when the page has none: a browser takes one that scales over the page's own.
    icons: icons.length ? icons : [{ src: `${ICON}?letter=${encodeURIComponent(letter)}`, sizes: "any", type: "image/svg+xml" }],
  };
}

/** `value`, a manifest or a part of one, with its addresses read from `at`. */
function placed(value: unknown, at: URL): unknown {
  if (Array.isArray(value)) return value.map(v => placed(v, at));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => {
    // A share target's are names of fields: `url` there is no address.
    if (key === "params") return [key, v];
    return [key, ["src", "url", "action"].includes(key) && typeof v === "string" ? new URL(v, at).href : placed(v, at)];
  }));
}

/** What a `data:` address holds. */
function inline(href: string): string {
  const [, base64, data] = /^data:[^,]*?(;base64)?,(.*)$/is.exec(href)!;
  const text = decodeURIComponent(data!.replace(/%(?![0-9a-f]{2})/gi, "%25"));
  return base64 ? new TextDecoder().decode(Uint8Array.from(atob(text), c => c.charCodeAt(0))) : text;
}

/** The manifest the page at `page` links as `href`, opening through Yoke; null when it is on another site or can't
 *  be read. */
async function ownManifest(href: string, page: URL, base: URL, get: (at: URL) => Promise<Response>): Promise<Record<string, unknown> | null> {
  try {
    let at = new URL(href, base), text: string | null;
    if (at.protocol === "data:") {
      text = inline(href);
      at = base;
    } else {
      if (at.origin !== page.origin) return null;
      const answer = await get(at);
      if (!answer.ok) return null;
      text = await textWithin(answer);
    }
    const own = placed(JSON.parse(text ?? ""), at) as Record<string, unknown> | null;
    if (!own || typeof own !== "object" || Array.isArray(own)) return null;
    let start = new URL("/", page);
    if (own.start_url && typeof own.start_url === "string") {
      const asked = new URL(own.start_url, at);
      if (asked.origin === page.origin) start = asked;
    }
    const path = insidePath(start.pathname + start.search + start.hash);
    // Its id is its start address when it says none, and must stay that one. Its scope has to hold both
    // where it opens and where that leads.
    return { ...own, id: own.id ?? path, start_url: openAt(path), scope: "/" };
  } catch { return null; }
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
