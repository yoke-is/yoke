/** Take a support ticket's link out of a line of Help's, putting words in its place, as
 *  help_tickets.rs does on a Mac: it is for whoever filed the ticket. True when it held one. */
export function cleanTicketLink(event: unknown): boolean {
  const e = event as { type?: unknown; alias?: unknown; role?: unknown; text?: unknown } | null;
  if (e?.type !== 'bot' || e.alias !== 'help' || e.role !== 'bot' || typeof e.text !== 'string') return false;
  const text = e.text.replace(/https:\/\/yoke\.is\/support\/t\/?#[A-Za-z0-9_-]+/g, 'a private link');
  const held = text !== e.text;
  e.text = text;
  return held;
}
