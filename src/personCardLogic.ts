// Where a person's card goes: beside their name, clear of the screen's edges, of the name itself,
// of the message's actions and of anything being written in.

export interface Box { left: number; top: number; right: number; bottom: number }

const EDGE = 8;
const GAP = 6;

export function overlaps(a: Box, b: Box): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/** Above `at` when it fits, else below, else to its right, else its left. Null when every place would
 *  cover something in `keepClear` or run off the screen: then there is no card. */
export function placeCard(at: Box, size: { width: number; height: number }, screen: { width: number; height: number }, keepClear: readonly Box[]): { left: number; top: number } | null {
  // A name scrolled out of view has nothing to sit beside.
  if (!overlaps(at, { left: 0, top: 0, right: screen.width, bottom: screen.height })) return null;
  const left = Math.max(EDGE, Math.min(at.left, screen.width - size.width - EDGE));
  const top = Math.max(EDGE, Math.min(at.top, screen.height - size.height - EDGE));
  const spots = [
    { left, top: at.top - GAP - size.height },
    { left, top: at.bottom + GAP },
    { left: at.right + GAP, top },
    { left: at.left - GAP - size.width, top },
  ];
  return spots.find((p) => {
    const box = { left: p.left, top: p.top, right: p.left + size.width, bottom: p.top + size.height };
    return box.left >= EDGE && box.top >= EDGE && box.right <= screen.width - EDGE && box.bottom <= screen.height - EDGE && !overlaps(box, at) && !keepClear.some((k) => overlaps(box, k));
  }) ?? null;
}
