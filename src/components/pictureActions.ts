// Copy and Download on each picture of a message, and Download all on a message with several.
import { Check, Copy, Download, ImageDown } from "lucide";
import { call } from "../app";
import type { SentFile } from "../attachLogic";
import { chat } from "../chat";
import { imageData, imageRef, isUnshowable } from "../chatImages";
import { button, focusKeyed, h } from "../dom";
import { hostOnlyMark } from "../imessageLogic";
import { plainWords } from "../logic";
import { parseMarkdown } from "../markdown";
import { COPIED_MS } from "./copyButton";
import { icon, iconButton } from "./icons";
import { copyPicture } from "./imageClipboard";
import type { ImageTools } from "./messageImage";
import { toast } from "./toast";

/** A picture a message shows. */
export interface MessagePicture {
  /** A data URL, or a thread's image reference. */
  src: string;
  /** Its caption or file name, which names the saved file. */
  name: string;
  /** Which of the message's pictures it is, from 1. */
  index: number;
  /** The file on this Mac it was attached from, and the message that attached it. */
  original?: { msg: string; path: string };
}

/** The pictures a message shows, in order: those in its words, then those it attached. `original`:
 *  the message's id, when the files it names are on this Mac. */
export function messagePictures(text: string, files: SentFile[] = [], original?: string, owner?: object): MessagePicture[] {
  const own = /data:image|yoke-image:/i.test(text) ? parseMarkdown(text, owner).flatMap((b) => (b.kind === "image" ? [{ src: b.src, name: b.alt }] : [])) : [];
  const sent = files.flatMap((f) => (f.picture && !f.pdf ? [{ src: f.picture, name: f.name, ...(original && f.path ? { original: { msg: original, path: f.path } } : {}) }] : []));
  return [...own, ...sent].map((p, i) => ({ ...p, index: i + 1 }));
}

const dataOf = (project: string, src: string): string | Promise<string> => (imageRef(src) ? imageData(src, project) : src);

/** The buttons for each attached file of `files` that is a picture among `pictures`, as
 *  `messagePictures` listed them. */
export function attachedButtons(project: string, key: string, files: SentFile[], pictures: MessagePicture[], where = "chat"): (f: SentFile) => HTMLElement[] {
  // The attached ones come last, in the order of their files.
  const pictured = files.filter((f) => f.picture && !f.pdf);
  return (f) => {
    const at = pictured.indexOf(f);
    return at < 0 ? [] : pictureButtons(project, key, pictures[pictures.length - pictured.length + at], "attach-action picture-action", where);
  };
}

/** Downloads under way, with the buttons drawn for each, so another press doesn't save it twice.
 *  Marked rather than disabled: a disabled button drops the keyboard's focus. */
const saving = new Map<string, Set<HTMLButtonElement>>();

async function download(key: string, project: string, pictures: MessagePicture[]) {
  if (saving.has(key)) return;
  const buttons = new Set(drawn(key));
  saving.set(key, buttons);
  buttons.forEach((b) => b.setAttribute("aria-disabled", "true"));
  const one = pictures.length === 1;
  try {
    const read = await Promise.all(pictures.map(async (p) => {
      // Its bytes don't draw, so there is no picture to save.
      if (isUnshowable(p.src, project)) return null;
      const data = await Promise.resolve(dataOf(project, p.src)).catch(() => null);
      return data && { name: p.name.trim() || `Picture ${p.index}`, data, ...p.original };
    }));
    const ready = read.filter((p) => p !== null && p !== "");
    if (!ready.length) return void toast(one ? "Couldn't load that picture. Try again." : "Couldn't load those pictures. Try again.");
    const names = await call<string[]>("picture_download", { id: project, pictures: ready });
    const left = pictures.length - ready.length;
    if (one) toast(`Saved ${names[0]} to Downloads.`, { plain: true, ...hostOnlyMark(chat.threads.get(project), key.slice(project.length + 1).split(":")[0]!) });
    else toast(left ? `Saved ${ready.length} of ${pictures.length} pictures to Downloads. The rest couldn't be loaded.` : `Saved ${ready.length} pictures to Downloads.`);
  } catch (e) {
    toast(`Couldn't save ${one ? "that picture" : "those pictures"}: ${plainWords(call, e, { from: "Yoke", failed: "something went wrong." })}`);
  } finally {
    saving.delete(key);
    buttons.forEach((b) => b.removeAttribute("aria-disabled"));
  }
}

const drawn = (key: string) => [...document.querySelectorAll<HTMLButtonElement>("button[data-saves]")].filter((b) => b.dataset.saves === key);

/** Marks `b` as the button that saves `key`, waiting when that is already under way. */
function saves(b: HTMLButtonElement, key: string): HTMLButtonElement {
  b.dataset.saves = key;
  const under = saving.get(key);
  if (under) {
    under.add(b);
    b.setAttribute("aria-disabled", "true");
  }
  return b;
}

/** Copy and Download for one picture of the message at `key`. `where` tells the message's copies on
 *  the page apart, for the keyboard's place across a redraw. */
export function pictureButtons(project: string, key: string, picture: MessagePicture, cls: string, where = "chat"): HTMLButtonElement[] {
  const id = `${project}:${key}:${picture.index}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const show = (done: boolean) => {
    const label = done ? "Copied" : "Copy picture";
    copy.replaceChildren(icon(done ? Check : Copy));
    copy.setAttribute("aria-label", label);
    copy.title = label;
  };
  const copy = iconButton(Copy, "Copy picture", () => {
    // Through a promise, so a missing clipboard (it throws) fails like a refused write. The write
    // itself starts in the click, which a browser asks for.
    new Promise<void>((resolve) => resolve(copyPicture(dataOf(project, picture.src)))).then(
      () => {
        show(true);
        clearTimeout(timer);
        timer = setTimeout(() => show(false), COPIED_MS);
      },
      (e) => {
        console.error("copy picture", e);
        toast("Couldn't copy that picture. Try again.");
      },
    );
  }, cls);
  const save = saves(iconButton(Download, "Download picture", () => void download(id, project, [picture]), cls), id);
  copy.classList.add("picture-copy");
  return [focusKeyed(copy, `picture-copy:${where}:${id}`), focusKeyed(save, `picture-save:${where}:${id}`)];
}

/** The toolbar of a picture nobody reacts to here, such as one in your own message: Copy and Download. */
export function pictureTools(project: string, key: string, where = "chat"): ImageTools {
  return ({ src, alt, index }) => h("div", { class: "image-feedback" },
    h("div", { class: "image-tools", role: "toolbar", "aria-label": `${alt || "Image"}: actions` }, ...pictureButtons(project, key, { src, name: alt, index }, "image-tool", where)));
}

/** Download all for the message at `key`, when it shows two pictures or more. */
export function downloadAll(project: string, key: string, pictures: MessagePicture[], where = "chat"): HTMLButtonElement[] {
  if (pictures.length < 2) return [];
  const id = `${project}:${key}:all`;
  const label = `Download all ${pictures.length} pictures`;
  const b = saves(button(icon(ImageDown, 14), () => void download(id, project, pictures), "download-all"), id);
  b.setAttribute("aria-label", label);
  b.dataset.tip = "Download all";
  return [focusKeyed(b, `picture-save:${where}:${id}`)];
}
