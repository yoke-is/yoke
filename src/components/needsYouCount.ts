import { button } from "../dom";
import { openInboxFor } from "./inboxView";

/** The Board tab's red count, as its own button so keyboards and screen readers reach it. The
 *  tasks it counts are listed in the Inbox, with everything else that needs the person, so it
 *  opens the Inbox on this project's items. */
export function needsYouCount(count: number, project: string): HTMLButtonElement {
  const label = `Open your Inbox: ${count === 1 ? "1 task needs" : `${count} tasks need`} you`;
  const b = button(count > 99 ? "99+" : String(count), () => openInboxFor(project), "badge needs-step");
  b.setAttribute("aria-label", label);
  b.setAttribute("title", label);
  return b;
}
