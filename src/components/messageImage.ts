import { h } from "../dom";

/** Embedded raster images never fetch a remote URL or depend on the sender's filesystem. */
export function messageImage(src: string, alt: string): HTMLElement {
  const button = h("button", { type: "button", class: "message-image", "aria-label": `Enlarge ${alt || "image"}` }, h("img", { src, alt, loading: "lazy" }));
  button.addEventListener("click", () => {
    if (document.querySelector(".image-scrim")) return;
    const close = () => {
      document.removeEventListener("keydown", key, true);
      scrim.remove();
      button.focus();
    };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); close(); } };
    const dismiss = h("button", { type: "button", class: "btn", "aria-label": "Close image" }, "Close");
    dismiss.addEventListener("click", close);
    const dialog = h("div", { class: "image-dialog", role: "dialog", "aria-modal": "true", "aria-label": alt || "Image" }, dismiss, h("img", { src, alt }));
    const scrim = h("div", { class: "image-scrim" }, dialog);
    scrim.addEventListener("click", (e) => { if (e.target === scrim) close(); });
    dialog.addEventListener("keydown", (e) => { if (e.key === "Tab") { e.preventDefault(); dismiss.focus(); } });
    document.addEventListener("keydown", key, true);
    document.body.append(scrim);
    dismiss.focus();
  });
  return h("div", { class: "message-media" }, button, alt ? h("span", { class: "media-caption" }, alt) : null);
}
