// A redraw takes the view's elements out of the page and puts them back. A browser sends a click
// only when the press and the release land on an element that stayed in the page, so a redraw
// between them swallows the click. While a click is in progress on something clickable, redraws
// from elsewhere (polls, timers) wait; the press's own handlers and the click's draw at once.

/** How long a press may hold redraws: a press that never ends can't freeze the window. */
export const PRESS_HOLD_MS = 1000;
/** Movement beyond this many pixels is a drag, which needs its redraws now. */
const DRAG_SLOP = 4;
const CLICKABLE =
  'button, a[href], summary, label, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="option"], [role="checkbox"], [role="switch"], input[type="checkbox"], input[type="radio"]';

let press: { at: number; x: number; y: number } | null = null;
let waiting: (() => void) | null = null;
let limit: ReturnType<typeof setTimeout> | 0 = 0;
/** The press ended before its hold began, as a quick click does within one task. */
let ended = true;

/** Whether `run` must wait for the click in progress; if so, it runs once the click is through. */
export function holdForPress(run: () => void): boolean {
  // Drawing now draws whatever was waiting too.
  if (!press) {
    waiting = null;
    return false;
  }
  const left = press.at + PRESS_HOLD_MS - performance.now();
  if (left <= 0) {
    press = null;
    return false;
  }
  waiting = run;
  if (!limit) limit = setTimeout(release, left);
  return true;
}

function release() {
  press = null;
  if (limit) clearTimeout(limit);
  limit = 0;
  const run = waiting;
  waiting = null;
  run?.();
}

/** Watch `doc` for presses. Capture phase, so a handler that stops propagation can't hide one. */
export function installPressHold(doc: Document) {
  doc.addEventListener(
    "pointerdown",
    (e) => {
      const at = e.target instanceof Element ? e.target.closest(CLICKABLE) : null;
      if (e.button !== 0 || !at || at.closest("[data-no-press-hold]")) return;
      // From the next task on: what the press itself redraws (a menu closing, a drag starting,
      // push to talk) draws now.
      const started = { at: performance.now(), x: e.clientX, y: e.clientY };
      setTimeout(() => {
        if (!ended) press = started;
      }, 0);
      ended = false;
    },
    true,
  );
  // The click is being delivered: from here its handlers draw at once (which draws whatever waited
  // too); what still waits runs in the next task, from pointerup's release.
  doc.addEventListener(
    "click",
    () => {
      ended = true;
      press = null;
    },
    true,
  );
  doc.addEventListener(
    "pointermove",
    (e) => {
      if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > DRAG_SLOP) release();
    },
    true,
  );
  // The click comes after pointerup in the same turn: the held redraw goes in the next one.
  const end = () => {
    ended = true;
    if (press) setTimeout(release, 0);
  };
  doc.addEventListener("pointerup", end, true);
  doc.addEventListener("pointercancel", end, true);
  doc.defaultView?.addEventListener("blur", end);
}

/** For tests: forget any press in progress without running what waits. */
export function resetPressHold() {
  ended = true;
  press = null;
  waiting = null;
  if (limit) clearTimeout(limit);
  limit = 0;
}
