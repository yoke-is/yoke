// A support ticket beside the chat: the person writes to Yoke's support from any project, and the
// ticket made on yoke.is (its number, its link and both sides of its conversation) stays in a side
// panel. Nothing is made until the first Send, so opening the panel and closing it costs nothing. A ticket
// about a selected part of the window is sent by the press that asks for it, with its picture. The
// list of all their tickets opens over it, and another picked there takes its place.
import { call, render, state } from "./app";
import { toast } from "./components/toast";
import { describe, parseContextBlock } from "./drag/selection";
import { provideBugReport, provideHelpOffer } from "./help";
import type { Project, UiError } from "./logic";
import { browserGuest } from "./platform";
import { fitRoomImage } from "./roomImage";
import { signedIn, signedInPerson, signInAgain } from "./signin";
import { connectionsRunning, onResume, onStop } from "./stopSignal";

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
}

/** One of the signed-in person's tickets, as yoke.is lists them. */
export interface ListedTicket {
  number: number;
  subject: string;
  status: string;
  updated_at: string;
  /** Its secret link as it is now. */
  url: string;
  signed_in: boolean;
}

/** All of the person's tickets, shown over the open one. */
export interface TicketList {
  /** Null until a read worked. */
  tickets: ListedTicket[] | null;
  /** yoke.is has older ones it left out. */
  more: boolean;
  error: string | null;
  loading: boolean;
}

export interface OpenTicket {
  project: string;
  /** Its link when it was picked from the list; null for one made here, whose link this Mac keeps. */
  link: string | null;
  /** Picked from the list, and its conversation not read yet. */
  unread: boolean;
  /** What is typed and not sent, kept while another ticket is open. */
  draft: string;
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
  /** The screen Get support was pressed on, which shows its panel too: leaving that screen could lose what
   *  was typed there. Null for a ticket asked for in Help. */
  from: string | null;
}

/** yoke.is's limit for a ticket's picture, as a data URL. */
const PICTURE_MAX = 400 * 1024;
/** yoke.is's limit for one message. */
const MESSAGE_MAX = 8000;

/** How often an open ticket is read again for support's answers. */
export const TICKET_POLL_MS = 30_000;
let open: OpenTicket | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let reading: OpenTicket | null = null;
let list: TicketList | null = null;
/** Tickets with an answer half written, left for another one in the list. */
const left = new Map<number, OpenTicket>();
/** Whose list and picked tickets these are: undefined before the first look, null signed out. */
let owner: string | null | undefined;
/** Counts sends, so a read that a send overtook doesn't put back the thread from before it. */
let sends = 0;
/** The press whose Send waits for a sign-in to be made again; the next press takes its place. */
let waiting: object | null = null;

/** Counts Stops, so a press one caught before anything left isn't taken up again by Resume. */
let stops = 0;
onStop(() => { stops += 1; });

/** What was open when `who`'s saved sign-in turned out to have ended, for when they sign in again,
 *  however they do: they never signed out, so nothing they typed goes. */
let ended: { who: string; open: OpenTicket | null; left: Map<number, OpenTicket> } | null = null;

/** Who is signed in now. What the last account's list gave goes the moment that changes. */
function sameAccount(): string | null {
  const who = signedInPerson()?.user_id ?? null;
  if (who === owner) return who;
  if (owner) {
    left.clear();
    if (open?.link) {
      open = null;
      list = null;
      stopPolling();
    }
  }
  owner = who;
  if (list) {
    list = { tickets: null, more: false, error: null, loading: false };
    if (who) queueMicrotask(() => void readTickets());
  }
  if (who) {
    if (ended?.who === who) {
      for (const [n, o] of ended.left) left.set(n, o);
      if (!open && ended.open) {
        open = ended.open;
        startPolling();
        queueMicrotask(() => void refreshTicket());
      } else if (ended.open?.ticket && ended.open.draft.trim()) left.set(ended.open.ticket.number, ended.open);
    }
    ended = null;
  }
  return who;
}

export function openTicket(): OpenTicket | null {
  sameAccount();
  return open;
}

/** The list over the open ticket, while it shows. */
export const ticketList = () => (openTicket() ? list : null);
/** Whether someone is signed in, whose tickets the list can show. */
export const listOwner = () => sameAccount() !== null;

const STOPPED_LIST = "Everything is stopped. Resume to see your tickets.";

/** What the list says went wrong. That everything was stopped isn't said once it is running again. */
export const listError = (l: TicketList) => (l.error === STOPPED_LIST && connectionsRunning() ? null : l.error);

/** Shows all of the person's tickets over the open one. */
export function openTicketList() {
  if (!openTicket()) return;
  list = { tickets: null, more: false, error: null, loading: false };
  void readTickets();
}

