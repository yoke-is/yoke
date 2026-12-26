// Kitchen's own errors in words for the person. It imports no code, so scripts with no page can load it.
import type { UiError } from "./logic";

/** The codes Kitchen starts its errors with. */
const KITCHEN_TEXT = /\bERR_(?:KITCHEN|USAGE)\b/;
export const isKitchenText = (text: string): boolean => KITCHEN_TEXT.test(text);

/** `text` in words for the person when it holds an error of Kitchen's, else as it is. */
export function kitchenPlain(text: string, kind = "failed"): string {
  if (!isKitchenText(text)) return text;
  if (/supervisor unavailable\b.* is not open\b/s.test(text)) return "This project's agents aren't running.";
  // It may have been queued, so nothing here says it wasn't.
  if (kind === "unconfirmed") return "Yoke couldn't confirm that the agent got it. Check before sending it again.";
  if (/ERR_KITCHEN unknown cook\b/.test(text)) return "That agent isn't in this project any more.";
  // `answerFailed` and `enterFailed` tell a refused press by the word "expected".
  if (/\bexpected\b/i.test(text) && !/argument/i.test(text)) return "The agent's screen no longer shows what was expected.";
  return "This project's agents didn't take that. Try again, and use Report a problem if it keeps happening.";
}

/** `e` with Kitchen's text moved out of its message into `details`. */
export function kitchenWorded(e: UiError): UiError {
  const message = kitchenPlain(e.message, e.kind);
  return message === e.message ? e : { ...e, message, details: e.details ?? e.message };
}
