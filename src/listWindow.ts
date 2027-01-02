// Which part of a long list to draw. A redraw costs about as much as the rows it draws, so a
// long thread or log draws its newest rows and grows upward only when asked.

export interface ListWindow {
  /** The most rows each "Show earlier" press adds. */
  page: number;
  /** Rows drawn while the reader is at the newest row, at most a page: what each redraw there costs. */
  opening: number;
  /** How many of the newest rows are drawn. */
  shown: number;
  /** The oldest drawn row: while the reader is scrolled up, the window stays put as rows arrive. */
  first: string | null;
  /** Whether the reader is at the newest row: the bottom, or the top of a list drawn newest first.
   *  There the window follows the newest rows. */
  atBottom: boolean;
  /** "Show earlier" was just pressed (see `drewAllAfterPress`). */
  pressed: boolean;
  /** The newest drawn row, when the window was moved up to a row far from the end (`showAround`);
   *  null draws to the end. */
  last: string | null;
  /** The list's first row, when it was the oldest drawn and was taken out: put back (an undone move),
   *  it is drawn again rather than hidden above the window. */
  lost: string | null;
}

export const listWindow = (page: number, opening = page): ListWindow => ({ page, opening, shown: opening, first: null, atBottom: true, pressed: false, last: null, lost: null });

/** The index of the first row to draw. `include` lists rows that must be drawn, such as one the
 *  person asked to be shown or a question still waiting on them; the window grows to reach the
 *  oldest of them. */
export function windowStart(w: ListWindow, ids: string[], include: string[] = []): number {
  // Back at the newest row, the window shrinks to what it opened with (still reaching any `include`).
  if (w.atBottom) {
    w.shown = w.opening;
    w.last = w.lost = null;
  }
  const kept = w.atBottom || !w.first ? -1 : ids.indexOf(w.first);
  let start = kept >= 0 ? kept : Math.max(0, ids.length - w.shown);
  if (!w.atBottom && w.first && kept < 0 && !start) w.lost = w.first;
  else if (start && ids[start - 1] === w.lost) start--;
  const wanted = new Set(include);
  const needed = wanted.size ? ids.findIndex((id) => wanted.has(id)) : -1;
  if (needed >= 0 && needed < start) start = needed;
  w.shown = Math.max(w.opening, ids.length - start);
  w.first = ids[start] ?? null;
  return start;
}

/** The index after the last row to draw. */
export function windowEnd(w: ListWindow, ids: string[]): number {
  const at = w.last ? ids.indexOf(w.last) : -1;
  if (at < 0) w.last = null;
  return at < 0 ? ids.length : at + 1;
}

/** Rows drawn above a row brought into view with `showAround`. */
const ABOVE = 5;

/** Bring row `id` into the window. One far from the end gets a page of its own, starting just
 *  above it, rather than a window from it to the end: drawing costs about as much as the rows it
 *  draws, and a long thread holds thousands. */
export function showAround(w: ListWindow, ids: string[], id: string): void {
  const at = ids.indexOf(id);
  if (at < 0) return;
  const kept = !w.atBottom && w.first ? ids.indexOf(w.first) : -1;
  const start = kept >= 0 ? kept : Math.max(0, ids.length - (w.atBottom ? w.opening : w.shown));
  const end = windowEnd(w, ids);
  if (start <= at && at < end) return;
  const from = Math.max(0, at - ABOVE);
  const to = from + w.page;
  w.first = ids[from];
  w.last = to < ids.length ? ids[to - 1] : null;
  w.atBottom = false;
  w.shown = ids.length - from;
}

/** Draw one more page below a window that stops short of the end. */
export function showLater(w: ListWindow, ids: string[]): void {
  const at = windowEnd(w, ids);
  w.last = at + w.page < ids.length ? ids[at + w.page - 1] : null;
}

export const laterLabel = (w: ListWindow, hidden: number) => `Show ${Math.min(w.page, hidden)} later (${hidden} more)`;

/** Draw one more page above. The caller keeps the reader's place on screen. */
export function showEarlier(w: ListWindow): void {
  w.first = null;
  w.atBottom = false;
  w.shown += w.page;
  w.pressed = true;
}

/** Draw a whole page for a reader who has scrolled up from the newest row. False when the window
 *  holds one already, or follows the newest row. The caller keeps the reader's place on screen. */
export function fillPage(w: ListWindow): boolean {
  if (w.atBottom || w.last || w.shown >= w.page) return false;
  w.first = null;
  w.shown = w.page;
  return true;
}

/** Whether the press just made took the button away by drawing every row, so focus needs a new
 *  home. Answers once per press. */
export function drewAllAfterPress(w: ListWindow, hidden: number): boolean {
  const pressed = w.pressed;
  w.pressed = false;
  return pressed && hidden === 0;
}

export const earlierLabel = (w: ListWindow, hidden: number) => `Show ${Math.min(w.page, hidden)} earlier (${hidden} more)`;