export function closeTicketList() {
  list = null;
  render();
}

/** `who`'s saved sign-in ended while Yoke ran, when that is what `e` says: asks for it again, and `then`
 *  runs once someone signed in there. False for any other error. */
function askAgain(e: unknown, who: string, what: string, then: () => void): boolean {
  ended = { who, open: open?.link ? open : null, left: new Map(left) };
  if (!signInAgain(e, what, then)) {
    ended = null;
    return false;
  }
  // Seen as signed out now, whether or not a redraw reaches this panel before the next sign-in.
  sameAccount();
  return true;
}

/** Reads the list for whoever is signed in; signed out, nothing is asked. */
export async function readTickets() {
  const who = sameAccount();
  const l = list;
  if (!l || l.loading) return;
  if (who && !connectionsRunning()) l.error = STOPPED_LIST;
  if (!who || !connectionsRunning()) return render();
  l.loading = true;
  l.error = null;
  render();
  try {
    const got = await call<{ tickets: ListedTicket[]; more: boolean }>("support_tickets_mine", { expectedUser: who });
    l.tickets = got.tickets;
    l.more = got.more;
  } catch (e) {
    l.loading = false;
    // Unless this list is no longer shown.
    if (list === l && sameAccount() === who && askAgain(e, who, "See your tickets", () => { if (openTicket() && !list) openTicketList(); })) return;
    l.error = words(e, "Yoke couldn't read your tickets. Try again.");
  }
  l.loading = false;
  // Another account's sign-in or a new opening made a list of its own meanwhile.
  if (list === l) render();
}

/** Opens `t`, picked in the list, in place of the ticket under it. */
export function showTicket(t: ListedTicket) {
  const was = openTicket();
  if (!was) return;
  list = null;
  if (was.ticket?.number !== t.number) {
    if (was.ticket && was.draft.trim()) left.set(was.ticket.number, was);
    open = left.get(t.number) ?? {
      ...fresh(was.project, ""), unread: true,
      ticket: { number: t.number, subject: t.subject, url: t.url, status: t.status, messages: [] },
    };
    left.delete(t.number);
    open.project = was.project;
    open.from = was.from;
  }
  const o = open!;
  // The list has the link that works now, whatever became of the one this was opened with.
  o.link = t.url;
  o.ticket = { ...o.ticket!, url: t.url };
  o.linkDead = o.readError = null;
  startPolling();
  render();
  void refreshTicket();
}

const fresh = (project: string, prefill: string): OpenTicket =>
  ({ project, prefill, link: null, unread: false, draft: "", ticket: null, error: null, readError: null, linkDead: null, sending: false, asked: 1, selection: null, from: null });

/** The words typed for `o`, if it never became a ticket: another one asked for in project `p` keeps them. */
const unsent = (o: OpenTicket, p: string) => (o.project === p && !o.ticket && o.draft !== o.prefill ? o.draft : "");

onResume(() => {
  void readTickets();
  void refreshTicket();
});

/** Whether the screen on show, other than a project's own view, is where the open ticket was asked for. */
export const ticketAskedHere = () => open?.from === state.mode.kind;

const words = (e: unknown, other: string) => ["support", "support-made"].includes((e as UiError)?.kind) ? (e as UiError).message : other;
/** The words for a ticket's own link no longer working, when that is what `e` says. */
const deadLink = (e: unknown) => (e as UiError)?.kind === "support-link" ? (e as UiError).message : null;

/** Opens the panel in project `p` for a new ticket, its box starting with `prefill`. */
export function startTicket(p: Project, prefill: string) {
  list = null;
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
  const from = open;
  open = fresh(p.id, prefill);
  if (from) open.draft = unsent(from, p.id);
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
  const was = openTicket();
  list = null;
  stopPolling();
  // A half-written answer waits with its own ticket.
  if (was?.ticket && was.draft.trim()) left.set(was.ticket.number, was);
  open = { ...fresh(p.id, ""), draft: was ? unsent(was, p.id) : "", from: state.mode.kind,
    selection: { message: selectionMessage(s.context), picture: s.picture, dropped: false, made: false } };
  render();
  void sendSelection();
}

/** Makes the open selection's ticket, once: nothing while it is being made or after. */
export function sendSelection(): Promise<boolean> {
  const o = open;
  const s = o?.selection;
  if (!o || !s || o.ticket || o.sending || s.made || stopped(o)) return Promise.resolve(false);
  const at = press(o, "Get support");
  return new Promise((done) => signedIn(at.what, () => void sendWith(o, at, async () => {
    // A second press that waited on the same sign-in finds the ticket made.
    if (o.ticket) return;
    // A picture that can't be made small enough doesn't hold back the rest.
    const picture = await fitRoomImage(s.picture, PICTURE_MAX).catch(() => null);
    if (!connectionsRunning()) throw { kind: "support", message: STOPPED };
    if (stops !== at.stops) throw { kind: "support", message: STOPPED_FIRST };
    o.ticket = await call<Ticket>("support_ticket_create", { message: s.message, bug: true, ...(picture && { picture }) });
    s.dropped = !picture || o.ticket.picture_dropped === true;
    if (open === o) startPolling();
  }).then(done)));
}

