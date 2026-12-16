// An attachment or a message's image, shown large over the window. A PDF opens on the picture
// of its first page and fills in the rest, a few pages at a time, as the person scrolls.
import { Copy, Download, MessageSquare, Pencil, Share2 } from "lucide";
import { button, h } from "../dom";
import { browserGuest } from "../platform";
import { icon, iconButton, type Icon } from "./icons";
import { copyDisplayedImage, isShareableImage } from "./imageClipboard";
import { writeClipboard } from "./copyButton";

export interface Viewed {
  name: string;
  /** The picture to show (a PDF's first page), as a data URL. */
  picture: string;
  /** A PDF, and where it is on this Mac when it is. */
  pdf?: { path?: string };
}

export interface ViewerActions {
  copy: () => Promise<void>;
  /** True after saving the image, false when the person dismisses the picker. */
  download: () => Promise<boolean>;
  /** Opens Chat after the image viewer closes. */
  chat?: () => void;
}

/** Pages drawn per request; the next ones come as the person scrolls near the end. */
const BATCH = 4;
/** How far below the view the next pages start loading. */
const AHEAD = "1200px";
/** The maximum URL accepted by the native open_url command. */
const MAX_OPEN_URL = 4096;

interface Pages {
  total: number;
  pages: string[];
}
type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/** The backend and who this window is in the project on screen. */
let backend = async (): Promise<{ call: Call; host: boolean }> => {
  const [app, { roleIn }] = await Promise.all([import("../app"), import("../role")]);
  return { call: app.call as Call, host: roleIn(app.state.selected) === "host" };
};
/** Test hook: where PDF pages and native viewer actions go. */
export function useViewerBackend(b: typeof backend) {
  backend = b;
}

/** Show `v` large; Escape, Close or a click outside it closes it and gives focus back to `opener`
 *  (or to what it returns then, for an opener a redraw may have replaced). */
export function openViewer(v: Viewed, opener?: HTMLElement | null | (() => HTMLElement | null), actions?: ViewerActions): HTMLElement | null {
  if (document.querySelector(".image-scrim")) return null;
  const label = v.pdf ? "Close PDF" : "Close image";
  const close = h("button", { type: "button", class: "btn viewer-close", "aria-label": label }, "Close");
  const detail = h("span", { class: "viewer-detail" }, v.pdf ? "PDF" : "");
  const head = h("div", { class: "viewer-head" }, h("span", { class: "viewer-name", title: v.name }, v.name), detail, close);
  const first = h("img", { src: v.picture, alt: v.pdf ? `${v.name}, page 1` : v.name });
  const body = v.pdf
    ? h("div", { class: "viewer-pages", tabindex: "0", role: "region", "aria-label": `${v.name}, pages` }, first)
    : first;
  const note = h("p", { class: "viewer-note", role: "status" });
  const share = !v.pdf && !browserGuest && isShareableImage(v.picture) ? shareActions(first, note) : null;
  const tools = !v.pdf && actions ? imageActions(actions, note, () => shut(), share?.trigger) : share ? [share.trigger] : [];
  const bar = tools.length ? h("div", { class: "viewer-actions", role: "group", "aria-label": "Image actions" }, ...tools) : null;
  note.hidden = !bar;
  const dialog = h("div", { class: v.pdf ? "image-dialog viewer pdf" : "image-dialog viewer", role: "dialog", "aria-modal": "true", "aria-label": v.name }, head, body, bar, share?.panel, note);
  const scrim = h("div", { class: "image-scrim" }, dialog);
  let watcher: IntersectionObserver | null = null;
  const shut = () => {
    document.removeEventListener("keydown", key, true);
    watcher?.disconnect();
    scrim.remove();
    (typeof opener === "function" ? opener() : opener)?.focus();
  };
  const key = (e: KeyboardEvent) => {
    // Removed some other way (the window redrawn under it): Escape is no longer the viewer's.
    if (!scrim.isConnected) return document.removeEventListener("keydown", key, true);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (share && !share.panel.hidden) share.dismiss();
      else shut();
    }
  };
  close.addEventListener("click", shut);
  scrim.addEventListener("click", (e) => {
    if (e.target === scrim) shut();
  });
  // Focus stays in the viewer, including the open share options or scrollable PDF pages.
  dialog.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    e.preventDefault();
    const stops: HTMLElement[] = v.pdf ? [close, body] : [close, ...tools.flatMap((tool) =>
      share && !share.panel.hidden && tool === share.trigger ? [tool, ...share.controls.filter((control) => !control.disabled)] : [tool],
    )];
    const at = stops.indexOf(document.activeElement as HTMLElement);
    const next = at < 0 ? (e.shiftKey ? stops.length - 1 : 0) : (at + (e.shiftKey ? stops.length - 1 : 1)) % stops.length;
    stops[next].focus();
  });
  if (share) dialog.addEventListener("click", (e) => {
    if (share.panel.hidden || !(e.target instanceof Node)) return;
    if (!share.trigger.contains(e.target) && !share.panel.contains(e.target)) {
      share.dismiss(share.panel.contains(document.activeElement));
    }
  });
  document.addEventListener("keydown", key, true);
  document.body.append(scrim);
  close.focus();
  if (v.pdf) void showPages(v, body, detail, note, () => scrim.isConnected, (w) => (watcher = w));
  return scrim;
}

