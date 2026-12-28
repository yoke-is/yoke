// A support ticket beside the chat: the person writes to Yoke's support from any project, and the
// ticket made on yoke.is (its number, its link and both sides of its conversation) stays in a side
// panel. Nothing is made until the first Send, so opening the panel and closing it costs nothing. A ticket
// about a selected part of the window is sent by the press that asks for it, with its picture.
import { call, render, state } from "./app";
import { toast } from "./components/toast";
import { describe, parseContextBlock } from "./drag/selection";
import { provideBugReport, provideHelpOffer } from "./help";
import type { Project, UiError } from "./logic";
import { browserGuest } from "./platform";
import { fitRoomImage } from "./roomImage";
import { signedIn } from "./signin";
import { connectionsRunning, onStop } from "./stopSignal";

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
  /** On a ticket just made: yoke.is had no room for its picture and kept the rest. */
  picture_dropped?: boolean;
}

/** The selected part of the window a ticket is about. */
export interface TicketSelection {
  message: string;
  picture: string;
  /** The ticket was made without the picture. */
  dropped: boolean;
  /** yoke.is has the ticket but this Mac couldn't keep its link: sending again would make a second one. */
  made: boolean;
  /** The screen it was asked for on, which shows its panel too: leaving that screen could lose what was typed there. */
  from: string;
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
  selection: TicketSelection | null;
}

/** yoke.is's limit for a ticket's picture, as a data URL. */
const PICTURE_MAX = 400 * 1024;
/** yoke.is's limit for one message. */
const MESSAGE_MAX = 8000;

/** How often an open ticket is read again for support's answers. */
export const TICKET_POLL_MS = 30_000;
let open: OpenTicket | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let reading = false;
/** Counts sends, so a read that a send overtook doesn't put back the thread from before it. */
let sends = 0;

/** Counts Stops, so a press one caught before anything left isn't taken up again by Resume. */
let stops = 0;
onStop(() => { stops += 1; });

export const openTicket = () => open;

/** Whether the screen on show, other than a project's own view, is where the open ticket was asked for. */
export const ticketAskedHere = () => !!open?.selection && open.selection.from === state.mode.kind;

const words = (e: unknown, other: string) => ["support", "support-made"].includes((e as UiError)?.kind) ? (e as UiError).message : other;
/** The words for a ticket's own link no longer working, when that is what `e` says. */
const deadLink = (e: unknown) => (e as UiError)?.kind === "support-link" ? (e as UiError).message : null;

/** Opens the panel in project `p` for a new ticket, its box starting with `prefill`. */
export function startTicket(p: Project, prefill: string) {
  // One already open in this project stays, made or not: a Send may be waiting on a sign-in, and
  // the panel says what became of this press.
  if (open?.project === p.id && open.selection && !open.ticket) {
    // About a selection and still on its way: it keeps the panel. One that didn't go gives it up.
    if (open.sending) return render();
  } else if (open?.project === p.id) {
    open.prefill = prefill;
    open.asked += 1;
    return render();
  }
  stopPolling();
  open = { project: p.id, prefill, ticket: null, error: null, readError: null, linkDead: null, sending: false, asked: 1, selection: null };
  render();
}

