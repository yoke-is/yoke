// A task or epic reference alone in backticks is a mention of it, not a command: it gets the pill it
// gets in prose. Code with anything more in it stays code.
import { referenceTokens } from "../beadReferenceLogic";
import type { Child } from "../dom";

export const isTaskPill = (n: unknown): n is HTMLElement => n instanceof HTMLElement && n.classList.contains("task-id-pill");

/** The pill for code that is one task or epic reference and nothing else, as `decorate` draws it in
 *  prose; null when it's anything more, or names no task `decorate` knows. */
export function taskAlone(text: string, decorate: (text: string) => Child[]): HTMLElement | null {
  if (referenceTokens(text)[0]?.text !== text) return null;
  const drawn = decorate(text).filter((n) => n !== null && n !== "");
  return drawn.length === 1 && isTaskPill(drawn[0]) ? drawn[0] : null;
}
