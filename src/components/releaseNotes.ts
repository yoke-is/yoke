// What's new's body: the release notes in their sections, each with the slot for its banner,
// and beside each bullet that names one, its demo: a small looping thumbnail that a click
// enlarges, over the dialog, with the bullet's words under it.

import { demoTour } from "./demoTour";
import { releaseCapture, stepsFor } from "./releaseCaptures";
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
let zoom: { el: HTMLElement; back: HTMLElement; dispose(): void; parent: HTMLElement | null; inert: boolean; hidden: string | null } | null = null;

function openDemo(scene: HTMLElement, words: HTMLElement, back: HTMLElement) {
  closeDemo();
  const dialog = back.closest(".whats-new-scrim");
  if (!dialog) return;
  const big = scene.cloneNode(true) as HTMLElement;
  const close = closeX(() => void closeDemo());
  const steps = stepsFor(scene);
  const stage = h("div", { class: "demo-stage" }, big);
  const parent = dialog.querySelector<HTMLElement>(".whats-new");
  const inert = parent?.hasAttribute("inert") ?? false;
  const hidden = parent?.getAttribute("aria-hidden") ?? null;
  parent?.setAttribute("inert", "");
  parent?.setAttribute("aria-hidden", "true");
  const el = h(
    "div",
    { class: "demo-zoom-scrim" },
    h(
      "figure",
      { class: "demo-zoom", role: "dialog", "aria-modal": "true", "aria-label": big.querySelector("img")?.alt ?? big.getAttribute("aria-label") ?? "Demo" },
      steps.length ? null : close,
      stage,
      h("figcaption", {}, ...[...words.childNodes].map((n) => n.cloneNode(true))),
    ),
  );
  el.addEventListener("click", (e) => e.target === el && closeDemo());
  dialog.append(el);
  const tour = steps.length ? demoTour(stage, big, steps, () => void closeDemo()) : null;
  if (tour) el.querySelector(".demo-zoom")?.classList.add("demo-tour");
  const handleKeys = (event: KeyboardEvent) => {
    const otherDialog = event.target instanceof Element ? event.target.closest('[aria-modal="true"]') : null;
    if (otherDialog && !el.contains(otherDialog)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeDemo();
    } else if (event.key === "Tab") {
      const controls = [...el.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], [tabindex="0"], input:not(:disabled), textarea:not(:disabled), select:not(:disabled)')].filter(control => !control.closest('[hidden], [inert]') && getComputedStyle(control).display !== 'none' && getComputedStyle(control).visibility !== 'hidden');
      const first = controls[0], last = controls[controls.length - 1];
      if (!controls.includes(document.activeElement as HTMLElement) || (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }
  };
  document.addEventListener("keydown", handleKeys, true);
  zoom = { el, back, dispose: () => { tour?.dispose(); document.removeEventListener("keydown", handleKeys, true); }, parent, inert, hidden };
  if (tour) tour.focus(); else close.focus();
}

/** Closes the enlarged demo, if one is showing, and says whether one was. */
export function closeDemo(): boolean {
  if (!zoom) return false;
  const { el, back, dispose, parent, inert, hidden } = zoom;
  zoom = null;
  // One left behind when its dialog went some other way isn't showing: Escape is the dialog's.
  const showing = el.isConnected;
  dispose();
  el.remove();
  if (parent) {
    parent.toggleAttribute("inert", inert);
    if (hidden === null) parent.removeAttribute("aria-hidden"); else parent.setAttribute("aria-hidden", hidden);
  }
  if (back.isConnected) back.focus();
  return showing;
}
