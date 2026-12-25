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
  /** Why the last Send didn't go, until the next one. */
  error: string | null;
  /** Why the last read for support's answers failed, until one works. */
  readError: string | null;
  /** What to say while the ticket's link no longer works, until it works again. Kept apart from
   *  `error`: an answer the link refused still didn't go once the link is back. */
  linkDead: string | null;
  sending: boolean;
  /** Counts the times a ticket was asked for here, so the panel notices one asked for while open. */
  asked: number;
}

/** How often an open ticket is read again for support's answers. */
export const TICKET_POLL_MS = 30_000;
let open: OpenTicket | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let reading = false;
/** Counts sends, so a read that a send overtook doesn't put back the thread from before it. */
let sends = 0;

export const openTicket = () => open;

const words = (e: unknown, other: string) => (e as UiError)?.kind === "support" ? (e as UiError).message : other;
/** The words for a ticket's own link no longer working, when that is what `e` says. */
const deadLink = (e: unknown) => (e as UiError)?.kind === "support-link" ? (e as UiError).message : null;

/** Opens the panel in project `p` for a new ticket, its box starting with `prefill`. */
export function startTicket(p: Project, prefill: string) {
  // One already open in this project stays, made or not: a Send may be waiting on a sign-in, and
  // the panel says what became of this press.
  if (open?.project === p.id) {
    open.prefill = prefill;
    open.asked += 1;
    return render();
  }
  stopPolling();
  open = { project: p.id, prefill, ticket: null, error: null, readError: null, linkDead: null, sending: false, asked: 1 };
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
      o.readError = null;
      o.linkDead = null;
    }
  } catch (e) {
    if (open === o && sends === before) {
      o.readError = words(e, "Yoke couldn't check for support's answer.");
      o.linkDead = deadLink(e) ?? o.linkDead;
    }
  } finally {
    reading = false;
  }
  if (open === o) render();
}

const STOPPED = "Everything is stopped. Resume to send.";

/** What the panel says went wrong. That everything was stopped isn't said once it is running again. */
export function ticketError(o: OpenTicket): string | null {
  const send = o.error === STOPPED && connectionsRunning() ? null : o.error;
  return o.linkDead ?? send ?? o.readError;
}

/** Whether everything is stopped, said in `o`'s panel. */
function stopped(o: OpenTicket): boolean {
  if (connectionsRunning()) return false;
  o.error = STOPPED;
  render();
  return true;
}

/** Sends `text`: the first Send makes the ticket, each later one answers in it. Resolves to whether
 *  it went, so the box keeps the words when it didn't. */
export function sendTicket(text: string): Promise<boolean> {
  const o = open;
  if (!o || o.sending || !text.trim()) return Promise.resolve(false);
  if (stopped(o)) return Promise.resolve(false);
  const go = async () => {
    // The sign-in can take a while. A second press made meanwhile waits here too (one ticket, not
    // two), and a panel closed or a Stop pressed meanwhile sends nothing.
    if (open !== o || o.sending || stopped(o)) return false;
    o.sending = true;
    o.error = null;
    sends += 1;
    render();
    try {
      if (o.ticket) {
        const was = o.ticket;
        // Null when the answer went but the ticket couldn't be read back: the next read has the rest.
        o.ticket = await call<Ticket | null>("support_ticket_send", { number: was.number, message: text })
          ?? { ...was, status: "awaiting_support", messages: [...was.messages, { role: "user", body: text.trim(), created_at: new Date().toISOString() }] };
      } else {
        o.ticket = await call<Ticket>("support_ticket_create", { message: text });
        if (open === o) startPolling();
      }
      o.readError = null;
      o.linkDead = null;
      return true;
    } catch (e) {
      o.error = words(e, "Yoke couldn't send that. Try again.");
      o.linkDead = deadLink(e) ?? o.linkDead;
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
 *  web app has no way to keep a ticket's link. `makeRoom` closes the panels that would cover the
 *  ticket beside a project. */
export function provideTicket(makeRoom: (project: string) => void) {
  if (browserGuest) return;
  const begin = (p: Project, prefill: string) => {
    makeRoom(p.id);
    startTicket(p, prefill);
  };
  provideHelpOffer("ticket", begin);
  provideSupportMention((p: Project, m: SupportMember) => begin(p, `Hi ${m.name}, I need support for...`), { fallback: true });
}

/** For tests. */
export function resetTicket() {
  open = null;
  stopPolling();
  reading = false;
}
