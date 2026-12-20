/** Where a scrolled list should move so a row is fully in view, or null when it already is.
 *  Positions are in the list's own coordinates: `top` and `bottom` of the row from the top of
 *  its content, `scrollTop` and `height` of the list's visible part. Rows have fractional
 *  positions and scrollTop takes whole pixels, so the answer rounds toward showing all of the row. */
export function scrollToShow(top: number, bottom: number, scrollTop: number, height: number): number | null {
  if (top < scrollTop) return Math.floor(top);
  if (bottom > scrollTop + height) return Math.ceil(Math.min(top, bottom - height));
  return null;
}
