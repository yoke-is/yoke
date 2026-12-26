// Back and Forward from the mouse's side buttons and a two-finger swipe, as in a browser.
import { stepHistory } from "./shortcuts";

/** How far fingers go sideways before the swipe counts, and how long a pause ends it. */
export const SWIPE_PX = 160;
const REST_MS = 200;

/** Whether something under the pointer can itself scroll that way. */
function scrollsSideways(target: EventTarget | null, dx: number): boolean {
  for (let el = target instanceof Element ? target : null; el; el = el.parentElement) {
    if (el.scrollWidth <= el.clientWidth + 1 || !/auto|scroll/.test(getComputedStyle(el).overflowX)) continue;
    if (dx < 0 ? el.scrollLeft > 0 : el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return true;
  }
  return false;
}

export function installNavGestures(): () => void {
  // One swipe is many wheel events, those of its glide too: it goes one step at most.
  let swipe = { at: -Infinity, dx: 0, dy: 0, done: false };
  const wheel = (e: WheelEvent) => {
    // Shift makes a plain mouse wheel sideways, and ⌃ is a pinch.
    if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.timeStamp - swipe.at > REST_MS) swipe = { at: 0, dx: 0, dy: 0, done: false };
    swipe.at = e.timeStamp;
    // Asked of each part of it: a swipe can start straight down, or a little the other way.
    if (!swipe.done && (e.defaultPrevented || (e.deltaX !== 0 && scrollsSideways(e.target, e.deltaX)))) swipe.done = true;
    if (swipe.done) return;
    swipe.dx += e.deltaX;
    swipe.dy += Math.abs(e.deltaY);
    // Started downward, it is a scroll to its end.
    if (swipe.dy > 20 && swipe.dy > Math.abs(swipe.dx)) swipe.done = true;
    else if (Math.abs(swipe.dx) >= SWIPE_PX && Math.abs(swipe.dx) > 3 * swipe.dy) {
      swipe.done = true;
      stepHistory(swipe.dx < 0 ? "back" : "forward");
    }
  };
  const side = (e: MouseEvent) => {
    if (e.button !== 3 && e.button !== 4) return;
    // Left alone, the web view would go through its own history.
    e.preventDefault();
    if (e.type === "mouseup") stepHistory(e.button === 3 ? "back" : "forward");
  };
  window.addEventListener("wheel", wheel, { passive: true });
  window.addEventListener("mousedown", side);
  window.addEventListener("mouseup", side);
  return () => {
    window.removeEventListener("wheel", wheel);
    window.removeEventListener("mousedown", side);
    window.removeEventListener("mouseup", side);
  };
}
