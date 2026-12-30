// What someone new to Yoke reads in a project's empty chat: what the Concierge does, and requests to
// start from. Pressing one only writes it in the message box; the person sends it.
import type { Project } from "../logic";
import { button, focusKeyed, h } from "../dom";
import { closeControl, isClosed } from "./bannerClose";
import { writeExample } from "./composer";

/** Each makes sense in an empty folder as well as in one with work in it. */
export const EXAMPLES = [
  "What's in this project so far? Explain it in plain words.",
  "Help me decide what to make first. Ask me a few questions, one at a time.",
  "Make a simple web page about me and show me a picture of it.",
  "What can you and the other agents do for me? Give me three examples.",
];

/** Closed once, it stays closed in every project on this Mac. */
const SLOT = "first-chat-guide";

export function firstChatGuide(p: Project): HTMLElement | null {
  if (isClosed(SLOT, SLOT)) return null;
  const name = p.chief?.trim() || "The Concierge";
  return h("section", { class: "chat-guide", "aria-label": "How to start" },
    h("p", {}, `${name} takes what you ask for, gets other agents to help when the work needs it, and tells you when it's done.`),
    h("div", { class: "chat-guide-try" }, h("p", { class: "muted" }, "Press an example to put it in the message box. Change it if you like, then send it."),
      focusKeyed(closeControl(SLOT, SLOT, "Hide these examples for good"), "guide-close", "start-invite")),
    h("ul", {}, ...EXAMPLES.map((text) => h("li", {}, button(text, () => writeExample(p, text, EXAMPLES), "chat-example")))),
  );
}
