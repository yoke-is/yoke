// When a reading should carry the view along with it.

/** The vertical extent of a box on screen, as `getBoundingClientRect` gives it. */
export type Span = { top: number; bottom: number };

/** Whether to bring the next paragraph of a reading into view: only while the person can see
 *  what was being read (`reading`: the last paragraph, or the reply when the reading starts)
 *  somewhere in the area that scrolls (`view`). Someone who scrolled away to read something
 *  else keeps their place. */
export function followsReading(reading: Span, view: Span): boolean {
  return reading.bottom >= view.top && reading.top <= view.bottom;
}
