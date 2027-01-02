// Keeps a list at its end as more comes in, for a person who reads there, and leaves one who scrolls
// or has gone further up alone. The chat's feed keeps these rules in its own way (chatView.ts `step`).
import { onReaderScroll, READER_MS, whenStill } from "./scrollStill";

/** Within this of the end, the list follows what comes in. */
const NEAR_END_PX = 24;

export interface FollowEnd {
  /** Call before the list changes, and what it gives back once the change is on the page. That says
   *  whether the list was at its end and is about to go to the new one. */
  changing(): () => boolean;
  /** Drop a move to the end that is waiting, as when the list is sent elsewhere. */
  stay(): void;
}

/** `settled` runs after each wait for the person's scroll, whether the list then went to its end or not. */
export function followEnd(list: HTMLElement, settled: () => void): FollowEnd {
  let inputAt = -Infinity;
  onReaderScroll(list, () => { inputAt = performance.now(); });
  // A write to the position now would stop the person's scroll.
  const reading = () => performance.now() - inputAt < READER_MS;
  followBox(list, reading);
  let callOff: (() => void) | undefined;
  const stay = () => {
    callOff?.();
    callOff = undefined;
  };
  return {
    stay,
    changing() {
      const height = list.scrollHeight;
      const end = height - list.clientHeight;
      const atEnd = end - list.scrollTop <= NEAR_END_PX;
      return () => {
        // By height, not by rows: an answer takes the place of the line that waited for it. Short of the
        // end, a scroll may still be on its way there. One waiting for that keeps the end it was for;
        // at the end, this is the newer one.
        if ((atEnd || !callOff) && list.scrollHeight > height) {
          stay();
          callOff = whenStill(list, reading, () => {
            callOff = undefined;
            // By a distance: a written position would undo scroll steps the page hasn't heard of yet.
            if (Math.abs(list.scrollTop - end) <= NEAR_END_PX) list.scrollBy({ top: list.scrollHeight - list.clientHeight - list.scrollTop, behavior: "instant" });
            settled();
          });
        }
        return atEnd && !!callOff;
      };
    },
  };
}

/** Keep a list at its end there as the message box under it grows and takes its room. */
function followBox(list: HTMLElement, reading: () => boolean) {
  if (typeof ResizeObserver === "undefined") return;
  let was = 0;
  let waiting = false;
  const follow = () => {
    const now = list.clientHeight;
    const lost = was - now;
    // By a distance, as the chat moves (chatView.ts `holdAnchor`). Off the page, it has no height.
    if (now && lost > 0 && list.scrollHeight - list.scrollTop - was <= NEAR_END_PX) list.scrollBy({ top: lost, behavior: "instant" });
    was = now;
  };
  new ResizeObserver(() => {
    if (waiting) return;
    if (!reading()) return follow();
    waiting = true;
    whenStill(list, reading, () => {
      waiting = false;
      follow();
    });
  }).observe(list);
}