export function closeTicket() {
  // A selection's ticket took the panel by itself: answers waiting on others still wait.
  if (!open?.selection) left.clear();
  open = null;
  list = null;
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

const linkOf = (o: OpenTicket) => (o.link ? { link: o.link } : {});

/** Reads the open ticket again; skipped while everything is stopped. */
export async function refreshTicket() {
  const o = open;
  if (!o?.ticket || reading === o || o.sending || !connectionsRunning()) return;
  reading = o;
  const before = sends;
  try {
    const t = await call<Ticket>("support_ticket_read", { number: o.ticket.number, ...linkOf(o) });
    if (open === o && sends === before) {
      o.ticket = t;
      o.unread = false;
      o.readError = null;
      o.linkDead = null;
    }
  } catch (e) {
    if (open === o && sends === before) {
      o.readError = words(e, "Yoke couldn't check for support's answer.");
      o.linkDead = deadLink(e) ?? o.linkDead;
    }
  } finally {
    if (reading === o) reading = null;
  }
  if (open === o) render();
}

const STOPPED = "Everything is stopped. Resume to send.";
const NOT_SENT = "This wasn't sent. Press Create ticket to send it.";
/** As above, for a selection's ticket: its panel starts it with "Not sent." and has Try again. */
const NOT_SENT_SELECTION = "Press Try again to send it.";
const CREATE = "Create a ticket";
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

/** What a new ticket's box holds. */
const boxed = (o: OpenTicket) => o.draft || o.prefill;
/** A press of Send: what its sign-in is for, and the Stops and the box's words when it was made. */
interface Press {
  what: string;
  stops: number;
  box: string;
}
function press(o: OpenTicket, what: string): Press {
  waiting = null;
  return { what, stops, box: boxed(o) };
}

/** Runs one send for `o` as pressed at `at`: `sending` while it is out, and says in its panel why it failed.
 *  A new ticket whose saved sign-in turns out to have ended asks for it `again`, once. */
async function sendWith(o: OpenTicket, at: Press, send: () => Promise<void>, again = false): Promise<boolean> {
  // The sign-in can take a while. A second press made meanwhile waits here too (one ticket, not
  // two), and a panel closed or a Stop pressed meanwhile sends nothing.
  if (open !== o || o.sending || o.selection?.made || stopped(o)) return false;
  if (stops !== at.stops) {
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
  const who = sameAccount();
  try {
    await send();
    o.readError = null;
    o.linkDead = null;
    return true;
  } catch (e) {
    if (!o.ticket && !again && who && open === o && sameAccount() === who) {
      const mine = {};
      const later = new Promise<boolean>((done) => {
        // The sign-in can take minutes: it sends only what this press would have, for the same person.
        const resume = () => {
          if (waiting !== mine) return false;
          waiting = null;
          if (boxed(o) === at.box && sameAccount() === who) return sendWith(o, at, send, true);
          if (stopped(o)) return false;
          o.error = o.selection ? NOT_SENT_SELECTION : NOT_SENT;
          render();
          return false;
        };
        if (askAgain(e, who, at.what, () => done(resume()))) waiting = mine;
      });
      if (waiting === mine) return later;
    }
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
  const at = press(o, CREATE);
  const go = () => sendWith(o, at, async () => {
    if (o.ticket) {
      const was = o.ticket;
      // Null when the answer went but the ticket couldn't be read back: the next read has the rest.
      const now = await call<Ticket | null>("support_ticket_send", { number: was.number, ...linkOf(o), message: text });
      if (now) o.unread = false;
      o.ticket = now ?? { ...was, status: "awaiting_support", messages: [...was.messages, { role: "user", body: text.trim(), created_at: new Date().toISOString() }] };
    } else {
      o.ticket = await call<Ticket>("support_ticket_create", { message: text });
      if (open === o) startPolling();
    }
    if (o.draft === text) o.draft = "";
  });
  // A ticket is the signed-in person's: the first one waits for a sign-in when there is none.
  if (o.ticket) return go();
  return new Promise((done) => signedIn(CREATE, () => void go().then(done)));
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
  list = null;
  left.clear();
  ended = waiting = null;
  owner = undefined;
  stopPolling();
  reading = null;
}
