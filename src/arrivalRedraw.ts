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
export function readsSame(was: Node, now: Node): boolean {
  if (was.isEqualNode(now)) return true;
  if (!(was instanceof Element && now instanceof Element) || !now.querySelector(TICKING)) return false;
  const [a, b] = [was, now].map((e) => {
    const still = e.cloneNode(true) as Element;
    for (const clock of still.querySelectorAll(TICKING)) clock.replaceChildren();
    return still;
  });
  return a.isEqualNode(b);
}

/** Set the clocks in `was`, which stays on the page, to what `now`, a draw that reads the same, says. */
export function setClocks(was: Node, now: Node): void {
  if (!(was instanceof Element && now instanceof Element)) return;
  const next = now.querySelectorAll(TICKING);
  was.querySelectorAll(TICKING).forEach((clock, i) => {
    if (!clock.isEqualNode(next[i])) clock.replaceChildren(...next[i].childNodes);
  });
}
