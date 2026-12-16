import "./unblockDecision.css";
import { button } from "../dom";
import { stripMarkers } from "../thread";

/** Only the Concierge's explicit completed-decision format gets a change action. */
export function unblockDecision(text: string, change: (summary: string) => void): HTMLElement | null {
  const summary = stripMarkers(text).trimStart().split(/\r?\n/, 1)[0].replace(/\*\*/g, "");
  if (!/^Unblocked (?:task|epic)-[a-z0-9]+(?:[.-][a-z0-9]+)*: I decided \S.*/i.test(summary)) return null;
  const action = button("Change decision", () => change(summary), "decision-change");
  action.title = "Draft a message to change this decision";
  return action;
}
