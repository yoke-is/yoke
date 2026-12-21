// A support ticket beside the chat: the person writes to Yoke's support from any project, and the
// ticket made on yoke.is (its number, its link and both sides of its conversation) stays in a side
// panel. Nothing is made until the first Send, so opening the panel and closing it costs nothing.
import { call, render } from "./app";
import { provideHelpOffer } from "./help";
import type { Project, UiError } from "./logic";
import { browserGuest } from "./platform";
import { signedIn } from "./signin";
import { connectionsRunning } from "./stopSignal";
import { provideSupportMention, type SupportMember } from "./supportTeam";

export interface TicketMessage {
  role: "user" | "admin";
  body: string;
  created_at: string;
}

export interface Ticket {
  number: number;
  subject: string;
  /** The ticket's page on yoke.is, its secret link in the fragment. */
  url: string;
  status: string;
  messages: TicketMessage[];
}

export interface OpenTicket {
  project: string;
  /** What the box starts with before the first Send. */
  prefill: string;
  ticket: Ticket | null;
  error: string | null;
  sending: boolean;
}

/** How often an open ticket is read again for support's answers. */
export const TICKET_POLL_MS = 30_000;
let open: OpenTicket | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let reading = false;
/** Counts sends, so a read that a send overtook doesn't put back the thread from before it. */
let sends = 0;

export const openTicket = () => open;

const words = (e: unknown) => (e as UiError)?.kind === "support" ? (e as UiError).message : "Yoke couldn't send that. Try again.";

/** Opens the panel in project `p` for a new ticket, its box starting with `prefill`. */
export function startTicket(p: Project, prefill: string) {
  // A ticket already open in this project, or being made there, stays: its box is where the next
  // words go.
  if (open?.project === p.id && (open.ticket || open.sending)) return render();
  stopPolling();
  open = { project: p.id, prefill, ticket: null, error: null, sending: false };
  render();
}

export function closeTicket() {
  open = null;
  stopPolling();
  render();
}

function stopPolling() {
  if (timer) clearInterval(timer);
  timer = null;
}

function startPolling() {
  stopPolling();
  timer = setInterval(() => void refreshTicket(), TICKET_POLL_MS);
}

/** Reads the open ticket again; skipped while everything is stopped. */
export async function refreshTicket() {
  const o = open;
  if (!o?.ticket || reading || o.sending || !connectionsRunning()) return;
  reading = true;
  const before = sends;
  try {
    const t = await call<Ticket>("support_ticket_read", { number: o.ticket.number });
    if (open === o && sends === before) {
      o.ticket = t;
      o.error = null;
    }
  } catch (e) {
    if (open === o && sends === before) o.error = words(e);
  } finally {
    reading = false;
  }
  if (open === o) render();
}

/** Sends `text`: the first Send makes the ticket, each later one answers in it. Resolves to whether
 *  it went, so the box keeps the words when it didn't. */
export function sendTicket(text: string): Promise<boolean> {
  const o = open;
  if (!o || o.sending || !text.trim()) return Promise.resolve(false);
  if (!connectionsRunning()) {
    o.error = "Everything is stopped. Resume to send.";
    render();
    return Promise.resolve(false);
  }
  const go = async () => {
    // A second press made while the sign-in was read waits here too: one ticket, not two.
    if (o.sending) return false;
    o.sending = true;
    o.error = null;
    sends += 1;
    render();
    try {
      const t = o.ticket
        ? await call<Ticket>("support_ticket_send", { number: o.ticket.number, message: text })
        : await call<Ticket>("support_ticket_create", { message: text });
      const made = !o.ticket;
      o.ticket = t;
      if (made && open === o) startPolling();
      return true;
    } catch (e) {
      o.error = words(e);
      return false;
    } finally {
      o.sending = false;
      render();
    }
  };
  // A ticket is the signed-in person's: the first one waits for a sign-in when there is none.
  if (o.ticket) return go();
  return new Promise((done) => signedIn("Create a ticket", () => void go().then(done)));
}

/** Help's Create ticket and, until a piece that writes to a member directly is ready, @mentioning
 *  someone in Yoke's support group, which starts a ticket addressed to them. Yoke for Mac only: the
 *  web app has no way to keep a ticket's link. */
export function provideTicket() {
  if (browserGuest) return;
  provideHelpOffer("ticket", (p, prefill) => startTicket(p, prefill));
  provideSupportMention((p: Project, m: SupportMember) => startTicket(p, `Hi ${m.name}, I need support for...`), { fallback: true });
}

/** For tests. */
export function resetTicket() {
  open = null;
  stopPolling();
  reading = false;
}
