// An enlarged capture's step cards: one note at a time, with a line to the part of the picture it
// is about, an X that closes the demo, and Back and Next between the notes.
import { h } from "../dom";
import { closeX } from "./closeX";
import type { Step } from "./releaseCaptures";

const CARD_WIDTH = 220;
/** A picture narrower than this has no room for a card beside its target: the card goes under it. */
const NARROW = 400;
/** The ring with its halo, the card's gap from the picture's edge, and some line between the two. */
const CLEARANCE = 13 + 8 + 8;

/** Whether the card goes under the picture: over it, it would cover what it points at, `y` percent down. */
export function cardGoesBelow(picture: { width: number; height: number }, cardHeight: number, y: number): boolean {
  const at = (y / 100) * picture.height;
  return picture.width < NARROW || cardHeight + CLEARANCE > Math.max(at, picture.height - at);
}

export function demoTour(stage: HTMLElement, picture: HTMLElement, steps: readonly Step[], close: () => void) {
  const target = h("span", { class: "demo-target", "aria-hidden": "true" });
  const region = h("div", { class: "demo-picture" }, picture, target);
  const note = h("p", { class: "demo-step-note", "aria-live": "polite", "aria-atomic": "true" });
  const count = h("span", { class: "demo-step-count" });
  const back = h("button", { type: "button", "aria-label": "Back, previous step" }, "← Back");
  const next = h("button", { type: "button", "aria-label": "Next, next step" }, "Next →");
  const x = closeX(close);
  const card = h("aside", { class: "demo-step-card", "aria-label": "Feature walkthrough" }, x, note, h("div", { class: "demo-step-controls" }, back, count, next));
  const line = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  line.setAttribute("class", "demo-step-line");
  line.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(line.namespaceURI, "path");
  line.append(path);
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
    stage.classList.toggle("card-below", cardGoesBelow(area, card.offsetHeight, steps[index].y));
    const box = stage.getBoundingClientRect(), to = target.getBoundingClientRect(), from = card.getBoundingClientRect();
    const tx = to.left + to.width / 2, ty = to.top + to.height / 2;
    const sx = Math.max(from.left + 12, Math.min(tx, from.right - 12));
    const sy = ty < from.top ? from.top : from.bottom;
    // From the stage's padding box, which is what the line's own box fills.
    const left = box.left + stage.clientLeft, top = box.top + stage.clientTop;
    // It stops at the ring, so what the ring is around stays in view.
    const stop = 1 - to.width / 2 / Math.max(Math.hypot(tx - sx, ty - sy), to.width / 2);
    path.setAttribute("d", `M ${sx - left} ${sy - top} L ${sx + (tx - sx) * stop - left} ${sy + (ty - sy) * stop - top}`);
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
  back.addEventListener("click", () => show(index - 1));
  next.addEventListener("click", () => show(index + 1));
  const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
  sizes?.observe(stage);
  sizes?.observe(card);
  show(0);
  return {
    focus: () => x.focus(),
    stop: () => {
      sizes?.disconnect();
      cancelAnimationFrame(frame);
    },
  };
}
