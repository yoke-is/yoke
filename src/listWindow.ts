// Which part of a long list to draw. A redraw costs about as much as the rows it draws, so a
// long thread or log draws its newest rows and grows upward only when asked.

export interface ListWindow {
  /** Rows a fresh window draws, and the most each "Show earlier" press adds. */
  page: number;
  /** How many of the newest rows are drawn. */
  shown: number;
  /** The oldest drawn row: while the reader is scrolled up, the window stays put as rows arrive. */
  first: string | null;
  /** Whether the reader is at the bottom; there the window follows the newest rows. */
  atBottom: boolean;
}

export const listWindow = (page: number): ListWindow => ({ page, shown: page, first: null, atBottom: true });

/** The index of the first row to draw. `include` is a row that must be drawn, such as one the
 *  person asked to be shown; the window grows to reach it. */
export function windowStart(w: ListWindow, ids: string[], include?: string): number {
  const kept = w.atBottom || !w.first ? -1 : ids.indexOf(w.first);
  let start = kept >= 0 ? kept : Math.max(0, ids.length - w.shown);
  const needed = include ? ids.indexOf(include) : -1;
  if (needed >= 0 && needed < start) start = needed;
  w.shown = Math.max(w.page, ids.length - start);
  w.first = ids[start] ?? null;
  return start;
}

/** Draw one more page above. The caller keeps the reader's place on screen. */
export function showEarlier(w: ListWindow): void {
  w.first = null;
  w.atBottom = false;
  w.shown += w.page;
}

export const earlierLabel = (w: ListWindow, hidden: number) => `Show ${Math.min(w.page, hidden)} earlier (${hidden} more)`;
