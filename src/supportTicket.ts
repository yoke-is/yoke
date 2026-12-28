// A support ticket beside the chat: the person writes to Yoke's support from any project, and the
// ticket made on yoke.is (its number, its link and both sides of its conversation) stays in a side
// panel. Nothing is made until the first Send, so opening the panel and closing it costs nothing. The
// list of all their tickets opens over it, and another picked there takes its place.
import { call, render } from "./app";
import { provideHelpOffer } from "./help";
import type { Project, UiError } from "./logic";
import { browserGuest } from "./platform";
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
}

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
/** Counts Stops, so a press one caught isn't taken up again by Resume. */
let stops = 0;
/** The press whose Send waits for a sign-in to be made again; the next press takes its place. */
let waiting: object | null = null;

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
  ({ project, prefill, link: null, unread: false, draft: "", ticket: null, error: null, readError: null, linkDead: null, sending: false, asked: 1 });

onResume(() => {
  void readTickets();
  void refreshTicket();
});
onStop(() => void (stops += 1));

const words = (e: unknown, other: string) => (e as UiError)?.kind === "support" ? (e as UiError).message : other;
/** The words for a ticket's own link no longer working, when that is what `e` says. */
const deadLink = (e: unknown) => (e as UiError)?.kind === "support-link" ? (e as UiError).message : null;

/** Opens the panel in project `p` for a new ticket, its box starting with `prefill`. */
export function startTicket(p: Project, prefill: string) {
  list = null;
  // One already open in this project stays, made or not: a Send may be waiting on a sign-in, and
  // the panel says what became of this press.
  if (open?.project === p.id) {
    open.prefill = prefill;
    open.asked += 1;
    return render();
  }
  stopPolling();
  open = fresh(p.id, prefill);
  render();
}

export function closeTicket() {
  open = null;
  list = null;
  left.clear();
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
const CREATE = "Create a ticket";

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

/** What a new ticket's box holds. */
const boxed = (o: OpenTicket) => o.draft || o.prefill;

/** Sends `text`: the first Send makes the ticket, each later one answers in it. Resolves to whether
 *  it went, so the box keeps the words when it didn't. */
export function sendTicket(text: string): Promise<boolean> {
  const o = open;
  if (!o || o.sending || !text.trim()) return Promise.resolve(false);
  if (stopped(o)) return Promise.resolve(false);
  waiting = null;
  const [pressed, before] = [boxed(o), stops];
  const go = async (again = false): Promise<boolean> => {
    // The sign-in can take a while. A second press made meanwhile waits here too (one ticket, not
    // two), and a panel closed or a Stop pressed meanwhile sends nothing.
    if (open !== o || o.sending || stopped(o)) return false;
    o.sending = true;
    o.error = null;
    sends += 1;
    render();
    const who = sameAccount();
    try {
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
      o.readError = null;
      o.linkDead = null;
      if (o.draft === text) o.draft = "";
      return true;
    } catch (e) {
      if (!o.ticket && !again && who && open === o && sameAccount() === who) {
        const mine = {};
        const later = new Promise<boolean>((done) => {
          // The sign-in can take minutes: it sends only what this press would have, for the same person.
          const resume = () => {
            if (waiting !== mine) return false;
            waiting = null;
            if (stopped(o)) return false;
            if (stops === before && boxed(o) === pressed && sameAccount() === who) return go(true);
            o.error = NOT_SENT;
            render();
            return false;
          };
          if (askAgain(e, who, CREATE, () => done(resume()))) waiting = mine;
        });
        if (waiting === mine) return later;
      }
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
