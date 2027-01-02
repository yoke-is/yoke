// An attachment shown as a square thumbnail: an image, or a PDF's first page with a PDF tag.
// Clicking it opens the attachment large. Its bottom right corner is kept free for the
// attachment's own actions.
import { imageData, imageRef, loadedImage } from "../chatImages";
import { File, FileText } from "lucide";
import { isCapturedScreenshot, type SentFile } from "../attachLogic";
import { h } from "../dom";
import { icon } from "./icons";
import { openViewer, type Viewed } from "./attachmentViewer";
import { onNextEvent } from "../messageReads";
import { whenNear } from "./messageImage";
import { toast } from "./toast";
import { stepFailed, stepTo, type Step } from "./viewerSteps";
import type { UiError } from "../logic";

type OpenImage = (image: Viewed, opener: () => HTMLElement | null, step: Step | null) => void;

export interface Tile {
  name: string;
  /** A data URL, or a thread's image reference fetched when the tile comes near the view. */
  picture: string;
  /** The project whose thread the picture is in; a reference to any other thread isn't fetched. */
  project?: string;
  pdf: boolean;
  /** Where the file is, for a PDF's other pages and the tooltip. */
  path?: string;
  /** The picture to open large when it is better than the thumbnail (data URL). */
  large?: string;
  /** A remove button, for the composer. */
  remove?: HTMLElement;
  /** The attachment's own actions, at its bottom right. */
  actions?: HTMLElement[];
  /** The viewer for a sent screenshot. */
  view?: OpenImage;
  /** For a sketch: opens its drawing in the sketch editor. */
  edit?: () => void;
  /** For a sent sketch: shows its file in Finder. */
  reveal?: () => void;
}

export function attachmentTile(t: Tile): HTMLElement {
  const ref = imageRef(t.picture);
  let shown: string | null = ref ? loadedImage(t.picture, t.project ?? null) ?? null : t.picture;
  const img = h("img", { class: "attach-thumb", alt: t.name, ...(shown ? { src: shown } : {}) }) as HTMLImageElement;
  const open = h("button", { type: "button", class: "attach-open", "aria-label": `Open ${t.name}${t.pdf && !/\.pdf$/i.test(t.name) ? " (PDF)" : ""}` }, img) as HTMLButtonElement;
  const tile = h(
    "span",
    { class: `attach-chip attach-image attach-tile${t.pdf ? " pdf" : ""}${shown ? "" : " loading"}`, title: t.name, ...(t.path ? { "data-path": t.path } : {}) },
    open,
    t.pdf ? h("span", { class: "attach-kind", "aria-hidden": "true" }, "PDF") : null,
    // Kept for the attachment's own actions (bottom right).
    h("span", { class: "attach-actions-slot" }, ...(t.actions ?? [])),
    t.remove ?? null,
  );
  const load = () => imageData(t.picture, t.project ?? null).then(
    (data) => { shown = data; img.src = data; tile.classList.remove("loading"); },
    () => { tile.classList.remove("loading"); tile.classList.add("missing"); open.disabled = true; img.alt = `${t.name} (couldn't load)`; },
  );
  if (!shown) onNextEvent(() => tile.classList.contains("missing"));
  if (!shown) whenNear(tile, () => void load());
  open.addEventListener("click", () => {
    const step = stepTo(open);
    // Stepped to in the viewer before it came near the view.
    if (!t.large && !shown && step) void load().then(() => (shown ? show(step) : stepFailed(step)));
    else show(step);
  });
  const show = (step: Step | null) => {
    const picture = t.large ?? shown;
    if (!picture) return;
    // A redraw while the viewer is open replaces this tile: focus goes back to the one in its place.
    const msg = tile.closest("[data-msg]")?.getAttribute("data-msg");
    const scope = msg ? `[data-msg="${CSS.escape(msg)}"]` : ".vc-box";
    const opener = () => (open.isConnected || !t.path ? open : [...document.querySelectorAll<HTMLElement>(`${scope} .attach-tile`)].find((x) => x.dataset.path === t.path)?.querySelector<HTMLElement>(".attach-open") ?? null);
    const viewed = { name: t.name, picture, ...(t.pdf ? { pdf: { path: t.path } } : {}), ...(t.edit ? { edit: t.edit } : {}), ...(t.reveal ? { reveal: t.reveal } : {}) };
    if (t.view) t.view(viewed, opener, step);
    else openViewer(viewed, opener, undefined, step);
  };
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

function showInFinder(path: string) {
  reveal(path).catch((e: Partial<UiError>) => {
    // Stop's refusal and "not on this Mac" are written for the person; anything else isn't.
    toast(e?.kind === "stopped" || e?.kind === "refused" ? e.message ?? "" : "Finder couldn't show that file.");
  });
}

/** Opens a sketch's drawing in the sketch editor; `orElse` runs instead when it can't be read. */
type Edit = (orElse?: () => void) => void;

/** A picture's file name under its thumbnail: for the host, a link that shows the file in
 *  Finder, or opens a sketch (`open`) in Yoke; for a guest, or a file with no path, just the name. */
function caption(f: SentFile, host: boolean, msg?: string, i = 0, open?: () => void): HTMLElement {
  const path = f.path;
  if (!host || !path) return h("span", { class: "attach-caption", title: f.name }, f.name);
  const link = h("button", { type: "button", class: "attach-caption link", title: open ? `Open ${f.name} in the sketch editor` : `Show ${f.name} in Finder` }, f.name) as HTMLButtonElement;
  // A redraw builds the name anew; keepingFocus hands focus to the one with the same key.
  if (msg) link.dataset.focusKey = `attach:${msg}\n${i}\n${path}`;
  link.addEventListener("click", open ?? (() => showInFinder(path)));
  return link;
}

/** What a sent message carries: a thumbnail for each picture kept of a file, with its file name
 *  under it, and a named chip for any other file. `project`: whose thread the message is in. `host`: this window is the host's, whose Mac
 *  the files are on; `msg`: the message's id, so a redraw keeps focus on a file name. Never a
 *  file's path: only its name shows. `actions`: the buttons for a file, such as
 *  the one that keeps it in the Library.
 *  `viewScreenshot` receives the kept image, independent of the source file. `edit`: what opens a
 *  file's drawing in the sketch editor, when it is a sketch. */
export function sentAttachmentStrip(files: SentFile[], project: string, host = false, msg?: string, actions?: (f: SentFile) => HTMLElement[], viewScreenshot?: OpenImage, edit?: (f: SentFile) => Edit | undefined): HTMLElement {
  const sent = (f: SentFile, i: number) => {
    const { path } = f;
    const draw = edit?.(f);
    const tile = attachmentTile({
      project, name: f.name, picture: f.picture!, pdf: f.pdf, path, actions: actions?.(f),
      view: isCapturedScreenshot(f) ? viewScreenshot : undefined,
      edit: draw && (() => draw()), reveal: draw && path ? () => showInFinder(path) : undefined,
    });
    // A sketch whose drawing is gone still opens here, as its picture.
    const open = draw && (() => draw(() => tile.querySelector<HTMLElement>(".attach-open")!.click()));
    return h("div", { class: "attach-sent" }, tile, caption(f, host, msg, i, open));
  };
  return h(
    "div",
    { class: "attach-strip sent" },
    ...files.map((f, i) =>
      f.picture
        ? sent(f, i)
        : h("span", { class: "attach-chip", title: f.name }, icon(f.pdf ? FileText : File, 14), h("span", { class: "attach-name" }, f.name), ...(actions?.(f) ?? [])),
    ),
  );
}
