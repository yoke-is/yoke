// A copy button that appears on hover and flips to a check for a moment once the
// text is on the clipboard.
import { Check, Copy } from "lucide";
import { stripRoomMarker } from "../thread";
import { icon } from "./icons";

export const COPIED_MS = 1500;

/** A reply's Markdown source without the hidden `<!-- yoke:… -->` markers agents add. */
export function copyableReply(text: string): string {
  return stripRoomMarker(text)
    .replace(/<!--\s*yoke:[\s\S]*?-->/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function copyButton(text: () => string, label: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "copy";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const show = (copied: boolean) => {
    b.classList.toggle("copied", copied);
    b.setAttribute("aria-label", copied ? "Copied" : label);
    b.dataset.tip = copied ? "Copied" : "Copy";
    b.replaceChildren(icon(copied ? Check : Copy, 14));
  };
  show(false);
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    navigator.clipboard.writeText(text()).then(
      () => {
        show(true);
        clearTimeout(timer);
        timer = setTimeout(() => show(false), COPIED_MS);
      },
      (err) => console.error("copy", err),
    );
  });
  return b;
}
