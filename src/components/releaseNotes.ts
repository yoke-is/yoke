import { appModals } from "./modal";
// What's new's body: the release notes in their sections, and above each bullet that names one,
// its demo, as wide as the dialog. A click enlarges it, over the dialog, with the bullet's words
// under it. A real capture's notes walk through the picture, one step card at a time.

import { demoTour } from "./demoTour";
import { BUNDLED_CAPTURES, type Captures, type Step, captureFor, captureScene } from "./releaseCaptures";
import { DEMO_MARK, notesParts } from "../whatsNewLogic";
import { h } from "../dom";
import { closeX } from "./closeX";
import { markdown } from "./markdownView";
import { demo } from "./whatsNewDemos";

/** `version` is the release the notes are for: a bullet shows a real capture only in its own release. */
export function releaseNotes(notes: string, version?: string, captures: Captures = BUNDLED_CAPTURES): HTMLElement[] {
  return notesParts(notes).flatMap((part) => {
    // No project is behind these notes, so a pull request's pill would have nowhere to read its state.
    const body = markdown(part.body, undefined, undefined, "", undefined, null, undefined, false, "", false);
    for (const block of body) {
      for (const [li, id] of takeMarks(block)) {
        const capture = captureFor(captures, version, id);
        withDemo(li, capture ? captureScene(capture) : demo(id), capture?.steps);
      }
    }
    if (part.section === null) return body;
    return [h("section", { class: "notes-section" }, h("h3", {}, part.section), ...body)];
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

function withDemo(li: HTMLLIElement, scene: HTMLElement | null, steps: readonly Step[] = []) {
  if (!scene) return;
  const words = h("div", { class: "demo-words" }, ...li.childNodes);
  li.replaceChildren(shot(scene, words, steps), words);
  li.classList.add("has-demo");
  li.parentElement?.classList.add("with-demos");
}

/** The demo in its place above the words. Its step cards sit over the button that enlarges it. */
function shot(scene: HTMLElement, words: HTMLElement, steps: readonly Step[]): HTMLElement {
  const title = words.querySelector("strong")?.textContent?.replace(/:$/, "") ?? scene.getAttribute("aria-label") ?? "";
  const stage = h("div", { class: "demo-stage" }, scene);
  const tour = steps.length ? demoTour(stage, scene, steps) : null;
  tour?.playInView();
  const open = h("button", { type: "button", class: "demo-open", "aria-label": `Enlarge: ${title}` });
  open.addEventListener("click", () => {
    tour?.takeOver();
    openDemo(scene, words, open, steps, tour?.step());
  });
  return h("div", { class: "demo-shot" }, stage, open);
}

// The enlarged demo, over the dialog; one at a time.
let zoom: { el: HTMLElement; back: HTMLElement; stop: () => void } | null = null;

function openDemo(scene: HTMLElement, words: HTMLElement, back: HTMLElement, steps: readonly Step[], start = 0) {
  closeDemo();
  const dialog = back.closest(".whats-new-scrim");
  if (!dialog) return;
  const big = scene.cloneNode(true) as HTMLElement;
  const stage = h("div", { class: "demo-stage" }, big);
  const close = () => void closeDemo();
  // With step cards, the X is on the card.
  const tour = steps.length ? demoTour(stage, big, steps, { close, start }) : null;
  const x = tour ? null : closeX(close);
  const el = h(
    "div",
    { class: "demo-zoom-scrim" },
    h(
      "figure",
      { class: "demo-zoom", role: "dialog", "aria-modal": "true", "aria-label": big.getAttribute("aria-label") ?? "Demo" },
      x,
      stage,
      h("figcaption", {}, ...[...words.childNodes].map((n) => n.cloneNode(true))),
    ),
  );
  el.addEventListener("click", (e) => e.target === el && closeDemo());
  dialog.append(el);
  const notes = dialog.querySelector(".whats-new");
  notes?.setAttribute("inert", "");
  const tab = (e: KeyboardEvent) => e.key === "Tab" && keepTabIn(el, e);
  document.addEventListener("keydown", tab, true);
  zoom = {
    el,
    back,
    stop: () => {
      tour?.stop();
      document.removeEventListener("keydown", tab, true);
      notes?.removeAttribute("inert");
    },
  };
  (tour ?? x)?.focus();
}

/** Tab goes round the enlarged demo's controls, also from the page's body (a click on the picture
 *  puts focus there); a dialog opened above it keeps its own Tab. */
function keepTabIn(el: HTMLElement, e: KeyboardEvent) {
  const top = appModals('[aria-modal="true"], dialog[open]').at(-1);
  if (!top || !el.contains(top)) return;
  const stops = [...el.querySelectorAll<HTMLElement>("button:not(:disabled), a[href]")];
  const at = stops.indexOf(document.activeElement as HTMLElement);
  e.preventDefault();
  stops.at(e.shiftKey ? Math.max(at, 0) - 1 : (at + 1) % stops.length)?.focus();
}

/** Closes the enlarged demo, if one is showing, and says whether one was. */
export function closeDemo(): boolean {
  if (!zoom) return false;
  const { el, back, stop } = zoom;
  zoom = null;
  // One left behind when its dialog went some other way isn't showing: Escape is the dialog's.
  const showing = el.isConnected;
  stop();
  el.remove();
  if (back.isConnected) back.focus();
  return showing;
}
