import { setMode } from "../app";
import { button } from "../dom";

/** The Board tab's red count, as its own button so keyboards and screen readers reach it. The
 *  tasks it counts are listed in the Inbox, with everything else that needs the person, so it
 *  opens the Inbox. */
export function needsYouCount(count: number): HTMLButtonElement {
  const label = `Open your Inbox: ${count === 1 ? "1 task needs" : `${count} tasks need`} you`;
  const b = button(count > 99 ? "99+" : String(count), () => setMode({ kind: "inbox" }), "badge needs-step");
  b.setAttribute("aria-label", label);
  b.setAttribute("title", label);
  return b;
}