/** The ticket's words for a selection's context block: what it is about, where, then each element under it. */
export function selectionMessage(context: string): string {
  const items = parseContextBlock(context);
  const about = items.length ? `About ${describe(items[0])}${items.length > 1 ? ` and ${items.length - 1} more` : ""}` : "About a part of the window";
  const each = items.map((c) => Object.entries(c).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join(", "));
  // A folder's path says who is signed in to this Mac, which support doesn't need.
  const words = [about, "", (context.split("\n")[1] ?? "").replace(/: the user dragged .*$/, ""), ...each].join("\n").replace(/\/Users\/[^/\s,]+/g, "~");
  // Never half of a character the limit falls inside.
  return words.length > MESSAGE_MAX ? `${words.slice(0, MESSAGE_MAX - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : words;
}

/** Get support on a selected part of the window: opens the panel and makes the one ticket at once. */
export function reportSelection(p: Project, s: { context: string; picture: string }) {
  if (open?.sending) return toast("Your last message to support is still being sent. Try again in a moment.");
  stopPolling();
  open = { project: p.id, prefill: "", ticket: null, error: null, readError: null, linkDead: null, sending: false, asked: 1,
    selection: { message: selectionMessage(s.context), picture: s.picture, dropped: false, made: false, from: state.mode.kind } };
  render();
  void sendSelection();
}

/** Makes the open selection's ticket, once: nothing while it is being made or after. */
export function sendSelection(): Promise<boolean> {
  const o = open;
  const s = o?.selection;
  if (!o || !s || o.ticket || o.sending || s.made || stopped(o)) return Promise.resolve(false);
  const press = stops;
  return new Promise((done) => signedIn("Get support", () => void sendWith(o, press, async () => {
    // A second press that waited on the same sign-in finds the ticket made.
    if (o.ticket) return;
    // A picture that can't be made small enough doesn't hold back the rest.
    const picture = await fitRoomImage(s.picture, PICTURE_MAX).catch(() => null);
    if (!connectionsRunning()) throw { kind: "support", message: STOPPED };
    if (stops !== press) throw { kind: "support", message: STOPPED_FIRST };
    o.ticket = await call<Ticket>("support_ticket_create", { message: s.message, bug: true, ...(picture && { picture }) });
    s.dropped = !picture || o.ticket.picture_dropped === true;
    if (open === o) startPolling();
  }).then(done)));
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
const STOPPED_FIRST = "Everything was stopped before this was sent. Try again.";

/** What the panel says went wrong. That everything is stopped isn't said once it is running again, but
 *  a selection's ticket then says it still wasn't sent: Resume doesn't send it. */
export function ticketError(o: OpenTicket): string | null {
  const send = o.error !== STOPPED || !connectionsRunning() ? o.error : o.selection && !o.ticket ? STOPPED_FIRST : null;
  return o.linkDead ?? send ?? o.readError;
}

/** Whether everything is stopped, said in `o`'s panel. */
function stopped(o: OpenTicket): boolean {
  if (connectionsRunning()) return false;
  o.error = STOPPED;
  render();
  return true;
}

/** Runs one send for `o`, pressed when `stops` was `press`: `sending` while it is out, and says in its panel why it failed. */
async function sendWith(o: OpenTicket, press: number, send: () => Promise<void>): Promise<boolean> {
  // The sign-in can take a while. A second press made meanwhile waits here too (one ticket, not
  // two), and a panel closed or a Stop pressed meanwhile sends nothing.
  if (open !== o || o.sending || o.selection?.made || stopped(o)) return false;
  if (stops !== press) {
    // Unless a later press has made the ticket meanwhile.
    if (!o.ticket) {
      o.error = STOPPED_FIRST;
      render();
    }
    return false;
  }
  o.sending = true;
  o.error = null;
  sends += 1;
  render();
  try {
    await send();
    o.readError = null;
    o.linkDead = null;
    return true;
  } catch (e) {
    o.error = words(e, "Yoke couldn't send that. Try again.");
    o.linkDead = deadLink(e) ?? o.linkDead;
    if (o.selection && (e as UiError)?.kind === "support-made") o.selection.made = true;
    return false;
  } finally {
    o.sending = false;
    render();
  }
}

/** Sends `text`: the first Send makes the ticket, each later one answers in it. Resolves to whether
 *  it went, so the box keeps the words when it didn't. */
export function sendTicket(text: string): Promise<boolean> {
  const o = open;
  if (!o || o.sending || !text.trim() || (o.selection && !o.ticket)) return Promise.resolve(false);
  if (stopped(o)) return Promise.resolve(false);
  const press = stops;
  const go = () => sendWith(o, press, async () => {
    if (o.ticket) {
      const was = o.ticket;
      // Null when the answer went but the ticket couldn't be read back: the next read has the rest.
      o.ticket = await call<Ticket | null>("support_ticket_send", { number: was.number, message: text })
        ?? { ...was, status: "awaiting_support", messages: [...was.messages, { role: "user", body: text.trim(), created_at: new Date().toISOString() }] };
    } else {
      o.ticket = await call<Ticket>("support_ticket_create", { message: text });
      if (open === o) startPolling();
    }
  });
  // A ticket is the signed-in person's: the first one waits for a sign-in when there is none.
  if (o.ticket) return go();
  return new Promise((done) => signedIn("Create a ticket", () => void go().then(done)));
}

/** Help's Create ticket. Yoke for Mac only: the web app has no way to keep a ticket's link. `makeRoom`
 *  closes the panels that would cover the ticket beside a project. */
export function provideTicket(makeRoom: (project: string) => void) {
  if (browserGuest) return;
  provideHelpOffer("ticket", (p, prefill) => {
    makeRoom(p.id);
    startTicket(p, prefill);
  });
}

/** Get support on a selected part of the window, for Yoke for Mac only, as Create ticket is. */
export function provideSelectionTicket(makeRoom: (project: string) => void) {
  if (browserGuest) return;
  provideBugReport((p, s) => {
    makeRoom(p.id);
    reportSelection(p, s);
  });
}

/** For tests. */
export function resetTicket() {
  open = null;
  stopPolling();
  reading = false;
}
