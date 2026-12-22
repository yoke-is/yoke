import { h } from "../dom";
import { imageData, imageRef, loadedImage } from "../chatImages";
import { openViewer } from "./attachmentViewer";

/** Fetch each referenced image once it comes within a screen of view. As a `scrollMargin` it reaches
 *  inside the chat's scroll box; Safari before 26 doesn't know that, and loads an image once it shows. */
const MARGIN = "600px";
let watcher: IntersectionObserver | null = null;
const showing = new WeakMap<Element, () => void>();

/** Run `show` once `el` comes within a screen of view. */
export function whenNear(el: Element, show: () => void) {
  if (typeof IntersectionObserver === "undefined") return show();
  watcher ??= new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      watcher?.unobserve(e.target);
      showing.get(e.target)?.();
      showing.delete(e.target);
    }
  }, { scrollMargin: MARGIN } as IntersectionObserverInit);
  showing.set(el, show);
  watcher.observe(el);
}

/** Controls to show on a message's image (its `index`th, from 1), or null for none. */
export type ImageTools = (image: { src: string; alt: string; index: number; img: HTMLImageElement }) => HTMLElement | null;

/** Pictures the browser couldn't draw, so a redraw shows them flagged at once and nothing moves. */
const undrawable = new Set<string>();

/** Embedded raster images never fetch a remote URL or depend on the sender's filesystem.
 *  `project`: whose thread the message is in. `missing` is told when the picture can't be shown. */
export function messageImage(src: string, alt: string, project: string | null, tools?: ImageTools, index = 1, missing?: () => void): HTMLElement {
  const ref = imageRef(src);
  const ready = ref ? loadedImage(src, project) : src;
  const lazy = ready === undefined;
  // Until it arrives, a blank picture of the image's own size takes its place, so the layout
  // is the same before and after and nothing above the view moves.
  const stand = ref?.size ? `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${ref.size.width}" height="${ref.size.height}"/>`)}` : undefined;
  const img = h("img", lazy ? (stand ? { src: stand, alt } : { alt }) : { src: ready, alt, loading: "lazy" }) as HTMLImageElement;
  const button = h("button", { type: "button", class: lazy ? (stand ? "message-image loading sized" : "message-image loading") : "message-image", "aria-label": `Enlarge ${alt || "image"}` }, img);
  const caption = h("span", { class: "media-caption" }, alt);
  const media = h("div", { class: "message-media" }, button, tools?.({ src, alt, index, img }) ?? null, alt ? caption : null);
  let shown = ready ?? null;
  /** Its bytes didn't arrive, or the browser can't draw them: say so, in the room it already has. */
  const flag = () => {
    shown = null;
    button.classList.remove("loading");
    button.classList.add("missing");
    button.disabled = true;
    if (stand) { img.src = stand; button.classList.add("sized"); }
    img.alt = caption.textContent = `${alt || "Image"} (couldn't load)`;
    media.append(caption);
  };
  const fail = () => { flag(); missing?.(); };
  const known = undrawable.has(src);
  if (known) {
    flag();
    // Its caller hasn't placed it yet.
    if (missing) queueMicrotask(missing);
  } else {
    // Only drawing it finds a picture whose header is right and whose data isn't.
    img.addEventListener("error", () => { undrawable.add(src); fail(); }, { once: true });
  }
  if (lazy && !known) {
    whenNear(button, () => {
      imageData(src, project).then(
        (data) => { shown = data; img.src = data; button.classList.remove("loading", "sized"); },
        fail,
      );
    });
  }
  button.addEventListener("click", () => {
    if (shown !== null) openViewer({ name: alt || "Image", picture: shown }, button);
  });
  return media;
}
