/** What a redraw for newly arrived messages may leave on the page (main.ts `draw`). */
import type { Turn } from "./thread";

/** Whether the chat of `project` shows something of the projects in `came`: messages in it can go
 *  to another project's Concierge, and say how they stand there. */
export function shows(project: string, turns: readonly Pick<Turn, "to">[], came: ReadonlySet<string>): boolean {
  return came.has(project) || turns.some((t) => came.has(t.to));
}

/** What the clock tick (`tickClocks`) keeps current on the page by itself. */
const TICKING = ".ring, [data-since], [data-held-at], [data-retires-at]";

/** Whether two draws of a part read the same, but for how far its clocks have moved since. */
export function readsSame(was: HTMLElement, now: HTMLElement): boolean {
  if (was.isEqualNode(now)) return true;
  if (!now.querySelector(TICKING)) return false;
  const [a, b] = [was, now].map((e) => {
    const still = e.cloneNode(true) as HTMLElement;
    for (const clock of still.querySelectorAll(TICKING)) clock.replaceChildren();
    return still;
  });
  return a.isEqualNode(b);
}
