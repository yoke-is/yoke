import { h } from "../dom";
import { imageData, imageRef, isUnshowable, loadedImage, markUnshowable } from "../chatImages";
import { onNextEvent } from "../messageReads";
import { openViewer } from "./attachmentViewer";
import { stepFailed, stepTo } from "./viewerSteps";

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
  // Until it arrives, a blank picture of the image's own size takes its place, so the layout
  // is the same before and after and nothing above the view moves. One that can't be shown keeps it.
  const stand = ref?.size ? `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${ref.size.width}" height="${ref.size.height}"/>`)}` : undefined;
  // Known not to show: drawn that way from the start, so a redraw doesn't try it again.
  const known = isUnshowable(src, project);
  const ready = known ? undefined : ref ? loadedImage(src, project) : src;
  const lazy = !known && ready === undefined;
  const img = h("img", ready === undefined ? (stand ? { src: stand, alt } : { alt }) : { src: ready, alt, loading: "lazy" }) as HTMLImageElement;
  const button = h("button", { type: "button", class: lazy ? (stand ? "message-image loading sized" : "message-image loading") : "message-image", "aria-label": `Enlarge ${alt || "image"}` }, img);
  let shown = ready ?? null;
  const toolbar = tools?.({ src, alt, index, img }) ?? null;
  const media = h("div", { class: "message-media" }, button, toolbar, alt ? h("span", { class: "media-caption" }, alt) : null);
  // A box that can't show its image is blank at the image's size when that is known, offers
  // nothing to enlarge, and says why after its caption. What `tools` added stays: its own
  // stylesheet hides what needs the picture.
  const cantShow = () => {
    if (button.classList.contains("missing")) return;
    shown = null;
    if (stand) {
      if (img.getAttribute("src") !== stand) img.src = stand;
      button.classList.add("sized");
    }
    button.classList.remove("loading");
    button.classList.add("missing");
    button.disabled = true;
    img.alt = `${alt || "Image"} (couldn't load)`;
    // The picture is hidden, so the button's own name says it.
    button.setAttribute("aria-label", img.alt);
    media.append(h("span", { class: "media-missing" }, "This image can't be shown."));
  };
  if (known) {
    cantShow();
    // Told once the caller holds what this returns.
    if (missing) queueMicrotask(missing);
  } else {
    // The stand-in drawn while it loads is always a picture, so an error is the image's own.
    img.addEventListener("error", () => {
      if (button.classList.contains("missing")) return;
      markUnshowable(src);
      cantShow();
      missing?.();
    });
  }
  let failed = false;
  if (lazy) onNextEvent(() => failed);
  const load = () => imageData(src, project).then(
    (data) => { shown = data; img.src = data; button.classList.remove("loading", "sized"); },
    // A fetch that failed is tried again on the next draw.
    () => { failed = true; if (button.classList.contains("missing")) return; cantShow(); missing?.(); },
  );
  if (lazy) whenNear(button, () => void load());
  button.addEventListener("click", () => {
    const step = stepTo(button);
    const open = () => {
      if (shown !== null) openViewer({ name: alt || "Image", picture: shown, ...(project ? { from: { project } } : {}) }, button, undefined, step);
      else if (step) stepFailed(step);
    };
    // Stepped to in the viewer before it came near the view.
    if (shown === null && step) void load().then(open);
    else open();
  });
  return media;
}
