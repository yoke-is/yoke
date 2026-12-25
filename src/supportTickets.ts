// Support tickets in the Inbox: for a member of Yoke's customer success group, every ticket waiting on
// support; for anyone signed in, support's newest reply on a ticket they made. yoke.is decides which
// (support_dm.rs reads them with the person's own sign-in); the window only remembers which it has shown.
import { call, render } from "./app";

const POLL_MS = 30_000;
const READ_KEY = "yoke.support-tickets.read";

export interface TicketUpdate {
  number: number;
  /** new: just made. message: the person wrote again. reply: support answered this person's ticket. */
  kind: "new" | "message" | "reply";
  subject: string;
  /** The id of the message it is about, larger for each later one. */
  message: number;
  body: string;
  created_at: string;
  /** Its page on yoke.is: the support queue's for a member, the ticket's own for who made it. */
  url: string;
}

let tickets: TicketUpdate[] = [];
/** Where all of them are, when the site had more than it lists at once: the queue for a member, this
 *  person's own list for anyone else. */
let rest: string | null = null;
/** The account `tickets` were read for. */
let owner: string | null = null;
let accountOf: () => string | null = () => null;

/** A read now, when polling runs. */
let kick: () => void = () => {};
/** The account last seen signed in. */
let seen: string | null = null;

/** What the last read brought, while the account it was read for is still the one signed in. An
 *  account seen for the first time (launch, a new sign-in) is read at once, not at the next tick. */
function mine(): TicketUpdate[] {
  const who = accountOf();
  if (who !== seen) {
    seen = who;
    if (who && who !== owner) queueMicrotask(kick);
  }
  return owner !== null && who === owner ? tickets : [];
}

/** The page with the tickets the list leaves out, if it leaves any out. */
export const moreTickets = (): string | null => (mine().length ? rest : null);

/** The last message shown per ticket. Each account keeps its own. */
const reads = (): Record<string, number> => {
  try {
    const v = JSON.parse(globalThis.localStorage?.getItem(`${READ_KEY}.${owner}`) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
};

/** Tickets whose newest message this person hasn't opened, newest first. */
export function unreadTickets(): TicketUpdate[] {
  const now = mine();
  if (!now.length) return [];
  const read = reads();
  return now.filter((t) => t.message > (read[String(t.number)] ?? 0));
}

export function markTicketsRead(read: TicketUpdate[]): void {
  if (!read.length || !mine().length) return;
  const r = reads();
  for (const t of read) r[String(t.number)] = Math.max(r[String(t.number)] ?? 0, t.message);
  globalThis.localStorage?.setItem(`${READ_KEY}.${owner}`, JSON.stringify(r));
}

/** Read them again. A read that fails leaves the last one's: the next is half a minute away. */
export async function refreshTickets(): Promise<void> {
  const me = accountOf();
  if (!me) return;
  try {
    // The core reads only with `me`'s own token, and answers null when someone else is signed in then.
    const page = await call<{ member: boolean; tickets: TicketUpdate[]; more: boolean } | null>("support_ticket_updates", { expectedUser: me });
    if (!page || accountOf() !== me) return;
    tickets = page.tickets;
    rest = page.more ? `https://yoke.is/${page.member ? "admin" : "support/mine"}` : null;
    owner = me;
  } catch {
    // Offline, stopped, or the site is down.
  }
}

/** Whose tickets these are: the signed-in person's user id, or null. */
export function setTicketAccount(account: () => string | null): void {
  accountOf = account;
}

/** Read every half minute, never two at once; one asked for meanwhile runs after. Signed out, nothing leaves the Mac. */
export function startTicketPolling(account: () => string | null): void {
  setTicketAccount(account);
  let reading = false;
  let again = false;
  const tick = () => {
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    void refreshTickets().then(() => render()).finally(() => {
      reading = false;
      if (again) {
        again = false;
        tick();
      }
    });
  };
  kick = tick;
  tick();
  setInterval(tick, POLL_MS);
}
