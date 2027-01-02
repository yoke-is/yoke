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
}

export const newInbox = (): InboxState => ({ selected: null, draft: "", command: null, busy: false, phase: null, sentDraft: null, reading: false, opened: false, confirmed: false, confirmedCommand: null, seen: "", notice: "", actionNotice: "" });

/** A pending receipt and its result stay reachable until their detail is closed. */
export function pendingInbox(items: readonly PhoneInboxItem[] | null, states: readonly InboxState[]): PhoneInboxItem[] | null {
  if (!items) return null;
  const all = new Map(items.map((i) => [i.id, i]));
  for (const s of states) if ((s.busy || s.notice) && s.selected) all.set(s.selected.id, { ...(all.get(s.selected.id) ?? s.selected), listed: undefined });
  return [...all.values()];
}

function finish(s: InboxState) {
  s.busy = s.confirmed = false;
  s.confirmedCommand = null;
  if (s.reading) s.opened = true;
  s.notice = s.reading ? s.actionNotice : "The Mac confirmed the action.";
  if (!s.reading) s.actionNotice = s.notice;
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
  if (result.ack.status === "done") {
    s.busy = s.confirmed = true;
    s.confirmedCommand = id;
    s.notice = "The Mac confirmed the action. Updating this item…";
  } else {
    s.notice = result.ack.error ?? "The Mac didn't confirm the action. Check the item before trying again.";
    if (s.reading) s.opened = false;
    if (!s.reading) s.actionNotice = s.notice;
  }
}
