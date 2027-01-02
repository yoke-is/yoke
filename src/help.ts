// Help in the chat. "@help" alone is answered here with a greeting; a message that starts with "@help" goes to
// the project's Concierge, whose preamble then asks it to answer as Help and to end with a ticket block when
// the Yoke team should look (src-tauri/src/preamble.rs). The app hides that block and asks the user to file it.
import type { Project } from "./logic";
import { leadingMention, type Turn } from "./thread";

export const HELP = "Help";
export const GREETING = "How can I help?";
const LEADING = /^\s*@help(?![\w.-])/i;
// The block, wherever it is in the reply and even never closed, so its text never shows.
const BLOCK = /<!--\s*yoke:ticket\b([\s\S]*?)(?:-->|$(?![\s\S]))/g;

export interface Ticket {
  subject: string;
  summary: string;
}

/** What Help's greeting offers besides the chat box, in the order shown. */
export type HelpOffer = "dm" | "ticket" | "logs";

export interface HelpOfferText {
  key: HelpOffer;
  /** The bullet's words; "@DROdio" in them shows as a pill. */
  line: string;
  button: string;
  /** The words the side panel's box starts with, if it has one. */
  prefill: string;
}

export const ASK_ANYTHING = "Asking me anything in the chat box below";
export const HELP_OFFERS: readonly HelpOfferText[] = [
  { key: "dm", line: "Send a DM (bugs, feature requests, feedback, kudos) to @DROdio, the founder of Yoke", button: "Send DM", prefill: "Hey @DROdio, I wanted to share this with you..." },
  { key: "ticket", line: "Create a support ticket", button: "Create ticket", prefill: "I need support for..." },
  { key: "logs", line: "Copy Yoke logs to clipboard (great for troubleshooting with Claude Code or Codex)", button: "Copy Logs", prefill: "" },
];

/** Opens the offer's side panel in project `p`, its box starting with `prefill`. */
export type HelpOfferAction = (p: Project, prefill: string) => void;
const actions = new Map<HelpOffer, HelpOfferAction>();

/** Called by the piece that does `key` once it works: until then the greeting doesn't show its button. */
export function provideHelpOffer(key: HelpOffer, action: HelpOfferAction | null): void {
  if (action) actions.set(key, action);
  else actions.delete(key);
}

/** The offers that have a piece behind them, in the greeting's order. */
export const readyHelpOffers = (): (HelpOfferText & { open: HelpOfferAction })[] =>
  HELP_OFFERS.flatMap((o) => {
    const open = actions.get(o.key);
    return open ? [{ ...o, open }] : [];
  });

/** What someone invited to a project reads instead of the `dm` offer: they write only to people in it. */
export const GUEST_DM = "Send a DM to someone in this project";
let guestDm: ((p: Project) => (() => void) | null) | null = null;

/** Called by the piece that lets someone invited to a project write to the people in it, once it works. */
export function provideGuestDm(find: (p: Project) => (() => void) | null): void {
  guestDm = find;
}

/** Opens Send DM for someone invited to `p`; null when they aren't, or have no one to write to there. */
export const guestDmIn = (p: Project): (() => void) | null => guestDm?.(p) ?? null;

/** Whether `text` starts by naming Help, by the rule that sends it there. */
export const leadsWithHelp = (text: string) => leadingMention(text)?.[1].toLowerCase() === "help";

/** Files a support ticket about a selection: its context block, and the picture as the viewer shows it. */
export type BugReport = (p: Project, selection: { context: string; picture: string }) => void;
let reportBug: BugReport | null = null;

/** Called by the piece that files the ticket in one press: until then a selection offers no Get support button. */
export function provideBugReport(action: BugReport | null): void {
  reportBug = action;
}
export const bugReport = () => reportBug;

/** `text` addressed to Help, unless it starts by naming someone. */
export const toHelp = (text: string) => (/^\s*@/.test(text) ? text : `@help ${text.trimStart()}`);

/** Just "@help", which Help answers itself. */
export const isBareHelp = (text: string) => LEADING.test(text) && !text.replace(LEADING, "").trim();

/** Whether a name's handle is "help", which `refuse_help` in src-tauri/src/preamble.rs refuses too. */
export const namesHelp = (name: string) => /^[^a-z0-9]*help[^a-z0-9]*$/i.test(name);

/** A turn Help answers: the greeting exchange, or a message to the Concierge that starts with "@help". */
export const isHelpTurn = (t: Turn) => t.bot === "help" || (!t.bot && LEADING.test(t.text));

/** The reply's last ticket block, if it is a usable one. */
export function ticketIn(text: string): Ticket | null {
  const block = [...text.matchAll(BLOCK)].at(-1)?.[1];
  if (!block) return null;
  const field = (name: string) => new RegExp(`^\\s*${name}:[ \\t]*([\\s\\S]*?)(?=^\\s*(?:subject|summary):|$(?![\\s\\S]))`, "mi").exec(block)?.[1].trim() ?? "";
  const subject = field("subject").split("\n")[0].slice(0, 200);
  const summary = field("summary");
  return subject && summary ? { subject, summary } : null;
}

/** Whether Help offered a ticket in `t`, filed since or not. */
export const offeredTicket = (t: Turn) => isHelpTurn(t) && t.replies.some((r) => r.isFinal && !!ticketIn(r.text));

/** The reply as shown: without its ticket block. */
export const withoutTicket = (text: string) => text.replace(BLOCK, "").replace(/\n{3,}/g, "\n\n").trim();

/** The reply in `t` whose ticket waits for the user: none once Help has answered after it (filed, or not now). */
export function pendingTicket(t: Turn): Ticket | null {
  if (!isHelpTurn(t) || t.bot || t.replies.some((r) => r.from === HELP)) return null;
  const last = t.replies.filter((r) => r.isFinal && !r.from).at(-1);
  return last ? ticketIn(last.text) : null;
}

/**
 * The text to send: right after Help's "How can I help?", a message without a leading @mention goes to Help.
 * Only that one: once Help has answered, the next goes to the Concierge unless it starts with @help.
 */
export function continueHelp(text: string, thread: Turn[]): string {
  return thread.at(-1)?.bot === "help" ? toHelp(text) : text;
}

/** Help needs the project's Concierge: a host whose kitchen reports a sous. */
export function conciergeUp(p: Project | undefined, role: string, status: unknown): boolean {
  if (!p || role === "guest" || !status || typeof status !== "object" || !("agents" in status)) return false;
  return (status as { agents: { role: string }[] }).agents.some((a) => a.role === "sous");
}
