// Where the selection popover goes: next to the selection when it fits, else wholly on screen.

import type { Rect } from "./selection";

export interface Placed {
  left: number;
  width: number;
  /** Set when it grows down from here. */
  top?: number;
  /** Set when it grows up from here, measured from the screen's foot. */
  bottom?: number;
  maxHeight: number;
}

/** `need` is how tall the popover is now. Below the selection if it fits, else above it; when
 *  neither side has room it covers part of the selection, as its composer must stay reachable. */
export function placePopover(sel: Rect, vw: number, vh: number, need: number, maxWidth = 520, gap = 8): Placed {
  const width = Math.min(maxWidth, vw - 2 * gap);
  const left = Math.max(gap, Math.min(sel.left, vw - width - gap));
  const top = Math.max(0, Math.min(sel.top, vh));
  const bottom = Math.max(0, Math.min(sel.bottom, vh));
  const below = vh - bottom - 2 * gap;
  const above = top - 2 * gap;
  if (below >= need) return { left, width, top: bottom + gap, maxHeight: vh - bottom - 2 * gap };
  if (above >= need) return { left, width, bottom: vh - top + gap, maxHeight: above };
  const fit = Math.min(need, vh - 2 * gap);
  // On the side with more room, moved in until all of it shows.
  if (below >= above) return { left, width, top: vh - gap - fit, maxHeight: fit };
  return { left, width, top: gap, maxHeight: vh - 2 * gap };
}
