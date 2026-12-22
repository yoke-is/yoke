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

/** Embedded raster images never fetch a remote URL or depend on the sender's filesystem.
 *  `project`: whose thread the message is in. `missing` is told when the picture can't be shown. */
export function messageImage(src: string, alt: string, project: string | null, tools?: ImageTools, index = 1, missing?: () => void): HTMLElement {
  const ref = imageRef(src);
  const ready = ref ? loadedImage(src, project) : src;
  const lazy = ready === undefined;
  // Until it arrives, a blank picture of the image's own size takes its place, so the layout
  // is the same before and after and nothing above the view moves.
  const stand = ref?.size ? `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${ref.size.width}" height="${ref.size.height}"/>`)}` : undefined;
  // A redraw of bytes already fetched isn't lazy, but its box can still fall back to that size.
  const img = h("img", lazy ? (stand ? { src: stand, alt } : { alt }) : { src: ready, alt, loading: "lazy" }) as HTMLImageElement;
  const button = h("button", { type: "button", class: lazy ? (stand ? "message-image loading sized" : "message-image loading") : "message-image", "aria-label": `Enlarge ${alt || "image"}` }, img);
  let shown = ready ?? null;
  const media = h("div", { class: "message-media" });
  // Neither fetched nor drawn (bytes that aren't a picture, or another thread's): the box says so,
  // and offers nothing to enlarge.
  const cantShow = () => {
    if (button.classList.contains("missing")) return;
    shown = null;
    // The box keeps the image's own size when its header gave one: a fetch that failed still
    // shows the stand-in, and bytes that came but don't decode give their place back to it.
    if (stand && img.getAttribute("src") !== stand) {
      img.src = stand;
      button.classList.add("sized");
    }
    button.classList.remove("loading");
    button.classList.add("missing");
    button.disabled = true;
    img.alt = `${alt || "Image"} (couldn't load)`;
    // The picture is hidden, so the button's own name says it.
    button.setAttribute("aria-label", img.alt);
    media.append(h("span", { class: "media-missing" }, "This image can't be shown."));
    missing?.();
  };
  // The stand-in drawn while it loads is always a picture, so an error is the image's own.
  img.addEventListener("error", cantShow);
  if (lazy) {
    whenNear(button, () => {
      imageData(src, project).then(
        (data) => { shown = data; img.src = data; button.classList.remove("loading", "sized"); },
        cantShow,
      );
    });
  }
  button.addEventListener("click", () => {
    if (shown !== null) openViewer({ name: alt || "Image", picture: shown }, button);
  });
  media.append(button, ...[tools?.({ src, alt, index, img }), alt ? h("span", { class: "media-caption" }, alt) : null].filter((x): x is HTMLElement => !!x));
  return media;
}
