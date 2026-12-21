// Messages with Yoke's customer success group in the window: read now and then from yoke.is, the
// conversation open in the side panel, and Help's Send DM, which opens it. The Rust side
// (support_dm.rs) makes each request with the person's own sign-in.
import { call, render } from "./app";
import { provideHelpOffer } from "./help";
import { plainSentence } from "./logic";
import { founderOf, mergePage, unreadSupport, type SupportConversation, type SupportInboxItem, type SupportMember, type SupportPage } from "./supportDmLogic";

const POLL_MS = 30_000;
const READ_KEY = "yoke.support-dm.read";

let conversations: SupportConversation[] = [];
let last = 0;
/** This person's handle when they are in the group. */
let member: string | null = null;

/** What the panel shows: a conversation, or a member being written to for the first time. */
export interface SupportOpen {
  conversation: number | null;
  to: { handle: string; name: string } | null;
  /** The words the box starts with, once. */
  prefill: string;
  /** Why the last read or send failed, shown in the panel. */
  error: string | null;
  sending: boolean;
}
let open: SupportOpen | null = null;

const reads = (): Record<string, number> => {
  try {
    const v = JSON.parse(globalThis.localStorage?.getItem(READ_KEY) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
};

export const supportOpen = (): SupportOpen | null => open;
export const supportMember = (): string | null => member;

/** The open conversation, as last read. */
export function openConversation(): SupportConversation | null {
  const o = open;
  if (!o) return null;
  return conversations.find((c) => (o.conversation !== null ? c.id === o.conversation : o.to && c.as === "user" && c.with.handle === o.to.handle)) ?? null;
}

/** Conversations with messages from the other person this one hasn't read. */
export const unreadSupportMessages = (): SupportInboxItem[] => unreadSupport(conversations, reads());

/** Mark conversation `id` read up to its newest message. */
export function markSupportRead(id: number): void {
  const c = conversations.find((x) => x.id === id);
  const newest = c?.messages.at(-1)?.id;
  if (!newest) return;
  const r = reads();
  if ((r[String(id)] ?? 0) >= newest) return;
  r[String(id)] = newest;
  globalThis.localStorage?.setItem(READ_KEY, JSON.stringify(r));
}

const failed = (e: unknown, words: string) => plainSentence(call, e, { from: "Yoke", failed: words });

/** Read what came since the last read. Resolves with an error sentence, or null. */
export async function refreshSupport(): Promise<string | null> {
  try {
    for (;;) {
      const page = await call<SupportPage>("support_dm_list", { after: last });
      member = page.member;
      conversations = mergePage(conversations, page.conversations);
      last = Math.max(last, page.last);
      if (page.next === null) break;
    }
  } catch (e) {
    return failed(e, "Yoke couldn't read your messages from yoke.is.");
  }
  const o = open;
  if (o && o.conversation === null && o.to) {
    const c = openConversation();
    if (c) o.conversation = c.id;
  }
  if (o?.conversation != null) markSupportRead(o.conversation);
  return null;
}

let polling = false;

/** Read every half minute; a slow read is never stacked on. Signed out, nothing leaves the Mac: the
 *  Rust side has no token to send. While everything is stopped, Stop refuses the read (stop.rs). */
export function startSupportPolling(): void {
  const tick = () => {
    if (polling) return;
    polling = true;
    void refreshSupport().then((e) => {
      if (open && e) open.error = e;
      render();
    }).finally(() => { polling = false; });
  };
  tick();
  setInterval(tick, POLL_MS);
}

export function openSupportConversation(id: number): void {
  open = { conversation: id, to: null, prefill: "", error: null, sending: false };
  markSupportRead(id);
}

/** Write to `to`: their conversation with this person, or a new one. */
function openSupportTo(to: SupportMember, prefill: string): void {
  const had = conversations.find((c) => c.as === "user" && c.with.handle === to.handle);
  open = { conversation: had?.id ?? null, to, prefill, error: null, sending: false };
  if (had) markSupportRead(had.id);
}

export function closeSupport(): void {
  open = null;
}

/** Help's Send DM: the founder, found in the group's list. */
export async function writeToFounder(prefill: string): Promise<void> {
  const finding: SupportOpen = { conversation: null, to: null, prefill, error: null, sending: false };
  open = finding;
  render();
  try {
    const team = await call<{ members: SupportMember[] }>("support_dm_team");
    // Closed, or another conversation opened, while the list was on its way: that stays.
    if (open !== finding) return;
    const to = founderOf(team.members);
    if (to) openSupportTo(to, prefill);
    else finding.error = "No one on the Yoke team can take messages here yet. Create a ticket instead.";
  } catch (e) {
    if (open === finding) finding.error = failed(e, "Yoke couldn't reach the Yoke team.");
  }
  render();
}

/** Send `text` in the open conversation. Resolves with an error sentence, or null once sent. */
export async function sendSupport(text: string): Promise<string | null> {
  const o = open;
  if (!o || o.sending || (!o.to && o.conversation === null)) return null;
  o.sending = true;
  o.error = null;
  try {
    const sent = await call<{ conversation: number }>("support_dm_send", { to: o.to?.handle ?? null, conversation: o.conversation, message: text });
    if (open === o) o.conversation = sent.conversation;
  } catch (e) {
    o.sending = false;
    return (o.error = failed(e, "Yoke couldn't send that."));
  }
  o.sending = false;
  o.prefill = "";
  const e = await refreshSupport();
  if (open === o && e) o.error = e;
  return null;
}

/** As the member in the open conversation, stop or allow again the other person's messages. */
export async function blockSupport(on: boolean): Promise<string | null> {
  const o = open;
  if (!o || o.conversation === null) return null;
  try {
    await call("support_dm_block", { conversation: o.conversation, on });
  } catch (e) {
    return (o.error = failed(e, on ? "Yoke couldn't block them." : "Yoke couldn't unblock them."));
  }
  const c = conversations.find((x) => x.id === o.conversation);
  if (c) c.blocked = on;
  return null;
}

/** Help's greeting offers Send DM once this works. */
export function offerSupportDm(): void {
  provideHelpOffer("dm", (_p, prefill) => void writeToFounder(prefill));
}
