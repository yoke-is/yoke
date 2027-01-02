import type { PhoneInboxItem } from "../phoneInboxLogic";
import type { CommandState, Phase } from "./stopLogic";

export interface InboxState {
  selected: PhoneInboxItem | null;
  draft: string;
  command: string | null;
  busy: boolean;
  phase: Phase | null;
  sentDraft: string | null;
  reading: boolean;
  opened: boolean;
  confirmed: boolean;
  confirmedCommand: string | null;
  seen: string;
  notice: string;
  actionNotice: string;
  /** The last action, not a read, went through. */
  done: boolean;
  /** Being marked read by a swipe: once the Mac says it is, the row goes, with no result to show. */
  swiped: boolean;
}

export const newInbox = (): InboxState => ({ selected: null, draft: "", command: null, busy: false, phase: null, sentDraft: null, reading: false, opened: false, confirmed: false, confirmedCommand: null, seen: "", notice: "", actionNotice: "", done: false, swiped: false });

/** A command in flight and an answer's result stay reachable until their detail is closed. How an open
 * went isn't said on the row, so it holds none. */
export function pendingInbox(items: readonly PhoneInboxItem[] | null, states: readonly InboxState[]): PhoneInboxItem[] | null {
  if (!items) return null;
  const all = new Map(items.map((i) => [i.id, i]));
  for (const s of states) if ((s.busy || s.actionNotice) && s.selected) all.set(s.selected.id, { ...(all.get(s.selected.id) ?? s.selected), listed: undefined });
  return [...all.values()];
}

function finish(s: InboxState) {
  s.busy = s.confirmed = false;
  s.confirmedCommand = null;
  if (s.reading) s.opened = true;
  s.notice = s.reading ? s.actionNotice : "The Mac confirmed the action.";
  if (!s.reading) s.actionNotice = s.notice;
  s.done = !s.reading;
  if (s.sentDraft !== null && s.draft === s.sentDraft) s.draft = "";
}

/** A receipt can arrive before the page's throttled snapshot event. Keep old actions
 * disabled until a snapshot read after that receipt is drawn. */
export function inboxSnapshot(s: InboxState, items: readonly PhoneInboxItem[] | null, receipts: readonly string[] = []): boolean {
  if (!s.selected || !items) return false;
  const item = items.find((i) => i.id === s.selected!.id);
  const completed = s.confirmed && s.confirmedCommand !== null && receipts.includes(s.confirmedCommand);
  if (completed) finish(s);
  if (!s.busy) s.selected = item ?? { ...s.selected, actions: [] };
  return completed;
}

/** A command being queued on the phone is distinct from the Mac confirming its result. */
export function inboxReceipt(s: InboxState, id: string, result: CommandState | null): void {
  if (id !== s.command || !s.busy || !result) return;
  if (result.state !== "acked") {
    const order: Phase[] = ["queued", "leaving", "sent"];
    if (s.phase && order.indexOf(result.state) < order.indexOf(s.phase)) return;
    s.phase = result.state;
    s.notice = result.state === "queued" ? "Queued on this phone. Not received by the Mac yet."
      : result.state === "leaving" ? "Sending to the Mac…" : "Sent. Waiting for the Mac to confirm…";
    return;
  }
  s.busy = false;
  s.command = null;
  s.phase = null;
  if (result.ack.status === "done" && s.swiped) {
    // The phone's core asks for no new list after marking something read, so this waits for none.
    s.done = true;
    s.notice = s.actionNotice = "";
  } else if (result.ack.status === "done") {
    s.busy = s.confirmed = true;
    s.confirmedCommand = id;
    s.notice = "The Mac confirmed the action. Updating this item…";
  } else {
    s.notice = result.ack.error ?? "The Mac didn't confirm the action. Check the item before trying again.";
    if (s.reading) s.opened = false;
    if (!s.reading) s.actionNotice = s.notice;
  }
}

export type InboxFilter = "all" | "needs" | "mentions" | "threads";
export const FILTERS: { id: InboxFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "needs", label: "Needs you" },
  { id: "mentions", label: "Mentions" },
  { id: "threads", label: "Threads" },
];

