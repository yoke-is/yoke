// Help in the chat. "@help" alone is answered here with a greeting; a message that starts with "@help" goes to
// the project's Concierge, whose preamble then asks it to answer as Help and to end with a ticket block when
// the Yoke team should look (src-tauri/src/preamble.rs). The app hides that block and asks the user to file it.
import type { Project } from "./logic";
import type { Turn } from "./thread";

export const HELP = "Help";
export const GREETING = "How can I help?";
const LEADING = /^\s*@help(?![\w.-])/i;
// The block, wherever it is in the reply and even never closed, so its text never shows.
const BLOCK = /<!--\s*yoke:ticket\b([\s\S]*?)(?:-->|$(?![\s\S]))/g;

export interface Ticket {
  subject: string;
  summary: string;
}

/** Just "@help", which Help answers itself. */
export const isBareHelp = (text: string) => LEADING.test(text) && !text.replace(LEADING, "").trim();

/** A turn Help answers: the greeting exchange, or a message to the Concierge that starts with "@help". */
export const isHelpTurn = (t: Turn) => t.bot === "help" || (!t.bot && LEADING.test(t.text));

/** The reply's last ticket block, if it is a usable one. */
export function ticketIn(text: string): Ticket | null {
  const block = [...text.matchAll(BLOCK)].at(-1)?.[1];
  if (!block) return null;
  const field = (name: string) => new RegExp(`^\\s*${name}:[ \\t]*([\\s\\S]*?)(?=^\\s*\\w+:|$(?![\\s\\S]))`, "mi").exec(block)?.[1].trim() ?? "";
  const subject = field("subject").split("\n")[0].slice(0, 200);
  const summary = field("summary");
  return subject && summary ? { subject, summary } : null;
}

/** The reply as shown: without its ticket block. */
export const withoutTicket = (text: string) => text.replace(BLOCK, "").replace(/\n{3,}/g, "\n\n").trim();

/** The reply in `t` whose ticket waits for the user: none once Help has answered after it (filed, or not now). */
export function pendingTicket(t: Turn): Ticket | null {
  if (!isHelpTurn(t) || t.bot || t.replies.some((r) => r.from === HELP)) return null;
  const last = t.replies.filter((r) => r.isFinal && !r.from).at(-1);
  return last ? ticketIn(last.text) : null;
}

/**
 * The text to send: while the thread's latest turn is a Help conversation that hasn't ended in a ticket
 * decision, a message without a leading @mention goes on to Help.
 */
export function continueHelp(text: string, thread: Turn[]): string {
  const last = thread.at(-1);
  const open = last && isHelpTurn(last) && (last.bot === "help" || !last.replies.some((r) => r.from === HELP));
  return open && !/^\s*@/.test(text) ? `@help ${text.trimStart()}` : text;
}

/** Help needs the project's Concierge: a host whose kitchen reports a sous. */
export function conciergeUp(p: Project | undefined, role: string, status: unknown): boolean {
  if (!p || role === "guest" || !status || typeof status !== "object" || !("agents" in status)) return false;
  return (status as { agents: { role: string }[] }).agents.some((a) => a.role === "sous");
}
