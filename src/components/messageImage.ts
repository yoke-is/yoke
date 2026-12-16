import { h } from "../dom";
import { imageData, imageRef, loadedImage } from "../chatImages";

/** Fetch each referenced image once it comes within a screen of view. */
const MARGIN = "600px";
let watcher: IntersectionObserver | null = null;
const showing = new WeakMap<Element, () => void>();

function whenNear(el: Element, show: () => void) {
  if (typeof IntersectionObserver === "undefined") return show();
  watcher ??= new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      watcher?.unobserve(e.target);
      showing.get(e.target)?.();
      showing.delete(e.target);
    }
  }, { rootMargin: MARGIN });
  showing.set(el, show);
  watcher.observe(el);
}

/** Controls to show on a message's image (its `index`th, from 1), or null for none. */
export type ImageTools = (image: { src: string; alt: string; index: number; img: HTMLImageElement }) => HTMLElement | null;

/** Embedded raster images never fetch a remote URL or depend on the sender's filesystem.
 *  `missing` is told when the picture can't be shown. */
export function messageImage(src: string, alt: string, tools?: ImageTools, index = 1, missing?: () => void): HTMLElement {
  const ref = imageRef(src);
  const ready = ref ? loadedImage(src) : src;
  const lazy = ready === undefined;
  // Until it arrives, a blank picture of the image's own size takes its place, so the layout
  // is the same before and after and nothing above the view moves.
  const stand = lazy && ref?.size ? `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${ref.size.width}" height="${ref.size.height}"/>`)}` : undefined;
  const img = h("img", lazy ? (stand ? { src: stand, alt } : { alt }) : { src: ready, alt, loading: "lazy" }) as HTMLImageElement;
  const button = h("button", { type: "button", class: lazy ? (stand ? "message-image loading sized" : "message-image loading") : "message-image", "aria-label": `Enlarge ${alt || "image"}` }, img);
  let shown = ready ?? null;
  if (lazy) {
    whenNear(button, () => {
      imageData(src).then(
        (data) => { shown = data; img.src = data; button.classList.remove("loading", "sized"); },
        () => { button.classList.remove("loading"); button.classList.add("missing"); button.disabled = true; img.alt = `${alt || "Image"} (couldn't load)`; missing?.(); },
      );
    });
  } else if (missing) img.addEventListener("error", missing, { once: true });
  button.addEventListener("click", () => {
    if (shown === null) return;
    if (document.querySelector(".image-scrim")) return;
    const close = () => {
      document.removeEventListener("keydown", key, true);
      scrim.remove();
      button.focus();
    };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); close(); } };
    const dismiss = h("button", { type: "button", class: "btn", "aria-label": "Close image" }, "Close");
    dismiss.addEventListener("click", close);
    const dialog = h("div", { class: "image-dialog", role: "dialog", "aria-modal": "true", "aria-label": alt || "Image" }, dismiss, h("img", { src: shown, alt }));
    const scrim = h("div", { class: "image-scrim" }, dialog);
    scrim.addEventListener("click", (e) => { if (e.target === scrim) close(); });
    dialog.addEventListener("keydown", (e) => { if (e.key === "Tab") { e.preventDefault(); dismiss.focus(); } });
    document.addEventListener("keydown", key, true);
    document.body.append(scrim);
    dismiss.focus();
  });
  return h("div", { class: "message-media" }, button, tools?.({ src, alt, index, img }) ?? null, alt ? h("span", { class: "media-caption" }, alt) : null);
}
