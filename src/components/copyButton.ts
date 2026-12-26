// A copy button that appears on hover and flips to a check for a moment once the
// text is on the clipboard, or says so when copying failed.
import { Check, Copy } from "lucide";
import { stripMarkers } from "../thread";
import { icon } from "./icons";

export const COPIED_MS = 1500;
/** A secret link shows its green check longer: making the link and copying it is one click. */
export const LINK_COPIED_MS = 3000;

/** A reply's Markdown source without the hidden `<!-- yoke:… -->` markers agents add. */
export function copyableReply(text: string): string {
  return stripMarkers(text)
    .replace(/<!--\s*yoke:[\s\S]*?-->/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Put `text` on the clipboard. Text still being prepared goes as a pending clipboard item, so
 *  the write stays part of the click that asked for it. */
export function writeClipboard(text: string | Promise<string>): Promise<void> {
  if (typeof text === "string") return navigator.clipboard.writeText(text);
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    const data = text.then((t) => new Blob([t], { type: "text/plain" }));
    // A refused or superseded write may never read the item's data.
    void data.catch(() => {});
    return navigator.clipboard.write([new ClipboardItem({ "text/plain": data })]);
  }
  return text.then((t) => navigator.clipboard.writeText(t));
}

/** `idle`: the words on hover before a press. */
export function copyButton(text: () => string | Promise<string>, label: string, size = 14, idle = "Copy"): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "copy";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const show = (done: "copied" | "failed" | null) => {
    // A copy's answer and its timer can outlive the page (a test file's environment torn down).
    if (typeof document === "undefined") return;
    b.classList.toggle("copied", done === "copied");
    b.classList.toggle("failed", done === "failed");
    const tip = done === "copied" ? "Copied" : done === "failed" ? "Copy failed" : idle;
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
      .then(() => writeClipboard(text()))
      .then(
        () => flash("copied"),
        (err) => (console.error("copy", err), flash("failed")),
      );
  });
  return b;
}