function imageActions(actions: ViewerActions, note: HTMLElement, close: () => void, share?: HTMLButtonElement) {
  let busy = false;
  const run = async (act: () => Promise<boolean>, success: string, failure: string) => {
    if (busy) return;
    busy = true;
    const controls = [copy, download];
    for (const button of controls) button.setAttribute("aria-disabled", "true");
    note.textContent = "";
    try {
      if (await act()) note.textContent = success;
    } catch {
      note.textContent = failure;
    } finally {
      busy = false;
      for (const button of controls) button.removeAttribute("aria-disabled");
    }
  };
  const copy = iconButton(Copy, "Copy", () => void run(async () => {
    await actions.copy();
    return true;
  }, "Image copied.", "Couldn't copy the image. Try again."), "viewer-action");
  const download = iconButton(Download, "Download", () => void run(() => actions.download(), "Image saved.", "Couldn't save the image. Try again."), "viewer-action");
  const unavailable = (node: Icon, name: string, title = `${name} (coming soon)`) => h("button", {
    type: "button", class: "viewer-action", "aria-label": name, "aria-disabled": "true", title,
  }, icon(node));
  const ask = actions.chat;
  const noContext = "No text or labeled items in this selection.";
  if (!ask) note.textContent = noContext;
  const chat = ask ? iconButton(MessageSquare, "Chat", () => {
    close();
    ask();
  }, "viewer-action") : unavailable(MessageSquare, "Chat", noContext);
  return [copy, download, unavailable(Pencil, "Annotate"), ...(share ? [share] : []), chat];
}

