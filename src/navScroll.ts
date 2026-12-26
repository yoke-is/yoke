// The scroll of what is on screen, for Back and Forward: read as the person scrolls, since a redraw
// takes the scrolled boxes of the place they leave off the page before anyone could ask. The chat's
// own thread isn't here: it keeps the reader's place by message (chatView.ts `readingPlace`).

import { forgetReturning } from "./scroll";

export interface Spot { top: number; left: number; /** At its end, in a thread or a card's chat, which go on growing. */ end?: true }
export type Spots = Map<string, Spot>;

const BOXES = ["main", ".board-main", ".lane-cards", ".task-meta", ".task-chat", ".thread-list", ".threads-list", ".mem-saved", ".mem-timeline", ".mem-plex-viewport", ".shipped-list"];
/** These open at their newest message. */
const ENDS = [".thread-list", ".task-chat"];
/** Told to a box put back above its end, so it doesn't follow what is new there. */
export const HELD = "yoke-scroll-held";
/** How long a place has to load what it was scrolled over. */
const RETURN_MS = 10_000;
const AT_END_PX = 24;

let now: Spots = new Map();
/** What is on its way back, until it is there. */
let returning: Spots = new Map();
let until = 0;
let frame = 0;
/** The root of the thread on screen, which its list doesn't say. */
let thread: () => string = () => "";
export const nameThread = (f: () => string) => void (thread = f);

function keyOf(el: Element): string | null {
  const kind = BOXES.find((b) => el.matches(b));
  if (!kind || el.closest('[data-scroll-managed="true"], [role="dialog"]')) return null;
  const scope = el.closest<HTMLElement>("[data-scroll-scope]")?.dataset.scrollScope ?? "";
  const column = el.closest<HTMLElement>("[data-column]")?.dataset.column ?? "";
  return JSON.stringify([kind, scope, column, kind === ".thread-list" ? thread() : ""]);
}

function boxes(): Map<string, HTMLElement> {
  const found = new Map<string, HTMLElement>();
  for (const el of document.querySelectorAll<HTMLElement>(BOXES.join(","))) {
    const key = keyOf(el);
    if (key && !found.has(key)) found.set(key, el);
  }
  return found;
}

function spot(el: HTMLElement): Spot {
  const end = el.matches(ENDS.join(",")) && el.scrollHeight - el.clientHeight - el.scrollTop <= AT_END_PX;
  return { top: el.scrollTop, left: el.scrollLeft, ...(end && { end: true as const }) };
}

/** The scroll of the place on screen until now. */
export const spots = (): Spots => new Map(now);

/** A new place is on screen: what follows is its scroll. */
export function newPlace() {
  returning.clear();
  now = new Map([...boxes()].map(([key, el]) => [key, spot(el)]));
}

/** Put a place's boxes back where they were, each once it is on the page and long enough. */
export function bringBack(saved: Spots) {
  // The view would come back to where it was last left, which may be another place's scroll.
  forgetReturning();
  now = new Map(saved);
  returning = new Map(saved);
  until = Date.now() + RETURN_MS;
  // After what the draw itself queued: a thread's list goes to its end first.
  queueMicrotask(putBack);
}

function putBack() {
  cancelAnimationFrame(frame);
  if (Date.now() > until) returning.clear();
  if (!returning.size) return;
  const there = boxes();
  for (const [key, to] of returning) {
    const el = there.get(key);
    if (!el) {
      // Its box comes at the top by itself, but for one that opens at its end.
      if (!to.top && !to.left && !ENDS.includes(JSON.parse(key)[0])) returning.delete(key);
      continue;
    }
    const top = to.end ? el.scrollHeight - el.clientHeight : to.top;
    // Read back: a box still too short takes less than it is given.
    if (Math.abs(el.scrollTop - top) > 1) el.scrollTop = top;
    if (!to.end) el.dispatchEvent(new Event(HELD));
    if (Math.abs(el.scrollLeft - to.left) > 1) el.scrollLeft = to.left;
    if (Math.abs(el.scrollTop - top) <= 1 && Math.abs(el.scrollLeft - to.left) <= 1) returning.delete(key);
  }
  if (returning.size) frame = requestAnimationFrame(putBack);
}

/** The person scrolls, presses or types: what hasn't come back by now stays where they have it. A
 *  sideways wheel is the end of the swipe that went back, and ⌘ alone the start of another Back. */
function letGo(e: Event) {
  if (e instanceof WheelEvent && Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
  if (e instanceof KeyboardEvent && ["Meta", "Shift", "Control", "Alt"].includes(e.key)) return;
  returning.clear();
}

export function watchScroll() {
  document.addEventListener("scroll", (e) => {
    const el = e.target;
    if (!(el instanceof HTMLElement) || !el.isConnected) return;
    const key = keyOf(el);
    if (key && !returning.has(key)) now.set(key, spot(el));
  }, true);
  for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) window.addEventListener(type, letGo, { capture: true, passive: true });
}
