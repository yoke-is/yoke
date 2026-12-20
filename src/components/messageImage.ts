import { h } from "../dom";
import { imageData, imageRef, loadedImage } from "../chatImages";
import { openViewer } from "./attachmentViewer";

/** Fetch each referenced image once it comes within a screen of view. */
const MARGIN = "600px";
/** An observer for each scroll box with pictures waiting in it; `null` is the window's. An observer's
 *  margin widens only its own root, and a scroll box in between clips what it holds, so a picture
 *  has to be watched from the box it scrolls in. */
const watchers = new Map<Element | null, { seen: IntersectionObserver; count: number }>();
const waiting = new WeakMap<Element, { show: () => void; box: Element | null }>();
/** Tells when a waiting element is laid out, which is when its scroll box can be known (it is made
 *  before it is on the page), and when it leaves the page. */
let placed: ResizeObserver | null = null;

/** The nearest box `el` scrolls in, or null when only the window is around it. */
function scrollBox(el: Element): Element | null {
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(p).overflowY)) return p;
  }
  return null;
}

function watch(el: Element, box: Element | null) {
  let w = watchers.get(box);
  if (!w) {
    const seen = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const it = e.isIntersecting && waiting.get(e.target);
        if (!it) continue;
        waiting.delete(e.target);
        unwatch(e.target, it.box);
        placed?.unobserve(e.target);
        it.show();
      }
    }, { root: box, rootMargin: MARGIN });
    watchers.set(box, w = { seen, count: 0 });
  }
  w.count++;
  w.seen.observe(el);
}

/** A box's observer goes with the last element in it, so a closed view isn't kept. */
function unwatch(el: Element, box: Element | null) {
  const w = watchers.get(box);
  if (!w) return;
  w.seen.unobserve(el);
  if (--w.count > 0 || !box) return;
  w.seen.disconnect();
  watchers.delete(box);
}

/** Run `show` once `el` comes within a screen of view. */
export function whenNear(el: Element, show: () => void) {
  if (typeof IntersectionObserver === "undefined") return show();
  waiting.set(el, { show, box: null });
  watch(el, null);
  if (typeof ResizeObserver === "undefined") return;
  placed ??= new ResizeObserver((entries) => {
    for (const { target } of entries) {
      const it = waiting.get(target);
      // Off the page it has no styles, so no box: it goes back to the window's observer.
      const box = scrollBox(target);
      if (!it || box === it.box) continue;
      unwatch(target, it.box);
      it.box = box;
      watch(target, box);
    }
  });
  placed.observe(el);
}

/** Controls to show on a message's image (its `index`th, from 1), or null for none. */
export type ImageTools = (image: { src: string; alt: string; index: number; img: HTMLImageElement }) => HTMLElement | null;

/** Embedded raster images never fetch a remote URL or depend on the sender's filesystem.
 *  `project`: whose thread the message is in. `missing` is told when the picture can't be shown. */
export function messageImage(src: string, alt: string, project: string | null, tools?: ImageTools, index = 1, missing?: () => void): HTMLElement {
  const ref = imageRef(src);
  const ready = ref ? loadedImage(src, project) : src;
  const lazy = ready === undefined;
  // Until it arrives, a blank picture of the image's own size takes its place, so the layout
  // is the same before and after and nothing above the view moves.
  const stand = lazy && ref?.size ? `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${ref.size.width}" height="${ref.size.height}"/>`)}` : undefined;
  const img = h("img", lazy ? (stand ? { src: stand, alt } : { alt }) : { src: ready, alt, loading: "lazy" }) as HTMLImageElement;
  const button = h("button", { type: "button", class: lazy ? (stand ? "message-image loading sized" : "message-image loading") : "message-image", "aria-label": `Enlarge ${alt || "image"}` }, img);
  let shown = ready ?? null;
  if (lazy) {
    whenNear(button, () => {
      imageData(src, project).then(
        (data) => { shown = data; img.src = data; button.classList.remove("loading", "sized"); },
        () => { button.classList.remove("loading"); button.classList.add("missing"); button.disabled = true; img.alt = `${alt || "Image"} (couldn't load)`; missing?.(); },
      );
    });
  } else if (missing) img.addEventListener("error", missing, { once: true });
  button.addEventListener("click", () => {
    if (shown !== null) openViewer({ name: alt || "Image", picture: shown }, button);
  });
  return h("div", { class: "message-media" }, button, tools?.({ src, alt, index, img }) ?? null, alt ? h("span", { class: "media-caption" }, alt) : null);
}
