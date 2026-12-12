// A copy button that appears on hover and flips to a check for a moment once the
// text is on the clipboard, or says so when copying failed.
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

export function copyButton(text: () => string, label: string, size = 14): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "copy";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const show = (done: "copied" | "failed" | null) => {
    b.classList.toggle("copied", done === "copied");
    b.classList.toggle("failed", done === "failed");
    const tip = done === "copied" ? "Copied" : done === "failed" ? "Copy failed" : "Copy";
    b.setAttribute("aria-label", done ? tip : label);
    b.dataset.tip = tip;
    b.replaceChildren(icon(done === "copied" ? Check : Copy, size));
  };
  const flash = (done: "copied" | "failed") => {
    show(done);
    clearTimeout(timer);
    timer = setTimeout(() => show(null), COPIED_MS);
  };
  show(null);
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    // Through a promise, so a missing clipboard (it throws) fails like a refused write.
    Promise.resolve()
      .then(() => navigator.clipboard.writeText(text()))
      .then(
        () => flash("copied"),
        (err) => (console.error("copy", err), flash("failed")),
      );
  });
  return b;
}
