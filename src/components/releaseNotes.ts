// What's new's body: the release notes in their sections, each with the slot for its banner,
// and beside each bullet that names one, its demo: a small looping thumbnail that a click
// enlarges, over the dialog, with the bullet's words under it.

import { releaseCapture } from "./releaseCaptures";
import { DEMO_MARK, notesParts, sectionKey } from "../whatsNewLogic";
import { h } from "../dom";
import { closeX } from "./closeX";
import { markdown } from "./markdownView";
import { demo, sectionBanner } from "./whatsNewDemos";

export function releaseNotes(notes: string, version?: string): HTMLElement[] {
  return notesParts(notes).flatMap((part) => {
    const body = markdown(part.body);
    const key = part.section === null ? "" : sectionKey(part.section);
    for (const block of body) {
      const marked = takeMarks(block);
      const items = block.matches("li") ? [block as HTMLLIElement] : [...block.querySelectorAll<HTMLLIElement>("li")];
      for (const li of items) {
        const captured = releaseCapture(version, key, li);
        const scene = captured ?? (marked.has(li) ? demo(marked.get(li)!) : null);
        if (scene) withDemo(li, scene);
      }
    }
    if (part.section === null) return body;
    return [h("section", { class: "notes-section", "data-section": key }, h("div", { class: "section-banner" }, sectionBanner(key)), h("h3", {}, part.section), ...body)];
  });
}

/** Takes every demo mark out of the rendered text; a bullet's last mark names its demo. */
function takeMarks(root: HTMLElement): Map<HTMLLIElement, string> {
  const found = new Map<HTMLLIElement, string>();
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  while (walk.nextNode()) texts.push(walk.currentNode as Text);
  for (const t of texts) {
    const ids = [...t.data.matchAll(DEMO_MARK)].map((m) => m[1]);
    if (!ids.length) continue;
    // Only the space that led up to a mark goes with it.
    t.data = t.data.replace(new RegExp(`\\s*${DEMO_MARK.source}`, "g"), "");
    const li = t.parentElement?.closest("li");
    if (li) found.set(li, ids[ids.length - 1]);
  }
  return found;
}

function withDemo(li: HTMLLIElement, scene: HTMLElement) {
  const words = h("div", { class: "demo-words" }, ...li.childNodes);
  li.replaceChildren(thumb(scene, words), words);
  li.classList.add("has-demo");
  li.parentElement?.classList.add("with-demos");
}

function thumb(scene: HTMLElement, words: HTMLElement): HTMLElement {
  const title = words.querySelector("strong")?.textContent?.replace(/:$/, "") ?? scene.querySelector("img")?.alt ?? scene.getAttribute("aria-label") ?? "";
  const open = h("button", { type: "button", class: "demo-open", "aria-label": `Show how it works: ${title}` });
  open.addEventListener("click", () => openDemo(scene, words, open));
  return h("span", { class: "demo-thumb" }, h("span", { class: "demo-frame", "aria-hidden": "true" }, scene), open);
}

// The enlarged demo, over the dialog; one at a time.
let zoom: { el: HTMLElement; back: HTMLElement } | null = null;

function openDemo(scene: HTMLElement, words: HTMLElement, back: HTMLElement) {
  closeDemo();
  const dialog = back.closest(".whats-new-scrim");
  if (!dialog) return;
  const big = scene.cloneNode(true) as HTMLElement;
  const close = closeX(() => void closeDemo());
  const el = h(
    "div",
    { class: "demo-zoom-scrim" },
    h(
      "figure",
      { class: "demo-zoom", role: "dialog", "aria-modal": "true", "aria-label": big.querySelector("img")?.alt ?? big.getAttribute("aria-label") ?? "Demo" },
      close,
      h("div", { class: "demo-stage" }, big),
      h("figcaption", {}, ...[...words.childNodes].map((n) => n.cloneNode(true))),
    ),
  );
  el.addEventListener("click", (e) => e.target === el && closeDemo());
  dialog.append(el);
  zoom = { el, back };
  close.focus();
}

/** Closes the enlarged demo, if one is showing, and says whether one was. */
export function closeDemo(): boolean {
  if (!zoom) return false;
  const { el, back } = zoom;
  zoom = null;
  // One left behind when its dialog went some other way isn't showing: Escape is the dialog's.
  const showing = el.isConnected;
  el.remove();
  if (back.isConnected) back.focus();
  return showing;
}
