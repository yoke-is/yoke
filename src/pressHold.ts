// A redraw takes the view's elements out of the page and puts them back. A browser sends a click
// only when the press and the release land on an element that stayed in the page, so a redraw
// between them swallows the click. While a click is in progress on something clickable, redraws
// from elsewhere (polls, timers, a queued frame) wait; the press's own handlers and the click's
// draw at once.
//
// A press on text may be the start of a selection drag, and taking that text out of the page
// collapses the selection being made. While such a press is held, redraws wait until it ends,
// however far the pointer moves.

/** How long a press may hold redraws: a press that never ends can't freeze the window. */
export const PRESS_HOLD_MS = 1000;
/** How long a press selecting text may hold redraws: dragging out a selection takes longer than a click. */
export const SELECT_HOLD_MS = 15_000;
/** Movement beyond this many pixels is a drag, which needs its redraws now. */
const DRAG_SLOP = 4;
const CLICKABLE =
  'button, a[href], summary, label, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="option"], [role="checkbox"], [role="switch"], input[type="checkbox"], input[type="radio"], .thread-preview';

let press: { at: number; x: number; y: number; on: Element } | null = null;
/** When a press on text that may select began, until it ends. */
let selecting: number | null = null;
/** The latest redraw waiting for each view that draws itself. */
const waiting = new Map<string | object, () => void>();
let limit: ReturnType<typeof setTimeout> | 0 = 0;
/** A press's own pointerdown or mousedown is being handled: what it redraws draws now. */
let inDispatch = false;

/** Whether `run` must wait for the click in progress; if so, it runs once the click is through.
 *  `view` is what it draws: the app's window, unless a part that draws itself says otherwise. */
export function holdForPress(run: () => void, view: string | object = "app"): boolean {
  // Drawing a view now draws whatever was waiting for it too.
  if (selecting !== null && selecting + SELECT_HOLD_MS <= performance.now()) selecting = null;
  if ((!press || inDispatch) && selecting === null) {
    waiting.delete(view);
    return false;
  }
  const left = Math.max(press && !inDispatch ? press.at + PRESS_HOLD_MS : 0, selecting === null ? 0 : selecting + SELECT_HOLD_MS) - performance.now();
  if (left <= 0) {
    press = null;
    selecting = null;
    waiting.delete(view);
    return false;
  }
  waiting.set(view, run);
  if (!limit) limit = setTimeout(release, left);
  return true;
}

/** Whether a click or a text selection is in progress that taking its element off the page would lose. */
export function pressInProgress(): boolean {
  const now = performance.now();
  return (press !== null && press.at + PRESS_HOLD_MS > now) || (selecting !== null && selecting + SELECT_HOLD_MS > now);
}

/** A press on text that may become a selection drag, or a word being composed with an input method:
 *  redraws wait until it ends. */
export function holdWhileSelecting() {
  selecting = performance.now();
}

/** The word being composed has ended: what waited for it runs in the next task. */
export function selectingDone() {
  setTimeout(release, 0);
}

function release() {
  press = null;
  selecting = null;
  if (limit) clearTimeout(limit);
  limit = 0;
  const runs = [...waiting.values()];
  waiting.clear();
  for (const run of runs) {
    // One view that can't draw doesn't cost another its redraw.
    try {
      run();
    } catch (e) {
      reportError(e);
    }
  }
}

/** Watch `doc` for presses. Capture phase, so a handler that stops propagation can't hide one. */
export function installPressHold(doc: Document) {
  const win = doc.defaultView;
  const handling = () => {
    inDispatch = true;
    // Should a handler stop the event before it reaches the window, this still ends it.
    setTimeout(() => (inDispatch = false), 0);
  };
  const handled = () => (inDispatch = false);
  doc.addEventListener(
    "pointerdown",
    (e) => {
      const on = e.target instanceof Element ? e.target.closest(CLICKABLE) : null;
      if (e.button !== 0 || !on || on.closest("[data-no-press-hold]")) return;
      press = { at: performance.now(), x: e.clientX, y: e.clientY, on };
      handling();
    },
    true,
  );
  doc.addEventListener("mousedown", () => press && handling(), true);
  // Last on the way back up: the press's own handlers are done.
  win?.addEventListener("pointerdown", handled);
  win?.addEventListener("mousedown", handled);
  // The click on what was pressed is being delivered: from here its handlers draw at once (which
  // draws whatever waited too); what still waits runs in the next task, from pointerup's release.
  doc.addEventListener(
    "click",
    (e) => {
      if (press && e.target instanceof Node && press.on.contains(e.target)) press = null;
    },
    true,
  );
  doc.addEventListener(
    "pointermove",
    (e) => {
      if (press && selecting === null && Math.hypot(e.clientX - press.x, e.clientY - press.y) > DRAG_SLOP) release();
    },
    true,
  );
  // The click comes after pointerup in the same turn: the held redraw goes in the next one.
  const end = () => {
    if (press || selecting !== null || waiting.size) setTimeout(release, 0);
  };
  doc.addEventListener("pointerup", end, true);
  doc.addEventListener("pointercancel", end, true);
  win?.addEventListener("blur", end);
}

/** For tests: forget any press in progress without running what waits. */
export function resetPressHold() {
  inDispatch = false;
  press = null;
  selecting = null;
  waiting.clear();
  if (limit) clearTimeout(limit);
  limit = 0;
}