const MENTIONS = "Mentions";
const THREADS = "New in your threads";
/** The Mac's sections that wait on the person: one section here, as a phone shows about three rows. */
const WAITS = new Set(["Merge approvals", "Requests to your agents", "Needs you", "Only you can do", "Tasks that need you", "Projects that need you"]);
export const waitsOnYou = (i: PhoneInboxItem) => WAITS.has(i.section);
/** A notice says to look on the Mac; it isn't an item of its own. */
const counts = (i: PhoneInboxItem) => i.listed !== false && !i.settled && !i.id.startsWith("notice:");

export interface InboxGroup {
  title: string;
  items: PhoneInboxItem[];
  /** How many still count: not those listed only for an Undo or a result. */
  count: number;
}

/** Off the Mac's list, its row here only to say how an answer went. */
const leftMac = (s: InboxState) => !s.busy && !!s.selected && !s.selected.actions.length;
const swipedAway = (s: InboxState) => s.swiped && s.done;
/** Whether the Mac's list has caught up with a swipe, so nothing needs to keep the row off it. */
export const swipeSettled = (s: InboxState, items: readonly PhoneInboxItem[] | null): boolean =>
  swipedAway(s) && !!items && items.find((i) => i.id === s.selected?.id)?.revision !== s.selected?.revision;

/** The list: everything that waits on the person, newest first, then the Mac's other sections in its order. */
export function inboxGroups(items: readonly PhoneInboxItem[], filter: InboxFilter = "all", states: readonly InboxState[] = []): InboxGroup[] {
  const ids = (which: (s: InboxState) => boolean) => new Set(states.filter(which).map((s) => s.selected?.id));
  const left = ids(leftMac), swiped = ids(swipedAway);
  const groups = new Map<string, PhoneInboxItem[]>([["Needs you", []]]);
  for (const i of items) {
    if (i.listed === false || swiped.has(i.id)) continue;
    const title = waitsOnYou(i) ? "Needs you" : i.section;
    groups.set(title, [...(groups.get(title) ?? []), i]);
  }
  // Undated ones and those already dealt with come after, in the Mac's order.
  groups.get("Needs you")!.sort((a, b) => Number(!!a.settled) - Number(!!b.settled) || (b.at ?? 0) - (a.at ?? 0));
  const only = { all: null, needs: "Needs you", mentions: MENTIONS, threads: THREADS }[filter];
  return [...groups].filter(([title, list]) => list.length && (only === null || title === only))
    .map(([title, list]) => ({ title, items: list, count: list.filter((i) => counts(i) && !left.has(i.id)).length }));
}

/** The tab's number: what this list holds, so it can be lower than the Mac's. */
export const inboxCount = (items: readonly PhoneInboxItem[] | null, states: readonly InboxState[] = []): number =>
  inboxGroups(items ?? [], "all", states).reduce((n, g) => n + g.count, 0);

/** A mention or a reply can be swiped away as read; something that waits for an answer never can. */
export const canSwipe = (i: PhoneInboxItem) => (i.section === MENTIONS || i.section === THREADS) && i.actions.some((a) => a.id === "seen");

/** A finger's way across a row that marks it read: far to the left, and not a scroll. */
export const isSwipe = (dx: number, dy: number) => dx < -80 && Math.abs(dy) < 40;

const RECOMMENDED = /\s*\(recommended\)\s*$/i;
export interface Choice { id: string; label: string; recommended: boolean; text?: true }

/** An item's answers, the recommended one first. The Mac's own bookkeeping actions are no answers. */
export function choices(i: PhoneInboxItem): Choice[] {
  return i.actions.filter((a) => !["open", "close", "seen", "keep"].includes(a.id))
    .map((a) => ({ id: a.id, label: a.label.replace(RECOMMENDED, ""), recommended: RECOMMENDED.test(a.label), ...(a.text ? { text: true as const } : {}) }))
    .sort((a, b) => Number(b.recommended) - Number(a.recommended));
}

/** The time it came, or the day when that wasn't today. */
export function rowTime(at: number, now = Date.now()): string {
  const d = new Date(at);
  return d.toDateString() === new Date(now).toDateString()
    ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : d.toLocaleDateString([], { month: "short", day: "numeric" });
}
