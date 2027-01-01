// The ? beside a control: pressing it boxes the control as a drag would and asks the
// project's Concierge about it in the Ask window, so people learn they can box anything.
import helpSquareSvg from "../assets/help-square.svg?raw";
import { askAbout, asksAbout } from "../drag/askAbout";
import { iconButton } from "./icons";
import { toast } from "./toast";

// Tabler Icons outline/help-square (MIT); the SVG carries its notice into the bundle.
export const HelpAskIcon = helpSquareSvg;

/**
 * Put a ? in `beside` (the control's name, inside `control`) that shows while the pointer is over
 * `control` (or the ? has keyboard focus), and asks about the whole of `control`. `what` names it
 * for the ?'s tooltip and screen readers, and can be sent: fixed words, never a person's. Returns `control`.
 */
export function withHelpAsk<E extends HTMLElement>(control: E, beside: HTMLElement, what: string): E {
  const ask = iconButton(HelpAskIcon, `Ask about ${what}`, () => {
    if (!askAbout(control, what)) toast("Open a project to ask its Concierge about this.");
  }, "help-ask");
  // The parsed SVG keeps its source's line breaks as text, which would join the heading's name.
  for (const node of [...ask.querySelectorAll("svg *"), ask.querySelector("svg")]) {
    for (const child of [...node?.childNodes ?? []]) if (child.nodeType === Node.TEXT_NODE && !child.textContent?.trim()) child.remove();
  }
  ask.hidden = !asksAbout();
  control.classList.add("help-ask-host");
  beside.append(ask);
  return control;
}
