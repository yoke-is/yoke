// Kitchen's own errors in words for the person. It imports no code, so scripts with no page can load it.
import type { UiError } from "./logic";

/** The codes Kitchen starts its errors with. */
const KITCHEN_TEXT = /\bERR_(?:KITCHEN|USAGE)\b/;
export const isKitchenText = (text: string): boolean => KITCHEN_TEXT.test(text);

/** How Yoke's own text ahead of a tool's error starts and ends: "Escape may not have reached Fern (", "Couldn't X: ". */
const TOOL_STARTS = /(?:command failed|not confirmed|timed out|unexpected output|kitchen [a-z-]+ on|ERR_)/.source;
const IN_PARENS = new RegExp(String.raw`^(?!${TOOL_STARTS})(.+?) \(${TOOL_STARTS}.*\bERR_.*\)(.*)$`, "s");
const AFTER_COLON = new RegExp(String.raw`^(?!${TOOL_STARTS})(.+?): ${TOOL_STARTS}`, "s");

/** `text` in words for the person when it holds an error of Kitchen's, else as it is. Words Yoke put
 *  around that error stay: they can say what may have happened and what to check. The rest claims
 *  neither that something was refused nor that it is safe to send again. */
export function kitchenPlain(text: string, kind = "failed"): string {
  if (!isKitchenText(text)) return text;
  // A sentence of Yoke's sent as a failed command: Kitchen's own text starts in lowercase or with its code.
  const said = text.replace(/^command failed: (?=[A-Z])(?!ERR_)/, "");
  const around = IN_PARENS.exec(said);
  if (around) return around[1] + around[2];
  const before = AFTER_COLON.exec(said);
  if (before) return `${before[1]}: ${kitchenPlain(said.slice(before[1].length + 2), kind)}`;
  if (/supervisor unavailable\b.* is not open\b/s.test(text)) return "This project's agents aren't running.";
  // It may have been queued, so nothing here says it wasn't.
  if (kind === "unconfirmed" || text.startsWith("not confirmed:")) return "Yoke couldn't confirm that the agent got it. Check before sending it again.";
  if (/ERR_KITCHEN unknown cook\b/.test(text)) return "That agent isn't in this project any more.";
  // `answerFailed` and `enterFailed` tell a refused press by the word "expected".
  if (/\bexpected\b/i.test(text) && !/argument/i.test(text)) return "The agent's screen no longer shows what was expected.";
  return "Yoke couldn't get an answer from this project's agents.";
}

/** `detail` as it goes inside brackets: a sentence loses its full stop, since the one around it has its own. */
export const inBrackets = (detail: string): string => detail.replace(/\.$/, "");

/** `e` with Kitchen's text moved out of its message into `details`. */
export function kitchenWorded(e: UiError): UiError {
  const message = kitchenPlain(e.message, e.kind);
  return message === e.message ? e : { ...e, message, details: e.details ?? e.message };
}