function shareActions(image: HTMLImageElement, note: HTMLElement) {
  const panel = h("div", { class: "viewer-share-options", id: "viewer-share-options", role: "group", "aria-label": "Share image", hidden: "" });
  const caption = h("textarea", { rows: "2" });
  const captionField = h("label", { class: "viewer-share-caption" }, "Caption", caption);
  let busy = false;
  const trigger = iconButton(Share2, "Share", () => {
    if (busy) return;
    if (!panel.hidden) {
      dismiss();
      return;
    }
    panel.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    controls[0].focus();
  }, "viewer-action");
  trigger.setAttribute("aria-controls", panel.id);
  trigger.setAttribute("aria-expanded", "false");

  function dismiss(focus = true) {
    panel.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    if (focus) trigger.focus();
  }

  const run = async (action: (picture: string) => Promise<string>, failure: string, keepOpen = false) => {
    if (busy) return;
    busy = true;
    if (!keepOpen) dismiss();
    trigger.setAttribute("aria-disabled", "true");
    note.textContent = "";
    try {
      const picture = image.src;
      if (!isShareableImage(picture)) throw new Error("The image changed.");
      note.textContent = await action(picture);
    } catch (error) {
      note.textContent = (error as { kind?: string } | null)?.kind === "stopped"
        ? "Resume Yoke to share this image." : failure;
    } finally {
      busy = false;
      trigger.removeAttribute("aria-disabled");
    }
  };

  const open = (label: string, destination: string, url: string, prefill: boolean) => button(label, () => void run(async () => {
    const text = caption.value;
    const hasCaption = !!text.trim();
    const link = new URL(url);
    if (prefill && hasCaption) link.searchParams.set("text", text);
    const fits = link.href.length <= MAX_OPEN_URL;
    const { call } = await backend();
    await call("open_url", { url: fits ? link.href : url });
    if (hasCaption && !fits) return "The caption was too long for the composer link. Use Copy caption to paste it in your post.";
    if (hasCaption && !prefill) return `Use Copy caption and add the image to your post in ${destination}.`;
    if (hasCaption && destination === "LinkedIn") return "Add the image to your post. Use Copy caption if LinkedIn leaves the caption blank.";
    return `Add the image to your post in ${destination}.`;
  }, `Couldn't open ${destination}. Try again.`));

  const native = button("Share via macOS", () => void run(async (picture) => {
    const { left, top, right, bottom } = trigger.getBoundingClientRect();
    const { call } = await backend();
    await call("share_image", { picture, rect: { left, top, right, bottom } });
    return "";
  }, "Couldn't open the macOS share sheet. Try again."));
  const copyCaption = button("Copy caption", () => void run(async () => {
    await writeClipboard(caption.value);
    return "Caption copied.";
  }, "Couldn't copy the caption. Try again.", true));
  copyCaption.disabled = true;
  caption.addEventListener("input", () => { copyCaption.disabled = !caption.value.trim(); });
  const destinations = [
    open("Open X composer", "X", "https://x.com/intent/tweet", true),
    open("Open LinkedIn composer", "LinkedIn", "https://www.linkedin.com/feed/?shareActive=true", true),
    open("Open Facebook", "Facebook", "https://www.facebook.com/", false),
  ];
  const copyImage = button("Copy image", () => void run(async (picture) => {
    await copyDisplayedImage(image, picture);
    return "Image copied.";
  }, "Couldn't copy the image. Try again."));
  const controls = [native, caption, copyCaption, ...destinations, copyImage];
  panel.append(native, captionField, copyCaption, ...destinations, copyImage);
  return { trigger, panel, controls, dismiss };
}

/** Fill `pages` with the PDF's pages, a batch at a time as the end comes near. The first page
 *  shows the picture kept of it until its sharper copy arrives. */
async function showPages(v: Viewed, pages: HTMLElement, detail: HTMLElement, note: HTMLElement, open: () => boolean, watch: (w: IntersectionObserver) => void) {
  let shown = 1;
  let total = 1;
  /** Says how much of the PDF is showing, and why not the rest. */
  const partial = (why: string) => {
    note.textContent = `${shown === 1 ? "Showing the first page only." : `Showing pages 1–${shown} of ${total}.`} ${why}`;
    note.hidden = false;
  };
  const failed = (e: unknown) => partial((e as { message?: string }).message ?? String(e));
  const path = v.pdf?.path;
  if (!path) return partial("The PDF isn't on this Mac.");
  const { call, host } = await backend();
  if (!open()) return;
  if (!host) return partial("The PDF is on the project owner's Mac.");
  let loading = false;
  const more = h("div", { class: "viewer-more", "aria-hidden": "true" });
  const add = (got: Pages) => {
    total = got.total;
    for (const src of got.pages) pages.insertBefore(h("img", { src, alt: `${v.name}, page ${++shown}` }), more);
    if (shown >= total) more.remove();
    else if (!got.pages.length) {
      more.remove();
      partial("The rest couldn't be drawn.");
    }
  };
  const load = async () => {
    if (loading || !more.isConnected) return;
    loading = true;
    try {
      const got = await call<Pages>("pdf_pages", { path, from: shown, count: BATCH });
      if (open()) add(got);
    } catch (e) {
      more.remove();
      if (open()) failed(e);
    } finally {
      loading = false;
    }
  };
  pages.append(more);
  try {
    const got = await call<Pages>("pdf_pages", { path, from: 0, count: BATCH });
    if (!open()) return;
    detail.textContent = got.total === 1 ? "PDF · 1 page" : `PDF · ${got.total} pages`;
    const [first, ...rest] = got.pages;
    if (first) pages.querySelector("img")?.setAttribute("src", first);
    add({ total: got.total, pages: first ? rest : [] });
  } catch (e) {
    more.remove();
    return failed(e);
  }
  if (!more.isConnected) return;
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
