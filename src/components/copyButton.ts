// A copy button that appears on hover: a Lucide icon (ISC, see LICENSES/ISC-lucide.txt)
// that flips to a check for a moment once the text is on the clipboard.
import { stripRoomMarker } from "../thread";

const ICONS = {
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
};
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
    b.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[copied ? "check" : "copy"]}</svg>`;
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
