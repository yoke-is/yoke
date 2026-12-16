// An attachment shown as a square thumbnail: an image, or a PDF's first page with a PDF tag.
// Clicking it opens the attachment large. Its bottom right corner is kept free for the
// attachment's own actions.
import { imageData, imageRef, loadedImage } from "../chatImages";
import { File, FileText } from "lucide";
import type { SentFile } from "../attachLogic";
import { h } from "../dom";
import { icon } from "./icons";
import { openViewer } from "./attachmentViewer";
import { whenNear } from "./messageImage";
import { toast } from "./toast";
import type { UiError } from "../logic";

export interface Tile {
  name: string;
  /** A data URL, or a thread's image reference fetched when the tile comes near the view. */
  picture: string;
  pdf: boolean;
  /** Where the file is, for a PDF's other pages and the tooltip. */
  path?: string;
  /** The picture to open large when it is better than the thumbnail (data URL). */
  large?: string;
  /** A remove button, for the composer. */
  remove?: HTMLElement;
}

export function attachmentTile(t: Tile): HTMLElement {
  const ref = imageRef(t.picture);
  let shown: string | null = ref ? loadedImage(t.picture) ?? null : t.picture;
  const img = h("img", { class: "attach-thumb", alt: t.name, ...(shown ? { src: shown } : {}) }) as HTMLImageElement;
  const open = h("button", { type: "button", class: "attach-open", "aria-label": `Open ${t.name}${t.pdf && !/\.pdf$/i.test(t.name) ? " (PDF)" : ""}` }, img) as HTMLButtonElement;
  const tile = h(
    "span",
    { class: `attach-chip attach-image attach-tile${t.pdf ? " pdf" : ""}${shown ? "" : " loading"}`, title: t.name, ...(t.path ? { "data-path": t.path } : {}) },
    open,
    t.pdf ? h("span", { class: "attach-kind", "aria-hidden": "true" }, "PDF") : null,
    // Kept for the attachment's own actions (bottom right).
    h("span", { class: "attach-actions-slot" }),
    t.remove ?? null,
  );
  if (!shown) {
    whenNear(tile, () => {
      imageData(t.picture).then(
        (data) => { shown = data; img.src = data; tile.classList.remove("loading"); },
        () => { tile.classList.remove("loading"); tile.classList.add("missing"); open.disabled = true; img.alt = `${t.name} (couldn't load)`; },
      );
    });
  }
  open.addEventListener("click", () => {
    const picture = t.large ?? shown;
    if (!picture) return;
    // A redraw while the viewer is open replaces this tile: focus goes back to the one in its place.
    const msg = tile.closest("[data-msg]")?.getAttribute("data-msg");
    const scope = msg ? `[data-msg="${CSS.escape(msg)}"]` : ".vc-box";
    const opener = () => (open.isConnected || !t.path ? open : [...document.querySelectorAll<HTMLElement>(`${scope} .attach-tile`)].find((x) => x.dataset.path === t.path)?.querySelector<HTMLElement>(".attach-open") ?? null);
    openViewer({ name: t.name, picture, ...(t.pdf ? { pdf: { path: t.path } } : {}) }, opener);
  });
  return tile;
}

type Reveal = (path: string) => Promise<void>;

/** Shows a file selected in Finder through the host's app. */
let reveal: Reveal = async (path) => {
  const app = await import("../app");
  await app.call("reveal_file", { path });
};
/** Test hook: how a file is shown in Finder. */
export function useReveal(r: Reveal) {
  reveal = r;
}

/** Which file name had focus (its message and path) when a redraw replaced it. */
let focused: string | null = null;

/** A redraw builds a message's file names anew: the one that had focus gets it back. Focus that
 *  moved elsewhere, or a click away that left `link` in place, forgets it. */
function keepFocus(link: HTMLElement, key: string) {
  link.addEventListener("focus", () => { focused = key; });
  link.addEventListener("blur", (e) => {
    if ((e as FocusEvent).relatedTarget) focused = null;
    else queueMicrotask(() => { if (link.isConnected) focused = null; });
  });
  if (focused !== key) return;
  queueMicrotask(() => {
    const now = document.activeElement;
    if (link.isConnected && (!now || now === document.body)) link.focus({ preventScroll: true });
  });
}

/** A picture's file name under its thumbnail: for the host, a link that shows the file in
 *  Finder; for a guest, or a file with no path, just the name. */
function caption(f: SentFile, host: boolean, msg?: string): HTMLElement {
  const path = f.path;
  if (!host || !path) return h("span", { class: "attach-caption", title: f.name }, f.name);
  const link = h("button", { type: "button", class: "attach-caption link", title: `Show ${f.name} in Finder` }, f.name) as HTMLButtonElement;
  if (msg) keepFocus(link, `${msg}\n${path}`);
  link.addEventListener("click", () => {
    reveal(path).catch((e: Partial<UiError>) => {
      // Stop's refusal and "not on this Mac" are written for the person; anything else isn't.
      toast(e?.kind === "stopped" || e?.kind === "refused" ? e.message ?? "" : "Finder couldn't show that file.");
    });
  });
  return link;
}

/** What a sent message carries: a thumbnail for each picture kept of a file, with its file name
 *  under it, and a named chip for any other file. `host`: this window is the host's, whose Mac
 *  the files are on; `msg`: the message's id, so a redraw keeps focus on a file name. Never a
 *  file's path: only its name shows. */
export function sentAttachmentStrip(files: SentFile[], host = false, msg?: string): HTMLElement {
  return h(
    "div",
    { class: "attach-strip sent" },
    ...files.map((f) =>
      f.picture
        ? h("div", { class: "attach-sent" }, attachmentTile({ name: f.name, picture: f.picture, pdf: f.pdf, path: f.path }), caption(f, host, msg))
        : h("span", { class: "attach-chip", title: f.name }, icon(f.pdf ? FileText : File, 14), h("span", { class: "attach-name" }, f.name)),
    ),
  );
}
