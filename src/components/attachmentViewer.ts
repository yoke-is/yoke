// An attachment or a message's image, shown large over the window. A PDF opens on the picture
// of its first page and fills in the rest, a few pages at a time, as the person scrolls.
import { h } from "../dom";

export interface Viewed {
  name: string;
  /** The picture to show (a PDF's first page), as a data URL. */
  picture: string;
  /** A PDF, and where it is on this Mac when it is. */
  pdf?: { path?: string };
}

/** Pages drawn per request; the next ones come as the person scrolls near the end. */
const BATCH = 4;
/** How far below the view the next pages start loading. */
const AHEAD = "1200px";

interface Pages {
  total: number;
  pages: string[];
}
type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/** The backend and who this window is, loaded only when a PDF needs more pages. */
let backend = async (): Promise<{ call: Call; host: boolean }> => {
  const app = await import("../app");
  return { call: app.call as Call, host: app.state.role === "host" };
};
/** Test hook: where a PDF's pages come from. */
export function useViewerBackend(b: typeof backend) {
  backend = b;
}

/** Show `v` large; Escape, Close or a click outside it closes it and gives focus back to `opener`
 *  (or to what it returns then, for an opener a redraw may have replaced). */
export function openViewer(v: Viewed, opener?: HTMLElement | null | (() => HTMLElement | null)): HTMLElement | null {
  if (document.querySelector(".image-scrim")) return null;
  const label = v.pdf ? "Close PDF" : "Close image";
  const close = h("button", { type: "button", class: "btn viewer-close", "aria-label": label }, "Close");
  const detail = h("span", { class: "viewer-detail" }, v.pdf ? "PDF" : "");
  const head = h("div", { class: "viewer-head" }, h("span", { class: "viewer-name", title: v.name }, v.name), detail, close);
  const first = h("img", { src: v.picture, alt: v.pdf ? `${v.name}, page 1` : v.name });
  const body = v.pdf
    ? h("div", { class: "viewer-pages", tabindex: "0", role: "region", "aria-label": `${v.name}, pages` }, first)
    : first;
  const note = h("p", { class: "viewer-note", role: "status", hidden: "" });
  const dialog = h("div", { class: v.pdf ? "image-dialog viewer pdf" : "image-dialog viewer", role: "dialog", "aria-modal": "true", "aria-label": v.name }, head, body, note);
  const scrim = h("div", { class: "image-scrim" }, dialog);
  let watcher: IntersectionObserver | null = null;
  const shut = () => {
    document.removeEventListener("keydown", key, true);
    watcher?.disconnect();
    scrim.remove();
    (typeof opener === "function" ? opener() : opener)?.focus();
  };
  const key = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      shut();
    }
  };
  close.addEventListener("click", shut);
  scrim.addEventListener("click", (e) => {
    if (e.target === scrim) shut();
  });
  // Focus stays in the viewer: Close, and the pages when there are some to scroll.
  dialog.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    e.preventDefault();
    const stops: HTMLElement[] = v.pdf ? [close, body] : [close];
    const at = stops.indexOf(document.activeElement as HTMLElement);
    stops[(at + (e.shiftKey ? stops.length - 1 : 1)) % stops.length].focus();
  });
  document.addEventListener("keydown", key, true);
  document.body.append(scrim);
  close.focus();
  if (v.pdf) void showPages(v, body, detail, note, () => scrim.isConnected, (w) => (watcher = w));
  return scrim;
}

/** Fill `pages` with the PDF's pages after the first, a batch at a time as the end comes near. */
async function showPages(v: Viewed, pages: HTMLElement, detail: HTMLElement, note: HTMLElement, open: () => boolean, watch: (w: IntersectionObserver) => void) {
  const firstOnly = (why: string) => {
    note.textContent = `Showing the first page only. ${why}`;
    note.hidden = false;
  };
  const path = v.pdf?.path;
  if (!path) return firstOnly("The PDF isn't on this Mac.");
  const { call, host } = await backend();
  if (!open()) return;
  if (!host) return firstOnly("The PDF is on the host's Mac.");
  let shown = 1;
  let total = 1;
  let loading = false;
  const more = h("div", { class: "viewer-more", "aria-hidden": "true" });
  const load = async () => {
    if (loading || shown >= total) return;
    loading = true;
    try {
      const got = await call<Pages>("pdf_pages", { path, from: shown, count: BATCH });
      if (!open()) return;
      total = got.total;
      for (const src of got.pages) pages.insertBefore(h("img", { src, alt: `${v.name}, page ${++shown}` }), more);
      if (!got.pages.length) total = shown;
      if (shown >= total) more.remove();
    } catch (e) {
      more.remove();
      if (open()) firstOnly((e as { message?: string }).message ?? String(e));
    } finally {
      loading = false;
    }
  };
  try {
    // The first page is already showing: ask only how many there are and for the next few.
    const got = await call<Pages>("pdf_pages", { path, from: 1, count: BATCH });
    if (!open()) return;
    total = got.total;
    detail.textContent = total === 1 ? "PDF · 1 page" : `PDF · ${total} pages`;
    pages.append(...got.pages.map((src) => h("img", { src, alt: `${v.name}, page ${++shown}` })));
  } catch (e) {
    return firstOnly((e as { message?: string }).message ?? String(e));
  }
  if (shown >= total) return;
  pages.append(more);
  if (typeof IntersectionObserver === "undefined") return void load();
  const w = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) void load().then(() => {
      // Still in view once the batch is in (short pages): ask for the next one.
      const r = more.getBoundingClientRect();
      const box = pages.getBoundingClientRect();
      if (more.isConnected && r.top < box.bottom + 1200) void load();
    });
  }, { root: pages, rootMargin: AHEAD });
  w.observe(more);
  watch(w);
}
