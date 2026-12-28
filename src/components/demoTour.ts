// A capture's step cards: one note at a time, with a line to the part of the picture it is about,
// and Back and Next between the notes. In What's new they go through all the notes once by
// themselves when they scroll into view; enlarged, they have an X that closes the demo.
import { h } from "../dom";
import { closeX } from "./closeX";
import type { Step } from "./releaseCaptures";

const CARD_WIDTH = 220;
/** A picture narrower than this has no room for a card beside its target: the card goes under it. */
const NARROW = 400;
/** The ring with its halo, the card's gap from the picture's edge, and some line between the two. */
const CLEARANCE = 13 + 8 + 8;

/** How long each note stays while the cards go through by themselves. */
export const STEP_MS = 2500;
/** How much of the picture is in view when that starts. */
const IN_VIEW = 0.5;

/** Whether the card goes under the picture: over it, it would cover what it points at, `y` percent down. */
export function cardGoesBelow(picture: { width: number; height: number }, cardHeight: number, y: number): boolean {
  const at = (y / 100) * picture.height;
  return picture.width < NARROW || cardHeight + CLEARANCE > Math.max(at, picture.height - at);
}

/** `close` puts an X on the card. `start` is the note it opens on. */
export function demoTour(stage: HTMLElement, picture: HTMLElement, steps: readonly Step[], { close, start = 0 }: { close?: () => void; start?: number } = {}) {
  const target = h("span", { class: "demo-target", "aria-hidden": "true" });
  const region = h("div", { class: "demo-picture" }, picture, target);
  const note = h("p", { class: "demo-step-note", "aria-live": "polite", "aria-atomic": "true" });
  const count = h("span", { class: "demo-step-count" });
  const back = h("button", { type: "button", "aria-label": "Back, previous step" }, "← Back");
  const next = h("button", { type: "button", "aria-label": "Next, next step" }, "Next →");
  const x = close ? closeX(close) : null;
  // Every note is laid out behind the one shown, so the card keeps one height and what is under it stays put.
  const notes = h("div", { class: "demo-step-notes" }, note, ...steps.map((s) => h("p", { class: "demo-step-size", "aria-hidden": "true" }, s.text)));
  const card = h("aside", { class: "demo-step-card", "aria-label": "Feature walkthrough" }, x, notes, h("div", { class: "demo-step-controls" }, back, count, next));
  const line = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  line.setAttribute("class", "demo-step-line");
  line.setAttribute("aria-hidden", "true");
  const [edge, path] = [0, 1].map(() => document.createElementNS(line.namespaceURI, "path"));
  edge.setAttribute("class", "demo-line-edge");
  line.append(edge, path);
  stage.replaceChildren(region, line, card);
  stage.classList.add("demo-tour");
  let index = 0;
  let frame = 0;

  /** Places the card where it doesn't cover its target, then draws the line between them. */
  function place() {
    const area = region.getBoundingClientRect();
    if (!stage.isConnected || !area.width || !area.height) return;
    // The card's width never depends on where it goes, so neither does whether it fits.
    card.style.width = `${Math.min(CARD_WIDTH, area.width - 16)}px`;
    stage.classList.toggle("card-below", steps.some((s) => cardGoesBelow(area, card.offsetHeight, s.y)));
    const box = stage.getBoundingClientRect(), to = target.getBoundingClientRect(), from = card.getBoundingClientRect();
    const tx = to.left + to.width / 2, ty = to.top + to.height / 2;
    const sx = Math.max(from.left + 12, Math.min(tx, from.right - 12));
    const sy = ty < from.top ? from.top : from.bottom;
    // From the stage's padding box, which is what the line's own box fills.
    const left = box.left + stage.clientLeft, top = box.top + stage.clientTop;
    // It stops at the ring, so what the ring is around stays in view.
    const stop = 1 - to.width / 2 / Math.max(Math.hypot(tx - sx, ty - sy), to.width / 2);
    const d = `M ${sx - left} ${sy - top} L ${sx + (tx - sx) * stop - left} ${sy + (ty - sy) * stop - top}`;
    for (const p of [edge, path]) p.setAttribute("d", d);
  }
  function schedule() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(place);
  }
  function show(step: number) {
    index = step;
    const { text, x: left, y: top } = steps[index];
    note.textContent = text;
    count.textContent = `${index + 1} of ${steps.length}`;
    target.style.left = `${left}%`;
    target.style.top = `${top}%`;
    card.style.setProperty("--point-x", `${left}%`);
    card.classList.toggle("card-top", top > 50);
    // A button that reaches its end goes dead under the keyboard: focus moves to the other one first.
    const last = steps.length - 1;
    if (index === 0 && document.activeElement === back) { next.disabled = false; next.focus(); }
    if (index === last && document.activeElement === next) { back.disabled = false; back.focus(); }
    back.disabled = index === 0;
    next.disabled = index === last;
    schedule();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watcher: IntersectionObserver | undefined;
  /** The cards move only when the person moves them from here on. */
  function takeOver() {
    watcher?.disconnect();
    clearTimeout(timer);
    note.setAttribute("aria-live", "polite");
  }
  /** Go through the notes once when the picture comes into view, end on the first, and stay there. */
  function playInView() {
    if (steps.length < 2 || typeof IntersectionObserver === "undefined" || window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) return;
    const wait = () => {
      timer = setTimeout(() => {
        if (!stage.isConnected) return;
        // Nobody sees it while the window is hidden.
        if (document.visibilityState === "hidden") return wait();
        show((index + 1) % steps.length);
        if (index) wait(); else takeOver();
      }, STEP_MS);
    };
    watcher = new IntersectionObserver((seen) => {
      // The first call comes at once, whatever is in view, and any sliver counts as intersecting.
      if (!seen.some((e) => e.intersectionRatio >= IN_VIEW)) return;
      watcher?.disconnect();
      note.setAttribute("aria-live", "off");
      wait();
    }, { threshold: IN_VIEW });
    watcher.observe(region);
    // The keyboard reaching the card is the person taking over, before a button under it goes dead.
    card.addEventListener("focusin", takeOver);
  }
  back.addEventListener("click", () => { takeOver(); show(index - 1); });
  next.addEventListener("click", () => { takeOver(); show(index + 1); });
  const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
  sizes?.observe(stage);
  sizes?.observe(card);
  show(start);
  return {
    focus: () => x?.focus(),
    playInView,
    takeOver,
    /** The note it shows now. */
    step: () => index,
    stop: () => {
      takeOver();
      sizes?.disconnect();
      cancelAnimationFrame(frame);
    },
  };
}
