// Size and place of the round camera bubble drawn over a screen recording's area.

export const BUBBLE_MIN = 96;
export const BUBBLE_MAX = 320;
export const BUBBLE_DEFAULT = 160;
/** Gap between the bubble and the area's left and bottom edges. */
export const BUBBLE_MARGIN = 16;
/** How much one arrow-key press on the resize handle grows or shrinks the bubble. */
export const BUBBLE_STEP = 16;

/** A rectangle in the coordinates of the element the bubble is drawn in. */
export type Area = { left: number; top: number; width: number; height: number };
export type BubblePrefs = { size: number; on: boolean };

export function clampSize(n: number): number {
  if (!Number.isFinite(n)) return BUBBLE_DEFAULT;
  return Math.round(Math.min(BUBBLE_MAX, Math.max(BUBBLE_MIN, n)));
}

/** The saved choice, or the default (on, 160 px) for a missing or unreadable one. */
export function readPrefs(raw: string | null): BubblePrefs {
  try {
    const p = raw ? JSON.parse(raw) : null;
    return { size: clampSize(typeof p?.size === "number" ? p.size : BUBBLE_DEFAULT), on: p?.on !== false };
  } catch {
    return { size: BUBBLE_DEFAULT, on: true };
  }
}

/** The bubble's box, bottom-left inside `area`. In an area too small for the chosen size it
 *  shrinks to what fits, below the minimum if it must, without changing the saved size. */
export function bubbleBox(area: Area, size: number): { left: number; top: number; size: number } {
  const room = Math.min(area.width, area.height) - 2 * BUBBLE_MARGIN;
  const s = Math.max(0, Math.floor(Math.min(clampSize(size), room)));
  return { left: area.left + BUBBLE_MARGIN, top: area.top + area.height - BUBBLE_MARGIN - s, size: s };
}

/** The size after dragging the top-right handle by (dx, dy): right or up grows it. */
export function resized(start: number, dx: number, dy: number): number {
  return clampSize(start + Math.max(dx, -dy));
}
